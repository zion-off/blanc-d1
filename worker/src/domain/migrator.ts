export interface SchemaMigrator {
  ensure(): Promise<void>;
}

export class OnceSchemaMigrator implements SchemaMigrator {
  readonly #inner: SchemaMigrator;
  #pending: Promise<void> | null = null;

  constructor(inner: SchemaMigrator) {
    this.#inner = inner;
  }

  ensure(): Promise<void> {
    if (this.#pending === null) {
      this.#pending = this.#inner.ensure().catch((error: unknown) => {
        this.#pending = null;
        throw error;
      });
    }
    return this.#pending;
  }
}
