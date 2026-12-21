import { z } from 'zod';
import { batchOf } from '../../../domain/batch.ts';
import { id } from '../../../domain/fields.ts';
import {
  BOTTOM,
  filterSchema,
  itemInputSchema,
  itemUpdateSchema,
  listScopeSchema,
  placementSchema,
} from '../../../domain/item.ts';
import { methodsOf } from '../method.ts';

const { read, write } = methodsOf('items');
const ids = z.object({ ids: z.array(id).min(1) });

export const itemMethods = [
  read('items.get', ids, async (items, params) => ({ items: await items.get(params.ids) })),
  read(
    'items.by_lists',
    z.object({ scope: listScopeSchema, filter: filterSchema.optional() }),
    async (items, { scope, filter }) => ({ lists: await items.byLists(scope, filter ?? {}) }),
  ),
  write(
    'items.create',
    z.object({
      list_id: id,
      placement: placementSchema.optional(),
      items: batchOf(itemInputSchema),
    }),
    (items, params) => items.create(params.list_id, params.placement ?? BOTTOM, params.items),
    { batch: 'items' },
  ),
  write(
    'items.update',
    z.object({ updates: batchOf(itemUpdateSchema) }),
    (items, params) => items.update(params.updates),
    { batch: 'updates' },
  ),
  write(
    'items.delete',
    z.object({ ids: batchOf(id) }),
    (items, params) => items.delete(params.ids),
    { batch: 'ids' },
  ),
];
