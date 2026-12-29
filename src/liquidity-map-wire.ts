/**
 * Decoder for the tracker's /map/<coin> wire blob (hl-triggers-tracker
 * `Store.map_for`). Only the columns the Liquidity Map draws, as typed
 * arrays, so a BTC poll is ~300 KB gzipped instead of 23 MB of JSON and
 * there is no JSON.parse of 44k objects.
 *
 * Layout, little-endian:
 *   u32 header_len, header JSON (utf-8), zero pad to a 4-byte boundary,
 *   then each column named in header.cols (in order), zero-padded to 4:
 *     leg_px f32[n], leg_sz f32[n], leg_cat u8[n]
 *     pos_liq f32[m], pos_entry f32[m], pos_sz f32[m], pos_side u8[m]
 *   leg_cat: 0 exit_sell, 1 exit_buy, 2 entry_buy, 3 entry_sell
 *   pos_side: 0 long, 1 short; pos_liq / pos_entry 0 = none
 */
// Same wire format as slushy.trade/src/components/trading/liquidityMapWire.ts;
// keep the two decoders in step.
export interface MapLeg {
  trigger_px: number;
  size: number;
  side: 'A' | 'B';
  intent: 'exit' | 'entry';
  crossed: false;
}
export interface MapPosition {
  side: 'long' | 'short';
  size: number;
  entry_px: number | null;
  liq_px: number | null;
}
type SlTpLeg = MapLeg;
type SlTpPosition = MapPosition;

export interface LiquidityMapHeader {
  v: number;
  coin: string;
  mid: number | null;
  legs_n: number;
  pos_n: number;
  snapshot_block: number | null;
  live_block: number | null;
  snapshot_age_ms: number | null;
  cols: [string, number][];
}

export interface LiquidityMapDecoded {
  header: LiquidityMapHeader;
  legs: SlTpLeg[];
  positions: SlTpPosition[];
}

const CAT: ReadonlyArray<{ intent: 'exit' | 'entry'; side: 'A' | 'B' }> = [
  { intent: 'exit', side: 'A' },   // 0 exit_sell
  { intent: 'exit', side: 'B' },   // 1 exit_buy
  { intent: 'entry', side: 'B' },  // 2 entry_buy
  { intent: 'entry', side: 'A' },  // 3 entry_sell
];

function pad4(n: number): number { return (n + 3) & ~3; }

export function decodeLiquidityMap(buf: ArrayBuffer): LiquidityMapDecoded {
  if (buf.byteLength < 4) throw new Error('liquidity map: short buffer');
  const dv = new DataView(buf);
  const hlen = dv.getUint32(0, true);
  if (4 + hlen > buf.byteLength) throw new Error('liquidity map: bad header length');
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hlen))) as LiquidityMapHeader;
  if (header.v !== 1) throw new Error(`liquidity map: unsupported version ${header.v}`);
  let off = pad4(4 + hlen);
  const cols: Record<string, { off: number; len: number }> = {};
  for (const [name, len] of header.cols) {
    if (off + len > buf.byteLength) throw new Error(`liquidity map: column ${name} overruns buffer`);
    cols[name] = { off, len };
    off = pad4(off + len);
  }
  const f32 = (name: string, n: number): Float32Array => {
    const c = cols[name];
    if (!c || c.len !== n * 4) throw new Error(`liquidity map: column ${name} size mismatch`);
    // offsets are 4-aligned by construction, so a view is valid
    return new Float32Array(buf, c.off, n);
  };
  const u8 = (name: string, n: number): Uint8Array => {
    const c = cols[name];
    if (!c || c.len !== n) throw new Error(`liquidity map: column ${name} size mismatch`);
    return new Uint8Array(buf, c.off, n);
  };
  const n = header.legs_n, m = header.pos_n;
  const lpx = f32('leg_px', n), lsz = f32('leg_sz', n), lcat = u8('leg_cat', n);
  const pliq = f32('pos_liq', m), pent = f32('pos_entry', m), psz = f32('pos_sz', m), pside = u8('pos_side', m);
  const legs: SlTpLeg[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const c = CAT[lcat[i]] ?? CAT[0];
    legs[i] = { trigger_px: lpx[i], size: lsz[i], side: c.side, intent: c.intent, crossed: false };
  }
  const positions: SlTpPosition[] = new Array(m);
  for (let i = 0; i < m; i++) {
    positions[i] = { side: pside[i] === 0 ? 'long' : 'short', size: psz[i], entry_px: pent[i] > 0 ? pent[i] : null, liq_px: pliq[i] > 0 ? pliq[i] : null };
  }
  return { header, legs, positions };
}
