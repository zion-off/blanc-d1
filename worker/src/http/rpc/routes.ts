import { Hono } from 'hono';
import { invalid } from '../../domain/errors.ts';
import type { AppEnv } from '../env.ts';
import { unknownMethod } from '../errors.ts';
import { announceInBackground } from '../announce.ts';
import { withSchema } from '../middleware.ts';
import type { Method } from './method.ts';

async function readBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    throw invalid('request body is not valid JSON');
  }
}

export function rpcRoutes(methods: readonly Method[]): Hono<AppEnv> {
  const byName = new Map(methods.map((method) => [method.name, method]));
  return new Hono<AppEnv>().use(withSchema).post('/:method', async (c) => {
    const name = c.req.param('method');
    const method = byName.get(name);
    if (method === undefined) throw unknownMethod(name);
    const result = await method.invoke(c.get('container'), await readBody(c.req.raw));
    if (method.effect === 'write') announceInBackground(c);
    return c.json(result ?? null);
  });
}
