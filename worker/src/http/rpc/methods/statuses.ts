import { z } from 'zod';
import { builtinStatusesSchema, newStatusSchema, statusSchema } from '../../../domain/status.ts';
import { keyed, methodsOf } from '../method.ts';

const { read, write } = methodsOf('statuses');
const byKey = z.object({ key: statusSchema.shape.key });

export const statusMethods = [
  write('statuses.create', z.object({ status: newStatusSchema }), async (statuses, { status }) =>
    keyed('status', await statuses.create(status)),
  ),
  read('statuses.get', byKey, async (statuses, { key }) => ({ status: await statuses.get(key) })),
  read('statuses.all', z.object({}), async (statuses) => ({ statuses: await statuses.all() })),
  write('statuses.delete', byKey, (statuses, { key }) => statuses.delete(key)),
  write('statuses.seed', z.object({ statuses: builtinStatusesSchema }), async (statuses, params) =>
    keyed('statuses', await statuses.seed(params.statuses)),
  ),
];
