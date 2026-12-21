import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  createHarness,
  itemUpdate,
  listParams,
  listUpdate,
  type Harness,
} from './support/harness.ts';

describe('stale writes', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  it('refuses a list update based on an older read and changes nothing', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const later = '2026-02-03T04:05:06.000001Z';
    await h.ok('lists.update', listUpdate(list, { name: 'Office', updated_at: later }));

    const stale = await h.call('lists.update', listUpdate(list, { assignee: 'sam' }));

    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.kind, 'conflict');
    const stored = (await h.ok('lists.get', { id: list.id })).list;
    assert.equal(stored.name, 'Office');
    assert.equal(stored.assignee, '');
    assert.equal(stored.updated_at, later);
  });

  it('refuses an item update based on an older read and accepts it after reading again', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const item = await h.item(list.id, 'task');
    const later = '2026-02-03T04:05:06.000001Z';
    await h.ok('items.update', itemUpdate(item, { status: 'done', updated_at: later }));

    const stale = await h.call('items.update', itemUpdate(item, { title: 'renamed' }));
    const fresh = await h.stored(item.id);
    await h.ok(
      'items.update',
      itemUpdate(fresh, { title: 'renamed', updated_at: '2026-02-03T04:05:06.000002Z' }),
    );

    assert.equal(stale.body.error.kind, 'conflict');
    const stored = await h.stored(item.id);
    assert.deepEqual([stored.title, stored.status], ['renamed', 'done']);
  });

  it('reports a deleted record as not found rather than as a conflict', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const item = await h.item(list.id, 'task');
    await h.ok('items.delete', { ids: [item.id] });
    await h.ok('lists.delete', { id: list.id });

    assert.equal((await h.call('items.update', itemUpdate(item))).body.error.kind, 'not_found');
    assert.equal((await h.call('lists.update', listUpdate(list))).body.error.kind, 'not_found');
  });

  it('compares the expected time as an instant, whatever digits it is written with', async () => {
    const { list } = await h.ok(
      'lists.create',
      listParams('Work', { updated_at: '2026-01-02T03:04:05.120000Z' }),
    );

    const reply = await h.call('lists.update', {
      ...listUpdate(list, { name: 'Office' }),
      expected_updated_at: '2026-01-02T03:04:05.12Z',
    });

    assert.equal(reply.status, 200);
  });

  it('accepts an item update whose expected time has other digits than the stored one', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const item = await h.item(list.id, 'task', { updated_at: '2026-01-02T03:04:05.120000Z' });

    const reply = await h.call(
      'items.update',
      itemUpdate(item, { title: 'renamed', expected_updated_at: '2026-01-02T03:04:05.12Z' }),
    );

    assert.equal(reply.status, 200);
    assert.equal(reply.body.items[0].title, 'renamed');
  });

  it('does not treat a time that differs in the sixth digit as the same', async () => {
    const { list } = await h.ok(
      'lists.create',
      listParams('Work', { updated_at: '2026-01-02T03:04:05.123456Z' }),
    );

    const reply = await h.call('lists.update', {
      ...listUpdate(list, { name: 'Office' }),
      expected_updated_at: '2026-01-02T03:04:05.123457Z',
    });

    assert.equal(reply.body.error.kind, 'conflict');
  });

  it('requires expected_updated_at', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const item = await h.item(list.id, 'task');
    const { expected_updated_at: _, ...entry } = itemUpdate(item).updates[0]!;

    for (const [method, params] of [
      ['lists.update', { list }],
      ['items.update', { updates: [entry] }],
    ] as const) {
      const reply = await h.call(method, params);
      assert.equal(reply.status, 422);
      assert.match(reply.body.error.message, /expected_updated_at/);
    }
  });
});
