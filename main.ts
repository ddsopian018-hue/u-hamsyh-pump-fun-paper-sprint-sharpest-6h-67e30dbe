// Sharpest-6h sprint bot: momentum-confirmed entries, small pyramided stakes,
// hard exits, and a bank-and-stop rule once the guardrail is safely met.
//
// Why this shape (robustness over dev-window tuning):
//  - Fresh pump.fun curves are mostly bundled launches; we only enter mature
//    curves whose recent tape shows broad, accelerating buy pressure near the
//    window high (many distinct buyers, no single wallet dominating).
//  - First tranche is small; we add only into strength, so false starts cost
//    little and runners get size. One -50% rug on a full position costs
//    ~1.75% of the 10 SOL bankroll, never the run.
//  - Exits are mechanical: stop-loss, trailing stop after a real gain, a
//    time stop, and an immediate exit if the creator dumps.
//  - The guardrail needs round trips >= 0.01 SOL on >= 20 coins, so total
//    round trips are capped at 28 and pace-gated across the 6h window;
//    once >= 22 coins are committed and PnL reaches +2%, we flatten and stop.
//    A loss brake does the same at -3% after the guardrail is met.
//  - A regime gate blocks new entries when the whole tape is net-selling.
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW_SLOTS = 450;          // ~3 minutes of tape
const MIN_AGE_SLOTS = 200;         // skip the bundled-launch phase
const MIN_REAL_SOL = 6;
const MAX_REAL_SOL = 90;
const MIN_NET_FLOW_SOL = 1.2;      // net buy SOL inside the window
const MIN_BUYS = 7;
const MIN_BUYERS = 5;
const MAX_BUYER_SHARE = 0.45;
const MIN_PRICE_UP = 0.04;
const MAX_PRICE_UP = 0.9;
const NEAR_HIGH = 0.9;             // price >= 90% of window high (or a bought dip)
const DIP_MIN = 0.1;               // alternative: 10-30% below high with buyers stepping in
const DIP_MAX = 0.3;
const FIRST_TRANCHE = 0.12;        // SOL
const ADD_TRANCHE = 0.12;
const MAX_POSITION_SOL = 0.36;
const MIN_BUY_SOL = 0.03;
const STOP_LOSS = 0.18;
const TRAIL_ARM = 0.25;
const TRAIL = 0.22;
const TAKE_PROFIT = 0.85;
const MAX_HOLD_SLOTS = 3000;       // ~20 minutes
const MAX_ROUND_TRIPS = 28;
const GUARDRAIL_COINS = 22;
const BANK_PNL_SOL = 0.2;          // +2% of 10 SOL
const LOSS_BRAKE_SOL = -0.3;       // -3%
const WINDOW_TOTAL_SLOTS = 54000;  // 6h at ~0.4s/slot
const PROBE_SOL = 0.03;
const BUY_SLIP_BPS = 1200;

interface TapePoint { slot: number; price: number; }
interface TradeRec { slot: number; sol: number; isBuy: boolean; user: string; }
interface Coin {
  creator: string | null;
  createdSlot: number | null;
  tape: TapePoint[];
  trades: TradeRec[];
  creatorSold: boolean;
  traded: boolean;        // we have bought (or are buying) this coin
  probe: boolean;
  entrySlot: number;
  peakValueRatio: number;
  lastBuySlot: number;
  spentSol: number;
}

const coins = new Map<string, Coin>();
const pendingSell = new Set<string>();
const pendingBuy = new Set<string>();
const boughtCoins = new Set<string>();   // filled buy >= 0.01 SOL
const soldCoins = new Set<string>();     // filled sell after such a buy
let startSlot: number | null = null;
let stopped = false;
let globalTrades: TradeRec[] = [];

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { creator: null, createdSlot: null, tape: [], trades: [], creatorSold: false,
          traded: false, probe: false, entrySlot: 0, peakValueRatio: 1, lastBuySlot: -1e9, spentSol: 0 };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** Approx SOL received selling `tokens` into the curve, after ~1.25% fees. */
function liquidationSol(vq: bigint, vt: bigint, tokens: bigint): number {
  if (tokens === 0n || vt === 0n) return 0;
  const out = (Number(vq) * Number(tokens)) / (Number(vt) + Number(tokens));
  return (out / SOL) * 0.9875;
}

await runBot({
  onBatch(state, batch) {
    if (startSlot === null) startSlot = batch.slot;
    const elapsed = batch.slot - startSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    for (const f of batch.fills) {
      pendingSell.delete(f.mint);
      pendingBuy.delete(f.mint);
      if (f.status === 'filled' && f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) {
        boughtCoins.add(f.mint);
        const c = coins.get(f.mint);
        if (c) c.spentSol += Number(f.quote_lamports) / SOL;
      }
      if (f.status === 'filled' && f.side === 'sell' && boughtCoins.has(f.mint)) soldCoins.add(f.mint);
    }

    // Fold events into per-coin tapes.
    const touched = new Set<string>();
    for (const e of batch.events) {
      const c = coin(e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const sol = Number(e.quote_amount) / SOL;
        const rec = { slot: e.slot, sol, isBuy: e.is_buy, user: e.user };
        c.trades.push(rec);
        globalTrades.push(rec);
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) c.tape.push({ slot: e.slot, price: p });
        if (!e.is_buy && c.creator !== null && e.user === c.creator && sol > 0.2) c.creatorSold = true;
      }
    }
    // Prune old tape (keep memory bounded over 6h).
    if (batch.seq % 200 === 0) {
      const cutoff = batch.slot - WINDOW_SLOTS * 3;
      for (const c of coins.values()) {
        while (c.tape.length && c.tape[0].slot < cutoff) c.tape.shift();
        while (c.trades.length && c.trades[0].slot < cutoff) c.trades.shift();
      }
      globalTrades = globalTrades.filter((t) => t.slot >= batch.slot - 600);
    }

    const committed = new Set([...boughtCoins, ...pendingBuy]).size;
    const cashSol = Number(state.cash) / SOL;

    // ---- exits first -------------------------------------------------------
    let openValueSol = 0;
    let openCostSol = 0;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const value = liquidationSol(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
      const cost = Number(pos.cost_lamports) / SOL;
      openValueSol += value;
      openCostSol += cost;
      if (pendingSell.has(mint) || curve.complete) continue;
      const c = coins.get(mint);
      const ratio = cost > 0 ? value / cost : 1;
      if (c && ratio > c.peakValueRatio) c.peakValueRatio = ratio;
      const held = c ? batch.slot - c.entrySlot : 0;
      const exit =
        stopped ||
        (c?.probe ?? false) ||
        (c?.creatorSold ?? false) ||
        ratio <= 1 - STOP_LOSS ||
        ratio >= 1 + TAKE_PROFIT ||
        (c !== undefined && c.peakValueRatio >= 1 + TRAIL_ARM && ratio <= c.peakValueRatio * (1 - TRAIL)) ||
        held > MAX_HOLD_SLOTS;
      if (exit && orders.length < maxOrders) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        pendingSell.add(mint);
      }
    }

    // ---- bank-and-stop / loss brake ---------------------------------------
    const pnlSol = cashSol + openValueSol - 10;
    if (!stopped && committed >= GUARDRAIL_COINS && (pnlSol >= BANK_PNL_SOL || pnlSol <= LOSS_BRAKE_SOL)) {
      stopped = true;
      for (const [mint, pos] of state.positions) {
        if (!pendingSell.has(mint) && orders.length < maxOrders) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          pendingSell.add(mint);
        }
      }
      return orders;
    }
    if (stopped) return orders;

    // ---- regime gate: whole-tape net flow over the last ~600 slots --------
    let gNet = 0, gBuys = 0;
    for (const t of globalTrades) {
      if (t.slot < batch.slot - 600) continue;
      gNet += t.isBuy ? t.sol : -t.sol;
      if (t.isBuy) gBuys++;
    }
    const regimeOk = gBuys < 20 || gNet > -2;

    // ---- pace gate: spread the 28 round trips across the window ----------
    const paceCap = 6 + Math.floor((elapsed / WINDOW_TOTAL_SLOTS) * (MAX_ROUND_TRIPS - 6));
    const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = Number(state.freeCashLamports()) / SOL;
    let newEntries = 0;

    const tryBuy = (mint: string, wantSol: number): boolean => {
      if (orders.length >= maxOrders || pendingBuy.has(mint)) return false;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(wantSol, capSol, freeCash - 0.001);
      if (amount < MIN_BUY_SOL) return false;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: BUY_SLIP_BPS });
      pendingBuy.add(mint);
      freeCash -= amount + 0.001;
      return true;
    };

    // Adds into strength for positions we already hold.
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      if (!c || c.probe || pendingSell.has(mint)) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost >= MAX_POSITION_SOL || batch.slot - c.lastBuySlot < 60) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = liquidationSol(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
      if (cost > 0 && value / cost >= 1.02 && tryBuy(mint, ADD_TRANCHE)) c.lastBuySlot = batch.slot;
    }

    // New entries.
    if (regimeOk && slotsFree > 0 && committed < Math.min(MAX_ROUND_TRIPS, paceCap)) {
      for (const mint of touched) {
        if (newEntries >= 2 || orders.length >= maxOrders) break;
        if (committed + newEntries >= Math.min(MAX_ROUND_TRIPS, paceCap)) break;
        const c = coins.get(mint)!;
        if (c.traded || c.creatorSold || c.createdSlot === null) continue;
        if (batch.slot - c.createdSlot < MIN_AGE_SLOTS) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;

        const win = c.trades.filter((t) => t.slot >= batch.slot - WINDOW_SLOTS);
        const tape = c.tape.filter((t) => t.slot >= batch.slot - WINDOW_SLOTS);
        if (tape.length < 5) continue;
        let net = 0, buys = 0, buySol = 0;
        const buyers = new Map<string, number>();
        for (const t of win) {
          net += t.isBuy ? t.sol : -t.sol;
          if (t.isBuy) { buys++; buySol += t.sol; buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol); }
        }
        if (net < MIN_NET_FLOW_SOL || buys < MIN_BUYS || buyers.size < MIN_BUYERS) continue;
        // Acceleration: the newer half of the window must carry at least as
        // much net inflow as the older half — fading flow is a top, not a sprint.
        const midSlot = batch.slot - WINDOW_SLOTS / 2;
        let oldNet = 0, newNet = 0;
        for (const t of win) {
          const signed = t.isBuy ? t.sol : -t.sol;
          if (t.slot < midSlot) oldNet += signed; else newNet += signed;
        }
        if (newNet < Math.max(0.3, oldNet * 0.8)) continue;
        const topShare = buySol > 0 ? Math.max(...buyers.values()) / buySol : 1;
        if (topShare > MAX_BUYER_SHARE) continue;
        const p0 = tape[0].price;
        const pNow = tape[tape.length - 1].price;
        const pHigh = Math.max(...tape.map((t) => t.price));
        const up = pNow / p0 - 1;
        if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
        const offHigh = 1 - pNow / pHigh;
        const nearHigh = offHigh <= 1 - NEAR_HIGH;
        const boughtDip = offHigh >= DIP_MIN && offHigh <= DIP_MAX && win[win.length - 1]?.isBuy;
        if (!nearHigh && !boughtDip) continue;

        if (tryBuy(mint, FIRST_TRANCHE)) {
          c.traded = true;
          c.entrySlot = batch.slot;
          c.lastBuySlot = batch.slot;
          c.peakValueRatio = 1;
          newEntries++;
        }
      }
    }

    // ---- guardrail probes: only if behind pace late in the window ---------
    const requiredByNow = (GUARDRAIL_COINS * elapsed) / WINDOW_TOTAL_SLOTS;
    if (elapsed > 8000 && committed < requiredByNow - 2 && committed < MAX_ROUND_TRIPS && slotsFree > newEntries) {
      for (const mint of touched) {
        if (orders.length >= maxOrders) break;
        const c = coins.get(mint)!;
        if (c.traded) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < 3) continue;
        if (tryBuy(mint, PROBE_SOL)) {
          c.traded = true;
          c.probe = true;
          c.entrySlot = batch.slot;
          break;
        }
      }
    }

    return orders;
  },
});
