import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { sortableInstant, trimmedInstant } from '../src/domain/instant.ts';
import { MIGRATIONS_DIRECTORY } from './support/migrations.ts';
import { sqliteD1 } from './support/sqliteD1.ts';

// The layout Go's time.RFC3339Nano parses in UTC.
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

// The form the store keeps sortable instants in: UTC, nine fraction digits.
const NINE_DIGITS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z$/;

const FRACTION_LENGTHS = [0, 1, 2, 3, 6, 9, 12];

// triggerExpressions returns the expressions the item activity triggers of
// the schema use to write an item's updated_at with nine fraction digits.
function triggerExpressions(): string[] {
  const schema = readFileSync(join(MIGRATIONS_DIRECTORY, '0001_schema.sql'), 'utf8');
  const triggers = /CREATE TRIGGER items_activity_(?:created|updated)\b[\s\S]*?END;/g;
  return [...schema.matchAll(triggers)].map(([trigger]) => {
    const expression = /MAX\(activity_at,\s*([\s\S]+?)\)\s+WHERE/.exec(trigger)?.[1];
    assert.ok(expression, `no activity expression in ${trigger}`);
    return expression;
  });
}

// triggerForm writes each instant the way the triggers do, through SQLite.
async function triggerForm(expression: string, instants: string[]): Promise<string[]> {
  const rows = await sqliteD1()
    .prepare(
      `WITH NEW(position, updated_at) AS (SELECT key, value FROM json_each(?))
       SELECT ${expression} AS sortable FROM NEW ORDER BY position`,
    )
    .bind(JSON.stringify(instants))
    .all<{ sortable: string }>();
  return rows.results.map((row) => row.sortable);
}

// instants returns timestamps the Worker accepts, before and after 1970,
// with every fraction length in FRACTION_LENGTHS, from a fixed seed.
function instants(count: number): string[] {
  let state = 36;
  const next = (bound: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % bound;
  };
  const digits = (length: number) =>
    Array.from({ length }, () => (next(4) === 0 ? '0' : String(next(10)))).join('');
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  const generated = Array.from({ length: count }, (_, index) => {
    const year = index % 2 === 0 ? 1900 + next(70) : next(10_000);
    const date = `${pad(year, 4)}-${pad(1 + next(12))}-${pad(1 + next(28))}`;
    const time = `${pad(next(24))}:${pad(next(60))}:${pad(next(60))}`;
    const length = FRACTION_LENGTHS[index % FRACTION_LENGTHS.length] ?? 0;
    return `${date}T${time}${length === 0 ? '' : `.${digits(length)}`}Z`;
  });
  return [
    '1969-12-31T23:59:59.5Z',
    '1969-12-31T23:59:59.000000001Z',
    '1969-12-31T23:59:59.999999999999Z',
    '1969-12-31T23:59:59Z',
    '1970-01-01T00:00:00Z',
    '1970-01-01T00:00:00.000000001Z',
    '0000-01-01T00:00:00.1Z',
    '9999-12-31T23:59:59.999999999Z',
    ...generated,
  ];
}

describe('the nine-digit instant form', () => {
  const sample = instants(2_000);

  it('is written the same way by both item activity triggers', () => {
    const expressions = triggerExpressions();

    assert.equal(expressions.length, 2);
    assert.equal(expressions[0], expressions[1]);
  });

  it('is written the same way by sortableInstant and the triggers', async () => {
    const [expression = ''] = triggerExpressions();
    const sortable = sample.map(sortableInstant);

    const written = await triggerForm(expression, sample);

    const disagreeing = sample.flatMap((instant, index) =>
      sortable[index] === written[index]
        ? []
        : [{ instant, sortable: sortable[index], written: written[index] }],
    );
    assert.deepEqual(disagreeing, []);
    for (const value of sortable) assert.match(value, NINE_DIGITS);
  });

  it('is answered trimmed, in a form Go parses', () => {
    for (const instant of sample) {
      const answered = trimmedInstant(sortableInstant(instant));

      assert.match(answered, RFC3339_UTC);
      assert.equal(sortableInstant(answered), sortableInstant(instant));
    }
    assert.equal(trimmedInstant('1969-12-31T23:59:59.500000000Z'), '1969-12-31T23:59:59.5Z');
  });
});
