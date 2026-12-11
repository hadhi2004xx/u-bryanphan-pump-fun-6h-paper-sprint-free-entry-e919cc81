// Clean Launch: a deterministic pump.fun paper-trading bot.
//
// Most bonding curves die and curve fees (about 1.25 percent a side) punish
// churn, so this bot trades one narrow launch pattern and otherwise sits in
// cash. The tell: the first buy on the curve is small, a standard dev buy
// rather than a bundled sniper wall, yet the real SOL reserve still reaches
// material size within a few slots of creation, in few trades, with buy flow
// dominating. Slow launches and wall launches are skipped. One shot per
// coin, sized by the per-batch reserve cap, never averaged into: adding to
// positions was tested repeatedly and always hurt, because adds fill at the
// top of the surge. Exits are mechanical: fixed stop, trailing stop, half
// harvest into strength, flow reversal, staleness, graduation. A drawdown
// guard shrinks new risk, and a breadth rule relaxes entry quality late only
// if the 20-coin round-trip guardrail is at risk. No randomness, no clock,
// no environment reads: the same batches always produce the same orders.

import { writeSync } from 'node:fs';

const SOL = 1_000_000_000;
const TX_FEE = 105_000; // base plus priority, refreshed from hello when present
const FEE_KEEP = 0.9875; // value left after roughly 125 bps of curve fees

interface Flow { slot: number; buy: number; sell: number; nBuy: number; nSell: number }
interface Sample { slot: number; price: number; reserve: number }
interface Coin {
  mint: string; born: number; complete: boolean;
  vQuote: number; vToken: number; rQuote: number; rToken: number;
  lastSlot: number; trades: number; peakPrice: number; firstBuy: number; creator: string;
  buyers: Set<string>; flow: Flow[]; samples: Sample[];
}
interface Held {
  tokens: number; cost: number; since: number; peakRatio: number;
  adds: number; lastAdd: number; entryPrice: number; harvested: number;
}
interface Pending { mint: string; side: string; slot: number; amount: number }
interface Order { side: string; client_id: string; mint: string; quote_lamports?: string; token_amount?: string; max_slippage_bps: number }

const coins = new Map<string, Coin>();
const heldMeta = new Map<string, Held>();
const pending = new Map<string, Pending>();
const cooldown = new Map<string, number>();
const roundTrips = new Set<string>();
const bigBuys = new Set<string>();
let cash = 10 * SOL;
let positions = new Map<string, { tokens: number; cost: number }>();
let maxPositions = 5;
let maxOrders = 16;
let capBps = 100;
let txFee = TX_FEE;
let firstSlot = -1;
let peakEquity = 10 * SOL;
let orderSeq = 0;

function num(x: unknown): number {
  const v = typeof x === 'string' ? Number(x) : (x as number);
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}
function price(c: Coin): number {
  return c.vToken > 0 && c.vQuote > 0 ? c.vQuote / c.vToken : 0;
}
function sellValue(c: Coin, tokens: number): number {
  if (tokens <= 0 || c.vToken <= 0 || c.vQuote <= 0) return 0;
  return (c.vQuote * tokens) / (c.vToken + tokens) * FEE_KEEP - txFee;
}
function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { mint, born: slot, complete: false, vQuote: 0, vToken: 0, rQuote: 0, rToken: 0,
      lastSlot: slot, trades: 0, peakPrice: 0, firstBuy: 0, creator: '', buyers: new Set(), flow: [], samples: [] };
    coins.set(mint, c);
  }
  return c;
}
function prune(c: Coin, slot: number): void {
  while (c.flow.length && c.flow[0].slot < slot - 1600) c.flow.shift();
  while (c.samples.length > 2 && c.samples[0].slot < slot - 2400) c.samples.shift();
}
function flowSince(c: Coin, slot: number, span: number): Flow {
  const out: Flow = { slot, buy: 0, sell: 0, nBuy: 0, nSell: 0 };
  for (const f of c.flow) {
    if (f.slot < slot - span) continue;
    out.buy += f.buy; out.sell += f.sell; out.nBuy += f.nBuy; out.nSell += f.nSell;
  }
  return out;
}
function priceAgo(c: Coin, slot: number, span: number): number {
  let best = 0;
  for (const s of c.samples) {
    if (s.slot <= slot - span) best = s.price;
    else break;
  }
  return best || (c.samples.length ? c.samples[0].price : 0);
}
function freeCash(): number {
  let free = cash;
  for (const p of pending.values()) {
    free -= txFee;
    if (p.side === 'buy') free -= p.amount;
  }
  return free;
}
function pendingMint(mint: string, side: string): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}
function equity(): number {
  let total = cash;
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (c) total += Math.max(0, sellValue(c, pos.tokens));
  }
  return total;
}

function applyEvent(e: any, slot: number, touched: Set<string>): void {
  if (!e || typeof e.mint !== 'string') return;
  const c = coin(e.mint, slot);
  touched.add(e.mint);
  if (e.event === 'CreateEvent') {
    c.born = slot;
    if (typeof e.creator === 'string') c.creator = e.creator;
    c.vToken = num(e.virtual_token_reserves);
    c.vQuote = num(e.virtual_quote_reserves);
    c.rToken = num(e.real_token_reserves);
    c.rQuote = 0;
  } else if (e.event === 'TradeEvent') {
    c.vToken = num(e.virtual_token_reserves);
    c.vQuote = num(e.virtual_quote_reserves);
    c.rToken = num(e.real_token_reserves);
    c.rQuote = num(e.real_quote_reserves);
    c.lastSlot = slot;
    c.trades += 1;
    const amount = num(e.quote_amount) || num(e.sol_amount);
    const f: Flow = { slot, buy: 0, sell: 0, nBuy: 0, nSell: 0 };
    if (e.is_buy) {
      f.buy = amount; f.nBuy = 1;
      if (c.firstBuy === 0) c.firstBuy = amount;
      if (typeof e.user === 'string' && c.buyers.size < 300) c.buyers.add(e.user);
    } else {
      f.sell = amount; f.nSell = 1;
    }
    c.flow.push(f);
    prune(c, slot);
    const p = price(c);
    if (p > c.peakPrice) c.peakPrice = p;
    const last = c.samples[c.samples.length - 1];
    if (!last || slot - last.slot >= 25) c.samples.push({ slot, price: p, reserve: c.rQuote });
  } else if (e.event === 'CompleteEvent') {
    c.complete = true;
  }
}

function decide(slot: number, touched: Set<string>): Order[] {
  const orders: Order[] = [];
  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;
  const drawdown = peakEquity > 0 ? 1 - eq / peakEquity : 0;
  const riskScale = drawdown > 0.28 ? 0 : drawdown > 0.18 ? 0.45 : drawdown > 0.1 ? 0.7 : 1;
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  const breadthNeed = 24 - (roundTrips.size + positions.size);
  const breadthUrgent = breadthNeed > 0 && elapsed > 16000;
  const push = (o: Omit<Order, 'client_id'>, amount: number): void => {
    if (orders.length >= maxOrders) return;
    const id = `o${++orderSeq}`;
    orders.push({ ...o, client_id: id });
    pending.set(id, { mint: o.mint, side: o.side, slot, amount });
  };

  // Exits first: capital and position slots are freed before new risk.
  for (const [mint, pos] of [...positions.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1)) {
    const c = coins.get(mint);
    if (!c || c.complete || pendingMint(mint, 'sell')) continue;
    let meta = heldMeta.get(mint);
    if (!meta) {
      meta = { tokens: pos.tokens, cost: pos.cost, since: slot, peakRatio: 1, adds: 0,
        lastAdd: slot, entryPrice: price(c), harvested: 0 };
      heldMeta.set(mint, meta);
    }
    const value = sellValue(c, pos.tokens);
    const ratio = pos.cost > 0 ? value / pos.cost : 0;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const recent = flowSince(c, slot, 300);
    const sellShare = recent.buy + recent.sell > 0 ? recent.sell / (recent.buy + recent.sell) : 0;
    const heldSlots = slot - meta.since;
    let sellFrac = 0;
    if (ratio <= 0.9) sellFrac = 1;
    else if (meta.peakRatio >= 1.22 && ratio <= meta.peakRatio * 0.82) sellFrac = 1;
    else if (c.rQuote > 80 * SOL) sellFrac = 1;
    else if (sellShare >= 0.72 && recent.sell > 1.2 * SOL && ratio < 1.0) sellFrac = 1;
    else if (slot - c.lastSlot > 2500 && ratio < 1.05) sellFrac = 1;
    else if (heldSlots > 12000 && ratio < 1.1) sellFrac = 1;
    else if (drawdown > 0.25 && ratio < 0.9) sellFrac = 1;
    else if (ratio >= 1.2 && meta.harvested < 1) { sellFrac = 0.5; meta.harvested = 1; }
    if (sellFrac > 0) {
      const tokens = Math.floor(pos.tokens * sellFrac);
      if (tokens > 0 && sellValue(c, tokens) > 2 * txFee) {
        push({ side: 'sell', mint, token_amount: String(tokens), max_slippage_bps: 2500 }, 0); // exits must fill, but not at any price
        if (sellFrac >= 1) cooldown.set(mint, Number.MAX_SAFE_INTEGER); // one shot per coin
        continue;
      }
    }
  }

  // Entries: rank touched coins by tape quality, never by arrival order alone.
  const committed = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') committed.add(p.mint);
  let slotsFree = maxPositions - committed.size;
  if (slotsFree <= 0 || (riskScale === 0 && !breadthUrgent)) return orders;
  interface Cand { c: Coin; score: number; buyShare: number }
  const cands: Cand[] = [];
  for (const mint of touched) {
    if (positions.has(mint) || pendingMint(mint, 'buy')) continue;
    const c = coins.get(mint);
    if (!c || c.complete || (cooldown.get(mint) ?? 0) > slot) continue;
    const reserve = c.rQuote / SOL;
    const minReserve = breadthUrgent ? 2.5 : 5;
    if (reserve < minReserve || reserve > 13) continue;
    // A small first buy is the cleanest launch tell in the dev window: a
    // standard roughly 1 SOL dev buy, not a bundled sniper wall. Coins whose
    // first buy was a wall mean-revert; small-first-buy coins that still
    // reach material reserve carry the right tail.
    if (c.firstBuy <= 0 || c.firstBuy > (breadthUrgent ? 2.2 : 1.15) * SOL) continue;
    if (c.trades < 3 || c.trades > 10) continue;
    if (!breadthUrgent && slot - c.born > 15) continue; // explosive launches only
    if (c.buyers.size < 3) continue;
    const flow = flowSince(c, slot, 400);
    const total = flow.buy + flow.sell;
    if (total <= 0 || flow.nBuy < 3) continue;
    const buyShare = flow.buy / total;
    if (buyShare < (breadthUrgent ? 0.5 : 0.72)) continue;
    let reserveAgo = 0;
    for (const s of c.samples) { if (s.slot <= slot - 300) reserveAgo = s.reserve; else break; }
    if (!breadthUrgent && reserveAgo > 5 * SOL) continue; // crossed into material reserve recently
    const wide = flowSince(c, slot, 1400);
    if (wide.buy + wide.sell > 0 && wide.buy / (wide.buy + wide.sell) < 0.52) continue;
    const p = price(c);
    if (p <= 0 || (c.peakPrice > 0 && p < c.peakPrice * 0.72)) continue;
    const ago = priceAgo(c, slot, 300);
    const momentum = ago > 0 ? p / ago : 1;
    if (momentum < 0.95 || momentum > 3.2) continue;
    const fastAgo = priceAgo(c, slot, 80);
    if (fastAgo > 0 && p / fastAgo > 2.4) continue; // vertical tape: let it cool
    const score = (1.6 - c.firstBuy / SOL) * 2 + Math.log1p(flow.buy / SOL) + buyShare +
      Math.min(c.buyers.size, 40) / 30 + Math.min(reserve, 25) / 40;
    cands.push({ c, score, buyShare });
  }
  cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
  for (const cand of cands) {
    if (slotsFree <= 0 || orders.length >= maxOrders) break;
    const c = cand.c;
    const cap = c.rQuote * capBps / 10000;
    const target = 0.3 * SOL * (breadthUrgent ? 0.4 : riskScale);
    const want = Math.min(cap * 0.97, target, cash * 0.18, freeCash() - txFee);
    const minBuy = breadthUrgent ? 0.012 * SOL : 0.025 * SOL;
    if (want < minBuy) continue;
    push({ side: 'buy', mint: c.mint, quote_lamports: String(Math.floor(want)), max_slippage_bps: 1200 }, want);
    slotsFree -= 1;
  }
  return orders;
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\n');
    if (!line) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === 'hello') {
      cash = num(msg.capital?.lamports) || cash;
      peakEquity = cash;
      maxPositions = num(msg.caps?.max_open_positions) || maxPositions;
      maxOrders = num(msg.caps?.max_orders_per_batch) || maxOrders;
      capBps = num(msg.caps?.max_order_bps_of_real_reserve) || capBps;
      txFee = (num(msg.fees?.base_fee_lamports) + num(msg.fees?.priority_fee_lamports)) || txFee;
    } else if (msg.type === 'batch') {
      const slot = num(msg.slot);
      if (firstSlot < 0) firstSlot = slot;
      for (const f of msg.fills ?? []) {
        pending.delete(f.client_id);
        if (f.status === 'filled' && f.side === 'buy' && num(f.quote_lamports) >= 0.01 * SOL) bigBuys.add(f.mint);
        if (f.status === 'filled' && f.side === 'sell' && bigBuys.has(f.mint)) roundTrips.add(f.mint);
      }
      cash = num(msg.account?.cash_lamports);
      positions = new Map();
      for (const p of msg.account?.positions ?? []) {
        const tokens = num(p.token_amount);
        if (tokens > 0) positions.set(p.mint, { tokens, cost: num(p.cost_lamports) });
      }
      for (const mint of [...heldMeta.keys()]) if (!positions.has(mint)) heldMeta.delete(mint);
      const touched = new Set<string>();
      for (const m of msg.marks ?? []) {
        const c = coin(m.mint, slot);
        c.vToken = num(m.virtual_token_reserves); c.vQuote = num(m.virtual_quote_reserves);
        c.rToken = num(m.real_token_reserves); c.rQuote = num(m.real_quote_reserves);
        touched.add(m.mint);
      }
      for (const e of msg.events ?? []) applyEvent(e, slot, touched);
      let orders: Order[] = [];
      try { orders = decide(slot, touched); } catch { orders = []; }
      writeSync(1, JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.stdin.pause();
      process.exit(0);
    }
  }
});
