// A port of Place from blanc's internal/rank: where items put into a list go,
// and which items already in the list have to change rank to make room.
import { RankError, spread } from './keys.ts';

export type Ranked = { id: number; rank: string };

// position is top, bottom, before or after; place refuses any other.
// before and after need anchor_id; top and bottom take none.
export type Placement = { position: string; anchor_id?: number };

export type Plan = { ranks: string[]; rewrites: Ranked[] };

export class PlacementError extends Error {
  readonly kind: 'placement' | 'anchor';

  constructor(kind: PlacementError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

// place works out the ranks of n items put into a list at a placement.
// siblings are the items of the list in (rank, id) order, without the items
// being placed. The n ranks are contiguous: no sibling sorts between them.
//
// When the siblings on either side of the place share a rank, the whole run
// of siblings with that rank gets distinct ranks in their current order, and
// the ones that changed come back as rewrites, in list order.
export function place(siblings: readonly Ranked[], at: Placement, n: number): Plan {
  if (n < 1) throw new PlacementError('placement', `invalid placement: ${n} items`);
  checkOrder(siblings);
  const gap = gapFor(siblings, at);
  const { lower, upper, rewrites } = boundsAt(siblings, gap);
  return { ranks: spread(lower, upper, n), rewrites };
}

function checkOrder(siblings: readonly Ranked[]): void {
  for (let i = 1; i < siblings.length; i++) {
    const previous = siblings[i - 1]!;
    const next = siblings[i]!;
    if (previous.rank > next.rank || (previous.rank === next.rank && previous.id >= next.id)) {
      throw new RankError('order', `item ${previous.id} sorts after item ${next.id}`);
    }
  }
}

// checkPlacement reports a placement that fits no list: an unknown position
// or an anchor on top or bottom ('placement'), or before or after without
// an anchor ('anchor', since no item has id 0). Whether the anchor is in
// the list is up to place.
export function checkPlacement(at: Placement): void {
  const anchor = at.anchor_id ?? 0;
  switch (at.position) {
    case 'top':
    case 'bottom':
      if (anchor !== 0) {
        throw new PlacementError('placement', `invalid placement: ${at.position} takes no anchor`);
      }
      return;
    case 'before':
    case 'after':
      if (anchor === 0) {
        throw new PlacementError('anchor', `invalid placement: ${at.position} needs an anchor`);
      }
      return;
    default:
      throw new PlacementError(
        'placement',
        `invalid placement: unknown position ${JSON.stringify(at.position)}`,
      );
  }
}

// gapFor returns the index the placed items go in at: they sort after
// siblings[gap - 1] and before siblings[gap].
function gapFor(siblings: readonly Ranked[], at: Placement): number {
  checkPlacement(at);
  if (at.position === 'top') return 0;
  if (at.position === 'bottom') return siblings.length;
  const index = siblings.findIndex((sibling) => sibling.id === at.anchor_id);
  if (index === -1) throw new PlacementError('anchor', `item ${at.anchor_id} is not in the list`);
  return at.position === 'after' ? index + 1 : index;
}

// boundsAt returns the ranks the placed items go between, '' for an open end,
// after respacing a tie across the gap.
function boundsAt(siblings: readonly Ranked[], gap: number) {
  const lower = rankAt(siblings, gap - 1);
  const upper = rankAt(siblings, gap);
  if (gap === 0 || gap === siblings.length || lower !== upper) {
    return { lower, upper, rewrites: [] as Ranked[] };
  }
  const [start, end] = tiedRun(siblings, gap);
  const keys = spread(rankAt(siblings, start - 1), rankAt(siblings, end), end - start);
  const rewrites: Ranked[] = [];
  keys.forEach((key, i) => {
    const sibling = siblings[start + i]!;
    if (key !== sibling.rank) rewrites.push({ id: sibling.id, rank: key });
  });
  return { lower: keys[gap - 1 - start]!, upper: keys[gap - start]!, rewrites };
}

// tiedRun returns the bounds [start, end) of the siblings that share the rank
// on both sides of gap.
function tiedRun(siblings: readonly Ranked[], gap: number): [number, number] {
  const tie = siblings[gap]!.rank;
  let start = gap - 1;
  let end = gap + 1;
  while (start > 0 && siblings[start - 1]!.rank === tie) start--;
  while (end < siblings.length && siblings[end]!.rank === tie) end++;
  return [start, end];
}

function rankAt(siblings: readonly Ranked[], i: number): string {
  return i < 0 || i >= siblings.length ? '' : siblings[i]!.rank;
}
