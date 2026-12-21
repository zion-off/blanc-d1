// Written is the outcome of a write: its result and seq, the position the
// change log reached with it, which tells the change feed what to relay. seq
// is null when the write changed nothing.
export type Written<T> = { value: T; seq: number | null };
