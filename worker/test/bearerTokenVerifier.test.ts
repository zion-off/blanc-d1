import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BearerTokenVerifier } from '../src/auth/bearerTokenVerifier.ts';

const current = 'c'.repeat(32);
const next = 'n'.repeat(32);

describe('BearerTokenVerifier', () => {
  it('accepts the current token', async () => {
    assert.equal(await new BearerTokenVerifier([current, next]).verify(current), true);
  });

  it('accepts the next token during a rotation', async () => {
    assert.equal(await new BearerTokenVerifier([current, next]).verify(next), true);
  });

  it('rejects any other token, including a prefix or an extension of a valid one', async () => {
    const verifier = new BearerTokenVerifier([current]);

    assert.equal(await verifier.verify('x'.repeat(32)), false);
    assert.equal(await verifier.verify(current.slice(0, 31)), false);
    assert.equal(await verifier.verify(`${current}x`), false);
  });

  it('never accepts an empty token, even when a configured token is empty', async () => {
    const verifier = new BearerTokenVerifier([current, '']);

    assert.equal(await verifier.verify(''), false);
  });
});
