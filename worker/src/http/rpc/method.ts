import type { z } from 'zod';
import type { Container } from '../../container.ts';
import { invalid } from '../../domain/errors.ts';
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

export function methodsOf<K extends keyof Container>(dependency: K) {
  const define = <S extends z.ZodType>(
    name: string,
    params: S,
    handle: (dependency: Container[K], params: z.output<S>) => Promise<Outcome>,
  ): Method => ({
    name,
    async invoke(container, body) {
      const parsed = params.safeParse(body);
      if (!parsed.success) {
        const problems = parsed.error.issues.map(
          (issue) => `${issue.path.join('.') || 'params'}: ${issue.message}`,
        );
        throw invalid(`invalid parameters: ${problems.join('; ')}`);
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
    ) =>
      define(name, params, async (d, p) => {
        const { value, seq } = await handle(d, p);
        return { result: value, seq };
      }),
  };
}

// keyed answers with the result of a write under one key, as the protocol
// answers {list} or {status}.
export function keyed<K extends string, T>(key: K, written: Written<T>): Written<Record<K, T>> {
  return { value: { [key]: written.value } as Record<K, T>, seq: written.seq };
}
