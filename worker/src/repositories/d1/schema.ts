import { z } from 'zod';
import type { SchemaMigrator } from '../../domain/migrator.ts';
import { MIGRATIONS, type Migration } from './migrations.ts';

const appliedRow = z.object({ id: z.number() });

export class D1SchemaMigrator implements SchemaMigrator {
  readonly #db: D1Database;
  readonly #migrations: readonly Migration[];

  constructor(db: D1Database, migrations: readonly Migration[] = MIGRATIONS) {
    this.#db = db;
    this.#migrations = migrations;
  }

  async ensure(): Promise<void> {
    const [, applied] = await this.#db.batch([
      this.#db.prepare('CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY)'),
      this.#db.prepare('SELECT id FROM schema_migrations'),
    ]);
    const done = new Set(
      z
        .array(appliedRow)
        .parse(applied?.results)
        .map((row) => row.id),
    );
    for (const migration of this.#migrations) {
      if (done.has(migration.id)) continue;
      await this.#apply(migration);
    }
  }

  async #apply(migration: Migration): Promise<void> {
    const derived = (await migration.derive?.(this.#db)) ?? [];
    try {
      await this.#db.batch([
        ...migration.statements.map((sql) => this.#db.prepare(sql)),
        ...derived,
        this.#db
          .prepare('INSERT OR IGNORE INTO schema_migrations (id) VALUES (?)')
          .bind(migration.id),
      ]);
    } catch (error) {
      if (await this.#isApplied(migration.id)) {
        console.info('schema migration was applied by another isolate', { id: migration.id });
        return;
      }
      throw error;
    }
    console.info('schema migration applied', { id: migration.id });
  }

  async #isApplied(id: number): Promise<boolean> {
    const row = await this.#db
      .prepare('SELECT id FROM schema_migrations WHERE id = ?')
      .bind(id)
      .first();
    return row !== null;
  }
}
