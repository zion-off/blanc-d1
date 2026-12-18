import { z } from 'zod';
import { changeSchema, type ChangeLog, type RecordedChange } from '../../domain/change.ts';
import { execute, queryAll } from './query.ts';

const recordedRow = changeSchema.extend({ seq: z.number().int().positive() });

export class D1ChangeLog implements ChangeLog {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async after(seq: number, limit: number): Promise<RecordedChange[]> {
    const rows = await queryAll(
      this.#db
        .prepare(
          'SELECT seq, entity, op, list_id, ref FROM changes WHERE seq > ? ORDER BY seq LIMIT ?',
        )
        .bind(seq, limit),
      recordedRow,
    );
    return rows.map(({ seq, ...change }) => ({ seq, change }));
  }

  async discardThrough(seq: number): Promise<void> {
    await execute(this.#db.prepare('DELETE FROM changes WHERE seq <= ?').bind(seq));
  }
}
