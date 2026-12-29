import { describe, it, expect } from 'vitest';
import { decodeLiquidityMap } from '../liquidity-map-wire.js';

// Mirror of the Python encoder in hl-triggers-tracker.py Store.map_for.
function encode(header: object, cols: Array<[string, ArrayBufferView]>): ArrayBuffer {
  const hb = new TextEncoder().encode(JSON.stringify({ ...header, cols: cols.map(([n, a]) => [n, a.byteLength]) }));
  const pad4 = (n: number) => (n + 3) & ~3;
  let total = pad4(4 + hb.byteLength);
  for (const [, a] of cols) total = pad4(total + a.byteLength);
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, hb.byteLength, true);
  out.set(hb, 4);
  let off = pad4(4 + hb.byteLength);
  for (const [, a] of cols) {
    out.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), off);
    off = pad4(off + a.byteLength);
  }
  return out.buffer;
}

describe('decodeLiquidityMap', () => {
  it('decodes legs and positions with the tracker category codes', () => {
    const buf = encode(
      { v: 1, coin: 'BTC', mid: 49375, legs_n: 3, pos_n: 2, snapshot_block: 1, live_block: 2, snapshot_age_ms: 5 },
      [
        ['leg_px', new Float32Array([48000, 51000, 47000])],
        ['leg_sz', new Float32Array([0.5, 1.25, 2])],
        ['leg_cat', new Uint8Array([0, 1, 2])],
        ['pos_liq', new Float32Array([40000, 0])],
        ['pos_entry', new Float32Array([49000, 50000])],
        ['pos_sz', new Float32Array([3, 4])],
        ['pos_side', new Uint8Array([0, 1])],
      ],
    );
    const d = decodeLiquidityMap(buf);
    expect(d.header.coin).toBe('BTC');
    expect(d.legs).toHaveLength(3);
    expect(d.legs[0]).toMatchObject({ trigger_px: 48000, size: 0.5, intent: 'exit', side: 'A', crossed: false });
    expect(d.legs[1]).toMatchObject({ trigger_px: 51000, intent: 'exit', side: 'B' });
    expect(d.legs[2]).toMatchObject({ trigger_px: 47000, size: 2, intent: 'entry', side: 'B' });
    expect(d.positions[0]).toEqual({ side: 'long', size: 3, entry_px: 49000, liq_px: 40000 });
    expect(d.positions[1]).toEqual({ side: 'short', size: 4, entry_px: 50000, liq_px: null });
  });

  it('pads odd-length columns to 4 bytes so float views stay aligned', () => {
    const buf = encode(
      { v: 1, coin: 'X', mid: 1, legs_n: 1, pos_n: 1, snapshot_block: 0, live_block: 0, snapshot_age_ms: 0 },
      [
        ['leg_px', new Float32Array([1.5])], ['leg_sz', new Float32Array([2.5])], ['leg_cat', new Uint8Array([3])],
        ['pos_liq', new Float32Array([0.5])], ['pos_entry', new Float32Array([0])], ['pos_sz', new Float32Array([7])], ['pos_side', new Uint8Array([1])],
      ],
    );
    const d = decodeLiquidityMap(buf);
    expect(d.legs[0]).toMatchObject({ trigger_px: 1.5, size: 2.5, intent: 'entry', side: 'A' });
    expect(d.positions[0]).toEqual({ side: 'short', size: 7, entry_px: null, liq_px: 0.5 });
  });

  it('rejects a truncated buffer and a wrong version', () => {
    expect(() => decodeLiquidityMap(new ArrayBuffer(2))).toThrow();
    const bad = encode({ v: 2, coin: 'X', mid: 1, legs_n: 0, pos_n: 0, snapshot_block: 0, live_block: 0, snapshot_age_ms: 0 }, []);
    expect(() => decodeLiquidityMap(bad)).toThrow(/version/);
  });
});
