import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { between, RankError, spread } from '../src/domain/rank/keys.ts';
import { place, PlacementError, type Placement, type Ranked } from '../src/domain/rank/place.ts';

type ErrorKind = 'invalid_key' | 'order' | 'placement' | 'anchor';
type Case<W> = { name: string; want?: W; error?: ErrorKind };
type Vectors = {
  format: number;
  between: (Case<string> & { lower: string; upper: string })[];
  spread: (Case<string[]> & { lower: string; upper: string; n: number })[];
  place: (Case<{ ranks: string[]; rewrites: Ranked[] }> & {
    siblings: Ranked[];
    placement: Placement;
    n: number;
  })[];
};

const vectors: Vectors = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'rank-vectors.json'), 'utf8'),
);

function outcome<T>(run: () => T): { value: T } | { error: ErrorKind } {
  try {
    return { value: run() };
  } catch (error) {
    if (error instanceof RankError || error instanceof PlacementError) return { error: error.kind };
    throw error;
  }
}

function expected<W>(testCase: Case<W>, empty: W) {
  return testCase.error === undefined
    ? { value: testCase.want ?? empty }
    : { error: testCase.error };
}

describe('rank test vectors from blanc', () => {
  it('is a format this port reads', () => {
    assert.equal(vectors.format, 1);
  });

  it('answers every between case like blanc', () => {
    for (const c of vectors.between) {
      assert.deepEqual(
        outcome(() => between(c.lower, c.upper)),
        expected(c, ''),
        c.name,
      );
    }
  });

  it('answers every spread case like blanc', () => {
    for (const c of vectors.spread) {
      assert.deepEqual(
        outcome(() => spread(c.lower, c.upper, c.n)),
        expected(c, []),
        c.name,
      );
    }
  });

  it('answers every place case like blanc', () => {
    for (const c of vectors.place) {
      assert.deepEqual(
        outcome(() => place(c.siblings, c.placement, c.n)),
        expected(c, { ranks: [], rewrites: [] }),
        c.name,
      );
    }
  });
});
