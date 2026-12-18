import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { createHarness, itemParams, listParams, type Harness } from './support/harness.ts';

describe('relations between lists, items and statuses', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  it('deletes a list together with its items', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const { item } = await h.ok('items.create', itemParams(list.id, 'write'));

    await h.ok('lists.delete', { id: list.id });

    assert.equal((await h.call('items.get', { id: item.id })).status, 404);
  });

  it('summarises every list, including empty and archived ones, by status category', async () => {
    const { list: work } = await h.ok('lists.create', listParams('Work'));
    const { list: empty } = await h.ok('lists.create', listParams('Empty', { archived: true }));
    await h.ok('items.create', itemParams(work.id, 'a', { status: 'todo', rank: 'a0' }));
    await h.ok('items.create', itemParams(work.id, 'b', { status: 'todo', rank: 'a1' }));
    await h.ok('items.create', itemParams(work.id, 'c', { status: 'in-progress', rank: 'a2' }));
    await h.ok('items.create', itemParams(work.id, 'd', { status: 'done', rank: 'a3' }));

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
    await h.ok('items.create', itemParams(listId, 'a', { status: 'review', rank: 'a0' }));
    await h.ok('items.create', itemParams(listId, 'b', { status: 'review', rank: 'a1' }));

    const reply = await h.call('statuses.delete', { key: 'review' });

    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.kind, 'in_use');
    assert.match(reply.body.error.message, /2 items use it/);
  });
});
