import type { DatabaseProbe } from '../../services/health.ts';

export class D1Probe implements DatabaseProbe {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async ping(): Promise<void> {
    await this.#db.prepare('SELECT 1').first();
  }
}
