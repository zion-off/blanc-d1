import { BearerTokenVerifier } from './auth/bearerTokenVerifier.ts';
import type { AttemptLimiter } from './auth/attemptLimiter.ts';
import { CloudflareAttemptLimiter } from './auth/cloudflareAttemptLimiter.ts';
import type { CredentialVerifier } from './auth/credentialVerifier.ts';
import type { ChangeAnnouncer, FeedAccess, SubscriberGateway } from './domain/feed.ts';
import type { ItemRepository } from './domain/item.ts';
import type { ListRepository } from './domain/list.ts';
import { OnceSchemaMigrator, type SchemaMigrator } from './domain/migrator.ts';
import type { StatusRepository } from './domain/status.ts';
import { resolveConfig, type Bindings } from './env.ts';
import { DurableObjectAnnouncer, DurableObjectGateway } from './feed/durableObjectFeed.ts';
import { D1ItemRepository } from './repositories/d1/items.ts';
import { D1ListRepository } from './repositories/d1/lists.ts';
import { D1Probe } from './repositories/d1/probe.ts';
import { D1SchemaMigrator } from './repositories/d1/schema.ts';
import { D1StatusRepository } from './repositories/d1/statuses.ts';
import { HealthService } from './services/health.ts';

export type Container = {
  verifier: CredentialVerifier;
  authFailures: AttemptLimiter;
  health: HealthService;
  schema: SchemaMigrator;
  lists: ListRepository;
  items: ItemRepository;
  statuses: StatusRepository;
  announcer: ChangeAnnouncer;
  subscribers: SubscriberGateway;
};

export function buildContainer(
  db: D1Database,
  verifier: CredentialVerifier,
  authFailures: AttemptLimiter,
  feed: FeedAccess,
): Container {
  return {
    verifier,
    authFailures,
    health: new HealthService(new D1Probe(db)),
    schema: new OnceSchemaMigrator(new D1SchemaMigrator(db)),
    lists: new D1ListRepository(db),
    items: new D1ItemRepository(db),
    statuses: new D1StatusRepository(db),
    ...feed,
  };
}

export function createContainer(env: Bindings): Container {
  const config = resolveConfig(env);
  const verifier = new BearerTokenVerifier([config.TOKEN, config.TOKEN_NEXT]);
  return buildContainer(env.DB, verifier, new CloudflareAttemptLimiter(env.RL_AUTH), {
    announcer: new DurableObjectAnnouncer(env.FEED),
    subscribers: new DurableObjectGateway(env.FEED),
  });
}
