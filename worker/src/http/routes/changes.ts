import { Hono } from 'hono';
import type { AppEnv } from '../env.ts';
import { upgradeRequired } from '../errors.ts';

export const changeRoutes = new Hono<AppEnv>().get('/', (c) => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') throw upgradeRequired();
  return c.get('container').subscribers.accept(c.req.raw);
});
