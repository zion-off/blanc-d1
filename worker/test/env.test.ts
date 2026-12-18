import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveConfig } from '../src/env.ts';

const token = 't'.repeat(32);

describe('resolveConfig', () => {
  it('requires the token', () => {
    assert.throws(() => resolveConfig({} as never), /invalid configuration: TOKEN/);
  });

  it('rejects a token that is too short', () => {
    assert.throws(() => resolveConfig({ TOKEN: 'short' }), /invalid configuration: TOKEN/);
  });

  it('treats the next token as optional', () => {
    assert.deepEqual(resolveConfig({ TOKEN: token }), { TOKEN: token, TOKEN_NEXT: '' });
  });

  it('rejects a next token that is too short but not one that is empty', () => {
    assert.throws(
      () => resolveConfig({ TOKEN: token, TOKEN_NEXT: 'short' }),
      /invalid configuration: TOKEN_NEXT/,
    );
    assert.equal(resolveConfig({ TOKEN: token, TOKEN_NEXT: '' }).TOKEN_NEXT, '');
  });

  it('rejects a token with whitespace, which a bearer header cannot carry', () => {
    for (const bad of [`${'t'.repeat(16)} ${'t'.repeat(16)}`, ` ${token}`, `${token}\n`]) {
      assert.throws(() => resolveConfig({ TOKEN: bad }), /invalid configuration: TOKEN/);
      assert.throws(
        () => resolveConfig({ TOKEN: token, TOKEN_NEXT: bad }),
        /invalid configuration: TOKEN_NEXT/,
      );
    }
  });

  it('names the invalid keys without echoing their values', () => {
    assert.throws(
      () => resolveConfig({ TOKEN: 'secret-value' }),
      (error: Error) => !error.message.includes('secret-value'),
    );
  });
});
