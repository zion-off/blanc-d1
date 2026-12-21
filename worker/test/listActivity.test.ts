import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { D1ChangeLog } from '../src/repositories/d1/changeLog.ts';
import {
  createHarness,
  type Harness,
  itemUpdate,
  listParams,
  listUpdate,
  TIME,
} from './support/harness.ts';

const LATER = '2026-01-03T00:00:00.5Z';
const EARLIER = '2026-01-01T00:00:00Z';

describe('list switches', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  it('are on unless a create or an update turns them off', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    assert.equal(list.auto_archive, true);
    assert.equal(list.auto_delete, true);

    const { list: off } = await h.ok(
      'lists.update',
      listUpdate(list, { auto_archive: false, auto_delete: false }),
    );
    assert.equal(off.auto_archive, false);
    assert.equal(off.auto_delete, false);
    assert.deepEqual((await h.ok('lists.get', { id: list.id })).list, off);

    const { auto_archive, auto_delete, ...rest } = off;
    const { list: back } = await h.ok('lists.update', listUpdate(rest));
    assert.deepEqual([back.auto_archive, back.auto_delete], [true, true]);
  });

  it('round-trip from a create', async () => {
    const { list } = await h.ok(
      'lists.create',
      listParams('Work', { auto_archive: false, auto_delete: true }),
    );

    assert.deepEqual([list.auto_archive, list.auto_delete], [false, true]);
  });

  it('must be booleans', async () => {
    const reply = await h.call('lists.create', listParams('Work', { auto_delete: 'no' }));

    assert.equal(reply.body.error.kind, 'invalid');
  });
});

describe('archived_at', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  it('is the updated_at of the update that archived the list, until one unarchives it', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    assert.equal(list.archived_at, null);

    const { list: archived } = await h.ok(
      'lists.update',
      listUpdate(list, { archived: true, updated_at: LATER }),
    );
    assert.equal(archived.archived_at, LATER);

    const { list: renamed } = await h.ok(
      'lists.update',
      listUpdate(archived, { name: 'Office', updated_at: '2026-01-04T00:00:00Z' }),
    );
    assert.equal(renamed.archived_at, LATER);

    const { list: unarchived } = await h.ok(
      'lists.update',
      listUpdate(renamed, { archived: false, updated_at: '2026-01-05T00:00:00Z' }),
    );
    assert.equal(unarchived.archived_at, null);
  });

  it('is the updated_at of a list created archived', async () => {
    const { list } = await h.ok(
      'lists.create',
      listParams('Work', { archived: true, updated_at: LATER }),
    );

    assert.equal(list.archived_at, LATER);
  });

  it('and activity_at are kept by the store, whatever a request sends', async () => {
    const sent = { archived_at: LATER, activity_at: LATER };
    const { list } = await h.ok('lists.create', listParams('Work', sent));
    const { list: updated } = await h.ok('lists.update', listUpdate(list, sent));

    for (const stored of [list, updated]) {
      assert.equal(stored.archived_at, null);
      assert.equal(stored.activity_at, TIME);
    }
  });
});

describe('activity_at', () => {
  let h: Harness;
  let log: D1ChangeLog;

  beforeEach(async () => {
    h = await createHarness();
    log = new D1ChangeLog(h.db);
  });

  const activity = async (id: number): Promise<string> =>
    (await h.ok('lists.get', { id })).list.activity_at;

  it('starts at created_at', async () => {
    const { list } = await h.ok('lists.create', listParams('Work', { updated_at: LATER }));

    assert.equal(list.activity_at, TIME);
  });

  it('rises to the updated_at of every list update and never goes back', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));

    const { list: later } = await h.ok('lists.update', listUpdate(list, { updated_at: LATER }));
    assert.equal(later.activity_at, LATER);

    const { list: earlier } = await h.ok(
      'lists.update',
      listUpdate(later, { updated_at: EARLIER }),
    );
    assert.equal(earlier.activity_at, LATER);
  });

  it('rises to the updated_at of an item created or changed in the list', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));

    const item = await h.item(list.id, 'Write', { updated_at: LATER });
    assert.equal(await activity(list.id), LATER);

    await h.ok('items.update', itemUpdate(item, { updated_at: '2026-01-04T00:00:00Z' }));
    assert.equal(await activity(list.id), '2026-01-04T00:00:00Z');

    await h.item(list.id, 'Old', { updated_at: EARLIER });
    assert.equal(await activity(list.id), '2026-01-04T00:00:00Z');
  });

  it('rises in both lists of a move', async () => {
    const { list: from } = await h.ok('lists.create', listParams('From'));
    const { list: to } = await h.ok('lists.create', listParams('To'));
    const item = await h.item(from.id, 'Traveller');

    await h.ok('items.update', itemUpdate(item, { list_id: to.id, updated_at: LATER }));

    assert.equal(await activity(from.id), LATER);
    assert.equal(await activity(to.id), LATER);
  });

  it('rises to the store clock when an item is deleted', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const item = await h.item(list.id, 'Write');
    const before = Date.now();

    await h.ok('items.delete', { ids: [item.id] });

    const at = Date.parse(await activity(list.id));
    assert.ok(at >= before && at <= Date.now(), `${at} is not between ${before} and now`);
  });

  it('compares instants, whatever digits they are written with', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    await h.ok('lists.update', listUpdate(list, { updated_at: '2026-01-03T00:00:05.5Z' }));

    await h.item(list.id, 'Same second', { updated_at: '2026-01-03T00:00:05Z' });
    assert.equal(await activity(list.id), '2026-01-03T00:00:05.5Z');

    await h.item(list.id, 'Nanoseconds', { updated_at: '2026-01-03T00:00:05.500000001Z' });
    assert.equal(await activity(list.id), '2026-01-03T00:00:05.500000001Z');
  });

  it('records no change when only it rises, and later records and reads carry it', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const start = (await log.read(0, 1_000)).head;

    await h.item(list.id, 'Write', { updated_at: LATER });
    const { list: renamed } = await h.ok(
      'lists.update',
      listUpdate((await h.ok('lists.get', { id: list.id })).list, { name: 'Office' }),
    );

    const listChanges = (await log.read(start, 1_000)).changes
      .map(({ change }) => change)
      .filter((change) => change.entity === 'list');
    assert.deepEqual(listChanges, [
      { entity: 'list', op: 'updated', list_id: list.id, ref: String(list.id), list: renamed },
    ]);
    assert.equal(renamed.activity_at, LATER);
    const [summary] = (await h.ok('lists.summaries')).lists;
    assert.deepEqual(
      [summary.activity_at, summary.archived_at, summary.auto_archive, summary.auto_delete],
      [LATER, null, true, true],
    );
  });
});
