import { DurableObject } from 'cloudflare:workers';
import { EMPTY_SCOPE, scopeSchema, type ChangeScope } from '../domain/change.ts';
import { D1ChangeLog } from '../repositories/d1/changeLog.ts';
import { fanOut, type Peer } from './fanOut.ts';
import { ChangePump } from './pump.ts';

type FeedEnv = { DB: D1Database };

const POLICY_VIOLATION = 1008;
const NORMAL_CLOSURE = 1000;
const INTERNAL_ERROR = 1011;
const RETRY_DELAY_MS = 5_000;

export class ChangeFeed extends DurableObject<FeedEnv> {
  readonly #pump: ChangePump;

  constructor(ctx: DurableObjectState, env: FeedEnv) {
    super(ctx, env);
    this.#pump = new ChangePump(new D1ChangeLog(env.DB), {
      size: () => this.ctx.getWebSockets().length,
      deliver: (changes) => fanOut(this.#peers(), changes),
    });
  }

  async poke(): Promise<void> {
    try {
      await this.#pump.poke();
    } catch (error) {
      console.error('relaying changes failed; trying again shortly', { message: String(error) });
      await this.ctx.storage.setAlarm(Date.now() + RETRY_DELAY_MS);
      throw error;
    }
  }

  async alarm(): Promise<void> {
    await this.#pump.poke();
  }

  async fetch(): Promise<Response> {
    await this.#pump.poke();
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(EMPTY_SCOPE);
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
    ws.serializeAttachment(scope);
  }

  webSocketClose(ws: WebSocket): void {
    ws.close(NORMAL_CLOSURE);
    console.info('subscriber disconnected');
  }

  webSocketError(_ws: WebSocket, error: unknown): void {
    console.warn('subscriber socket failed', { message: String(error) });
  }

  #peers(): Peer[] {
    return this.ctx.getWebSockets().map((ws) => ({
      scope: storedScope(ws),
      send: (payload) => ws.send(payload),
      close: () => ws.close(INTERNAL_ERROR, 'delivery failed'),
    }));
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

function storedScope(ws: WebSocket): ChangeScope {
  const parsed = scopeSchema.safeParse(ws.deserializeAttachment());
  return parsed.success ? parsed.data : EMPTY_SCOPE;
}
