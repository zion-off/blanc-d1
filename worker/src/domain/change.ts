import { z } from 'zod';
import type { Item } from './item.ts';
import type { List } from './list.ts';
import type { Status } from './status.ts';

export type ChangeEntity = 'list' | 'item' | 'status';

// Change is one change as the protocol reports it: for a create or an
// update, the record as stored right after it under the key named by
// entity; for an item moved to another list, the list it left.
export type Change = {
  entity: ChangeEntity;
  op: 'created' | 'updated' | 'deleted';
  list_id: number;
  ref: string;
  previous_list_id?: number;
  list?: List;
  item?: Item;
  status?: Status;
};

export const MAX_SCOPE_LISTS = 100;

export const scopeSchema = z.object({
  all_lists: z.boolean(),
  list_ids: z.array(z.number().int().positive()).max(MAX_SCOPE_LISTS),
});
export type ChangeScope = z.output<typeof scopeSchema>;

export const EMPTY_SCOPE: ChangeScope = { all_lists: false, list_ids: [] };

// inScope tells whether a subscriber with scope hears about change: changes
// to lists and statuses always, changes to items when either list of the
// item is watched.
export function inScope(change: Change, scope: ChangeScope): boolean {
  if (change.entity !== 'item' || scope.all_lists) return true;
  return (
    scope.list_ids.includes(change.list_id) ||
    (change.previous_list_id !== undefined && scope.list_ids.includes(change.previous_list_id))
  );
}

export type RecordedChange = {
  seq: number;
  change: Change;
};

export interface ChangeLog {
  after(seq: number, limit: number): Promise<RecordedChange[]>;
  discardThrough(seq: number): Promise<void>;
}
