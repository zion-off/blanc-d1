export type Entity = 'list' | 'item' | 'status';

export type DomainErrorKind = 'not_found' | 'already_exists' | 'in_use' | 'invalid' | 'conflict';

// EntryRef names the entry of a batch write that failed: its position in the
// batch and, except for items.create, the item it names.
export type EntryRef = { index: number; id?: number };

export class DomainError extends Error {
  readonly kind: DomainErrorKind;
  readonly entry: EntryRef | undefined;

  constructor(kind: DomainErrorKind, message: string, entry?: EntryRef) {
    super(message);
    this.kind = kind;
    this.entry = entry;
  }

  // at returns the same failure, attributed to an entry of a batch.
  at(entry: EntryRef): DomainError {
    return new DomainError(this.kind, this.message, entry);
  }
}

export function notFound(entity: Entity, ref: string | number): DomainError {
  return new DomainError('not_found', `${entity} "${ref}" not found`);
}

export function alreadyExists(entity: Entity, ref: string): DomainError {
  return new DomainError('already_exists', `${entity} "${ref}" already exists`);
}

export function inUse(entity: Entity, ref: string, reason: string): DomainError {
  return new DomainError('in_use', `${entity} "${ref}" is in use: ${reason}`);
}

export function conflict(entity: Entity, ref: string | number): DomainError {
  return new DomainError('conflict', `${entity} "${ref}" changed since it was read`);
}

export function invalid(message: string): DomainError {
  return new DomainError('invalid', message);
}
