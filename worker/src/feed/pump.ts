import type { ChangeLog, RecordedChange } from '../domain/change.ts';

export const BATCH_SIZE = 500;

export interface Audience {
  size(): number;
  deliver(changes: readonly RecordedChange[]): void;
}

const EVERYTHING = Number.MAX_SAFE_INTEGER;

export class ChangePump {
  readonly #log: ChangeLog;
  readonly #audience: Audience;
  #cursor = 0;
  #running: Promise<void> | null = null;
  #again = false;

  constructor(log: ChangeLog, audience: Audience) {
    this.#log = log;
    this.#audience = audience;
  }

  // cursor is the seq up to which every change was delivered.
  get cursor(): number {
    return this.#cursor;
  }

  poke(): Promise<void> {
    if (this.#running !== null) {
      this.#again = true;
      return this.#running;
    }
    const run = this.#drain().finally(() => {
      this.#running = null;
    });
    this.#running = run;
    return run;
  }

  async #drain(): Promise<void> {
    let full = false;
    do {
      this.#again = false;
      if (this.#audience.size() === 0) {
        full = false;
        await this.#log.discardThrough(EVERYTHING);
        continue;
      }
      const batch = await this.#log.after(this.#cursor, BATCH_SIZE);
      full = batch.length === BATCH_SIZE;
      const last = batch.at(-1);
      if (last === undefined) continue;
      this.#audience.deliver(batch);
      this.#cursor = last.seq;
      await this.#log.discardThrough(last.seq);
      console.debug('changes relayed', { count: batch.length, through: last.seq });
    } while (full || this.#again);
  }
}
