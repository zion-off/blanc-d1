import { Hono } from 'hono';
import type { Container } from '../container.ts';
import type { Bindings } from '../env.ts';
import { HttpError } from '../errors.ts';
import type { AppEnv } from './env.ts';
import { requireToken, withContainer } from './middleware.ts';
import { healthRoutes } from './routes/health.ts';

export function createApp(containerFor: (env: Bindings) => Container): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('/v1/*', withContainer(containerFor));
  app.use('/v1/*', requireToken);
  app.route('/v1/health', healthRoutes);

  app.notFound((c) => c.json({ error: 'Not found' }, 404));

  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json({ error: error.message }, error.status, error.headers);
    }
    console.error('unhandled error', {
      method: c.req.method,
      path: new URL(c.req.url).pathname,
      name: error.name,
      message: error.message,
      stack: error.stack,
    });
    return c.json({ error: 'Internal error' }, 500);
  });

  return app;
}
