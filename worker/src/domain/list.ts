import { z } from 'zod';
import { authorSchema, authorshipShape } from './authorship.ts';
import { id, MAX_NAME_LENGTH, timestamp } from './fields.ts';
import type { Written } from './written.ts';

// listSchema is a list as a request sends it. The store keeps archived_at
// and activity_at itself, so a request that sends them has them dropped.
export const listSchema = z.object({
  id,
  name: z.string().min(1).max(MAX_NAME_LENGTH),
  assignee: z.string().max(MAX_NAME_LENGTH),
  archived: z.boolean(),
  auto_archive: z.boolean().default(true),
  auto_delete: z.boolean().default(true),
  created_at: timestamp,
  updated_at: timestamp,
  ...authorshipShape,
});

// listRecordSchema is a list as the store keeps and answers it, read
// without the rules a request is checked against.
export const listRecordSchema = z.object({
  id: z.number(),
  name: z.string(),
  assignee: z.string(),
  archived: z.boolean(),
  auto_archive: z.boolean(),
  auto_delete: z.boolean(),
  archived_at: z.string().nullable(),
  activity_at: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  created_by: z.string(),
  updated_by: z.string(),
  meta: z.record(z.string(), z.string()),
}) satisfies z.ZodType<z.output<typeof listSchema>>;
export type List = z.output<typeof listRecordSchema>;

export const newListSchema = listSchema.omit({ id: true });
export type NewList = z.output<typeof newListSchema>;

export const listUpdateSchema = listSchema.omit({ created_at: true, created_by: true });
export type ListUpdate = z.output<typeof listUpdateSchema>;

export const guardedListUpdateSchema = z.object({
  list: listUpdateSchema,
  expected_updated_at: timestamp,
});

export type ListSummary = List & { open: number; active: number; closed: number };

// sweepSchema is a sweep: archive the idle lists and delete the lists
// archived for long enough, as of now, in the name of by. A cut-off that is
// missing (or null) turns its rule off.
export const sweepSchema = z.object({
  now: timestamp,
  by: authorSchema,
  archive_idle_before: timestamp.nullish(),
  delete_archived_before: timestamp.nullish(),
});
export type Sweep = z.output<typeof sweepSchema>;

// Swept holds the lists a sweep changed, as its batch read and wrote them,
// each ordered by id: the lists it archived and the lists it deleted, as
// they were.
export type Swept = { archived: ArchivedList[]; deleted: List[] };

// ArchivedList is a list a sweep archived, as it was and as stored after.
export type ArchivedList = { before: List; after: List };

export interface ListRepository {
  create(list: NewList): Promise<Written<List>>;
  get(id: number): Promise<List>;
  findByName(name: string): Promise<List>;
  all(): Promise<List[]>;
  summaries(): Promise<ListSummary[]>;
  update(list: ListUpdate, expectedUpdatedAt: string): Promise<Written<List>>;
  delete(id: number): Promise<Written<null>>;
  sweep(sweep: Sweep): Promise<Written<Swept>>;
}
