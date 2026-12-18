import { alreadyExists, inUse } from '../../domain/errors.ts';
import { z } from 'zod';
import {
  categorySchema,
  type NewStatus,
  type Status,
  type StatusRepository,
} from '../../domain/status.ts';
import { isForeignKeyViolation, isUniqueViolation } from './constraints.ts';
import { execute, queryAll, queryExisting, queryOne, requireChange } from './query.ts';

const statusRow = z.object({
  key: z.string(),
  name: z.string(),
  category: categorySchema,
  builtin: z.number().transform((value) => value !== 0),
  position: z.number(),
});

const countRow = z.object({ count: z.number() });

const COLUMNS = 'key, name, category, builtin, position';

export class D1StatusRepository implements StatusRepository {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async create(status: NewStatus): Promise<Status> {
    const statement = this.#db
      .prepare(
        `INSERT INTO statuses (key, name, category, builtin, position)
         SELECT ?, ?, ?, 0, COALESCE(MAX(position) + 1, 0) FROM statuses
         RETURNING ${COLUMNS}`,
      )
      .bind(status.key, status.name, status.category);
    try {
      return await queryOne(statement, statusRow);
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
    return queryAll(
      this.#db.prepare(`SELECT ${COLUMNS} FROM statuses ORDER BY position, key`),
      statusRow,
    );
  }

  async delete(key: string): Promise<void> {
    let changes: number;
    try {
      changes = await execute(this.#db.prepare('DELETE FROM statuses WHERE key = ?').bind(key));
    } catch (error) {
      if (isForeignKeyViolation(error)) throw await this.#usedBy(key);
      throw error;
    }
    requireChange(changes, 'status', key);
  }

  async seed(statuses: readonly Status[]): Promise<number> {
    if (statuses.length === 0) return 0;
    const results = await this.#db.batch(
      statuses.map((status) =>
        this.#db
          .prepare(
            `INSERT INTO statuses (key, name, category, builtin, position)
             VALUES (?, ?, ?, 1, ?) ON CONFLICT (key) DO NOTHING`,
          )
          .bind(status.key, status.name, status.category, status.position),
      ),
    );
    return results.reduce((inserted, result) => inserted + result.meta.changes, 0);
  }

  async #usedBy(key: string) {
    const { count } = await queryOne(
      this.#db.prepare('SELECT COUNT(*) AS count FROM items WHERE status = ?').bind(key),
      countRow,
    );
    return inUse('status', key, `${count} items use it; move them to another status first`);
  }
}
