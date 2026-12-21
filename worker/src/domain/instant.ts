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

// sortableInstant returns instant in the form the store keeps the instants
// it compares in SQL: UTC with exactly nine fraction digits, so that text
// order is time order. The triggers of the schema write the same form.
export function sortableInstant(instant: string): string {
  return fixed(toNanoseconds(instant));
}

// trimmedInstant returns instant in UTC without trailing zeros in its
// fraction, the way the store answers the instants it keeps sortable.
export function trimmedInstant(instant: string): string {
  return format(toNanoseconds(instant));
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

// fixed writes an instant in UTC with all nine fraction digits. BigInt
// division truncates toward zero, so an instant before 1970 is floored to
// its second here, keeping the fraction positive.
function fixed(nanoseconds: bigint): string {
  let seconds = nanoseconds / NANOS_PER_SECOND;
  let rest = nanoseconds % NANOS_PER_SECOND;
  if (rest < 0n) {
    rest += NANOS_PER_SECOND;
    seconds -= 1n;
  }
  const whole = new Date(Number(seconds) * 1000).toISOString().replace(/\.\d+Z$/, '');
  const fraction = String(rest).padStart(FRACTION_DIGITS, '0');
  return `${whole}.${fraction}Z`;
}

// format writes an instant in UTC with no trailing zeros in its fraction.
function format(nanoseconds: bigint): string {
  return fixed(nanoseconds).replace(/\.?0+Z$/, 'Z');
}
