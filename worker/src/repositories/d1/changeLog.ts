import { z } from 'zod';
import type { Change, ChangeLog, LogWindow } from '../../domain/change.ts';
import { itemRecordSchema } from '../../domain/item.ts';
import { listRecordSchema } from '../../domain/list.ts';
import { statusRecordSchema } from '../../domain/status.ts';
import { rowsOf } from './query.ts';

// RECORDS reads the record a change carries, which the triggers in the
// migrations write as JSON.
const RECORDS = { list: listRecordSchema, item: itemRecordSchema, status: statusRecordSchema };

const boundsRow = z.object({ trimmed_through: z.number(), head: z.number() });

const changeRow = z
  .object({
    seq: z.number().int().positive(),
    entity: z.enum(['list', 'item', 'status']),
    op: z.enum(['created', 'updated', 'deleted']),
    list_id: z.number().int().nonnegative(),
    ref: z.string(),
    previous_list_id: z.number().int().positive().nullable(),
    record: z.string().nullable(),
  })
  .transform(({ seq, record, previous_list_id, ...base }) => {
    const change: Change = { ...base };
    if (previous_list_id !== null) change.previous_list_id = previous_list_id;
    if (record !== null)
      Object.assign(change, { [base.entity]: RECORDS[base.entity].parse(JSON.parse(record)) });
    return { seq, change };
  });

export class D1ChangeLog implements ChangeLog {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async read(after: number, limit: number): Promise<LogWindow> {
    const [bounds, changes] = await this.#db.batch([
      this.#db.prepare(
        `SELECT trimmed_through, MAX(trimmed_through, COALESCE((SELECT MAX(seq) FROM changes), 0)) AS head
         FROM change_log`,
      ),
      this.#db
        .prepare(
          `SELECT seq, entity, op, list_id, ref, previous_list_id, record
           FROM changes WHERE seq > ? ORDER BY seq LIMIT ?`,
        )
        .bind(after, limit),
    ]);
    const [{ trimmed_through, head }] = rowsOf(bounds, boundsRow) as [z.output<typeof boundsRow>];
    return { trimmedThrough: trimmed_through, head, changes: rowsOf(changes, changeRow) };
  }

  async trim(olderThan: number, keep: number): Promise<boolean> {
    const [, , remaining] = await this.#db.batch([
      this.#db
        .prepare(
          `UPDATE change_log SET trimmed_through = MAX(trimmed_through,
             COALESCE((SELECT MAX(seq) FROM changes WHERE recorded_at < ?), 0),
             COALESCE((SELECT MAX(seq) FROM changes), 0) - ?)`,
        )
        .bind(olderThan, keep),
      this.#db.prepare('DELETE FROM changes WHERE seq <= (SELECT trimmed_through FROM change_log)'),
      this.#db.prepare('SELECT EXISTS (SELECT 1 FROM changes) AS remaining'),
    ]);
    return rowsOf(remaining, z.object({ remaining: z.number() }))[0]?.remaining === 1;
  }
}
