import { z } from 'zod';
import type { ChangeRelay } from './feed/changeRelay.ts';

export const MIN_TOKEN_LENGTH = 32;

const token = z.string().min(MIN_TOKEN_LENGTH).regex(/^\S+$/);

export const configSchema = z.object({
  TOKEN: token,
  TOKEN_NEXT: z.union([z.literal(''), token]).default(''),
});
export type Config = z.output<typeof configSchema>;

export type Bindings = z.input<typeof configSchema> & {
  DB: D1Database;
  RELAY: DurableObjectNamespace<ChangeRelay>;
  RL_AUTH: RateLimit;
};

export function resolveConfig(env: z.input<typeof configSchema>): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const keys = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))];
    throw new Error(`invalid configuration: ${keys.join(', ')}`);
  }
  return parsed.data;
}
