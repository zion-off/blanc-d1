import { FOLD_SPANS } from './foldTable.ts';

const ASCII_ONLY = /^[\x00-\x7f]*$/;

const FOLDS = new Map<number, number>();
for (const [first, last, step, delta] of FOLD_SPANS) {
  for (let codePoint = first; codePoint <= last; codePoint += step) {
    FOLDS.set(codePoint, codePoint + delta);
  }
}

// foldCase maps every character to the smallest member of its Unicode simple
// case-folding orbit, as blanc's domain.FoldCase does: two strings fold alike
// exactly when Go's strings.EqualFold calls them equal. Folding keeps the
// number of characters, so a substring of a folded string is the fold of a
// substring.
export function foldCase(text: string): string {
  if (ASCII_ONLY.test(text)) return text.toUpperCase();
  let folded = '';
  for (const character of text) {
    const codePoint = character.codePointAt(0)!;
    const target = FOLDS.get(codePoint);
    folded += target === undefined ? character : String.fromCodePoint(target);
  }
  return folded;
}
