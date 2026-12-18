import { z } from 'zod';
import { conflict, notFound } from '../../domain/errors.ts';
import { sameInstant } from '../../domain/instant.ts';
import { execute, queryFirst } from './query.ts';

const storedRow = z.object({ updated_at: z.string() });

const TABLES = { list: 'lists', item: 'items' } as const;

export async function updateIfUnchanged(
  db: D1Database,
  entity: keyof typeof TABLES,
  id: number,
  expectedUpdatedAt: string,
  attempt: (expectedUpdatedAt: string) => D1PreparedStatement,
): Promise<void> {
  if ((await execute(attempt(expectedUpdatedAt))) > 0) return;

  const stored = await queryFirst(
    db.prepare(`SELECT updated_at FROM ${TABLES[entity]} WHERE id = ?`).bind(id),
    storedRow,
  );
  if (stored === null) throw notFound(entity, id);
  if (
    !sameInstant(stored.updated_at, expectedUpdatedAt) ||
    (await execute(attempt(stored.updated_at))) === 0
  ) {
    console.warn('stale write refused', { entity, id });
    throw conflict(entity, id);
  }
}
