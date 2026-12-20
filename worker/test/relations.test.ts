import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { createHarness, listParams, newItem, type Harness } from './support/harness.ts';

describe('relations between lists, items and statuses', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  it('deletes a list together with its items', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const item = await h.item(list.id, 'write');

    await h.ok('lists.delete', { id: list.id });

    assert.deepEqual((await h.ok('items.get', { ids: [item.id] })).items, []);
  });

  it('never gives a new list or item the id of a deleted one', async () => {
    const { list: kept } = await h.ok('lists.create', listParams('Kept'));
    const { list: gone } = await h.ok('lists.create', listParams('Gone'));
    await h.item(kept.id, 'kept');
    const goneItem = await h.item(kept.id, 'gone');

    await h.ok('lists.delete', { id: gone.id });
    await h.ok('items.delete', { ids: [goneItem.id] });
    const { list } = await h.ok('lists.create', listParams('New'));
    const item = await h.item(kept.id, 'new');

    assert.ok(list.id > gone.id);
    assert.ok(item.id > goneItem.id);
  });

  it('summarises every list, including empty and archived ones, by status category', async () => {
    const { list: work } = await h.ok('lists.create', listParams('Work'));
    const { list: empty } = await h.ok('lists.create', listParams('Empty', { archived: true }));
    await h.ok('items.create', {
      list_id: work.id,
      items: [
        newItem('a', { status: 'todo' }),
        newItem('b', { status: 'todo' }),
        newItem('c', { status: 'in-progress' }),
        newItem('d', { status: 'done' }),
      ],
    });

    const { lists } = await h.ok('lists.summaries');

    assert.deepEqual(
      lists.map((l: { id: number; open: number; active: number; closed: number }) => [
        l.id,
        l.open,
        l.active,
        l.closed,
      ]),
      [
        [work.id, 2, 1, 1],
        [empty.id, 0, 0, 0],
      ],
    );
    assert.equal(lists[1].archived, true);
  });

  it('refuses to delete a status that items use and says how many', async () => {
    const listId = (await h.ok('lists.create', listParams('Work'))).list.id;
    await h.ok('statuses.create', {
      status: { key: 'review', name: 'review', category: 'active', builtin: false, position: 0 },
    });
    await h.item(listId, 'a', { status: 'review' });
    await h.item(listId, 'b', { status: 'review' });

    const reply = await h.call('statuses.delete', { key: 'review' });

    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.kind, 'in_use');
    assert.match(reply.body.error.message, /2 items use it/);
  });
});
