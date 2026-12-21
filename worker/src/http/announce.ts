import type { Context } from 'hono';
import type { AppEnv } from './env.ts';

// announceInBackground tells the change feed, after the response, that the
// change log reached seq.
export function announceInBackground(c: Context<AppEnv>, seq: number): void {
  const announced = c
    .get('container')
    .announcer.announce(seq)
    .catch((error: unknown) => {
      console.error('announcing changes failed', { message: String(error) });
    });
  c.executionCtx.waitUntil(announced);
}
