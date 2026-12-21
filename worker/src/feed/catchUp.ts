import type { ChangeLog } from '../domain/change.ts';
import { relay } from './relay.ts';
import type { Subscriber } from './subscriber.ts';

// catchUp sends a resuming subscriber the changes after its cursor until it
// has heard everything the live subscribers have, then makes it live. When
// the log can no longer tell what it missed, the subscriber gets a resync.
// delivered reads how far the relay has got, which moves while this waits
// for the log.
export async function catchUp(
  log: ChangeLog,
  subscriber: Subscriber,
  delivered: () => number,
): Promise<void> {
  await relay(log, {
    get after() {
      return subscriber.cursor;
    },
    get goal() {
      return delivered();
    },
    lost: (window) => subscriber.resync(window.head),
    pass: (changes) => subscriber.deliver(changes),
    more: (full) => subscriber.phase === 'catching_up' && (full || subscriber.cursor < delivered()),
  });
  if (subscriber.phase === 'catching_up') subscriber.goLive();
}
