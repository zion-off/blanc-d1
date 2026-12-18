import type { z } from 'zod';
import type { Container } from '../../container.ts';
import { invalid } from '../../domain/errors.ts';

export type Effect = 'read' | 'write';

export type Method = {
  readonly name: string;
  readonly effect: Effect;
  invoke(container: Container, body: unknown): Promise<unknown>;
};

export function methodsOf<K extends keyof Container>(dependency: K) {
  const define =
    (effect: Effect) =>
    <S extends z.ZodType>(
      name: string,
      params: S,
      handle: (dependency: Container[K], params: z.output<S>) => Promise<unknown>,
    ): Method => ({
      name,
      effect,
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
  return { read: define('read'), write: define('write') };
}
