import { z } from 'zod';
import { builtinStatusesSchema, newStatusSchema, statusSchema } from '../../../domain/status.ts';
import { methodsOf } from '../method.ts';

const { read, write, writeIfChanged } = methodsOf('statuses');
const byKey = z.object({ key: statusSchema.shape.key });

export const statusMethods = [
  write('statuses.create', z.object({ status: newStatusSchema }), async (statuses, { status }) => ({
    status: await statuses.create(status),
  })),
  read('statuses.get', byKey, async (statuses, { key }) => ({ status: await statuses.get(key) })),
  read('statuses.all', z.object({}), async (statuses) => ({ statuses: await statuses.all() })),
  write('statuses.delete', byKey, async (statuses, { key }) => statuses.delete(key)),
  writeIfChanged(
    'statuses.seed',
    z.object({ statuses: builtinStatusesSchema }),
    async (statuses, { statuses: builtin }) => ({
      result: null,
      changed: (await statuses.seed(builtin)) > 0,
    }),
  ),
];
