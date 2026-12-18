import type { Change, ChangeLog } from '../domain/change.ts';

export const BATCH_SIZE = 500;

export type Deliver = (changes: readonly Change[]) => void;

export class ChangePump {
  readonly #log: ChangeLog;
  readonly #deliver: Deliver;
  #cursor = 0;
  #running: Promise<void> | null = null;
  #again = false;

  constructor(log: ChangeLog, deliver: Deliver) {
    this.#log = log;
    this.#deliver = deliver;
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
    let full: boolean;
    do {
      this.#again = false;
      const batch = await this.#log.after(this.#cursor, BATCH_SIZE);
      full = batch.length === BATCH_SIZE;
      const last = batch.at(-1);
      if (last === undefined) continue;
      this.#deliver(batch.map(({ change }) => change));
      this.#cursor = last.seq;
      await this.#log.discardThrough(last.seq);
      console.debug('changes relayed', { count: batch.length, through: last.seq });
    } while (full || this.#again);
  }
}
