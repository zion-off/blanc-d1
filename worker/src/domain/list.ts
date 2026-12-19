import { z } from 'zod';
import { authorshipShape } from './authorship.ts';
import { id, MAX_NAME_LENGTH, timestamp } from './fields.ts';

export const listSchema = z.object({
  id,
  name: z.string().min(1).max(MAX_NAME_LENGTH),
  assignee: z.string().max(MAX_NAME_LENGTH),
  archived: z.boolean(),
  created_at: timestamp,
  updated_at: timestamp,
  ...authorshipShape,
});
export type List = z.output<typeof listSchema>;

export const newListSchema = listSchema.omit({ id: true });
export type NewList = z.output<typeof newListSchema>;

export const listUpdateSchema = listSchema.omit({ created_at: true, created_by: true });
export type ListUpdate = z.output<typeof listUpdateSchema>;

export const guardedListUpdateSchema = z.object({
  list: listUpdateSchema,
  expected_updated_at: timestamp,
});

export const listSummarySchema = listSchema.extend({
  open: z.number().int().nonnegative(),
  active: z.number().int().nonnegative(),
  closed: z.number().int().nonnegative(),
});
export type ListSummary = z.output<typeof listSummarySchema>;

export interface ListRepository {
  create(list: NewList): Promise<List>;
  get(id: number): Promise<List>;
  findByName(name: string): Promise<List>;
  all(): Promise<List[]>;
  summaries(): Promise<ListSummary[]>;
  update(list: ListUpdate, expectedUpdatedAt: string): Promise<void>;
  delete(id: number): Promise<void>;
}
