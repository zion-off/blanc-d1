const FRACTION_DIGITS = 6;

export function sameInstant(first: string, second: string): boolean {
  return toMicroseconds(first) === toMicroseconds(second);
}

function toMicroseconds(value: string): bigint {
  const [whole = '', fraction = ''] = value.replace(/Z$/, '').split('.');
  const seconds = BigInt(Date.parse(`${whole}Z`) / 1000);
  const micros = BigInt(fraction.slice(0, FRACTION_DIGITS).padEnd(FRACTION_DIGITS, '0'));
  return seconds * 1_000_000n + micros;
}
