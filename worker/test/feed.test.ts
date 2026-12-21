import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  Change,
  ChangeLog,
  ChangeScope,
  LogWindow,
  RecordedChange,
} from '../src/domain/change.ts';
import { EMPTY_SCOPE, inScope } from '../src/domain/change.ts';
import {
  MAX_AUTHOR_LENGTH,
  MAX_META_KEY_LENGTH,
  MAX_META_KEYS,
  MAX_META_VALUE_LENGTH,
} from '../src/domain/authorship.ts';
import { MAX_NAME_LENGTH, MAX_TEXT_LENGTH, MAX_TITLE_LENGTH } from '../src/domain/fields.ts';
import { fanOut, type Peer } from '../src/feed/fanOut.ts';
import { BATCH_SIZE, ChangePump } from '../src/feed/pump.ts';
import { encode, SocketSubscriber, type Socket } from '../src/feed/subscriber.ts';

const item = (list_id: number, previous_list_id?: number): Change => ({
  entity: 'item',
  op: 'updated',
  list_id,
  ref: '1',
  ...(previous_list_id === undefined ? {} : { previous_list_id }),
});
const list = (id: number): Change => ({
  entity: 'list',
  op: 'updated',
  list_id: id,
  ref: String(id),
});

class MemoryLog implements ChangeLog {
  rows: RecordedChange[] = [];
  reads = 0;
  failNextRead = false;
  #next = 1;

  append(...changes: Change[]): void {
    for (const change of changes) this.rows.push({ seq: this.#next++, change });
  }

  get head(): number {
    return this.#next - 1;
  }

  async read(after: number, limit: number): Promise<LogWindow> {
    return { trimmedThrough: 0, head: this.head, changes: await this.after(after, limit) };
  }

  async after(seq: number, limit: number): Promise<RecordedChange[]> {
    this.reads++;
    await Promise.resolve();
    if (this.failNextRead) {
      this.failNextRead = false;
      throw new Error('database unavailable');
    }
    return this.rows.filter((row) => row.seq > seq).slice(0, limit);
  }

  async discardThrough(seq: number): Promise<void> {
    this.rows = this.rows.filter((row) => row.seq > seq);
  }
}

class FakeSocket implements Socket {
  sent: unknown[] = [];
  closed = false;
  failing = false;
  #attachment: unknown = null;

  send(message: string): void {
    if (this.failing) throw new Error('socket closed');
    this.sent.push(JSON.parse(message));
  }

  close(): void {
    this.closed = true;
  }

  serializeAttachment(value: unknown): void {
    this.#attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return structuredClone(this.#attachment);
  }
}

function subscriber(seq: number, options: { resuming?: boolean; scope?: ChangeScope } = {}) {
  const socket = new FakeSocket();
  const sub = options.resuming
    ? SocketSubscriber.resume(socket, seq)
    : SocketSubscriber.startLive(socket, seq);
  if (options.scope !== undefined) sub.watch(options.scope);
  socket.sent = [];
  return { socket, sub };
}

const watchAll: ChangeScope = { all_lists: true, list_ids: [] };

describe('inScope', () => {
  const scope = (ids: number[], all = false): ChangeScope => ({ all_lists: all, list_ids: ids });

  it('always passes lists and statuses', () => {
    assert.ok(inScope(list(1), EMPTY_SCOPE));
    assert.ok(inScope({ entity: 'status', op: 'created', list_id: 0, ref: 'x' }, EMPTY_SCOPE));
  });

  it('passes an item for a watched list, the list it left, or when every list is watched', () => {
    assert.equal(inScope(item(1), EMPTY_SCOPE), false);
    assert.equal(inScope(item(1), scope([2])), false);
    assert.ok(inScope(item(1), scope([2, 1])));
    assert.ok(inScope(item(1, 2), scope([2])));
    assert.ok(inScope(item(1), scope([], true)));
  });
});

describe('encode', () => {
  // GO_CLIENT_READ_LIMIT is maxChangeMessage in internal/worker/changes.go:
  // the largest message the Go client reads from the feed.
  const GO_CLIENT_READ_LIMIT = 1 << 20;

  it('keeps a change carrying the largest item the Worker stores within what the Go client reads', () => {
    // Each field is at its limit, in the characters that take the most bytes
    // in JSON: a control character where any character is allowed, a lone
    // surrogate where control characters are refused.
    const escaped = (length: number) => '\u0001'.repeat(length);
    const unpaired = (length: number) => '\ud800'.repeat(length);
    const meta = Object.fromEntries(
      Array.from({ length: MAX_META_KEYS }, (_, i) => [
        String(i).padStart(MAX_META_KEY_LENGTH, 'k'),
        unpaired(MAX_META_VALUE_LENGTH),
      ]),
    );
    const record = {
      id: Number.MAX_SAFE_INTEGER,
      list_id: Number.MAX_SAFE_INTEGER,
      rank: 'z'.repeat(MAX_NAME_LENGTH),
      title: escaped(MAX_TITLE_LENGTH),
      notes: escaped(MAX_TEXT_LENGTH),
      status: escaped(MAX_NAME_LENGTH),
      assignee: escaped(MAX_NAME_LENGTH),
      created_at: '2026-12-21T00:00:00.000000Z',
      updated_at: '2026-12-21T00:00:00.000000Z',
      created_by: unpaired(MAX_AUTHOR_LENGTH),
      updated_by: unpaired(MAX_AUTHOR_LENGTH),
      meta,
    };
    const change: Change = {
      ...item(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
      item: record,
    };

    const [encoded] = encode([{ seq: Number.MAX_SAFE_INTEGER, change }]);

    assert.ok(Buffer.byteLength(encoded!.payload) < GO_CLIENT_READ_LIMIT);
  });
});

describe('SocketSubscriber', () => {
  it('tells a subscriber that starts from now where it starts, and makes it live', () => {
    const socket = new FakeSocket();

    const sub = SocketSubscriber.startLive(socket, 7);

    assert.deepEqual(socket.sent, [{ seq: 7 }]);
    assert.deepEqual([sub.phase, sub.cursor], ['live', 7]);
  });

  it('keeps a resuming subscriber waiting for its scope, then catching up', () => {
    const socket = new FakeSocket();
    const sub = SocketSubscriber.resume(socket, 7);

    assert.deepEqual([socket.sent, sub.phase], [[], 'waiting']);
    sub.watch(watchAll);
    assert.equal(sub.phase, 'catching_up');
  });

  it('sends each change after its cursor that its scope passes, and moves the cursor past all', () => {
    const { socket, sub } = subscriber(1, { scope: { all_lists: false, list_ids: [1] } });
    const log = [
      { seq: 1, change: list(9) },
      { seq: 2, change: item(1) },
      { seq: 3, change: item(2) },
      { seq: 4, change: item(1) },
    ];

    sub.deliver(encode(log));
    sub.deliver(encode(log));

    assert.deepEqual(socket.sent, [
      { seq: 2, change: item(1) },
      { seq: 4, change: item(1) },
    ]);
    assert.equal(sub.cursor, 4);
  });

  it('tells a subscriber how far it got when it was sent none of the last changes', () => {
    const { socket, sub } = subscriber(0, { scope: { all_lists: false, list_ids: [1] } });

    sub.deliver(encode([1, 2, 3].map((seq) => ({ seq, change: item(2) }))));
    sub.deliver(encode([4, 5].map((seq) => ({ seq, change: item(seq === 4 ? 1 : 2) }))));

    assert.deepEqual(socket.sent, [{ seq: 3 }, { seq: 4, change: item(1) }, { seq: 5 }]);
  });

  it('asks for a resync and goes live at the given seq', () => {
    const { socket, sub } = subscriber(1, { resuming: true, scope: watchAll });

    sub.resync(9);

    assert.deepEqual(socket.sent, [{ seq: 9, resync: true }]);
    assert.deepEqual([sub.phase, sub.cursor], ['live', 9]);
  });

  it('closes a socket it cannot write to, so the client reconnects', () => {
    const { socket, sub } = subscriber(0, { scope: watchAll });
    socket.failing = true;

    sub.deliver(encode([{ seq: 1, change: list(1) }]));

    assert.deepEqual([socket.closed, sub.phase, sub.cursor], [true, 'closed', 0]);
  });
});

describe('fanOut', () => {
  function peer(scope: ChangeScope, fail = false): Peer & { got: Change[]; closed: boolean } {
    const got: Change[] = [];
    return {
      scope,
      got,
      closed: false,
      send(payload) {
        if (fail) throw new Error('socket closed');
        got.push(JSON.parse(payload));
      },
      close() {
        this.closed = true;
      },
    };
  }

  it('sends each peer only the changes in its scope, in order', () => {
    const narrow = peer({ all_lists: false, list_ids: [1] });
    const wide = peer({ all_lists: true, list_ids: [] });
    const none = peer(EMPTY_SCOPE);

    const sent = fanOut([narrow, wide, none], [item(1), item(2), list(3)]);

    assert.deepEqual(narrow.got, [item(1), list(3)]);
    assert.deepEqual(wide.got, [item(1), item(2), list(3)]);
    assert.deepEqual(none.got, [list(3)]);
    assert.equal(sent, 6);
  });

  it('closes a peer it cannot write to, so it reconnects, and keeps serving the others', () => {
    const broken = peer(EMPTY_SCOPE, true);
    const healthy = peer(EMPTY_SCOPE);

    fanOut([broken, healthy], [list(1), list(2)]);

    assert.equal(broken.closed, true);
    assert.equal(healthy.closed, false);
    assert.deepEqual(healthy.got, [list(1), list(2)]);
  });
});

describe('ChangePump', () => {
  function pumpOver(log: MemoryLog, subscribers = 1) {
    const delivered: Change[][] = [];
    const audience = {
      size: () => subscribers,
      deliver: (changes: readonly Change[]) => delivered.push([...changes]),
    };
    return { pump: new ChangePump(log, audience), delivered };
  }

  it('clears the recorded changes without reading them when nobody is subscribed', async () => {
    const log = new MemoryLog();
    const { pump, delivered } = pumpOver(log, 0);
    log.append(list(1), item(1));

    await pump.poke();

    assert.deepEqual(delivered, []);
    assert.deepEqual(log.rows, []);
    assert.equal(log.reads, 0);
  });

  it('delivers recorded changes once and discards them', async () => {
    const log = new MemoryLog();
    const { pump, delivered } = pumpOver(log);
    log.append(list(1), item(1));

    await pump.poke();
    await pump.poke();

    assert.deepEqual(delivered, [[list(1), item(1)]]);
    assert.deepEqual(log.rows, []);
  });

  it('delivers nothing when nothing was recorded', async () => {
    const log = new MemoryLog();
    const { pump, delivered } = pumpOver(log);

    await pump.poke();

    assert.deepEqual(delivered, []);
  });

  it('shares one drain between pokes that arrive together and still sees late changes', async () => {
    const log = new MemoryLog();
    const { pump, delivered } = pumpOver(log);
    log.append(list(1));

    const first = pump.poke();
    log.append(list(2));
    const second = pump.poke();
    await Promise.all([first, second]);

    assert.deepEqual(delivered.flat(), [list(1), list(2)]);
    assert.ok(log.reads <= 3);
  });

  it('reads a large backlog in batches', async () => {
    const log = new MemoryLog();
    const { pump, delivered } = pumpOver(log);
    log.append(...Array.from({ length: BATCH_SIZE * 2 + 1 }, (_, i) => list(i + 1)));

    await pump.poke();

    assert.deepEqual(
      delivered.map((batch) => batch.length),
      [BATCH_SIZE, BATCH_SIZE, 1],
    );
  });

  it('reports a failed read and delivers the changes on the next poke', async () => {
    const log = new MemoryLog();
    const { pump, delivered } = pumpOver(log);
    log.append(list(1));
    log.failNextRead = true;

    await assert.rejects(pump.poke(), /database unavailable/);
    await pump.poke();

    assert.deepEqual(delivered, [[list(1)]]);
  });
});
