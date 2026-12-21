import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const MIGRATIONS_DIRECTORY = join(import.meta.dirname, '..', '..', 'migrations');

export type Migration = { name: string; sql: string };

// The migrations in the order they are applied.
export function migrations(): Migration[] {
  return readdirSync(MIGRATIONS_DIRECTORY)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(MIGRATIONS_DIRECTORY, name), 'utf8') }));
}

export async function migrate(db: D1Database, list: readonly Migration[] = migrations()) {
  for (const migration of list) await db.exec(migration.sql);
}
