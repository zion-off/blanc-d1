import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

const MAX_BOUND_PARAMETERS = 100;

export function sqliteD1(): D1Database {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');

  const prepare = (sql: string, params: SQLInputValue[] = []) => ({
    bind: (...values: SQLInputValue[]) => {
      if (values.length > MAX_BOUND_PARAMETERS) {
        throw new Error('D1_ERROR: too many SQL variables');
      }
      return prepare(sql, values);
    },
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    exec: async () => {
      const statement = db.prepare(sql);
      if (statement.columns().length > 0) {
        return { results: statement.all(...params), meta: { changes: 0 } };
      }
      return { results: [], meta: { changes: Number(statement.run(...params).changes) } };
    },
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...params).changes) } }),
  });

  let queue: Promise<unknown> = Promise.resolve();

  const runBatch = async (statements: ReturnType<typeof prepare>[]) => {
    db.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.exec());
      db.exec('COMMIT');
      return results;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  const batch = (statements: ReturnType<typeof prepare>[]) => {
    const run = queue.then(() => runBatch(statements));
    queue = run.catch(() => undefined);
    return run;
  };

  return { prepare, batch } as unknown as D1Database;
}
