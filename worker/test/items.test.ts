import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  createHarness,
  type Harness,
  itemParams,
  itemUpdate,
  listParams,
  TIME,
} from './support/harness.ts';

type Row = { id: number; title: string };

describe('items', () => {
  let h: Harness;
  let listId: number;

  const titles = async (filter: unknown = {}, id = listId) =>
    (await h.ok('items.by_list', { list_id: id, filter })).items.map((i: Row) => i.title);

  beforeEach(async () => {
    h = await createHarness();
    listId = (await h.ok('lists.create', listParams('Work'))).list.id;
  });

  it('assigns an id and returns the stored item', async () => {
    const { item } = await h.ok('items.create', itemParams(listId, 'write', { notes: 'draft' }));

    assert.deepEqual(item, {
      id: 1,
      list_id: listId,
      title: 'write',
      notes: 'draft',
      status: 'todo',
      assignee: '',
      rank: 'a0',
      created_at: TIME,
      updated_at: TIME,
      created_by: 'alice',
      updated_by: 'alice',
      meta: {},
    });
    assert.deepEqual((await h.ok('items.get', { id: item.id })).item, item);
  });

  it('refuses an item for a list or a status that does not exist', async () => {
    for (const params of [
      itemParams(99, 'orphan'),
      itemParams(listId, 'nostatus', { status: 'nope' }),
    ]) {
      const reply = await h.call('items.create', params);

      assert.equal(reply.status, 422);
      assert.equal(reply.body.error.kind, 'invalid');
    }
  });

  it('orders items by rank compared bytewise, then by id', async () => {
    for (const [title, rank] of [
      ['lower', 'a0'],
      ['upper', 'Zz'],
      ['tie-first', 'b0'],
      ['tie-second', 'b0'],
    ]) {
      await h.ok('items.create', itemParams(listId, title, { rank }));
    }

    assert.deepEqual(await titles(), ['upper', 'lower', 'tie-first', 'tie-second']);
  });

  it('replaces the stored fields, keeps created_at and reports unknown ids and statuses', async () => {
    const { item } = await h.ok('items.create', itemParams(listId, 'write'));
    const updatedAt = '2026-02-03T04:05:06.654321Z';

    await h.ok(
      'items.update',
      itemUpdate(item, {
        title: 'rewrite',
        notes: 'n',
        status: 'done',
        assignee: 'sam',
        rank: 'b0',
        created_at: '1999-01-01T00:00:00Z',
        updated_at: updatedAt,
      }),
    );

    assert.deepEqual((await h.ok('items.get', { id: item.id })).item, {
      ...item,
      title: 'rewrite',
      notes: 'n',
      status: 'done',
      assignee: 'sam',
      rank: 'b0',
      updated_at: updatedAt,
    });
    const current = (await h.ok('items.get', { id: item.id })).item;
    assert.equal((await h.call('items.update', itemUpdate(current, { id: 99 }))).status, 404);
    const badStatus = await h.call('items.update', itemUpdate(current, { status: 'nope' }));
    assert.equal(badStatus.body.error.kind, 'invalid');
  });

  it('moves an item to another list and refuses a list that does not exist', async () => {
    const { item } = await h.ok('items.create', itemParams(listId, 'write'));
    const other = (await h.ok('lists.create', listParams('Home'))).list.id;

    await h.ok('items.update', itemUpdate(item, { list_id: other }));

    assert.deepEqual(await titles({}, listId), []);
    assert.deepEqual(await titles({}, other), ['write']);
    const missing = await h.call('items.update', itemUpdate(item, { list_id: 99 }));
    assert.equal(missing.body.error.kind, 'invalid');
  });

  it('filters by any of the given statuses and by assignee ignoring case', async () => {
    await h.ok('items.create', itemParams(listId, 'a', { rank: 'a0', assignee: 'Sam' }));
    await h.ok('items.create', itemParams(listId, 'b', { rank: 'a1', status: 'done' }));
    await h.ok('items.create', itemParams(listId, 'c', { rank: 'a2', status: 'in-progress' }));

    assert.deepEqual(await titles({ statuses: ['done', 'in-progress'] }), ['b', 'c']);
    assert.deepEqual(await titles({ assignee: 'sAM' }), ['a']);
    assert.deepEqual(await titles({ statuses: ['todo'], assignee: 'sam' }), ['a']);
    assert.deepEqual(await titles(), ['a', 'b', 'c']);
  });

  it('matches text in the title or the notes as a substring ignoring case', async () => {
    await h.ok('items.create', itemParams(listId, 'Write REPORT', { rank: 'a0' }));
    await h.ok('items.create', itemParams(listId, 'other', { rank: 'a1', notes: 'see report' }));
    await h.ok('items.create', itemParams(listId, 'unrelated', { rank: 'a2' }));

    assert.deepEqual(await titles({ text: 'report' }), ['Write REPORT', 'other']);
  });

  it('compares assignees and search text ignoring the case of any letter', async () => {
    await h.ok(
      'items.create',
      itemParams(listId, 'Read the ΟΔΥΣΣΕΥΣ chapter', { rank: 'a0', assignee: 'ZOË' }),
    );
    await h.ok('items.create', itemParams(listId, 'Unrelated', { rank: 'a1' }));

    assert.deepEqual(await titles({ assignee: 'zoë' }), ['Read the ΟΔΥΣΣΕΥΣ chapter']);
    assert.deepEqual(await titles({ text: 'οδυσσευς' }), ['Read the ΟΔΥΣΣΕΥΣ chapter']);
  });

  it('treats percent, underscore and backslash in the search text literally', async () => {
    await h.ok('items.create', itemParams(listId, '100% done', { rank: 'a0' }));
    await h.ok('items.create', itemParams(listId, 'plain', { rank: 'a1' }));
    await h.ok('items.create', itemParams(listId, 'snake_case', { rank: 'a2' }));
    await h.ok('items.create', itemParams(listId, 'path\\file', { rank: 'a3' }));

    assert.deepEqual(await titles({ text: '%' }), ['100% done']);
    assert.deepEqual(await titles({ text: '_' }), ['snake_case']);
    assert.deepEqual(await titles({ text: '\\' }), ['path\\file']);
  });

  it('deletes an item and reports an unknown one', async () => {
    const { item } = await h.ok('items.create', itemParams(listId, 'write'));

    await h.ok('items.delete', { id: item.id });

    assert.equal((await h.call('items.get', { id: item.id })).status, 404);
    assert.equal((await h.call('items.delete', { id: item.id })).status, 404);
  });

  it('refuses notes larger than the cap', async () => {
    const reply = await h.call(
      'items.create',
      itemParams(listId, 'a', { notes: 'n'.repeat(50_001) }),
    );

    assert.equal(reply.status, 422);
    assert.equal(reply.body.error.kind, 'invalid');
  });

  it('accepts a status filter up to the cap and refuses more', async () => {
    const keys = (count: number) => Array.from({ length: count }, (_, i) => `status-${i}`);
    const filter = (statuses: string[]) => ({ list_id: listId, filter: { statuses } });

    assert.equal((await h.call('items.by_list', filter(keys(50)))).status, 200);
    const beyond = await h.call('items.by_list', filter(keys(51)));
    assert.equal(beyond.status, 422);
    assert.match(beyond.body.error.message, /filter\.statuses/);
  });

  it('refuses a search text longer than the cap', async () => {
    const reply = await h.call('items.by_list', {
      list_id: listId,
      filter: { text: 't'.repeat(1_001) },
    });

    assert.equal(reply.status, 422);
  });
});
