import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { BearerTokenVerifier } from '../src/auth/bearerTokenVerifier.ts';
import type { Container } from '../src/container.ts';
import type { Bindings } from '../src/env.ts';
import { createApp } from '../src/http/app.ts';
import { HealthService, type DatabaseProbe } from '../src/services/health.ts';

const token = 't'.repeat(32);

class FakeProbe implements DatabaseProbe {
  failing = false;

  async ping(): Promise<void> {
    if (this.failing) throw new Error('database unavailable');
  }
}

describe('http app', () => {
  let probe: FakeProbe;
  let request: (path: string, authorization?: string) => Promise<Response>;

  beforeEach(() => {
    probe = new FakeProbe();
    const container: Container = {
      verifier: new BearerTokenVerifier([token]),
      health: new HealthService(probe),
    };
    const app = createApp(() => container);
    request = (path, authorization) =>
      Promise.resolve(
        app.request(
          path,
          { headers: authorization === undefined ? {} : { Authorization: authorization } },
          {} as Bindings,
        ),
      );
  });

  it('rejects a request without credentials', async () => {
    const response = await request('/v1/health');

    assert.equal(response.status, 401);
    assert.equal(response.headers.get('WWW-Authenticate'), 'Bearer');
    assert.deepEqual(await response.json(), {
      error: { kind: 'unauthorized', message: 'Unauthorized' },
    });
  });

  it('rejects a wrong token and a malformed header the same way', async () => {
    for (const header of [`Bearer ${'x'.repeat(32)}`, token, 'Bearer', `Basic ${token}`]) {
      const response = await request('/v1/health', header);

      assert.equal(response.status, 401, header);
      assert.deepEqual(await response.json(), {
        error: { kind: 'unauthorized', message: 'Unauthorized' },
      });
    }
  });

  it('reports a healthy database to an authorised caller', async () => {
    const response = await request('/v1/health', `Bearer ${token}`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { database: true });
  });

  it('answers 503 when the database cannot be reached', async () => {
    probe.failing = true;

    const response = await request('/v1/health', `Bearer ${token}`);

    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { database: false });
  });

  it('requires credentials even for unknown paths under the API prefix', async () => {
    assert.equal((await request('/v1/nothing')).status, 401);
    assert.equal((await request('/v1/nothing', `Bearer ${token}`)).status, 404);
  });
});
