export type Entity = 'list' | 'item' | 'status';

export type DomainErrorKind = 'not_found' | 'already_exists' | 'in_use' | 'invalid' | 'conflict';

export class DomainError extends Error {
  readonly kind: DomainErrorKind;

  constructor(kind: DomainErrorKind, message: string) {
    super(message);
    this.kind = kind;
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
