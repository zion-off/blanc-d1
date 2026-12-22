import { z } from 'zod';
import type { Snapshot, StoredItem } from '../../domain/itemPlan.ts';
import type { Placement } from '../../domain/rank/place.ts';
import { jsonParam, rowsOf } from './query.ts';

// SnapshotRequest names what a write reads: what to read of the lists it
// places items in, the items it changes and the statuses it uses.
export type SnapshotRequest = {
  scope: Scope;
  itemIds: readonly number[];
  statuses: readonly string[];
};

// Scope is either whole lists, given directly or as the lists that some items
// are in, or the window around the one place a write puts items.
export type Scope =
  | { kind: 'lists'; listIds: readonly number[]; listsOfItems: readonly number[] }
  | { kind: 'window'; window: Window };

// Window is one placement, in a given list when creating. When moving an item,
// a null list is the one the item is already in.
export type Window = { placement: Placement } & (
  { listId: number; movingId?: undefined } | { listId: number | null; movingId: number }
);

const LISTS = `SELECT value FROM json_each(?1)
  UNION SELECT list_id FROM items WHERE id IN (SELECT value FROM json_each(?2))`;

// The queries of a window take ?1 the list, ?2 the moving item and ?3 the
// anchor. Each reads through the index items_list_rank and stops early.
const TARGET = 'COALESCE(?1, (SELECT list_id FROM items WHERE id = ?2))';
const SIBLINGS = `SELECT id, list_id, rank, updated_at FROM items
  WHERE list_id = ${TARGET} AND id <> ?2`;
const ANCHOR = `(SELECT rank FROM items WHERE id = ?3 AND id <> ?2 AND list_id = ${TARGET})`;

// windowItems reads a run of a list that place() answers the same for as for
// the whole list: the first or last item, or the anchor with the nearest item
// of a lower and of a higher rank. The other items sharing the anchor's rank
// are read only when one of them is next to the gap, since place() then
// respaces them all.
export function windowItems(db: D1Database, window: Window): D1PreparedStatement {
  const { listId, movingId = 0, placement } = window;
  if (placement.position === 'top') {
    return db.prepare(`${SIBLINGS} ORDER BY rank, id LIMIT 1`).bind(listId, movingId);
  }
  if (placement.position === 'bottom') {
    return db.prepare(`${SIBLINGS} ORDER BY rank DESC, id DESC LIMIT 1`).bind(listId, movingId);
  }
  const gapSide = placement.position === 'before' ? '<' : '>';
  const tiedGap = `EXISTS (SELECT 1 FROM items
    WHERE list_id = ${TARGET} AND rank = ${ANCHOR} AND id ${gapSide} ?3 AND id <> ?2)`;
  return db
    .prepare(
      `SELECT * FROM (${SIBLINGS} AND rank < ${ANCHOR} ORDER BY rank DESC, id DESC LIMIT 1)
       UNION ALL SELECT * FROM (${SIBLINGS} AND rank = ${ANCHOR} AND id = ?3)
       UNION ALL SELECT * FROM (${SIBLINGS} AND rank = ${ANCHOR} AND id <> ?3 AND ${tiedGap})
       UNION ALL SELECT * FROM (${SIBLINGS} AND rank > ${ANCHOR} ORDER BY rank, id LIMIT 1)
       ORDER BY rank, id`,
    )
    .bind(listId, movingId, placement.anchor_id ?? 0);
}

function scopeStatements(
  db: D1Database,
  scope: Scope,
): [lists: D1PreparedStatement, siblings: D1PreparedStatement] {
  if (scope.kind === 'window') {
    const { listId, movingId = 0 } = scope.window;
    return [
      db.prepare(`SELECT id, order_version FROM lists WHERE id = ${TARGET}`).bind(listId, movingId),
      windowItems(db, scope.window),
    ];
  }
  const lists = jsonParam(scope.listIds);
  const listsOfItems = jsonParam(scope.listsOfItems);
  return [
    db
      .prepare(`SELECT id, order_version FROM lists WHERE id IN (${LISTS})`)
      .bind(lists, listsOfItems),
    db
      .prepare(
        `SELECT id, list_id, rank, updated_at FROM items
         WHERE list_id IN (${LISTS}) ORDER BY list_id, rank, id`,
      )
      .bind(lists, listsOfItems),
  ];
}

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
  const named = jsonParam(request.itemIds);
  const [listResult, siblingResult, namedResult, statusResult] = await db.batch([
    ...scopeStatements(db, request.scope),
    db
      .prepare(
        `SELECT id, list_id, rank, updated_at FROM items
         WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .bind(named),
    db
      .prepare('SELECT key FROM statuses WHERE key IN (SELECT value FROM json_each(?))')
      .bind(jsonParam(request.statuses)),
  ]);
  const siblings: StoredItem[] = rowsOf(siblingResult, storedRow);
  const byList = new Map<number, StoredItem[]>();
  for (const item of siblings) {
    const items = byList.get(item.list_id);
    if (items === undefined) byList.set(item.list_id, [item]);
    else items.push(item);
  }
  return {
    lists: new Map(
      rowsOf(listResult, listRow).map((list) => [
        list.id,
        { version: list.order_version, items: byList.get(list.id) ?? [] },
      ]),
    ),
    items: new Map([...siblings, ...rowsOf(namedResult, storedRow)].map((item) => [item.id, item])),
    statuses: new Set(rowsOf(statusResult, statusRow).map((status) => status.key)),
  };
}
