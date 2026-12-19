import { z } from 'zod';
import type { Meta } from '../../domain/authorship.ts';

const storedMeta = z
  .string()
  .transform((text) => JSON.parse(text) as unknown)
  .pipe(z.record(z.string(), z.string()));

export const authorshipRow = {
  created_by: z.string(),
  updated_by: z.string(),
  meta: storedMeta,
};

export const AUTHORSHIP_COLUMNS = Object.keys(authorshipRow).join(', ');

export function serializeMeta(meta: Meta): string {
  return JSON.stringify(meta);
}
