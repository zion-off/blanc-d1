import { z } from 'zod';
import { batchOf } from '../../../domain/batch.ts';
import { id } from '../../../domain/fields.ts';
import {
  filterSchema,
  guardedItemUpdateSchema,
  listScopeSchema,
  newItemSchema,
} from '../../../domain/item.ts';
import { keyed, methodsOf } from '../method.ts';

const { read, write } = methodsOf('items');
const ids = z.object({ ids: z.array(id).min(1) });

export const itemMethods = [
  write('items.create', z.object({ item: newItemSchema }), async (items, { item }) =>
    keyed('item', await items.create(item)),
  ),
  read('items.get', ids, async (items, params) => ({ items: await items.get(params.ids) })),
  read(
    'items.by_lists',
    z.object({ scope: listScopeSchema, filter: filterSchema.optional() }),
    async (items, { scope, filter }) => ({ lists: await items.byLists(scope, filter ?? {}) }),
  ),
  write('items.update', guardedItemUpdateSchema, async (items, { item, expected_updated_at }) =>
    items.update(item, expected_updated_at),
  ),
  write(
    'items.delete',
    z.object({ ids: batchOf(id) }),
    (items, params) => items.delete(params.ids),
    { batch: 'ids' },
  ),
];
