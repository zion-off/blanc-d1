import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { OnceSchemaMigrator, type SchemaMigrator } from '../src/domain/migrator.ts';
import { MIGRATIONS } from '../src/repositories/d1/migrations.ts';
import { D1SchemaMigrator } from '../src/repositories/d1/schema.ts';
import { migrate } from './support/migrations.ts';
import { sqliteD1 } from './support/sqliteD1.ts';

const SCHEMA_0_3_0 = readFileSync(
  join(import.meta.dirname, 'fixtures', 'schema-0.3.0.sql'),
  'utf8',
);

const ROWS_0_3_0 = `
INSERT INTO statuses (key, name, category, builtin, position) VALUES
  ('todo', 'To do', 'open', 1, 0), ('waiting', 'Waiting', 'active', 0, 3);
INSERT INTO lists (name, name_fold, created_at, updated_at) VALUES
  ('Work', 'work', '2026-01-02T03:04:05Z', '2026-01-02T03:04:05Z'),
  ('über', 'über', '2026-01-02T03:04:05Z', '2026-01-02T03:04:05Z');
INSERT INTO items (list_id, title, status, assignee, rank, created_at, updated_at) VALUES
  (1, 'one', 'todo', 'Zion', 'a0', '2026-01-02T03:04:05Z', '2026-01-02T03:04:05Z'),
  (2, 'two', 'waiting', 'ünal', 'a0', '2026-01-02T03:04:05Z', '2026-01-02T03:04:05Z');
UPDATE items SET list_id = 1 WHERE id = 2;
`;

type SchemaObject = { type: string; name: string; tbl_name: string; sql: string | null };

async function schema(db: D1Database): Promise<SchemaObject[]> {
  const { results } = await db
    .prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
    )
    .all<SchemaObject>();
  return results.map((row) => ({ ...row }));
}

// rowCounts counts the rows of every table, SQLite's own sqlite_sequence
// included, so ids a reset database hands out start again at 1.
async function rowCounts(db: D1Database): Promise<Record<string, number>> {
  const { results } = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all<{ name: string }>();
  const counts: Record<string, number> = {};
  for (const { name } of results) {
    const row = await db.prepare(`SELECT count(*) AS n FROM "${name}"`).first<{ n: number }>();
    counts[name] = row!.n;
  }
  return counts;
}

// recordedMigrations answers the ids the migrator of blanc-store-d1 0.3.0
// recorded as applied.
async function recordedMigrations(db: D1Database): Promise<number[]> {
  const { results } = await db
    .prepare('SELECT id FROM schema_migrations ORDER BY id')
    .all<{ id: number }>();
  return results.map((row) => row.id);
}

const MIGRATIONS_0_3_0 = [1, 2, 3, 4, 5];

// recording wraps db so that the SQL of every statement prepared on it is
// kept in statements.
function recording(db: D1Database): { db: D1Database; statements: string[] } {
  const statements: string[] = [];
  const wrapped = {
    prepare: (sql: string) => {
      statements.push(sql);
      return db.prepare(sql);
    },
    batch: db.batch.bind(db),
  } as unknown as D1Database;
  return { db: wrapped, statements };
}

async function migrated(setup = ''): Promise<D1Database> {
  const db = sqliteD1();
  if (setup !== '') await db.exec(setup);
  await migrate(db);
  return db;
}

describe('migrations', () => {
  it('create the tables of the store in an empty database', async () => {
    const tables = (await schema(await migrated()))
      .filter((object) => object.type === 'table')
      .map((object) => object.name);

    for (const table of ['changes', 'items', 'lists', 'statuses']) {
      assert.ok(tables.includes(table), table);
    }
  });

  it('turn a database of blanc-store-d1 0.3.0 with rows into the database a new one gets', async () => {
    const fresh = await migrated();
    const upgraded = await migrated(SCHEMA_0_3_0 + ROWS_0_3_0);

    assert.deepEqual(await schema(upgraded), await schema(fresh));
    assert.deepEqual(await rowCounts(upgraded), await rowCounts(fresh));
    assert.deepEqual(await recordedMigrations(fresh), MIGRATIONS_0_3_0);
    assert.deepEqual(await recordedMigrations(upgraded), MIGRATIONS_0_3_0);
  });

  it('reset a database that already has the schema and rows', async () => {
    const db = await migrated();
    const before = await schema(db);
    const counts = await rowCounts(db);
    await db.exec(
      `INSERT INTO statuses (key, name, category, builtin, position) VALUES ('todo', 'To do', 'open', 1, 0);
       INSERT INTO lists (name, name_fold, created_at, updated_at) VALUES ('Work', 'WORK', 't', 't');`,
    );

    await migrate(db);

    assert.deepEqual(await schema(db), before);
    assert.deepEqual(await rowCounts(db), counts);
    assert.deepEqual(await recordedMigrations(db), MIGRATIONS_0_3_0);
  });

  it('leave a Worker of blanc-store-d1 0.3.0 still serving during the deploy nothing to migrate', async () => {
    for (const setup of ['', SCHEMA_0_3_0 + ROWS_0_3_0]) {
      const db = await migrated(setup);
      const before = await schema(db);
      const old = recording(db);

      await new D1SchemaMigrator(old.db).ensure();

      assert.deepEqual(old.statements, [
        'CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY)',
        'SELECT id FROM schema_migrations',
      ]);
      assert.deepEqual(await schema(db), before);
    }
  });
});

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
