/**
 * Multi-resolution order book.
 *
 * Hyperliquid's `l2Book` returns at most 20 levels per side per request,
 * at whatever price bucket `nSigFigs` selects (none = raw ticks, 5..2 =
 * coarser). 20 raw levels on HYPE cover ~3 cents; nSigFigs=2 covers
 * ~30% either side. There is no "all levels" call, so to see walls at any
 * distance we fetch every aggregation tier and stitch them: the finest
 * tier nearest the mid, each coarser tier only beyond the range the finer
 * one already covered. Nothing is capped by us — coverage ends where HL's
 * coarsest tier ends.
 */

export interface RawLevel { px: string; sz: string; n: number }
export interface RawBook { coin: string; time: number; levels: [RawLevel[], RawLevel[]] }

export type Tier = 'raw' | 5 | 4 | 3 | 2;
export const TIERS: Tier[] = ['raw', 5, 4, 3, 2];

export interface DepthLevel {
  px: number;
  sz: number;
  n: number;
  /** Aggregation tier this level came from: 'raw' ticks or nSigFigs 5..2. */
  tier: Tier;
  /** Signed distance from mid in percent (bids negative, asks positive). */
  distPct: number;
  /** Notional at this level in quote units (px * sz). */
  notional: number;
}

export interface DepthBook {
  coin: string;
  mid: number;
  bids: DepthLevel[];
  asks: DepthLevel[];
  /** Furthest price covered on each side (end of HL's coarsest tier). */
  coverage: { bidLow: number; askHigh: number; bidPct: number; askPct: number };
  /** Every level from both sides ordered by notional, largest first. */
  walls: DepthLevel[];
  tiers: Record<string, { bids: number; asks: number }>;
}

export function tierParams(t: Tier): Record<string, unknown> {
  return t === 'raw' ? {} : { nSigFigs: t };
}

/** Stitch per-tier books into one ladder per side. `books` must be in TIERS order. */
export function stitchDepth(coin: string, books: RawBook[]): DepthBook {
  const raw = books[0];
  const bestBid = Number(raw.levels[0][0]?.px ?? NaN);
  const bestAsk = Number(raw.levels[1][0]?.px ?? NaN);
  const mid = (bestBid + bestAsk) / 2;

  const bids: DepthLevel[] = [];
  const asks: DepthLevel[] = [];
  const tiers: DepthBook['tiers'] = {};
  // Range already covered by finer tiers.
  let bidFloor = Number.POSITIVE_INFINITY;   // lowest bid px covered so far
  let askCeil = Number.NEGATIVE_INFINITY;    // highest ask px covered so far

  books.forEach((b, i) => {
    const tier = TIERS[i];
    let nb = 0, na = 0;
    for (const l of b.levels[0]) {
      const px = Number(l.px);
      if (px >= bidFloor) continue;              // finer tier already has this range
      const sz = Number(l.sz);
      bids.push({ px, sz, n: l.n, tier, distPct: ((px - mid) / mid) * 100, notional: px * sz });
      nb++;
    }
    for (const l of b.levels[1]) {
      const px = Number(l.px);
      if (px <= askCeil) continue;
      const sz = Number(l.sz);
      asks.push({ px, sz, n: l.n, tier, distPct: ((px - mid) / mid) * 100, notional: px * sz });
      na++;
    }
    const lastBid = b.levels[0][b.levels[0].length - 1];
    const lastAsk = b.levels[1][b.levels[1].length - 1];
    if (lastBid) bidFloor = Math.min(bidFloor, Number(lastBid.px));
    if (lastAsk) askCeil = Math.max(askCeil, Number(lastAsk.px));
    tiers[String(tier)] = { bids: nb, asks: na };
  });

  bids.sort((a, b) => b.px - a.px);
  asks.sort((a, b) => a.px - b.px);
  const bidLow = bids.length ? bids[bids.length - 1].px : mid;
  const askHigh = asks.length ? asks[asks.length - 1].px : mid;
  const walls = [...bids, ...asks].sort((a, b) => b.notional - a.notional);
  return {
    coin, mid, bids, asks,
    coverage: { bidLow, askHigh, bidPct: ((bidLow - mid) / mid) * 100, askPct: ((askHigh - mid) / mid) * 100 },
    walls, tiers,
  };
}
