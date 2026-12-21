// A port of blanc's internal/rank keys. test/rank.test.ts replays blanc's test
// vectors against it, so it picks the same ranks as blanc's own stores.

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ZERO = '0';
const LAST_DIGIT = 'z';
const SMALLEST_INTEGER = 'A00000000000000000000000000';

export class RankError extends Error {
  readonly kind: 'invalid_key' | 'order';

  constructor(kind: RankError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

function invalidKey(key: string): RankError {
  return new RankError('invalid_key', `invalid rank key: ${JSON.stringify(key)}`);
}

export function between(lower: string, upper: string): string {
  if (lower !== '') validate(lower);
  if (upper !== '') validate(upper);
  if (lower !== '' && upper !== '' && lower >= upper) {
    throw new RankError(
      'order',
      `lower rank must sort before upper rank: "${lower}" >= "${upper}"`,
    );
  }
  if (lower === '' && upper === '') return `a${ZERO}`;
  if (lower === '') return before(upper);
  if (upper === '') return after(lower);
  return strictlyBetween(lower, upper);
}

// spread returns n keys in increasing order, strictly between lower and upper.
// With an open end ('') the keys step away from the other bound the way
// repeated appends or prepends would; between two keys they split the gap
// evenly.
export function spread(lower: string, upper: string, n: number): string[] {
  const keys = new Array<string>(Math.max(n, 0)).fill('');
  if (n <= 0) return keys;
  if (upper === '') return stepUp(lower, keys);
  if (lower === '') return stepDown(upper, keys);
  split(lower, upper, keys, 0, keys.length);
  return keys;
}

function stepUp(lower: string, keys: string[]): string[] {
  for (let i = 0; i < keys.length; i++) {
    lower = between(lower, '');
    keys[i] = lower;
  }
  return keys;
}

function stepDown(upper: string, keys: string[]): string[] {
  for (let i = keys.length - 1; i >= 0; i--) {
    upper = between('', upper);
    keys[i] = upper;
  }
  return keys;
}

function split(lower: string, upper: string, keys: string[], start: number, end: number): void {
  if (start >= end) return;
  const mid = between(lower, upper);
  const left = start + Math.floor((end - start - 1) / 2);
  keys[left] = mid;
  split(lower, mid, keys, start, left);
  split(mid, upper, keys, left + 1, end);
}

function before(upper: string): string {
  const integer = integerPart(upper);
  const fraction = upper.slice(integer.length);
  if (integer === SMALLEST_INTEGER) return integer + midpoint('', fraction);
  if (integer < upper) return integer;
  const decremented = decrement(integer);
  if (decremented === SMALLEST_INTEGER) return decremented + midpoint('', '');
  return decremented;
}

function after(lower: string): string {
  const integer = integerPart(lower);
  const fraction = lower.slice(integer.length);
  const incremented = increment(integer);
  if (incremented !== null) return incremented;
  return integer + midpoint(fraction, '');
}

function strictlyBetween(lower: string, upper: string): string {
  const lowerInt = integerPart(lower);
  const upperInt = integerPart(upper);
  const lowerFrac = lower.slice(lowerInt.length);
  const upperFrac = upper.slice(upperInt.length);
  if (lowerInt === upperInt) return lowerInt + midpoint(lowerFrac, upperFrac);
  const incremented = increment(lowerInt);
  if (incremented !== null && incremented < upper) return incremented;
  return lowerInt + midpoint(lowerFrac, '');
}

function midpoint(lower: string, upper: string): string {
  if (upper !== '') {
    let common = 0;
    while (common < upper.length && digitAt(lower, common) === upper[common]) common++;
    if (common > 0) {
      const rest = common < lower.length ? lower.slice(common) : '';
      return upper.slice(0, common) + midpoint(rest, upper.slice(common));
    }
  }
  const lowDigit = lower === '' ? 0 : DIGITS.indexOf(lower[0]!);
  const highDigit = upper === '' ? DIGITS.length : DIGITS.indexOf(upper[0]!);
  if (highDigit - lowDigit > 1) return DIGITS[Math.floor((lowDigit + highDigit + 1) / 2)]!;
  if (upper.length > 1) return upper.slice(0, 1);
  const rest = lower.length > 1 ? lower.slice(1) : '';
  return DIGITS[lowDigit]! + midpoint(rest, '');
}

function digitAt(text: string, i: number): string {
  return i < text.length ? text[i]! : ZERO;
}

function increment(integer: string): string | null {
  let head = integer[0]!;
  const tail = [...integer.slice(1)];
  let carry = true;
  for (let i = tail.length - 1; carry && i >= 0; i--) {
    const next = DIGITS.indexOf(tail[i]!) + 1;
    if (next === DIGITS.length) {
      tail[i] = ZERO;
    } else {
      tail[i] = DIGITS[next]!;
      carry = false;
    }
  }
  if (!carry) return head + tail.join('');
  if (head === 'Z') return `a${ZERO}`;
  if (head === 'z') return null;
  head = String.fromCharCode(head.charCodeAt(0) + 1);
  if (head > 'a') tail.push(ZERO);
  else tail.pop();
  return head + tail.join('');
}

// decrement returns the integer just below integer, which must be larger than
// SMALLEST_INTEGER.
function decrement(integer: string): string {
  let head = integer[0]!;
  const tail = [...integer.slice(1)];
  let borrow = true;
  for (let i = tail.length - 1; borrow && i >= 0; i--) {
    const previous = DIGITS.indexOf(tail[i]!) - 1;
    if (previous === -1) {
      tail[i] = LAST_DIGIT;
    } else {
      tail[i] = DIGITS[previous]!;
      borrow = false;
    }
  }
  if (!borrow) return head + tail.join('');
  if (head === 'a') return `Z${LAST_DIGIT}`;
  head = String.fromCharCode(head.charCodeAt(0) - 1);
  if (head < 'Z') tail.push(LAST_DIGIT);
  else tail.pop();
  return head + tail.join('');
}

function integerPart(key: string): string {
  const length = integerLength(key, key[0] ?? '');
  if (length > key.length) throw invalidKey(key);
  return key.slice(0, length);
}

function integerLength(key: string, head: string): number {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 'a'.charCodeAt(0) + 2;
  if (head >= 'A' && head <= 'Z') return 'Z'.charCodeAt(0) - head.charCodeAt(0) + 2;
  throw invalidKey(key);
}

function allDigits(text: string): boolean {
  for (const character of text) if (!DIGITS.includes(character)) return false;
  return true;
}

function validate(key: string): void {
  if (key === SMALLEST_INTEGER) throw invalidKey(key);
  const integer = integerPart(key);
  const fraction = key.slice(integer.length);
  if (!allDigits(integer.slice(1)) || !allDigits(fraction) || fraction.endsWith(ZERO)) {
    throw invalidKey(key);
  }
}
