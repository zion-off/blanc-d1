import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { D1ChangeLog } from '../src/repositories/d1/changeLog.ts';
import { createHarness, type Harness } from './support/harness.ts';

const UNSET = { archive_after_days: null, delete_after_days: null };

describe('retention', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  it('is null until set', async () => {
    assert.deepEqual(await h.ok('retention.get'), UNSET);
  });

  it('replaces the values a change sends and keeps the ones it leaves out or sends as null', async () => {
    assert.deepEqual(await h.ok('retention.set', { archive_after_days: 7 }), {
      archive_after_days: 7,
      delete_after_days: null,
    });
    assert.deepEqual(await h.ok('retention.set', { delete_after_days: 0 }), {
      archive_after_days: 7,
      delete_after_days: 0,
    });
    assert.deepEqual(
      await h.ok('retention.set', { archive_after_days: null, delete_after_days: 30 }),
      { archive_after_days: 7, delete_after_days: 30 },
    );
    assert.deepEqual(await h.ok('retention.set', {}), {
      archive_after_days: 7,
      delete_after_days: 30,
    });
    assert.deepEqual(await h.ok('retention.get'), { archive_after_days: 7, delete_after_days: 30 });
  });

  it('refuses a number of days that is negative or not whole, and keeps the stored values', async () => {
    await h.ok('retention.set', { archive_after_days: 7, delete_after_days: 30 });

    for (const change of [
      { archive_after_days: -1 },
      { delete_after_days: -1 },
      { archive_after_days: 1.5 },
      { delete_after_days: '30' },
      { archive_after_days: 3, delete_after_days: -1 },
    ]) {
      const reply = await h.call('retention.set', change);
      assert.equal(reply.body.error.kind, 'invalid', JSON.stringify(change));
    }
    assert.deepEqual(await h.ok('retention.get'), { archive_after_days: 7, delete_after_days: 30 });
  });

  it('records no change and announces nothing', async () => {
    const log = new D1ChangeLog(h.db);
    const head = (await log.read(0, 1_000)).head;
    h.feed.announcements = 0;

    await h.ok('retention.set', { archive_after_days: 7, delete_after_days: 30 });

    assert.equal((await log.read(0, 1_000)).head, head);
    assert.equal(h.feed.announcements, 0);
  });
});
