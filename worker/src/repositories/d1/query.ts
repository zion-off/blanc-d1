import { z } from 'zod';
import { notFound, type Entity } from '../../domain/errors.ts';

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
