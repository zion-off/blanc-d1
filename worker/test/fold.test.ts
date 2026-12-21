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

  it('joins every member of an orbit, not only an upper and a lower case letter', () => {
    assert.equal(foldCase('\u03d0'), foldCase('β'));
    assert.equal(foldCase('\u212a'), foldCase('k'));
    assert.equal(foldCase('\u017f'), foldCase('s'));
  });

  it('keeps apart letters that only a full or a Turkish case mapping would join', () => {
    assert.notEqual(foldCase('ß'), foldCase('ss'));
    assert.notEqual(foldCase('İ'), foldCase('i'));
    assert.notEqual(foldCase('ı'), foldCase('i'));
  });

  it("returns the smallest member of each orbit, as blanc's domain.FoldCase does", () => {
    assert.equal(foldCase('Hello World'), 'HELLO WORLD');
    assert.equal(foldCase('Hello Über'), 'HELLO ÜBER');
    assert.equal(foldCase('ς σ'), 'Σ Σ');
    assert.equal(foldCase('\u039c\u03bc'), '\u00b5\u00b5');
    assert.equal(foldCase('ÿ'), 'ÿ');
    assert.equal(foldCase('Ÿ'), 'ÿ');
  });

  it('leaves text without letters unchanged and keeps characters outside the BMP whole', () => {
    assert.equal(foldCase('100% done_ish 🙂'), '100% DONE_ISH 🙂');
    assert.equal(foldCase('𐐀'), foldCase('𐐨'));
  });

  it('keeps the number of characters', () => {
    assert.equal(Array.from(foldCase('İstanbul ΣΑΣ')).length, Array.from('İstanbul ΣΑΣ').length);
  });
});
