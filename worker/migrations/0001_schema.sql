-- The schema of the store. The first application also resets the database:
-- it drops every table, view and trigger that blanc-store-d1 0.3.0 or this
-- schema creates, apart from the record of 0.3.0's migrations below, so
-- whatever the database held, it ends up with this schema and no lists,
-- items, statuses or changes. Indexes go with their tables.

-- Triggers first. With foreign keys on, dropping a table deletes its rows
-- first, so items go before the lists and statuses they reference.
DROP TRIGGER IF EXISTS lists_created;
DROP TRIGGER IF EXISTS lists_updated;
DROP TRIGGER IF EXISTS lists_deleted;
DROP TRIGGER IF EXISTS items_created;
DROP TRIGGER IF EXISTS items_updated;
DROP TRIGGER IF EXISTS items_deleted;
DROP TRIGGER IF EXISTS statuses_created;
DROP TRIGGER IF EXISTS statuses_updated;
DROP TRIGGER IF EXISTS statuses_deleted;
DROP TABLE IF EXISTS changes;
DROP TABLE IF EXISTS items;
DROP TABLE IF EXISTS lists;
DROP TABLE IF EXISTS statuses;

-- The run-time migrator of blanc-store-d1 0.3.0 records its migrations here.
-- A 0.3.0 Worker still serving while this deploy runs must find all of them
-- applied, or it would run them again on this schema. A later release drops
-- the table.
CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY);
INSERT OR IGNORE INTO schema_migrations (id) VALUES (1), (2), (3), (4), (5);

CREATE TABLE lists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  name_fold TEXT NOT NULL,
  assignee TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'user',
  updated_by TEXT NOT NULL DEFAULT 'user',
  meta TEXT NOT NULL DEFAULT '{}'
);

CREATE UNIQUE INDEX lists_name_fold ON lists (name_fold);

CREATE TABLE statuses (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('open', 'active', 'closed')),
  builtin INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL
);

CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  list_id INTEGER NOT NULL REFERENCES lists (id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL REFERENCES statuses (key) ON DELETE RESTRICT,
  assignee TEXT NOT NULL DEFAULT '',
  rank TEXT NOT NULL COLLATE BINARY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'user',
  updated_by TEXT NOT NULL DEFAULT 'user',
  meta TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX items_list_rank ON items (list_id, rank, id);

CREATE INDEX items_status ON items (status);

CREATE TABLE changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entity TEXT NOT NULL,
  op TEXT NOT NULL,
  list_id INTEGER NOT NULL DEFAULT 0,
  ref TEXT NOT NULL
);

CREATE TRIGGER lists_created AFTER INSERT ON lists BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('list', 'created', NEW.id, CAST(NEW.id AS TEXT));
END;

CREATE TRIGGER lists_updated AFTER UPDATE ON lists BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('list', 'updated', NEW.id, CAST(NEW.id AS TEXT));
END;

CREATE TRIGGER lists_deleted AFTER DELETE ON lists BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('list', 'deleted', OLD.id, CAST(OLD.id AS TEXT));
END;

CREATE TRIGGER items_created AFTER INSERT ON items BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('item', 'created', NEW.list_id, CAST(NEW.id AS TEXT));
END;

CREATE TRIGGER items_updated AFTER UPDATE ON items BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('item', 'updated', NEW.list_id, CAST(NEW.id AS TEXT));
  INSERT INTO changes (entity, op, list_id, ref)
    SELECT 'item', 'updated', OLD.list_id, CAST(OLD.id AS TEXT) WHERE OLD.list_id <> NEW.list_id;
END;

CREATE TRIGGER items_deleted AFTER DELETE ON items BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('item', 'deleted', OLD.list_id, CAST(OLD.id AS TEXT));
END;

CREATE TRIGGER statuses_created AFTER INSERT ON statuses BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('status', 'created', 0, NEW.key);
END;

CREATE TRIGGER statuses_updated AFTER UPDATE ON statuses BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('status', 'updated', 0, NEW.key);
END;

CREATE TRIGGER statuses_deleted AFTER DELETE ON statuses BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('status', 'deleted', 0, OLD.key);
END;
