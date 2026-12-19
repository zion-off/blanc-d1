import { foldStoredListNames } from './listNames.ts';

export type Migration = {
  id: number;
  statements: readonly string[];
  derive?: (db: D1Database) => Promise<D1PreparedStatement[]>;
};

// Two isolates can start together; the migrator accepts the loser's failed batch once the winner has recorded the migration.
export const MIGRATIONS: readonly Migration[] = [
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
