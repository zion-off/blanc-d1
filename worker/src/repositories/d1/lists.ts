import { alreadyExists, conflict, notFound } from '../../domain/errors.ts';
import { foldCase } from '../../domain/fold.ts';
import { sameInstant, sortableInstant } from '../../domain/instant.ts';
import { z } from 'zod';
import {
  type List,
  type ListRepository,
  type ListSummary,
  type ListUpdate,
  type NewList,
  type Sweep,
  type Swept,
} from '../../domain/list.ts';
import type { Written } from '../../domain/written.ts';
import { AUTHORSHIP_COLUMNS, authorshipRow, serializeMeta } from './authorship.ts';
import { isUniqueViolation } from './constraints.ts';
import { storedListSchema } from './listRecord.ts';
import { queryAll, queryExisting, queryFirst, rowsOf } from './query.ts';
import { commit } from './write.ts';

const flag = z.number().transform((value) => value !== 0);

const listRow = storedListSchema.extend({
  archived: flag,
  auto_archive: flag,
  auto_delete: flag,
  ...authorshipRow,
});

const storedRow = z.object({ updated_at: z.string() });

const listSummaryRow = listRow.extend({
  open: z.number(),
  active: z.number(),
  closed: z.number(),
});

const COLUMN_NAMES = [
  'id',
  'name',
  'assignee',
  'archived',
  'auto_archive',
  'auto_delete',
  'archived_at',
  'activity_at',
  'created_at',
  'updated_at',
  ...Object.keys(authorshipRow),
];

const COLUMNS = COLUMN_NAMES.join(', ');

const SUMMARIES = `
SELECT ${COLUMN_NAMES.map((name) => `l.${name}`).join(', ')},
       COALESCE(SUM(s.category = 'open'), 0) AS open,
       COALESCE(SUM(s.category = 'active'), 0) AS active,
       COALESCE(SUM(s.category = 'closed'), 0) AS closed
FROM lists l
LEFT JOIN items i ON i.list_id = l.id
LEFT JOIN statuses s ON s.key = i.status
GROUP BY l.id
ORDER BY l.id`;

// A sweep deletes the archived lists that may be deleted and were archived
// before the cut-off, with their items, and archives the unarchived lists
// that may be archived and saw no activity since the cut-off, read before
// and after. A missing cut-off is bound as NULL, which no instant is before.
const DELETE_EXPIRED = `DELETE FROM lists
  WHERE archived = 1 AND auto_delete = 1 AND archived_at < ? RETURNING ${COLUMNS}`;

const idle = (cutOffParam: string) =>
  `archived = 0 AND auto_archive = 1 AND activity_at < ${cutOffParam}`;

const SELECT_IDLE = `SELECT ${COLUMNS} FROM lists WHERE ${idle('?1')}`;

const ARCHIVE_IDLE = `UPDATE lists
  SET archived = 1, archived_at = ?1, activity_at = MAX(activity_at, ?1), updated_at = ?2, updated_by = ?3
  WHERE ${idle('?4')} RETURNING ${COLUMNS}`;

function cutOff(instant: string | null | undefined): string | null {
  return instant == null ? null : sortableInstant(instant);
}

function sortedLists(result: D1Result | undefined): List[] {
  return rowsOf(result, listRow).sort((a, b) => a.id - b.id);
}

export class D1ListRepository implements ListRepository {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async create(list: NewList): Promise<Written<List>> {
    const statement = this.#db
      .prepare(
        `INSERT INTO lists (name, name_fold, assignee, archived, auto_archive, auto_delete,
           archived_at, activity_at, created_at, updated_at, ${AUTHORSHIP_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
      )
      .bind(
        list.name,
        foldCase(list.name),
        list.assignee,
        list.archived ? 1 : 0,
        list.auto_archive ? 1 : 0,
        list.auto_delete ? 1 : 0,
        list.archived ? sortableInstant(list.updated_at) : null,
        sortableInstant(list.created_at),
        list.created_at,
        list.updated_at,
        list.created_by,
        list.updated_by,
        serializeMeta(list.meta),
      );
    try {
      const { results, seq } = await commit(this.#db, [statement]);
      return { value: rowsOf(results[0], listRow)[0]!, seq };
    } catch (error) {
      if (isUniqueViolation(error)) throw alreadyExists('list', list.name);
      throw error;
    }
  }

  async get(id: number): Promise<List> {
    return queryExisting(
      this.#db.prepare(`SELECT ${COLUMNS} FROM lists WHERE id = ?`).bind(id),
      listRow,
      'list',
      id,
    );
  }

  findByName(name: string): Promise<List> {
    return queryExisting(
      this.#db.prepare(`SELECT ${COLUMNS} FROM lists WHERE name_fold = ?`).bind(foldCase(name)),
      listRow,
      'list',
      name,
    );
  }

  all(): Promise<List[]> {
    return queryAll(this.#db.prepare(`SELECT ${COLUMNS} FROM lists ORDER BY id`), listRow);
  }

  summaries(): Promise<ListSummary[]> {
    return queryAll(this.#db.prepare(SUMMARIES), listSummaryRow);
  }

  // update writes list unless it changed since the caller read it. The
  // caller may write that instant with other digits than the stored value,
  // so a refused attempt compares the two as instants and tries once more
  // with the stored value.
  async update(list: ListUpdate, expectedUpdatedAt: string): Promise<Written<List>> {
    try {
      const first = await this.#updateIf(list, expectedUpdatedAt);
      if (first !== null) return first;
      const stored = await queryFirst(
        this.#db.prepare('SELECT updated_at FROM lists WHERE id = ?').bind(list.id),
        storedRow,
      );
      if (stored === null) throw notFound('list', list.id);
      const second = sameInstant(stored.updated_at, expectedUpdatedAt)
        ? await this.#updateIf(list, stored.updated_at)
        : null;
      if (second === null) {
        console.warn('stale write refused', { entity: 'list', id: list.id });
        throw conflict('list', list.id);
      }
      return second;
    } catch (error) {
      if (isUniqueViolation(error)) throw alreadyExists('list', list.name);
      throw error;
    }
  }

  async delete(id: number): Promise<Written<null>> {
    const { results, seq } = await commit(this.#db, [
      this.#db.prepare('DELETE FROM lists WHERE id = ?').bind(id),
    ]);
    if (results[0]?.meta.changes === 0) throw notFound('list', id);
    return { value: null, seq };
  }

  // sweep deletes and archives in one transaction, deletes first, so a list
  // is never both, and answers the lists as the transaction read and wrote
  // them. It reports no seq when it changed nothing.
  async sweep(sweep: Sweep): Promise<Written<Swept>> {
    const idleBefore = cutOff(sweep.archive_idle_before);
    const { results, seq } = await commit(this.#db, [
      this.#db.prepare(DELETE_EXPIRED).bind(cutOff(sweep.delete_archived_before)),
      this.#db.prepare(SELECT_IDLE).bind(idleBefore),
      this.#db
        .prepare(ARCHIVE_IDLE)
        .bind(sortableInstant(sweep.now), sweep.now, sweep.by, idleBefore),
    ]);
    const stored = new Map(rowsOf(results[2], listRow).map((list) => [list.id, list]));
    const swept = {
      deleted: sortedLists(results[0]),
      archived: sortedLists(results[1]).map((before) => {
        const after = stored.get(before.id);
        if (after === undefined) {
          throw new Error(`the sweep read list ${before.id} as idle but did not archive it`);
        }
        return { before, after };
      }),
    };
    const changed = swept.deleted.length + swept.archived.length > 0;
    return { value: swept, seq: changed ? seq : null };
  }

  // updateIf writes list if its stored updated_at is expected, and answers
  // null otherwise. Archiving sets archived_at to the update's updated_at
  // and unarchiving clears it; the update is activity in the list.
  async #updateIf(list: ListUpdate, expected: string): Promise<Written<List> | null> {
    const statement = this.#db
      .prepare(
        `UPDATE lists SET name = ?1, name_fold = ?2, assignee = ?3, archived = ?4,
         archived_at = CASE WHEN ?4 THEN COALESCE(archived_at, ?5) END, auto_archive = ?6,
         auto_delete = ?7, activity_at = MAX(activity_at, ?5), updated_at = ?8, updated_by = ?9,
         meta = ?10 WHERE id = ?11 AND updated_at = ?12 RETURNING ${COLUMNS}`,
      )
      .bind(
        list.name,
        foldCase(list.name),
        list.assignee,
        list.archived ? 1 : 0,
        sortableInstant(list.updated_at),
        list.auto_archive ? 1 : 0,
        list.auto_delete ? 1 : 0,
        list.updated_at,
        list.updated_by,
        serializeMeta(list.meta),
        list.id,
        expected,
      );
    const { results, seq } = await commit(this.#db, [statement]);
    const [row] = rowsOf(results[0], listRow);
    return row === undefined ? null : { value: row, seq };
  }
}
