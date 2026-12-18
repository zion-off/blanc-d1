import { z } from 'zod';

export const changeSchema = z.object({
  entity: z.enum(['list', 'item', 'status']),
  op: z.enum(['created', 'updated', 'deleted']),
  list_id: z.number().int().nonnegative(),
  ref: z.string(),
});
export type Change = z.output<typeof changeSchema>;

export const MAX_SCOPE_LISTS = 100;

export const scopeSchema = z.object({
  all_lists: z.boolean(),
  list_ids: z.array(z.number().int().positive()).max(MAX_SCOPE_LISTS),
});
export type ChangeScope = z.output<typeof scopeSchema>;

export const EMPTY_SCOPE: ChangeScope = { all_lists: false, list_ids: [] };

export function inScope(change: Change, scope: ChangeScope): boolean {
  if (change.entity !== 'item') return true;
  return scope.all_lists || scope.list_ids.includes(change.list_id);
}

export type RecordedChange = {
  seq: number;
  change: Change;
};

export interface ChangeLog {
  after(seq: number, limit: number): Promise<RecordedChange[]>;
  discardThrough(seq: number): Promise<void>;
}
