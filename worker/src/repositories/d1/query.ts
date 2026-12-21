import { z } from 'zod';
import { invalid, notFound, type Entity } from '../../domain/errors.ts';

// D1 refuses a string longer than this many bytes, bound parameters
// included.
const MAX_VALUE_BYTES = 2_000_000;
const MAX_UTF8_BYTES_PER_UTF16_UNIT = 3;

// jsonParam is value as one JSON parameter. A value D1 would refuse makes
// the request invalid, with the limit named.
export function jsonParam(value: unknown): string {
  const json = JSON.stringify(value);
  if (json.length * MAX_UTF8_BYTES_PER_UTF16_UNIT <= MAX_VALUE_BYTES) return json;
  const bytes = new TextEncoder().encode(json).length;
  if (bytes > MAX_VALUE_BYTES) {
    throw invalid(
      `the request needs ${bytes.toLocaleString('en-US')} bytes in one D1 value, ` +
        `more than the ${MAX_VALUE_BYTES.toLocaleString('en-US')} bytes D1 takes; send fewer entries at a time`,
    );
  }
  return json;
}

export async function queryAll<S extends z.ZodType>(
  statement: D1PreparedStatement,
  schema: S,
): Promise<z.output<S>[]> {
  const { results } = await statement.all();
  return z.array(schema).parse(results);
}

export async function queryFirst<S extends z.ZodType>(
  statement: D1PreparedStatement,
  schema: S,
): Promise<z.output<S> | null> {
  const row = await statement.first();
  return row === null ? null : schema.parse(row);
}

export async function queryOne<S extends z.ZodType>(
  statement: D1PreparedStatement,
  schema: S,
): Promise<z.output<S>> {
  const row = await queryFirst(statement, schema);
  if (row === null) throw new Error('statement returned no row');
  return row;
}

export async function execute(statement: D1PreparedStatement): Promise<number> {
  const result = await statement.run();
  return result.meta.changes;
}

export async function queryExisting<S extends z.ZodType>(
  statement: D1PreparedStatement,
  schema: S,
  entity: Entity,
  ref: string | number,
): Promise<z.output<S>> {
  const row = await queryFirst(statement, schema);
  if (row === null) throw notFound(entity, ref);
  return row;
}

export function rowsOf<S extends z.ZodType>(
  result: D1Result | undefined,
  schema: S,
): z.output<S>[] {
  return z.array(schema).parse(result?.results ?? []);
}
