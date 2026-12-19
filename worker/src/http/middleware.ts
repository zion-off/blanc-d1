import type { Context, MiddlewareHandler } from 'hono';
import type { Container } from '../container.ts';
import type { Bindings } from '../env.ts';
import type { AppEnv } from './env.ts';
import { rateLimited, unauthorized, type HttpError } from './errors.ts';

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

async function refusal(c: Context<AppEnv>, reason: string): Promise<HttpError> {
  const client = c.req.header('CF-Connecting-IP') ?? 'unknown';
  const allowed = await c.get('container').authFailures.allow(`auth:${client}`);
  console.warn('request rejected', {
    method: c.req.method,
    path: new URL(c.req.url).pathname,
    reason,
    limited: !allowed,
  });
  return allowed ? unauthorized() : rateLimited();
}

export const requireToken: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header('Authorization');
  if (header === undefined) throw await refusal(c, 'missing credentials');
  const presented = BEARER.exec(header)?.[1];
  if (presented === undefined) throw await refusal(c, 'malformed credentials');
  if (!(await c.get('container').verifier.verify(presented))) {
    throw await refusal(c, 'invalid credentials');
  }
  await next();
};
