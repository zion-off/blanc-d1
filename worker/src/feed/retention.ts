import type { ChangeLog } from '../domain/change.ts';

// Delivered changes stay in the log for a day, at most the newest
// KEEP_CHANGES of them, so a subscriber that reconnects can resume.
const RETENTION_SECONDS = 24 * 60 * 60;
const KEEP_CHANGES = 2_000;

// TRIM_INTERVAL_MS is how often the log is trimmed while it holds changes.
export const TRIM_INTERVAL_MS = 60 * 60 * 1000;

// trimExpired deletes the changes kept past retention at now (Unix
// milliseconds) and tells whether any are left.
export function trimExpired(log: ChangeLog, now: number): Promise<boolean> {
  return log.trim(Math.floor(now / 1000) - RETENTION_SECONDS, KEEP_CHANGES);
}
