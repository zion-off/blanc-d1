const FRACTION_DIGITS = 9;
const NANOS_PER_SECOND = 1_000_000_000n;
const NANOS_PER_MICROSECOND = 1_000n;

export function sameInstant(first: string, second: string): boolean {
  return (
    toNanoseconds(first) / NANOS_PER_MICROSECOND === toNanoseconds(second) / NANOS_PER_MICROSECOND
  );
}

// microsecondAfter returns the instant one microsecond after the latest of
// the given ones, as an RFC 3339 timestamp in UTC.
export function microsecondAfter(...instants: string[]): string {
  const latest = instants.map(toNanoseconds).reduce((a, b) => (a > b ? a : b));
  return format(latest + NANOS_PER_MICROSECOND);
}

// latest returns the latest of the given instants, as given.
export function latest(...instants: string[]): string {
  return instants.reduce((a, b) => (toNanoseconds(a) >= toNanoseconds(b) ? a : b));
}

function toNanoseconds(value: string): bigint {
  const [whole = '', fraction = ''] = value.replace(/Z$/, '').split('.');
  const seconds = BigInt(Date.parse(`${whole}Z`) / 1000);
  const nanos = BigInt(fraction.slice(0, FRACTION_DIGITS).padEnd(FRACTION_DIGITS, '0'));
  return seconds * NANOS_PER_SECOND + nanos;
}

function format(nanoseconds: bigint): string {
  const seconds = nanoseconds / NANOS_PER_SECOND;
  const whole = new Date(Number(seconds) * 1000).toISOString().replace(/\.\d+Z$/, '');
  const fraction = String(nanoseconds % NANOS_PER_SECOND)
    .padStart(FRACTION_DIGITS, '0')
    .replace(/0+$/, '');
  return `${whole}${fraction === '' ? '' : `.${fraction}`}Z`;
}
