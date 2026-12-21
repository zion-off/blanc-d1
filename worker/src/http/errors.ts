import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { DomainError, type DomainErrorKind, type EntryRef } from '../domain/errors.ts';
import type { AppEnv } from './env.ts';

type HttpErrorKind = 'unauthorized' | 'unknown_method' | 'upgrade_required' | 'rate_limited';

type ResponseKind = DomainErrorKind | HttpErrorKind | 'internal';

export class HttpError extends Error {
  readonly kind: HttpErrorKind;

  constructor(kind: HttpErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export function unauthorized(): HttpError {
  return new HttpError('unauthorized', 'Unauthorized');
}

export function upgradeRequired(): HttpError {
  return new HttpError('upgrade_required', 'a WebSocket upgrade is required');
}

export function rateLimited(): HttpError {
  return new HttpError('rate_limited', 'Too many failed attempts; try again later');
}

export function unknownMethod(name: string): HttpError {
  return new HttpError('unknown_method', `unknown method "${name}"`);
}

const STATUS: Record<ResponseKind, ContentfulStatusCode> = {
  unauthorized: 401,
  not_found: 404,
  already_exists: 409,
  conflict: 409,
  in_use: 409,
  invalid: 422,
  unknown_method: 404,
  upgrade_required: 426,
  rate_limited: 429,
  internal: 500,
};

const LOGGED_AS_WARNING: ReadonlySet<ResponseKind> = new Set([
  'invalid',
  'unknown_method',
  'rate_limited',
]);

function respond(
  c: Context<AppEnv>,
  kind: ResponseKind,
  message: string,
  entry?: EntryRef,
): Response {
  const headers: Record<string, string> =
    kind === 'unauthorized' ? { 'WWW-Authenticate': 'Bearer' } : {};
  return c.json({ error: { kind, message, ...entry } }, STATUS[kind], headers);
}

export function errorResponse(error: Error, c: Context<AppEnv>): Response {
  const path = new URL(c.req.url).pathname;
  if (error instanceof DomainError || error instanceof HttpError) {
    if (LOGGED_AS_WARNING.has(error.kind)) {
      console.warn('request failed', { method: c.req.method, path, kind: error.kind });
    }
    return respond(
      c,
      error.kind,
      error.message,
      error instanceof DomainError ? error.entry : undefined,
    );
  }
  console.error('unhandled error', {
    method: c.req.method,
    path,
    name: error.name,
    message: error.message,
    stack: error.stack,
  });
  return respond(c, 'internal', 'Internal error');
}
