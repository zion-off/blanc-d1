const ASCII_ONLY = /^[\x00-\x7f]*$/;

export function foldCase(text: string): string {
  if (ASCII_ONLY.test(text)) return text.toLowerCase();
  return Array.from(text, foldCodePoint).join('');
}

function foldCodePoint(character: string): string {
  const upper = character.toUpperCase();
  const base = isSingleCodePoint(upper) ? upper : character;
  const lower = base.toLowerCase();
  return isSingleCodePoint(lower) ? lower : character;
}

function isSingleCodePoint(text: string): boolean {
  const first = text.codePointAt(0);
  return first !== undefined && text.length === (first > 0xffff ? 2 : 1);
}
