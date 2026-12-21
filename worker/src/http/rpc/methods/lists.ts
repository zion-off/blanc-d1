import { z } from 'zod';
import {
  guardedListUpdateSchema,
  listSchema,
  newListSchema,
  sweepSchema,
} from '../../../domain/list.ts';
import { keyed, methodsOf } from '../method.ts';

const { read, write } = methodsOf('lists');
const byId = z.object({ id: listSchema.shape.id });

export const listMethods = [
  write('lists.create', z.object({ list: newListSchema }), async (lists, { list }) =>
    keyed('list', await lists.create(list)),
  ),
  read('lists.get', byId, async (lists, { id }) => ({ list: await lists.get(id) })),
  read('lists.find_by_name', z.object({ name: z.string() }), async (lists, { name }) => ({
    list: await lists.findByName(name),
  })),
  read('lists.all', z.object({}), async (lists) => ({ lists: await lists.all() })),
  read('lists.summaries', z.object({}), async (lists) => ({ lists: await lists.summaries() })),
  write('lists.update', guardedListUpdateSchema, async (lists, { list, expected_updated_at }) =>
    keyed('list', await lists.update(list, expected_updated_at)),
  ),
  write('lists.delete', byId, (lists, { id }) => lists.delete(id)),
  write('lists.sweep', sweepSchema, (lists, sweep) => lists.sweep(sweep)),
];
