import { alreadyExists, inUse, notFound } from '../../domain/errors.ts';
import { z } from 'zod';
import {
  statusRecordSchema,
  type NewStatus,
  type Status,
  type StatusRepository,
} from '../../domain/status.ts';
import { isForeignKeyViolation, isUniqueViolation } from './constraints.ts';
import type { Written } from '../../domain/written.ts';
import { queryAll, queryExisting, queryOne, rowsOf } from './query.ts';
import { commit } from './write.ts';

const statusRow = statusRecordSchema.extend({
  builtin: z.number().transform((value) => value !== 0),
});

const countRow = z.object({ count: z.number() });

const COLUMNS = 'key, name, category, builtin, position';
const ALL = `SELECT ${COLUMNS} FROM statuses ORDER BY position, key`;

export class D1StatusRepository implements StatusRepository {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async create(status: NewStatus): Promise<Written<Status>> {
    const statement = this.#db
      .prepare(
        `INSERT INTO statuses (key, name, category, builtin, position)
         SELECT ?, ?, ?, 0, COALESCE(MAX(position) + 1, 0) FROM statuses
         RETURNING ${COLUMNS}`,
      )
      .bind(status.key, status.name, status.category);
    try {
      const { results, seq } = await commit(this.#db, [statement]);
      return { value: rowsOf(results[0], statusRow)[0]!, seq };
    } catch (error) {
      if (isUniqueViolation(error)) throw alreadyExists('status', status.key);
      throw error;
    }
  }

  get(key: string): Promise<Status> {
    return queryExisting(
      this.#db.prepare(`SELECT ${COLUMNS} FROM statuses WHERE key = ?`).bind(key),
      statusRow,
      'status',
      key,
    );
  }

  all(): Promise<Status[]> {
    return queryAll(this.#db.prepare(ALL), statusRow);
  }

  async delete(key: string): Promise<Written<null>> {
    let committed;
    try {
      committed = await commit(this.#db, [
        this.#db.prepare('DELETE FROM statuses WHERE key = ?').bind(key),
      ]);
    } catch (error) {
      if (isForeignKeyViolation(error)) throw await this.#usedBy(key);
      throw error;
    }
    if (committed.results[0]?.meta.changes === 0) throw notFound('status', key);
    return { value: null, seq: committed.seq };
  }

  // seed inserts the statuses that are missing and answers every status as
  // stored after it. Every blanc process seeds when it starts, so it reads
  // first and writes only when a status is missing. Another process may
  // insert it in between, which the insert ignores. Its seq is null when it
  // inserted nothing.
  async seed(statuses: readonly Status[]): Promise<Written<Status[]>> {
    const present = await this.all();
    const keys = new Set(present.map((status) => status.key));
    if (statuses.every((status) => keys.has(status.key))) return { value: present, seq: null };
    const { results, seq } = await commit(this.#db, [
      ...statuses.map((status) =>
        this.#db
          .prepare(
            `INSERT INTO statuses (key, name, category, builtin, position)
             VALUES (?, ?, ?, 1, ?) ON CONFLICT (key) DO NOTHING`,
          )
          .bind(status.key, status.name, status.category, status.position),
      ),
      this.#db.prepare(ALL),
    ]);
    const stored = rowsOf(results.pop(), statusRow);
    const inserted = results.reduce((count, result) => count + result.meta.changes, 0);
    return { value: stored, seq: inserted > 0 ? seq : null };
  }

  async #usedBy(key: string) {
    const { count } = await queryOne(
      this.#db.prepare('SELECT COUNT(*) AS count FROM items WHERE status = ?').bind(key),
      countRow,
    );
    return inUse('status', key, `${count} items use it; move them to another status first`);
  }
}
