/**
 * Builds a per-session McpServer bound to one authenticated wallet. Every
 * tool/resource closes over `wallet`, so a session can only ever touch its
 * own paper account — there is no wallet parameter on any tool.
 *
 * Tools proxy the HyPaper backend; streaming resources are attached by
 * SessionStreams (streaming.ts).
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { TIERS, tierParams, stitchDepth, type RawBook } from './book-depth.js';
import { hypaper, hlLiveInfo, resolveAsset, getSzDecimals } from './hypaper.js';
import { fetchBracketSnapshot, fetchForcedFlow, fetchLiquidityMap, fetchPositions, fetchReplay, fetchTrackerHealth } from './bracket-tracker.js';
import { priceToWire, sizeToWire } from './precision.js';
import { getAccessStatus } from './supporter.js';
import { getChart, getDrawings, addAgentDrawing, clearAgentDrawings, bumpClearUserDrawings } from './chart-store.js';
import { attachStreams, type SessionStreams } from './streaming.js';
import { queueLiveOrder } from './live-orders.js';

const json = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] });
const fail = (msg: string) => ({ isError: true, content: [{ type: 'text' as const, text: msg }] });

export type SessionMode = 'live' | 'paper';

export function buildSession(wallet: string, mode: SessionMode = 'paper'): { server: McpServer; streams: SessionStreams } {
  const server = new McpServer(
    { name: 'slushy.trade', version: '0.1.0' },
    { capabilities: { tools: {}, resources: { subscribe: true, listChanged: true } } },
  );

  // Mode-aware backends. In LIVE mode, user-scoped reads (carrying a `user`
  // field) hit REAL Hyperliquid so the agent sees the live account; market
  // data (no `user`) stays on HyPaper, which mirrors HL. Writes are BLOCKED in
  // live mode for now — live order signing happens client-side in the slushy
  // chat panel (Part B, not yet wired), so we must never silently route a
  // "live" order to the paper book.
  const rawInfo = hypaper.info;
  const rawExchange = hypaper.exchange;
  const info = (body: { type: string; user?: string } & Record<string, unknown>) =>
    (mode === 'live' && body.user) ? hlLiveInfo(body) : rawInfo(body);
  // LIVE: the server holds no key, so QUEUE the operation's unsigned action(s)
  // as one pending order + return a confirm payload (the slushy browser signs +
  // submits to real HL after the user approves). PAPER: returns null, so each
  // caller falls through to its ORIGINAL HyPaper execution + return shape —
  // keeping paper-mode trading byte-identical to before live mode existed.
  const queueLive = (summary: string, ...actions: object[]) => {
    if (mode !== 'live') return null;
    const { id, pending } = queueLiveOrder(wallet, summary, actions);
    return {
      status: 'pending_confirmation',
      pendingId: id,
      pendingCount: pending,
      summary,
      message: `LIVE order queued — it will NOT execute until you approve it on slushy.trade. Open slushy and confirm or deny "${summary}" (it appears in the chat panel).`,
    };
  };
  // Single-action tools: queue-on-live, else execute + return the result
  // verbatim (identical to the pre-live behavior).
  const submit = async (summary: string, action: object) => {
    const q = queueLive(summary, action);
    return q ?? rawExchange(wallet, action);
  };

  // ── account / info (read) ──────────────────────────────────────────────
  server.registerTool('get_account',
    {
      description: 'Your account: positions, margin summary, account value, withdrawable. Pass `dex` to scope to a builder-deployed sub-DEX (e.g. xyz, flx, vntl); omit for the native HL perp account. Each sub-DEX is its own subaccount with independent equity.',
      inputSchema: { dex: z.string().optional().describe("sub-DEX name; omit for native. List via get_perp_dexs.") },
    },
    async ({ dex }) => json(await info({ type: 'clearinghouseState', user: wallet, ...(dex ? { dex } : {}) })));

  server.registerTool('get_all_dex_accounts',
    {
      description: 'Aggregate per-DEX account state in ONE call: native + every builder sub-DEX (xyz, flx, vntl, hyna, km, abcd, cash, para). Returns `clearinghouseStates: [["", nativeCHS], ["xyz", xyzCHS], …]` so you can compare equity across sub-DEXes without N round-trips. Use this before deciding which sub-DEX to trade on.',
    },
    async () => json(await info({ type: 'allDexsClearinghouseState', user: wallet })));

  server.registerTool('get_open_orders',
    {
      description: 'Your resting open orders (with trigger/TP-SL detail). Pass `dex` to scope to a builder sub-DEX (e.g. xyz to see TP/SL on xyz:CRWV); omit for native.',
      inputSchema: { dex: z.string().optional().describe('sub-DEX name; omit for native') },
    },
    async ({ dex }) => json(await info({ type: 'frontendOpenOrders', user: wallet, ...(dex ? { dex } : {}) })));

  server.registerTool('get_fills',
    {
      description: 'Your recent fills. Pass `dex` to scope to a builder sub-DEX; omit for native.',
      inputSchema: {
        startTime: z.number().int().optional().describe('ms epoch; omit for recent'),
        dex: z.string().optional().describe('sub-DEX name; omit for native'),
      },
    },
    async ({ startTime, dex }) => json(await info({
      ...(startTime !== undefined
        ? { type: 'userFillsByTime', user: wallet, startTime }
        : { type: 'userFills', user: wallet }),
      ...(dex ? { dex } : {}),
    })));

  server.registerTool('get_portfolio',
    {
      description: 'Account-value / PnL history across day/week/month/allTime (+ perp variants). Pass `dex` to scope to a sub-DEX subaccount; omit for native.',
      inputSchema: { dex: z.string().optional().describe('sub-DEX name; omit for native') },
    },
    async ({ dex }) => json(await info({ type: 'portfolio', user: wallet, ...(dex ? { dex } : {}) })));

  server.registerTool('get_order_history',
    {
      description: 'Your historical orders (filled / canceled / triggered), most recent first. Pass `dex` to scope to a builder sub-DEX; omit for native.',
      inputSchema: {
        limit: z.number().int().optional().describe('default 200'),
        dex: z.string().optional().describe('sub-DEX name; omit for native'),
      },
    },
    async ({ limit, dex }) => json(await info({ type: 'historicalOrders', user: wallet, limit: limit ?? 200, ...(dex ? { dex } : {}) })));

  server.registerTool('get_funding_history',
    {
      description: 'Funding payments applied to your positions. Pass `dex` to scope to a builder sub-DEX; omit for native.',
      inputSchema: {
        startTime: z.number().int().optional(),
        dex: z.string().optional().describe('sub-DEX name; omit for native'),
      },
    },
    async ({ startTime, dex }) => json(await info({ type: 'userFunding', user: wallet, startTime: startTime ?? 0, ...(dex ? { dex } : {}) })));

  server.registerTool('get_ledger',
    {
      description: 'Non-funding balance changes (deposits / withdrawals / transfers). Pass `dex` to scope to a builder sub-DEX; omit for native.',
      inputSchema: {
        startTime: z.number().int().optional(),
        dex: z.string().optional().describe('sub-DEX name; omit for native'),
      },
    },
    async ({ startTime, dex }) => json(await info({ type: 'userNonFundingLedgerUpdates', user: wallet, startTime: startTime ?? 0, ...(dex ? { dex } : {}) })));

  server.registerTool('get_fees',
    { description: 'Your fee schedule + daily volume + maker/taker rates.' },
    async () => json(await info({ type: 'userFees', user: wallet })));

  server.registerTool('get_predicted_fundings',
    { description: 'Predicted next funding rates per coin/venue.' },
    async () => json(await info({ type: 'predictedFundings' })));

  server.registerTool('get_spot_balances',
    { description: 'Your spot balances (spotClearinghouseState). Note: HyPaper spot support is limited.' },
    async () => json(await info({ type: 'spotClearinghouseState', user: wallet })));

  server.registerTool('get_supporter_status',
    { description: 'Your MCP access status: supporter subscription (active + expiry) and/or verified-executive flag.' },
    async () => json(await getAccessStatus(wallet)));

  // ── market data (read, public) ──────────────────────────────────────────
  server.registerTool('get_all_mids',
    { description: 'Mid prices for every coin.' },
    async () => json(await info({ type: 'allMids' })));

  server.registerTool('get_l2_book',
    {
      description: 'L2 order book for a coin. Hyperliquid returns at most 20 levels per side per request, '
        + 'so the price range covered depends on nSigFigs: omitted = raw ticks (a few cents on HYPE), '
        + '5 = fine, 4 = ~0.3%, 3 = ~3%, 2 = ~30% either side of mid. For walls at any distance use get_book_depth.',
      inputSchema: {
        coin: z.string().describe('e.g. BTC'),
        nSigFigs: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional()
          .describe('Price bucket significant figures, 2 (coarsest) to 5. Omit for raw ticks.'),
        mantissa: z.union([z.literal(2), z.literal(5)]).optional()
          .describe('Only with nSigFigs=5: bucket mantissa 2 or 5 (HL API).'),
      },
    },
    async ({ coin, nSigFigs, mantissa }) => json(await info({
      type: 'l2Book', coin,
      ...(nSigFigs ? { nSigFigs } : {}),
      ...(nSigFigs === 5 && mantissa ? { mantissa } : {}),
    })));

  server.registerTool('get_book_depth',
    {
      description: 'Full-range order book for a coin, stitched from every Hyperliquid aggregation tier '
        + '(raw ticks nearest mid, then nSigFigs 5, 4, 3, 2 further out). Not capped by us: coverage runs to '
        + "the end of HL's coarsest tier, roughly 30% either side of mid. Each level carries its tier, "
        + 'signed distance from mid in percent and notional. `walls` lists every level by notional, largest first.',
      inputSchema: { coin: z.string().describe('e.g. HYPE') },
    },
    async ({ coin }) => {
      const books = await Promise.all(TIERS.map((t) => info({ type: 'l2Book', coin, ...tierParams(t) }) as Promise<RawBook>));
      return json(stitchDepth(coin, books));
    });

  server.registerTool('get_candles',
    {
      description: 'OHLCV candles for a coin.',
      inputSchema: {
        coin: z.string(), interval: z.string().describe('1m,5m,15m,1h,4h,1d,…'),
        startTime: z.number().int().describe('ms epoch'), endTime: z.number().int().optional(),
      },
    },
    async ({ coin, interval, startTime, endTime }) => json(await info({
      type: 'candleSnapshot', req: { coin, interval, startTime, endTime: endTime ?? Date.now() },
    })));

  server.registerTool('get_meta',
    {
      description: 'Perp universe metadata (coin names, szDecimals, max leverage). Pass `dex` for a builder sub-DEX universe (xyz, flx, …); omit for the native HL universe. Sub-DEX tickers come back as "<dex>:SYMBOL" (e.g. "xyz:CRWV").',
      inputSchema: { dex: z.string().optional().describe('sub-DEX name; omit for native') },
    },
    async ({ dex }) => json(await info({ type: 'meta', ...(dex ? { dex } : {}) })));

  server.registerTool('get_asset_contexts',
    {
      description: 'Per-coin market context for every perp: mark/oracle/mid price, funding rate, open interest, 24h volume, prev-day price (metaAndAssetCtxs). Use for funding-aware decisions. Pass `dex` for a builder sub-DEX universe.',
      inputSchema: { dex: z.string().optional().describe('sub-DEX name; omit for native') },
    },
    async ({ dex }) => json(await info({ type: 'metaAndAssetCtxs', ...(dex ? { dex } : {}) })));

  server.registerTool('transfer_perp_dex_usdc',
    {
      description: 'Move USDC collateral between the native perp account and a builder sub-DEX (xyz, flx, vntl, hyna, km, abcd, cash, para …) '
        + 'for THIS wallet. direction to_dex = native perp → sub-DEX; from_dex = sub-DEX → native perp. '
        + 'LIVE: queues a user-signed sendAsset for confirmation at slushy.trade (the server holds no key). '
        + 'PAPER: moves the paper balance between the per-DEX buckets immediately. '
        + 'Check get_all_dex_accounts first for withdrawable per DEX; HL rejects moving margin a position needs.',
      inputSchema: {
        dex: z.string().min(1).describe('builder sub-DEX name, e.g. xyz'),
        direction: z.enum(['to_dex', 'from_dex']).describe('to_dex: native → sub-DEX; from_dex: sub-DEX → native'),
        amount: z.string().describe('USDC amount as a decimal string, e.g. "250"'),
      },
    },
    async ({ dex, direction, amount }) => {
      if (!(Number(amount) > 0)) return json({ status: 'err', response: 'amount must be > 0' });
      const sourceDex = direction === 'to_dex' ? '' : dex;
      const destinationDex = direction === 'to_dex' ? dex : '';
      // HL wants the token as "USDC:<tokenId>"; HyPaper ignores the token for
      // the paper buckets, so one shape serves both modes.
      const spot = await rawInfo({ type: 'spotMeta' }) as { tokens?: Array<{ name: string; tokenId: string }> };
      const usdc = (spot.tokens ?? []).find((t) => t.name === 'USDC');
      if (!usdc?.tokenId) return json({ status: 'err', response: 'USDC tokenId not found in spotMeta' });
      const action = {
        type: 'sendAsset', destination: wallet, sourceDex, destinationDex,
        token: `USDC:${usdc.tokenId}`, amount, fromSubAccount: '',
      };
      const q = queueLive(`Transfer ${amount} USDC ${direction === 'to_dex' ? `native perp → ${dex}` : `${dex} → native perp`}`, action);
      if (q) return json(q);
      return json(await rawExchange(wallet, action));
    });

  server.registerTool('get_perp_dexs',
    {
      description: 'List every builder-deployed perp sub-DEX (xyz, flx, vntl, hyna, km, abcd, cash, para) with their deployer, fee scale, asset OI caps, and funding multipliers. Use this to discover sub-DEXes before scoping other tools with `dex`. Index 0 is always null (native HL); indices 1+ are sub-DEXes.',
    },
    async () => json(await info({ type: 'perpDexs' })));

  server.registerTool('get_order_status',
    { description: 'Status of a specific order by oid (filled / open / canceled / triggered).', inputSchema: { oid: z.number().int() } },
    async ({ oid }) => json(await info({ type: 'orderStatus', user: wallet, oid })));

  // ── resting-bracket telemetry (Black Owl hl-triggers-tracker) ─────────
  // Surfaces the open trigger-order ledger for a coin — every TP, every
  // SL, and the underlying position's entry price — sourced from the
  // periodic ABCI state snapshots on the Black Owl HL non-validator.
  // Public HL endpoints don't expose this (`/info openOrders` is
  // per-user only). Snapshot cadence is ~11 min; callers should treat
  // `snapshot_age_ms` as the freshness bound.

  server.registerTool('get_resting_brackets',
    {
      description: [
        'Every open TP/SL/OCO trigger order resting on a perp market, sourced from the Black Owl HL non-validator\'s periodic ABCI state snapshot (refreshes every ~11 minutes — check `snapshot_age_ms`).',
        'Returns the full leg list — each leg has the trigger price, the placed limit price, the wallet, the order ID, the kind (tp/sl) and side (A=sell-trigger closes a long, B=buy-trigger closes a short), plus the joined ENTRY price from the wallet\'s underlying position (null for orphaned reduce-only triggers with no open position). Legs with `bracket: "oco"` are paired with their opposite-kind counterpart on the same wallet.',
        'This is the only way to see the FULL bracket ledger across every wallet on the market — public HL `/info openOrders` is per-user only. Use it to map stop/target clusters, see where consensus-stop levels are stacked, find OCO brackets near the current price, or analyze the long-tail distribution of speculative targets. `mid_usd` is the snapshot\'s last trade price; `sz_decimals` is the asset\'s size precision (raw size = human size × 10^sz_decimals).',
        'WARNING: large response on busy markets (XRP perp typically returns ~1,300 legs / ~250 KB). Use `get_bracket_clusters` for a price-bucketed summary if you only need density.',
      ].join('\n\n'),
      inputSchema: { coin: z.string().describe('e.g. "XRP", "BTC", "ETH" — perp dex 0 only') },
    },
    async ({ coin }) => json(await fetchBracketSnapshot(coin)));

  server.registerTool('get_bracket_clusters',
    {
      description: [
        'Price-bucketed map of resting trigger orders, open-position entries and exact liquidation levels for a perp market. Source: Black Owl HL node (ABCI snapshot every ~12 min, kept live from the fills stream: filled legs removed, positions and balances moved per block).',
        'Legs are classified by INTENT, not by their tp/sl label: `exit` = reduce-only or closes the wallet\'s real position; `entry` = no position or same direction (breakout stop-buys, dip-buy triggers). On BTC half of the "TP-short" size was dip-buy entries — never read entry legs as take-profits.',
        'Per bucket: exit_sell_* (closes longs), exit_buy_* (closes shorts), entry_buy_*, entry_sell_*, liq_long_* / liq_short_* (positions whose exact liquidation price falls here), pos_long_* / pos_short_* (open positions by entry price, ONE per position — never per leg). *_size in coin units, *_n counts.',
        '`includeEntryLegs` (default true) keeps entry-intent legs in their own fields; `includeCrossed` (default false) keeps legs mark has already passed. `bandPct` clips to ±X% from mid (default 25). For the directional forced-vs-absorbing view use `get_forced_flow`.',
      ].join('\n\n'),
      inputSchema: {
        coin: z.string().describe('e.g. "XRP", "BTC", "xyz:GOOGL"'),
        bins: z.number().int().min(4).max(200).optional().describe('Number of price buckets (default 40).'),
        bandPct: z.number().min(0.5).max(500).optional().describe('Clip to ±X% from mid before bucketing (default 25).'),
        includeEntryLegs: z.boolean().optional().describe('Include entry-intent legs (default true).'),
        includeCrossed: z.boolean().optional().describe('Include legs mark has already crossed (default false).'),
        minLiqNotional: z.number().min(0).optional().describe('Ignore positions below this USD notional for the liquidation fields (default 0).'),
      },
    },
    async ({ coin, bins, bandPct, includeEntryLegs, includeCrossed, minLiqNotional }) => {
      // Default path is the binary /map blob (no crossed legs in it, so the
      // includeCrossed=true request keeps the full JSON ledger).
      type ClusterLeg = { trigger_px: number | null; size: number; side: 'A' | 'B'; intent: 'exit' | 'entry'; crossed: boolean };
      type ClusterPos = { side: 'long' | 'short'; size: number; entry_px: number | null; liq_px: number | null };
      let legs: ClusterLeg[]; let positions: ClusterPos[];
      let meta: { asset_name: string; mid_usd: number | null; mid_source: string; snapshot_block: number | null; snapshot_age_ms: number | null; live_block: number | null; fills_applied: number | null; source: 'map' | 'json' };
      if (includeCrossed) {
        const [snap, pos] = await Promise.all([fetchBracketSnapshot(coin), fetchPositions(coin, minLiqNotional ?? 0)]);
        legs = snap.legs; positions = pos.positions;
        meta = { asset_name: snap.asset_name, mid_usd: snap.mid_usd, mid_source: snap.mid_source, snapshot_block: snap.snapshot_block,
          snapshot_age_ms: snap.snapshot_age_ms, live_block: snap.live_block, fills_applied: snap.fills_applied, source: 'json' };
      } else {
        const m = await fetchLiquidityMap(coin);
        legs = m.legs;
        const minN = minLiqNotional ?? 0;
        const mid = m.header.mid;
        // tracker's minNotional is |size| * mark; mark == header.mid
        positions = minN > 0 && mid != null ? m.positions.filter((P) => P.size * mid >= minN) : m.positions;
        meta = { asset_name: m.header.coin, mid_usd: mid, mid_source: 'live', snapshot_block: m.header.snapshot_block,
          snapshot_age_ms: m.header.snapshot_age_ms, live_block: m.header.live_block, fills_applied: null, source: 'map' };
      }
      const snap = { ...meta, legs };
      const pos = { positions };
      const mid = snap.mid_usd ?? 0;
      const band = (bandPct ?? 25) / 100;
      const N = bins ?? 40;
      const lo = mid * (1 - band);
      const hi = mid * (1 + band);
      const step = (hi - lo) / N;
      const FIELDS = ['exit_sell', 'exit_buy', 'entry_buy', 'entry_sell', 'liq_long', 'liq_short', 'pos_long', 'pos_short'] as const;
      type F = typeof FIELDS[number];
      type Bucket = { price_low: number; price_high: number } & Record<`${F}_size`, number> & Record<`${F}_n`, number>;
      const empty = (i: number): Bucket => {
        const b = { price_low: lo + i * step, price_high: lo + (i + 1) * step } as Bucket;
        for (const f of FIELDS) { b[`${f}_size`] = 0; b[`${f}_n`] = 0; }
        return b;
      };
      const buckets: Bucket[] = Array.from({ length: N }, (_, i) => empty(i));
      const put = (px: number | null | undefined, sz: number, f: F) => {
        if (px == null || !Number.isFinite(px) || px < lo || px > hi || !(sz > 0)) return;
        const b = buckets[Math.min(N - 1, Math.max(0, Math.floor((px - lo) / step)))];
        b[`${f}_size`] += sz; b[`${f}_n`] += 1;
      };
      let usedLegs = 0;
      for (const L of snap.legs) {
        if (L.crossed && !includeCrossed) continue;
        if (L.intent === 'entry' && includeEntryLegs === false) continue;
        if (!(L.size > 0)) continue;
        usedLegs++;
        const f: F = L.intent === 'exit' ? (L.side === 'A' ? 'exit_sell' : 'exit_buy') : (L.side === 'B' ? 'entry_buy' : 'entry_sell');
        put(L.trigger_px, L.size, f);
      }
      for (const P of pos.positions) {
        put(P.entry_px, P.size, P.side === 'long' ? 'pos_long' : 'pos_short');
        put(P.liq_px, P.size, P.side === 'long' ? 'liq_long' : 'liq_short');
      }
      return json({
        asset_name: snap.asset_name, mid_usd: snap.mid_usd, mid_source: snap.mid_source,
        snapshot_block: snap.snapshot_block, snapshot_age_ms: snap.snapshot_age_ms,
        live_block: snap.live_block, fills_applied: snap.fills_applied,
        band_low_usd: lo, band_high_usd: hi, bucket_width_usd: step,
        total_legs: snap.legs.length, used_legs: usedLegs, positions: pos.positions.length,
        buckets: buckets.filter((b) => FIELDS.some((f) => b[`${f}_n`] > 0)),
      });
    });

  server.registerTool('get_liquidation_levels',
    {
      description: [
        'Exact liquidation prices of every open position on a perp market, from the Black Owl HL node snapshot (signed size, entry notional, leverage mode, isolated margin, account raw USD) run through HL\'s formula: liq = mark - side * margin_available / size / (1 - l * side), l = 1/(2*maxLeverage of the margin tier). Cross accounts use account value minus total maintenance. Marked to the live mid; positions and balances move with the fills stream between snapshots. The daemon self-checks a random sample against HL\'s own liquidationPx on every load (see `get_bracket_map_health`).',
        'Returns buckets of liquidation size (coin units) and notional by side, plus the largest positions by notional with their liquidation prices. These are levels where forced market orders WILL hit the book if mark reaches them — not estimates from open interest.',
      ].join('\n\n'),
      inputSchema: {
        coin: z.string().describe('e.g. "BTC"'),
        bins: z.number().int().min(4).max(200).optional().describe('Price buckets (default 40).'),
        bandPct: z.number().min(0.5).max(500).optional().describe('±X% from mid (default 25).'),
        minNotional: z.number().min(0).optional().describe('Ignore positions below this USD notional (default 0).'),
        top: z.number().int().min(0).max(100).optional().describe('How many largest positions to list (default 15).'),
      },
    },
    async ({ coin, bins, bandPct, minNotional, top }) => {
      const pos = await fetchPositions(coin, minNotional ?? 0);
      const mid = pos.mid_usd ?? 0;
      const band = (bandPct ?? 25) / 100;
      const N = bins ?? 40;
      const lo = mid * (1 - band), hi = mid * (1 + band), step = (hi - lo) / N;
      const buckets = Array.from({ length: N }, (_, i) => ({
        price_low: lo + i * step, price_high: lo + (i + 1) * step,
        long_size: 0, long_n: 0, long_notional_usd: 0, short_size: 0, short_n: 0, short_notional_usd: 0,
      }));
      let inBand = 0;
      for (const P of pos.positions) {
        const lp = P.liq_px;
        if (lp == null || lp < lo || lp > hi) continue;
        inBand++;
        const b = buckets[Math.min(N - 1, Math.max(0, Math.floor((lp - lo) / step)))];
        if (P.side === 'long') { b.long_size += P.size; b.long_n++; b.long_notional_usd += P.size * lp; }
        else { b.short_size += P.size; b.short_n++; b.short_notional_usd += P.size * lp; }
      }
      const largest = [...pos.positions].sort((a, b) => b.notional_usd - a.notional_usd).slice(0, top ?? 15);
      return json({
        asset_name: pos.asset_name, mid_usd: pos.mid_usd, snapshot_block: pos.snapshot_block,
        snapshot_age_ms: pos.snapshot_age_ms, live_block: pos.live_block, fills_applied: pos.fills_applied,
        positions: pos.positions.length, positions_in_band: inBand, bucket_width_usd: step,
        buckets: buckets.filter((b) => b.long_n + b.short_n > 0), largest,
      });
    });

  server.registerTool('get_forced_flow',
    {
      description: [
        'Directional forced-flow map: for each price bucket away from mid, the volume that trades WITH the move when price gets there (stop-sells and long liquidations below mid; stop-buys and short liquidations above) versus what absorbs it (opposite-side triggers plus resting book depth from HL\'s stitched l2Book tiers). Cumulative from mid outward; `pressure` = cum_forced / cum_absorbing. A bucket with pressure > 1 is where forced orders exceed the liquidity between here and there — the cascade zone. This is computed from actual resting orders, actual positions and the actual book; it is not a density estimate.',
        'Also returns `first_pressure_above_1` for each direction: the nearest price where the cascade condition is met, or null.',
      ].join('\n\n'),
      inputSchema: {
        coin: z.string().describe('e.g. "BTC"'),
        bins: z.number().int().min(10).max(400).optional().describe('Price buckets across the band (default 100).'),
        bandPct: z.number().min(0.5).max(100).optional().describe('±X% from mid (default 25).'),
      },
    },
    async ({ coin, bins, bandPct }) => {
      const ff = await fetchForcedFlow(coin, (bandPct ?? 25) / 100, bins ?? 100);
      const mid = ff.mid_usd;
      let down: number | null = null, up: number | null = null;
      for (const r of ff.rows) {
        if (r.pressure != null && r.pressure > 1) {
          if (r.price_high <= mid) down = down == null ? r.price_high : Math.max(down, r.price_high);
          if (r.price_low >= mid && up == null) up = r.price_low;
        }
      }
      return json({ ...ff, first_pressure_above_1: { down, up },
        rows: ff.rows.filter((r) => r.forced > 0 || r.absorbing > 0 || r.liq > 0 || r.book > 0) });
    });

  server.registerTool('get_liquidity_map_health',
    {
      description: 'Freshness and accuracy of the bracket/liquidation map source: loaded snapshot block, age, fills applied live, legs removed live, and the latest liquidation self-check (our liq price vs HL\'s liquidationPx on a random sample of cross and isolated positions). Use before trusting levels on a thin market.',
      inputSchema: {},
    },
    async () => json(await fetchTrackerHealth()));

  server.registerTool('get_liquidity_map_accuracy',
    {
      description: 'Replay-harness report for a market: for past snapshots, the forced flow the map predicted per price bucket versus the trigger fills and liquidations that actually printed when price crossed those buckets (from the node\'s fills stream). Returns recall (share of realized forced volume that sat in predicted buckets) and hit rate per crossed bucket. 404 if the harness has not run for the coin.',
      inputSchema: { coin: z.string().describe('e.g. "BTC"') },
    },
    async ({ coin }) => json(await fetchReplay(coin)));

  server.registerTool('get_chart_image',
    { description: 'The latest chart screenshot (with drawings) the user exported from slushy, returned as an image for visual analysis. Errors if none has been uploaded yet.' },
    async () => {
      const c = getChart(wallet);
      if (!c) return { isError: true, content: [{ type: 'text' as const, text: 'No chart image pushed yet — use the brain button in slushy first.' }] };
      // Triple-shape image content so every known MCP-image consumer can pick
      // the field it understands:
      //   - data + mimeType : the MCP spec shape (what Claude / Gemini read).
      //   - image (data URL): the openai-agents-js native shape — its
      //     normalizeStructuredToolOutput parses value.image FIRST, then falls
      //     back to value.data + value.mimeType. The hosted Responses-API MCP
      //     connector silently drops the spec shape (documented bug:
      //     openai/codex#4819 + multiple community reports), so giving it a
      //     pre-baked data URL in the field name it natively understands is
      //     the only known workaround that doesn't require ChatGPT-side fixes.
      const b64 = c.data.toString('base64');
      return { content: [{
        type: 'image' as const,
        image: `data:${c.mimeType};base64,${b64}`,
        data: b64,
        mimeType: c.mimeType,
      }] };
    });

  server.registerTool('get_chart_drawings',
    { description: 'The chart drawings (trendlines, annotations, etc.) the user pushed from slushy, as JSON. Errors if none pushed yet.' },
    async () => {
      const d = getDrawings(wallet);
      if (!d) return { isError: true, content: [{ type: 'text' as const, text: 'No drawings pushed yet — use the brain button in slushy first.' }] };
      return json(d.data);
    });

  server.registerTool('add_chart_drawing',
    {
      description: "Add an AI-authored drawing to the user's chart (trend-line, horizontal-line, fib-retracement, or text). Stored server-side; the slushy chart polls GET /agent-drawings and renders ONLY the drawings whose `coin` matches the market the user is viewing. anchors are {time: unix SECONDS, price}.",
      inputSchema: {
        coin: z.string().describe('the market this drawing belongs to (e.g. BTC, XRP, xyz:CRWV) — it only renders on that chart'),
        type: z.enum(['trend-line', 'horizontal-line', 'fib-retracement', 'text']),
        anchors: z.array(z.object({ time: z.number(), price: z.number() })).min(1),
        color: z.string().optional().describe('hex, e.g. #22d3ee'),
        label: z.string().optional().describe('text for type=text, or a label'),
      },
    },
    async ({ coin, type, anchors, color, label }) => {
      const c = color ?? '#22d3ee';
      // The chart hydrates drawings via the plugin's fromJSON, which reads ONLY
      // { id, type, anchors, style, options } (SerializedDrawing). The prior
      // shape broke text two ways: (1) the plugin's freeform-text tool is
      // 'text-annotation', not 'text'; (2) the string must live in options.text
      // — a top-level `text` field is dropped by fromJSON, so the annotation
      // hydrated empty and rendered invisible. Map + relocate here. (Text glyph
      // color comes from style.lineColor; TextAnnotationOptions has no color.)
      const pluginType = type === 'text' ? 'text-annotation' : type;
      const options: Record<string, unknown> = { visible: true, locked: false, zIndex: 0 };
      if (pluginType === 'text-annotation') {
        options.text = label ?? '';
        options.backgroundColor = 'transparent';
        options.borderColor = 'transparent';
      }
      const drawing = {
        // `ai-` id namespace: the slushy chart renders these but EXCLUDES
        // them from the user's saved snapshot (isAutoOverlayId). Stable id so
        // re-polls replace rather than duplicate. `coin` scopes it to one market.
        id: `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        coin,
        type: pluginType, anchors,
        // Text annotations get NO fill box (fully transparent) so the glyph
        // sits directly on the chart; lines/fibs keep the faint fill.
        style: pluginType === 'text-annotation'
          ? { lineColor: c, lineWidth: 1, lineDash: [], fillColor: 'rgba(0,0,0,0)', fillOpacity: 0, showLabels: true, labelFont: '12px sans-serif', labelColor: c }
          : { lineColor: c, lineWidth: 2, lineDash: [], fillColor: c + '33', fillOpacity: 0.1, showLabels: true, labelFont: '12px sans-serif', labelColor: c },
        options,
        ...(label ? { text: label } : {}),
      };
      return json({ ok: true, totalAgentDrawings: addAgentDrawing(wallet, drawing) });
    });

  server.registerTool('draw_position_bracket',
    {
      description: "Draw a long/short POSITION BRACKET (entry + take-profit + stop-loss) on the user's chart for visual review — the same Long/Short Bracket tool the user has in the chart toolbar. The user can drag it to fine-tune, then place the order themselves from the trade panel. This does NOT place an order. Renders ONLY on the chart for `coin` the user is currently viewing. Prices are absolute decimals — quote the live price (get_all_mids / get_l2_book) before choosing levels. To replace an existing bracket, clear_chart_drawings first.",
      inputSchema: {
        coin: z.string().describe('market the bracket belongs to (e.g. BTC, HYPE, xyz:CRWV) — it only renders on that chart'),
        side: z.enum(['long', 'short']),
        entryPx: z.number().positive().describe('entry / limit price'),
        takeProfitPx: z.number().positive().optional().describe('take-profit price (above entry for long, below for short)'),
        stopLossPx: z.number().positive().optional().describe('stop-loss price (below entry for long, above for short)'),
        quantity: z.number().positive().optional().describe('position size in base units, for the R:R / PnL readout (default 1)'),
        time: z.number().int().optional().describe('entry time as the box left edge, unix SECONDS (default: now)'),
        color: z.string().optional().describe('hex line color (default: green for long, red for short)'),
      },
    },
    async ({ coin, side, entryPx, takeProfitPx, stopLossPx, quantity, time, color }) => {
      if (takeProfitPx === undefined && stopLossPx === undefined) {
        return fail('Provide at least one of takeProfitPx or stopLossPx to draw a bracket.');
      }
      const drawing = {
        // `ai-` namespace: rendered on the chart, excluded from the user's
        // saved snapshot. The slushy chart builds a draggable
        // LongPosition/ShortPosition from these fields via the plugin's class
        // factory — NOT the generic anchor/fromJSON path, which doesn't
        // round-trip the bracket's position options.
        id: `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        coin,
        type: side === 'long' ? 'long-position' : 'short-position',
        entryPx,
        takeProfitPx: takeProfitPx ?? null,
        stopLossPx: stopLossPx ?? null,
        quantity: quantity ?? 1,
        time: time ?? null,
        color: color ?? (side === 'long' ? '#26a69a' : '#ef5350'),
      };
      return json({ ok: true, totalAgentDrawings: addAgentDrawing(wallet, drawing) });
    });

  server.registerTool('clear_chart_drawings',
    {
      description: "Clear AI-authored drawings for this wallet (the agent-drawings buffer the slushy chart renders). Set includeUserDrawings=true to ALSO clear the user's own chart drawings (destructive — only on explicit request).",
      inputSchema: { includeUserDrawings: z.boolean().optional() },
    },
    async ({ includeUserDrawings }) => json({
      ok: true,
      clearedAgentDrawings: clearAgentDrawings(wallet),
      clearedUserDrawings: includeUserDrawings ? (bumpClearUserDrawings(wallet), true) : false,
    }));

  // ── trading (write) ──────────────────────────────────────────────────────
  server.registerTool('place_order',
    {
      description: 'Place a perp order. Limit by default; tif=Ioc for market-like. Pass takeProfitPx and/or stopLossPx to submit a LINKED OCO BRACKET (entry + TP + SL as one normalTpsl group) exactly like the slushy trading panel — HyPaper wires the OCO so the surviving leg auto-cancels when one fills, and cascades on entry cancel. Or pass `trigger` for a standalone stop/TP order.',
      inputSchema: {
        coin: z.string().describe('e.g. BTC'),
        isBuy: z.boolean(),
        size: z.string().describe('base-asset size, decimal string'),
        price: z.string().describe('entry/limit price (for a market entry use tif=Ioc with a crossing price)'),
        tif: z.enum(['Gtc', 'Ioc', 'Alo']).optional().describe('default Gtc'),
        reduceOnly: z.boolean().optional(),
        takeProfitPx: z.string().optional().describe('TP trigger price → adds a reduceOnly OCO take-profit child'),
        stopLossPx: z.string().optional().describe('SL trigger price → adds a reduceOnly OCO stop-loss child'),
        trigger: z.object({
          triggerPx: z.string(), isMarket: z.boolean(), tpsl: z.enum(['tp', 'sl']),
        }).optional().describe('standalone trigger order; ignored when takeProfitPx/stopLossPx are given'),
        leverage: z.number().int().min(1).max(200).optional().describe('set leverage for this coin before placing (avoids defaulting to the account max). cross unless cross=false'),
        cross: z.boolean().optional().describe('margin mode for the leverage set; default true (cross)'),
      },
    },
    async ({ coin, isBuy, size, price, tif, reduceOnly, takeProfitPx, stopLossPx, trigger, leverage, cross }) => {
      const a = await resolveAsset(coin);
      // Snap price + size to the asset's tick/lot grid (HL rejects malformed
      // precision). The agent passes human numbers; we canonicalize them.
      const sd = await getSzDecimals(coin);
      const p = priceToWire(Number(price), sd);
      const s = sizeToWire(Number(size), sd);
      // Collect the operation's action(s): optional leverage set, then the
      // order (bracket or single). submit() executes (paper) or queues one
      // pending entry for the user to confirm (live).
      const actions: object[] = [];
      if (leverage) actions.push({ type: 'updateLeverage', asset: a, isCross: cross ?? true, leverage });
      const lev = leverage ? ` (${leverage}x)` : '';
      let summary: string;

      // OCO bracket — entry + opposite-side reduceOnly isMarket TP/SL trigger
      // children, grouping normalTpsl. HyPaper links them so one fill cancels
      // the sibling.
      if (takeProfitPx || stopLossPx) {
        const entry = { a, b: isBuy, p, s, r: reduceOnly ?? false, t: { limit: { tif: tif ?? 'Gtc' } } };
        const orders: object[] = [entry];
        if (takeProfitPx) { const tp = priceToWire(Number(takeProfitPx), sd); orders.push({ a, b: !isBuy, p: tp, s, r: true, t: { trigger: { triggerPx: tp, isMarket: true, tpsl: 'tp' } } }); }
        if (stopLossPx) { const sl = priceToWire(Number(stopLossPx), sd); orders.push({ a, b: !isBuy, p: sl, s, r: true, t: { trigger: { triggerPx: sl, isMarket: true, tpsl: 'sl' } } }); }
        // Canonical HL field order {type, orders, grouping} — HL re-hashes in
        // struct order for signature recovery (see hlClient.submitRawAction).
        actions.push({ type: 'order', orders, grouping: 'normalTpsl' });
        summary = `${isBuy ? 'Buy' : 'Sell'} ${s} ${coin} @ ${p} + TP/SL bracket${lev}`;
      } else {
        const t = trigger
          ? { trigger: { triggerPx: priceToWire(Number(trigger.triggerPx), sd), isMarket: trigger.isMarket, tpsl: trigger.tpsl } }
          : { limit: { tif: tif ?? 'Gtc' } };
        actions.push({ type: 'order', orders: [{ a, b: isBuy, p, s, r: reduceOnly ?? false, t }], grouping: 'na' });
        summary = `${isBuy ? 'Buy' : 'Sell'} ${s} ${coin} @ ${p}${trigger ? ` (${trigger.tpsl} trigger)` : ` ${tif ?? 'Gtc'}`}${lev}`;
      }

      const q = queueLive(summary, ...actions);
      if (q) return json(q);
      // PAPER: set leverage (if any) then place the order; return the ORDER
      // result (the last action) — identical to the original tool.
      let result: unknown;
      for (const action of actions) result = await rawExchange(wallet, action);
      return json(result);
    });

  server.registerTool('modify_order',
    {
      description: 'Modify a resting order (atomic cancel-and-replace) by oid — e.g. move a limit or a stop. Provide the full new order params. NOTE: replaces as a single order, so it does NOT preserve an OCO bracket link; to re-set a position bracket use modify_bracket.',
      inputSchema: {
        coin: z.string(), oid: z.number().int(),
        isBuy: z.boolean(), size: z.string(), price: z.string(),
        tif: z.enum(['Gtc', 'Ioc', 'Alo']).optional(),
        reduceOnly: z.boolean().optional(),
        trigger: z.object({ triggerPx: z.string(), isMarket: z.boolean(), tpsl: z.enum(['tp', 'sl']) }).optional(),
      },
    },
    async ({ coin, oid, isBuy, size, price, tif, reduceOnly, trigger }) => {
      const a = await resolveAsset(coin);
      const sd = await getSzDecimals(coin);
      const p = priceToWire(Number(price), sd);
      const s = sizeToWire(Number(size), sd);
      const t = trigger
        ? { trigger: { triggerPx: priceToWire(Number(trigger.triggerPx), sd), isMarket: trigger.isMarket, tpsl: trigger.tpsl } }
        : { limit: { tif: tif ?? 'Gtc' } };
      const order = { a, b: isBuy, p, s, r: reduceOnly ?? false, t };
      void a; // asset resolved for validation/symmetry; modify keys off oid
      return json(await submit(`Modify order ${oid}: ${isBuy ? 'buy' : 'sell'} ${s} ${coin} @ ${p}`, { type: 'modify', oid, order }));
    });

  server.registerTool('modify_bracket',
    {
      description: "Adjust the TP and/or SL on your OPEN position for `coin` to new prices — modifying the existing trigger legs IN PLACE (single `modify` per leg, exactly like dragging the TP/SL line on the slushy chart). Adds a leg if that side has none. Pass takeProfitPx and/or stopLossPx.",
      inputSchema: {
        coin: z.string(),
        takeProfitPx: z.string().optional(),
        stopLossPx: z.string().optional(),
      },
    },
    async ({ coin, takeProfitPx, stopLossPx }) => {
      if (!takeProfitPx && !stopLossPx) return fail('Provide takeProfitPx and/or stopLossPx.');
      const a = await resolveAsset(coin);
      const sd = await getSzDecimals(coin);

      // Sub-DEX coins look like "xyz:CRWV". Without `dex` scoping, the chs +
      // openOrders reads return native only and the tool would error
      // "No open xyz:CRWV position to bracket." even when the position is
      // resting on the xyz subaccount.
      const dex = coin.includes(':') ? coin.split(':', 1)[0] : '';
      const dexScope = dex ? { dex } : {};

      const state = await info({ type: 'clearinghouseState', user: wallet, ...dexScope }) as
        { assetPositions: Array<{ position: { coin: string; szi: string } }> };
      const pos = state.assetPositions.find((p) => p.position.coin === coin)?.position;
      if (!pos || Number(pos.szi) === 0) return fail(`No open ${coin} position to bracket.`);
      const size = sizeToWire(Math.abs(Number(pos.szi)), sd);
      const closeIsBuy = Number(pos.szi) < 0; // closing side is opposite the position

      // Existing reduceOnly trigger legs for this coin, classified by HL's
      // orderType string ("Take Profit Market" / "Stop Market").
      const open = await info({ type: 'frontendOpenOrders', user: wallet, ...dexScope }) as
        Array<{ coin: string; oid: number; isTrigger: boolean; reduceOnly: boolean; orderType: string }>;
      const legs = open.filter((o) => o.coin === coin && o.isTrigger && o.reduceOnly);
      const tpLeg = legs.find((o) => /take profit/i.test(o.orderType));
      const slLeg = legs.find((o) => /stop/i.test(o.orderType));

      // Modify the leg IN PLACE if it exists (preserves its place in the
      // bracket — same as the chart's drag/pencil); otherwise add it.
      const legAction = (rawPx: string, tpsl: 'tp' | 'sl', existingOid?: number) => {
        const px = priceToWire(Number(rawPx), sd);
        const order = { a, b: closeIsBuy, p: px, s: size, r: true, t: { trigger: { triggerPx: px, isMarket: true, tpsl } } };
        return existingOid !== undefined
          ? { type: 'modify', oid: existingOid, order }
          : { type: 'order', orders: [order], grouping: 'na' };
      };

      const tpAction = takeProfitPx ? legAction(takeProfitPx, 'tp', tpLeg?.oid) : null;
      const slAction = stopLossPx ? legAction(stopLossPx, 'sl', slLeg?.oid) : null;
      const parts: string[] = [];
      if (takeProfitPx) parts.push(`TP ${takeProfitPx}${tpLeg ? '' : ' (new)'}`);
      if (stopLossPx) parts.push(`SL ${stopLossPx}${slLeg ? '' : ' (new)'}`);
      const q = queueLive(`${coin} bracket — ${parts.join(', ')}`, ...([tpAction, slAction].filter((x) => x !== null) as object[]));
      if (q) return json(q);
      // PAPER: original labeled shape.
      const result: Record<string, unknown> = {};
      if (tpAction) result.takeProfit = { action: tpLeg ? `modified oid ${tpLeg.oid}` : 'added', resp: await rawExchange(wallet, tpAction) };
      if (slAction) result.stopLoss = { action: slLeg ? `modified oid ${slLeg.oid}` : 'added', resp: await rawExchange(wallet, slAction) };
      return json(result);
    });

  server.registerTool('cancel_order',
    { description: 'Cancel one resting order by oid.', inputSchema: { coin: z.string(), oid: z.number().int() } },
    async ({ coin, oid }) => {
      const a = await resolveAsset(coin);
      return json(await submit(`Cancel order ${oid} (${coin})`, { type: 'cancel', cancels: [{ a, o: oid }] }));
    });

  server.registerTool('cancel_by_cloid',
    { description: 'Cancel an order by its client order id (cloid, 0x-prefixed 16-byte hex).', inputSchema: { coin: z.string(), cloid: z.string() } },
    async ({ coin, cloid }) => {
      const asset = await resolveAsset(coin);
      return json(await submit(`Cancel ${coin} order cloid ${cloid}`, { type: 'cancelByCloid', cancels: [{ asset, cloid }] }));
    });

  // ── stubs: wired to the real HL actions, but HyPaper doesn't implement them
  server.registerTool('update_isolated_margin',
    {
      description: 'Add/remove isolated margin on a coin. ntli = USD in 6-dp units (1000000 = $1); + adds, − removes. Position state updates immediately; liq price is recomputed on the next account read.',
      inputSchema: { coin: z.string(), isBuy: z.boolean(), ntli: z.number().int() },
    },
    async ({ coin, isBuy, ntli }) => {
      const asset = await resolveAsset(coin);
      return json(await submit(`${isBuy ? 'Add' : 'Remove'} ${coin} isolated margin (${ntli / 1e6} USD)`, { type: 'updateIsolatedMargin', asset, isBuy, ntli }));
    });

  server.registerTool('top_up_isolated_only_margin',
    {
      description: 'Add margin to an isolated position with NO withdrawal path (locked collateral). Like update_isolated_margin but the deposit can never be removed. ntli = USD in 6-dp units (1000000 = $1).',
      inputSchema: { coin: z.string(), ntli: z.number().int().positive() },
    },
    async ({ coin, ntli }) => {
      const asset = await resolveAsset(coin);
      return json(await submit(`Lock ${ntli / 1e6} USD into ${coin} isolated margin (no-withdraw)`, { type: 'topUpIsolatedOnlyMargin', asset, ntli }));
    });

  server.registerTool('schedule_cancel',
    {
      description: "Dead-man's switch: cancel all open orders at `time` (unix ms) unless refreshed before the deadline. Omit time to clear an existing schedule. Minimum 5 s in the future; finer values are rejected.",
      inputSchema: { time: z.number().int().optional() },
    },
    async ({ time }) => json(await submit(
      time !== undefined ? `Schedule cancel-all at ${time}` : 'Clear scheduled cancel-all',
      time !== undefined ? { type: 'scheduleCancel', time } : { type: 'scheduleCancel' })));

  server.registerTool('reserve_request_weight',
    {
      description: 'Pre-pay HL request-rate-limit weight before a burst (e.g. cancelling and re-placing a grid). Real HL deducts from the per-second budget; in paper mode this is a no-op acknowledgement so callers can wire the same code path against both backends.',
      inputSchema: { weight: z.number().int().positive() },
    },
    async ({ weight }) => json(await submit(`Reserve ${weight} request weight`, { type: 'reserveRequestWeight', weight })));

  server.registerTool('noop',
    {
      description: 'Explicit do-nothing action. Useful as a keepalive or to advance the rate-limit/nonce clock without trading.',
    },
    async () => json(await submit('Noop', { type: 'noop' })));

  server.registerTool('cancel_all_orders',
    {
      description: 'Cancel all of your resting open orders. By default sweeps native + every builder sub-DEX (xyz, flx, …). Pass `dex` to scope the sweep to one specific sub-DEX, or `dex: ""` to limit to native only.',
      inputSchema: { dex: z.string().optional().describe('omit to sweep ALL dexes; "" for native-only; "xyz" etc. for a single sub-DEX') },
    },
    async ({ dex }) => {
      // Build the list of dex scopes to sweep. Each sub-DEX is its own
      // subaccount, so openOrders without dex returns ONLY native — without
      // this loop "cancel all" would silently leave sub-DEX orders resting.
      const scopes: string[] = [];
      if (dex === undefined) {
        // No arg → sweep everything. Start with native, then enumerate dexes.
        scopes.push('');
        try {
          const dexs = await info({ type: 'perpDexs' }) as Array<{ name?: string } | null>;
          for (const d of dexs) if (d?.name) scopes.push(d.name);
        } catch { /* perpDexs unavailable → just sweep native */ }
      } else {
        scopes.push(dex);
      }

      const cancels: Array<{ a: number; o: number }> = [];
      for (const scope of scopes) {
        const open = await info({ type: 'frontendOpenOrders', user: wallet, ...(scope ? { dex: scope } : {}) }) as
          Array<{ coin: string; oid: number }>;
        if (!Array.isArray(open)) continue;
        for (const o of open) cancels.push({ a: await resolveAsset(o.coin), o: o.oid });
      }
      if (cancels.length === 0) return json({ cancelled: 0 });
      return json(await submit(`Cancel all ${cancels.length} open orders`, { type: 'cancel', cancels }));
    });

  server.registerTool('set_leverage',
    {
      description: 'Set leverage + margin mode for a coin.',
      inputSchema: { coin: z.string(), leverage: z.number().int().min(1).max(200), cross: z.boolean().optional().describe('default true (cross)') },
    },
    async ({ coin, leverage, cross }) => {
      const asset = await resolveAsset(coin);
      return json(await submit(`Set ${coin} leverage ${leverage}x ${cross ?? true ? 'cross' : 'isolated'}`, { type: 'updateLeverage', asset, isCross: cross ?? true, leverage }));
    });

  server.registerTool('close_position',
    {
      description: 'Market-close your open position for `coin` (reduceOnly IOC across the book). Optionally close part of it with `size`.',
      inputSchema: { coin: z.string(), size: z.string().optional().describe('partial close size; default = full position') },
    },
    async ({ coin, size }) => {
      const a = await resolveAsset(coin);
      const sd = await getSzDecimals(coin);
      const state = await info({ type: 'clearinghouseState', user: wallet }) as
        { assetPositions: Array<{ position: { coin: string; szi: string } }> };
      const pos = state.assetPositions.find((p) => p.position.coin === coin)?.position;
      if (!pos || Number(pos.szi) === 0) return fail(`No open ${coin} position to close.`);
      const szi = Number(pos.szi);
      const closeIsBuy = szi < 0;                 // buy to close a short, sell to close a long
      const closeSz = size ? sizeToWire(Number(size), sd) : sizeToWire(Math.abs(szi), sd);

      // Cancel the position's protective bracket first — otherwise the TP/SL
      // triggers linger as dangling reduceOnly orders after we flatten.
      const open = await info({ type: 'frontendOpenOrders', user: wallet }) as
        Array<{ coin: string; oid: number; isTrigger: boolean; reduceOnly: boolean }>;
      const triggers = open.filter((o) => o.coin === coin && o.isTrigger && o.reduceOnly);

      const mid = Number((await info({ type: 'allMids' }))[coin] ?? 0);
      // IOC across the book: cross aggressively in the close direction.
      const px = priceToWire(closeIsBuy ? mid * 1.05 : mid * 0.95, sd);
      const cancelAction = triggers.length ? { type: 'cancel', cancels: triggers.map((o) => ({ a, o: o.oid })) } : null;
      const closeAction = { type: 'order', orders: [{ a, b: closeIsBuy, p: px, s: closeSz, r: true, t: { limit: { tif: 'Ioc' } } }], grouping: 'na' };
      const q = queueLive(`Close ${closeSz} ${coin}${triggers.length ? ` (+ cancel ${triggers.length} bracket leg(s))` : ''}`, ...([cancelAction, closeAction].filter((x) => x !== null) as object[]));
      if (q) return json(q);
      // PAPER: cancel the bracket first, then flatten — original shape.
      if (cancelAction) await rawExchange(wallet, cancelAction);
      const close = await rawExchange(wallet, closeAction);
      return json({ cancelledBracket: triggers.map((o) => o.oid), close });
    });

  server.registerTool('place_twap',
    {
      description: 'Open a TWAP order on `coin` — sliced over `minutes` (HL min 5). Buys/sells `size` total. reduceOnly to scale out of a position.',
      inputSchema: {
        coin: z.string(), isBuy: z.boolean(), size: z.string(),
        minutes: z.number().int().min(5), reduceOnly: z.boolean().optional(), randomize: z.boolean().optional(),
      },
    },
    async ({ coin, isBuy, size, minutes, reduceOnly, randomize }) => {
      const a = await resolveAsset(coin);
      const s = sizeToWire(Number(size), await getSzDecimals(coin));
      return json(await submit(`TWAP ${isBuy ? 'buy' : 'sell'} ${s} ${coin} over ${minutes}m`, { type: 'twapOrder', twap: { a, b: isBuy, s, r: reduceOnly ?? false, m: minutes, t: randomize ?? false } }));
    });

  server.registerTool('cancel_twap',
    { description: 'Cancel a running TWAP by twapId.', inputSchema: { coin: z.string(), twapId: z.number().int() } },
    async ({ coin, twapId }) => {
      const a = await resolveAsset(coin);
      return json(await submit(`Cancel ${coin} TWAP ${twapId}`, { type: 'twapCancel', a, t: twapId }));
    });

  // ── paper-only admin (no live equivalent — these mutate the paper account) ──
  server.registerTool('reset_account',
    { description: 'Wipe your paper positions/orders/fills and reset the balance to default.' },
    async () => mode === 'live' ? fail('reset_account is paper-only — it has no effect on a live Hyperliquid account.') : json(await hypaper.admin({ type: 'resetAccount', user: wallet })));

  server.registerTool('set_balance',
    { description: 'Set your paper account balance (USDC).', inputSchema: { balance: z.number().nonnegative() } },
    async ({ balance }) => mode === 'live' ? fail('set_balance is paper-only — you cannot set a live Hyperliquid balance.') : json(await hypaper.admin({ type: 'setBalance', user: wallet, balance })));

  const streams = attachStreams(server, wallet);
  return { server, streams };
}

export { fail };
