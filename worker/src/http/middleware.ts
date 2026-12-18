import type { Context, MiddlewareHandler } from 'hono';
import type { Container } from '../container.ts';
import type { Bindings } from '../env.ts';
import type { AppEnv } from './env.ts';
import { unauthorized } from './errors.ts';

const BEARER = /^Bearer (\S+)$/i;

export function withContainer(
  containerFor: (env: Bindings) => Container,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.set('container', containerFor(c.env));
    await next();
  };
}

export const withSchema: MiddlewareHandler<AppEnv> = async (c, next) => {
  await c.get('container').schema.ensure();
  await next();
};

function reject(c: Context<AppEnv>, reason: string): never {
  console.warn('request rejected', {
    method: c.req.method,
    path: new URL(c.req.url).pathname,
    reason,
  });
  throw unauthorized();
}

export const requireToken: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header('Authorization');
  if (header === undefined) reject(c, 'missing credentials');
  const presented = BEARER.exec(header)?.[1];
  if (presented === undefined) reject(c, 'malformed credentials');
  if (!(await c.get('container').verifier.verify(presented))) reject(c, 'invalid credentials');
  await next();
};
