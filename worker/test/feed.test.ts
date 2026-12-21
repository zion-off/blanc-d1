import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Change, ChangeLog, ChangeScope, RecordedChange } from '../src/domain/change.ts';
import { EMPTY_SCOPE, inScope } from '../src/domain/change.ts';
import { fanOut, type Peer } from '../src/feed/fanOut.ts';
import { BATCH_SIZE, ChangePump } from '../src/feed/pump.ts';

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
