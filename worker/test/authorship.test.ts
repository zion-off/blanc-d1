import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { authorSchema, metaSchema } from '../src/domain/authorship.ts';

const accepts = (schema: { safeParse(value: unknown): { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe('author', () => {
  it('accepts one to 100 characters counted as code points', () => {
    for (const value of ['a', 'Zoë Ünal', 'a b', 'a'.repeat(100), '😀'.repeat(100)]) {
      assert.ok(accepts(authorSchema, value), value);
    }
  });

  it('refuses an empty author and one longer than 100 code points', () => {
    for (const value of ['', 'a'.repeat(101), '😀'.repeat(101)]) {
      assert.equal(accepts(authorSchema, value), false, value);
    }
  });

  it('refuses leading and trailing whitespace', () => {
    for (const value of [' sam', 'sam ', '\u00a0sam', 'sam\u3000', ' ']) {
      assert.equal(accepts(authorSchema, value), false, JSON.stringify(value));
    }
  });

  it('refuses control characters and line breaks anywhere', () => {
    for (const value of ['a\nb', 'a\rb', 'a\tb', 'a\u0000b', 'a\u007fb', 'a\u0085b', 'a\u2028b']) {
      assert.equal(accepts(authorSchema, value), false, JSON.stringify(value));
    }
  });

  it('refuses a value that is not a string', () => {
    for (const value of [undefined, null, 1, ['a']]) {
      assert.equal(accepts(authorSchema, value), false);
    }
  });
});

describe('meta', () => {
  it('accepts an empty object and keys of the allowed alphabet', () => {
    assert.ok(accepts(metaSchema, {}));
    assert.ok(accepts(metaSchema, { a: '', '0': 'x', 'a.b_c-d': 'v', ['k'.repeat(64)]: 'v' }));
  });

  it('refuses a key that is empty, too long, starts with a symbol or has other characters', () => {
    for (const key of ['', 'k'.repeat(65), '.a', '_a', '-a', 'A', 'aB', 'a b', 'é', '__proto__']) {
      assert.equal(accepts(metaSchema, { [key]: 'v' }), false, key);
    }
  });

  it('accepts a value of 1024 code points, empty, with spaces and any script', () => {
    for (const value of ['', ' padded ', 'x'.repeat(1_024), '😀'.repeat(1_024), 'Ünal 東京']) {
      assert.ok(accepts(metaSchema, { k: value }), value.slice(0, 10));
    }
  });

  it('refuses a value longer than 1024 code points, with a line break or a control character', () => {
    for (const value of [
      'x'.repeat(1_025),
      '😀'.repeat(1_025),
      'a\nb',
      'a\tb',
      'a\u0000b',
      'a\u2029b',
    ]) {
      assert.equal(accepts(metaSchema, { k: value }), false, JSON.stringify(value.slice(0, 10)));
    }
  });

  it('accepts 32 keys and refuses 33', () => {
    const keys = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`key-${i}`, 'v']));

    assert.ok(accepts(metaSchema, keys(32)));
    assert.equal(accepts(metaSchema, keys(33)), false);
  });

  it('refuses a value that is not an object of strings', () => {
    for (const value of [null, [], 'x', { k: 1 }, { k: null }, { k: { nested: 'v' } }]) {
      assert.equal(accepts(metaSchema, value), false, JSON.stringify(value));
    }
  });
});
