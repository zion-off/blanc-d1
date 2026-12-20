import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { DomainError } from '../src/domain/errors.ts';
import { PLACEMENT_BUDGET_MS, retryDelay } from '../src/repositories/d1/contention.ts';
import { D1ItemRepository } from '../src/repositories/d1/items.ts';
import {
  createHarness,
  type Harness,
  listParams,
  newItem,
  TIME,
  updateEntry,
} from './support/harness.ts';

type Stored = {
  id: number;
  list_id: number;
  title: string;
  rank: string;
  updated_at: string;
  updated_by: string;
};

describe('placement', () => {
  let h: Harness;
  let listId: number;

  beforeEach(async () => {
    h = await createHarness();
    listId = (await h.ok('lists.create', listParams('Work'))).list.id;
  });

  // stored inserts items with the given ranks directly, as data written some
  // other way can have them.
  async function stored(...ranks: string[]): Promise<Stored[]> {
    const items = [];
    for (const [i, rank] of ranks.entries()) {
      await h.db
        .prepare(
          `INSERT INTO items (list_id, title, status, rank, created_at, updated_at, updated_by)
           VALUES (?, ?, 'todo', ?, ?, ?, 'bob')`,
        )
        .bind(listId, `item ${i}`, rank, TIME, TIME)
        .run();
      items.push(await h.stored(i + 1));
    }
    return items;
  }

  it('picks the ranks of the example session in the protocol', async () => {
    const { items } = await h.ok('items.create', {
      list_id: listId,
      placement: { position: 'bottom' },
      items: [newItem('Draft'), newItem('Review')],
    });
    const edit = (
      await h.ok('items.create', {
        list_id: listId,
        placement: { position: 'after', anchor_id: items[0].id },
        items: [newItem('Edit')],
      })
    ).items[0];

    const moved = await h.ok('items.update', {
      updates: [
        updateEntry(edit, { updated_at: '2026-03-04T05:06:10Z', placement: { position: 'top' } }),
      ],
    });

    assert.deepEqual(
      [...items, edit].map((item: Stored) => item.rank),
      ['a0', 'a1', 'a0V'],
    );
    assert.equal(moved.items[0].rank, 'Zz');
    assert.deepEqual(await h.titles(listId), ['Edit', 'Draft', 'Review']);
  });

  it('spreads a tie it places into, and reports the respaced items once each', async () => {
    const [first, second, third] = await stored('a0', 'a0', 'a0');
    const updatedAt = '2026-02-03T04:05:06Z';

    const reply = await h.ok('items.create', {
      list_id: listId,
      placement: { position: 'after', anchor_id: first!.id },
      items: [newItem('new', { updated_at: updatedAt, updated_by: 'alice' })],
    });

    assert.deepEqual(await h.titles(listId), ['item 0', 'new', 'item 1', 'item 2']);
    assert.equal(reply.items[0].rank, 'a0V');
    assert.deepEqual(
      reply.respaced.map((item: Stored) => [item.id, item.rank]),
      [
        [second!.id, 'a1'],
        [third!.id, 'a2'],
      ],
    );
    for (const item of reply.respaced) {
      assert.equal(item.updated_at, '2026-02-03T04:05:06.000001Z');
      assert.equal(item.updated_by, 'bob');
      assert.deepEqual(await h.stored(item.id), item);
    }
  });

  it('dates a respaced item one microsecond after its own updated_at when that is later', async () => {
    const [first] = await stored('a0', 'a0');

    const reply = await h.ok('items.create', {
      list_id: listId,
      placement: { position: 'after', anchor_id: first!.id },
      items: [newItem('new', { updated_at: '2020-01-01T00:00:00Z' })],
    });

    for (const item of reply.respaced) assert.equal(item.updated_at, '2026-01-02T03:04:05.123457Z');
  });

  it('shows an item updated by one entry and respaced by a later one in its final state in both', async () => {
    const [first, second, third] = await stored('a0', 'a0', 'a1');
    const later = '2026-02-03T04:05:06Z';
    const before = (await h.db
      .prepare('SELECT MAX(seq) AS seq FROM changes')
      .first<{ seq: number }>())!.seq;

    const reply = await h.ok('items.update', {
      updates: [
        updateEntry(second!, { title: 'renamed', updated_at: later }),
        updateEntry(third!, {
          updated_at: later,
          placement: { position: 'after', anchor_id: first!.id },
        }),
      ],
    });

    const final = await h.stored(second!.id);
    assert.deepEqual(
      [final.title, final.rank, final.updated_at],
      ['renamed', 'a1', '2026-02-03T04:05:06.000001Z'],
    );
    assert.deepEqual(reply.items[0], final);
    assert.deepEqual(reply.respaced, [final]);
    const { results } = await h.db
      .prepare('SELECT ref FROM changes WHERE seq > ? ORDER BY seq')
      .bind(before)
      .all<{ ref: string }>();
    assert.deepEqual(
      results.map((row) => row.ref).sort(),
      [String(second!.id), String(third!.id)].sort(),
    );
  });

  it('lets an entry edit an item an earlier entry respaced, never moving its updated_at back', async () => {
    const [first, second, third] = await stored('a0', 'a0', 'a1');
    const later = '2026-02-03T04:05:06Z';
    const before = (await h.db
      .prepare('SELECT MAX(seq) AS seq FROM changes')
      .first<{ seq: number }>())!.seq;

    const reply = await h.ok('items.update', {
      updates: [
        updateEntry(third!, {
          updated_at: later,
          placement: { position: 'after', anchor_id: first!.id },
        }),
        updateEntry(second!, { title: 'renamed', updated_at: later }),
      ],
    });

    const final = await h.stored(second!.id);
    assert.deepEqual([final.title, final.updated_at], ['renamed', '2026-02-03T04:05:06.000002Z']);
    assert.notEqual(final.rank, second!.rank);
    assert.deepEqual(reply.items[1], final);
    assert.deepEqual(reply.respaced, [final]);
    const { results } = await h.db
      .prepare(
        "SELECT record FROM changes WHERE seq > ? AND entity = 'item' AND ref = ? ORDER BY seq",
      )
      .bind(before, String(second!.id))
      .all<{ record: string }>();
    assert.deepEqual(JSON.parse(results.at(-1)!.record), final);
  });

  it('applies the entries of a batch in order, each on the state the ones before it left', async () => {
    const { items } = await h.ok('items.create', {
      list_id: listId,
      items: [newItem('a'), newItem('b'), newItem('c')],
    });
    const [a, b, c] = items as Stored[];
    const later = '2026-02-03T04:05:06Z';

    await h.ok('items.update', {
      updates: [
        updateEntry(c!, { updated_at: later, placement: { position: 'top' } }),
        updateEntry(a!, { updated_at: later, placement: { position: 'before', anchor_id: c!.id } }),
        updateEntry(b!, { updated_at: later, placement: { position: 'after', anchor_id: a!.id } }),
      ],
    });

    assert.deepEqual(await h.titles(listId), ['a', 'b', 'c']);
  });

  it('moves items between lists within one batch', async () => {
    const other = (await h.ok('lists.create', listParams('Home'))).list.id;
    const { items } = await h.ok('items.create', {
      list_id: listId,
      items: [newItem('a'), newItem('b')],
    });
    const [a, b] = items as Stored[];
    const later = '2026-02-03T04:05:06Z';

    const reply = await h.ok('items.update', {
      updates: [
        updateEntry(a!, { updated_at: later, list_id: other }),
        updateEntry(b!, { updated_at: later, list_id: other, placement: { position: 'top' } }),
      ],
    });

    assert.deepEqual(
      reply.items.map((item: Stored) => item.title),
      ['a', 'b'],
    );
    assert.deepEqual(await h.titles(listId), []);
    assert.deepEqual(await h.titles(other), ['b', 'a']);
  });

  it('places items written to one list at once without answering conflict', async () => {
    const items = new D1ItemRepository(h.db);
    const writes = await Promise.allSettled(
      Array.from({ length: 60 }, (_, i) =>
        items.create(listId, { position: 'bottom' }, [newItem(`item ${i}`)]),
      ),
    );

    assert.deepEqual(
      writes.filter((write) => write.status === 'rejected'),
      [],
    );
    assert.equal(new Set((await h.titles(listId)).map(String)).size, 60);
    const { results } = await h.db
      .prepare('SELECT rank FROM items WHERE list_id = ? GROUP BY rank HAVING count(*) > 1')
      .bind(listId)
      .all();
    assert.deepEqual(results, []);
  });

  it('gives up with an internal error, not conflict, when the list never stops changing', async () => {
    await h.item(listId, 'first');
    const batch = h.db.batch.bind(h.db);
    h.db.batch = (async (statements: D1PreparedStatement[]) => {
      const results = await batch(statements);
      await batch([
        h.db
          .prepare('UPDATE lists SET order_version = order_version + 1 WHERE id = ?')
          .bind(listId),
      ]);
      return results;
    }) as D1Database['batch'];
    let clock = 0;
    const items = new D1ItemRepository(h.db, {
      pause: async () => {},
      now: () => (clock += PLACEMENT_BUDGET_MS / 4),
    });

    await assert.rejects(
      items.create(listId, { position: 'bottom' }, [newItem('last')]),
      (error) => error instanceof Error && !(error instanceof DomainError),
    );
    assert.deepEqual(await h.titles(listId), ['first']);
  });

  // interfereOnce inserts an item at rank a1 of list right after the next
  // batch, the way another writer could between a read and a write.
  function interfereOnce(list: number): void {
    const batch = h.db.batch.bind(h.db);
    let interfered = false;
    h.db.batch = (async (statements: D1PreparedStatement[]) => {
      const results = await batch(statements);
      if (!interfered) {
        interfered = true;
        await batch([
          h.db
            .prepare(
              `INSERT INTO items (list_id, title, status, rank, created_at, updated_at)
               VALUES (?, 'sneaky', 'todo', 'a1', ?, ?)`,
            )
            .bind(list, TIME, TIME),
        ]);
      }
      return results;
    }) as D1Database['batch'];
  }

  it('plans again when another write changes the list between its read and its write', async () => {
    await h.item(listId, 'first');
    interfereOnce(listId);

    const { items } = await h.ok('items.create', { list_id: listId, items: [newItem('last')] });

    assert.equal(items[0].rank, 'a2');
    assert.deepEqual(await h.titles(listId), ['first', 'sneaky', 'last']);
  });

  it('plans a move again when another write changes the target list in between', async () => {
    const other = (await h.ok('lists.create', listParams('Home'))).list.id;
    const moving = await h.item(listId, 'moving');
    await h.item(other, 'first');
    interfereOnce(other);

    const { items } = await h.ok('items.update', {
      updates: [updateEntry(moving, { list_id: other, placement: { position: 'bottom' } })],
    });

    assert.equal(items[0].rank, 'a2');
    assert.deepEqual(await h.titles(other), ['first', 'sneaky', 'moving']);
  });
});

describe('retryDelay', () => {
  it('waits a random time up to a cap that doubles with each attempt', () => {
    const longest = (attempt: number) => retryDelay(attempt, () => 1);

    assert.equal(
      retryDelay(3, () => 0),
      0,
    );
    assert.equal(longest(2), 2 * longest(1));
    assert.equal(longest(3), 2 * longest(2));
    assert.equal(longest(40), longest(41));
  });
});
