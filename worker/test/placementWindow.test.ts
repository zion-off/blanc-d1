import assert from 'node:assert/strict';
import { test } from 'node:test';
import { itemInputSchema, itemUpdateSchema } from '../src/domain/item.ts';
import { planCreate, planUpdates } from '../src/domain/itemPlan.ts';
import type { Placement } from '../src/domain/rank/place.ts';
import { readSnapshot, windowItems, type Scope } from '../src/repositories/d1/itemSnapshot.ts';
import {
  createHarness,
  itemUpdate,
  listParams,
  newItem,
  rowsReturned,
  TIME,
  type Harness,
} from './support/harness.ts';

// Lists with ties, so that anchored placements have to respace.
const RANKS = [['V'], ['V', 'V'], ['F', 'V', 'V', 'V', 'k'], ['V', 'V', 'k'], ['F', 'k', 'k'], []];

function outcome(plan: () => unknown) {
  try {
    return { plan: plan() };
  } catch (error) {
    return { error: String(error) };
  }
}

test('a window plans the same write as the whole list', async () => {
  for (const ranks of RANKS) {
    const h = await createHarness();
    const list = (await h.ok('lists.create', listParams('work'))).list.id;
    const other = (await h.ok('lists.create', listParams('home'))).list.id;
    const inList = await insert(h, list, ranks);
    const ids = [...inList, ...(await insert(h, other, ['V']))];
    const placements: Placement[] = [
      { position: 'top' },
      { position: 'bottom' },
      ...[...ids, 999].flatMap((anchor_id) => [
        { position: 'before', anchor_id },
        { position: 'after', anchor_id },
      ]),
    ];
    for (const placement of placements) {
      const input = itemInputSchema.parse(newItem('n'));
      const create = async (scope: Scope) => {
        const request = { scope, itemIds: [], statuses: ['todo'] };
        const snapshot = await readSnapshot(h.db, request);
        return outcome(() => planCreate(list, placement, [input, input], snapshot));
      };
      assert.deepEqual(
        await create({ kind: 'window', window: { listId: list, placement } }),
        await create({ kind: 'lists', listIds: [list], listsOfItems: [] }),
        `create in ${ranks} at ${JSON.stringify(placement)}`,
      );
      // Move every item: within its list, and into it from the other one. An
      // item already in the list is also moved without naming the list.
      for (const id of ids) {
        const listIds = inList.includes(id) ? [list, null] : [list];
        for (const listId of listIds) {
          const update = itemUpdateSchema.parse({
            ...newItem('n'),
            id,
            list_id: listId ?? undefined,
            // The schema refuses an item as its own anchor.
            placement: placement.anchor_id === id ? undefined : placement,
            expected_updated_at: TIME,
          });
          const move = async (scope: Scope) => {
            const request = { scope, itemIds: [id], statuses: ['todo'] };
            const snapshot = await readSnapshot(h.db, request);
            return outcome(() => planUpdates([{ ...update, placement }], snapshot));
          };
          assert.deepEqual(
            await move({ kind: 'window', window: { listId, movingId: id, placement } }),
            await move({ kind: 'lists', listIds: [list], listsOfItems: [id] }),
            `move ${id} to list ${listId} in ${ranks} at ${JSON.stringify(placement)}`,
          );
        }
      }
    }
  }
});

test('a window returns few items however long the list is', async () => {
  const h = await createHarness();
  const list = (await h.ok('lists.create', listParams('work'))).list.id;
  const ids = await insert(h, list, distinctRanks(2000));
  const placements: Placement[] = [
    { position: 'top' },
    { position: 'bottom' },
    { position: 'before', anchor_id: ids[999] },
    { position: 'after', anchor_id: ids[999] },
  ];
  for (const placement of placements) {
    const { results } = await windowItems(h.db, { listId: list, placement }).all();
    assert.ok(results.length <= 3, `${placement.position} returned ${results.length} items`);
  }
});

test('a placement reads the tied items only when it has to respace them', async () => {
  const h = await createHarness();
  const list = (await h.ok('lists.create', listParams('work'))).list.id;
  const ids = await insert(h, list, ['F', ...Array<string>(50).fill('V'), 'k']);
  const read = async (position: string, anchor_id: number) => {
    const placement = { position, anchor_id };
    return (await windowItems(h.db, { listId: list, placement }).all()).results.length;
  };
  const [first, middle, last] = [ids[1]!, ids[25]!, ids[50]!];
  assert.equal(await read('before', first), 3);
  assert.equal(await read('after', last), 3);
  for (const anchor of [middle, last]) assert.equal(await read('before', anchor), 52);
  for (const anchor of [middle, first]) assert.equal(await read('after', anchor), 52);
});

test('creating and moving one item return only the items around its place', async () => {
  const h = await createHarness();
  const list = (await h.ok('lists.create', listParams('work'))).list.id;
  const ids = await insert(h, list, distinctRanks(100));
  const moved = await h.stored(ids[10]!);
  const placement = { position: 'before', anchor_id: ids[60] };
  for (const write of [
    () => h.item(list, 'new'),
    () => h.ok('items.update', itemUpdate(moved, { placement })),
  ]) {
    const rows = await rowsReturned(h.db, write);
    assert.ok(rows < 15, `the write was answered ${rows} rows`);
  }
});

test('a move to another list without a placement goes to its bottom', async () => {
  const h = await createHarness();
  const work = (await h.ok('lists.create', listParams('work'))).list.id;
  const home = (await h.ok('lists.create', listParams('home'))).list.id;
  await insert(h, home, ['a0', 'a1', 'a2']);
  const item = await h.item(work, 'moved');
  const reply = await h.ok('items.update', itemUpdate(item, { list_id: home }));
  assert.ok(reply.items[0].rank > 'a2', `rank ${reply.items[0].rank} is not at the bottom`);
  assert.deepEqual(await h.titles(home), ['t', 't', 't', 'moved']);
});

function distinctRanks(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `a0${String(i).padStart(4, '0')}1`);
}

async function insert(h: Harness, listId: number, ranks: readonly string[]): Promise<number[]> {
  const ids: number[] = [];
  for (const rank of ranks) {
    const row = await h.db
      .prepare(
        `INSERT INTO items (list_id, title, status, rank, created_at, updated_at)
         VALUES (?, 't', 'todo', ?, ?, ?) RETURNING id`,
      )
      .bind(listId, rank, TIME, TIME)
      .first<{ id: number }>();
    ids.push(row!.id);
  }
  return ids;
}
