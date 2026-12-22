import { z } from 'zod';
import { notFound, type DomainError } from '../../domain/errors.ts';
import { foldCase } from '../../domain/fold.ts';
import {
  placementOf,
  textMatcher,
  type Item,
  type ItemFilter,
  type ItemInput,
  type ItemRepository,
  type ItemUpdate,
  type ListItems,
  type ListScope,
  type PlacedItems,
} from '../../domain/item.ts';
import {
  needsSnapshot,
  planCreate,
  planUnplacedUpdates,
  planUpdates,
  type Snapshot,
  type WritePlan,
} from '../../domain/itemPlan.ts';
import type { Placement } from '../../domain/rank/place.ts';
import type { Written } from '../../domain/written.ts';
import { isStaleSnapshot } from './constraints.ts';
import { jitteredContention, PLACEMENT_BUDGET_MS, type Contention } from './contention.ts';
import { itemColumns, itemRow } from './itemRows.ts';
import { readSnapshot, type Scope, type SnapshotRequest } from './itemSnapshot.ts';
import { D1ItemWriter } from './itemWriter.ts';
import { jsonParam, queryAll } from './query.ts';
import { commit, guardChanges } from './write.ts';

const entryRow = z.object({ entry: z.number(), id: z.number().nullable() }).loose();
const idRow = z.object({ id: z.number() });

const LOGGED_IDS = 10;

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

// scopeOf reads a window for a batch of a single entry. A larger batch reads
// its lists whole: each entry can change what the next one needs.
function scopeOf(updates: readonly ItemUpdate[]): Scope {
  const [update, ...others] = updates;
  if (update !== undefined && others.length === 0) {
    const window = {
      listId: update.list_id ?? null,
      movingId: update.id,
      placement: placementOf(update),
    };
    return { kind: 'window', window };
  }
  return {
    kind: 'lists',
    listIds: updates.flatMap((entry) => entry.list_id ?? []),
    listsOfItems: updates.flatMap((entry) => (entry.placement === undefined ? [] : entry.id)),
  };
}

export class D1ItemRepository implements ItemRepository {
  readonly #db: D1Database;
  readonly #writer: D1ItemWriter;
  readonly #contention: Contention;

  constructor(db: D1Database, contention: Contention = jitteredContention) {
    this.#db = db;
    this.#writer = new D1ItemWriter(db);
    this.#contention = contention;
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

  create(
    listId: number,
    placement: Placement,
    inputs: readonly ItemInput[],
  ): Promise<Written<PlacedItems>> {
    const request: SnapshotRequest = {
      scope: { kind: 'window', window: { listId, placement } },
      itemIds: [],
      statuses: inputs.map((input) => input.status),
    };
    return this.#planned(request, (snapshot) => planCreate(listId, placement, inputs, snapshot));
  }

  async update(updates: readonly ItemUpdate[]): Promise<Written<PlacedItems>> {
    if (!needsSnapshot(updates)) {
      const written = await this.#writer.apply(planUnplacedUpdates(updates));
      if (written !== null) return written;
    }
    const request: SnapshotRequest = {
      scope: scopeOf(updates),
      itemIds: updates.map((update) => update.id),
      statuses: updates.map((update) => update.status),
    };
    return this.#planned(request, (snapshot) => planUpdates(updates, snapshot));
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

  // planned plans a write from a snapshot and applies it, with a new
  // snapshot each time other writes changed what it read in between. Busy
  // lists are not a stale read, so giving up is an internal error, never
  // conflict.
  async #planned(
    request: SnapshotRequest,
    plan: (snapshot: Snapshot) => WritePlan,
  ): Promise<Written<PlacedItems>> {
    const giveUpAt = this.#contention.now() + PLACEMENT_BUDGET_MS;
    for (let attempt = 1; ; attempt++) {
      const snapshot = await readSnapshot(this.#db, request);
      const listIds = [...snapshot.lists.keys()];
      console.debug('read the items to plan a write', {
        attempt,
        window: request.scope.kind === 'window' ? request.scope.window.placement.position : 'none',
        listIds,
        itemIds: request.itemIds.slice(0, LOGGED_IDS),
        items: snapshot.items.size,
      });
      const written = await this.#writer.apply(plan(snapshot));
      if (written !== null) return written;
      if (this.#contention.now() >= giveUpAt) {
        throw new Error(`the items kept changing in ${attempt} attempts to write them`);
      }
      console.debug('items changed while a write was planned; planning again', {
        attempt,
        listIds,
      });
      await this.#contention.pause(attempt);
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
