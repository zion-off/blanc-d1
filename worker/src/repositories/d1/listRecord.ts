import { z } from 'zod';
import { trimmedInstant } from '../../domain/instant.ts';
import { listRecordSchema } from '../../domain/list.ts';

// keptInstant reads an instant D1 keeps with nine fraction digits, so that
// SQL compares it as text, and answers it without trailing zeros.
const keptInstant = z.string().transform(trimmedInstant);

// storedListSchema is a list record as D1 keeps it, read into the form the
// store answers.
export const storedListSchema = listRecordSchema.extend({
  archived_at: keptInstant.nullable(),
  activity_at: keptInstant,
});
