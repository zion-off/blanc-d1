import { invalid, type DomainError } from './errors.ts';
import { microsecondAfter } from './instant.ts';
import type { ItemFields, ItemInput } from './item.ts';
import { place, PlacementError, type Placement, type Plan } from './rank/place.ts';

// StoredItem is what a write needs to know about an item already stored:
// where it is, and the updated_at the write is checked against.
export type StoredItem = { id: number; list_id: number; rank: string; updated_at: string };

// Snapshot is what a write read before planning: the lists it places items
// in, each with its order_version and its items in (rank, id) order, every
// stored item it names, and which of the statuses it uses exist.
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

  // stored returns an item as it stood before the batch.
  stored(id: number): StoredItem {
    return this.#snapshot.items.get(id)!;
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
