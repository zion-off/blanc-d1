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

const MAX_SCOPE_LISTS = 100;

export const scopeSchema = z.object({
  all_lists: z.boolean(),
  list_ids: z.array(z.number().int().positive()).max(MAX_SCOPE_LISTS),
});
export type ChangeScope = z.output<typeof scopeSchema>;

// The scopes a subscriber has until it sends one: a subscriber that starts
// from the present hears every list, and one that resumes hears nothing.
export const EVERY_LIST: ChangeScope = { all_lists: true, list_ids: [] };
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

// LogWindow is a read of the change log: the changes after a seq, and the
// bounds of what the log can tell. Changes up to trimmedThrough were deleted,
// and head is the highest seq the log has reached.
export type LogWindow = {
  trimmedThrough: number;
  head: number;
  changes: RecordedChange[];
};

export interface ChangeLog {
  read(after: number, limit: number): Promise<LogWindow>;
  // trim deletes the changes recorded before olderThan (Unix seconds) and
  // all but the newest keep, and tells whether any are left.
  trim(olderThan: number, keep: number): Promise<boolean>;
}
