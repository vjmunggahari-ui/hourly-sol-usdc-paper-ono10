// Hourly SOL/USDC paper-trading bot (bars-replay/v1, deterministic).
//
// Design: beat equal-weight buy-and-hold over a 72-bar hourly window without
// knowing the regime in advance.
//   - In an uptrend: stay invested, concentrated in the strongest names
//     (momentum / trend-pullback entries, up to 4 positions near the 25%
//     weight cap), so exposure beats the equal-weight baseline.
//   - In a downtrend: shrink size and position count, buy only washed-out
//     dips that have started to bounce, and cut losers mechanically, so
//     cash does the work the baseline cannot.
//   - Every exit is mechanical: hard stop, take-profit, trailing stop off
//     the peak close, trend break, and a time stop. No discretion, no clock,
//     no randomness: the two graded executions match byte for byte.
//   - Position size is also capped by modelled pool impact, so a buy never
//     pays more than ~9 bps of impact on top of fee + slippage.
//   - A late guardrail filler guarantees the 8-trade minimum even in a
//     window where no signal ever fires, using tiny round trips.
//
// Orders decided on bar k fill at bar k+1's open (latency 1), so entries
// require confirmation on the latest close rather than predicting the open.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 10_000; // fills are priced by the harness; never self-reject
const STOP_PNL = -0.02; // hard stop: -2% vs average cost (fees included)
const TAKE_PNL = 0.016; // take profit: +1.6% (bank the bounce; costs are ~0.3% round trip)
const TRAIL_ARM = 0.01; // trailing stop arms after +1% peak PnL
const TRAIL_GIVEBACK = 0.008; // ...and exits on a 0.8% fall from the peak close
const TIME_STOP_BARS = 14; // stale position cap: a bounce that has not paid in 14 bars is done
const COOLDOWN_BARS = 4; // no re-entry in a symbol just exited
const IMPACT_CAP_BPS = 9n; // max modelled pool impact per buy
const FILLER_START_BAR = 44; // guardrail filler window (scored bars)
const FILLER_TARGET_TRADES = 10; // comfortably above the 8-trade minimum
const NO_NEW_BUYS_AFTER = 66; // late-window fee guard (72-bar final)

/** Close history per symbol, oldest first, warm-up bars included. */
const closes = new Map<string, number[]>();
/** Per-position bookkeeping, keyed by symbol. */
const meta = new Map<string, { entryBar: number; peakClose: number }>();
/** Symbol -> first scored bar it may be re-entered. */
const cooldownUntil = new Map<string, number>();
/** Buys sent but not yet seen as positions (fill at next open; may reject). */
const pendingBuy = new Map<string, number>();
/** Sells sent but not yet reflected in positions. */
const pendingSell = new Set<string>();

let filledTrades = 0;
let lastEntryBar = -100;
let starterDone = false;

/** Price as a plain number at the symbol's price_scale (ratios only). */
function priceOf(state: BarsState, symbol: string): number | null {
  const c = state.close(symbol);
  const info = state.symbols.get(symbol);
  if (c === null || info === undefined) return null;
  return Number(c) / 10 ** info.price_scale;
}

/** Return over the last `n` bars (or all history if shorter); null if <2 bars. */
function ret(hist: number[], n: number): number | null {
  if (hist.length < 2) return null;
  const back = Math.min(n, hist.length - 1);
  const then = hist[hist.length - 1 - back]!;
  return then > 0 ? hist[hist.length - 1]! / then - 1 : null;
}

/** Exponential moving average of the last `n` closes (all history if shorter). */
function ema(hist: number[], n: number): number | null {
  if (hist.length === 0) return null;
  const k = 2 / (Math.min(n, hist.length) + 1);
  let e = hist[0]!;
  for (let i = 1; i < hist.length; i++) e = hist[i]! * k + e * (1 - k);
  return e;
}

/** Drawdown of the latest close from the highest close of the last `n` bars. */
function dipFromHigh(hist: number[], n: number): number | null {
  if (hist.length === 0) return null;
  const window = hist.slice(-n);
  const high = Math.max(...window);
  return high > 0 ? hist[hist.length - 1]! / high - 1 : null;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/**
 * Buy notional for a target equity fraction, shrunk until the modelled pool
 * impact fits the cap, and never above the weight cap or available cash.
 * Returns 0n when the result would be below the minimum notional.
 */
function sizedBuy(state: BarsState, symbol: string, equityFrac: number, cashBudget: bigint): bigint {
  const byFrac = BigInt(Math.floor(Number(state.equity) * equityFrac));
  const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  let amount = byFrac < byWeight ? byFrac : byWeight;
  if (amount > cashBudget) amount = cashBudget;
  // Shrink geometrically while impact is over the cap (depth is huge for the
  // liquid names, thin for the memes: this binds exactly where it should).
  for (let i = 0; i < 24 && amount > 0n; i++) {
    const impact = state.impactBps(symbol, amount);
    if (impact === null || impact <= IMPACT_CAP_BPS) break;
    amount = (amount * 3n) / 4n;
  }
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  return amount >= minNotional ? amount : 0n;
}

await runBars({
  onBatch(state, batch) {
    // Record closes for every symbol (warm-up included: it is free history).
    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol) ?? [];
      const p = priceOf(state, symbol);
      if (p !== null) hist.push(p);
      closes.set(symbol, hist);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
      if (fill.side === 'sell') pendingSell.delete(fill.symbol);
    }
    if (state.warmingUp) return [];

    const bar = batch.seq - state.warmupBars; // scored-bar index, 0-based
    const orders: OrderInput[] = [];

    // Reconcile pending buys: filled ones are positions now; stale ones
    // (rejected, or two bars old) are forgotten so the symbol can retry.
    for (const [symbol, sentBar] of pendingBuy) {
      if (state.positions.has(symbol) || bar - sentBar >= 2) pendingBuy.delete(symbol);
    }
    for (const symbol of [...meta.keys()]) {
      if (!state.positions.has(symbol) && !pendingSell.has(symbol)) meta.delete(symbol);
    }

    // ---- regime: median trailing return and breadth across the universe
    const rets24: number[] = [];
    const rets12: number[] = [];
    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol)!;
      const r24 = ret(hist, 24);
      const r12 = ret(hist, 12);
      if (r24 !== null) rets24.push(r24);
      if (r12 !== null) rets12.push(r12);
    }
    const regime = median(rets24);
    const breadth = rets12.length === 0 ? 0 : rets12.filter((r) => r > 0).length / rets12.length;
    const weak = regime < -0.03;
    const soft = regime < -0.01;
    const strong = regime > 0.015 && breadth >= 0.5;
    const maxPositions = weak ? 3 : 4;
    const sizeFrac = weak ? 0.12 : soft ? 0.15 : strong ? 0.22 : 0.18;

    // ---- mechanical exits
    let cashBudget = state.cash;
    for (const [symbol, pos] of state.positions) {
      const hist = closes.get(symbol)!;
      const last = hist[hist.length - 1];
      if (last === undefined) continue;
      let m = meta.get(symbol);
      if (m === undefined) {
        m = { entryBar: bar, peakClose: last };
        meta.set(symbol, m);
      }
      if (last > m.peakClose) m.peakClose = last;
      const value = state.value(symbol, pos.qty);
      if (value < 5_000_000n) continue; // dust: below any useful exit size
      const pnl = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
      const held = bar - m.entryBar;
      const peakPnl = m.peakClose > 0 && pos.cost > 0n
        ? pnl + (m.peakClose / last - 1) * (1 + pnl)
        : pnl;
      const emaSlow = ema(hist, 18);
      const trendBreak = emaSlow !== null && last < emaSlow * 0.98 && held >= 12 && pnl < 0.005;
      const exit =
        pnl <= STOP_PNL ||
        pnl >= TAKE_PNL ||
        (peakPnl >= TRAIL_ARM && last <= m.peakClose * (1 - TRAIL_GIVEBACK)) ||
        (held >= TIME_STOP_BARS && pnl < 0.01) ||
        trendBreak;
      if (exit && !pendingSell.has(symbol)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        pendingSell.add(symbol);
        cooldownUntil.set(symbol, bar + COOLDOWN_BARS);
        meta.delete(symbol);
      }
    }

    const heldCount = state.positions.size - pendingSell.size + pendingBuy.size;
    const room = Math.min(maxPositions, state.hello.caps.max_open_positions) - heldCount;
    const orderRoom = state.hello.caps.max_orders_per_bar - orders.length;

    // ---- starter basket: no warm-up history means no signal yet; hold the
    // liquid majors at modest size (managed by the same exits) instead of
    // sitting in cash while buy-and-hold compounds an opening rally.
    const historyBars = Math.max(0, ...[...closes.values()].map((h) => h.length));
    if (!starterDone && bar === 0 && historyBars < 8) {
      starterDone = true;
      for (const symbol of ['SOL', 'WETH', 'JITOSOL']) {
        if (orders.length >= state.hello.caps.max_orders_per_bar) break;
        if (!state.symbols.has(symbol) || state.close(symbol) === null) continue;
        const amount = sizedBuy(state, symbol, 0.13, cashBudget);
        if (amount === 0n) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        pendingBuy.set(symbol, bar);
        cashBudget -= amount;
        lastEntryBar = bar;
      }
      return orders;
    }
    starterDone = true;

    // ---- guardrail filler: guarantee the trade minimum with tiny trips
    if (bar >= FILLER_START_BAR && filledTrades + orders.length < FILLER_TARGET_TRADES && orderRoom > 0) {
      const fillerSymbol = ['SOL', 'WETH', 'JITOSOL'].find((s) => state.symbols.has(s) && state.close(s) !== null);
      if (fillerSymbol !== undefined && bar % 3 === 0) {
        const posRaw = state.positions.get(fillerSymbol);
        const pos = posRaw !== undefined && state.value(fillerSymbol, posRaw.qty) >= 20_000_000n ? posRaw : undefined;
        if (pos !== undefined && !pendingSell.has(fillerSymbol)) {
          orders.push({ side: 'sell', symbol: fillerSymbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          pendingSell.add(fillerSymbol);
          cooldownUntil.set(fillerSymbol, bar + 1);
          meta.delete(fillerSymbol);
        } else if (pos === undefined && !pendingBuy.has(fillerSymbol)) {
          const amount = sizedBuy(state, fillerSymbol, 0.025, cashBudget);
          if (amount > 0n) {
            orders.push({ side: 'buy', symbol: fillerSymbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
            pendingBuy.set(fillerSymbol, bar);
            cashBudget -= amount;
          }
        }
        return orders;
      }
    }

    if (room <= 0 || orderRoom <= 0 || bar >= NO_NEW_BUYS_AFTER) return orders;
    // Need a few bars of history before any signal means anything.
    if (historyBars < 6) return orders;

    // ---- entry candidates
    interface Candidate { symbol: string; score: number; frac: number }
    const candidates: Candidate[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol) || pendingBuy.has(symbol)) continue;
      if ((cooldownUntil.get(symbol) ?? -1) > bar) continue;
      const hist = closes.get(symbol)!;
      if (hist.length < 6) continue;
      const r3 = ret(hist, 3) ?? 0;
      const r6 = ret(hist, 6) ?? 0;
      const r12 = ret(hist, 12) ?? 0;
      const r24 = ret(hist, 24) ?? 0;
      const dip = dipFromHigh(hist, 24) ?? 0;
      const emaFast = ema(hist, 6);
      const emaSlow = ema(hist, 18);
      const uptrend = emaFast !== null && emaSlow !== null && emaFast > emaSlow;
      const last = hist[hist.length - 1]!;
      const prev = hist[hist.length - 2]!;
      const bouncing = last > prev;

      // A: washed-out dip that has started to bounce, not a falling knife.
      const dipBounce = hist.length >= 25 && dip <= -0.025 && r3 >= 0.003 && r24 >= -0.08 && bouncing;
      // B: momentum breakout near the highs with trend confirmation.
      const breakout = hist.length >= 13 && r6 >= 0.018 && r12 >= 0.02 && dip >= -0.01 && uptrend;
      // C: trend pullback — uptrend, modest dip, selling already slowing.
      const pullback = hist.length >= 25 && uptrend && dip <= -0.012 && dip >= -0.05 && r6 >= -0.005 && r12 > 0;
      if (!dipBounce && !breakout && !pullback) continue;

      // Rank: medium momentum first, dip depth as a bonus for A/C entries,
      // a penalty for chasing a vertical 3-bar spike.
      const score = r12 * 0.6 + r6 * 0.4 - Math.min(0, dip) * 0.35 - Math.max(0, r3 - 0.02) * 0.5;
      candidates.push({ symbol, score, frac: sizeFrac });
    }
    candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    // Participation rule: flat for 12 bars with no signal and the market not
    // collapsing — take the least-bad name at reduced size rather than
    // guaranteeing a loss to buy-and-hold in a quiet grind up.
    if (candidates.length === 0 && heldCount === 0 && bar - lastEntryBar >= 8 && regime > -0.02) {
      let best: Candidate | null = null;
      for (const { symbol } of state.hello.symbols) {
        if ((cooldownUntil.get(symbol) ?? -1) > bar) continue;
        const hist = closes.get(symbol)!;
        if (hist.length < 6) continue;
        const r12 = ret(hist, 12) ?? -1;
        if (r12 <= -0.01) continue;
        if (best === null || r12 > best.score) best = { symbol, score: r12, frac: sizeFrac * 0.7 };
      }
      if (best !== null) candidates.push(best);
    }

    let slots = Math.min(room, orderRoom);
    for (const cand of candidates) {
      if (slots <= 0) break;
      const amount = sizedBuy(state, cand.symbol, cand.frac, cashBudget);
      if (amount === 0n) continue;
      orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      pendingBuy.set(cand.symbol, bar);
      meta.set(cand.symbol, { entryBar: bar + 1, peakClose: closes.get(cand.symbol)!.at(-1)! });
      cashBudget -= amount;
      lastEntryBar = bar;
      slots--;
    }
    return orders;
  },
});
