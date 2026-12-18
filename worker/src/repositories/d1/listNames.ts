import { z } from 'zod';
import { foldCase } from '../../domain/fold.ts';

const nameRow = z.object({ id: z.number(), name: z.string() });

export async function foldStoredListNames(db: D1Database): Promise<D1PreparedStatement[]> {
  const { results } = await db.prepare('SELECT id, name FROM lists ORDER BY id').all();
  const lists = z.array(nameRow).parse(results);
  const claimed = new Set(lists.map((list) => foldCase(list.name)));
  const kept = new Set<string>();

  return lists.map((list) => {
    let name = list.name;
    let fold = foldCase(name);
    if (kept.has(fold)) {
      let copy = 2;
      do {
        name = `${list.name} (${copy++})`;
        fold = foldCase(name);
      } while (claimed.has(fold));
      claimed.add(fold);
      console.warn('list renamed: its name matched another list ignoring case', {
        id: list.id,
        from: list.name,
        to: name,
      });
    }
    kept.add(fold);
    return db
      .prepare('UPDATE lists SET name = ?, name_fold = ? WHERE id = ?')
      .bind(name, fold, list.id);
  });
}
