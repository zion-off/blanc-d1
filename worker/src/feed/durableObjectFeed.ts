import type { ChangeAnnouncer, SubscriberGateway } from '../domain/feed.ts';
import type { ChangeFeed } from './changeFeed.ts';

const FEED_NAME = 'feed';

export class DurableObjectAnnouncer implements ChangeAnnouncer {
  readonly #feeds: DurableObjectNamespace<ChangeFeed>;

  constructor(feeds: DurableObjectNamespace<ChangeFeed>) {
    this.#feeds = feeds;
  }

  announce(seq: number): Promise<void> {
    return this.#feeds.getByName(FEED_NAME).poke(seq);
  }
}

export class DurableObjectGateway implements SubscriberGateway {
  readonly #feeds: DurableObjectNamespace<ChangeFeed>;

  constructor(feeds: DurableObjectNamespace<ChangeFeed>) {
    this.#feeds = feeds;
  }

  accept(request: Request): Promise<Response> {
    return this.#feeds.getByName(FEED_NAME).fetch(request);
  }
}
