function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isUniqueViolation(error: unknown): boolean {
  return messageOf(error).includes('UNIQUE constraint failed');
}

export function isForeignKeyViolation(error: unknown): boolean {
  return messageOf(error).includes('FOREIGN KEY constraint failed');
}
