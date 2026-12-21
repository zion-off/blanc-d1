function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isUniqueViolation(error: unknown): boolean {
  return messageOf(error).includes('UNIQUE constraint failed');
}

export function isForeignKeyViolation(error: unknown): boolean {
  return messageOf(error).includes('FOREIGN KEY constraint failed');
}

// isStaleSnapshot tells whether a write failed because a guard found that
// what it read had changed (see write_guard in the migrations).
export function isStaleSnapshot(error: unknown): boolean {
  return messageOf(error).includes('blanc: snapshot changed');
}
