import { z } from 'zod';
import type { Change, ChangeLog, RecordedChange } from '../../domain/change.ts';
import { itemRecordSchema } from '../../domain/item.ts';
import { listRecordSchema } from '../../domain/list.ts';
import { statusRecordSchema } from '../../domain/status.ts';
import { execute, queryAll } from './query.ts';

// RECORDS reads the record a change carries, which the triggers in the
// migrations write as JSON.
const RECORDS = { list: listRecordSchema, item: itemRecordSchema, status: statusRecordSchema };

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

  async after(seq: number, limit: number): Promise<RecordedChange[]> {
    return queryAll(
      this.#db
        .prepare(
          `SELECT seq, entity, op, list_id, ref, previous_list_id, record
           FROM changes WHERE seq > ? ORDER BY seq LIMIT ?`,
        )
        .bind(seq, limit),
      changeRow,
    );
  }

  async discardThrough(seq: number): Promise<void> {
    await execute(this.#db.prepare('DELETE FROM changes WHERE seq <= ?').bind(seq));
  }
}
