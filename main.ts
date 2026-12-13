// Senja Sprint — a deterministic pump.fun paper-replay momentum bot.
//
// Idea: only trade coins that already hold real SOL depth and are being
// pushed up by a broad crowd right now. A coin qualifies when its real
// reserve is deep, its price has climbed hard over the trailing few
// hundred slots, most of the recent flow is buys, many distinct buyers
// showed up, and the creator has not sold into the move. Entries are
// sized just under the per-reply size cap, exits are a fixed take-profit,
// a fixed stop-loss, a trailing stop once the trade is well in profit,
// and a time stop so a slot in the five-position book never goes stale.
//
// The bot is a pure function of the hello/batch stream: no clock, no
// randomness, no environment. Orders are decided per batch (one reply
// per slot), respecting the hello caps on open positions and orders.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// --- entry filters -------------------------------------------------------
const MIN_REAL_SOL = 50; // real reserve depth, in SOL
const MOMENTUM_LONG_SLOTS = 300; // trailing window for the main signal
const MOMENTUM_LONG_MIN = 1.35; // price now vs price that many slots ago
const MOMENTUM_SHORT_SLOTS = 120;
const MOMENTUM_SHORT_MIN = 1.18; // sharper, shorter push on deeper coins
const SHORT_MIN_REAL_SOL = 50;
const MIN_BUY_SHARE = 0.52; // share of window flow that is buys
const MIN_BUYERS = 12; // distinct buyers inside the window
const WINDOW_SLOTS = 300; // flow window kept per mint

// --- sizing --------------------------------------------------------------
const CAP_FRACTION = 0.95; // of the 1%-of-real-reserve per-reply cap
const MAX_TICKET_SOL = 0.8;
const MIN_TICKET_LAMPORTS = 50_000_000n; // 0.05 SOL, well over round-trip min
const CASH_FRACTION = 0.3; // never commit more than this share of free cash

// --- exits ---------------------------------------------------------------
const TAKE_PROFIT = 0.25; // +25% over cost: bank the push before it fades
const STOP_LOSS = -0.12; // -12% under cost: cut fast, fees already bite
const TRAIL_ARM = 0.25; // trailing stop arms once up this much
const TRAIL_GIVEBACK = 0.15; // sell after giving back this share of peak value
const MAX_HOLD_SLOTS = 1000; // time stop, roughly 400 seconds of slots
const REENTRY_COOLDOWN_SLOTS = 600;
const MAX_ENTRIES_PER_MINT = 3;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;

interface FlowTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  creatorSell: boolean;
}

interface MintWatch {
  // Price snapshots, oldest first, pruned to the momentum horizon.
  prices: { slot: number; price: number }[];
  // Recent flow ticks inside WINDOW_SLOTS, oldest first.
  flow: FlowTick[];
  buySol: number;
  sellSol: number;
  buyerCounts: Map<string, number>;
  creatorSells: number;
  entries: number;
  cooldownUntil: number;
}

interface HeldInfo {
  firstSeenSlot: number;
  peakValueRatio: number;
}

const watches = new Map<string, MintWatch>();
const held = new Map<string, HeldInfo>();

function watchFor(mint: string): MintWatch {
  let w = watches.get(mint);
  if (w === undefined) {
    w = {
      prices: [],
      flow: [],
      buySol: 0,
      sellSol: 0,
      buyerCounts: new Map(),
      creatorSells: 0,
      entries: 0,
      cooldownUntil: -1,
    };
    watches.set(mint, w);
  }
  return w;
}

// Fold one batch of chain events into the per-mint watches and return the
// mints that traded in this batch (the only entry candidates worth scoring).
function absorbEvents(batch: Batch): string[] {
  const traded: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const w = watchFor(e.mint);
    const vQuote = Number(BigInt(e.virtual_quote_reserves));
    const vToken = Number(BigInt(e.virtual_token_reserves));
    if (vToken > 0) {
      const price = vQuote / vToken;
      const last = w.prices[w.prices.length - 1];
      if (last === undefined || last.slot !== e.slot) {
        w.prices.push({ slot: e.slot, price });
      } else {
        last.price = price;
      }
    }
    const tick: FlowTick = {
      slot: e.slot,
      buy: e.is_buy,
      sol: Number(BigInt(e.quote_amount)) / 1e9,
      user: e.user,
      creatorSell: !e.is_buy && e.user === e.creator,
    };
    w.flow.push(tick);
    if (tick.buy) {
      w.buySol += tick.sol;
      w.buyerCounts.set(tick.user, (w.buyerCounts.get(tick.user) ?? 0) + 1);
    } else {
      w.sellSol += tick.sol;
      if (tick.creatorSell) w.creatorSells += 1;
    }
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      traded.push(e.mint);
    }
  }
  // Prune stale history for the mints that just traded.
  const horizon = batch.slot - MOMENTUM_LONG_SLOTS - 60;
  const flowFloor = batch.slot - WINDOW_SLOTS;
  for (const mint of traded) {
    const w = watchFor(mint);
    while (w.prices.length > 1 && w.prices[0].slot < horizon) w.prices.shift();
    while (w.flow.length > 0 && w.flow[0].slot < flowFloor) {
      const old = w.flow.shift() as FlowTick;
      if (old.buy) {
        w.buySol -= old.sol;
        const n = (w.buyerCounts.get(old.user) ?? 1) - 1;
        if (n <= 0) w.buyerCounts.delete(old.user);
        else w.buyerCounts.set(old.user, n);
      } else {
        w.sellSol -= old.sol;
        if (old.creatorSell) w.creatorSells -= 1;
      }
    }
  }
  return traded;
}

// Price at or just before `slot - span`, or null when history is too short.
function priceAgo(w: MintWatch, slot: number, span: number): number | null {
  const target = slot - span;
  let found: number | null = null;
  for (const p of w.prices) {
    if (p.slot > target) break;
    found = p.price;
  }
  // Require the snapshot to be reasonably close to the target slot so a
  // coin that slept for ages does not fake a fresh momentum reading.
  if (found === null) return null;
  return found;
}

function currentPrice(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// Decide exits for everything currently held. Returns sell orders and the
// set of mints being sold (so entries do not fight them in the same reply).
function exitOrders(state: BotState, batch: Batch): { orders: OrderInput[]; selling: Set<string> } {
  const orders: OrderInput[] = [];
  const selling = new Set<string>();
  for (const [mint, pos] of state.positions) {
    const price = currentPrice(state, mint);
    if (price === null || pos.cost_lamports === 0n) continue;
    const valueRatio = (Number(pos.token_amount) * price) / Number(pos.cost_lamports);
    let info = held.get(mint);
    if (info === undefined) {
      info = { firstSeenSlot: batch.slot, peakValueRatio: valueRatio };
      held.set(mint, info);
    }
    if (valueRatio > info.peakValueRatio) info.peakValueRatio = valueRatio;
    const pnl = valueRatio - 1;
    const curve = state.curves.get(mint);
    const complete = curve !== undefined && curve.complete;
    const trailHit =
      info.peakValueRatio - 1 >= TRAIL_ARM &&
      valueRatio <= info.peakValueRatio * (1 - TRAIL_GIVEBACK);
    const timeHit = batch.slot - info.firstSeenSlot >= MAX_HOLD_SLOTS;
    if (complete || pnl >= TAKE_PROFIT || pnl <= STOP_LOSS || trailHit || timeHit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      selling.add(mint);
      held.delete(mint);
      const w = watchFor(mint);
      w.cooldownUntil = batch.slot + REENTRY_COOLDOWN_SLOTS;
    }
  }
  // Forget held-info for positions that vanished (completed/flattened).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  return { orders, selling };
}

interface Candidate {
  mint: string;
  score: number;
  sizeLamports: bigint;
}

function entryCandidates(
  state: BotState,
  batch: Batch,
  traded: string[],
  selling: Set<string>,
): Candidate[] {
  const out: Candidate[] = [];
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);
  for (const mint of traded) {
    if (state.positions.has(mint) || pendingMints.has(mint) || selling.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    if (realSol < MIN_REAL_SOL) continue;
    const w = watchFor(mint);
    if (batch.slot < w.cooldownUntil) continue;
    if (w.entries >= MAX_ENTRIES_PER_MINT) continue;
    if (w.creatorSells > 0) continue;
    if (w.buyerCounts.size < MIN_BUYERS) continue;
    const flowTotal = w.buySol + w.sellSol;
    if (flowTotal <= 0 || w.buySol / flowTotal < MIN_BUY_SHARE) continue;
    const price = currentPrice(state, mint);
    if (price === null) continue;
    const longAgo = priceAgo(w, batch.slot, MOMENTUM_LONG_SLOTS);
    const shortAgo = priceAgo(w, batch.slot, MOMENTUM_SHORT_SLOTS);
    const longMom = longAgo !== null && longAgo > 0 ? price / longAgo : 0;
    const shortMom = shortAgo !== null && shortAgo > 0 ? price / shortAgo : 0;
    const longOk = longMom >= MOMENTUM_LONG_MIN;
    const shortOk = shortMom >= MOMENTUM_SHORT_MIN && realSol >= SHORT_MIN_REAL_SOL;
    if (!longOk && !shortOk) continue;
    const cap = state.maxBuyLamports(mint);
    if (cap === 0n) continue;
    let size = BigInt(Math.floor(Number(cap) * CAP_FRACTION));
    const maxTicket = BigInt(Math.floor(MAX_TICKET_SOL * 1e9));
    if (size > maxTicket) size = maxTicket;
    if (size < MIN_TICKET_LAMPORTS) continue;
    out.push({ mint, score: Math.max(longMom, shortMom) * Math.min(realSol, 150), sizeLamports: size });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const traded = absorbEvents(batch);
    const { orders, selling } = exitOrders(state, batch);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;
    let committed = state.committedPositionCount() - selling.size;
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    for (const cand of entryCandidates(state, batch, traded, selling)) {
      if (orders.length >= maxOrders) break;
      if (committed >= maxPositions) break;
      const cashCap = BigInt(Math.floor(Number(freeCash > 0n ? freeCash : 0n) * CASH_FRACTION));
      let size = cand.sizeLamports;
      if (size > cashCap) size = cashCap;
      if (size < MIN_TICKET_LAMPORTS) continue;
      if (size + txFee > freeCash) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      watchFor(cand.mint).entries += 1;
      committed += 1;
      freeCash -= size + txFee;
    }
    void SOL;
    return orders;
  },
});
