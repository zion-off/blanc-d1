import type { z } from 'zod';
import type { Container } from '../../container.ts';
import { invalid } from '../../domain/errors.ts';

export type Method = {
  readonly name: string;
  invoke(container: Container, body: unknown): Promise<unknown>;
};

export function methodsOf<K extends keyof Container>(dependency: K) {
  return <S extends z.ZodType>(
    name: string,
    params: S,
    handle: (dependency: Container[K], params: z.output<S>) => Promise<unknown>,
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
}
