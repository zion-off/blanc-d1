import type { Context } from 'hono';
import type { AppEnv } from './env.ts';

export function announceInBackground(c: Context<AppEnv>): void {
  const announced = c
    .get('container')
    .announcer.announce()
    .catch((error: unknown) => {
      console.error('announcing changes failed', { message: String(error) });
    });
  c.executionCtx.waitUntil(announced);
}
