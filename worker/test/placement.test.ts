import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { retryDelay } from '../src/repositories/d1/contention.ts';

describe('retryDelay', () => {
  it('waits a random time up to a cap that doubles with each attempt', () => {
    const longest = (attempt: number) => retryDelay(attempt, () => 1);

    assert.equal(
      retryDelay(3, () => 0),
      0,
    );
    assert.equal(longest(2), 2 * longest(1));
    assert.equal(longest(3), 2 * longest(2));
    assert.equal(longest(40), longest(41));
  });
});
