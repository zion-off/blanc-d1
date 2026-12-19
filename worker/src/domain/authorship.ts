import { z } from 'zod';

export const MAX_AUTHOR_LENGTH = 100;
export const MAX_META_KEYS = 32;
export const MAX_META_KEY_LENGTH = 64;
export const MAX_META_VALUE_LENGTH = 1_024;

const LINE_BREAKING_OR_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const META_KEY = new RegExp(`^[a-z0-9][a-z0-9._-]{0,${MAX_META_KEY_LENGTH - 1}}$`);

function withinCodePoints(value: string, max: number): boolean {
  if (value.length <= max) return true;
  return value.length <= max * 2 && [...value].length <= max;
}

const singleLine = (max: number) =>
  z
    .string()
    .refine((value) => withinCodePoints(value, max), `must be at most ${max} characters`)
    .refine(
      (value) => !LINE_BREAKING_OR_CONTROL.test(value),
      'must be a single line without control characters',
    );

export const authorSchema = singleLine(MAX_AUTHOR_LENGTH)
  .refine((value) => value.length > 0, 'must not be empty')
  .refine((value) => value === value.trim(), 'must not start or end with whitespace');

const metaEntries = z.record(
  z
    .string()
    .regex(
      META_KEY,
      `must be 1 to ${MAX_META_KEY_LENGTH} characters of a-z, 0-9, ".", "_" or "-", starting with a letter or digit`,
    ),
  singleLine(MAX_META_VALUE_LENGTH),
);

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

export const metaSchema = z
  .unknown()
  .refine(
    (value) => !isObject(value) || Object.keys(value).length <= MAX_META_KEYS,
    `must have at most ${MAX_META_KEYS} keys`,
  )
  .refine(
    (value) => !isObject(value) || !Object.hasOwn(value, '__proto__'),
    'must not have a "__proto__" key',
  )
  .pipe(metaEntries);
export type Meta = z.output<typeof metaSchema>;

export const authorshipShape = {
  created_by: authorSchema,
  updated_by: authorSchema,
  meta: metaSchema,
};
