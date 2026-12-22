import type { Hono } from 'hono';
import { BearerTokenVerifier } from '../../src/auth/bearerTokenVerifier.ts';
import { buildContainer } from '../../src/container.ts';
import type { Bindings } from '../../src/env.ts';
import type { AppEnv } from '../../src/http/env.ts';
import { createApp } from '../../src/http/app.ts';
import type { AttemptLimiter } from '../../src/auth/attemptLimiter.ts';
import type { ChangeAnnouncer, SubscriberGateway } from '../../src/domain/feed.ts';
import { HealthService } from '../../src/services/health.ts';
import { migrate } from './migrations.ts';
import { sqliteD1 } from './sqliteD1.ts';

export const TOKEN = 't'.repeat(32);

export const TIME = '2026-01-02T03:04:05.123456Z';

export const BUILTIN_STATUSES = [
  { key: 'todo', name: 'To do', category: 'open', builtin: true, position: 0 },
  { key: 'in-progress', name: 'In progress', category: 'active', builtin: true, position: 1 },
  { key: 'done', name: 'Done', category: 'closed', builtin: true, position: 2 },
];

export class CountingLimiter implements AttemptLimiter {
  readonly keys: string[] = [];
  readonly #allowed: number;

  constructor(allowed: number) {
    this.#allowed = allowed;
  }

  async allow(key: string): Promise<boolean> {
    this.keys.push(key);
    return this.keys.filter((seen) => seen === key).length <= this.#allowed;
  }
}

export type Reply = { status: number; body: any };

export class RecordingFeed implements ChangeAnnouncer, SubscriberGateway {
  announcements = 0;
  announced: number[] = [];
  accepted: Request[] = [];
  failAnnouncements = false;

  async announce(seq: number): Promise<void> {
    this.announcements++;
    this.announced.push(seq);
    if (this.failAnnouncements) throw new Error('feed unavailable');
  }

  async accept(request: Request): Promise<Response> {
    this.accepted.push(request);
    return new Response('accepted');
  }
}

export type Harness = {
  feed: RecordingFeed;
  limiter: CountingLimiter;
  app: Hono<AppEnv>;
  db: D1Database;
  request(path: string, init?: RequestInit): Promise<Response>;
  call(method: string, params?: unknown): Promise<Reply>;
  ok(method: string, params?: unknown): Promise<any>;
  item(listId: number, title: string, extra?: Record<string, unknown>): Promise<any>;
  stored(id: number): Promise<any>;
  titles(listId: number, filter?: unknown): Promise<string[]>;
};

export async function createHarness(
  options: { health?: HealthService; failedAttempts?: number } = {},
): Promise<Harness> {
  const db = sqliteD1();
  await migrate(db);
  const feed = new RecordingFeed();
  const limiter = new CountingLimiter(options.failedAttempts ?? Number.MAX_SAFE_INTEGER);
  const container = buildContainer(db, new BearerTokenVerifier([TOKEN]), limiter, {
    announcer: feed,
    subscribers: feed,
  });
  if (options.health !== undefined) container.health = options.health;
  const app = createApp(() => container);

  const pending: Promise<unknown>[] = [];
  const executionCtx = {
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;

  const request = async (path: string, init: RequestInit = {}) => {
    const response = await app.request(path, init, {} as Bindings, executionCtx);
    await Promise.all(pending.splice(0));
    return response;
  };

  const call = async (method: string, params: unknown = {}): Promise<Reply> => {
    const response = await request(`/v1/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    return { status: response.status, body: await response.json() };
  };

  const ok = async (method: string, params: unknown = {}) => {
    const reply = await call(method, params);
    if (reply.status !== 200) {
      throw new Error(`${method} answered ${reply.status}: ${JSON.stringify(reply.body)}`);
    }
    return reply.body;
  };

  const item = async (listId: number, title: string, extra: Record<string, unknown> = {}) =>
    (await ok('items.create', itemParams(listId, title, extra))).items[0];
  const stored = async (id: number) => (await ok('items.get', { ids: [id] })).items[0];
  const titles = async (listId: number, filter: unknown = {}) =>
    (await ok('items.by_lists', { scope: { list_ids: [listId] }, filter })).lists[0].items.map(
      (i: { title: string }) => i.title,
    );

  await ok('statuses.seed', { statuses: BUILTIN_STATUSES });
  return { app, db, feed, limiter, request, call, ok, item, stored, titles };
}

export function listParams(name: string, extra: Record<string, unknown> = {}) {
  return {
    list: {
      id: 0,
      name,
      assignee: '',
      archived: false,
      created_at: TIME,
      updated_at: TIME,
      created_by: 'alice',
      updated_by: 'alice',
      meta: {},
      ...extra,
    },
  };
}

export function newItem(title: string, extra: Record<string, unknown> = {}) {
  return {
    title,
    notes: '',
    status: 'todo',
    assignee: '',
    created_at: TIME,
    updated_at: TIME,
    created_by: 'alice',
    updated_by: 'alice',
    meta: {},
    ...extra,
  };
}

// itemParams are the parameters of items.create for one item at the bottom.
export function itemParams(listId: number, title: string, extra: Record<string, unknown> = {}) {
  return { list_id: listId, items: [newItem(title, extra)] };
}

type StoredItem = { id: number; list_id: number; updated_at: string; [field: string]: unknown };

// updateEntry is an entry of items.update that writes back what was read,
// with changes applied. Like blanc, it names the item's own list, which
// moves nothing.
export function updateEntry(item: StoredItem, changes: Record<string, unknown> = {}) {
  const { id, list_id, title, notes, status, assignee, meta, created_by, updated_by, updated_at } =
    item;
  return {
    id,
    list_id,
    expected_updated_at: updated_at,
    title,
    notes,
    status,
    assignee,
    meta,
    created_by,
    updated_by,
    updated_at,
    ...changes,
  };
}

export function itemUpdate(item: StoredItem, changes: Record<string, unknown> = {}) {
  return { updates: [updateEntry(item, changes)] };
}

// watchBatches calls seen with the results of each D1 batch sent while run
// runs.
async function watchBatches(
  db: D1Database,
  seen: (results: D1Result[]) => void,
  run: () => Promise<unknown>,
): Promise<void> {
  const batch = db.batch;
  db.batch = (async (statements: D1PreparedStatement[]) => {
    const results = await batch.call(db, statements);
    seen(results);
    return results;
  }) as D1Database['batch'];
  try {
    await run();
  } finally {
    db.batch = batch;
  }
}

// batchesSent counts the D1 batches, each one round trip, sent while run
// runs.
export async function batchesSent(db: D1Database, run: () => Promise<unknown>): Promise<number> {
  let sent = 0;
  await watchBatches(db, () => sent++, run);
  return sent;
}

// rowsReturned counts the rows answered by the D1 batches sent while run runs.
export async function rowsReturned(db: D1Database, run: () => Promise<unknown>): Promise<number> {
  let rows = 0;
  const count = (results: D1Result[]) => {
    for (const result of results) rows += result.results.length;
  };
  await watchBatches(db, count, run);
  return rows;
}

export function listUpdate(list: { updated_at: string }, changes: Record<string, unknown> = {}) {
  return { list: { ...list, ...changes }, expected_updated_at: list.updated_at };
}
