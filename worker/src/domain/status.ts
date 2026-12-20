import { z } from 'zod';
import { MAX_LIST_VALUES, MAX_NAME_LENGTH } from './fields.ts';
import type { Written } from './written.ts';

export const categorySchema = z.enum(['open', 'active', 'closed']);

export const statusSchema = z.object({
  key: z.string().min(1).max(MAX_NAME_LENGTH),
  name: z.string().min(1).max(MAX_NAME_LENGTH),
  category: categorySchema,
  builtin: z.boolean(),
  position: z.number().int().nonnegative(),
});
export type Status = z.output<typeof statusSchema>;

// statusRecordSchema is a status as the store keeps and answers it, read
// without the rules a request is checked against.
export const statusRecordSchema = z.object({
  key: z.string(),
  name: z.string(),
  category: categorySchema,
  builtin: z.boolean(),
  position: z.number(),
}) satisfies z.ZodType<Status>;

export const newStatusSchema = statusSchema.pick({ key: true, name: true, category: true });
export type NewStatus = z.output<typeof newStatusSchema>;

export const builtinStatusesSchema = z.array(statusSchema).max(MAX_LIST_VALUES);

export interface StatusRepository {
  create(status: NewStatus): Promise<Written<Status>>;
  get(key: string): Promise<Status>;
  all(): Promise<Status[]>;
  delete(key: string): Promise<Written<null>>;
  seed(statuses: readonly Status[]): Promise<Written<Status[]>>;
}
