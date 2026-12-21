import { foldCase } from '../../domain/fold.ts';
import type { Item, PlacedItems } from '../../domain/item.ts';
import type { Answer, ItemWrite, NewItem, WritePlan } from '../../domain/itemPlan.ts';
import type { Written } from '../../domain/written.ts';
import { serializeMeta } from './authorship.ts';
import { isForeignKeyViolation, isStaleSnapshot } from './constraints.ts';
import { itemColumns, itemRow } from './itemRows.ts';
import { jsonParam, rowsOf } from './query.ts';
import { commit, guard, guardChanges } from './write.ts';

// Each statement takes its rows as one JSON array, so a batch of any size is
// a fixed number of statements with a fixed number of parameters.
const ROWS = (fields: readonly string[]) =>
  `SELECT ${fields.map((field) => `json_extract(value, '$.${field}') AS ${field}`).join(', ')}
   FROM json_each(?) ORDER BY key`;

const INSERTED = [
  'list_id',
  'title',
  'notes',
  'status',
  'assignee',
  'assignee_fold',
  'rank',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
  'meta',
] as const;

const INSERT = `INSERT INTO items (${INSERTED.join(', ')}) ${ROWS(INSERTED)} RETURNING ${itemColumns()}`;

const PATCHED = [
  'list_id',
  'rank',
  'title',
  'notes',
  'status',
  'assignee',
  'assignee_fold',
  'created_by',
  'updated_by',
  'meta',
] as const;

// A field left out of a patch keeps its stored value.
const PATCH = `UPDATE items SET
  ${PATCHED.map((field) => `${field} = COALESCE(p.${field}, items.${field})`).join(',\n  ')},
  updated_at = p.updated_at
  FROM (${ROWS(['id', 'expected_updated_at', 'expected_list_id', 'updated_at', ...PATCHED])}) AS p
  WHERE items.id = p.id AND items.updated_at = p.expected_updated_at
    AND (p.expected_list_id IS NULL OR items.list_id = p.expected_list_id)
  RETURNING ${itemColumns('items')}`;

const VERSIONS = `(SELECT count(*) FROM json_each(?) AS v
  JOIN lists ON lists.id = json_extract(v.value, '$[0]') AND lists.order_version = json_extract(v.value, '$[1]')) = ?`;

function insertRow(item: NewItem) {
  return { ...item, assignee_fold: foldCase(item.assignee), meta: serializeMeta(item.meta) };
}

function patchRow(write: ItemWrite) {
  const { fields, ...rest } = write;
  if (fields === undefined) return rest;
  return {
    ...rest,
    ...fields,
    assignee_fold: foldCase(fields.assignee),
    meta: serializeMeta(fields.meta),
  };
}

export class D1ItemWriter {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  // apply writes a plan in one transaction. It answers null, having changed
  // nothing, when the stored data no longer matches the snapshot the plan
  // was made from or a status it uses is gone; the caller plans again.
  async apply(plan: WritePlan): Promise<Written<PlacedItems> | null> {
    try {
      return await this.#commit(plan);
    } catch (error) {
      if (isStaleSnapshot(error) || isForeignKeyViolation(error)) return null;
      throw error;
    }
  }

  async #commit(plan: WritePlan): Promise<Written<PlacedItems>> {
    const statements: D1PreparedStatement[] = [];
    if (plan.versions.size > 0) {
      statements.push(guard(this.#db, VERSIONS, jsonParam([...plan.versions]), plan.versions.size));
    }
    if (plan.writes.length > 0) {
      statements.push(
        this.#db.prepare(PATCH).bind(jsonParam(plan.writes.map(patchRow))),
        guardChanges(this.#db, plan.writes.length),
      );
    }
    const insertIndex = plan.inserts.length > 0 ? statements.length : -1;
    if (insertIndex !== -1) {
      statements.push(this.#db.prepare(INSERT).bind(jsonParam(plan.inserts.map(insertRow))));
    }
    const { results, seq } = await commit(this.#db, statements);
    const stored = new Map<number, Item>();
    for (const result of results) {
      for (const item of rowsOf(result, itemRow)) stored.set(item.id, item);
    }
    // INSERT takes its rows in input order, so ids rise in input order.
    const inserted =
      insertIndex === -1 ? [] : rowsOf(results[insertIndex], itemRow).sort((a, b) => a.id - b.id);
    const answer = (ref: Answer) =>
      'stored' in ref ? stored.get(ref.stored)! : inserted[ref.inserted]!;
    return {
      value: {
        items: plan.answers.map(answer),
        respaced: plan.respaced.map((id) => stored.get(id)!),
      },
      seq,
    };
  }
}
