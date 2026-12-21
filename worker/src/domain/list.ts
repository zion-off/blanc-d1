import { z } from 'zod';
import { authorshipShape } from './authorship.ts';
import { id, MAX_NAME_LENGTH, timestamp } from './fields.ts';
import type { Written } from './written.ts';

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

// listRecordSchema is a list as the store keeps and answers it, read
// without the rules a request is checked against.
export const listRecordSchema = z.object({
  id: z.number(),
  name: z.string(),
  assignee: z.string(),
  archived: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
  created_by: z.string(),
  updated_by: z.string(),
  meta: z.record(z.string(), z.string()),
}) satisfies z.ZodType<List>;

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
  create(list: NewList): Promise<Written<List>>;
  get(id: number): Promise<List>;
  findByName(name: string): Promise<List>;
  all(): Promise<List[]>;
  summaries(): Promise<ListSummary[]>;
  update(list: ListUpdate, expectedUpdatedAt: string): Promise<Written<List>>;
  delete(id: number): Promise<Written<null>>;
}
