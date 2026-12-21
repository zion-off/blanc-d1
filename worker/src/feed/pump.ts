import type { ChangeLog, LogWindow } from '../domain/change.ts';
import { relay } from './relay.ts';
import type { EncodedChange, Subscriber } from './subscriber.ts';

// RelayPosition is how far the change log has got: known is the highest seq
// the log is known to have reached, delivered the seq up to which every
// change was relayed to the live subscribers.
export type RelayPosition = { known: number; delivered: number };

export interface PositionStore {
  load(): RelayPosition;
  save(position: RelayPosition): void;
}

export interface Audience {
  live(): Subscriber[];
}

// ChangePump relays recorded changes to the live subscribers, one read of
// the log per batch, shared by all of them.
export class ChangePump {
  readonly #log: ChangeLog;
  readonly #audience: Audience;
  readonly #store: PositionStore;
  readonly #position: RelayPosition;
  #running: Promise<void> | null = null;

  constructor(log: ChangeLog, audience: Audience, store: PositionStore) {
    this.#log = log;
    this.#audience = audience;
    this.#store = store;
    this.#position = store.load();
  }

  get known(): number {
    return this.#position.known;
  }

  get delivered(): number {
    return this.#position.delivered;
  }

  // announce learns that the log reached seq. Without live subscribers there
  // is nobody to relay to, so it reads nothing. Nor does it for a seq up to
  // what was delivered, which was relayed already.
  announce(seq: number): Promise<void> {
    this.#position.known = Math.max(this.#position.known, seq);
    if (this.#audience.live().length === 0) {
      this.#position.delivered = this.#position.known;
      this.#store.save(this.#position);
      return Promise.resolve();
    }
    this.#store.save(this.#position);
    if (seq <= this.#position.delivered && this.#running === null) return Promise.resolve();
    return this.drain();
  }

  // drain relays everything recorded after what was delivered, and keeps
  // reading while writes announce more.
  drain(): Promise<void> {
    if (this.#running !== null) return this.#running;
    const run = this.#drain().finally(() => {
      this.#running = null;
    });
    this.#running = run;
    return run;
  }

  async #drain(): Promise<void> {
    const position = this.#position;
    await relay(this.#log, {
      get after() {
        return position.delivered;
      },
      get goal() {
        return position.known;
      },
      lost: (window, goal) => this.#resyncAll(window, goal),
      pass: (changes) => this.#relay(changes),
      more: (full) => full || position.delivered < position.known,
    });
  }

  #relay(changes: readonly EncodedChange[]): void {
    const last = changes.at(-1);
    if (last === undefined) return;
    for (const subscriber of this.#audience.live()) subscriber.deliver(changes);
    this.#advance(last.seq);
    console.debug('changes relayed', { count: changes.length, through: last.seq });
  }

  // #resyncAll starts the live subscribers over at the head of the log. If a
  // write announced while the read was in flight raised known past the
  // read's goal, known keeps it, so the next read relays that write.
  #resyncAll(window: LogWindow, goal: number): void {
    console.warn('the change log lost changes before they were relayed; asking for a resync', {
      delivered: this.#position.delivered,
      trimmed_through: window.trimmedThrough,
      head: window.head,
    });
    for (const subscriber of this.#audience.live()) subscriber.resync(window.head);
    const announced = this.#position.known > goal ? this.#position.known : 0;
    this.#position.known = Math.max(announced, window.head);
    this.#position.delivered = window.head;
    this.#store.save(this.#position);
  }

  #advance(seq: number): void {
    this.#position.delivered = seq;
    this.#position.known = Math.max(this.#position.known, seq);
    this.#store.save(this.#position);
  }
}
