import { alreadyExists } from '../../domain/errors.ts';
import { foldCase } from '../../domain/fold.ts';
import { z } from 'zod';
import type { List, ListRepository, ListSummary, ListUpdate, NewList } from '../../domain/list.ts';
import { AUTHORSHIP_COLUMNS, authorshipRow, serializeMeta } from './authorship.ts';
import { isUniqueViolation } from './constraints.ts';
import { updateIfUnchanged } from './guard.ts';
import { execute, queryAll, queryExisting, queryOne, requireChange } from './query.ts';

const flag = z.number().transform((value) => value !== 0);

const listRow = z.object({
  id: z.number(),
  name: z.string(),
  assignee: z.string(),
  archived: flag,
  created_at: z.string(),
  updated_at: z.string(),
  ...authorshipRow,
});

const listSummaryRow = listRow.extend({
  open: z.number(),
  active: z.number(),
  closed: z.number(),
});

const COLUMNS = `id, name, assignee, archived, created_at, updated_at, ${AUTHORSHIP_COLUMNS}`;

const SUMMARIES = `
SELECT l.id, l.name, l.assignee, l.archived, l.created_at, l.updated_at,
       l.created_by, l.updated_by, l.meta,
       COALESCE(SUM(s.category = 'open'), 0) AS open,
       COALESCE(SUM(s.category = 'active'), 0) AS active,
       COALESCE(SUM(s.category = 'closed'), 0) AS closed
FROM lists l
LEFT JOIN items i ON i.list_id = l.id
LEFT JOIN statuses s ON s.key = i.status
GROUP BY l.id
ORDER BY l.id`;

export class D1ListRepository implements ListRepository {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async create(list: NewList): Promise<List> {
    const statement = this.#db
      .prepare(
        `INSERT INTO lists (name, name_fold, assignee, archived, created_at, updated_at, ${AUTHORSHIP_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
      )
      .bind(
        list.name,
        foldCase(list.name),
        list.assignee,
        list.archived ? 1 : 0,
        list.created_at,
        list.updated_at,
        list.created_by,
        list.updated_by,
        serializeMeta(list.meta),
      );
    try {
      return await queryOne(statement, listRow);
    } catch (error) {
      if (isUniqueViolation(error)) throw alreadyExists('list', list.name);
      throw error;
    }
  }

  async get(id: number): Promise<List> {
    return queryExisting(
      this.#db.prepare(`SELECT ${COLUMNS} FROM lists WHERE id = ?`).bind(id),
      listRow,
      'list',
      id,
    );
  }

  findByName(name: string): Promise<List> {
    return queryExisting(
      this.#db.prepare(`SELECT ${COLUMNS} FROM lists WHERE name_fold = ?`).bind(foldCase(name)),
      listRow,
      'list',
      name,
    );
  }

  all(): Promise<List[]> {
    return queryAll(this.#db.prepare(`SELECT ${COLUMNS} FROM lists ORDER BY id`), listRow);
  }

  summaries(): Promise<ListSummary[]> {
    return queryAll(this.#db.prepare(SUMMARIES), listSummaryRow);
  }

  async update(list: ListUpdate, expectedUpdatedAt: string): Promise<void> {
    const attempt = (expected: string) =>
      this.#db
        .prepare(
          `UPDATE lists SET name = ?, name_fold = ?, assignee = ?, archived = ?, updated_at = ?,
           updated_by = ?, meta = ? WHERE id = ? AND updated_at = ?`,
        )
        .bind(
          list.name,
          foldCase(list.name),
          list.assignee,
          list.archived ? 1 : 0,
          list.updated_at,
          list.updated_by,
          serializeMeta(list.meta),
          list.id,
          expected,
        );
    try {
      await updateIfUnchanged(this.#db, 'list', list.id, expectedUpdatedAt, attempt);
    } catch (error) {
      if (isUniqueViolation(error)) throw alreadyExists('list', list.name);
      throw error;
    }
  }

  async delete(id: number): Promise<void> {
    const changes = await execute(this.#db.prepare('DELETE FROM lists WHERE id = ?').bind(id));
    requireChange(changes, 'list', id);
  }
}
