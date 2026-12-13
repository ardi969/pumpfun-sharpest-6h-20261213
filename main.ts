// Sharpest 6h — deterministic pump.fun paper-trading bot (replay/v2).
//
// Six hours is a sprint: roughly 54k slots, five position slots, and a
// guardrail that wants a >=0.01 SOL round trip on at least 20 distinct
// mints with drawdown under 50%. Capital parked in a dead curve is the
// scarcest resource, so this bot turns over fast and only buys curves
// that already proved demand: real SOL reserve in the tens, a broad
// buyer base, no large creator buy, creator has not sold. Brand-new
// curves bought into the bundled launch pump and vertical candles chased
// late were the losing entries in our earlier sprints; proven reserve
// plus a clean creator is the entry signal, and exits do the risk work.
//
// Orders decided on slot s fill a couple of slots later, so entries cap
// slippage tightly (never chase a spike that already moved) while exits
// allow a wide cap (getting out matters more than the last percent).
// Exits: bank a solid winner, trail once a position has run, hard stop,
// stale/liquidity exits, and time stops tuned to the 6h horizon so a
// slot is never parked. A tiny-clip filler tier exists only as
// guardrail insurance and is capped so it can never crowd out primary
// trades; it also front-loads distinct-mint count early in the window,
// when filler curves are plentiful, instead of scrambling late.
//
// Deterministic: no clock, no randomness, no network, no env reads.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- primary entry filters -------------------------------------------------
const MIN_REAL_SOL = 15; // proven demand, past the launch scramble
const MAX_REAL_SOL = 40; // past this the easy multiple is mostly gone
const MIN_AGE_SLOTS = 150; // survived the bundled launch pump
const MAX_AGE_SLOTS = 20_000;
const MIN_TRADES = 15;
const MIN_BUYERS = 10; // broad base, not one wallet painting the tape
const MAX_CREATOR_BUY_SOL = 0.25; // big creator buy = insider-dump setup

// ---- sizing ------------------------------------------------------------------
const CLIP_SOL = 0.45; // target clip per primary position (of 10 SOL cash);
// the harness per-order cap (1% of real reserve) binds first on most curves
const MIN_CLIP_SOL = 0.02; // safely above the 0.01 SOL round-trip floor
const CAP_FRACTION = 0.95; // stay just under the harness per-order cap
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 2500;
const CASH_BUFFER_SOL = 0.5;

// ---- guardrail filler tier ---------------------------------------------------
const FILLER_TARGET_MINTS = 24; // buffer above the 20-mint guardrail
const FILLER_MAX_COMMITTED = 2;
const FILLER_MIN_REAL_SOL = 1.2;
const FILLER_MAX_REAL_SOL = 10;
const FILLER_MIN_AGE_SLOTS = 300;
const FILLER_MIN_BUYERS = 5;
const FILLER_CLIP_SOL = 0.02;

// ---- exits (tuned to the 6h horizon: recycle slots quickly) ------------------
const TAKE_PROFIT = 1.5; // value/cost: bank a solid winner outright
const TRAIL_ARM = 1.15; // trailing stop arms once up 15%
const TRAIL_GIVEBACK = 0.85; // exit after giving back to 85% of peak value
const STOP_LOSS = 0.8; // hard stop at -20% mark value
const SOFT_TIME_SLOTS = 900; // leave after this unless clearly winning
const SOFT_TIME_RATIO = 1.05;
const HARD_TIME_SLOTS = 2000; // always leave by here, freeing the slot
const STALE_SLOTS = 600; // no trades on the mint for this long: leave

interface CoinWatch {
  createdSlot: number | null;
  firstSlot: number;
  trades: number;
  buyers: Set<string>;
  creator: string | null;
  creatorSold: boolean;
  creatorBuySol: number;
  lastTradeSlot: number;
  entered: boolean;
}

interface HeldInfo {
  entrySlot: number;
  peakRatio: number;
  selling: boolean;
}

const watch = new Map<string, CoinWatch>();
const held = new Map<string, HeldInfo>();
const tradedMints = new Set<string>();

function watchFor(mint: string, slot: number): CoinWatch {
  let w = watch.get(mint);
  if (!w) {
    w = {
      createdSlot: null,
      firstSlot: slot,
      trades: 0,
      buyers: new Set<string>(),
      creator: null,
      creatorSold: false,
      creatorBuySol: 0,
      lastTradeSlot: slot,
      entered: false,
    };
    watch.set(mint, w);
  }
  return w;
}

function recordBatch(batch: Batch): string[] {
  const traded: string[] = [];
  for (const e of batch.events) {
    const w = watchFor(e.mint, batch.slot);
    if (e.event === 'CreateEvent') {
      w.createdSlot = e.slot;
      w.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      w.trades += 1;
      w.lastTradeSlot = e.slot;
      if (e.is_buy) {
        if (w.buyers.size < 64) w.buyers.add(e.user);
        if (w.creator !== null && e.user === w.creator) {
          w.creatorBuySol += Number(BigInt(e.sol_amount)) / SOL;
        }
      } else if (w.creator !== null && e.user === w.creator) {
        w.creatorSold = true;
      }
      if (!traded.includes(e.mint)) traded.push(e.mint);
    }
  }
  return traded;
}

// Mark value of the position over what it cost (fees included): virtual
// quote reserves times tokens held, over virtual token reserves times
// cost. A constant-product sell estimate reads systematically lower and
// fired the stop-loss into ordinary curve noise; the mark ratio is the
// steadier exit signal. Only used for exits, never as an order size.
function valueRatio(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || pos.cost_lamports === 0n) return 1;
  const num = Number(curve.virtual_quote_reserves) * Number(pos.token_amount);
  const den = Number(curve.virtual_token_reserves) * Number(pos.cost_lamports);
  return den > 0 ? num / den : 1;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const mint of state.positions.keys()) {
    if (!held.has(mint)) held.set(mint, { entrySlot: batch.slot, peakRatio: 1, selling: false });
    tradedMints.add(mint);
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') {
      const h = held.get(p.order.mint);
      if (h) h.selling = true;
    }
    if (p.order.side === 'buy') tradedMints.add(p.order.mint);
  }
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    const curve = state.curves.get(mint);
    if (!h || h.selling || !curve || curve.complete) continue;
    const ratio = valueRatio(state, mint);
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = batch.slot - h.entrySlot;
    const w = watch.get(mint);
    const stale = w !== undefined && batch.slot - w.lastTradeSlot > STALE_SLOTS;
    const liquidityGone = Number(curve.real_quote_reserves) / SOL < 1.2 && ratio < 1;
    const shouldSell =
      ratio >= TAKE_PROFIT ||
      (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_GIVEBACK) ||
      ratio <= STOP_LOSS ||
      (age > SOFT_TIME_SLOTS && ratio < SOFT_TIME_RATIO) ||
      age > HARD_TIME_SLOTS ||
      stale ||
      liquidityGone;
    if (shouldSell && orders.length < state.hello.caps.max_orders_per_batch) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      h.selling = true;
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  realSol: number;
  clipSol: number;
  score: number;
}

function entryCandidates(state: BotState, batch: Batch, traded: string[]): Candidate[] {
  const committed = state.committedPositionCount();
  const fillerActive = tradedMints.size < FILLER_TARGET_MINTS && committed <= FILLER_MAX_COMMITTED;
  const candidates: Candidate[] = [];
  for (const mint of traded) {
    const w = watch.get(mint);
    const curve = state.curves.get(mint);
    if (!w || !curve || curve.complete || w.entered) continue;
    if (state.positions.has(mint)) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const age = batch.slot - (w.createdSlot ?? w.firstSlot);
    const primary =
      realSol >= MIN_REAL_SOL &&
      realSol <= MAX_REAL_SOL &&
      age >= MIN_AGE_SLOTS &&
      age <= MAX_AGE_SLOTS &&
      w.trades >= MIN_TRADES &&
      w.buyers.size >= MIN_BUYERS &&
      !w.creatorSold &&
      w.creatorBuySol <= MAX_CREATOR_BUY_SOL;
    if (primary) {
      // No recent-flow gate: on earlier dev windows every flow/momentum
      // gate tried removed early quiet entries that later ran, and cost
      // more than the dumps it avoided. Proven reserve + broad buyers +
      // a clean creator is the entry signal; exits do the risk work.
      candidates.push({ mint, realSol, clipSol: CLIP_SOL, score: realSol });
      continue;
    }
    const filler =
      fillerActive &&
      realSol >= FILLER_MIN_REAL_SOL &&
      realSol <= FILLER_MAX_REAL_SOL &&
      age >= FILLER_MIN_AGE_SLOTS &&
      w.buyers.size >= FILLER_MIN_BUYERS &&
      !w.creatorSold;
    if (filler) candidates.push({ mint, realSol, clipSol: FILLER_CLIP_SOL, score: realSol });
  }
  // Primary clips first, then score, then mint: fully deterministic order.
  candidates.sort(
    (a, b) =>
      b.clipSol - a.clipSol || b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
  );
  return candidates;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const traded = recordBatch(batch);
    const orders = exitOrders(state, batch);
    const caps = state.hello.caps;
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    if (slotsFree <= 0) return orders;
    let freeSol = Number(state.freeCashLamports()) / SOL;
    const txSol = Number(state.txFeeLamports()) / SOL;
    for (const c of entryCandidates(state, batch, traded)) {
      if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
      const capSol = Number(state.maxBuyLamports(c.mint)) / SOL;
      const sizeSol = Math.min(c.clipSol, capSol * CAP_FRACTION);
      if (sizeSol < MIN_CLIP_SOL) continue;
      if (freeSol < sizeSol + txSol + CASH_BUFFER_SOL) continue;
      const w = watch.get(c.mint);
      if (w) w.entered = true;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeSol -= sizeSol + txSol;
      slotsFree -= 1;
    }
    return orders;
  },
});
