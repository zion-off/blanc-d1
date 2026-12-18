import { invalid } from '../../domain/errors.ts';
import { z } from 'zod';
import type { Item, ItemFilter, ItemRepository, ItemUpdate, NewItem } from '../../domain/item.ts';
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
});

const COLUMNS = 'id, list_id, title, notes, status, assignee, rank, created_at, updated_at';

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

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
        `INSERT INTO items (list_id, title, notes, status, assignee, rank, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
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

  byList(listId: number, filter: ItemFilter): Promise<Item[]> {
    const conditions = ['list_id = ?'];
    const params: (string | number)[] = [listId];
    const statuses = filter.statuses ?? [];
    if (statuses.length > 0) {
      conditions.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    if (filter.assignee !== undefined && filter.assignee !== '') {
      conditions.push('assignee = ? COLLATE NOCASE');
      params.push(filter.assignee);
    }
    if (filter.text !== undefined && filter.text !== '') {
      conditions.push("(title LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\')");
      const pattern = `%${escapeLike(filter.text)}%`;
      params.push(pattern, pattern);
    }
    const sql = `SELECT ${COLUMNS} FROM items WHERE ${conditions.join(' AND ')} ORDER BY rank, id`;
    return queryAll(this.#db.prepare(sql).bind(...params), itemRow);
  }

  async update(item: ItemUpdate, expectedUpdatedAt: string): Promise<void> {
    const attempt = (expected: string) =>
      this.#db
        .prepare(
          `UPDATE items SET list_id = ?, title = ?, notes = ?, status = ?, assignee = ?, rank = ?,
           updated_at = ? WHERE id = ? AND updated_at = ?`,
        )
        .bind(
          item.list_id,
          item.title,
          item.notes,
          item.status,
          item.assignee,
          item.rank,
          item.updated_at,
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
