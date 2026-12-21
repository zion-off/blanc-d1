import { z } from 'zod';
import { conflict, notFound } from '../../domain/errors.ts';
import { sameInstant } from '../../domain/instant.ts';
import { queryFirst } from './query.ts';
import { commit } from './write.ts';

const storedRow = z.object({ updated_at: z.string() });

const TABLES = { item: 'items' } as const;

export async function updateIfUnchanged(
  db: D1Database,
  entity: keyof typeof TABLES,
  id: number,
  expectedUpdatedAt: string,
  attempt: (expectedUpdatedAt: string) => D1PreparedStatement,
): Promise<number> {
  const first = await commit(db, [attempt(expectedUpdatedAt)]);
  if (first.results[0]!.meta.changes > 0) return first.seq;

  const stored = await queryFirst(
    db.prepare(`SELECT updated_at FROM ${TABLES[entity]} WHERE id = ?`).bind(id),
    storedRow,
  );
  if (stored === null) throw notFound(entity, id);
  const second = sameInstant(stored.updated_at, expectedUpdatedAt)
    ? await commit(db, [attempt(stored.updated_at)])
    : null;
  if (second === null || second.results[0]!.meta.changes === 0) {
    console.warn('stale write refused', { entity, id });
    throw conflict(entity, id);
  }
  return second.seq;
}
