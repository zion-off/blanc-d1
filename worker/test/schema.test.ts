import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OnceSchemaMigrator, type SchemaMigrator } from '../src/domain/migrator.ts';
import { MIGRATIONS } from '../src/repositories/d1/migrations.ts';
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
  it('applies each migration in one round trip, after one that reads the state, and then needs one to check', async () => {
    const counted = countingBatches(sqliteD1());

    await new D1SchemaMigrator(counted.db).ensure();
    assert.equal(counted.batches(), 1 + MIGRATIONS.length);

    await new D1SchemaMigrator(counted.db).ensure();
    assert.equal(counted.batches(), 2 + MIGRATIONS.length);
  });

  it('can run twice at the same time against one database', async () => {
    const db = sqliteD1();

    await Promise.all([new D1SchemaMigrator(db).ensure(), new D1SchemaMigrator(db).ensure()]);

    const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    assert.ok(tables.results.some((row) => (row as { name: string }).name === 'items'));
  });
});

describe('D1SchemaMigrator when another isolate wins', () => {
  const create = { id: 1, statements: ['CREATE TABLE marker (id INTEGER)'] };

  it('carries on when the migration it lost is recorded', async () => {
    const db = sqliteD1();
    const loser = new D1SchemaMigrator(db, [
      {
        ...create,
        derive: async (database) => {
          await new D1SchemaMigrator(database, [create]).ensure();
          return [];
        },
      },
    ]);

    await assert.doesNotReject(loser.ensure());
  });

  it('reports a failure that nobody else recorded', async () => {
    const migrator = new D1SchemaMigrator(sqliteD1(), [
      { id: 1, statements: ['CREATE TABLE broken ('] },
    ]);

    await assert.rejects(migrator.ensure());
  });
});

describe('migration of lists stored before names were folded', () => {
  it('folds every stored name and renames the later of two that fold alike', async () => {
    const db = sqliteD1();
    await new D1SchemaMigrator(db, MIGRATIONS.slice(0, 2)).ensure();
    for (const name of ['Über', 'über', 'Über (2)', 'ΟΔΥΣΣΕΥΣ', 'οδυσσευς', 'plain']) {
      await db
        .prepare('INSERT INTO lists (name, created_at, updated_at) VALUES (?, ?, ?)')
        .bind(name, '2026-01-02T03:04:05Z', '2026-01-02T03:04:05Z')
        .run();
    }

    await new D1SchemaMigrator(db).ensure();

    const { results } = await db.prepare('SELECT name, name_fold FROM lists ORDER BY id').all();
    assert.deepEqual(
      results.map((row) => ({ ...row })),
      [
        { name: 'Über', name_fold: 'ÜBER' },
        { name: 'über (3)', name_fold: 'ÜBER (3)' },
        { name: 'Über (2)', name_fold: 'ÜBER (2)' },
        { name: 'ΟΔΥΣΣΕΥΣ', name_fold: 'ΟΔΥΣΣΕΥΣ' },
        { name: 'οδυσσευς (2)', name_fold: 'ΟΔΥΣΣΕΥΣ (2)' },
        { name: 'plain', name_fold: 'PLAIN' },
      ],
    );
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

describe('migration of rows stored before authorship and metadata', () => {
  const stamp = '2026-01-02T03:04:05Z';

  async function legacyDatabase() {
    const db = sqliteD1();
    await new D1SchemaMigrator(db, MIGRATIONS.slice(0, 4)).ensure();
    await db
      .prepare(
        "INSERT INTO statuses (key, name, category, builtin, position) VALUES ('todo', 'To do', 'open', 1, 0)",
      )
      .run();
    await db
      .prepare(
        "INSERT INTO lists (name, name_fold, created_at, updated_at) VALUES ('Work', 'work', ?, ?)",
      )
      .bind(stamp, stamp)
      .run();
    await db
      .prepare(
        "INSERT INTO items (list_id, title, status, rank, created_at, updated_at) VALUES (1, 'write', 'todo', 'a0', ?, ?)",
      )
      .bind(stamp, stamp)
      .run();
    return db;
  }

  it('gives existing lists and items the user author and empty metadata', async () => {
    const db = await legacyDatabase();

    await new D1SchemaMigrator(db).ensure();

    for (const table of ['lists', 'items']) {
      const row = await db.prepare(`SELECT created_by, updated_by, meta FROM ${table}`).first();
      assert.deepEqual({ ...row }, { created_by: 'user', updated_by: 'user', meta: '{}' });
    }
  });

  it('keeps recording a change when a migrated row is updated', async () => {
    const db = await legacyDatabase();
    await new D1SchemaMigrator(db).ensure();
    await db.prepare('DELETE FROM changes').run();

    await db.prepare("UPDATE items SET title = 'rewrite', updated_by = 'sam'").run();
    await db.prepare("UPDATE lists SET name = 'Office', updated_by = 'sam'").run();

    const { results } = await db.prepare('SELECT entity, op, list_id, ref FROM changes').all();
    assert.deepEqual(
      results.map((row) => ({ ...row })),
      [
        { entity: 'item', op: 'updated', list_id: 1, ref: '1' },
        { entity: 'list', op: 'updated', list_id: 1, ref: '1' },
      ],
    );
  });
});
