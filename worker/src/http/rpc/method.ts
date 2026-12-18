import type { z } from 'zod';
import type { Container } from '../../container.ts';
import { invalid } from '../../domain/errors.ts';

export type Outcome = {
  result: unknown;
  changed: boolean;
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

  type Plain<S extends z.ZodType> = (
    dependency: Container[K],
    params: z.output<S>,
  ) => Promise<unknown>;

  return {
    read: <S extends z.ZodType>(name: string, params: S, handle: Plain<S>) =>
      define(name, params, async (d, p) => ({ result: await handle(d, p), changed: false })),
    write: <S extends z.ZodType>(name: string, params: S, handle: Plain<S>) =>
      define(name, params, async (d, p) => ({ result: await handle(d, p), changed: true })),
    writeIfChanged: define,
  };
}
