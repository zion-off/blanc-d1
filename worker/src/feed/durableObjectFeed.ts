import type { ChangeAnnouncer, SubscriberGateway } from '../domain/feed.ts';
import type { ChangeRelay } from './changeRelay.ts';

const FEED_NAME = 'feed';

export class DurableObjectAnnouncer implements ChangeAnnouncer {
  readonly #feeds: DurableObjectNamespace<ChangeRelay>;

  constructor(feeds: DurableObjectNamespace<ChangeRelay>) {
    this.#feeds = feeds;
  }

  announce(seq: number): Promise<void> {
    return this.#feeds.getByName(FEED_NAME).poke(seq);
  }
}

export class DurableObjectGateway implements SubscriberGateway {
  readonly #feeds: DurableObjectNamespace<ChangeRelay>;

  constructor(feeds: DurableObjectNamespace<ChangeRelay>) {
    this.#feeds = feeds;
  }

  accept(request: Request): Promise<Response> {
    return this.#feeds.getByName(FEED_NAME).fetch(request);
  }
}
