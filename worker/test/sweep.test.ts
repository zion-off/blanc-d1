import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type { Change } from '../src/domain/change.ts';
import { D1ChangeLog } from '../src/repositories/d1/changeLog.ts';
import {
  batchesSent,
  createHarness,
  type Harness,
  listParams,
  listUpdate,
} from './support/harness.ts';

const NOW = '2026-02-01T00:00:00Z';
const CUT = '2026-01-10T00:00:00Z';
const RECENT = '2026-01-20T00:00:00Z';

describe('lists.sweep', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  const create = async (name: string, extra: Record<string, unknown> = {}) =>
    (await h.ok('lists.create', listParams(name, extra))).list;
  const sweep = (cutOffs: Record<string, unknown>) =>
    h.ok('lists.sweep', { now: NOW, by: 'blanc', ...cutOffs });
  const stored = async (id: number) => (await h.call('lists.get', { id })).body.list;
  // ids names the lists a sweep archived and deleted.
  const ids = (swept: { archived: { after: { id: number } }[]; deleted: { id: number }[] }) => ({
    archived: swept.archived.map((list) => list.after.id),
    deleted: swept.deleted.map((list) => list.id),
  });
  const touched = async (name: string) =>
    (await h.ok('lists.update', listUpdate(await create(name), { updated_at: RECENT }))).list;

  it('archives only the unarchived lists that may be archived and were idle before the cut-off, and answers each as it was and as stored', async () => {
    const idle = await create('Idle');
    const active = await touched('Active');
    const exempt = await create('Exempt', { auto_archive: false });
    const archived = await create('Archived', { archived: true });
    const atCut = await create('At the cut-off', { created_at: CUT });

    const swept = await sweep({ archive_idle_before: CUT });

    const after = await stored(idle.id);
    assert.deepEqual(swept, { archived: [{ before: idle, after }], deleted: [] });
    assert.deepEqual(after, {
      ...idle,
      archived: true,
      archived_at: NOW,
      activity_at: NOW,
      updated_at: NOW,
      updated_by: 'blanc',
    });
    for (const list of [active, exempt, archived, atCut]) {
      assert.deepEqual(await stored(list.id), list);
    }
  });

  it('counts activity in a list from its items', async () => {
    const list = await create('Work');
    await h.item(list.id, 'Write', { updated_at: RECENT });

    const swept = await sweep({ archive_idle_before: CUT });

    assert.deepEqual(swept.archived, []);
  });

  it('deletes only the archived lists that may be deleted and were archived before the cut-off, with their items, and answers each as it was', async () => {
    const { id } = await create('Expired', { archived: true });
    const item = await h.item(id, 'Gone');
    const expired = await stored(id);
    const recent = await create('Recent', { archived: true, updated_at: RECENT });
    const exempt = await create('Exempt', { archived: true, auto_delete: false });
    const unarchived = await create('Unarchived');

    const swept = await sweep({ delete_archived_before: CUT });

    assert.deepEqual(swept, { archived: [], deleted: [expired] });
    assert.equal(await stored(expired.id), undefined);
    assert.deepEqual((await h.ok('items.get', { ids: [item.id] })).items, []);
    for (const list of [recent, exempt, unarchived]) {
      assert.deepEqual(await stored(list.id), list);
    }
  });

  it('counts the archive clock from archiving, not from the last activity', async () => {
    const list = await create('Work');
    await h.ok('lists.update', listUpdate(list, { archived: true, updated_at: RECENT }));

    const swept = await sweep({ delete_archived_before: CUT });

    assert.deepEqual(swept.deleted, []);
  });

  it('runs no rule whose cut-off is missing or null', async () => {
    const idle = await create('Idle');
    const expired = await create('Expired', { archived: true });

    assert.deepEqual(await sweep({}), { archived: [], deleted: [] });
    assert.deepEqual(await sweep({ archive_idle_before: null, delete_archived_before: null }), {
      archived: [],
      deleted: [],
    });
    assert.deepEqual(ids(await sweep({ archive_idle_before: CUT })), {
      archived: [idle.id],
      deleted: [],
    });
    assert.deepEqual(ids(await sweep({ delete_archived_before: CUT })), {
      archived: [],
      deleted: [expired.id],
    });
  });

  it('answers the lists ordered by id and never archives and deletes the same list', async () => {
    const lists = [];
    for (const name of ['C', 'A', 'B']) lists.push(await create(name));
    const expired = await create('Expired', { archived: true });

    const swept = await sweep({ archive_idle_before: NOW, delete_archived_before: NOW });

    assert.deepEqual(ids(swept), { archived: lists.map((list) => list.id), deleted: [expired.id] });
  });

  it('compares instants, whatever digits they are written with', async () => {
    const list = await create('Work', { created_at: '2026-01-10T00:00:00.5Z' });

    assert.deepEqual((await sweep({ archive_idle_before: CUT })).archived, []);
    assert.deepEqual(ids(await sweep({ archive_idle_before: '2026-01-10T00:00:00.6Z' })).archived, [
      list.id,
    ]);
  });

  it('compares instants before 1970 with a fraction by time', async () => {
    const archivedAt = '1969-12-31T23:59:59.7Z';
    const list = await create('Old', {
      archived: true,
      created_at: archivedAt,
      updated_at: archivedAt,
    });

    assert.deepEqual(
      (await sweep({ delete_archived_before: '1969-12-31T23:59:59.2Z' })).deleted,
      [],
    );
    assert.deepEqual(
      ids(await sweep({ delete_archived_before: '1969-12-31T23:59:59.8Z' })).deleted,
      [list.id],
    );
  });

  it('is one D1 batch', async () => {
    await create('Idle');
    await create('Expired', { archived: true });

    const sent = await batchesSent(h.db, () =>
      sweep({ archive_idle_before: CUT, delete_archived_before: CUT }),
    );

    assert.equal(sent, 1);
  });

  it('applies all of its changes or none', async () => {
    const idle = await create('Idle');
    const expired = await create('Expired', { archived: true });
    await h.db.exec(
      `CREATE TRIGGER refuse_archive BEFORE UPDATE OF archived ON lists
       BEGIN SELECT RAISE(ABORT, 'refused'); END;`,
    );

    const reply = await h.call('lists.sweep', {
      now: NOW,
      by: 'blanc',
      archive_idle_before: CUT,
      delete_archived_before: CUT,
    });

    assert.equal(reply.status, 500);
    assert.deepEqual(await stored(expired.id), expired);
    assert.deepEqual(await stored(idle.id), idle);
  });

  it('records each archive and delete as an ordinary change and announces it', async () => {
    const idle = await create('Idle');
    const expired = await create('Expired', { archived: true });
    const item = await h.item(expired.id, 'Gone');
    const log = new D1ChangeLog(h.db);
    const start = (await log.read(0, 1_000)).head;
    h.feed.announced = [];

    await sweep({ archive_idle_before: CUT, delete_archived_before: CUT });

    const window = await log.read(start, 1_000);
    const changes = window.changes.map(({ change }) => change);
    const ref = (change: Change) => `${change.entity} ${change.op} ${change.ref}`;
    assert.deepEqual(changes.map(ref).sort(), [
      `item deleted ${item.id}`,
      `list deleted ${expired.id}`,
      `list updated ${idle.id}`,
    ]);
    const archived = changes.find((change) => change.op === 'updated');
    assert.deepEqual(archived?.list, await stored(idle.id));
    assert.deepEqual(h.feed.announced, [window.head]);
  });

  it('announces nothing when it changes nothing', async () => {
    await touched('Active');
    h.feed.announced = [];

    await sweep({ archive_idle_before: CUT, delete_archived_before: CUT });

    assert.deepEqual(h.feed.announced, []);
  });

  it('refuses a sweep without a time or an author, or with a malformed cut-off', async () => {
    for (const params of [
      { by: 'blanc' },
      { now: NOW },
      { now: NOW, by: '' },
      { now: NOW, by: 'blanc', archive_idle_before: 'yesterday' },
      { now: NOW, by: 'blanc', delete_archived_before: 7 },
    ]) {
      const reply = await h.call('lists.sweep', params);
      assert.equal(reply.body.error.kind, 'invalid', JSON.stringify(params));
    }
  });
});
