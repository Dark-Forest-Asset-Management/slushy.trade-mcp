import { describe, it, expect } from 'vitest';
import { stitchDepth, TIERS, type RawBook } from '../book-depth.js';

const mk = (bids: Array<[number, number]>, asks: Array<[number, number]>): RawBook => ({
  coin: 'HYPE', time: 0,
  levels: [bids.map(([px, sz]) => ({ px: String(px), sz: String(sz), n: 1 })), asks.map(([px, sz]) => ({ px: String(px), sz: String(sz), n: 1 }))],
});

describe('stitchDepth', () => {
  it('uses finer tiers near mid and only appends coarser levels beyond their range', () => {
    const books: RawBook[] = [
      mk([[63.88, 1], [63.87, 1]], [[63.89, 1], [63.90, 1]]),        // raw
      mk([[63.88, 5], [63.86, 5]], [[63.89, 5], [63.92, 5]]),        // 5: 63.86 and 63.92 are new
      mk([[63.8, 10], [63.6, 10]], [[63.9, 10], [64.1, 10]]),        // 4: 63.8 < 63.86 new; 63.9 <= 63.92 dropped; 64.1 new
      mk([[63, 100], [60, 100]], [[64, 100], [67, 100]]),            // 3
      mk([[60, 1000], [44, 1000]], [[64, 1000], [83, 1000]]),        // 2: 60 >= floor 60 dropped; 44 new; 64 dropped; 83 new
    ];
    expect(books.length).toBe(TIERS.length);
    const d = stitchDepth('HYPE', books);
    expect(d.mid).toBeCloseTo(63.885, 6);
    expect(d.bids.map((l) => l.px)).toEqual([63.88, 63.87, 63.86, 63.8, 63.6, 63, 60, 44]);
    // tier-3 "64" bucket falls inside the range tier 4 already covered (up to 64.1), so it is dropped
    expect(d.asks.map((l) => l.px)).toEqual([63.89, 63.90, 63.92, 64.1, 67, 83]);
    expect(d.coverage.bidLow).toBe(44);
    expect(d.coverage.askHigh).toBe(83);
    expect(d.coverage.bidPct).toBeLessThan(-30);
    expect(d.walls[0].notional).toBe(83 * 1000);
    expect(d.tiers['raw']).toEqual({ bids: 2, asks: 2 });
    expect(d.tiers['2']).toEqual({ bids: 1, asks: 1 });
  });
});
