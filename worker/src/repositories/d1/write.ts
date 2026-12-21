import { z } from 'zod';

const LAST_SEQ = 'SELECT COALESCE(MAX(seq), 0) AS seq FROM changes';
const lastSeqRow = z.object({ seq: z.number().int().nonnegative() });

type Committed = { results: D1Result[]; seq: number };

// commit runs statements as one transaction and reports the position the
// change log reached with them.
export async function commit(
  db: D1Database,
  statements: D1PreparedStatement[],
): Promise<Committed> {
  const results = await db.batch([...statements, db.prepare(LAST_SEQ)]);
  const last = results.pop();
  return { results, seq: lastSeqRow.parse(last?.results[0]).seq };
}
