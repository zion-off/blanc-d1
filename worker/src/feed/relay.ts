import type { ChangeLog, LogWindow } from '../domain/change.ts';
import { encode, type EncodedChange } from './subscriber.ts';

export const BATCH_SIZE = 500;

// A RelayTarget is where a relay hands the changes it reads: the live
// subscribers, or one subscriber catching up.
export interface RelayTarget {
  // after is the seq up to which the target has every change.
  readonly after: number;
  // goal is a seq the log is known to have reached.
  readonly goal: number;
  // lost tells the target that the log can no longer say what came after;
  // goal is the goal the read was issued for.
  lost(window: LogWindow, goal: number): void;
  pass(changes: readonly EncodedChange[]): void;
  // active tells whether the target still takes changes; without it, it
  // always does.
  active?(): boolean;
}

// relay reads the log after where the target is, one batch at a time, and
// hands each batch to it until it has reached its goal and the last read
// was not full, or it no longer takes changes.
export async function relay(log: ChangeLog, target: RelayTarget): Promise<void> {
  let full: boolean;
  do {
    const after = target.after;
    const goal = target.goal;
    const window = await log.read(after, BATCH_SIZE);
    full = window.changes.length === BATCH_SIZE;
    if (lostTrack(window, after, goal)) target.lost(window, goal);
    else target.pass(encode(window.changes));
  } while ((target.active?.() ?? true) && (full || target.after < target.goal));
}

// lostTrack tells whether a read of the log after a seq cannot tell what came
// next: the changes were trimmed, or the log restarted below them. Only seqs
// already recorded become a goal, so a read issued once the log reached goal
// finds the changes up to it unless they are gone. That holds only while the
// log is read from the primary database: a read replica that lags a write
// lacks the seq it announced, and every live subscriber would get a resync.
function lostTrack(window: LogWindow, after: number, goal: number): boolean {
  return (
    after < window.trimmedThrough ||
    after > window.head ||
    (window.changes.length === 0 && after < goal)
  );
}
