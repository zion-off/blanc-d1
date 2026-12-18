import type { Container } from '../container.ts';
import type { Bindings } from '../env.ts';

export type AppEnv = {
  Bindings: Bindings;
  Variables: { container: Container };
};
