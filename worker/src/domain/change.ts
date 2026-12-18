import { z } from 'zod';

export const changeSchema = z.object({
  entity: z.enum(['list', 'item', 'status']),
  op: z.enum(['created', 'updated', 'deleted']),
  list_id: z.number().int().nonnegative(),
  ref: z.string(),
});
export type Change = z.output<typeof changeSchema>;

export type RecordedChange = {
  seq: number;
  change: Change;
};

export interface ChangeLog {
  after(seq: number, limit: number): Promise<RecordedChange[]>;
  discardThrough(seq: number): Promise<void>;
}
