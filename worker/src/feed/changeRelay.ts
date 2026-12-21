import { DurableObject } from 'cloudflare:workers';
import { scopeSchema, type ChangeScope } from '../domain/change.ts';
import { D1ChangeLog } from '../repositories/d1/changeLog.ts';
import { catchUp } from './catchUp.ts';
import { KvPositionStore } from './kvPositionStore.ts';
import { ChangePump } from './pump.ts';
import { TRIM_INTERVAL_MS, trimExpired } from './retention.ts';
import { parseStart } from './start.ts';
import { SocketSubscriber } from './subscriber.ts';

type FeedEnv = { DB: D1Database };

const BAD_REQUEST = 400;
const POLICY_VIOLATION = 1008;
const NORMAL_CLOSURE = 1000;
const RETRY_DELAY_MS = 5_000;

// ChangeRelay holds the WebSocket of every subscriber. A write announces the
// seq it reached; the feed relays the changes to the live subscribers and
// keeps them in the log for a while, trimming it from an alarm.
export class ChangeRelay extends DurableObject<FeedEnv> {
  readonly #log: D1ChangeLog;
  readonly #pump: ChangePump;
  readonly #catchingUp = new Set<WebSocket>();

  constructor(ctx: DurableObjectState, env: FeedEnv) {
    super(ctx, env);
    this.#log = new D1ChangeLog(env.DB);
    this.#pump = new ChangePump(
      this.#log,
      { live: () => this.#subscribers('live') },
      new KvPositionStore(ctx.storage.kv),
    );
  }

  async poke(seq: number): Promise<void> {
    try {
      await this.#pump.announce(seq);
    } catch (error) {
      console.error('relaying changes failed; trying again shortly', { message: String(error) });
      await this.#scheduleWithin(RETRY_DELAY_MS);
      throw error;
    }
    await this.#scheduleWithin(TRIM_INTERVAL_MS);
  }

  async alarm(): Promise<void> {
    const relayed = this.#pump.drain().then(
      () => true,
      (error: unknown) => {
        console.error('relaying changes failed', { message: String(error) });
        return false;
      },
    );
    const outcomes = await Promise.all([
      relayed,
      ...this.ctx.getWebSockets().map((ws) => this.#catchUp(ws)),
    ]);
    let failed = outcomes.includes(false);
    let remaining = true;
    try {
      remaining = await trimExpired(this.#log, Date.now());
    } catch (error) {
      console.error('trimming the change log failed', { message: String(error) });
      failed = true;
    }
    if (failed) await this.#scheduleWithin(RETRY_DELAY_MS);
    else if (remaining) await this.#scheduleWithin(TRIM_INTERVAL_MS);
  }

  // fetch accepts a subscriber without reading the log. ?after=SEQ resumes
  // after the last seq the subscriber heard; without it, the subscriber
  // hears the changes from now on.
  async fetch(request: Request): Promise<Response> {
    const start = parseStart(new URL(request.url).searchParams.get('after'));
    if (start === null) return new Response('after must be a change seq', { status: BAD_REQUEST });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    if (start.kind === 'present') SocketSubscriber.startLive(server, this.#pump.known);
    else SocketSubscriber.resume(server, start.after);
    console.info('subscriber connected', {
      subscribers: this.ctx.getWebSockets().length,
      resuming: start.kind === 'resume',
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const scope = parseScope(message);
    if (scope === null) {
      console.warn('subscriber sent an invalid scope');
      ws.close(POLICY_VIOLATION, 'invalid scope');
      return;
    }
    new SocketSubscriber(ws).watch(scope);
    if (!(await this.#catchUp(ws))) await this.#scheduleWithin(RETRY_DELAY_MS);
  }

  webSocketClose(ws: WebSocket): void {
    ws.close(NORMAL_CLOSURE);
    console.info('subscriber disconnected');
  }

  webSocketError(_ws: WebSocket, error: unknown): void {
    console.warn('subscriber socket failed', { message: String(error) });
  }

  // catchUp catches up a subscriber that has its scope and is not live yet.
  // It answers false when the log could not be read; the subscriber stays
  // catching up, and the alarm tries again.
  async #catchUp(ws: WebSocket): Promise<boolean> {
    const subscriber = new SocketSubscriber(ws);
    if (subscriber.phase !== 'catching_up' || this.#catchingUp.has(ws)) return true;
    this.#catchingUp.add(ws);
    try {
      await catchUp(this.#log, subscriber, () => this.#pump.delivered);
      return true;
    } catch (error) {
      console.warn('catching up a subscriber failed; trying again shortly', {
        message: String(error),
      });
      return false;
    } finally {
      this.#catchingUp.delete(ws);
    }
  }

  #subscribers(phase: SocketSubscriber['phase']): SocketSubscriber[] {
    return this.ctx
      .getWebSockets()
      .map((ws) => new SocketSubscriber(ws))
      .filter((subscriber) => subscriber.phase === phase);
  }

  // scheduleWithin makes sure the alarm goes off within delay.
  async #scheduleWithin(delay: number): Promise<void> {
    const at = Date.now() + delay;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }
}

function parseScope(message: string | ArrayBuffer): ChangeScope | null {
  if (typeof message !== 'string') return null;
  try {
    const parsed = scopeSchema.safeParse(JSON.parse(message));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
