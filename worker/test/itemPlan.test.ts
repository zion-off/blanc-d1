import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DomainError } from '../src/domain/errors.ts';
import {
  latest,
  microsecondAfter,
  sortableInstant,
  trimmedInstant,
} from '../src/domain/instant.ts';
import type { ItemUpdate } from '../src/domain/item.ts';
import { planCreate, planUpdates, type Snapshot, type StoredItem } from '../src/domain/itemPlan.ts';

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

function update(id: number, extra: Partial<ItemUpdate> = {}): ItemUpdate {
  return {
    id,
    expected_updated_at: T0,
    title: `item ${id}`,
    notes: '',
    status: 'todo',
    assignee: '',
    meta: {},
    created_by: 'alice',
    updated_by: 'alice',
    updated_at: T1,
    ...extra,
  };
}

function failure(run: () => unknown): DomainError {
  try {
    run();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  assert.fail('expected a domain error');
}

describe('planUpdates', () => {
  it('keeps the items of a list that does not hold the item being moved', () => {
    const window = snapshot({
      1: [
        [1, 'a0'],
        [2, 'a1'],
      ],
    });
    const items = new Map(window.items).set(3, { id: 3, list_id: 1, rank: 'Zz', updated_at: T0 });
    const plan = planUpdates(
      [
        update(3, { placement: { position: 'bottom' } }),
        update(1, { placement: { position: 'after', anchor_id: 2 } }),
      ],
      { ...window, items },
    );
    assert.equal(plan.writes.length, 2);
  });

  it('names the entry with an unknown item, a stale time, an unknown status or a bad placement', () => {
    const state = snapshot({
      1: [
        [1, 'a0'],
        [2, 'a1'],
      ],
    });
    const cases: [ItemUpdate, string][] = [
      [update(9), 'not_found'],
      [update(1, { expected_updated_at: T1 }), 'conflict'],
      [update(1, { status: 'nope' }), 'invalid'],
      [update(1, { list_id: 4 }), 'invalid'],
      [update(1, { placement: { position: 'sideways' } }), 'invalid'],
      [update(1, { placement: { position: 'before', anchor_id: 8 } }), 'invalid'],
    ];

    for (const [entry, kind] of cases) {
      const error = failure(() => planUpdates([update(2), entry], state));
      assert.deepEqual([error.kind, error.entry], [kind, { index: 1, id: entry.id }]);
    }
  });
});

describe('planCreate', () => {
  it('refuses a missing list for the whole request and a missing status for its entry', () => {
    const input = { ...update(0), created_at: T0 };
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
    assert.equal(microsecondAfter('1969-12-31T23:59:59.5Z'), '1969-12-31T23:59:59.500001Z');
  });
});

describe('sortableInstant', () => {
  it('writes nine fraction digits, so that text order is time order', () => {
    const instants = ['2026-01-01T00:00:00.5Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00.123Z'];

    const sortable = instants.map(sortableInstant);

    assert.deepEqual(sortable, [
      '2026-01-01T00:00:00.500000000Z',
      '2026-01-01T00:00:00.000000000Z',
      '2026-01-01T00:00:00.123000000Z',
    ]);
    assert.deepEqual([...sortable].sort().map(trimmedInstant), [
      '2026-01-01T00:00:00Z',
      '2026-01-01T00:00:00.123Z',
      '2026-01-01T00:00:00.5Z',
    ]);
  });
});
