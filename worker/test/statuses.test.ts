import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { batchesSent, BUILTIN_STATUSES, createHarness, type Harness } from './support/harness.ts';

const custom = (key: string, extra: Record<string, unknown> = {}) => ({
  status: { key, name: key, category: 'active', builtin: true, position: 99, ...extra },
});

describe('statuses', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  it('seeds the built-in statuses and can be repeated without changing them', async () => {
    await h.ok('statuses.seed', { statuses: BUILTIN_STATUSES });
    await h.ok('statuses.seed', {
      statuses: [{ ...BUILTIN_STATUSES[0], name: 'Renamed', position: 7 }],
    });

    assert.deepEqual((await h.ok('statuses.all')).statuses, BUILTIN_STATUSES);
  });

  it('answers every status as stored after the seed', async () => {
    await h.ok('statuses.create', custom('review'));
    const extra = { key: 'later', name: 'Later', category: 'open', builtin: true, position: 9 };

    const { statuses } = await h.ok('statuses.seed', { statuses: [...BUILTIN_STATUSES, extra] });

    assert.deepEqual(statuses, (await h.ok('statuses.all')).statuses);
    assert.deepEqual(
      statuses.map((s: { key: string }) => s.key),
      ['todo', 'in-progress', 'done', 'review', 'later'],
    );
  });

  it('writes nothing when every status to seed is there', async () => {
    let seeded: any;
    const sent = await batchesSent(h.db, async () => {
      seeded = await h.ok('statuses.seed', { statuses: BUILTIN_STATUSES });
    });

    assert.equal(sent, 0);
    assert.deepEqual(seeded.statuses, BUILTIN_STATUSES);
  });

  it('stores a custom status as not built in, after the highest position', async () => {
    const { status } = await h.ok('statuses.create', custom('review'));

    assert.deepEqual(status, {
      key: 'review',
      name: 'review',
      category: 'active',
      builtin: false,
      position: 3,
    });
    assert.deepEqual((await h.ok('statuses.get', { key: 'review' })).status, status);
  });

  it('refuses a duplicate key', async () => {
    await h.ok('statuses.create', custom('review'));

    const reply = await h.call('statuses.create', custom('review'));

    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.kind, 'already_exists');
  });

  it('lists statuses ordered by position then key', async () => {
    await h.ok('statuses.create', custom('zeta'));
    await h.ok('statuses.create', custom('alpha'));

    const keys = (await h.ok('statuses.all')).statuses.map((s: { key: string }) => s.key);

    assert.deepEqual(keys, ['todo', 'in-progress', 'done', 'zeta', 'alpha']);
  });

  it('deletes an unused status and reports an unknown one', async () => {
    await h.ok('statuses.create', custom('review'));

    await h.ok('statuses.delete', { key: 'review' });

    assert.equal((await h.call('statuses.get', { key: 'review' })).status, 404);
    assert.equal((await h.call('statuses.delete', { key: 'review' })).status, 404);
  });

  it('refuses to seed more statuses than the cap in one call', async () => {
    const statuses = (count: number) =>
      Array.from({ length: count }, (_, position) => ({
        key: `status-${position}`,
        name: 'status',
        category: 'open',
        builtin: true,
        position,
      }));

    assert.equal((await h.call('statuses.seed', { statuses: statuses(50) })).status, 200);
    assert.equal((await h.call('statuses.seed', { statuses: statuses(51) })).status, 422);
  });
});
