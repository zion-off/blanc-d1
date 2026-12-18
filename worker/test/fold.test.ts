import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { foldCase } from '../src/domain/fold.ts';

describe('foldCase', () => {
  it('treats letters that differ only in case as the same', () => {
    assert.equal(foldCase('Über'), foldCase('üBER'));
    assert.equal(foldCase('ZOË'), foldCase('zoë'));
    assert.equal(foldCase('Ärger'), foldCase('ärger'));
  });

  it('treats every form of the Greek sigma alike, at the end of a word and inside it', () => {
    assert.equal(foldCase('ΟΔΥΣΣΕΥΣ'), foldCase('οδυσσευς'));
    assert.equal(foldCase('οδυσσευσ'), foldCase('οδυσσευς'));
    assert.equal(foldCase('ΟΔΥΣΣ'), foldCase('οδυσσ'));
  });

  it('keeps apart letters that only a full case mapping would join', () => {
    assert.notEqual(foldCase('ß'), foldCase('ss'));
    assert.notEqual(foldCase('İ'), foldCase('i'));
  });

  it('leaves text without letters unchanged and keeps characters outside the BMP whole', () => {
    assert.equal(foldCase('100% done_ish 🙂'), '100% done_ish 🙂');
    assert.equal(foldCase('𐐀'), foldCase('𐐨'));
  });

  it('folds plain ASCII text the same way as text that mixes in other scripts', () => {
    assert.equal(foldCase('Hello World'), 'hello world');
    assert.equal(foldCase('Hello Über'), 'hello über');
  });

  it('keeps the number of characters', () => {
    assert.equal(Array.from(foldCase('İstanbul ΣΑΣ')).length, Array.from('İstanbul ΣΑΣ').length);
  });
});
