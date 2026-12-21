import { z } from 'zod';
import type { Snapshot, StoredItem } from '../../domain/itemPlan.ts';
import { jsonParam, rowsOf } from './query.ts';

// SnapshotRequest names what a write reads: the lists it places items in,
// given directly or as the lists that some items are in, the items it
// changes and the statuses it uses.
export type SnapshotRequest = {
  listIds: readonly number[];
  listsOfItems: readonly number[];
  itemIds: readonly number[];
  statuses: readonly string[];
};

const LISTS = `SELECT value FROM json_each(?1)
  UNION SELECT list_id FROM items WHERE id IN (SELECT value FROM json_each(?2))`;

const listRow = z.object({ id: z.number(), order_version: z.number() });
const storedRow = z.object({
  id: z.number(),
  list_id: z.number(),
  rank: z.string(),
  updated_at: z.string(),
});
const statusRow = z.object({ key: z.string() });

// readSnapshot reads a request in one round trip, as one transaction.
export async function readSnapshot(db: D1Database, request: SnapshotRequest): Promise<Snapshot> {
  const lists = jsonParam(request.listIds);
  const listsOfItems = jsonParam(request.listsOfItems);
  const [listResult, itemResult, statusResult] = await db.batch([
    db
      .prepare(`SELECT id, order_version FROM lists WHERE id IN (${LISTS})`)
      .bind(lists, listsOfItems),
    db
      .prepare(
        `SELECT id, list_id, rank, updated_at FROM items
         WHERE list_id IN (${LISTS}) OR id IN (SELECT value FROM json_each(?3))
         ORDER BY list_id, rank, id`,
      )
      .bind(lists, listsOfItems, jsonParam(request.itemIds)),
    db
      .prepare('SELECT key FROM statuses WHERE key IN (SELECT value FROM json_each(?))')
      .bind(jsonParam(request.statuses)),
  ]);
  const items: StoredItem[] = rowsOf(itemResult, storedRow);
  return {
    lists: new Map(
      rowsOf(listResult, listRow).map((list) => [
        list.id,
        { version: list.order_version, items: items.filter((item) => item.list_id === list.id) },
      ]),
    ),
    items: new Map(items.map((item) => [item.id, item])),
    statuses: new Set(rowsOf(statusResult, statusRow).map((status) => status.key)),
  };
}
