import { conflict, DomainError, invalid, notFound } from './errors.ts';
import { latest, microsecondAfter, sameInstant } from './instant.ts';
import { placementOf, type ItemFields, type ItemInput, type ItemUpdate } from './item.ts';
import { place, PlacementError, type Placement, type Plan } from './rank/place.ts';

// StoredItem is what a write needs to know about an item already stored:
// where it is, and the updated_at the write is checked against.
export type StoredItem = { id: number; list_id: number; rank: string; updated_at: string };

// Snapshot is what a write read before planning: the lists it places items
// in, each with its order_version and, in (rank, id) order, its items or the
// run of them around the one place written to, every stored item it names, and
// which of the statuses it uses exist.
export type Snapshot = {
  lists: ReadonlyMap<number, { version: number; items: readonly StoredItem[] }>;
  items: ReadonlyMap<number, StoredItem>;
  statuses: ReadonlySet<string>;
};

// ItemWrite is the one write of a stored item: the fields of an update
// entry, if any, and the list, rank and updated_at it ends up with. list_id
// and rank are left out when they do not change. The write applies only if
// the stored updated_at is still expected_updated_at and, when
// expected_list_id is set, the item is still in that list.
export type ItemWrite = {
  id: number;
  expected_updated_at: string;
  expected_list_id?: number;
  fields?: ItemFields;
  list_id?: number;
  rank?: string;
  updated_at: string;
};

export type NewItem = ItemInput & { list_id: number; rank: string };

// Answer names an item a write answers with: a stored item by its id, or
// the item inserted for the input at a position.
export type Answer = { stored: number } | { inserted: number };

// WritePlan is a batch write worked out from a snapshot. versions holds the
// order_version read of every list items were placed in; the write applies
// only if they are unchanged. Each touched item is written once, with its
// state after the whole batch. answers are the items to answer with, and
// respaced the ids of the respaced items, in order.
export type WritePlan = {
  versions: ReadonlyMap<number, number>;
  inserts: readonly NewItem[];
  writes: readonly ItemWrite[];
  answers: readonly Answer[];
  respaced: readonly number[];
};

// needsSnapshot tells whether an update batch places items, which needs the
// stored lists. Other batches are planned from the request alone.
export function needsSnapshot(updates: readonly ItemUpdate[]): boolean {
  return updates.some((update) => update.placement !== undefined);
}

// planUnplacedUpdates plans a batch that places nothing, checked against the
// updated_at the client read and the list each entry names. An entry that
// names another list than its item's moves it, so its write does not apply
// and the batch is planned from a snapshot instead.
export function planUnplacedUpdates(updates: readonly ItemUpdate[]): WritePlan {
  return {
    versions: new Map(),
    inserts: [],
    writes: updates.map((update) => ({
      id: update.id,
      expected_updated_at: update.expected_updated_at,
      expected_list_id: update.list_id,
      fields: fieldsOf(update),
      updated_at: update.updated_at,
    })),
    answers: updates.map((update) => ({ stored: update.id })),
    respaced: [],
  };
}

export function planUpdates(updates: readonly ItemUpdate[], snapshot: Snapshot): WritePlan {
  const board = new Board(snapshot);
  const fields = new Map<number, ItemFields>();
  updates.forEach((update, index) => {
    try {
      applyUpdate(board, update);
    } catch (error) {
      throw error instanceof DomainError ? error.at({ index, id: update.id }) : error;
    }
    fields.set(update.id, fieldsOf(update));
  });
  return {
    versions: board.placedVersions(),
    inserts: [],
    writes: board.writes(fields),
    answers: updates.map((update) => ({ stored: update.id })),
    respaced: board.respacedIds(),
  };
}

export function planCreate(
  listId: number,
  placement: Placement,
  inputs: readonly ItemInput[],
  snapshot: Snapshot,
): WritePlan {
  const board = new Board(snapshot);
  board.requireList(listId);
  const plan = board.place(listId, placement, inputs.length, inputs[0]!.updated_at);
  inputs.forEach((input, index) => {
    if (!snapshot.statuses.has(input.status)) throw missingStatus(input.status).at({ index });
  });
  return {
    versions: board.placedVersions(),
    inserts: inputs.map((input, i) => ({ ...input, list_id: listId, rank: plan.ranks[i]! })),
    writes: board.writes(new Map()),
    answers: inputs.map((_, index) => ({ inserted: index })),
    respaced: board.respacedIds(),
  };
}

// applyUpdate checks an entry against its item as stored before the batch:
// an earlier entry that respaced the item is not a concurrent change.
function applyUpdate(board: Board, update: ItemUpdate): void {
  const item = board.item(update.id);
  if (!sameInstant(board.stored(update.id).updated_at, update.expected_updated_at)) {
    throw conflict('item', update.id);
  }
  board.requireStatus(update.status);
  const target = update.list_id ?? item.list_id;
  const moving = target !== item.list_id;
  if (moving) board.requireList(target);
  const placement = moving ? placementOf(update) : update.placement;
  if (placement !== undefined) {
    const [rank] = board.place(target, placement, 1, update.updated_at, update.id).ranks;
    board.move(update.id, target, rank!);
  }
  board.stamp(update.id, update.updated_at);
}

function fieldsOf(update: ItemUpdate): ItemFields {
  const { title, notes, status, assignee, created_by, updated_by, meta } = update;
  return { title, notes, status, assignee, created_by, updated_by, meta };
}

function missingStatus(status: string): DomainError {
  return invalid(`status "${status}" does not exist`);
}

function placementError(error: unknown): unknown {
  return error instanceof PlacementError ? invalid(error.message) : error;
}

// Board replays a batch on a snapshot, entry by entry, so each entry sees the
// state the entries before it left.
class Board {
  readonly #snapshot: Snapshot;
  readonly #items = new Map<number, StoredItem>();
  readonly #lists = new Map<number, StoredItem[]>();
  readonly #placed = new Map<number, number>();
  readonly #respaced = new Set<number>();

  constructor(snapshot: Snapshot) {
    this.#snapshot = snapshot;
    for (const item of snapshot.items.values()) this.#items.set(item.id, { ...item });
    for (const [id, list] of snapshot.lists) {
      this.#lists.set(
        id,
        list.items.map((item) => this.#items.get(item.id)!),
      );
    }
  }

  item(id: number): StoredItem {
    const item = this.#items.get(id);
    if (item === undefined) throw notFound('item', id);
    return item;
  }

  // stored returns an item as it stood before the batch.
  stored(id: number): StoredItem {
    return this.#snapshot.items.get(id)!;
  }

  requireStatus(status: string): void {
    if (!this.#snapshot.statuses.has(status)) throw missingStatus(status);
  }

  requireList(id: number): void {
    if (!this.#lists.has(id)) throw invalid(`list ${id} does not exist`);
  }

  // place works out the ranks of n items put into a list, leaving out the
  // item being moved, and respaces the siblings the plan rewrites.
  place(listId: number, at: Placement, n: number, updatedAt: string, moving?: number): Plan {
    const siblings = this.#lists.get(listId)!.filter((item) => item.id !== moving);
    let plan: Plan;
    try {
      plan = place(siblings, at, n);
    } catch (error) {
      throw placementError(error);
    }
    this.#placed.set(listId, this.#snapshot.lists.get(listId)!.version);
    for (const rewrite of plan.rewrites) {
      const sibling = this.#items.get(rewrite.id)!;
      sibling.rank = rewrite.rank;
      sibling.updated_at = microsecondAfter(sibling.updated_at, updatedAt);
      this.#respaced.add(rewrite.id);
    }
    this.#sort(listId);
    return plan;
  }

  move(id: number, listId: number, rank: string): void {
    const item = this.#items.get(id)!;
    const from = this.#lists.get(item.list_id);
    // A list read as a window does not hold the item being moved.
    const at = from?.indexOf(item) ?? -1;
    if (at !== -1) from!.splice(at, 1);
    item.list_id = listId;
    item.rank = rank;
    this.#lists.get(listId)!.push(item);
    this.#sort(listId);
  }

  // stamp dates an item written by an entry. An item an earlier entry
  // respaced keeps an updated_at after the respaced one, so a record's
  // updated_at never goes back within a batch.
  stamp(id: number, updatedAt: string): void {
    const item = this.#items.get(id)!;
    item.updated_at = this.#respaced.has(id)
      ? latest(updatedAt, microsecondAfter(item.updated_at))
      : updatedAt;
  }

  placedVersions(): Map<number, number> {
    return this.#placed;
  }

  respacedIds(): number[] {
    return [...this.#respaced];
  }

  // writes returns one write for every stored item the batch changed.
  writes(fields: ReadonlyMap<number, ItemFields>): ItemWrite[] {
    const touched = new Set([...fields.keys(), ...this.#respaced]);
    return [...touched].map((id) => {
      const stored = this.stored(id);
      const now = this.#items.get(id)!;
      return {
        id,
        expected_updated_at: stored.updated_at,
        fields: fields.get(id),
        list_id: now.list_id === stored.list_id ? undefined : now.list_id,
        rank: now.rank === stored.rank ? undefined : now.rank,
        updated_at: now.updated_at,
      };
    });
  }

  #sort(listId: number): void {
    this.#lists
      .get(listId)!
      .sort((a, b) => (a.rank === b.rank ? a.id - b.id : a.rank < b.rank ? -1 : 1));
  }
}
