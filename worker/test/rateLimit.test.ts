import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHarness, TOKEN, type Harness } from './support/harness.ts';

const from = (h: Harness, address: string, authorization?: string) =>
  h.request('/v1/health', {
    headers: {
      'CF-Connecting-IP': address,
      ...(authorization === undefined ? {} : { Authorization: authorization }),
    },
  });

describe('failed authentication attempts', () => {
  it('answers 429 once an address has used up its failed attempts', async () => {
    const h = await createHarness({ failedAttempts: 2 });

    const statuses = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      statuses.push((await from(h, '203.0.113.7', 'Bearer wrong')).status);
    }

    assert.deepEqual(statuses, [401, 401, 429, 429]);
  });

  it('describes the refusal without revealing anything about the token', async () => {
    const h = await createHarness({ failedAttempts: 0 });

    const response = await from(h, '203.0.113.7', 'Bearer wrong');

    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), {
      error: { kind: 'rate_limited', message: 'Too many failed attempts; try again later' },
    });
  });

  it('counts a missing and a malformed header as failed attempts', async () => {
    const h = await createHarness({ failedAttempts: 1 });

    assert.equal((await from(h, '203.0.113.7')).status, 401);
    assert.equal((await from(h, '203.0.113.7', 'Basic abc')).status, 429);
  });

  it('counts each address on its own', async () => {
    const h = await createHarness({ failedAttempts: 1 });

    await from(h, '203.0.113.7', 'Bearer wrong');

    assert.equal((await from(h, '203.0.113.7', 'Bearer wrong')).status, 429);
    assert.equal((await from(h, '198.51.100.9', 'Bearer wrong')).status, 401);
  });

  it('never counts, and never refuses, a request with the right token', async () => {
    const h = await createHarness({ failedAttempts: 0 });

    for (let request = 0; request < 3; request++) {
      assert.equal((await from(h, '203.0.113.7', `Bearer ${TOKEN}`)).status, 200);
    }
    assert.deepEqual(h.limiter.keys, []);
  });
});
