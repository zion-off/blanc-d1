import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { latest, microsecondAfter } from '../src/domain/instant.ts';

const T0 = '2026-01-01T00:00:00Z';
const T1 = '2026-01-01T00:00:01Z';

describe('latest', () => {
  it('answers the latest instant, whatever digits each is written with', () => {
    assert.equal(latest(T1, '2026-01-01T00:00:00.999999Z'), T1);
    assert.equal(latest('2026-01-01T00:00:01.000001Z', T1), '2026-01-01T00:00:01.000001Z');
  });
});

describe('microsecondAfter', () => {
  it('answers one microsecond after the latest instant, keeping nanoseconds', () => {
    assert.equal(microsecondAfter(T0, T1), '2026-01-01T00:00:01.000001Z');
    assert.equal(
      microsecondAfter('2026-01-01T00:00:00.999999999Z'),
      '2026-01-01T00:00:01.000000999Z',
    );
    assert.equal(microsecondAfter('2026-01-01T00:00:00.123Z'), '2026-01-01T00:00:00.123001Z');
  });
});
