// Pump.fun 6H paper sprint bot — probe the liquid coins, let winners run.
//
// What the dev window actually shows (kit dataset src-calib, 1,222 coins):
//   * A strict launch sniper (creator bought nothing in the create slot, no
//     other buyer yet, age <= 1, real reserves 1.5-30 SOL) buys ~nothing:
//     real reserves only reach 1.5 SOL once somebody trades, and any trade
//     trips the creator-buy / buyer filters. The Dec-8 bot's 25 coins came
//     from its probes, not its sniper.
//   * Buying AFTER a 2x run-up is the worst profile (-1.34 SOL in sim):
//     the spike is the top; the coin retraces. Momentum chasing pays the top.
//   * The initial spike lands in the first 1-2 slots, before our fill
//     (2-slot latency). We cannot buy the spike.
//   * What survives is the probe: buy a liquid, actively-traded coin at the
//     guardrail minimum (0.01 SOL) and HOLD it with a trailing stop instead
//     of selling it back at once. The Dec-8 bot sold its probes immediately
//     and its one winner was capped at +25% by a take-profit; clean coins
//     reach 2x (22%), 3x (11%), 5x (5%), 10x (2%), and runners stay
//     elevated (median keeps 81% of peak 20 slots later), so the trailing
//     stop is what lets a probe pay for the losers.
// So: probes are the workhorse (one per batch, 0.01 SOL, any liquid coin
// with a trade in this batch), the strict sniper stays as a free option
// (it may fire in the final window), and every position exits on a trailing
// stop (arm +10%, trail -10%; runners past +50% get a -30% trail), a -5%
// stop, a 100-slot max hold, or a dev sell. No take-profit.
//
// Deterministic: no clock, no random, no env. Same input -> same orders.

import { runBot, LAMPORTS_PER_SOL, BPS, type Batch, type BotState, type Curve, type Order } from './vendor/agentfun-bot.ts';

// ---- tunables ------------------------------------------------------------
const STAKE_SOL = 0.1;            // sniper buy per coin (capped by 1% of real reserves)
const MIN_BUY_SOL = 0.005;        // skip a buy smaller than this
const MIN_RQ_SOL = 1.5;           // real reserves must be at least this
const MAX_RQ_SOL = 30;            // ... and at most this (sniper only)
const MAX_AGE_SLOTS = 1;          // sniper only buys launches this fresh
const MAX_DEV_BUY_SOL = 0;        // sniper: creator must not have bought in the create slot
const MAX_BUYERS = 0;             // sniper: nobody else may have bought yet
const BUY_SLIPPAGE_BPS = 10_000;  // tolerate the fill landing on a moved curve

const STOP_BPS = 500;             // -5% hard stop: cut the dead coins fast
const TRAIL_ARM_BPS = 1_000;      // trailing stop arms once up +10%
const TRAIL_BPS = 1_000;          // ... then exits on a -10% fall from the best
const RUNNER_ARM_BPS = 5_000;     // past +50% the coin is a runner ...
const RUNNER_TRAIL_BPS = 3_000;   // ... and gets a -30% trail so it can breathe
const MAX_HOLD_SLOTS = 100;       // non-runners are forced out after this
const FLOW_WINDOW_SLOTS = 10;     // recent-flow window for the stale check
const STALE_SLOTS = 1_000_000;    // effectively off: a dead coin costs nothing
                                  // while nobody trades it (price cannot move)

const PROBE_SOL = 0.01;           // guardrail-minimum probe size
const TARGET_COINS = 25;          // aim for this many distinct coins
const MAX_PROBES_PER_BATCH = 1;   // spread probes out instead of bunching them
const MIN_PROBE_RUNUP_BPS = 5_000; // probe only a coin up 0.5x-5x from create:
const MAX_PROBE_RUNUP_BPS = 50_000; // above 5x it already ran (retrace risk),
                                  // below 0.5x it already died.

// ---- bonding-curve quotes (constant product, from the kit RULES) ---------
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const feeOf = (amount: bigint, bps: bigint) => ceilDiv(amount * bps, BPS);

function feesOf(c: Curve): { p: bigint; cr: bigint } {
  // The landing trade's fees when known, else the 95/30 bps fallback.
  const t = (c as unknown as { lastTrade?: { fee_basis_points?: bigint; creator_fee_basis_points?: bigint } }).lastTrade;
  if (t !== undefined && t.fee_basis_points !== undefined && BigInt(t.fee_basis_points) > 0n) {
    return { p: BigInt(t.fee_basis_points), cr: BigInt(t.creator_fee_basis_points ?? 0n) };
  }
  return { p: 95n, cr: 30n };
}

function quoteBuy(spend: bigint, c: Curve): { tokens: bigint; paid: bigint } {
  const { p, cr } = feesOf(c);
  const net0 = (spend * BPS) / (BPS + p + cr);
  const fee = feeOf(net0, p);
  const cf = feeOf(net0, cr);
  const over = net0 + fee + cf > spend ? net0 + fee + cf - spend : 0n;
  const q = net0 - over;
  if (q <= 1n) return { tokens: 0n, paid: 0n };
  const t = ((q - 1n) * c.virtual_token_reserves) / (c.virtual_quote_reserves + q - 1n);
  if (t > c.real_token_reserves) {
    const tc = c.real_token_reserves;
    if (tc === 0n) return { tokens: 0n, paid: 0n };
    const qq = (tc * c.virtual_quote_reserves) / (c.virtual_token_reserves - tc) + 1n;
    const f2 = feeOf(qq, p);
    const c2 = feeOf(qq, cr);
    return { tokens: tc, paid: qq + f2 + c2 };
  }
  return { tokens: t, paid: q + fee + cf };
}

function quoteSell(tokens: bigint, c: Curve): { proceeds: bigint; gross: bigint } {
  const { p, cr } = feesOf(c);
  const q = (tokens * c.virtual_quote_reserves) / (c.virtual_token_reserves + tokens);
  const fee = feeOf(q, p);
  const cf = feeOf(q, cr);
  return { proceeds: q - fee - cf, gross: q };
}

// ---- per-coin tape --------------------------------------------------------
interface Tape {
  mint: string;
  createdSlot: number;
  creator: string;
  vq0: bigint; // virtual quote reserves at creation (for the run-up)
  vt0: bigint; // virtual token reserves at creation
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<string>;
  trades: number;
  recentBuys: { slot: number; sol: bigint }[];
  recentSells: { slot: number; sol: bigint }[];
  done: boolean; // aged out / entered / ruled out for this run
}

interface Held {
  mint: string;
  basis: bigint;    // cost + tx paid to enter
  best: bigint;     // best mark value seen (net of tx)
  enteredSlot: number;
  probed: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const tradedThisBatch = new Set<string>();
const distinctBought = new Set<string>();

function readEvents(batch: Batch): void {
  tradedThisBatch.clear();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      tapes.set(e.mint, {
        mint: e.mint,
        createdSlot: e.slot,
        creator: e.creator,
        vq0: BigInt(e.virtual_quote_reserves),
        vt0: BigInt(e.virtual_token_reserves),
        devBuy: 0n,
        devSold: false,
        buyers: new Set(),
        trades: 0,
        recentBuys: [],
        recentSells: [],
        done: false,
      });
    } else if (e.event === 'TradeEvent') {
      const t = tapes.get(e.mint);
      if (t === undefined) continue;
      t.trades += 1;
      tradedThisBatch.add(e.mint);
      const sol = BigInt(e.sol_amount);
      const isDev = e.user === t.creator;
      if (e.is_buy) {
        if (isDev && e.slot === t.createdSlot) t.devBuy += sol;
        else if (!isDev) t.buyers.add(e.user);
        t.recentBuys.push({ slot: e.slot, sol });
      } else {
        if (isDev) t.devSold = true;
        t.recentSells.push({ slot: e.slot, sol });
      }
    }
  }
  // Prune the flow window so the tape stays small.
  for (const t of tapes.values()) {
    const cut = batch.slot - FLOW_WINDOW_SLOTS;
    while (t.recentBuys.length > 0 && t.recentBuys[0]!.slot < cut) t.recentBuys.shift();
    while (t.recentSells.length > 0 && t.recentSells[0]!.slot < cut) t.recentSells.shift();
  }
}

// Mark value of a holding right now (net of the sell's tx fee).
function markValue(state: BotState, mint: string): bigint | null {
  const pos = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (pos === undefined || c === undefined || pos.token_amount === 0n) return null;
  if (c.complete) return 0n;
  const sq = quoteSell(pos.token_amount, c);
  if (sq.proceeds <= 0n) return 0n;
  const v = sq.proceeds - state.txFeeLamports();
  return v > 0n ? v : 0n;
}

function pendingBuy(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'buy') return true;
  }
  return false;
}

function exits(state: BotState, out: Order[]): void {
  for (const [mint, h] of [...held.entries()]) {
    const pos = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (pos === undefined || pos.token_amount === 0n) {
      // Do not drop a coin whose buy is still in flight (fills land 2 slots
      // after the decision): the fill handler needs this tracker to set the
      // real basis. Only drop it once there is no position and no buy pending.
      if (!pendingBuy(state, mint)) held.delete(mint);
      continue;
    }
    if (c === undefined || c.complete) {
      // The harness flattens completed curves itself; drop the tracker.
      held.delete(mint);
      continue;
    }
    const value = markValue(state, mint);
    if (value === null) continue;
    if (value > h.best) h.best = value;

    const t = tapes.get(mint);
    const devSold = t !== undefined && t.devSold;
    const age = state.slot - h.enteredSlot;
    const isRunner = h.best >= (h.basis * (BPS + BigInt(RUNNER_ARM_BPS))) / BPS;
    const trailBps = isRunner ? RUNNER_TRAIL_BPS : TRAIL_BPS;
    const trailArmed = h.best >= (h.basis * (BPS + BigInt(TRAIL_ARM_BPS))) / BPS;
    const trailHit = trailArmed && value <= (h.best * (BPS - BigInt(trailBps))) / BPS;
    const stopHit = value <= (h.basis * (BPS - BigInt(STOP_BPS))) / BPS;
    const holdExpired = !isRunner && age > MAX_HOLD_SLOTS;

    if (devSold || trailHit || stopHit || holdExpired) {
      out.push({
        client_id: state.clientId(),
        mint,
        side: 'sell',
        token_amount: pos.token_amount.toString(),
        max_slippage_bps: 10_000,
      });
      held.delete(mint);
    }
  }
}

function entries(state: BotState, out: Order[]): void {
  if (out.length >= 16) return;
  const stake = BigInt(Math.round(STAKE_SOL * 1e9));
  const minBuy = BigInt(Math.round(MIN_BUY_SOL * 1e9));
  const minRq = BigInt(Math.round(MIN_RQ_SOL * 1e9));
  const maxRq = BigInt(Math.round(MAX_RQ_SOL * 1e9));
  const maxDevBuy = BigInt(Math.round(MAX_DEV_BUY_SOL * 1e9));

  // The 5-position cap counts held + pending buys; leave one slot free for
  // the probe path so a guardrail coin can always get in.
  const room = 5 - state.committedPositionCount();
  if (room <= 0) return;

  for (const [mint, t] of tapes) {
    if (out.length >= 16 || state.committedPositionCount() >= 5) break;
    if (t.done || held.has(mint)) continue;
    const c = state.curves.get(mint);
    if (c === undefined || c.complete) continue;
    const age = state.slot - t.createdSlot;
    if (age < 0 || age > MAX_AGE_SLOTS) {
      if (age > MAX_AGE_SLOTS) t.done = true;
      continue;
    }
    if (t.devBuy > maxDevBuy) continue;
    if (t.devSold) continue;
    if (t.buyers.size > MAX_BUYERS) continue;
    if (c.real_quote_reserves < minRq || c.real_quote_reserves > maxRq) continue;

    const cap = state.maxBuyLamports(mint);
    if (cap <= 0n) continue;
    let amount = stake < cap ? stake : cap;
    const free = state.freeCashLamports() - state.txFeeLamports();
    if (amount > free) amount = free;
    if (amount < minBuy) continue;

    out.push({
      client_id: state.clientId(),
      mint,
      side: 'buy',
      quote_lamports: amount.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    t.done = true;
    distinctBought.add(mint);
    held.set(mint, {
      mint,
      basis: amount + state.txFeeLamports(),
      best: 0n,
      enteredSlot: state.slot,
      probed: false,
    });
  }
}

function probes(state: BotState, out: Order[]): void {
  // The workhorse: buy any liquid, actively-traded coin at the guardrail
  // minimum and let the trailing stop decide when it leaves. No rug filter
  // here — a coin with 1.5+ SOL of real reserves and a trade in this batch
  // is liquid enough to enter and exit; the stop limits the downside to
  // ~8% of 0.01 SOL and the trail lets a spike pay for the losers.
  // Paced to one per batch so entries spread across the window.
  if (distinctBought.size >= TARGET_COINS) return;
  if (state.committedPositionCount() >= 5) return;
  const probe = BigInt(Math.round(PROBE_SOL * 1e9));
  const minRq = BigInt(Math.round(MIN_RQ_SOL * 1e9));
  let sent = 0;
  for (const mint of tradedThisBatch) {
    if (sent >= MAX_PROBES_PER_BATCH || out.length >= 16) break;
    if (state.committedPositionCount() >= 5) break;
    if (held.has(mint) || distinctBought.has(mint)) continue;
    const c = state.curves.get(mint);
    if (c === undefined || c.complete) continue;
    if (c.real_quote_reserves < minRq) continue;
    const t = tapes.get(mint);
    if (t !== undefined && t.vt0 > 0n && c.virtual_token_reserves > 0n) {
      const runupBps = Number((c.virtual_quote_reserves * t.vt0 * BPS) / (c.virtual_token_reserves * t.vq0));
      if (runupBps < MIN_PROBE_RUNUP_BPS || runupBps > MAX_PROBE_RUNUP_BPS) continue;
    }
    if (state.maxBuyLamports(mint) < probe) continue;
    if (state.freeCashLamports() - state.txFeeLamports() < probe) continue;
    out.push({
      client_id: state.clientId(),
      mint,
      side: 'buy',
      quote_lamports: probe.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    distinctBought.add(mint);
    sent += 1;
    held.set(mint, {
      mint,
      basis: probe + state.txFeeLamports(),
      best: 0n,
      enteredSlot: state.slot,
      probed: true,
    });
  }
}

function onBatch(state: BotState, batch: Batch): Order[] {
  readEvents(batch);

  // Track fills: a buy that landed sets the real basis (cost + tx) and the
  // first mark; a sell that landed clears the tracker.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const h = held.get(f.mint);
    if (h === undefined) continue;
    if (f.side === 'buy') {
      const cost = BigInt(f.quote_lamports);
      const tx = BigInt(f.tx_fee_lamports);
      h.basis = cost + tx;
      const v = markValue(state, f.mint);
      h.best = v ?? 0n;
    } else {
      held.delete(f.mint);
    }
  }

  const out: Order[] = [];
  exits(state, out);
  entries(state, out);
  probes(state, out);
  return out;
}

await runBot({ onBatch });
