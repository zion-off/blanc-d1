import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { createHarness, TOKEN, type Harness, type Reply } from './support/harness.ts';

const status = (key: string, extra: Record<string, unknown> = {}) => ({
  status: { key, name: key, category: 'active', builtin: false, position: 0, ...extra },
});

describe('rpc', () => {
  let h: Harness;

  const post = async (method: string, body: string): Promise<Reply> => {
    const response = await h.request(`/v1/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body,
    });
    return { status: response.status, body: await response.json() };
  };

  beforeEach(async () => {
    h = await createHarness();
  });

  it('answers an unknown method with 404 and its name', async () => {
    const reply = await h.call('statuses.explode');

    assert.equal(reply.status, 404);
    assert.deepEqual(reply.body, {
      error: { kind: 'unknown_method', message: 'unknown method "statuses.explode"' },
    });
  });

  it('treats an empty body as no parameters', async () => {
    const reply = await post('statuses.all', '');

    assert.equal(reply.status, 200);
    assert.equal(reply.body.statuses.length, 3);
  });

  it('rejects a body that is not JSON', async () => {
    const reply = await post('statuses.all', '{nope');

    assert.equal(reply.status, 422);
    assert.deepEqual(reply.body, {
      error: { kind: 'invalid', message: 'request body is not valid JSON' },
    });
  });

  it('names the invalid parameters without echoing their values', async () => {
    const reply = await h.call('statuses.create', status('', { category: 'secret-value' }));

    assert.equal(reply.status, 422);
    assert.equal(reply.body.error.kind, 'invalid');
    assert.match(reply.body.error.message, /status\.key/);
    assert.match(reply.body.error.message, /status\.category/);
    assert.doesNotMatch(reply.body.error.message, /secret-value/);
  });

  it('returns null for a method with no result', async () => {
    await h.ok('statuses.create', status('review'));

    const reply = await h.call('statuses.delete', { key: 'review' });

    assert.deepEqual(reply, { status: 200, body: null });
  });
});
