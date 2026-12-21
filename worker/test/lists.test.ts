import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { createHarness, type Harness, listParams, listUpdate, TIME } from './support/harness.ts';

describe('lists', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  it('assigns an id and returns the stored list with its timestamps untouched', async () => {
    const { list } = await h.ok('lists.create', listParams('Work', { assignee: 'zion' }));

    assert.deepEqual(list, {
      id: 1,
      name: 'Work',
      assignee: 'zion',
      archived: false,
      auto_archive: true,
      auto_delete: true,
      archived_at: null,
      activity_at: TIME,
      created_at: TIME,
      updated_at: TIME,
      created_by: 'alice',
      updated_by: 'alice',
      meta: {},
    });
    assert.deepEqual((await h.ok('lists.get', { id: list.id })).list, list);
  });

  it('keeps names unique ignoring case, on create and on update', async () => {
    await h.ok('lists.create', listParams('Work'));
    const { list: home } = await h.ok('lists.create', listParams('Home'));

    const duplicate = await h.call('lists.create', listParams('work'));
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.error.kind, 'already_exists');

    const rename = await h.call('lists.update', listUpdate(home, { name: 'WORK' }));
    assert.equal(rename.status, 409);
    assert.equal(rename.body.error.kind, 'already_exists');
  });

  it('compares names ignoring the case of any letter, not only ASCII ones', async () => {
    const { list } = await h.ok('lists.create', listParams('Über'));
    await h.ok('lists.create', listParams('Ärger'));
    const { list: other } = await h.ok('lists.create', listParams('Other'));

    const duplicate = await h.call('lists.create', listParams('über'));
    const rename = await h.call('lists.update', listUpdate(other, { name: 'ärger' }));

    assert.equal(duplicate.body.error.kind, 'already_exists');
    assert.equal(rename.body.error.kind, 'already_exists');
    for (const name of ['über', 'ÜBER', 'üBER']) {
      assert.equal((await h.ok('lists.find_by_name', { name })).list.id, list.id);
    }
  });

  it('finds a list by name ignoring case and reports an unknown name or id', async () => {
    await h.ok('lists.create', listParams('Work'));

    assert.equal((await h.ok('lists.find_by_name', { name: 'wORk' })).list.name, 'Work');

    for (const reply of [
      await h.call('lists.find_by_name', { name: 'nope' }),
      await h.call('lists.get', { id: 99 }),
    ]) {
      assert.equal(reply.status, 404);
      assert.equal(reply.body.error.kind, 'not_found');
    }
    assert.equal((await h.call('lists.get', { id: 99 })).body.error.message, 'list "99" not found');
  });

  it('returns every list ordered by id, archived ones included', async () => {
    await h.ok('lists.create', listParams('B'));
    const { list } = await h.ok('lists.create', listParams('A'));
    await h.ok('lists.update', listUpdate(list, { archived: true }));

    const { lists } = await h.ok('lists.all');

    assert.deepEqual(
      lists.map((l: { name: string; archived: boolean }) => [l.name, l.archived]),
      [
        ['B', false],
        ['A', true],
      ],
    );
  });

  it('updates the stored fields and reports an unknown list', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const updatedAt = '2026-02-03T04:05:06.654321Z';

    await h.ok(
      'lists.update',
      listUpdate(list, { name: 'Office', assignee: 'sam', archived: true, updated_at: updatedAt }),
    );

    assert.deepEqual((await h.ok('lists.get', { id: list.id })).list, {
      ...list,
      name: 'Office',
      assignee: 'sam',
      archived: true,
      archived_at: updatedAt,
      activity_at: updatedAt,
      updated_at: updatedAt,
    });
    assert.equal((await h.call('lists.update', listUpdate(list, { id: 99 }))).status, 404);
  });

  it('accepts nanosecond timestamps and returns them as sent', async () => {
    const stamp = '2026-03-04T05:06:07.123456789Z';

    const { list } = await h.ok('lists.create', listParams('Work', { created_at: stamp }));

    assert.equal(list.created_at, stamp);
  });

  it('answers the instants it keeps as RFC 3339 timestamps, before 1970 too', async () => {
    const stamp = '1969-12-31T23:59:59.5Z';

    const { list } = await h.ok(
      'lists.create',
      listParams('Old', { archived: true, created_at: stamp, updated_at: stamp }),
    );

    assert.equal(list.activity_at, stamp);
    assert.equal(list.archived_at, stamp);
    assert.deepEqual((await h.ok('lists.get', { id: list.id })).list, list);
  });

  it('deletes a list and reports an unknown one', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));

    await h.ok('lists.delete', { id: list.id });

    assert.equal((await h.call('lists.get', { id: list.id })).status, 404);
    assert.equal((await h.call('lists.delete', { id: list.id })).status, 404);
  });

  it('refuses a name longer than the cap', async () => {
    const reply = await h.call('lists.create', listParams('n'.repeat(501)));

    assert.equal(reply.status, 422);
    assert.equal(reply.body.error.kind, 'invalid');
  });
});
