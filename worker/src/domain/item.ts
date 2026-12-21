import { z } from 'zod';
import { authorshipShape } from './authorship.ts';
import {
  id,
  MAX_LIST_VALUES,
  MAX_NAME_LENGTH,
  MAX_SEARCH_LENGTH,
  MAX_TEXT_LENGTH,
  MAX_TITLE_LENGTH,
  timestamp,
} from './fields.ts';
import { foldCase } from './fold.ts';
import { checkPlacement, PlacementError, type Placement } from './rank/place.ts';
import type { Written } from './written.ts';

const fields = {
  title: z.string().min(1).max(MAX_TITLE_LENGTH),
  notes: z.string().max(MAX_TEXT_LENGTH),
  status: z.string().min(1).max(MAX_NAME_LENGTH),
  assignee: z.string().max(MAX_NAME_LENGTH),
  updated_at: timestamp,
  ...authorshipShape,
};

export const itemSchema = z.object({
  id,
  list_id: id,
  title: z.string().min(1).max(MAX_TITLE_LENGTH),
  notes: z.string().max(MAX_TEXT_LENGTH),
  status: z.string().min(1).max(MAX_NAME_LENGTH),
  assignee: z.string().max(MAX_NAME_LENGTH),
  rank: z.string().min(1).max(MAX_NAME_LENGTH),
  created_at: timestamp,
  updated_at: timestamp,
  ...authorshipShape,
});
export type Item = z.output<typeof itemSchema>;

// itemRecordSchema is an item as the store keeps and answers it. The store
// wrote it, so it is read without the rules a request is checked against.
export const itemRecordSchema = z.object({
  id: z.number(),
  list_id: z.number(),
  title: z.string(),
  notes: z.string(),
  status: z.string(),
  assignee: z.string(),
  rank: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  created_by: z.string(),
  updated_by: z.string(),
  meta: z.record(z.string(), z.string()),
});

// The fields an update replaces, apart from updated_at.
export type ItemFields = Omit<z.output<z.ZodObject<typeof fields>>, 'updated_at'>;

// An id of 0 names nothing, so it is the same as leaving the id out.
const optionalRef = id.transform((value) => (value === 0 ? undefined : value)).optional();

// A placement that fits no list is refused before anything is read. Whether
// the anchor is in the list is up to place.
export const placementSchema = z
  .object({ position: z.string(), anchor_id: optionalRef })
  .superRefine((at, ctx) => {
    try {
      checkPlacement(at);
    } catch (error) {
      if (!(error instanceof PlacementError)) throw error;
      ctx.addIssue({ code: 'custom', message: error.message });
    }
  });

export const BOTTOM: Placement = { position: 'bottom' };

export const itemInputSchema = z.object({ ...fields, created_at: timestamp });
export type ItemInput = z.output<typeof itemInputSchema>;

export const itemUpdateSchema = z
  .object({
    id: id.positive(),
    expected_updated_at: timestamp,
    ...fields,
    list_id: optionalRef,
    placement: placementSchema.optional(),
  })
  .refine((update) => update.placement?.anchor_id !== update.id, {
    message: 'an item cannot be placed next to itself',
    path: ['placement', 'anchor_id'],
  });
export type ItemUpdate = z.output<typeof itemUpdateSchema>;

export const itemReplacementSchema = itemSchema.omit({ created_at: true });
export type ItemReplacement = z.output<typeof itemReplacementSchema>;

export const guardedItemUpdateSchema = z.object({
  item: itemReplacementSchema,
  expected_updated_at: timestamp,
});

export const filterSchema = z.object({
  statuses: z.array(z.string().max(MAX_NAME_LENGTH)).max(MAX_LIST_VALUES).optional(),
  assignee: z.string().max(MAX_NAME_LENGTH).optional(),
  text: z.string().max(MAX_SEARCH_LENGTH).optional(),
});
export type ItemFilter = z.output<typeof filterSchema>;

export type ListScope = { list_ids: number[] } | { all_lists: true; include_archived: boolean };

// An empty list_ids is the same as leaving it out.
export const listScopeSchema = z
  .object({
    list_ids: z.array(id).optional(),
    all_lists: z.boolean().optional(),
    include_archived: z.boolean().optional(),
  })
  .transform(({ list_ids, ...rest }) => ({
    ...rest,
    list_ids: list_ids?.length === 0 ? undefined : list_ids,
  }))
  .refine(
    (scope) => (scope.all_lists === true) !== (scope.list_ids !== undefined),
    'a scope takes either list_ids or all_lists',
  )
  .transform((scope): ListScope =>
    scope.list_ids === undefined
      ? { all_lists: true, include_archived: scope.include_archived ?? false }
      : { list_ids: scope.list_ids },
  );

export function textMatcher(text: string | undefined): (item: Item) => boolean {
  const folded = foldCase(text ?? '');
  return (item) =>
    folded === '' || foldCase(item.title).includes(folded) || foldCase(item.notes).includes(folded);
}

export type ListItems = { list_id: number; items: Item[] };

export type PlacedItems = { items: Item[]; respaced: Item[] };

export interface ItemRepository {
  create(
    listId: number,
    placement: Placement,
    inputs: readonly ItemInput[],
  ): Promise<Written<PlacedItems>>;
  get(ids: readonly number[]): Promise<Item[]>;
  byLists(scope: ListScope, filter: ItemFilter): Promise<ListItems[]>;
  update(item: ItemReplacement, expectedUpdatedAt: string): Promise<Written<null>>;
  delete(ids: readonly number[]): Promise<Written<null>>;
}
