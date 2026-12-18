import { z } from 'zod';
import { listSchema, listUpdateSchema, newListSchema } from '../../../domain/list.ts';
import { methodsOf } from '../method.ts';

const define = methodsOf('lists');
const byId = z.object({ id: listSchema.shape.id });

export const listMethods = [
  define('lists.create', z.object({ list: newListSchema }), async (lists, { list }) => ({
    list: await lists.create(list),
  })),
  define('lists.get', byId, async (lists, { id }) => ({ list: await lists.get(id) })),
  define('lists.find_by_name', z.object({ name: z.string() }), async (lists, { name }) => ({
    list: await lists.findByName(name),
  })),
  define('lists.all', z.object({}), async (lists) => ({ lists: await lists.all() })),
  define('lists.summaries', z.object({}), async (lists) => ({ lists: await lists.summaries() })),
  define('lists.update', z.object({ list: listUpdateSchema }), async (lists, { list }) =>
    lists.update(list),
  ),
  define('lists.delete', byId, async (lists, { id }) => lists.delete(id)),
];
