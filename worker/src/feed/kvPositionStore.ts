import type { PositionStore, RelayPosition } from './pump.ts';

const POSITION_KEY = 'position';

// KvPositionStore keeps the relay's position in the Durable Object's storage.
export class KvPositionStore implements PositionStore {
  readonly #kv: SyncKvStorage;

  constructor(kv: SyncKvStorage) {
    this.#kv = kv;
  }

  load(): RelayPosition {
    return this.#kv.get<RelayPosition>(POSITION_KEY) ?? { known: 0, delivered: 0 };
  }

  save(position: RelayPosition): void {
    this.#kv.put(POSITION_KEY, position);
  }
}
