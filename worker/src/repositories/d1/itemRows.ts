import { z } from 'zod';
import { itemRecordSchema, type Item } from '../../domain/item.ts';
import { AUTHORSHIP_COLUMNS, authorshipRow } from './authorship.ts';

export const itemRow = itemRecordSchema.extend(authorshipRow) satisfies z.ZodType<Item>;

const NAMES = `id, list_id, title, notes, status, assignee, rank, created_at, updated_at, ${AUTHORSHIP_COLUMNS}`;

// itemColumns lists the columns of an item, qualified with a table alias.
export function itemColumns(alias = ''): string {
  const prefix = alias === '' ? '' : `${alias}.`;
  return NAMES.split(', ')
    .map((name) => prefix + name)
    .join(', ');
}
