import { z } from 'zod';

const days = z.number().int().nonnegative();

// Retention is the number of days after which blanc archives an idle list
// and deletes an archived one, each null until set. The store keeps the
// numbers for blanc and does not act on them.
export type Retention = { archive_after_days: number | null; delete_after_days: number | null };

// retentionChangeSchema is a change to the retention: a field that is
// present replaces the stored value, and a missing (or null) one keeps it.
export const retentionChangeSchema = z.object({
  archive_after_days: days.nullish(),
  delete_after_days: days.nullish(),
});
export type RetentionChange = z.output<typeof retentionChangeSchema>;

export interface RetentionSettings {
  get(): Promise<Retention>;
  set(change: RetentionChange): Promise<Retention>;
}
