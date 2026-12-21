import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type { Change } from '../src/domain/change.ts';
import { D1ChangeLog } from '../src/repositories/d1/changeLog.ts';
import {
  BUILTIN_STATUSES,
  createHarness,
  type Harness,
  itemUpdate,
  listParams,
  listUpdate,
  newItem,
  TIME,
} from './support/harness.ts';

describe('change recording', () => {
  let h: Harness;
  let log: D1ChangeLog;
  let start: number;

  beforeEach(async () => {
    h = await createHarness();
    log = new D1ChangeLog(h.db);
    start = (await log.read(0, 1_000)).head;
  });

  async function recorded(): Promise<Change[]> {
    return (await log.read(start, 1_000)).changes.map(({ change }) => change);
  }

  it('records list changes with the list as stored, and only the reference on delete', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const { list: renamed } = await h.ok('lists.update', listUpdate(list, { name: 'Office' }));
    await h.ok('lists.delete', { id: list.id });

    assert.deepEqual(await recorded(), [
      { entity: 'list', op: 'created', list_id: list.id, ref: String(list.id), list },
      { entity: 'list', op: 'updated', list_id: list.id, ref: String(list.id), list: renamed },
      { entity: 'list', op: 'deleted', list_id: list.id, ref: String(list.id) },
    ]);
  });

  it('records item changes with the item as stored, in the list it belongs to', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const item = await h.item(list.id, 'Write');
    const { items } = await h.ok('items.update', itemUpdate(item, { status: 'done' }));
    await h.ok('items.delete', { ids: [item.id] });

    const changes = (await recorded()).filter((change) => change.entity === 'item');
    const ref = String(item.id);
    assert.deepEqual(changes, [
      { entity: 'item', op: 'created', list_id: list.id, ref, item },
      { entity: 'item', op: 'updated', list_id: list.id, ref, item: items[0] },
      { entity: 'item', op: 'deleted', list_id: list.id, ref },
    ]);
  });

  it('records a move to another list once, naming the list the item left', async () => {
    const { list: from } = await h.ok('lists.create', listParams('From'));
    const { list: to } = await h.ok('lists.create', listParams('To'));
    const item = await h.item(from.id, 'Traveller');
    start = (await log.read(0, 1_000)).head;

    const { items } = await h.ok('items.update', itemUpdate(item, { list_id: to.id }));

    assert.deepEqual(await recorded(), [
      {
        entity: 'item',
        op: 'updated',
        list_id: to.id,
        ref: String(item.id),
        previous_list_id: from.id,
        item: items[0],
      },
    ]);
  });

  it('records one change per item a batch touches, respaced items included', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    for (const title of ['a', 'b']) {
      await h.db
        .prepare(
          `INSERT INTO items (list_id, title, status, rank, created_at, updated_at)
           VALUES (?, ?, 'todo', 'a0', ?, ?)`,
        )
        .bind(list.id, title, TIME, TIME)
        .run();
    }
    start = (await log.read(0, 1_000)).head;

    const reply = await h.ok('items.create', {
      list_id: list.id,
      placement: { position: 'after', anchor_id: 1 },
      items: [newItem('c'), newItem('d')],
    });

    const changes = await recorded();
    assert.deepEqual(
      changes.map((change) => [change.op, change.ref]),
      [
        ['updated', '2'],
        ['created', String(reply.items[0].id)],
        ['created', String(reply.items[1].id)],
      ],
    );
    assert.deepEqual(changes[0]!.item, reply.respaced[0]);
  });

  it('records statuses with the key as the reference and no list', async () => {
    const { status } = await h.ok('statuses.create', {
      status: { key: 'later', name: 'Later', category: 'open' },
    });
    await h.ok('statuses.delete', { key: 'later' });

    assert.deepEqual(await recorded(), [
      { entity: 'status', op: 'created', list_id: 0, ref: 'later', status },
      { entity: 'status', op: 'deleted', list_id: 0, ref: 'later' },
    ]);
  });

  it('records nothing when the built-in statuses are already stored', async () => {
    await h.ok('statuses.seed', { statuses: BUILTIN_STATUSES });

    assert.deepEqual(await recorded(), []);
  });
});

describe('D1ChangeLog', () => {
  it('reads in commit order after a seq, honours the limit and reports the head', async () => {
    const h = await createHarness();
    const log = new D1ChangeLog(h.db);
    for (const name of ['A', 'B', 'C']) await h.ok('lists.create', listParams(name));
    const { head } = await log.read(0, 0);

    const first = await log.read(head - 3, 2);
    const rest = await log.read(first.changes[1]!.seq, 2);

    assert.deepEqual(
      first.changes.map(({ seq }) => seq),
      [head - 2, head - 1],
    );
    assert.deepEqual(
      rest.changes.map(({ seq }) => seq),
      [head],
    );
    assert.deepEqual([first.head, first.trimmedThrough], [head, 0]);
  });

  it('reads in commit order after a sequence number and honours the limit', async () => {
    const h = await createHarness();
    const log = new D1ChangeLog(h.db);
    await log.discardThrough(Number.MAX_SAFE_INTEGER);
    for (const name of ['A', 'B', 'C']) await h.ok('lists.create', listParams(name));

    const first = await log.after(0, 2);
    const rest = await log.after(first[1]!.seq, 2);

    assert.equal(first.length, 2);
    assert.equal(rest.length, 1);
    assert.ok(first[0]!.seq < first[1]!.seq && first[1]!.seq < rest[0]!.seq);
  });

  it('discards what was delivered and keeps what was not', async () => {
    const h = await createHarness();
    const log = new D1ChangeLog(h.db);
    await log.discardThrough(Number.MAX_SAFE_INTEGER);
    await h.ok('lists.create', listParams('A'));
    await h.ok('lists.create', listParams('B'));
    const [first, second] = await log.after(0, 10);

    await log.discardThrough(first!.seq);

    assert.deepEqual(
      (await log.after(0, 10)).map(({ seq }) => seq),
      [second!.seq],
    );
  });
});
