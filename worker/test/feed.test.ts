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
import { catchUp } from '../src/feed/catchUp.ts';
import { ChangePump, type RelayPosition } from '../src/feed/pump.ts';
import { BATCH_SIZE } from '../src/feed/relay.ts';
import { trimExpired } from '../src/feed/retention.ts';
import { parseStart } from '../src/feed/start.ts';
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
  trimmedThrough = 0;
  reads = 0;
  failNextRead = false;
  #next = 1;

  append(...changes: Change[]): void {
    for (const change of changes) this.rows.push({ seq: this.#next++, change });
  }

  get head(): number {
    return this.#next - 1;
  }

  // read sees the log as it is when issued and answers a moment later.
  async read(after: number, limit: number): Promise<LogWindow> {
    this.reads++;
    const window = {
      trimmedThrough: this.trimmedThrough,
      head: this.head,
      changes: this.rows.filter((row) => row.seq > after).slice(0, limit),
    };
    const fail = this.failNextRead;
    this.failNextRead = false;
    await Promise.resolve();
    if (fail) throw new Error('database unavailable');
    return window;
  }

  async trim(): Promise<boolean> {
    return this.rows.length > 0;
  }

  trimThrough(seq: number): void {
    this.trimmedThrough = seq;
    this.rows = this.rows.filter((row) => row.seq > seq);
  }
}

// HeldLog can hold its next read until released, as when a write commits
// while D1 answers.
class HeldLog extends MemoryLog {
  #holdNext = false;
  #release: () => void = () => {};

  hold(): void {
    this.#holdNext = true;
  }

  release(): void {
    this.#release();
  }

  override async read(after: number, limit: number): Promise<LogWindow> {
    const window = super.read(after, limit);
    if (!this.#holdNext) return window;
    this.#holdNext = false;
    await new Promise<void>((resolve) => {
      this.#release = resolve;
    });
    return window;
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

describe('parseStart', () => {
  it('starts from the present without a seq and resumes after one', () => {
    assert.deepEqual(parseStart(null), { kind: 'present' });
    assert.deepEqual(parseStart('0'), { kind: 'resume', after: 0 });
    assert.deepEqual(parseStart('42'), { kind: 'resume', after: 42 });
  });

  it('refuses anything that is not a seq', () => {
    for (const after of ['', '-1', '1.5', '01', 'x', '1e3', String(Number.MAX_SAFE_INTEGER + 1)]) {
      assert.equal(parseStart(after), null, after);
    }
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

  it('sends a subscriber that starts from now the changes to every list until it sends a scope', () => {
    const socket = new FakeSocket();
    const sub = SocketSubscriber.startLive(socket, 0);

    sub.deliver(encode([{ seq: 1, change: item(1) }]));
    sub.watch({ all_lists: false, list_ids: [2] });
    sub.deliver(encode([{ seq: 2, change: item(1) }]));

    assert.deepEqual(socket.sent, [
      { seq: 0 },
      { seq: 1, change: item(1) },
      { seq: 1, watched: true },
      { seq: 2 },
    ]);
  });

  it('keeps a resuming subscriber waiting for its scope, then catching up', () => {
    const socket = new FakeSocket();
    const sub = SocketSubscriber.resume(socket, 7);

    assert.deepEqual([socket.sent, sub.phase], [[], 'waiting']);
    sub.watch(watchAll);
    assert.equal(sub.phase, 'catching_up');
  });

  it('confirms each scope once it applies to every change relayed after it', () => {
    const { socket, sub } = subscriber(3);

    sub.watch({ all_lists: false, list_ids: [1] });
    sub.deliver(encode([{ seq: 4, change: item(2) }]));

    assert.deepEqual(socket.sent, [{ seq: 3, watched: true }, { seq: 4 }]);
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

describe('ChangePump', () => {
  function pumpOver(log: MemoryLog, subscribers: SocketSubscriber[], position?: RelayPosition) {
    const saved: RelayPosition[] = [];
    const pump = new ChangePump(
      log,
      { live: () => subscribers.filter((sub) => sub.phase === 'live') },
      {
        load: () => position ?? { known: 0, delivered: 0 },
        save: (value) => saved.push({ ...value }),
      },
    );
    return { pump, saved };
  }

  it('reads nothing when nobody is subscribed and remembers how far the log got', async () => {
    const log = new MemoryLog();
    const { pump, saved } = pumpOver(log, []);
    log.append(list(1), item(1));

    await pump.announce(2);

    assert.equal(log.reads, 0);
    assert.deepEqual(saved.at(-1), { known: 2, delivered: 2 });
  });

  it('relays recorded changes once to every live subscriber', async () => {
    const log = new MemoryLog();
    const { socket, sub } = subscriber(0, { scope: watchAll });
    const { pump } = pumpOver(log, [sub]);
    log.append(list(1), item(1));

    await pump.announce(2);
    await pump.announce(2);

    assert.deepEqual(socket.sent, [
      { seq: 1, change: list(1) },
      { seq: 2, change: item(1) },
    ]);
    assert.equal(log.reads, 1);
    assert.equal(pump.delivered, 2);
  });

  it('skips subscribers that are not live yet', async () => {
    const log = new MemoryLog();
    const { socket, sub } = subscriber(0, { resuming: true, scope: watchAll });
    const live = subscriber(0, { scope: watchAll });
    const { pump } = pumpOver(log, [sub, live.sub]);
    log.append(list(1));

    await pump.announce(1);

    assert.deepEqual(socket.sent, []);
    assert.equal(live.socket.sent.length, 1);
  });

  it('shares one drain between announcements that arrive together and still sees late changes', async () => {
    const log = new MemoryLog();
    const { socket, sub } = subscriber(0, { scope: watchAll });
    const { pump } = pumpOver(log, [sub]);
    log.append(list(1));

    const first = pump.announce(1);
    log.append(list(2));
    const second = pump.announce(2);
    await Promise.all([first, second]);

    assert.deepEqual(
      socket.sent.map((message) => (message as { seq: number }).seq),
      [1, 2],
    );
    assert.ok(log.reads <= 3);
  });

  it('reads a large backlog in batches', async () => {
    const log = new MemoryLog();
    const { socket, sub } = subscriber(0, { scope: watchAll });
    const { pump } = pumpOver(log, [sub]);
    log.append(...Array.from({ length: BATCH_SIZE * 2 + 1 }, (_, i) => list(i + 1)));

    await pump.drain();

    assert.equal(socket.sent.length, BATCH_SIZE * 2 + 1);
    assert.equal(log.reads, 3);
  });

  it('asks live subscribers to resync when changes were trimmed before they were relayed', async () => {
    const log = new MemoryLog();
    const { socket, sub } = subscriber(0, { scope: watchAll });
    const { pump } = pumpOver(log, [sub]);
    log.append(list(1), list(2), list(3));
    log.trimThrough(2);

    await pump.drain();

    assert.deepEqual(socket.sent, [{ seq: 3, resync: true }]);
    assert.equal(pump.delivered, 3);
  });

  it('relays a write announced while a read that ends in a resync is in flight', async () => {
    const log = new MemoryLog();
    const { socket, sub } = subscriber(0, { scope: watchAll });
    const { pump } = pumpOver(log, [sub]);
    log.append(list(1), list(2), list(3));
    log.trimThrough(2);

    const first = pump.announce(3);
    log.append(list(4));
    const second = pump.announce(4);
    await Promise.all([first, second]);

    assert.deepEqual(socket.sent, [
      { seq: 3, resync: true },
      { seq: 4, change: list(4) },
    ]);
    assert.deepEqual([pump.known, pump.delivered], [4, 4]);
  });

  it('starts over with a resync when the log restarted below what it delivered', async () => {
    const log = new MemoryLog();
    const { socket, sub } = subscriber(0, { scope: watchAll });
    const { pump } = pumpOver(log, [sub], { known: 50, delivered: 50 });
    log.append(list(1));

    await pump.drain();

    assert.deepEqual(socket.sent, [{ seq: 1, resync: true }]);
    assert.deepEqual([pump.known, pump.delivered], [1, 1]);
  });

  it('asks live subscribers to resync when the log lacks a change a write announced', async () => {
    const log = new MemoryLog();
    const { socket, sub } = subscriber(0, { scope: watchAll });
    const { pump } = pumpOver(log, [sub]);
    log.append(list(1));

    await pump.announce(3);

    assert.deepEqual(socket.sent, [
      { seq: 1, change: list(1) },
      { seq: 1, resync: true },
    ]);
    assert.deepEqual([pump.known, pump.delivered], [1, 1]);
  });

  it('reads nothing for a write announced after a later one was relayed', async () => {
    const log = new MemoryLog();
    const { socket, sub } = subscriber(0, { scope: watchAll });
    const { pump } = pumpOver(log, [sub]);
    log.append(list(1), list(2), list(3));
    await pump.announce(3);

    await pump.announce(2);
    await pump.announce(1);

    assert.equal(log.reads, 1);
    assert.equal(socket.sent.length, 3);
    assert.deepEqual([pump.known, pump.delivered], [3, 3]);
  });

  it('reports a failed read and relays the changes on the next drain', async () => {
    const log = new MemoryLog();
    const { socket, sub } = subscriber(0, { scope: watchAll });
    const { pump } = pumpOver(log, [sub]);
    log.append(list(1));
    log.failNextRead = true;

    await assert.rejects(pump.announce(1), /database unavailable/);
    await pump.drain();

    assert.deepEqual(socket.sent, [{ seq: 1, change: list(1) }]);
  });
});

describe('catchUp', () => {
  it('sends a resuming subscriber what it missed and makes it live', async () => {
    const log = new MemoryLog();
    log.append(list(1), list(2), list(3));
    const { socket, sub } = subscriber(1, { resuming: true, scope: watchAll });

    await catchUp(log, sub, () => 3);

    assert.deepEqual(
      socket.sent.map((message) => (message as { seq: number }).seq),
      [2, 3],
    );
    assert.deepEqual([sub.phase, sub.cursor], ['live', 3]);
  });

  it('keeps reading while the relay moves on', async () => {
    const log = new MemoryLog();
    log.append(list(1));
    const { socket, sub } = subscriber(0, { resuming: true, scope: watchAll });
    let delivered = 1;
    const read = log.read.bind(log);
    log.read = async (after, limit) => {
      const window = await read(after, limit);
      if (delivered === 1) {
        log.append(list(2));
        delivered = 2;
      }
      return window;
    };

    await catchUp(log, sub, () => delivered);

    assert.equal(socket.sent.length, 2);
    assert.equal(sub.phase, 'live');
  });

  describe('when a change is recorded while it reads', () => {
    async function resumeWhileSeqTwoIsRelayed(live: SocketSubscriber[]) {
      const log = new HeldLog();
      log.append(list(1));
      const { socket, sub } = subscriber(1, { resuming: true, scope: watchAll });
      const pump = new ChangePump(
        log,
        { live: () => [...live, sub].filter((s) => s.phase === 'live') },
        { load: () => ({ known: 1, delivered: 1 }), save: () => {} },
      );

      log.hold();
      const caughtUp = catchUp(log, sub, () => pump.delivered);
      log.append(list(2));
      const relayed = pump.announce(2);
      await new Promise((resolve) => setImmediate(resolve));
      log.release();
      await Promise.all([caughtUp, relayed]);
      log.append(list(3));
      await pump.announce(3);

      return socket.sent.map((message) => (message as { seq: number }).seq);
    }

    it('still sends it when another subscriber is live and the relay delivered it first', async () => {
      const other = subscriber(1, { scope: watchAll });

      assert.deepEqual(await resumeWhileSeqTwoIsRelayed([other.sub]), [2, 3]);
    });

    it('still sends it when it is the only subscriber', async () => {
      assert.deepEqual(await resumeWhileSeqTwoIsRelayed([]), [2, 3]);
    });
  });

  it('stops when the subscriber can no longer be written to', async () => {
    const log = new MemoryLog();
    log.append(list(1), list(2));
    const { socket, sub } = subscriber(0, { resuming: true, scope: watchAll });
    socket.failing = true;
    const read = log.read.bind(log);
    log.read = (after, limit) =>
      log.reads < 5 ? read(after, limit) : Promise.reject(new Error('still reading'));

    await catchUp(log, sub, () => 2);

    assert.equal(log.reads, 1);
    assert.equal(socket.closed, true);
  });

  it('asks for a resync when what it missed was trimmed', async () => {
    const log = new MemoryLog();
    log.append(list(1), list(2), list(3));
    log.trimThrough(2);
    const { socket, sub } = subscriber(1, { resuming: true, scope: watchAll });

    await catchUp(log, sub, () => 3);

    assert.deepEqual(socket.sent, [{ seq: 3, resync: true }]);
    assert.equal(sub.phase, 'live');
  });

  it('asks for a resync when the subscriber is ahead of the log, which restarted', async () => {
    const log = new MemoryLog();
    log.append(list(1));
    const { socket, sub } = subscriber(40, { resuming: true, scope: watchAll });

    await catchUp(log, sub, () => 1);

    assert.deepEqual(socket.sent, [{ seq: 1, resync: true }]);
  });

  it('asks for a resync at the head of a log that restarted below what the relay delivered', async () => {
    const log = new MemoryLog();
    log.append(list(1), list(2));
    const { socket, sub } = subscriber(1, { resuming: true, scope: watchAll });

    await catchUp(log, sub, () => 50);

    assert.deepEqual(socket.sent, [
      { seq: 2, change: list(2) },
      { seq: 2, resync: true },
    ]);
    assert.deepEqual([sub.phase, sub.cursor], ['live', 2]);
  });

  it('leaves the subscriber catching up when the log cannot be read', async () => {
    const log = new MemoryLog();
    log.failNextRead = true;
    const { sub } = subscriber(0, { resuming: true, scope: watchAll });

    await assert.rejects(catchUp(log, sub, () => 0));

    assert.equal(sub.phase, 'catching_up');
  });
});

describe('trimExpired', () => {
  it('keeps the changes of the last day, at most the newest 2,000', async () => {
    const trims: [number, number][] = [];
    const log: ChangeLog = {
      read: () => Promise.reject(new Error('not read')),
      trim: async (olderThan, keep) => {
        trims.push([olderThan, keep]);
        return true;
      },
    };

    assert.equal(await trimExpired(log, Date.UTC(2026, 11, 21, 12, 0, 0, 999)), true);

    assert.deepEqual(trims, [[Date.UTC(2026, 11, 20, 12) / 1000, 2_000]]);
  });
});
