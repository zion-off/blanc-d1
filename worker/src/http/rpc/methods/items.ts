import { z } from 'zod';
import { filterSchema, itemSchema, itemUpdateSchema, newItemSchema } from '../../../domain/item.ts';
import { methodsOf } from '../method.ts';

const define = methodsOf('items');
const byId = z.object({ id: itemSchema.shape.id });

export const itemMethods = [
  define('items.create', z.object({ item: newItemSchema }), async (items, { item }) => ({
    item: await items.create(item),
  })),
  define('items.get', byId, async (items, { id }) => ({ item: await items.get(id) })),
  define(
    'items.by_list',
    z.object({ list_id: itemSchema.shape.list_id, filter: filterSchema.default({}) }),
    async (items, { list_id, filter }) => ({ items: await items.byList(list_id, filter) }),
  ),
  define('items.update', z.object({ item: itemUpdateSchema }), async (items, { item }) =>
    items.update(item),
  ),
  define('items.delete', byId, async (items, { id }) => items.delete(id)),
];
