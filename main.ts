// Pump.fun 6H paper sprint bot (Dec 16 window).
//
// Protocol shape: the harness sends a hello message first (capital, caps,
// fees, latency in slots), then one batch per slot carrying that slot's
// events, marks and fills; we answer each batch with orders. Orders decided
// on a batch fill a couple of slots later, so buys carry a slippage cap and
// exits are sent wide so a stop actually fills instead of being refused.
//
// What the dev window taught us (first version, graded locally): buying
// young coins on generic "momentum" (a few buyers, buy volume dominating,
// price up a little) lost about 0.32 SOL per SOL staked across ~490 trades.
// Almost every fresh coin dies; early enthusiasm is mostly exit liquidity
// for the creator. The one robust pattern was reserve depth: coins whose
// real SOL reserve had already climbed past roughly 25-30 SOL kept running
// toward completion often enough, and far enough, to pay for the losers.
// That makes sense mechanically: reaching that depth takes sustained real
// buying, the curve is a third of the way to migration, and completion
// itself closes the position at a high price.
//
// Slot-level analysis (entries priced two slots after the decision batch,
// as the harness fills them) killed the pure reserve-crossing idea too:
// by the time a batch shows 28 SOL of reserve, the price has already run.
// The one cohort that stayed near breakeven or better was breadth: coins
// that had attracted at least ~50 distinct buyer wallets while still young
// and holding at least 10 SOL of real reserve. Fifty separate wallets is
// hard to fake cheaply and means real distribution, not one bundled dev
// buy. So this bot has two tiers:
//   Tier A (the money): >= 60 distinct buyers, real reserve >= 10 SOL,
//     age <= 1500 slots, price still within 20% of its peak. Stake up to
//     the per-mint cap (1% of real reserve), capped at 0.5 SOL.
//   Tier B (breadth): >= 30 distinct buyers and >= 5 SOL reserve, small
//     0.03 SOL stake, only while at most two positions are committed, so
//     it never blocks tier A. It keeps the distinct-coin guardrail
//     comfortably met in a 6-hour final window and can be upgraded: if a
//     tier-B coin later reaches tier-A breadth, we add a tier-A buy on top.
// Exits are quick, because the edge (if any) decays in minutes: tier A
// takes half off at +18%, trails the rest, hard stop at -8%, time stop
// after 300 slots. Tier B is quicker and tighter. No averaging
// down, one tier-A entry per coin, and a hard cap on exit attempts so a
// dust position can never spin sell orders batch after batch.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables -------------------------------------------------------------
const A_MIN_RESERVE = 10_000_000_000n; // 10 SOL real reserve
const A_MAX_RESERVE = 72_000_000_000n; // beyond this, completion is priced in
const A_MIN_BUYERS = 60; // distinct buyer wallets: the breadth signal
const A_MAX_AGE_SLOTS = 1_500;
const A_MAX_STAKE = 500_000_000n; // 0.5 SOL
const A_MIN_STAKE = 80_000_000n;
const A_SLIPPAGE_BPS = 1_500;

const B_MIN_RESERVE = 5_000_000_000n; // 5 SOL real reserve
const B_MIN_BUYERS = 30;
const B_MAX_AGE_SLOTS = 1_000;
const B_STAKE = 30_000_000n; // 0.03 SOL, above the 0.01 guardrail minimum
const B_SLIPPAGE_BPS = 2_500;
const B_MAX_COMMITTED = 2; // only enter B while <=2 positions committed

const NEAR_PEAK = 0.8; // last price at least 80% of peak price
const SELL_SLIPPAGE_BPS = 10_000; // exits must fill
const MAX_EXIT_ATTEMPTS = 4;
const DUST_VALUE_LAMPORTS = 2_000_000; // ignore positions worth < 0.002 SOL

// Exit rules per tier: [stop, takeHalfAt (0 = full take at takeFullAt),
// takeFullAt, trailArm, trailGiveback, maxHoldSlots, staleSlots, staleBand]
const EXIT_A = {
  stop: 0.92,
  takeHalfAt: 1.18,
  takeFullAt: 0,
  trailArm: 1.12,
  trailGiveback: 0.92,
  maxHold: 300,
  staleAfter: 150,
  staleBand: 1.0,
};
const EXIT_B = {
  stop: 0.88,
  takeHalfAt: 0,
  takeFullAt: 1.28,
  trailArm: 1.18,
  trailGiveback: 0.9,
  maxHold: 450,
  staleAfter: 250,
  staleBand: 1.02,
};

// ---- per-coin bookkeeping -------------------------------------------------
interface Coin {
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  trades: number;
  buyVolume: number;
  sellVolume: number;
  buyers: Set<string>;
  createdSlot: number | null;
  lastTradeSlot: number;
}

interface PositionMeta {
  tier: 'A' | 'B';
  entrySlot: number;
  peakRatio: number;
  tookHalf: boolean;
  exitPending: boolean;
  exitAttempts: number;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, PositionMeta>();
const boughtA = new Set<string>();
const boughtB = new Set<string>();
const retryAfter = new Map<string, number>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      firstPrice: 0,
      lastPrice: 0,
      peakPrice: 0,
      trades: 0,
      buyVolume: 0,
      sellVolume: 0,
      buyers: new Set(),
      createdSlot: null,
      lastTradeSlot: slot,
    };
    coins.set(mint, c);
  }
  return c;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // -- fold fills into our bookkeeping -----------------------------------
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        if (fill.status === 'filled') {
          const tier = boughtA.has(fill.mint) ? 'A' : 'B';
          const meta = positions.get(fill.mint);
          if (!meta) {
            positions.set(fill.mint, {
              tier,
              entrySlot: fill.decided_slot,
              peakRatio: 1,
              tookHalf: false,
              exitPending: false,
              exitAttempts: 0,
            });
          } else if (tier === 'A' && meta.tier === 'B') {
            // Upgrade: fresh entry clock and tier-A exit rules from here.
            meta.tier = 'A';
            meta.entrySlot = fill.decided_slot;
            meta.peakRatio = Math.max(meta.peakRatio, 1);
            meta.tookHalf = false;
          }
        } else {
          // Failed/rejected buy: allow one retry after a short pause, but
          // only if we do not already hold the coin (an upgrade that fails
          // simply leaves the tier-B position as it was).
          if (!state.positions.has(fill.mint)) {
            if (!retryAfter.has(fill.mint)) {
              retryAfter.set(fill.mint, slot + 90);
              boughtA.delete(fill.mint);
              boughtB.delete(fill.mint);
            }
          } else {
            boughtA.delete(fill.mint);
          }
        }
      } else {
        const meta = positions.get(fill.mint);
        if (meta) meta.exitPending = false;
        if (!state.positions.has(fill.mint)) positions.delete(fill.mint);
      }
    }

    // -- update per-coin stats from events ---------------------------------
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint, slot);
        c.createdSlot = e.slot;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0 && c.firstPrice === 0) c.firstPrice = p;
        if (p > 0) c.lastPrice = p;
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint, slot);
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          if (c.firstPrice === 0) c.firstPrice = p;
          c.lastPrice = p;
          if (p > c.peakPrice) c.peakPrice = p;
        }
        c.trades += 1;
        c.lastTradeSlot = slot;
        const sol = Number(BigInt(e.sol_amount)) / Number(LAMPORTS_PER_SOL);
        if (e.is_buy) {
          c.buyVolume += sol;
          c.buyers.add(e.user);
        } else {
          c.sellVolume += sol;
        }
        touched.add(e.mint);
      }
    }

    // -- exits first --------------------------------------------------------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const meta = positions.get(mint);
      if (!meta || meta.exitPending) continue;
      if (meta.exitAttempts >= MAX_EXIT_ATTEMPTS) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p <= 0 || holding.cost_lamports <= 0n) continue;
      const value = Number(holding.token_amount) * p;
      if (value < DUST_VALUE_LAMPORTS) continue; // flatten/writeoff will handle dust
      const ratio = value / Number(holding.cost_lamports);
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const held = slot - meta.entrySlot;
      const rules = meta.tier === 'A' ? EXIT_A : EXIT_B;

      let sellFraction = 0;
      if (ratio <= rules.stop) sellFraction = 1;
      else if (meta.peakRatio >= rules.trailArm && ratio <= meta.peakRatio * rules.trailGiveback)
        sellFraction = 1;
      else if (rules.takeFullAt > 0 && ratio >= rules.takeFullAt) sellFraction = 1;
      else if (rules.takeHalfAt > 0 && !meta.tookHalf && ratio >= rules.takeHalfAt)
        sellFraction = 0.5;
      else if (held >= rules.maxHold) sellFraction = 1;
      else if (held >= rules.staleAfter && ratio < rules.staleBand) sellFraction = 1;

      if (sellFraction > 0) {
        const tokens =
          sellFraction >= 1 ? holding.token_amount : (holding.token_amount * 50n) / 100n;
        if (tokens > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: tokens,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          meta.exitPending = true;
          meta.exitAttempts += 1;
          if (sellFraction < 1) meta.tookHalf = true;
        }
      }
    }

    // -- entries ------------------------------------------------------------
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports() - txFee * BigInt(orders.length);
    let committed = state.committedPositionCount();

    interface Candidate {
      mint: string;
      tier: 'A' | 'B';
      score: number;
      amount: bigint;
    }
    const candidates: Candidate[] = [];

    for (const mint of touched) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete) continue;
      if (c.createdSlot === null) continue;
      const retry = retryAfter.get(mint);
      if (retry !== undefined && slot < retry) continue;
      if (c.peakPrice <= 0 || c.lastPrice < c.peakPrice * NEAR_PEAK) continue;
      const age = slot - c.createdSlot;
      const reserve = curve.real_quote_reserves;
      const totalVol = c.buyVolume + c.sellVolume;
      const buyShare = totalVol > 0 ? c.buyVolume / totalVol : 0;

      if (
        !boughtA.has(mint) &&
        c.buyers.size >= A_MIN_BUYERS &&
        reserve >= A_MIN_RESERVE &&
        reserve <= A_MAX_RESERVE &&
        age <= A_MAX_AGE_SLOTS
      ) {
        const cap = state.maxBuyLamports(mint);
        const amount = cap < A_MAX_STAKE ? cap : A_MAX_STAKE;
        if (amount >= A_MIN_STAKE) {
          // Prefer deeper reserves and cleaner buy flow; a coin already
          // held at tier B gets a small bonus (its upgrade frees nothing
          // but adds size to a proven runner without using a new slot).
          const score =
            Number(reserve) / 1e9 + buyShare * 10 + (state.positions.has(mint) ? 5 : 0);
          candidates.push({ mint, tier: 'A', score, amount });
          continue;
        }
      }
      if (
        !boughtB.has(mint) &&
        !boughtA.has(mint) &&
        !state.positions.has(mint) &&
        c.buyers.size >= B_MIN_BUYERS &&
        reserve >= B_MIN_RESERVE &&
        age <= B_MAX_AGE_SLOTS &&
        committed <= B_MAX_COMMITTED
      ) {
        const cap = state.maxBuyLamports(mint);
        if (cap >= B_STAKE) {
          candidates.push({
            mint,
            tier: 'B',
            score: Number(reserve) / 1e9 + buyShare * 5,
            amount: B_STAKE,
          });
        }
      }
    }

    // Tier A first, best score first within a tier.
    candidates.sort((a, b) =>
      a.tier === b.tier ? b.score - a.score : a.tier === 'A' ? -1 : 1,
    );
    for (const cand of candidates) {
      if (orders.length >= maxOrders) break;
      const isUpgrade = state.positions.has(cand.mint);
      if (!isUpgrade && committed >= state.hello.caps.max_open_positions) continue;
      if (cand.tier === 'B' && committed > B_MAX_COMMITTED) continue;
      if (freeCash < cand.amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: cand.amount,
        max_slippage_bps: cand.tier === 'A' ? A_SLIPPAGE_BPS : B_SLIPPAGE_BPS,
      });
      if (cand.tier === 'A') boughtA.add(cand.mint);
      else boughtB.add(cand.mint);
      freeCash -= cand.amount + txFee;
      if (!isUpgrade) committed += 1;
    }

    // Housekeeping: forget old coins we never traded and no longer hold.
    if (batch.seq % 2000 === 1999) {
      for (const [mint, c] of coins) {
        if (slot - c.lastTradeSlot > 20_000 && !state.positions.has(mint)) {
          coins.delete(mint);
        }
      }
    }

    return orders;
  },
});
