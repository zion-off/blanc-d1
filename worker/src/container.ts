import { BearerTokenVerifier } from './auth/bearerTokenVerifier.ts';
import type { CredentialVerifier } from './auth/credentialVerifier.ts';
import type { ItemRepository } from './domain/item.ts';
import type { ListRepository } from './domain/list.ts';
import { OnceSchemaMigrator, type SchemaMigrator } from './domain/migrator.ts';
import type { StatusRepository } from './domain/status.ts';
import { resolveConfig, type Bindings } from './env.ts';
import { D1ItemRepository } from './repositories/d1/items.ts';
import { D1ListRepository } from './repositories/d1/lists.ts';
import { D1Probe } from './repositories/d1/probe.ts';
import { D1SchemaMigrator } from './repositories/d1/schema.ts';
import { D1StatusRepository } from './repositories/d1/statuses.ts';
import { HealthService } from './services/health.ts';

export type Container = {
  verifier: CredentialVerifier;
  health: HealthService;
  schema: SchemaMigrator;
  lists: ListRepository;
  items: ItemRepository;
  statuses: StatusRepository;
};

export function buildContainer(db: D1Database, verifier: CredentialVerifier): Container {
  return {
    verifier,
    health: new HealthService(new D1Probe(db)),
    schema: new OnceSchemaMigrator(new D1SchemaMigrator(db)),
    lists: new D1ListRepository(db),
    items: new D1ItemRepository(db),
    statuses: new D1StatusRepository(db),
  };
}

export function createContainer(env: Bindings): Container {
  const config = resolveConfig(env);
  return buildContainer(env.DB, new BearerTokenVerifier([config.TOKEN, config.TOKEN_NEXT]));
}
