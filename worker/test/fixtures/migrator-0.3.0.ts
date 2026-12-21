// The run-time schema migrator of blanc-store-d1 0.3.0, copied from
// worker/src/repositories/d1/{schema,migrations,listNames}.ts and
// worker/src/domain/fold.ts at 1a01c85 into one file. Only the imports
// between those files, every export except D1SchemaMigrator, and its
// `implements SchemaMigrator` were dropped. Until a deploy replaces it, a
// 0.3.0 Worker runs this on the first request of every new instance, so the
// tests run it against the database the migrations leave.

import { z } from 'zod';

const ASCII_ONLY = /^[\x00-\x7f]*$/;

function foldCase(text: string): string {
  if (ASCII_ONLY.test(text)) return text.toLowerCase();
  return Array.from(text, foldCodePoint).join('');
}

function foldCodePoint(character: string): string {
  const upper = character.toUpperCase();
  const base = isSingleCodePoint(upper) ? upper : character;
  const lower = base.toLowerCase();
  return isSingleCodePoint(lower) ? lower : character;
}

function isSingleCodePoint(text: string): boolean {
  const first = text.codePointAt(0);
  return first !== undefined && text.length === (first > 0xffff ? 2 : 1);
}

const nameRow = z.object({ id: z.number(), name: z.string() });

async function foldStoredListNames(db: D1Database): Promise<D1PreparedStatement[]> {
  const { results } = await db.prepare('SELECT id, name FROM lists ORDER BY id').all();
  const lists = z.array(nameRow).parse(results);
  const claimed = new Set(lists.map((list) => foldCase(list.name)));
  const kept = new Set<string>();

  return lists.map((list) => {
    let name = list.name;
    let fold = foldCase(name);
    if (kept.has(fold)) {
      let copy = 2;
      do {
        name = `${list.name} (${copy++})`;
        fold = foldCase(name);
      } while (claimed.has(fold));
      claimed.add(fold);
      console.warn('list renamed: its name matched another list ignoring case', {
        id: list.id,
        from: list.name,
        to: name,
      });
    }
    kept.add(fold);
    return db
      .prepare('UPDATE lists SET name = ?, name_fold = ? WHERE id = ?')
      .bind(name, fold, list.id);
  });
}


type Migration = {
  id: number;
  statements: readonly string[];
  derive?: (db: D1Database) => Promise<D1PreparedStatement[]>;
};

// Two isolates can start together; the migrator accepts the loser's failed batch once the winner has recorded the migration.
const MIGRATIONS: readonly Migration[] = [
  {
    id: 1,
    statements: [
      `CREATE TABLE IF NOT EXISTS lists (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        assignee TEXT NOT NULL DEFAULT '',
        archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS statuses (
        key TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('open', 'active', 'closed')),
        builtin INTEGER NOT NULL DEFAULT 0,
        position INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        list_id INTEGER NOT NULL REFERENCES lists (id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL REFERENCES statuses (key) ON DELETE RESTRICT,
        assignee TEXT NOT NULL DEFAULT '',
        rank TEXT NOT NULL COLLATE BINARY,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS items_list_rank ON items (list_id, rank, id)',
      'CREATE INDEX IF NOT EXISTS items_status ON items (status)',
    ],
  },
  {
    id: 2,
    statements: [
      `CREATE TABLE IF NOT EXISTS changes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        entity TEXT NOT NULL,
        op TEXT NOT NULL,
        list_id INTEGER NOT NULL DEFAULT 0,
        ref TEXT NOT NULL
      )`,
      `CREATE TRIGGER IF NOT EXISTS lists_created AFTER INSERT ON lists BEGIN
        INSERT INTO changes (entity, op, list_id, ref) VALUES ('list', 'created', NEW.id, CAST(NEW.id AS TEXT));
      END`,
      `CREATE TRIGGER IF NOT EXISTS lists_updated AFTER UPDATE ON lists BEGIN
        INSERT INTO changes (entity, op, list_id, ref) VALUES ('list', 'updated', NEW.id, CAST(NEW.id AS TEXT));
      END`,
      `CREATE TRIGGER IF NOT EXISTS lists_deleted AFTER DELETE ON lists BEGIN
        INSERT INTO changes (entity, op, list_id, ref) VALUES ('list', 'deleted', OLD.id, CAST(OLD.id AS TEXT));
      END`,
      `CREATE TRIGGER IF NOT EXISTS items_created AFTER INSERT ON items BEGIN
        INSERT INTO changes (entity, op, list_id, ref) VALUES ('item', 'created', NEW.list_id, CAST(NEW.id AS TEXT));
      END`,
      `CREATE TRIGGER IF NOT EXISTS items_updated AFTER UPDATE ON items BEGIN
        INSERT INTO changes (entity, op, list_id, ref) VALUES ('item', 'updated', NEW.list_id, CAST(NEW.id AS TEXT));
        INSERT INTO changes (entity, op, list_id, ref)
          SELECT 'item', 'updated', OLD.list_id, CAST(OLD.id AS TEXT) WHERE OLD.list_id <> NEW.list_id;
      END`,
      `CREATE TRIGGER IF NOT EXISTS items_deleted AFTER DELETE ON items BEGIN
        INSERT INTO changes (entity, op, list_id, ref) VALUES ('item', 'deleted', OLD.list_id, CAST(OLD.id AS TEXT));
      END`,
      `CREATE TRIGGER IF NOT EXISTS statuses_created AFTER INSERT ON statuses BEGIN
        INSERT INTO changes (entity, op, list_id, ref) VALUES ('status', 'created', 0, NEW.key);
      END`,
      `CREATE TRIGGER IF NOT EXISTS statuses_updated AFTER UPDATE ON statuses BEGIN
        INSERT INTO changes (entity, op, list_id, ref) VALUES ('status', 'updated', 0, NEW.key);
      END`,
      `CREATE TRIGGER IF NOT EXISTS statuses_deleted AFTER DELETE ON statuses BEGIN
        INSERT INTO changes (entity, op, list_id, ref) VALUES ('status', 'deleted', 0, OLD.key);
      END`,
    ],
  },
  {
    id: 3,
    statements: ["ALTER TABLE lists ADD COLUMN name_fold TEXT NOT NULL DEFAULT ''"],
    derive: foldStoredListNames,
  },
  {
    id: 4,
    statements: ['CREATE UNIQUE INDEX IF NOT EXISTS lists_name_fold ON lists (name_fold)'],
  },
  {
    id: 5,
    statements: ['lists', 'items'].flatMap((table) => [
      `ALTER TABLE ${table} ADD COLUMN created_by TEXT NOT NULL DEFAULT 'user'`,
      `ALTER TABLE ${table} ADD COLUMN updated_by TEXT NOT NULL DEFAULT 'user'`,
      `ALTER TABLE ${table} ADD COLUMN meta TEXT NOT NULL DEFAULT '{}'`,
    ]),
  },
];


const appliedRow = z.object({ id: z.number() });

export class D1SchemaMigrator {
  readonly #db: D1Database;
  readonly #migrations: readonly Migration[];

  constructor(db: D1Database, migrations: readonly Migration[] = MIGRATIONS) {
    this.#db = db;
    this.#migrations = migrations;
  }

  async ensure(): Promise<void> {
    const [, applied] = await this.#db.batch([
      this.#db.prepare('CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY)'),
      this.#db.prepare('SELECT id FROM schema_migrations'),
    ]);
    const done = new Set(
      z
        .array(appliedRow)
        .parse(applied?.results)
        .map((row) => row.id),
    );
    for (const migration of this.#migrations) {
      if (done.has(migration.id)) continue;
      await this.#apply(migration);
    }
  }

  async #apply(migration: Migration): Promise<void> {
    const derived = (await migration.derive?.(this.#db)) ?? [];
    try {
      await this.#db.batch([
        ...migration.statements.map((sql) => this.#db.prepare(sql)),
        ...derived,
        this.#db
          .prepare('INSERT OR IGNORE INTO schema_migrations (id) VALUES (?)')
          .bind(migration.id),
      ]);
    } catch (error) {
      if (await this.#isApplied(migration.id)) {
        console.info('schema migration was applied by another isolate', { id: migration.id });
        return;
      }
      throw error;
    }
    console.info('schema migration applied', { id: migration.id });
  }

  async #isApplied(id: number): Promise<boolean> {
    const row = await this.#db
      .prepare('SELECT id FROM schema_migrations WHERE id = ?')
      .bind(id)
      .first();
    return row !== null;
  }
}
