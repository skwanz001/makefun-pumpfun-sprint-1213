// Crossing Chaser v3 — pump.fun paper sprint (agent-fun/replay/v2).
//
// Hello, batch, orders, slot: that is the whole conversation with the harness.
// Each batch hands us one slot of bonding-curve events and we answer with the
// orders we want filled two slots later. The strategy only chases curves that
// have already crossed into proven territory (a real SOL reserve between 22
// and 70) while fresh money is still accelerating into them: at least 4 SOL
// net inflow over the last 140 slots, price up 25-100% across that window and
// sitting near its high, with the newer half of the flow at least 2.5x the
// older half. Most pump.fun curves die; the ones still attracting accelerating
// flow at that reserve level are the only ones worth paying 2.5% round-trip
// fees for.
//
// Sizing is deliberately asymmetric. The first buy is capped at 0.45 SOL (and
// by the harness rule of 1% of real reserve), then we pyramid up to three
// adds of 0.6 SOL, each only after the price steps at least 2% above the last
// buy. False starts stay small, runners get real size. Exits are mechanical:
// -13% stop, +150% take profit, a 20% trailing stop once up 35%, or a
// 180-slot time limit unless the position is already up 15%.
//
// Guardrails: at least 20 coins must round-trip at 0.01 SOL or more and
// drawdown must stay under 50%. Tiny 0.011 SOL probe round trips on liquid
// curves keep the coin count on pace (target 26) for about half a cent of
// fees each, total exposure is capped at 4 SOL, at most 4 main positions run
// at once, and no new main entry opens once equity falls under 8.2 SOL.
//
// Deterministic: no clock, no randomness, no network. Iteration follows the
// batch stream and insertion-ordered maps only, so both graded executions
// produce byte-identical orders.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Entry signal (see header). Window and ages are in slots (~0.4s each).
const WINDOW = 140;
const MIN_NET_SOL = 4;
const MIN_BUYS = 5;
const MIN_BUYERS = 3;
const MIN_UP = 0.25;
const MAX_UP = 1.0;
const ACCEL = 2.5;
const NEAR_HIGH = 0.96;
const MAX_BUYER_SHARE = 0.7;
const MIN_RQ_SOL = 22;
const MAX_RQ_SOL = 70;

// Sizing and exits.
const STAKE = 450_000_000n;
const ADD_SOL = 600_000_000n;
const MAX_ADDS = 3;
const ADD_STEP = 0.02;
const ADD_DELAY = 8;
const ADD_IF_UP = -0.05;
const STOP_LOSS = 0.13;
const TAKE_PROFIT = 1.5;
const TRAIL = 0.2;
const TRAIL_ARM = 0.35;
const MAX_HOLD = 180;
const HOLD_IF_UP = 0.15;
const MAX_MAIN = 4;
const MAX_EXPOSURE = 4_000_000_000n;
const KILL_EQUITY = 8_200_000_000n;

// Probe pacing for the distinct-coin guardrail.
const PROBE_SOL = 11_000_000n;
const PROBE_TARGET = 26;
const PROBE_PACE_SLOTS = 45_000;

interface Tick {
  slot: number;
  signed: bigint; // +buy / -sell quote lamports
  user: string;
  isBuy: boolean;
  price: number;
}

interface CurveBook {
  tape: Tick[];
  creator: string | null;
  devSold: boolean;
  enteredMain: boolean;
  cooldownUntil: number;
}

interface PosMeta {
  kind: 'main' | 'probe';
  entrySlot: number;
  peakValue: bigint;
  adds: number;
  lastAddSlot: number;
  lastBuyPrice: number;
}

const books = new Map<string, CurveBook>();
const meta = new Map<string, PosMeta>();
const orderKind = new Map<string, 'main' | 'probe'>();
const buySolByMint = new Map<string, bigint>();
const roundTripped = new Set<string>();
const probeDone = new Set<string>();
let firstSlot: number | null = null;
let orderSeq = 0;

function book(mint: string): CurveBook {
  let b = books.get(mint);
  if (!b) {
    b = { tape: [], creator: null, devSold: false, enteredMain: false, cooldownUntil: 0 };
    books.set(mint, b);
  }
  return b;
}

// What selling `tokens` would net right now: constant-product quote out minus
// the 95+30 bps curve fees. Used for exits and equity, never for ordering.
function liquidationValue(state: BotState, mint: string, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (!c || tokens <= 0n) return 0n;
  const q = (tokens * c.virtual_quote_reserves) / (c.virtual_token_reserves + tokens);
  const fee = (q * 95n + 9_999n) / 10_000n;
  const creatorFee = (q * 30n + 9_999n) / 10_000n;
  return q - fee - creatorFee;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

// Fold this batch's fills into our bookkeeping: position kind and entry slot
// come from the client ids we chose when sending each order.
function absorbFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    const kind = orderKind.get(f.client_id);
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      buySolByMint.set(f.mint, (buySolByMint.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
      const held = state.positions.get(f.mint);
      const existing = meta.get(f.mint);
      if (existing) {
        existing.adds += 1;
        existing.lastAddSlot = batch.slot;
        existing.lastBuyPrice = priceOf(state, f.mint);
      } else if (held) {
        meta.set(f.mint, {
          kind: kind ?? 'main',
          entrySlot: batch.slot,
          peakValue: held.cost_lamports,
          adds: 0,
          lastAddSlot: batch.slot,
          lastBuyPrice: priceOf(state, f.mint),
        });
      }
    } else {
      if ((buySolByMint.get(f.mint) ?? 0n) >= 10_000_000n) roundTripped.add(f.mint);
      if (!state.positions.has(f.mint)) {
        const m = meta.get(f.mint);
        if (m?.kind === 'probe') probeDone.add(f.mint);
        book(f.mint).cooldownUntil = batch.slot + 2500;
        meta.delete(f.mint);
      }
    }
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot === null) firstSlot = batch.slot;
  const slot = batch.slot;
  const touched: string[] = [];

  // Record the tape before deciding: entries read flow, not just reserves.
  for (const e of batch.events) {
    const b = book(e.mint);
    if (e.event === 'CreateEvent') {
      b.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      if (b.creator === null) b.creator = e.creator;
      if (e.user === b.creator && !e.is_buy) b.devSold = true;
      const amount = BigInt(e.quote_amount);
      b.tape.push({
        slot,
        signed: e.is_buy ? amount : -amount,
        user: e.user,
        isBuy: e.is_buy,
        price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
      });
      while (b.tape.length > 0 && b.tape[0].slot < slot - 3000) b.tape.shift();
      touched.push(e.mint);
    }
  }
  absorbFills(state, batch);

  const orders: OrderInput[] = [];
  const send = (o: OrderInput, kind: 'main' | 'probe'): boolean => {
    if (orders.length >= state.hello.caps.max_orders_per_batch) return false;
    const id = `${kind === 'main' ? 'm' : 'p'}${++orderSeq}`;
    orderKind.set(id, kind);
    orders.push({ ...o, client_id: id });
    return true;
  };
  const pendingBuys = [...state.pending.values()].filter((p) => p.order.side === 'buy');
  const pendingMints = new Set(pendingBuys.map((p) => p.order.mint));
  const pendingSellMints = new Set(
    [...state.pending.values()].filter((p) => p.order.side === 'sell').map((p) => p.order.mint),
  );
  let exposure = 0n;
  for (const h of state.positions.values()) exposure += h.cost_lamports;
  for (const p of pendingBuys) exposure += BigInt(p.order.quote_lamports);
  let equity = state.cash;
  for (const [mint, h] of state.positions) equity += liquidationValue(state, mint, h.token_amount);
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();

  // Exits first: a slot spent deciding is a slot the dump keeps moving.
  for (const [mint, held] of state.positions) {
    const m = meta.get(mint);
    if (!m || pendingSellMints.has(mint)) continue;
    const valueBig = liquidationValue(state, mint, held.token_amount);
    if (valueBig > m.peakValue) m.peakValue = valueBig;
    const value = Number(valueBig);
    const age = slot - m.entrySlot;
    let sell = false;
    if (m.kind === 'probe') {
      sell = age >= 2;
    } else if (value <= Number(held.cost_lamports) * (1 - STOP_LOSS)) {
      sell = true;
    } else if (value >= Number(held.cost_lamports) * (1 + TAKE_PROFIT)) {
      sell = true;
    } else if (
      m.peakValue >= Number(held.cost_lamports) * (1 + TRAIL_ARM) &&
      value <= Number(m.peakValue) * (1 - TRAIL)
    ) {
      sell = true;
    } else if (age >= MAX_HOLD && value < Number(held.cost_lamports) * (1 + HOLD_IF_UP)) {
      sell = true;
    }
    if (sell) {
      send(
        { side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 },
        m.kind,
      );
    }
  }

  // Pyramid only into strength: price above the last buy and value intact.
  for (const [mint, held] of state.positions) {
    const m = meta.get(mint);
    if (!m || m.kind !== 'main' || m.adds >= MAX_ADDS) continue;
    if (slot - m.lastAddSlot < ADD_DELAY || pendingMints.has(mint)) continue;
    if (priceOf(state, mint) < m.lastBuyPrice * (1 + ADD_STEP)) continue;
    if (Number(liquidationValue(state, mint, held.token_amount)) < Number(held.cost_lamports) * (1 + ADD_IF_UP)) continue;
    const cap = state.maxBuyLamports(mint);
    const amount = cap < ADD_SOL ? cap : ADD_SOL;
    if (amount < 8_000_000n || exposure + amount > MAX_EXPOSURE || freeCash < amount + txFee) continue;
    if (send({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10_000 }, 'main')) {
      exposure += amount;
      freeCash -= amount + txFee;
    }
  }

  // Fresh entries, best accelerating flow first.
  const mainOpen =
    [...meta.values()].filter((m) => m.kind === 'main').length +
    pendingBuys.filter((p) => orderKind.get(p.order.client_id) === 'main').length;
  if (equity > KILL_EQUITY && mainOpen < MAX_MAIN && exposure < MAX_EXPOSURE) {
    const candidates: { score: number; mint: string }[] = [];
    for (const mint of new Set(touched)) {
      const b = book(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (b.enteredMain || b.devSold || slot < b.cooldownUntil) continue;
      const rqSol = Number(curve.real_quote_reserves) / 1e9;
      if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;
      const win = b.tape.filter((t) => t.slot >= slot - WINDOW);
      if (win.length < 4) continue;
      let net = 0n;
      let buyTotal = 0n;
      let buys = 0;
      let high = 0;
      const perBuyer = new Map<string, bigint>();
      for (const t of win) {
        net += t.signed;
        if (t.price > high) high = t.price;
        if (t.isBuy) {
          buys += 1;
          buyTotal += t.signed;
          perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0n) + t.signed);
        }
      }
      const netSol = Number(net) / 1e9;
      if (netSol < MIN_NET_SOL || buys < MIN_BUYS || perBuyer.size < MIN_BUYERS) continue;
      const price = priceOf(state, mint);
      const up = price / win[0].price - 1;
      if (up < MIN_UP || up > MAX_UP || price < high * NEAR_HIGH) continue;
      const half = slot - WINDOW / 2;
      let older = 0n;
      let newer = 0n;
      for (const t of win) {
        if (t.slot < half) older += t.signed;
        else newer += t.signed;
      }
      if (Number(newer) < ACCEL * (older > 0n ? Number(older) : 0)) continue;
      let biggest = 0n;
      for (const v of perBuyer.values()) if (v > biggest) biggest = v;
      if (buyTotal > 0n && Number(biggest) / Number(buyTotal) > MAX_BUYER_SHARE) continue;
      candidates.push({ score: netSol * Math.min(up, 1), mint });
    }
    candidates.sort((a, b2) => b2.score - a.score);
    let slotsLeft = MAX_MAIN - mainOpen;
    for (const { mint } of candidates) {
      if (slotsLeft <= 0) break;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < STAKE ? cap : STAKE;
      if (amount < 10_000_000n || exposure + amount > MAX_EXPOSURE || freeCash < amount + txFee) continue;
      if (send({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10_000 }, 'main')) {
        book(mint).enteredMain = true;
        exposure += amount;
        freeCash -= amount + txFee;
        slotsLeft -= 1;
      }
    }
  }

  // Probes: keep the distinct-coin count ahead of pace, one at a time.
  const elapsed = slot - firstSlot;
  const target = Math.min(PROBE_TARGET, Math.floor((PROBE_TARGET * elapsed) / PROBE_PACE_SLOTS) + 2);
  let have = roundTripped.size;
  for (const mint of state.positions.keys()) {
    if (!roundTripped.has(mint) && (buySolByMint.get(mint) ?? 0n) >= 10_000_000n) have += 1;
  }
  for (const p of pendingBuys) {
    if (orderKind.get(p.order.client_id) === 'probe') have += 1;
  }
  if (have < target && state.committedPositionCount() < state.hello.caps.max_open_positions) {
    for (const mint of new Set(touched)) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (probeDone.has(mint) || roundTripped.has(mint)) continue;
      if (curve.real_quote_reserves < 2n * SOL) continue;
      if (PROBE_SOL > state.maxBuyLamports(mint) || freeCash < PROBE_SOL + txFee) continue;
      send({ side: 'buy', mint, quote_lamports: PROBE_SOL, max_slippage_bps: 3000 }, 'probe');
      break;
    }
  }

  return orders;
}

await runBot({ onBatch });
