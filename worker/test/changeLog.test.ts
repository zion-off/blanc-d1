import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { D1ChangeLog } from '../src/repositories/d1/changeLog.ts';
import {
  BUILTIN_STATUSES,
  createHarness,
  type Harness,
  itemParams,
  itemUpdate,
  listParams,
  listUpdate,
} from './support/harness.ts';

describe('change recording', () => {
  let h: Harness;
  let log: D1ChangeLog;

  beforeEach(async () => {
    h = await createHarness();
    log = new D1ChangeLog(h.db);
    await log.discardThrough(Number.MAX_SAFE_INTEGER);
  });

  async function recorded() {
    return (await log.after(0, 100)).map(({ change }) => change);
  }

  it('records list changes with the list as the scope', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    await h.ok('lists.update', listUpdate(list, { name: 'Office' }));
    await h.ok('lists.delete', { id: list.id });

    assert.deepEqual(await recorded(), [
      { entity: 'list', op: 'created', list_id: list.id, ref: String(list.id) },
      { entity: 'list', op: 'updated', list_id: list.id, ref: String(list.id) },
      { entity: 'list', op: 'deleted', list_id: list.id, ref: String(list.id) },
    ]);
  });

  it('records item changes in the list the item belongs to', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const { item } = await h.ok('items.create', itemParams(list.id, 'Write'));
    await h.ok('items.update', itemUpdate(item, { status: 'done' }));
    await h.ok('items.delete', { id: item.id });

    const changes = (await recorded()).filter((change) => change.entity === 'item');
    assert.deepEqual(
      changes.map(({ op, list_id, ref }) => [op, list_id, ref]),
      [
        ['created', list.id, String(item.id)],
        ['updated', list.id, String(item.id)],
        ['deleted', list.id, String(item.id)],
      ],
    );
  });

  it('records a move in both the old and the new list', async () => {
    const { list: from } = await h.ok('lists.create', listParams('From'));
    const { list: to } = await h.ok('lists.create', listParams('To'));
    const { item } = await h.ok('items.create', itemParams(from.id, 'Traveller'));
    await log.discardThrough(Number.MAX_SAFE_INTEGER);

    await h.ok('items.update', itemUpdate(item, { list_id: to.id }));

    assert.deepEqual(
      (await recorded()).map(({ op, list_id }) => [op, list_id]),
      [
        ['updated', to.id],
        ['updated', from.id],
      ],
    );
  });

  it('records statuses with the key as the reference and no list', async () => {
    await h.ok('statuses.create', { status: { key: 'later', name: 'Later', category: 'open' } });
    await h.ok('statuses.delete', { key: 'later' });

    assert.deepEqual(await recorded(), [
      { entity: 'status', op: 'created', list_id: 0, ref: 'later' },
      { entity: 'status', op: 'deleted', list_id: 0, ref: 'later' },
    ]);
  });

  it('records nothing when the built-in statuses are already stored', async () => {
    await h.ok('statuses.seed', { statuses: BUILTIN_STATUSES });

    assert.deepEqual(await recorded(), []);
  });
});

describe('D1ChangeLog', () => {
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
