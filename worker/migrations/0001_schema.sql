-- The schema of the store. The first application also resets the database:
-- it drops every table, view and trigger that blanc-store-d1 0.3.0 or this
-- schema creates, apart from the record of 0.3.0's migrations below, so
-- whatever the database held, it ends up with this schema and no lists,
-- items, statuses or changes. Indexes go with their tables.

-- Triggers and views first. With foreign keys on, dropping a table deletes
-- its rows first, so items go before the lists and statuses they reference.
DROP TRIGGER IF EXISTS lists_created;
DROP TRIGGER IF EXISTS lists_updated;
DROP TRIGGER IF EXISTS lists_deleted;
DROP TRIGGER IF EXISTS items_created;
DROP TRIGGER IF EXISTS items_updated;
DROP TRIGGER IF EXISTS items_deleted;
DROP TRIGGER IF EXISTS items_order_created;
DROP TRIGGER IF EXISTS items_order_updated;
DROP TRIGGER IF EXISTS items_order_deleted;
DROP TRIGGER IF EXISTS items_activity_created;
DROP TRIGGER IF EXISTS items_activity_updated;
DROP TRIGGER IF EXISTS items_activity_deleted;
DROP TRIGGER IF EXISTS statuses_created;
DROP TRIGGER IF EXISTS statuses_updated;
DROP TRIGGER IF EXISTS statuses_deleted;
DROP TRIGGER IF EXISTS write_guard_check;
DROP VIEW IF EXISTS write_guard;
DROP TABLE IF EXISTS changes;
DROP TABLE IF EXISTS change_log;
DROP TABLE IF EXISTS items;
DROP TABLE IF EXISTS lists;
DROP TABLE IF EXISTS statuses;
DROP TABLE IF EXISTS settings;

-- The run-time migrator of blanc-store-d1 0.3.0 records its migrations here.
-- A 0.3.0 Worker still serving while this deploy runs must find all of them
-- applied, or it would run them again on this schema. A later release drops
-- the table.
CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY);
INSERT OR IGNORE INTO schema_migrations (id) VALUES (1), (2), (3), (4), (5);

-- AUTOINCREMENT keeps the ids of deleted lists, items and changes from coming
-- back. name_fold and assignee_fold hold name and assignee folded the way
-- blanc's domain.FoldCase folds them (src/domain/fold.ts); the Worker writes
-- them with every name and assignee, and compares names and assignees by them.
-- order_version counts the changes to the items and ranks of a list: a write
-- that placed items from a snapshot of the list checks that it was not
-- changed in between (see write_guard).
-- archived_at and activity_at are the instants the store keeps itself. They
-- are stored in UTC with exactly nine fraction digits, so that their text
-- order is time order and SQL can compare them and take the later of two
-- (sortableInstant in src/domain/instant.ts writes the same form).
CREATE TABLE lists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  name_fold TEXT NOT NULL,
  assignee TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  auto_archive INTEGER NOT NULL DEFAULT 1,
  auto_delete INTEGER NOT NULL DEFAULT 1,
  archived_at TEXT,
  activity_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'user',
  updated_by TEXT NOT NULL DEFAULT 'user',
  meta TEXT NOT NULL DEFAULT '{}',
  order_version INTEGER NOT NULL DEFAULT 0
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
  assignee_fold TEXT NOT NULL DEFAULT '',
  rank TEXT NOT NULL COLLATE BINARY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'user',
  updated_by TEXT NOT NULL DEFAULT 'user',
  meta TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX items_list_rank ON items (list_id, rank, id);

CREATE INDEX items_status ON items (status);

CREATE INDEX items_list_status ON items (list_id, status);

CREATE TRIGGER items_order_created AFTER INSERT ON items BEGIN
  UPDATE lists SET order_version = order_version + 1 WHERE id = NEW.list_id;
END;

CREATE TRIGGER items_order_updated AFTER UPDATE OF list_id, rank ON items
WHEN OLD.list_id <> NEW.list_id OR OLD.rank <> NEW.rank BEGIN
  UPDATE lists SET order_version = order_version + 1 WHERE id IN (OLD.list_id, NEW.list_id);
END;

CREATE TRIGGER items_order_deleted AFTER DELETE ON items BEGIN
  UPDATE lists SET order_version = order_version + 1 WHERE id = OLD.list_id;
END;

-- Creating, changing or deleting an item is activity in its list, and a move
-- in both lists: activity_at rises to the item's updated_at, or to the
-- store's clock for a delete, which carries no time. It never goes back.
-- Changing only activity_at records no change (see lists_updated). An item's
-- updated_at has any number of fraction digits; the expression below writes
-- it with nine.
CREATE TRIGGER items_activity_created AFTER INSERT ON items BEGIN
  UPDATE lists SET activity_at = MAX(activity_at,
    substr(NEW.updated_at, 1, 19) || '.' || substr(rtrim(substr(NEW.updated_at, 21), 'Z') || '000000000', 1, 9) || 'Z')
  WHERE id = NEW.list_id;
END;

CREATE TRIGGER items_activity_updated AFTER UPDATE ON items BEGIN
  UPDATE lists SET activity_at = MAX(activity_at,
    substr(NEW.updated_at, 1, 19) || '.' || substr(rtrim(substr(NEW.updated_at, 21), 'Z') || '000000000', 1, 9) || 'Z')
  WHERE id IN (OLD.list_id, NEW.list_id);
END;

CREATE TRIGGER items_activity_deleted AFTER DELETE ON items BEGIN
  UPDATE lists SET activity_at = MAX(activity_at, strftime('%Y-%m-%dT%H:%M:%f000000Z', 'now'))
  WHERE id = OLD.list_id;
END;

-- Inserting a row whose held is not 1 aborts the statement, and with it the
-- batch it belongs to: a write states what it read as a guard this way.
CREATE VIEW write_guard AS SELECT 1 AS held WHERE 0;

CREATE TRIGGER write_guard_check INSTEAD OF INSERT ON write_guard BEGIN
  SELECT RAISE(ABORT, 'blanc: snapshot changed') WHERE NEW.held IS NOT 1;
END;

-- The store's one row of settings: the days after which blanc archives an
-- idle list and deletes an archived one, NULL until set. The store keeps
-- them for blanc and does not act on them.
CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  archive_after_days INTEGER CHECK (archive_after_days >= 0),
  delete_after_days INTEGER CHECK (delete_after_days >= 0)
);

INSERT INTO settings (id) VALUES (1);

-- Every change, with the record as stored right after it, in commit order.
-- The change feed keeps rows for a while after delivering them, so a client
-- that reconnects can resume after the last seq it received.
CREATE TABLE changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entity TEXT NOT NULL,
  op TEXT NOT NULL,
  list_id INTEGER NOT NULL DEFAULT 0,
  ref TEXT NOT NULL,
  previous_list_id INTEGER,
  record TEXT,
  recorded_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- trimmed_through is the highest seq the change feed has deleted.
CREATE TABLE change_log (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  trimmed_through INTEGER NOT NULL
);

INSERT INTO change_log (id, trimmed_through) VALUES (1, 0);

-- A record carries every field of listRecordSchema, itemRecordSchema or
-- statusRecordSchema (src/domain), which parse it, the same fields lists.ts
-- and itemRows.ts read from the tables. A field added to a record goes into
-- all of them. Nothing updates a status, so statuses have no update trigger.
CREATE TRIGGER lists_created AFTER INSERT ON lists BEGIN
  INSERT INTO changes (entity, op, list_id, ref, record)
  VALUES ('list', 'created', NEW.id, CAST(NEW.id AS TEXT), json_object(
    'id', NEW.id, 'name', NEW.name, 'assignee', NEW.assignee,
    'archived', json(CASE WHEN NEW.archived THEN 'true' ELSE 'false' END),
    'auto_archive', json(CASE WHEN NEW.auto_archive THEN 'true' ELSE 'false' END),
    'auto_delete', json(CASE WHEN NEW.auto_delete THEN 'true' ELSE 'false' END),
    'archived_at', NEW.archived_at, 'activity_at', NEW.activity_at,
    'created_at', NEW.created_at, 'updated_at', NEW.updated_at,
    'created_by', NEW.created_by, 'updated_by', NEW.updated_by, 'meta', json(NEW.meta)));
END;

CREATE TRIGGER lists_updated
AFTER UPDATE OF name, assignee, archived, auto_archive, auto_delete, updated_at, updated_by, meta ON lists BEGIN
  INSERT INTO changes (entity, op, list_id, ref, record)
  VALUES ('list', 'updated', NEW.id, CAST(NEW.id AS TEXT), json_object(
    'id', NEW.id, 'name', NEW.name, 'assignee', NEW.assignee,
    'archived', json(CASE WHEN NEW.archived THEN 'true' ELSE 'false' END),
    'auto_archive', json(CASE WHEN NEW.auto_archive THEN 'true' ELSE 'false' END),
    'auto_delete', json(CASE WHEN NEW.auto_delete THEN 'true' ELSE 'false' END),
    'archived_at', NEW.archived_at, 'activity_at', NEW.activity_at,
    'created_at', NEW.created_at, 'updated_at', NEW.updated_at,
    'created_by', NEW.created_by, 'updated_by', NEW.updated_by, 'meta', json(NEW.meta)));
END;

CREATE TRIGGER lists_deleted AFTER DELETE ON lists BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('list', 'deleted', OLD.id, CAST(OLD.id AS TEXT));
END;

CREATE TRIGGER items_created AFTER INSERT ON items BEGIN
  INSERT INTO changes (entity, op, list_id, ref, record)
  VALUES ('item', 'created', NEW.list_id, CAST(NEW.id AS TEXT), json_object(
    'id', NEW.id, 'list_id', NEW.list_id, 'title', NEW.title, 'notes', NEW.notes,
    'status', NEW.status, 'assignee', NEW.assignee, 'rank', NEW.rank,
    'created_at', NEW.created_at, 'updated_at', NEW.updated_at,
    'created_by', NEW.created_by, 'updated_by', NEW.updated_by, 'meta', json(NEW.meta)));
END;

CREATE TRIGGER items_updated AFTER UPDATE ON items BEGIN
  INSERT INTO changes (entity, op, list_id, ref, previous_list_id, record)
  VALUES ('item', 'updated', NEW.list_id, CAST(NEW.id AS TEXT), NULLIF(OLD.list_id, NEW.list_id), json_object(
    'id', NEW.id, 'list_id', NEW.list_id, 'title', NEW.title, 'notes', NEW.notes,
    'status', NEW.status, 'assignee', NEW.assignee, 'rank', NEW.rank,
    'created_at', NEW.created_at, 'updated_at', NEW.updated_at,
    'created_by', NEW.created_by, 'updated_by', NEW.updated_by, 'meta', json(NEW.meta)));
END;

CREATE TRIGGER items_deleted AFTER DELETE ON items BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('item', 'deleted', OLD.list_id, CAST(OLD.id AS TEXT));
END;

CREATE TRIGGER statuses_created AFTER INSERT ON statuses BEGIN
  INSERT INTO changes (entity, op, list_id, ref, record)
  VALUES ('status', 'created', 0, NEW.key, json_object(
    'key', NEW.key, 'name', NEW.name, 'category', NEW.category,
    'builtin', json(CASE WHEN NEW.builtin THEN 'true' ELSE 'false' END), 'position', NEW.position));
END;

CREATE TRIGGER statuses_deleted AFTER DELETE ON statuses BEGIN
  INSERT INTO changes (entity, op, list_id, ref) VALUES ('status', 'deleted', 0, OLD.key);
END;
