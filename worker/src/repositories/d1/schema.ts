import { z } from 'zod';
import type { SchemaMigrator } from '../../domain/migrator.ts';
import { MIGRATIONS } from './migrations.ts';

const appliedRow = z.object({ id: z.number() });

export class D1SchemaMigrator implements SchemaMigrator {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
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
    for (const migration of MIGRATIONS) {
      if (done.has(migration.id)) continue;
      await this.#db.batch([
        ...migration.statements.map((sql) => this.#db.prepare(sql)),
        this.#db
          .prepare('INSERT OR IGNORE INTO schema_migrations (id) VALUES (?)')
          .bind(migration.id),
      ]);
      console.info('schema migration applied', { id: migration.id });
    }
  }
}
