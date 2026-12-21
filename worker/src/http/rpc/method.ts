import type { z } from 'zod';
import type { Container } from '../../container.ts';
import { entryId } from '../../domain/batch.ts';
import { invalid, type EntryRef } from '../../domain/errors.ts';
import type { Written } from '../../domain/written.ts';

// Outcome is what a method answers and seq, the change log position its
// write reached, or null when it wrote nothing.
export type Outcome = {
  result: unknown;
  seq: number | null;
};

export type Method = {
  readonly name: string;
  invoke(container: Container, body: unknown): Promise<Outcome>;
};

// batch names the parameter that holds the entries of a batch write, so
// invalid parameters of an entry are reported for that entry.
type Options<S extends z.ZodType> = { batch?: keyof z.input<S> & string };

// failedEntry names the first malformed entry of a batch, or nothing when
// the request itself is malformed. The entry's id is named only when it is
// one, a positive whole number.
function failedEntry(
  issues: readonly z.core.$ZodIssue[],
  body: unknown,
  batch: string,
): EntryRef | undefined {
  const indexes = issues.map(({ path: [key, index] }) =>
    key === batch && typeof index === 'number' ? index : undefined,
  );
  if (indexes.length === 0 || indexes.includes(undefined)) return undefined;
  const index = Math.min(...(indexes as number[]));
  const id = entryId((body as Record<string, unknown[]>)[batch]?.[index]);
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? { index, id } : { index };
}

export function methodsOf<K extends keyof Container>(dependency: K) {
  const define = <S extends z.ZodType>(
    name: string,
    params: S,
    handle: (dependency: Container[K], params: z.output<S>) => Promise<Outcome>,
    options: Options<S> = {},
  ): Method => ({
    name,
    async invoke(container, body) {
      const parsed = params.safeParse(body);
      if (!parsed.success) {
        const problems = parsed.error.issues.map(
          (issue) => `${issue.path.join('.') || 'params'}: ${issue.message}`,
        );
        const failure = invalid(`invalid parameters: ${problems.join('; ')}`);
        const entry =
          options.batch === undefined
            ? undefined
            : failedEntry(parsed.error.issues, body, options.batch);
        throw entry === undefined ? failure : failure.at(entry);
      }
      return handle(container[dependency], parsed.data);
    },
  });

  return {
    read: <S extends z.ZodType>(
      name: string,
      params: S,
      handle: (dependency: Container[K], params: z.output<S>) => Promise<unknown>,
    ) => define(name, params, async (d, p) => ({ result: await handle(d, p), seq: null })),
    write: <S extends z.ZodType>(
      name: string,
      params: S,
      handle: (dependency: Container[K], params: z.output<S>) => Promise<Written<unknown>>,
      options?: Options<S>,
    ) =>
      define(
        name,
        params,
        async (d, p) => {
          const { value, seq } = await handle(d, p);
          return { result: value, seq };
        },
        options,
      ),
  };
}

// keyed answers with the result of a write under one key, as the protocol
// answers {list} or {status}.
export function keyed<K extends string, T>(key: K, written: Written<T>): Written<Record<K, T>> {
  return { value: { [key]: written.value } as Record<K, T>, seq: written.seq };
}
