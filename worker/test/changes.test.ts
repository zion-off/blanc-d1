import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  BUILTIN_STATUSES,
  createHarness,
  type Harness,
  itemUpdate,
  listParams,
  listUpdate,
  TOKEN,
} from './support/harness.ts';

describe('announcing changes', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
    h.feed.announcements = 0;
    h.feed.announced = [];
  });

  it('announces the seq the change log reached after every method that writes', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    const item = await h.item(list.id, 'Write');
    await h.ok('items.update', itemUpdate(item, { status: 'done' }));
    await h.ok('items.delete', { ids: [item.id] });
    await h.ok('lists.update', listUpdate(list, { name: 'Office' }));
    await h.ok('lists.delete', { id: list.id });
    await h.ok('statuses.create', { status: { key: 'later', name: 'Later', category: 'open' } });
    await h.ok('statuses.delete', { key: 'later' });

    const { results } = await h.db
      .prepare('SELECT seq FROM changes ORDER BY seq')
      .all<{ seq: number }>();
    const seqs = results.map((row) => row.seq);
    assert.equal(h.feed.announcements, 8);
    assert.deepEqual(h.feed.announced, seqs.slice(-8));
  });

  it('announces a seed only when it adds a status', async () => {
    await h.ok('statuses.seed', { statuses: BUILTIN_STATUSES });
    assert.equal(h.feed.announcements, 0);

    const extra = { key: 'review', name: 'Review', category: 'active', builtin: true, position: 3 };
    await h.ok('statuses.seed', { statuses: [...BUILTIN_STATUSES, extra] });
    assert.equal(h.feed.announcements, 1);

    await h.ok('statuses.seed', { statuses: [...BUILTIN_STATUSES, extra] });
    assert.equal(h.feed.announcements, 1);
  });

  it('does not announce after reads', async () => {
    const { list } = await h.ok('lists.create', listParams('Work'));
    h.feed.announcements = 0;

    await h.ok('lists.get', { id: list.id });
    await h.ok('lists.all');
    await h.ok('lists.summaries');
    await h.ok('lists.find_by_name', { name: 'Work' });
    await h.ok('items.by_lists', { scope: { list_ids: [list.id] } });
    await h.ok('items.get', { ids: [1] });
    await h.ok('statuses.all');
    await h.request('/v1/health', { headers: { Authorization: `Bearer ${TOKEN}` } });

    assert.equal(h.feed.announcements, 0);
  });

  it('does not announce when a write is refused', async () => {
    await h.ok('lists.create', listParams('Work'));
    h.feed.announcements = 0;

    const duplicate = await h.call('lists.create', listParams('work'));

    assert.equal(duplicate.status, 409);
    assert.equal(h.feed.announcements, 0);
  });

  it('still answers the write when the feed cannot be told', async () => {
    h.feed.failAnnouncements = true;

    const reply = await h.call('lists.create', listParams('Work'));

    assert.equal(reply.status, 200);
    assert.equal(reply.body.list.name, 'Work');
  });
});

describe('subscribing to changes', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  const subscribe = (headers: Record<string, string>, query = '') =>
    h.request(`/v1/changes${query}`, { headers: { Authorization: `Bearer ${TOKEN}`, ...headers } });

  it('hands a WebSocket upgrade to the feed', async () => {
    const response = await subscribe({ Upgrade: 'websocket' });

    assert.equal(response.status, 200);
    assert.equal(h.feed.accepted.length, 1);
  });

  it('asks for an upgrade when the request is not one', async () => {
    const response = await subscribe({});

    assert.equal(response.status, 426);
    assert.deepEqual(await response.json(), {
      error: { kind: 'upgrade_required', message: 'a WebSocket upgrade is required' },
    });
    assert.equal(h.feed.accepted.length, 0);
  });

  it('passes a resume position to the feed and refuses one that is not a seq', async () => {
    assert.equal((await subscribe({ Upgrade: 'websocket' }, '?after=42')).status, 200);
    assert.equal(new URL(h.feed.accepted[0]!.url).searchParams.get('after'), '42');

    const largest = String(Number.MAX_SAFE_INTEGER);
    assert.equal((await subscribe({ Upgrade: 'websocket' }, `?after=${largest}`)).status, 200);

    for (const after of ['-1', 'x', '1.5', '', '01', String(Number.MAX_SAFE_INTEGER + 1)]) {
      const response = await subscribe({ Upgrade: 'websocket' }, `?after=${after}`);
      assert.equal(response.status, 422, after);
    }
    assert.equal(h.feed.accepted.length, 2);
  });

  it('requires the token', async () => {
    const response = await h.request('/v1/changes', { headers: { Upgrade: 'websocket' } });

    assert.equal(response.status, 401);
    assert.equal(h.feed.accepted.length, 0);
  });
});
