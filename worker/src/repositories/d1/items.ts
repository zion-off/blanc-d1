import { z } from 'zod';
import { invalid, notFound, type DomainError } from '../../domain/errors.ts';
import { foldCase } from '../../domain/fold.ts';
import {
  textMatcher,
  type Item,
  type ItemFilter,
  type ItemRepository,
  type ItemUpdate,
  type ListItems,
  type ListScope,
  type NewItem,
} from '../../domain/item.ts';
import type { Written } from '../../domain/written.ts';
import { AUTHORSHIP_COLUMNS, serializeMeta } from './authorship.ts';
import { isForeignKeyViolation, isStaleSnapshot } from './constraints.ts';
import { updateIfUnchanged } from './guard.ts';
import { itemColumns, itemRow } from './itemRows.ts';
import { jsonParam, queryAll, rowsOf } from './query.ts';
import { commit, guardChanges } from './write.ts';

function missingReference(item: Pick<Item, 'list_id' | 'status'>) {
  return invalid(`list ${item.list_id} or status "${item.status}" does not exist`);
}

const entryRow = z.object({ entry: z.number(), id: z.number().nullable() }).loose();
const idRow = z.object({ id: z.number() });

// SCOPES gives, for each kind of scope, the rows that name the lists to
// answer with, in answer order.
// Its parameter is ?1.
const SCOPES = {
  list_ids: { from: 'json_each(?1) AS s', entry: 's.value', where: '', order: 's.key' },
  all_lists: {
    from: 'lists AS s',
    entry: 's.id',
    where: 'WHERE (?1 OR s.archived = 0)',
    order: 's.id',
  },
};

// filterConditions returns the conditions of a filter that run in SQL, on
// items aliased i, with their parameters numbered from ?2.
function filterConditions(filter: ItemFilter): { sql: string; params: string[] } {
  const conditions: string[] = [];
  const params: string[] = [];
  const add = (condition: (param: string) => string, value: string) => {
    params.push(value);
    conditions.push(` AND ${condition(`?${params.length + 1}`)}`);
  };
  if (filter.statuses !== undefined && filter.statuses.length > 0) {
    add(
      (param) => `i.status IN (SELECT value FROM json_each(${param}))`,
      jsonParam(filter.statuses),
    );
  }
  if (filter.assignee !== undefined && filter.assignee !== '') {
    add((param) => `i.assignee_fold = ${param}`, foldCase(filter.assignee));
  }
  return { sql: conditions.join(''), params };
}

export class D1ItemRepository implements ItemRepository {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async create(item: NewItem): Promise<Written<Item>> {
    const statement = this.#db
      .prepare(
        `INSERT INTO items (list_id, title, notes, status, assignee, assignee_fold, rank, created_at, updated_at, ${AUTHORSHIP_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${itemColumns()}`,
      )
      .bind(
        item.list_id,
        item.title,
        item.notes,
        item.status,
        item.assignee,
        foldCase(item.assignee),
        item.rank,
        item.created_at,
        item.updated_at,
        item.created_by,
        item.updated_by,
        serializeMeta(item.meta),
      );
    try {
      const { results, seq } = await commit(this.#db, [statement]);
      return { value: rowsOf(results[0], itemRow)[0]!, seq };
    } catch (error) {
      if (isForeignKeyViolation(error)) throw missingReference(item);
      throw error;
    }
  }

  async get(ids: readonly number[]): Promise<Item[]> {
    const wanted = [...new Set(ids)];
    const rows = await queryAll(
      this.#db
        .prepare(`SELECT ${itemColumns()} FROM items WHERE id IN (SELECT value FROM json_each(?))`)
        .bind(jsonParam(wanted)),
      itemRow,
    );
    const byId = new Map(rows.map((item) => [item.id, item]));
    return wanted.flatMap((id) => byId.get(id) ?? []);
  }

  // byLists reads every list of the scope in one query: one row per item
  // that passes the filter's statuses and assignee, and one row without an
  // item for a list none passes. The text filter runs here.
  async byLists(scope: ListScope, filter: ItemFilter): Promise<ListItems[]> {
    const source = 'list_ids' in scope ? SCOPES.list_ids : SCOPES.all_lists;
    const scopeParam =
      'list_ids' in scope
        ? jsonParam([...new Set(scope.list_ids)])
        : Number(scope.include_archived);
    const conditions = filterConditions(filter);
    const sql = `SELECT ${source.entry} AS entry, ${itemColumns('i')}
      FROM ${source.from} LEFT JOIN items AS i ON i.list_id = ${source.entry}${conditions.sql}
      ${source.where}
      ORDER BY ${source.order}, i.rank, i.id`;
    const { results } = await this.#db
      .prepare(sql)
      .bind(scopeParam, ...conditions.params)
      .all();
    const matches = textMatcher(filter.text);
    const entries: ListItems[] = [];
    for (const raw of results) {
      const row = entryRow.parse(raw);
      if (entries.at(-1)?.list_id !== row.entry) entries.push({ list_id: row.entry, items: [] });
      if (row.id === null) continue;
      const item = itemRow.parse(row);
      if (matches(item)) entries.at(-1)!.items.push(item);
    }
    return entries;
  }

  async update(item: ItemUpdate, expectedUpdatedAt: string): Promise<Written<null>> {
    const attempt = (expected: string) =>
      this.#db
        .prepare(
          `UPDATE items SET list_id = ?, title = ?, notes = ?, status = ?, assignee = ?,
           assignee_fold = ?, rank = ?, updated_at = ?, created_by = ?, updated_by = ?, meta = ? WHERE id = ? AND updated_at = ?`,
        )
        .bind(
          item.list_id,
          item.title,
          item.notes,
          item.status,
          item.assignee,
          foldCase(item.assignee),
          item.rank,
          item.updated_at,
          item.created_by,
          item.updated_by,
          serializeMeta(item.meta),
          item.id,
          expected,
        );
    try {
      const seq = await updateIfUnchanged(this.#db, 'item', item.id, expectedUpdatedAt, attempt);
      return { value: null, seq };
    } catch (error) {
      if (isForeignKeyViolation(error)) throw missingReference(item);
      throw error;
    }
  }

  async delete(ids: readonly number[]): Promise<Written<null>> {
    try {
      const { seq } = await commit(this.#db, [
        this.#db
          .prepare('DELETE FROM items WHERE id IN (SELECT value FROM json_each(?))')
          .bind(jsonParam(ids)),
        guardChanges(this.#db, ids.length),
      ]);
      return { value: null, seq };
    } catch (error) {
      if (isStaleSnapshot(error)) throw (await this.#missing(ids)) ?? error;
      throw error;
    }
  }

  // missing reports the first of ids that names no item.
  async #missing(ids: readonly number[]): Promise<DomainError | null> {
    const stored = await queryAll(
      this.#db
        .prepare('SELECT id FROM items WHERE id IN (SELECT value FROM json_each(?))')
        .bind(jsonParam(ids)),
      idRow,
    );
    const found = new Set(stored.map((row) => row.id));
    const index = ids.findIndex((id) => !found.has(id));
    return index === -1 ? null : notFound('item', ids[index]!).at({ index, id: ids[index]! });
  }
}
