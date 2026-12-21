import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { D1SchemaMigrator } from './fixtures/migrator-0.3.0.ts';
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
       INSERT INTO lists (name, name_fold, activity_at, created_at, updated_at)
       VALUES ('Work', 'WORK', 't', 't', 't');
       UPDATE settings SET archive_after_days = 3, delete_after_days = 4;`,
    );

    await migrate(db);

    assert.deepEqual(await schema(db), before);
    assert.deepEqual(await rowCounts(db), counts);
    assert.deepEqual(
      {
        ...(await db.prepare('SELECT archive_after_days, delete_after_days FROM settings').first()),
      },
      { archive_after_days: null, delete_after_days: null },
    );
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
