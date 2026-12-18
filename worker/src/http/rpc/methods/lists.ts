import { z } from 'zod';
import { listSchema, listUpdateSchema, newListSchema } from '../../../domain/list.ts';
import { methodsOf } from '../method.ts';

const { read, write } = methodsOf('lists');
const byId = z.object({ id: listSchema.shape.id });

export const listMethods = [
  write('lists.create', z.object({ list: newListSchema }), async (lists, { list }) => ({
    list: await lists.create(list),
  })),
  read('lists.get', byId, async (lists, { id }) => ({ list: await lists.get(id) })),
  read('lists.find_by_name', z.object({ name: z.string() }), async (lists, { name }) => ({
    list: await lists.findByName(name),
  })),
  read('lists.all', z.object({}), async (lists) => ({ lists: await lists.all() })),
  read('lists.summaries', z.object({}), async (lists) => ({ lists: await lists.summaries() })),
  write('lists.update', z.object({ list: listUpdateSchema }), async (lists, { list }) =>
    lists.update(list),
  ),
  write('lists.delete', byId, async (lists, { id }) => lists.delete(id)),
];
