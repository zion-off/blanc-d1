import type { CredentialVerifier } from './auth/credentialVerifier.ts';
import { BearerTokenVerifier } from './auth/bearerTokenVerifier.ts';
import { resolveConfig, type Bindings } from './env.ts';
import { D1Probe } from './repositories/d1Probe.ts';
import { HealthService } from './services/health.ts';

export type Container = {
  verifier: CredentialVerifier;
  health: HealthService;
};

export function createContainer(env: Bindings): Container {
  const config = resolveConfig(env);
  return {
    verifier: new BearerTokenVerifier([config.TOKEN, config.TOKEN_NEXT]),
    health: new HealthService(new D1Probe(env.DB)),
  };
}
