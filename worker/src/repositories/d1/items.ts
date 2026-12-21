import { invalid, notFound } from '../../domain/errors.ts';
import {
  filterMatcher,
  type Item,
  type ItemFilter,
  type ItemRepository,
  type ItemUpdate,
  type NewItem,
} from '../../domain/item.ts';
import type { Written } from '../../domain/written.ts';
import { AUTHORSHIP_COLUMNS, serializeMeta } from './authorship.ts';
import { isForeignKeyViolation } from './constraints.ts';
import { updateIfUnchanged } from './guard.ts';
import { itemColumns, itemRow } from './itemRows.ts';
import { jsonParam, queryAll, rowsOf } from './query.ts';
import { commit } from './write.ts';

function missingReference(item: Pick<Item, 'list_id' | 'status'>) {
  return invalid(`list ${item.list_id} or status "${item.status}" does not exist`);
}

export class D1ItemRepository implements ItemRepository {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async create(item: NewItem): Promise<Written<Item>> {
    const statement = this.#db
      .prepare(
        `INSERT INTO items (list_id, title, notes, status, assignee, rank, created_at, updated_at, ${AUTHORSHIP_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${itemColumns()}`,
      )
      .bind(
        item.list_id,
        item.title,
        item.notes,
        item.status,
        item.assignee,
        item.rank,
        item.created_at,
        item.updated_at,
        item.created_by,
        item.updated_by,
        serializeMeta(item.meta),
      );
    try {
      const { results, seq } = await commit(this.#db, [statement]);
      return { value: rowsOf(results[0], itemRow)[0]!, seq };
    } catch (error) {
      if (isForeignKeyViolation(error)) throw missingReference(item);
      throw error;
    }
  }

  async get(ids: readonly number[]): Promise<Item[]> {
    const wanted = [...new Set(ids)];
    const rows = await queryAll(
      this.#db
        .prepare(`SELECT ${itemColumns()} FROM items WHERE id IN (SELECT value FROM json_each(?))`)
        .bind(jsonParam(wanted)),
      itemRow,
    );
    const byId = new Map(rows.map((item) => [item.id, item]));
    return wanted.flatMap((id) => byId.get(id) ?? []);
  }

  async byList(listId: number, filter: ItemFilter): Promise<Item[]> {
    const conditions = ['list_id = ?'];
    const params: (string | number)[] = [listId];
    const statuses = filter.statuses ?? [];
    if (statuses.length > 0) {
      conditions.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    const sql = `SELECT ${itemColumns()} FROM items WHERE ${conditions.join(' AND ')} ORDER BY rank, id`;
    const items = await queryAll(this.#db.prepare(sql).bind(...params), itemRow);
    return items.filter(filterMatcher(filter));
  }

  async update(item: ItemUpdate, expectedUpdatedAt: string): Promise<Written<null>> {
    const attempt = (expected: string) =>
      this.#db
        .prepare(
          `UPDATE items SET list_id = ?, title = ?, notes = ?, status = ?, assignee = ?, rank = ?,
           updated_at = ?, created_by = ?, updated_by = ?, meta = ? WHERE id = ? AND updated_at = ?`,
        )
        .bind(
          item.list_id,
          item.title,
          item.notes,
          item.status,
          item.assignee,
          item.rank,
          item.updated_at,
          item.created_by,
          item.updated_by,
          serializeMeta(item.meta),
          item.id,
          expected,
        );
    try {
      const seq = await updateIfUnchanged(this.#db, 'item', item.id, expectedUpdatedAt, attempt);
      return { value: null, seq };
    } catch (error) {
      if (isForeignKeyViolation(error)) throw missingReference(item);
      throw error;
    }
  }

  async delete(id: number): Promise<Written<null>> {
    const { results, seq } = await commit(this.#db, [
      this.#db.prepare('DELETE FROM items WHERE id = ?').bind(id),
    ]);
    if (results[0]?.meta.changes === 0) throw notFound('item', id);
    return { value: null, seq };
  }
}
