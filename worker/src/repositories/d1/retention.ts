import { z } from 'zod';
import type { Retention, RetentionChange, RetentionSettings } from '../../domain/retention.ts';
import { queryOne } from './query.ts';

const retentionRow = z.object({
  archive_after_days: z.number().nullable(),
  delete_after_days: z.number().nullable(),
}) satisfies z.ZodType<Retention>;

const COLUMNS = Object.keys(retentionRow.shape).join(', ');

export class D1RetentionSettings implements RetentionSettings {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  get(): Promise<Retention> {
    return queryOne(this.#db.prepare(`SELECT ${COLUMNS} FROM settings`), retentionRow);
  }

  set(change: RetentionChange): Promise<Retention> {
    return queryOne(
      this.#db
        .prepare(
          `UPDATE settings SET archive_after_days = COALESCE(?, archive_after_days),
           delete_after_days = COALESCE(?, delete_after_days) RETURNING ${COLUMNS}`,
        )
        .bind(change.archive_after_days ?? null, change.delete_after_days ?? null),
      retentionRow,
    );
  }
}
