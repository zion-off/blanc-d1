export interface DatabaseProbe {
  ping(): Promise<void>;
}

export type HealthReport = {
  database: boolean;
};

export class HealthService {
  readonly #probe: DatabaseProbe;

  constructor(probe: DatabaseProbe) {
    this.#probe = probe;
  }

  async check(): Promise<HealthReport> {
    try {
      await this.#probe.ping();
      return { database: true };
    } catch (error) {
      console.error(
        'database health check failed',
        error instanceof Error ? error.message : 'unknown error',
      );
      return { database: false };
    }
  }
}
