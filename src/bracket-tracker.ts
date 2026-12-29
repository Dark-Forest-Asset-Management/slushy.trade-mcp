/**
 * Thin HTTP client for the Black Owl hl-triggers-tracker daemon (port 3004
 * on the Tokyo HL non-validator). The daemon streams the per-asset open
 * trigger order ledger out of the periodic ABCI state snapshots — see
 * hl-websocket-bridge-config/bridge/hl-triggers-tracker.py for the parser
 * details. Source data refreshes every ~11 minutes (HL's
 * periodic_abci_states cadence); the MCP tools surface the
 * `snapshot_age_ms` field so callers can reason about staleness.
 *
 * The MCP server must be on the daemon's UFW allowlist for the wire to
 * work in prod (slushy.trade prod IP needs the same allow that the
 * frontend gets — see hl-websocket-bridge-config/ufw/setup-firewall.sh).
 */

import { config } from './config.js';
import { decodeLiquidityMap, type LiquidityMapDecoded } from './liquidity-map-wire.js';

export interface BracketLeg {
  /** EVM wallet placing the trigger. */
  addr: string;
  /** Hyperliquid order id. */
  oid: number;
  /** HL bracket-UI label for this leg — NOT a profit/loss state. */
  kind: 'tp' | 'sl';
  /** 'A' = ask-side (sell-trigger → closes a long).
   *  'B' = bid-side (buy-trigger → closes a short). */
  side: 'A' | 'B';
  /** USD price at which the trigger fires. */
  trigger_px: number | null;
  /** USD limit price the trigger places (or market if is_market=true). */
  limit_px: number | null;
  /** USD entry price of the wallet's underlying position on this asset,
   *  joined from the periodic ABCI position record (entry_notional / size).
   *  Null when the wallet has no open position — i.e. the trigger is an
   *  orphaned reduce-only order. */
  entry_px: number | null;
  /** Order size in human units (raw / 10^szDecimals). */
  size: number;
  /** Where `size` came from:
   *   - "explicit"  → set on the order itself (HL bracket-UI placements).
   *   - "position"  → filled in from the wallet's open position size
   *                   when the order had no explicit size.
   *   - "unknown"   → orphan (no position, no explicit size) — size: 0. */
  size_source: 'explicit' | 'position' | 'unknown';
  reduce_only: boolean;
  is_market: boolean;
  /** Wall-clock ms when the order was placed. */
  placed_ms: number;
  /** "oco" when the leg is linked to a sibling (snapshot R.s / R.p link)
   *  or the same wallet+side holds both a tp and an sl, else null. */
  bracket: 'oco' | null;
  /** Direction of the wallet's REAL position on this asset, from the
   *  signed size in the snapshot. Null = no position. */
  pos_side: 'long' | 'short' | null;
  /** exit = reduce-only, or the leg closes the wallet's position.
   *  entry = no position, or same direction as the position (breakout
   *  stop-buys, dip-buy limit triggers). Entry legs are NOT exits of
   *  anything and must not be read as take-profits or stop-losses. */
  intent: 'exit' | 'entry';
  /** Mark has already passed the trigger: it fires on the next block or
   *  its label is wrong. Excluded from clusters by default. */
  crossed: boolean;
  sibling_oid: number | null;
}

export interface TrackedPosition {
  addr: string;
  side: 'long' | 'short';
  size: number;
  entry_px: number | null;
  notional_usd: number;
  mode: 'cross' | 'isolated';
  leverage: number | null;
  /** Exact liquidation price from HL's formula on the snapshot state,
   *  marked to the live mid. Null when it cannot be computed. */
  liq_px: number | null;
}

export interface PositionsSnapshot {
  asset_id: number; asset_name: string; sz_decimals: number; mid_usd: number | null;
  snapshot_block: number; snapshot_age_ms: number; live_block: number | null; fills_applied: number;
  positions: TrackedPosition[];
}

export interface ForcedFlowRow {
  price_low: number; price_high: number;
  /** Trigger volume that trades WITH the direction of travel when price reaches this bucket. */
  forced: number; forced_market: number; forced_n: number;
  /** Trigger volume that trades AGAINST the direction of travel (absorbs). */
  absorbing: number;
  /** Position size liquidated in this bucket. */
  liq: number; liq_n: number;
  /** Resting book size in this bucket (stitched HL tiers). */
  book: number;
  cum_forced?: number; cum_absorbing?: number;
  /** cum_forced / cum_absorbing from mid to here; >1 = forced flow exceeds what can absorb it. */
  pressure?: number | null;
}

export interface ForcedFlowSnapshot {
  asset_name: string; mid_usd: number; band: number; bins: number; bucket_width_usd: number;
  legs_used: number; positions_used: number; rows: ForcedFlowRow[];
  snapshot_block: number; snapshot_age_ms: number; live_block: number | null; fills_applied: number;
}

export interface BracketSnapshot {
  asset_id: number;
  asset_name: string;
  sz_decimals: number;
  /** Last trade price for the asset, in USD. */
  mid_usd: number | null;
  /** ABCI block at which the snapshot was taken. */
  snapshot_block: number;
  /** Milliseconds since the daemon loaded this snapshot. Snapshots cycle
   *  every ~12 min; between snapshots the fills stream removes filled
   *  legs and moves positions (see live_block / fills_applied). */
  snapshot_age_ms: number;
  /** 'live' when mid_usd is the current HL mid, 'snapshot' when it is the
   *  snapshot's last trade. */
  mid_source: 'live' | 'snapshot';
  live_block: number | null;
  fills_applied: number;
  legs: BracketLeg[];
}

async function fetchTracker<T>(path: string): Promise<T> {
  const url = `${config.bracketTrackerUrl}${path}`;
  const r = await fetch(url);
  const text = await r.text();
  if (!r.ok) {
    // 503 = snapshot still loading on a fresh start (~90 s cold boot).
    // Surface it verbatim so the caller can choose to retry instead of
    // failing the whole tool with a generic message.
    throw new Error(`bracket-tracker ${url} HTTP ${r.status}: ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`bracket-tracker ${url} non-JSON (HTTP ${r.status}): ${text.slice(0, 200)}`);
  }
}

/** Returns the daemon's response unmodified, or throws on non-2xx. */
export function fetchBracketSnapshot(coin: string): Promise<BracketSnapshot> {
  return fetchTracker(`/triggers/${encodeURIComponent(coin.toUpperCase())}`);
}
export function fetchPositions(coin: string, minNotional = 0): Promise<PositionsSnapshot> {
  return fetchTracker(`/positions/${encodeURIComponent(coin.toUpperCase())}?minNotional=${minNotional}`);
}
export function fetchForcedFlow(coin: string, band: number, bins: number): Promise<ForcedFlowSnapshot> {
  return fetchTracker(`/forcedflow/${encodeURIComponent(coin.toUpperCase())}?band=${band}&bins=${bins}`);
}
export function fetchReplay(coin: string): Promise<unknown> {
  return fetchTracker(`/replay/${encodeURIComponent(coin.toUpperCase())}`);
}



/** Binary Liquidity Map blob (/map/<coin>): only the columns the map draws,
 *  ~48x smaller than triggers+positions JSON for BTC. Crossed legs are not in
 *  it, so callers that need them must use fetchBracketSnapshot. */
export async function fetchLiquidityMap(coin: string): Promise<LiquidityMapDecoded> {
  const url = `${config.bracketTrackerUrl}/map/${encodeURIComponent(coin.toUpperCase())}`;
  const r = await fetch(url, { headers: { 'accept-encoding': 'gzip' } });
  if (!r.ok) {
    const text = await r.text();
    throw new Error(`bracket-tracker ${url} HTTP ${r.status}: ${text.slice(0, 200)}`);
  }
  return decodeLiquidityMap(await r.arrayBuffer());
}

export function fetchTrackerHealth(): Promise<unknown> {
  return fetchTracker('/health');
}
