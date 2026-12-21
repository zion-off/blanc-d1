import { DurableObject } from 'cloudflare:workers';
import { scopeSchema, type ChangeScope } from '../domain/change.ts';
import { D1ChangeLog } from '../repositories/d1/changeLog.ts';
import { KvPositionStore } from './kvPositionStore.ts';
import { ChangePump } from './pump.ts';
import { TRIM_INTERVAL_MS, trimExpired } from './retention.ts';
import { SocketSubscriber } from './subscriber.ts';

type FeedEnv = { DB: D1Database };

const POLICY_VIOLATION = 1008;
const NORMAL_CLOSURE = 1000;
const RETRY_DELAY_MS = 5_000;

// ChangeFeed holds the WebSocket of every subscriber. A write announces the
// seq it reached; the feed relays the changes to the live subscribers and
// keeps them in the log for a while, trimming it from an alarm.
export class ChangeFeed extends DurableObject<FeedEnv> {
  readonly #log: D1ChangeLog;
  readonly #pump: ChangePump;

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
    let failed = false;
    try {
      await this.#pump.drain();
    } catch (error) {
      console.error('relaying changes failed', { message: String(error) });
      failed = true;
    }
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

  // fetch accepts a subscriber without reading the log. The subscriber hears
  // the changes from now on.
  async fetch(): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    SocketSubscriber.startLive(server, this.#pump.known);
    console.info('subscriber connected', { subscribers: this.ctx.getWebSockets().length });
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const scope = parseScope(message);
    if (scope === null) {
      console.warn('subscriber sent an invalid scope');
      ws.close(POLICY_VIOLATION, 'invalid scope');
      return;
    }
    new SocketSubscriber(ws).watch(scope);
  }

  webSocketClose(ws: WebSocket): void {
    ws.close(NORMAL_CLOSURE);
    console.info('subscriber disconnected');
  }

  webSocketError(_ws: WebSocket, error: unknown): void {
    console.warn('subscriber socket failed', { message: String(error) });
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
