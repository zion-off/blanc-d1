import { z } from 'zod';
import { builtinStatusesSchema, newStatusSchema, statusSchema } from '../../../domain/status.ts';
import { methodsOf } from '../method.ts';

const define = methodsOf('statuses');
const byKey = z.object({ key: statusSchema.shape.key });

export const statusMethods = [
  define(
    'statuses.create',
    z.object({ status: newStatusSchema }),
    async (statuses, { status }) => ({
      status: await statuses.create(status),
    }),
  ),
  define('statuses.get', byKey, async (statuses, { key }) => ({ status: await statuses.get(key) })),
  define('statuses.all', z.object({}), async (statuses) => ({ statuses: await statuses.all() })),
  define('statuses.delete', byKey, async (statuses, { key }) => statuses.delete(key)),
  define(
    'statuses.seed',
    z.object({ statuses: builtinStatusesSchema }),
    async (statuses, { statuses: builtin }) => statuses.seed(builtin),
  ),
];
