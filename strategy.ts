// Deterministic momentum scalper for the pump.fun 6h paper replay.
// Paper money only: orders go to the make.fun replay harness, never to a chain.
// Idea: bonding-curve coins that just printed several distinct buyers, dominant
// buy flow and a double-digit price lift tend to keep running for a few minutes;
// coins without that flow mostly bleed fees. So we buy small, only into proven
// flow, and leave fast on take-profit, stop-loss, trailing drop or time.
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const MIN_BUY = 12_000_000n; // 0.012 SOL: above the 0.01 SOL round-trip guardrail
const MAX_BUY = 50_000_000n; // early coins: convexity matters more than fee drag
const WINDOW_SLOTS = 240; // flow lookback, roughly 100 seconds of slots
const TAKE_PROFIT = 2.2;
const STOP_LOSS = 0.74;
const TRAIL_ARM = 1.6;
const TRAIL_DROP = 0.8;
const MAX_HOLD_SLOTS = 1600;
const ENTRY_SPACING_SLOTS = 650; // dev grade showed fee bleed from overtrading
const MAX_ENTRIES = 44;

interface FlowPrint {
  slot: number;
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface CoinTrack {
  prints: FlowPrint[];
  priceAt: { slot: number; price: number }[];
  lastPrice: number;
  enteredSlot: number;
  entryPrice: number;
  peakPrice: number;
  exitSent: boolean;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export class MomentumScalper {
  private tracks = new Map<string, CoinTrack>();
  private traded = new Set<string>();
  private firstSlot = -1;
  private lastEntrySlot = -100000;
  private entryCount = 0;

  private track(mint: string): CoinTrack {
    let t = this.tracks.get(mint);
    if (!t) {
      t = { prints: [], priceAt: [], lastPrice: 0, enteredSlot: -1, entryPrice: 0, peakPrice: 0, exitSent: false };
      this.tracks.set(mint, t);
    }
    return t;
  }

  private ingest(state: BotState, batch: Batch): void {
    if (this.firstSlot < 0) this.firstSlot = batch.slot;
    for (const fill of batch.fills) {
      // A refused or failed buy never opened a round trip: allow one retry.
      if (fill.side === 'buy' && fill.status !== 'filled') this.traded.delete(fill.mint);
      if (fill.side === 'sell' && fill.status !== 'filled') this.track(fill.mint).exitSent = false;
    }
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const t = this.track(e.mint);
      const curve = state.curves.get(e.mint);
      const price = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
      if (price > 0) {
        t.lastPrice = price;
        t.priceAt.push({ slot: e.slot, price });
      }
      const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
      t.prints.push({
        slot: e.slot,
        buySol: e.is_buy ? sol : 0,
        sellSol: e.is_buy ? 0 : sol,
        buyer: e.is_buy ? e.user : null,
      });
      const cutoff = batch.slot - WINDOW_SLOTS * 3;
      while (t.prints.length > 0 && t.prints[0].slot < cutoff) t.prints.shift();
      while (t.priceAt.length > 0 && t.priceAt[0].slot < cutoff) t.priceAt.shift();
    }
  }

  private flow(t: CoinTrack, slot: number): { buy: number; sell: number; buys: number; buyers: number } {
    let buy = 0;
    let sell = 0;
    let buys = 0;
    const buyers = new Set<string>();
    for (const p of t.prints) {
      if (p.slot < slot - WINDOW_SLOTS) continue;
      buy += p.buySol;
      sell += p.sellSol;
      if (p.buySol > 0) {
        buys += 1;
        if (p.buyer) buyers.add(p.buyer);
      }
    }
    return { buy, sell, buys, buyers: buyers.size };
  }

  private lift(t: CoinTrack, slot: number): number {
    if (t.lastPrice <= 0 || t.priceAt.length === 0) return 1;
    let base = t.priceAt[0].price;
    for (const p of t.priceAt) {
      if (p.slot <= slot - WINDOW_SLOTS) base = p.price;
      else break;
    }
    return base > 0 ? t.lastPrice / base : 1;
  }
  private exits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, holding] of state.positions) {
      const t = this.track(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || t.exitSent) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (t.entryPrice <= 0) {
        t.entryPrice = price;
        t.enteredSlot = batch.slot;
        t.peakPrice = price;
      }
      if (price > t.peakPrice) t.peakPrice = price;
      const ratio = price / t.entryPrice;
      const held = batch.slot - t.enteredSlot;
      const f = this.flow(t, batch.slot);
      const flowDead = held > 180 && f.sell > f.buy * 1.6 && f.sell > 0.8;
      const trailing = t.peakPrice / t.entryPrice >= TRAIL_ARM && price <= t.peakPrice * TRAIL_DROP;
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || trailing || flowDead || held >= MAX_HOLD_SLOTS) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 1500 });
        t.exitSent = true;
      }
    }
  }

  private entries(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const slots = Math.max(0, batch.slot - this.firstSlot);
    const progress = Math.min(1, slots / 54000);
    // Relax late only as much as the 20-coin guardrail needs.
    const need = Math.max(0, 22 - this.traded.size);
    const late = progress > 0.55 && need > 6;
    const veryLate = progress > 0.8 && need > 0;
    if (this.entryCount >= MAX_ENTRIES) return;
    if (!veryLate && batch.slot - this.lastEntrySlot < ENTRY_SPACING_SLOTS) return;
    const minBuyFlow = veryLate ? 0.5 : late ? 0.7 : 0.9;
    const minBuyers = veryLate ? 2 : 3;
    const minLift = veryLate ? 1.03 : late ? 1.08 : 1.18;
    const maxReal = veryLate ? 90 : 14;

    interface Candidate { mint: string; score: number; size: bigint }
    const candidates: Candidate[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || this.traded.has(mint) || state.positions.has(mint)) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < (veryLate ? 3 : 1.5) || realSol > maxReal) continue;
      if (batch.slot - curve.reserves_slot > 60) continue;
      const t = this.tracks.get(mint);
      if (!t) continue;
      const f = this.flow(t, batch.slot);
      if (f.buy < minBuyFlow || f.buyers < minBuyers || f.buys < minBuyers + 1) continue;
      if (f.sell > f.buy * 0.35) continue;
      const lift = this.lift(t, batch.slot);
      if (lift < minLift || lift > 2.1) continue;
      const cap = state.maxBuyLamports(mint);
      let size = (cap * 9n) / 10n;
      if (size > MAX_BUY) size = MAX_BUY;
      if (size < MIN_BUY) continue;
      const score = f.buy * Math.min(lift, 1.8) * f.buyers;
      candidates.push({ mint, score, size });
    }
    candidates.sort((a, b) => b.score - a.score);
    let committed = state.committedPositionCount();
    for (const c of candidates) {
      if (committed >= state.hello.caps.max_open_positions) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.freeCashLamports() < c.size + state.txFeeLamports() * 4n) break;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.size, max_slippage_bps: 1200 });
      const t = this.track(c.mint);
      t.enteredSlot = batch.slot;
      t.entryPrice = t.lastPrice;
      t.peakPrice = t.lastPrice;
      t.exitSent = false;
      this.traded.add(c.mint);
      this.lastEntrySlot = batch.slot;
      this.entryCount += 1;
      committed += 1;
      break; // one new position per spacing window
    }
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.ingest(state, batch);
    const orders: OrderInput[] = [];
    this.exits(state, batch, orders);
    this.entries(state, batch, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }
}
