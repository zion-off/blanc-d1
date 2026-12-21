import { Hono } from 'hono';
import type { Container } from '../container.ts';
import type { Bindings } from '../env.ts';
import type { AppEnv } from './env.ts';
import { errorResponse } from './errors.ts';
import { requireToken, withContainer } from './middleware.ts';
import { itemMethods } from './rpc/methods/items.ts';
import { listMethods } from './rpc/methods/lists.ts';
import { retentionMethods } from './rpc/methods/retention.ts';
import { statusMethods } from './rpc/methods/statuses.ts';
import { rpcRoutes } from './rpc/routes.ts';
import { changeRoutes } from './routes/changes.ts';
import { healthRoutes } from './routes/health.ts';

export function createApp(containerFor: (env: Bindings) => Container): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('/v1/*', withContainer(containerFor));
  app.use('/v1/*', requireToken);
  app.route('/v1/health', healthRoutes);
  app.route('/v1/changes', changeRoutes);
  app.route(
    '/v1',
    rpcRoutes([...listMethods, ...itemMethods, ...statusMethods, ...retentionMethods]),
  );

  app.notFound((c) => c.json({ error: { kind: 'not_found', message: 'Not found' } }, 404));
  app.onError(errorResponse);

  return app;
}
