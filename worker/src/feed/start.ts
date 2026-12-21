// Start is where a new subscriber of the change feed starts: from the
// present, or after the seq of the last change its client heard.
export type Start = { kind: 'present' } | { kind: 'resume'; after: number };

const DECIMAL = /^(0|[1-9]\d*)$/;

// parseStart reads the after parameter of a subscribe request: none starts
// from the present, a seq resumes after it. Anything else answers null.
export function parseStart(after: string | null | undefined): Start | null {
  if (after === null || after === undefined) return { kind: 'present' };
  if (!DECIMAL.test(after)) return null;
  const seq = Number(after);
  return Number.isSafeInteger(seq) ? { kind: 'resume', after: seq } : null;
}
