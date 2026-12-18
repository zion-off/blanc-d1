import { Hono } from 'hono';
import type { AppEnv } from '../env.ts';

export const healthRoutes = new Hono<AppEnv>().get('/', async (c) => {
  const report = await c.get('container').health.check();
  return c.json(report, report.database ? 200 : 503);
});
