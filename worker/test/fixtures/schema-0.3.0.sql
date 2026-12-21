-- The schema blanc-store-d1 0.3.0 built at run time: its migrations 1 to 5
-- (worker/src/repositories/d1/migrations.ts at that version), in order, and
-- the table its migrator recorded them in.

CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY);

CREATE TABLE IF NOT EXISTS lists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  assignee TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS statuses (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('open', 'active', 'closed')),
  builtin INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  list_id INTEGER NOT NULL REFERENCES lists (id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL REFERENCES statuses (key) ON DELETE RESTRICT,
  assignee TEXT NOT NULL DEFAULT '',
  rank TEXT NOT NULL COLLATE BINARY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS items_list_rank ON items (list_id, rank, id);
CREATE INDEX IF NOT EXISTS items_status ON items (status);
INSERT INTO schema_migrations (id) VALUES (1);

CREATE TABLE IF NOT EXISTS changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entity TEXT NOT NULL,
  op TEXT NOT NULL,
  list_id INTEGER NOT NULL DEFAULT 0,
  ref TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS lists_created AFTER INSERT ON lists BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('list', 'created', NEW.id, CAST(NEW.id AS TEXT));
END;
CREATE TRIGGER IF NOT EXISTS lists_updated AFTER UPDATE ON lists BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('list', 'updated', NEW.id, CAST(NEW.id AS TEXT));
END;
CREATE TRIGGER IF NOT EXISTS lists_deleted AFTER DELETE ON lists BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('list', 'deleted', OLD.id, CAST(OLD.id AS TEXT));
END;
CREATE TRIGGER IF NOT EXISTS items_created AFTER INSERT ON items BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('item', 'created', NEW.list_id, CAST(NEW.id AS TEXT));
END;
CREATE TRIGGER IF NOT EXISTS items_updated AFTER UPDATE ON items BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('item', 'updated', NEW.list_id, CAST(NEW.id AS TEXT));
  INSERT INTO changes (entity, op, list_id, ref)
    SELECT 'item', 'updated', OLD.list_id, CAST(OLD.id AS TEXT) WHERE OLD.list_id <> NEW.list_id;
END;
CREATE TRIGGER IF NOT EXISTS items_deleted AFTER DELETE ON items BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('item', 'deleted', OLD.list_id, CAST(OLD.id AS TEXT));
END;
CREATE TRIGGER IF NOT EXISTS statuses_created AFTER INSERT ON statuses BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('status', 'created', 0, NEW.key);
END;
CREATE TRIGGER IF NOT EXISTS statuses_updated AFTER UPDATE ON statuses BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('status', 'updated', 0, NEW.key);
END;
CREATE TRIGGER IF NOT EXISTS statuses_deleted AFTER DELETE ON statuses BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('status', 'deleted', 0, OLD.key);
END;
INSERT INTO schema_migrations (id) VALUES (2);

ALTER TABLE lists ADD COLUMN name_fold TEXT NOT NULL DEFAULT '';
INSERT INTO schema_migrations (id) VALUES (3);

CREATE UNIQUE INDEX IF NOT EXISTS lists_name_fold ON lists (name_fold);
INSERT INTO schema_migrations (id) VALUES (4);

ALTER TABLE lists ADD COLUMN created_by TEXT NOT NULL DEFAULT 'user';
ALTER TABLE lists ADD COLUMN updated_by TEXT NOT NULL DEFAULT 'user';
ALTER TABLE lists ADD COLUMN meta TEXT NOT NULL DEFAULT '{}';
ALTER TABLE items ADD COLUMN created_by TEXT NOT NULL DEFAULT 'user';
ALTER TABLE items ADD COLUMN updated_by TEXT NOT NULL DEFAULT 'user';
ALTER TABLE items ADD COLUMN meta TEXT NOT NULL DEFAULT '{}';
INSERT INTO schema_migrations (id) VALUES (5);
