import { z } from 'zod';

// entryId is the item an entry of a batch names: the entry itself for a
// batch of ids, its id field for a batch of objects, if it has one.
export function entryId(entry: unknown): unknown {
  if (typeof entry !== 'object' || entry === null) return entry;
  return (entry as { id?: unknown }).id;
}

// batchOf is the schema of the entries of a batch write: at least one, and
// no item named twice. A repeated id is reported at its second appearance,
// together with every other malformed entry, so the first malformed entry
// of the batch can be named.
export function batchOf<S extends z.ZodType>(entry: S) {
  return z
    .array(entry)
    .min(1)
    .superRefine(
      (entries, ctx) => {
        const seen = new Set<number>();
        entries.forEach((value, index) => {
          const id = entryId(value);
          if (typeof id !== 'number') return;
          if (seen.has(id)) {
            ctx.addIssue({ code: 'custom', message: `item ${id} appears twice`, path: [index] });
          }
          seen.add(id);
        });
      },
      { when: (payload) => Array.isArray(payload.value) },
    );
}
