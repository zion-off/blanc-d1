import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OnceSchemaMigrator, type SchemaMigrator } from '../src/domain/migrator.ts';
import { D1SchemaMigrator } from '../src/repositories/d1/schema.ts';
import { sqliteD1 } from './support/sqliteD1.ts';

function countingBatches(db: D1Database): { db: D1Database; batches: () => number } {
  let count = 0;
  const batch = db.batch.bind(db);
  const counted = {
    prepare: db.prepare.bind(db),
    batch: (statements: D1PreparedStatement[]) => {
      count++;
      return batch(statements);
    },
  } as unknown as D1Database;
  return { db: counted, batches: () => count };
}

describe('D1SchemaMigrator', () => {
  it('creates the tables in three round trips and then needs one to check them', async () => {
    const counted = countingBatches(sqliteD1());

    await new D1SchemaMigrator(counted.db).ensure();
    assert.equal(counted.batches(), 3);

    await new D1SchemaMigrator(counted.db).ensure();
    assert.equal(counted.batches(), 4);
  });

  it('can run twice at the same time against one database', async () => {
    const db = sqliteD1();

    await Promise.all([new D1SchemaMigrator(db).ensure(), new D1SchemaMigrator(db).ensure()]);

    const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    assert.ok(tables.results.some((row) => (row as { name: string }).name === 'items'));
  });
});

describe('OnceSchemaMigrator', () => {
  class Flaky implements SchemaMigrator {
    runs = 0;
    failures: number;

    constructor(failures: number) {
      this.failures = failures;
    }

    async ensure(): Promise<void> {
      this.runs++;
      if (this.failures-- > 0) throw new Error('database unavailable');
    }
  }

  it('runs the migration once for any number of callers', async () => {
    const inner = new Flaky(0);
    const once = new OnceSchemaMigrator(inner);

    await Promise.all([once.ensure(), once.ensure(), once.ensure()]);
    await once.ensure();

    assert.equal(inner.runs, 1);
  });

  it('tries again after a failure instead of remembering it', async () => {
    const inner = new Flaky(1);
    const once = new OnceSchemaMigrator(inner);

    await assert.rejects(once.ensure(), /database unavailable/);
    await once.ensure();
    await once.ensure();

    assert.equal(inner.runs, 2);
  });
});
