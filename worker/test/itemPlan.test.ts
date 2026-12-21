import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DomainError } from '../src/domain/errors.ts';
import { latest, microsecondAfter } from '../src/domain/instant.ts';
import type { ItemInput } from '../src/domain/item.ts';
import { planCreate, type Snapshot, type StoredItem } from '../src/domain/itemPlan.ts';

const T0 = '2026-01-01T00:00:00Z';
const T1 = '2026-01-01T00:00:01Z';

function snapshot(lists: Record<number, [number, string][]>, statuses = ['todo']): Snapshot {
  const items = new Map<number, StoredItem>();
  const byList = new Map<number, { version: number; items: StoredItem[] }>();
  for (const [listId, ranked] of Object.entries(lists)) {
    const stored = ranked.map(([id, rank]) => ({
      id,
      list_id: Number(listId),
      rank,
      updated_at: T0,
    }));
    for (const item of stored) items.set(item.id, item);
    byList.set(Number(listId), { version: 7, items: stored });
  }
  return { lists: byList, items, statuses: new Set(statuses) };
}

const input: ItemInput = {
  title: 'item',
  notes: '',
  status: 'todo',
  assignee: '',
  meta: {},
  created_by: 'alice',
  updated_by: 'alice',
  created_at: T0,
  updated_at: T1,
};

function failure(run: () => unknown): DomainError {
  try {
    run();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  assert.fail('expected a domain error');
}

describe('planCreate', () => {
  it('refuses a missing list for the whole request and a missing status for its entry', () => {
    const missingList = failure(() => planCreate(2, { position: 'bottom' }, [input], snapshot({})));
    const missingStatus = failure(() =>
      planCreate(
        1,
        { position: 'bottom' },
        [input, { ...input, status: 'nope' }],
        snapshot({ 1: [] }),
      ),
    );

    assert.deepEqual([missingList.kind, missingList.entry], ['invalid', undefined]);
    assert.deepEqual([missingStatus.kind, missingStatus.entry], ['invalid', { index: 1 }]);
  });
});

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
