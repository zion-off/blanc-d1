import { Hono } from 'hono';
import { invalid } from '../../domain/errors.ts';
import { parseStart } from '../../feed/start.ts';
import type { AppEnv } from '../env.ts';
import { upgradeRequired } from '../errors.ts';

export const changeRoutes = new Hono<AppEnv>().get('/', (c) => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') throw upgradeRequired();
  if (parseStart(c.req.query('after')) === null) throw invalid('after must be a change seq');
  return c.get('container').subscribers.accept(c.req.raw);
});
