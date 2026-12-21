import { z } from 'zod';
import { id } from '../../../domain/fields.ts';
import {
  filterSchema,
  guardedItemUpdateSchema,
  itemSchema,
  newItemSchema,
} from '../../../domain/item.ts';
import { keyed, methodsOf } from '../method.ts';

const { read, write } = methodsOf('items');
const byId = z.object({ id: itemSchema.shape.id });
const ids = z.object({ ids: z.array(id).min(1) });

export const itemMethods = [
  write('items.create', z.object({ item: newItemSchema }), async (items, { item }) =>
    keyed('item', await items.create(item)),
  ),
  read('items.get', ids, async (items, params) => ({ items: await items.get(params.ids) })),
  read(
    'items.by_list',
    z.object({ list_id: itemSchema.shape.list_id, filter: filterSchema.default({}) }),
    async (items, { list_id, filter }) => ({ items: await items.byList(list_id, filter) }),
  ),
  write('items.update', guardedItemUpdateSchema, async (items, { item, expected_updated_at }) =>
    items.update(item, expected_updated_at),
  ),
  write('items.delete', byId, (items, { id }) => items.delete(id)),
];
