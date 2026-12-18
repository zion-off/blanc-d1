import { z } from 'zod';
import { MAX_LIST_VALUES, MAX_NAME_LENGTH } from './fields.ts';

export const categorySchema = z.enum(['open', 'active', 'closed']);

export const statusSchema = z.object({
  key: z.string().min(1).max(MAX_NAME_LENGTH),
  name: z.string().min(1).max(MAX_NAME_LENGTH),
  category: categorySchema,
  builtin: z.boolean(),
  position: z.number().int().nonnegative(),
});
export type Status = z.output<typeof statusSchema>;

export const newStatusSchema = statusSchema.pick({ key: true, name: true, category: true });
export type NewStatus = z.output<typeof newStatusSchema>;

export const builtinStatusesSchema = z.array(statusSchema).max(MAX_LIST_VALUES);

export interface StatusRepository {
  create(status: NewStatus): Promise<Status>;
  get(key: string): Promise<Status>;
  all(): Promise<Status[]>;
  delete(key: string): Promise<void>;
  seed(statuses: readonly Status[]): Promise<number>;
}
