// A write that places items plans from a snapshot of its lists and is
// refused when another write changed them in between. Writers that collided
// wait a random time before they plan again, up to a cap that doubles with
// each attempt, so they spread out instead of colliding again. A write gives
// up only after PLACEMENT_BUDGET_MS, well inside blanc's 30 second wait for
// an answer.

export const PLACEMENT_BUDGET_MS = 20_000;

const FIRST_DELAY_CAP_MS = 5;
const DELAY_CAP_MS = 1_000;

// Contention is how a write waits between attempts and tells the time, in
// milliseconds.
export type Contention = {
  pause(attempt: number): Promise<void>;
  now(): number;
};

// retryDelay is how long to wait, in milliseconds, after attempt failed.
export function retryDelay(attempt: number, random: () => number = Math.random): number {
  return random() * Math.min(DELAY_CAP_MS, FIRST_DELAY_CAP_MS * 2 ** (attempt - 1));
}

export const jitteredContention: Contention = {
  pause: (attempt) => new Promise((resolve) => setTimeout(resolve, retryDelay(attempt))),
  now: () => Date.now(),
};
