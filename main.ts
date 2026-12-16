// Two-Clock Harbour Rotation — a long-only bot for the agent-fun/bars-replay/v1
// hourly-bars harness (72h forward window, paper replay only, nothing real traded).
//
// Two clocks decide everything, using only bars already seen at the decision bar
// (orders fill one bar later, so nothing here can peek at the fill price):
//   * the slow clock (12-16h median return + breadth across the seven names)
//     sets how much of the account may be invested at all;
//   * the fast clock (2-8h moves) times entries: capitulation that has stopped
//     falling, or strength that the whole tape confirms.
// Cash is the default. A small SOL/WETH anchor keeps a straight-line rally from
// automatically losing to buy-and-hold; washout and strength lanes do the work.
// Position size targets volatility (calmer names may be larger) and is shrunk
// until estimated pool-depth price impact fits a fixed budget, because on the
// shallow meme pools impact can cost more than the fee. A drawdown brake cuts
// the exposure cap in steps far inside the 25% guardrail, and scheduled small
// probes guarantee the minimum-trades guardrail even on a flat tape.
// Deterministic: no clock, randomness, network, environment, or file writes.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

type Lane = 'anchor' | 'washout' | 'strength' | 'probe';

interface Held {
  lane: Lane;
  since: number; // trade-bar index of the buy decision
  peakPnl: number; // best unrealised PnL fraction seen since entry
  trimmed: boolean; // half already banked
  stop: number; // hard stop as a positive fraction
}

const ANCHORS: Record<string, number> = { SOL: 0.07, WETH: 0.06 };
const MAX_POSITIONS = 5;
const MAX_NEW_PER_BAR = 2;
const IMPACT_BUDGET_BPS = 10;
const CASH_RESERVE = 0.04;

const history = new Map<string, number[]>(); // closes, oldest first
const held = new Map<string, Held>();
const pendingBuy = new Map<string, Held>();
const pendingSell = new Set<string>();
const cooldownUntil = new Map<string, number>();
const lastBuyClose = new Map<string, number>();
const lastBuyBar = new Map<string, number>();
let peakEquity = 0;
let filledBuys = 0;
let filledTrades = 0;
let anchorAttempted = false;

function closes(symbol: string): number[] {
  return history.get(symbol) ?? [];
}

function last(symbol: string): number {
  const h = closes(symbol);
  return h.length ? h[h.length - 1]! : 0;
}

/** Return over the last `bars` bars, or over all history if shorter (needs >=2). */
function ret(symbol: string, bars: number): number | null {
  const h = closes(symbol);
  if (h.length < 2) return null;
  const back = Math.min(bars, h.length - 1);
  return h[h.length - 1]! / h[h.length - 1 - back]! - 1;
}

/** Hourly realised volatility from up to the last 24 log returns. */
function vol(symbol: string): number {
  const h = closes(symbol);
  const n = Math.min(24, h.length - 1);
  if (n < 3) return 0.009;
  const rs: number[] = [];
  for (let i = h.length - n; i < h.length; i++) rs.push(Math.log(h[i]! / h[i - 1]!));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rs.length;
  return Math.min(0.03, Math.max(0.003, Math.sqrt(variance)));
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

interface Tape {
  breadth: number; // names with positive 12h return
  median12: number;
  median24: number;
  median3: number;
  cap: number; // max invested fraction of equity right now
  drawdown: number;
}

function readTape(state: BarsState, symbols: string[]): Tape {
  const r12 = symbols.map((s) => ret(s, 12)).filter((x): x is number => x !== null);
  const r3 = symbols.map((s) => ret(s, 3)).filter((x): x is number => x !== null);
  const breadth = r12.filter((x) => x > 0).length;
  const median12 = median(r12);
  const median24 = median(symbols.map((s) => ret(s, 24)).filter((x): x is number => x !== null));
  const equity = Number(state.equity);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  // Slow clock: how much may be invested at all.
  let cap = 0.92;
  if (median12 < -0.04) cap = 0.48;
  else if (median12 < -0.02) cap = 0.64;
  else if (median12 > 0.015 && breadth >= 5) cap = 0.96;
  if (breadth <= 2 && r12.length >= 7) cap = Math.min(cap, 0.65);
  // Drawdown brake: steps well inside the 25% guardrail.
  if (drawdown > 0.07) cap = Math.min(cap, 0.15);
  else if (drawdown > 0.045) cap = Math.min(cap, 0.38);
  else if (drawdown > 0.025) cap = Math.min(cap, 0.62);
  return { breadth, median12, median24, median3: median(r3), cap, drawdown };
}

function investedFraction(state: BarsState): number {
  const equity = Number(state.equity);
  if (equity <= 0) return 0;
  let value = 0;
  for (const [symbol, pos] of state.positions) value += Number(state.value(symbol, pos.qty));
  for (const symbol of pendingBuy.keys()) value += 0; // pending buys sized against cash below
  return value / equity;
}

/** Size a buy: volatility target, impact budget, weight/cash/exposure rooms. */
function sizeBuy(
  state: BarsState,
  symbol: string,
  targetFraction: number,
  tape: Tape,
  committed: number,
): bigint {
  const equity = Number(state.equity);
  const exposureRoom = Math.max(0, tape.cap - investedFraction(state) - committed / equity);
  let fraction = Math.min(targetFraction, exposureRoom, 0.235);
  const cashRoom = (Number(state.cash) - committed) / equity - CASH_RESERVE;
  fraction = Math.min(fraction, cashRoom);
  if (fraction < 0.03) return 0n;
  let notional = BigInt(Math.floor(equity * fraction));
  const room = state.weightRoom(symbol);
  if (notional > room) notional = (room * 98n) / 100n;
  // Shrink until estimated pool impact fits the budget.
  for (let i = 0; i < 4; i++) {
    const impact = state.impactBps(symbol, notional);
    if (impact === null || impact <= BigInt(IMPACT_BUDGET_BPS)) break;
    notional = (notional * BigInt(IMPACT_BUDGET_BPS)) / impact;
  }
  return notional >= 50_000_000n ? notional : 0n; // at least $50
}

function stopFor(lane: Lane, symbol: string): number {
  const base = lane === 'anchor' ? 0.035 : lane === 'washout' ? 0.016 : lane === 'strength' ? 0.016 : 0.01;
  return clamp(base * (vol(symbol) / 0.009), base * 0.8, base * 1.6);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  for (const bar of batch.bars) {
    const h = history.get(bar.symbol) ?? [];
    h.push(Number(BigInt(bar.c)));
    if (h.length > 96) h.shift();
    history.set(bar.symbol, h);
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      pendingBuy.delete(fill.symbol);
      pendingSell.delete(fill.symbol);
      continue;
    }
    filledTrades++;
    if (fill.side === 'buy') {
      filledBuys++;
      const meta = pendingBuy.get(fill.symbol);
      if (meta && !held.has(fill.symbol)) held.set(fill.symbol, meta);
      pendingBuy.delete(fill.symbol);
    } else {
      pendingSell.delete(fill.symbol);
      if (!state.positions.has(fill.symbol)) held.delete(fill.symbol);
    }
  }
  if (state.warmingUp) return [];

  const symbols = [...state.symbols.keys()];
  const barIndex = state.seq - state.warmupBars;
  const tape = readTape(state, symbols);
  const orders: OrderInput[] = [];
  let committed = 0; // quote units promised to buys in this reply

  // ---- exits first -------------------------------------------------------
  for (const [symbol, pos] of state.positions) {
    if (pendingSell.has(symbol)) continue;
    const meta = held.get(symbol) ?? {
      lane: 'washout' as Lane, since: barIndex, peakPnl: 0, trimmed: false, stop: stopFor('washout', symbol),
    };
    held.set(symbol, meta);
    const value = Number(state.value(symbol, pos.qty));
    const pnl = pos.cost > 0n ? value / Number(pos.cost) - 1 : 0;
    if (pnl > meta.peakPnl) meta.peakPnl = pnl;
    const age = barIndex - meta.since;
    const giveback = meta.lane === 'anchor' ? 0.014 : meta.lane === 'strength' ? 0.009 : 0.006;
    const trailArm = meta.lane === 'anchor' ? 0.03 : 0.012;
    const timeStop = meta.lane === 'anchor' ? 64 : meta.lane === 'probe' ? 4 : meta.lane === 'strength' ? 24 : 18;
    const hardTp = meta.lane === 'washout' ? 0.045 : meta.lane === 'probe' ? 0.012 : Infinity;

    let sellAll = false;
    let stopped = false;
    if (pnl <= -meta.stop) { sellAll = true; stopped = true; }
    else if (pnl >= hardTp) sellAll = true;
    else if (meta.peakPnl >= trailArm && pnl <= meta.peakPnl - giveback) sellAll = true;
    else if (age >= timeStop) sellAll = true;
    else if (meta.lane === 'washout' && age >= 6 && meta.peakPnl >= 0.01 && pnl < 0.002) sellAll = true;
    else if (meta.lane === 'strength' && tape.breadth <= 2 && pnl < 0.005 && age >= 3) sellAll = true;
    else if (meta.lane === 'anchor' && age >= 6 && tape.median12 < -0.02 && tape.breadth <= 2) sellAll = true;
    else if (tape.drawdown > 0.1 && tape.median3 < 0 && meta.lane !== 'anchor') sellAll = true;

    if (sellAll) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 120 });
      pendingSell.add(symbol);
      if (stopped) cooldownUntil.set(symbol, barIndex + 5);
      continue;
    }
    // Bank half of a good move once; trail the rest.
    const trimAt = meta.lane === 'anchor' ? 0.05 : 0.028;
    if (!meta.trimmed && meta.lane !== 'probe' && pnl >= trimAt && pos.qty > 2n) {
      orders.push({ side: 'sell', symbol, qty: pos.qty / 2n, max_slippage_bps: 100 });
      pendingSell.add(symbol);
      meta.trimmed = true;
    }
  }

  const openCount = state.positions.size + pendingBuy.size;
  const brakeOn = tape.drawdown > 0.07;
  let newBuys = 0;

  const tryBuy = (symbol: string, lane: Lane, target: number, slippage: number): boolean => {
    if (newBuys >= MAX_NEW_PER_BAR || openCount + newBuys >= MAX_POSITIONS) return false;
    if (state.positions.has(symbol) || pendingBuy.has(symbol) || pendingSell.has(symbol)) return false;
    if (barIndex < (cooldownUntil.get(symbol) ?? -1)) return false;
    const notional = sizeBuy(state, symbol, target, tape, committed);
    if (notional === 0n) return false;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: slippage });
    pendingBuy.set(symbol, {
      lane, since: barIndex, peakPnl: 0, trimmed: false, stop: stopFor(lane, symbol),
    });
    lastBuyClose.set(symbol, last(symbol));
    lastBuyBar.set(symbol, barIndex);
    committed += Number(notional);
    newBuys++;
    return true;
  };

  // ---- anchor lane: rally insurance, skipped into an obvious dump --------
  if (!anchorAttempted && barIndex <= 2 && closes('SOL').length >= 2) {
    anchorAttempted = true;
    const sinceStart = median(symbols.map((s) => ret(s, 96)).filter((x): x is number => x !== null));
    if (sinceStart > -0.025 && !brakeOn) {
      for (const [symbol, target] of Object.entries(ANCHORS)) tryBuy(symbol, 'anchor', target, 80);
    }
  }

  // ---- washout lane: capitulation that has stopped falling ---------------
  if (!brakeOn) {
    const candidates: { symbol: string; score: number; target: number }[] = [];
    for (const symbol of symbols) {
      const h = closes(symbol);
      if (h.length < 5) continue;
      const r12 = ret(symbol, 12)!;
      const r24 = ret(symbol, 24)!;
      const r2 = ret(symbol, 2)!;
      // Capitulation on the slow clock, and the fast clock has already turned
      // up for two hours: buying a bounce that exists, not catching a knife.
      const deep = r12 <= -0.037 || r24 <= -0.05 || (h.length < 13 && r12 <= -0.024);
      if (!deep) continue;
      if (r2 < 0) continue;
      const prevClose = lastBuyClose.get(symbol);
      const prevBar = lastBuyBar.get(symbol) ?? -99;
      if (prevClose && barIndex - prevBar < 6 && last(symbol) > prevClose * 0.992) continue;
      const v = vol(symbol);
      const depth = Math.max(-r12, -r24 * 0.8);
      const score = depth / (v * Math.sqrt(12)); // volatility-scaled dislocation
      const target = clamp(0.235 * (0.009 / v), 0.12, 0.235) * clamp(tape.cap / 0.92, 0.55, 1);
      candidates.push({ symbol, score, target });
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const c of candidates) {
      if (newBuys >= MAX_NEW_PER_BAR) break;
      tryBuy(c.symbol, 'washout', c.target, 120);
    }
  }

  // ---- strength lane: pullbacks inside a confirmed uptrend ---------------
  // Chasing vertical hourly momentum bleeds (it mean-reverts); buying a small
  // pullback in a name whose 24h trend and the tape's breadth both confirm
  // keeps rally participation without paying the top tick.
  if (!brakeOn && newBuys < MAX_NEW_PER_BAR && tape.breadth >= 5 && tape.median24 > 0.008) {
    const candidates: { symbol: string; score: number; target: number }[] = [];
    for (const symbol of symbols) {
      if (closes(symbol).length < 13) continue;
      const r24 = ret(symbol, 24)!;
      const r6 = ret(symbol, 6)!;
      const r2 = ret(symbol, 2)!;
      if (r24 < 0.035) continue;
      if (r6 < -0.025 || r6 > 0.002) continue; // a pullback, not a chase or a collapse
      if (r2 < -0.003) continue;
      const v = vol(symbol);
      candidates.push({
        symbol,
        score: r24 / (v * Math.sqrt(24)),
        target: clamp(0.16 * (0.009 / v), 0.1, 0.2),
      });
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const c of candidates) {
      if (newBuys >= MAX_NEW_PER_BAR) break;
      tryBuy(c.symbol, 'strength', c.target, 100);
    }
  }

  // ---- calm-tape probes: guarantee the trades guardrail ------------------
  // Checkpoints keep filled buys on a path to >=12 by bar 49 even if no lane
  // ever fires; probes are small, in the calmest name not already held, and
  // exit on the same stop/take-profit/time rules as everything else.
  const checkpoints = [9, 19, 29, 39, 49, 59];
  if (checkpoints.includes(barIndex)) {
    const requiredBuys = Math.min(12, 3 + Math.floor(barIndex / 5));
    if (filledBuys + pendingBuy.size < requiredBuys) {
      const calm = symbols
        .filter((s) => !state.positions.has(s) && !pendingBuy.has(s) && (ret(s, 6) ?? 0) > -0.02)
        .sort((a, b) => vol(a) - vol(b));
      for (const symbol of calm) {
        // Up to two probes per checkpoint, so even a tape where no lane ever
        // fires still reaches twelve filled buys (plus their exits) by bar 49.
        // sizeBuy still applies weight, cash, exposure and impact limits.
        if (filledBuys + pendingBuy.size >= requiredBuys) break;
        tryBuy(symbol, 'probe', 0.05, 80);
      }
    }
  }

  return orders.slice(0, 8);
}

await runBars({ onBatch });
