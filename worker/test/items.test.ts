import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  batchesSent,
  createHarness,
  type Harness,
  itemParams,
  itemUpdate,
  listParams,
  listUpdate,
  newItem,
  TIME,
  updateEntry,
} from './support/harness.ts';

type Row = { id: number; title: string };

const titlesOf = (entry: { items: Row[] }) => entry.items.map((item) => item.title);

describe('items', () => {
  let h: Harness;
  let listId: number;

  beforeEach(async () => {
    h = await createHarness();
    listId = (await h.ok('lists.create', listParams('Work'))).list.id;
  });

  describe('items.create', () => {
    it('assigns an id and a rank and returns the stored item', async () => {
      const reply = await h.ok('items.create', itemParams(listId, 'write', { notes: 'draft' }));

      assert.deepEqual(reply, {
        items: [
          {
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
          },
        ],
        respaced: [],
      });
      assert.deepEqual(await h.stored(1), reply.items[0]);
    });

    it('adds the items in the given order, next to each other, at the bottom by default', async () => {
      await h.item(listId, 'first');

      const { items } = await h.ok('items.create', {
        list_id: listId,
        items: [newItem('second'), newItem('third')],
      });

      assert.deepEqual(
        items.map((item: { rank: string }) => item.rank),
        ['a1', 'a2'],
      );
      assert.deepEqual(await h.titles(listId), ['first', 'second', 'third']);
    });

    it('places the items at the top, or before or after an anchor', async () => {
      const { items } = await h.ok('items.create', {
        list_id: listId,
        items: [newItem('a'), newItem('d')],
      });
      const place = (title: string, placement: unknown) =>
        h.ok('items.create', { list_id: listId, placement, items: [newItem(title)] });

      await place('top', { position: 'top' });
      await place('b', { position: 'after', anchor_id: items[0].id });
      await place('c', { position: 'before', anchor_id: items[1].id });

      assert.deepEqual(await h.titles(listId), ['top', 'a', 'b', 'c', 'd']);
    });

    it('refuses a list that does not exist, for the whole request', async () => {
      const reply = await h.call('items.create', itemParams(99, 'orphan'));

      assert.equal(reply.status, 422);
      assert.deepEqual(reply.body.error, {
        kind: 'invalid',
        message: 'list 99 does not exist',
      });
    });

    it('refuses an unknown status and names the entry that has it', async () => {
      const reply = await h.call('items.create', {
        list_id: listId,
        items: [newItem('fine'), newItem('broken', { status: 'nope' })],
      });

      assert.equal(reply.status, 422);
      assert.deepEqual(reply.body.error, {
        kind: 'invalid',
        message: 'status "nope" does not exist',
        index: 1,
      });
      assert.deepEqual(await h.titles(listId), []);
    });

    it('refuses a bad placement for the whole request', async () => {
      const other = (await h.ok('lists.create', listParams('Home'))).list.id;
      const elsewhere = await h.item(other, 'elsewhere');
      const placements = [
        { position: 'middle' },
        { position: 'top', anchor_id: elsewhere.id },
        { position: 'after' },
        { position: 'before', anchor_id: elsewhere.id },
      ];

      for (const placement of placements) {
        const reply = await h.call('items.create', { ...itemParams(listId, 'x'), placement });

        assert.equal(reply.status, 422, JSON.stringify(placement));
        assert.equal(reply.body.error.kind, 'invalid');
        assert.equal(reply.body.error.index, undefined);
      }
    });

    it('refuses a batch too large for D1 to take as invalid, naming the limit', async () => {
      const notes = 'n'.repeat(50_000);
      const items = Array.from({ length: 50 }, (_, i) => newItem(`item ${i}`, { notes }));

      const reply = await h.call('items.create', { list_id: listId, items });

      assert.equal(reply.status, 422);
      assert.equal(reply.body.error.kind, 'invalid');
      assert.match(reply.body.error.message, /2,000,000 bytes/);
      assert.deepEqual(await h.titles(listId), []);
    });

    it('refuses an empty batch and invalid fields, naming the entry', async () => {
      const empty = await h.call('items.create', { list_id: listId, items: [] });
      const tooLong = await h.call('items.create', {
        list_id: listId,
        items: [newItem('a'), newItem('b', { notes: 'n'.repeat(50_001) })],
      });

      assert.equal(empty.body.error.kind, 'invalid');
      assert.equal(tooLong.body.error.kind, 'invalid');
      assert.equal(tooLong.body.error.index, 1);
    });
  });

  describe('items.get', () => {
    it('returns the items in the order their ids first appear, leaving out unknown ones', async () => {
      const a = await h.item(listId, 'a');
      const b = await h.item(listId, 'b');

      const { items } = await h.ok('items.get', { ids: [b.id, 42, a.id, b.id] });

      assert.deepEqual(items, [b, a]);
    });

    it('refuses an empty list of ids', async () => {
      assert.equal((await h.call('items.get', { ids: [] })).body.error.kind, 'invalid');
    });
  });

  describe('items.by_lists', () => {
    it('answers one entry per distinct list id in order, empty for an unknown list', async () => {
      const home = (await h.ok('lists.create', listParams('Home', { archived: true }))).list.id;
      await h.item(listId, 'work item');
      await h.item(home, 'home item');

      const { lists } = await h.ok('items.by_lists', {
        scope: { list_ids: [home, 99, listId, home] },
      });

      assert.deepEqual(
        lists.map((entry: { list_id: number; items: Row[] }) => [entry.list_id, titlesOf(entry)]),
        [
          [home, ['home item']],
          [99, []],
          [listId, ['work item']],
        ],
      );
    });

    it('answers every list that is not archived, by id, with all_lists', async () => {
      const home = (await h.ok('lists.create', listParams('Home'))).list.id;
      const { list: old } = await h.ok('lists.create', listParams('Old'));
      await h.ok('lists.update', listUpdate(old, { archived: true }));
      await h.item(home, 'home item');

      const read = async (scope: unknown) =>
        (await h.ok('items.by_lists', { scope })).lists.map(
          (entry: { list_id: number; items: Row[] }) => [entry.list_id, titlesOf(entry)],
        );

      assert.deepEqual(await read({ all_lists: true }), [
        [listId, []],
        [home, ['home item']],
      ]);
      assert.deepEqual(await read({ all_lists: true, include_archived: true }), [
        [listId, []],
        [home, ['home item']],
        [old.id, []],
      ]);
      assert.deepEqual(await read({ all_lists: false, list_ids: [old.id] }), [[old.id, []]]);
      assert.deepEqual(
        await read({ all_lists: true, list_ids: [] }),
        await read({ all_lists: true }),
      );
    });

    it('refuses a scope with both list_ids and all_lists, with neither, or with no ids', async () => {
      for (const scope of [{ all_lists: true, list_ids: [1] }, {}, { list_ids: [] }]) {
        const reply = await h.call('items.by_lists', { scope });
        assert.equal(reply.body.error.kind, 'invalid', JSON.stringify(scope));
      }
    });

    it('takes the list ids as one parameter, so any number of lists can be read', async () => {
      const ids = Array.from({ length: 500 }, (_, i) => i + 1);

      const { lists } = await h.ok('items.by_lists', { scope: { list_ids: ids } });

      assert.equal(lists.length, 500);
    });

    it('orders items by rank compared bytewise, then by id', async () => {
      for (const [title, rank] of [
        ['lower', 'a0'],
        ['upper', 'Zz'],
        ['tie-first', 'b0'],
        ['tie-second', 'b0'],
      ]) {
        await h.db
          .prepare(
            `INSERT INTO items (list_id, title, status, rank, created_at, updated_at)
             VALUES (?, ?, 'todo', ?, ?, ?)`,
          )
          .bind(listId, title, rank, TIME, TIME)
          .run();
      }

      assert.deepEqual(await h.titles(listId), ['upper', 'lower', 'tie-first', 'tie-second']);
    });

    it('filters by any of the given statuses and by assignee ignoring case', async () => {
      await h.item(listId, 'a', { assignee: 'Sam' });
      await h.item(listId, 'b', { status: 'done' });
      await h.item(listId, 'c', { status: 'in-progress' });

      assert.deepEqual(await h.titles(listId, { statuses: ['done', 'in-progress'] }), ['b', 'c']);
      assert.deepEqual(await h.titles(listId, { assignee: 'sAM' }), ['a']);
      assert.deepEqual(await h.titles(listId, { statuses: ['todo'], assignee: 'sam' }), ['a']);
      assert.deepEqual(await h.titles(listId), ['a', 'b', 'c']);
    });

    it('keeps the entry of a list whose items all fail the filter', async () => {
      await h.item(listId, 'a');

      const { lists } = await h.ok('items.by_lists', {
        scope: { list_ids: [listId] },
        filter: { statuses: ['done'] },
      });

      assert.deepEqual(lists, [{ list_id: listId, items: [] }]);
    });

    it('matches text in the title or the notes as a substring ignoring case', async () => {
      await h.item(listId, 'Write REPORT');
      await h.item(listId, 'other', { notes: 'see report' });
      await h.item(listId, 'unrelated');

      assert.deepEqual(await h.titles(listId, { text: 'report' }), ['Write REPORT', 'other']);
    });

    it('compares assignees and search text with Unicode simple case folding', async () => {
      await h.item(listId, 'Read the ΟΔΥΣΣΕΥΣ chapter', { assignee: 'ZOË' });
      await h.item(listId, 'Kelvin', { assignee: '\u212aate' });
      await h.item(listId, 'Unrelated', { assignee: 'ı' });

      assert.deepEqual(await h.titles(listId, { assignee: 'zoë' }), ['Read the ΟΔΥΣΣΕΥΣ chapter']);
      assert.deepEqual(await h.titles(listId, { text: 'οδυσσευς' }), ['Read the ΟΔΥΣΣΕΥΣ chapter']);
      assert.deepEqual(await h.titles(listId, { assignee: 'kate' }), ['Kelvin']);
      assert.deepEqual(await h.titles(listId, { assignee: 'i' }), []);
    });

    it('treats percent, underscore and backslash in the search text literally', async () => {
      await h.item(listId, '100% done');
      await h.item(listId, 'plain');
      await h.item(listId, 'snake_case');
      await h.item(listId, 'path\\file');

      assert.deepEqual(await h.titles(listId, { text: '%' }), ['100% done']);
      assert.deepEqual(await h.titles(listId, { text: '_' }), ['snake_case']);
      assert.deepEqual(await h.titles(listId, { text: '\\' }), ['path\\file']);
    });

    it('accepts a status filter up to the cap and refuses more, or a longer search text', async () => {
      const keys = (count: number) => Array.from({ length: count }, (_, i) => `status-${i}`);
      const read = (filter: unknown) =>
        h.call('items.by_lists', { scope: { list_ids: [listId] }, filter });

      assert.equal((await read({ statuses: keys(50) })).status, 200);
      const beyond = await read({ statuses: keys(51) });
      assert.equal(beyond.status, 422);
      assert.match(beyond.body.error.message, /filter\.statuses/);
      assert.equal((await read({ text: 't'.repeat(1_001) })).status, 422);
    });
  });

  describe('items.update', () => {
    it('replaces the stored fields, keeps created_at and the rank, and returns the stored items', async () => {
      const item = await h.item(listId, 'write');
      const updatedAt = '2026-02-03T04:05:06.654321Z';

      const reply = await h.ok(
        'items.update',
        itemUpdate(item, {
          title: 'rewrite',
          notes: 'n',
          status: 'done',
          assignee: 'sam',
          created_at: '1999-01-01T00:00:00Z',
          updated_at: updatedAt,
        }),
      );

      const expected = {
        ...item,
        title: 'rewrite',
        notes: 'n',
        status: 'done',
        assignee: 'sam',
        updated_at: updatedAt,
      };
      assert.deepEqual(reply, { items: [expected], respaced: [] });
      assert.deepEqual(await h.stored(item.id), expected);
    });

    it('applies every entry of a batch, or none when one fails, naming the one that failed', async () => {
      const a = await h.item(listId, 'a');
      const b = await h.item(listId, 'b');
      const c = await h.item(listId, 'c');
      const later = '2026-02-03T04:05:06Z';
      const updates = [
        updateEntry(a, { status: 'done', updated_at: later }),
        updateEntry(b, { status: 'done', updated_at: later }),
      ];

      const ok = await h.ok('items.update', { updates });
      const stale = await h.call('items.update', {
        updates: [updateEntry(c, { status: 'done' }), updateEntry(a, { status: 'todo' })],
      });

      assert.deepEqual(
        ok.items.map((item: { status: string }) => item.status),
        ['done', 'done'],
      );
      assert.equal(stale.status, 409);
      assert.deepEqual(stale.body.error, {
        kind: 'conflict',
        message: `item "${a.id}" changed since it was read`,
        index: 1,
        id: a.id,
      });
      assert.equal((await h.stored(c.id)).status, 'todo');
    });

    it('reports an unknown item, an unknown status, a repeated id and an empty batch', async () => {
      const a = await h.item(listId, 'a');
      const b = await h.item(listId, 'b');
      const reply = (updates: unknown[]) => h.call('items.update', { updates });

      const unknown = await reply([updateEntry(a), updateEntry({ ...b, id: 99 })]);
      const status = await reply([updateEntry(a, { status: 'nope' })]);
      const repeated = await reply([updateEntry(a), updateEntry(b), updateEntry(a)]);
      const empty = await reply([]);

      assert.deepEqual(
        [unknown.status, unknown.body.error.kind, unknown.body.error.index, unknown.body.error.id],
        [404, 'not_found', 1, 99],
      );
      assert.deepEqual(
        [status.body.error.kind, status.body.error.index, status.body.error.id],
        ['invalid', 0, a.id],
      );
      assert.deepEqual(
        [repeated.body.error.kind, repeated.body.error.index, repeated.body.error.id],
        ['invalid', 2, a.id],
      );
      assert.equal(empty.body.error.kind, 'invalid');
    });

    it('moves an item to another list, at the bottom, and refuses a list that does not exist', async () => {
      const item = await h.item(listId, 'write');
      const other = (await h.ok('lists.create', listParams('Home'))).list.id;
      await h.item(other, 'already there');

      const { items } = await h.ok('items.update', itemUpdate(item, { list_id: other }));

      assert.deepEqual([items[0].list_id, items[0].rank], [other, 'a1']);
      assert.deepEqual(await h.titles(listId), []);
      assert.deepEqual(await h.titles(other), ['already there', 'write']);
      const missing = await h.call('items.update', itemUpdate(items[0], { list_id: 99 }));
      assert.deepEqual(
        [missing.body.error.kind, missing.body.error.index, missing.body.error.id],
        ['invalid', 0, item.id],
      );
    });

    it('edits items that stay in their lists in one round trip to D1', async () => {
      const a = await h.item(listId, 'a');
      const b = await h.item(listId, 'b');
      const later = '2026-02-03T04:05:06Z';

      const sent = await batchesSent(h.db, () =>
        h.ok('items.update', {
          updates: [
            updateEntry(a, { status: 'done', updated_at: later }),
            updateEntry(b, { title: 'renamed', updated_at: later }),
          ],
        }),
      );

      assert.equal(sent, 1);
      assert.deepEqual(
        [(await h.stored(a.id)).status, (await h.stored(b.id)).title],
        ['done', 'renamed'],
      );
    });

    it('validates the whole batch before applying any entry, naming the first malformed one', async () => {
      const a = await h.item(listId, 'a');
      const b = await h.item(listId, 'b');
      const { expected_updated_at: _, ...unguarded } = updateEntry(b);
      const reply = (updates: unknown[]) => h.call('items.update', { updates });

      const repeatedFirst = await reply([
        updateEntry(a),
        updateEntry(a),
        updateEntry(b, { title: '' }),
      ]);
      const missingAfterUnknown = await reply([updateEntry({ ...a, id: 99 }), unguarded]);

      assert.deepEqual(
        [
          repeatedFirst.body.error.kind,
          repeatedFirst.body.error.index,
          repeatedFirst.body.error.id,
        ],
        ['invalid', 1, a.id],
      );
      assert.deepEqual(
        [
          missingAfterUnknown.body.error.kind,
          missingAfterUnknown.body.error.index,
          missingAfterUnknown.body.error.id,
        ],
        ['invalid', 1, b.id],
      );
    });

    it('names a malformed placement before an earlier entry that is stale', async () => {
      const a = await h.item(listId, 'a');
      const b = await h.item(listId, 'b');
      const stale = updateEntry(a, { expected_updated_at: '2020-01-01T00:00:00Z' });
      const reply = (placement: unknown) =>
        h.call('items.update', { updates: [stale, updateEntry(b, { placement })] });

      for (const placement of [
        { position: 'sideways' },
        { position: 'top', anchor_id: a.id },
        { position: 'before' },
        { position: 'after', anchor_id: b.id },
      ]) {
        const { body } = await reply(placement);
        assert.deepEqual(
          [body.error.kind, body.error.index, body.error.id],
          ['invalid', 1, b.id],
          JSON.stringify(placement),
        );
      }
    });

    it('leaves out an id that is not a whole number when it names the entry that failed', async () => {
      const a = await h.item(listId, 'a');

      const update = await h.call('items.update', { updates: [{ ...updateEntry(a), id: 1.5 }] });
      const remove = await h.call('items.delete', { ids: [a.id, 1e300] });

      assert.deepEqual(update.body.error, { ...update.body.error, kind: 'invalid', index: 0 });
      assert.equal('id' in update.body.error, false);
      assert.deepEqual([remove.body.error.index, 'id' in remove.body.error], [1, false]);
    });

    it('keeps the rank when the update names the list the item is already in', async () => {
      const item = await h.item(listId, 'write');
      await h.item(listId, 'after');

      const { items } = await h.ok('items.update', itemUpdate(item, { list_id: listId }));

      assert.equal(items[0].rank, item.rank);
    });

    it('refuses an item placed next to itself', async () => {
      const item = await h.item(listId, 'write');

      const reply = await h.call(
        'items.update',
        itemUpdate(item, { placement: { position: 'after', anchor_id: item.id } }),
      );

      assert.deepEqual([reply.body.error.kind, reply.body.error.index], ['invalid', 0]);
    });
  });

  describe('items.delete', () => {
    it('deletes the items and reports an unknown one without deleting any', async () => {
      const a = await h.item(listId, 'a');
      const b = await h.item(listId, 'b');

      const missing = await h.call('items.delete', { ids: [a.id, 99] });
      assert.deepEqual(
        [missing.status, missing.body.error.kind, missing.body.error.index, missing.body.error.id],
        [404, 'not_found', 1, 99],
      );
      assert.deepEqual(await h.titles(listId), ['a', 'b']);

      assert.equal(await h.ok('items.delete', { ids: [a.id, b.id] }), null);
      assert.deepEqual(await h.titles(listId), []);
    });

    it('refuses a repeated id and an empty batch', async () => {
      const a = await h.item(listId, 'a');

      const repeated = await h.call('items.delete', { ids: [a.id, a.id] });
      const empty = await h.call('items.delete', { ids: [] });

      assert.deepEqual(
        [repeated.body.error.kind, repeated.body.error.index, repeated.body.error.id],
        ['invalid', 1, a.id],
      );
      assert.equal(empty.body.error.kind, 'invalid');
      assert.deepEqual(await h.titles(listId), ['a']);
    });
  });
});
