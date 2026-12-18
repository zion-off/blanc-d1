export type Migration = {
  id: number;
  statements: readonly string[];
};

// Two isolates can start together, so every statement must be safe to run twice.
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
];
