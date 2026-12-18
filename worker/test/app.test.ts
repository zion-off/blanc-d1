import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { HealthService, type DatabaseProbe } from '../src/services/health.ts';
import { createHarness, TOKEN, type Harness } from './support/harness.ts';

class FakeProbe implements DatabaseProbe {
  failing = false;

  async ping(): Promise<void> {
    if (this.failing) throw new Error('database unavailable');
  }
}

const unauthorized = { error: { kind: 'unauthorized', message: 'Unauthorized' } };

describe('http app', () => {
  let probe: FakeProbe;
  let harness: Harness;
  let request: (path: string, authorization?: string, method?: string) => Promise<Response>;

  beforeEach(async () => {
    probe = new FakeProbe();
    harness = await createHarness({ health: new HealthService(probe) });
    request = (path, authorization, method = 'GET') =>
      harness.request(path, {
        method,
        headers: authorization === undefined ? {} : { Authorization: authorization },
      });
  });

  it('rejects a request without credentials', async () => {
    const response = await request('/v1/health');

    assert.equal(response.status, 401);
    assert.equal(response.headers.get('WWW-Authenticate'), 'Bearer');
    assert.deepEqual(await response.json(), unauthorized);
  });

  it('rejects a wrong token and a malformed header the same way', async () => {
    for (const header of [`Bearer ${'x'.repeat(32)}`, TOKEN, 'Bearer', `Basic ${TOKEN}`]) {
      const response = await request('/v1/health', header);

      assert.equal(response.status, 401, header);
      assert.deepEqual(await response.json(), unauthorized);
    }
  });

  it('protects every method, not only the health endpoint', async () => {
    const response = await request('/v1/lists.all', undefined, 'POST');

    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), unauthorized);
  });

  it('reports a healthy database to an authorised caller', async () => {
    const response = await request('/v1/health', `Bearer ${TOKEN}`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { database: true });
  });

  it('answers 503 when the database cannot be reached', async () => {
    probe.failing = true;

    const response = await request('/v1/health', `Bearer ${TOKEN}`);

    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { database: false });
  });

  it('requires credentials even for unknown paths under the API prefix', async () => {
    assert.equal((await request('/v1/nothing')).status, 401);
    assert.equal((await request('/v1/nothing', `Bearer ${TOKEN}`)).status, 404);
  });
});
