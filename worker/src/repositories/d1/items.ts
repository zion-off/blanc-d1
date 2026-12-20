import { invalid } from '../../domain/errors.ts';
import { z } from 'zod';
import {
  filterMatcher,
  type Item,
  type ItemFilter,
  type ItemRepository,
  type ItemUpdate,
  type NewItem,
} from '../../domain/item.ts';
import { AUTHORSHIP_COLUMNS, authorshipRow, serializeMeta } from './authorship.ts';
import { isForeignKeyViolation } from './constraints.ts';
import { updateIfUnchanged } from './guard.ts';
import { execute, queryAll, queryExisting, queryOne, requireChange } from './query.ts';

const itemRow = z.object({
  id: z.number(),
  list_id: z.number(),
  title: z.string(),
  notes: z.string(),
  status: z.string(),
  assignee: z.string(),
  rank: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  ...authorshipRow,
});

const COLUMNS = `id, list_id, title, notes, status, assignee, rank, created_at, updated_at, ${AUTHORSHIP_COLUMNS}`;

function missingReference(item: Pick<Item, 'list_id' | 'status'>) {
  return invalid(`list ${item.list_id} or status "${item.status}" does not exist`);
}

export class D1ItemRepository implements ItemRepository {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async create(item: NewItem): Promise<Item> {
    const statement = this.#db
      .prepare(
        `INSERT INTO items (list_id, title, notes, status, assignee, rank, created_at, updated_at, ${AUTHORSHIP_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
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
      return await queryOne(statement, itemRow);
    } catch (error) {
      if (isForeignKeyViolation(error)) throw missingReference(item);
      throw error;
    }
  }

  get(id: number): Promise<Item> {
    return queryExisting(
      this.#db.prepare(`SELECT ${COLUMNS} FROM items WHERE id = ?`).bind(id),
      itemRow,
      'item',
      id,
    );
  }

  async byList(listId: number, filter: ItemFilter): Promise<Item[]> {
    const conditions = ['list_id = ?'];
    const params: (string | number)[] = [listId];
    const statuses = filter.statuses ?? [];
    if (statuses.length > 0) {
      conditions.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    const sql = `SELECT ${COLUMNS} FROM items WHERE ${conditions.join(' AND ')} ORDER BY rank, id`;
    const items = await queryAll(this.#db.prepare(sql).bind(...params), itemRow);
    return items.filter(filterMatcher(filter));
  }

  async update(item: ItemUpdate, expectedUpdatedAt: string): Promise<void> {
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
      await updateIfUnchanged(this.#db, 'item', item.id, expectedUpdatedAt, attempt);
    } catch (error) {
      if (isForeignKeyViolation(error)) throw missingReference(item);
      throw error;
    }
  }

  async delete(id: number): Promise<void> {
    const changes = await execute(this.#db.prepare('DELETE FROM items WHERE id = ?').bind(id));
    requireChange(changes, 'item', id);
  }
}
