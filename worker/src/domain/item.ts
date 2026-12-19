import { z } from 'zod';
import { authorshipShape } from './authorship.ts';
import { foldCase } from './fold.ts';
import {
  id,
  MAX_LIST_VALUES,
  MAX_NAME_LENGTH,
  MAX_SEARCH_LENGTH,
  MAX_TEXT_LENGTH,
  MAX_TITLE_LENGTH,
  timestamp,
} from './fields.ts';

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

export const newItemSchema = itemSchema.omit({ id: true });
export type NewItem = z.output<typeof newItemSchema>;

export const itemUpdateSchema = itemSchema.omit({ created_at: true, created_by: true });
export type ItemUpdate = z.output<typeof itemUpdateSchema>;

export const guardedItemUpdateSchema = z.object({
  item: itemUpdateSchema,
  expected_updated_at: timestamp,
});

export const filterSchema = z.object({
  statuses: z.array(z.string().max(MAX_NAME_LENGTH)).max(MAX_LIST_VALUES).optional(),
  assignee: z.string().max(MAX_NAME_LENGTH).optional(),
  text: z.string().max(MAX_SEARCH_LENGTH).optional(),
});
export type ItemFilter = z.output<typeof filterSchema>;

export function filterMatcher(filter: ItemFilter): (item: Item) => boolean {
  const assignee = foldCase(filter.assignee ?? '');
  const text = foldCase(filter.text ?? '');
  return (item) =>
    (assignee === '' || foldCase(item.assignee) === assignee) &&
    (text === '' || foldCase(item.title).includes(text) || foldCase(item.notes).includes(text));
}

export interface ItemRepository {
  create(item: NewItem): Promise<Item>;
  get(id: number): Promise<Item>;
  byList(listId: number, filter: ItemFilter): Promise<Item[]>;
  update(item: ItemUpdate, expectedUpdatedAt: string): Promise<void>;
  delete(id: number): Promise<void>;
}
