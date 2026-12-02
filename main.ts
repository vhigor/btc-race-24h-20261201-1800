import { createInterface } from 'node:readline';

type U64 = string;
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64; v: U64 | null; o_depth: U64[]; c_depth: U64[] }
interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null }
interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: { cash_quote_units: U64; positions: { symbol: string; qty: U64; cost_quote_units: U64 }[]; equity_quote_units: U64 };
}
interface Done { type: 'done'; seq: number; reason: string; account: Batch['account'] }

const SYMBOL = 'CBBTC';
const FAST = 8;
const SLOW = 40;
const MOM_BARS = 25;
const ENTRY_MOM_BPS = 18;
const TRAIL_BPS = 260;
const COOLDOWN_BARS = 45;
const MIN_HOLD_BARS = 20;
const BUY_BPS = 9000;
const MAX_SLIPPAGE_BPS = 250;

let hello: Hello | null = null;
let priceScale = 5;
let quoteScale = 6;
let minNotional = 1_000_000n;
let warmupBars = 0;
let closes: number[] = [];
let emaFast = 0;
let emaSlow = 0;
let peakClose = 0;
let cooldownUntil = -1;
let filledTrades = 0;
let sentBuy = false;
let entrySeq = -999;

function ema(prev: number, value: number, period: number): number {
  if (prev === 0) return value;
  const k = 2 / (period + 1);
  return value * k + prev * (1 - k);
}

function momentumBps(): number {
  if (closes.length <= MOM_BARS) return 0;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - MOM_BARS];
  return then === 0 ? 0 : (now / then - 1) * 10_000;
}

function reply(seq: number, orders: unknown[]): void {
  process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
}

function positionQty(batch: Batch): bigint {
  const p = batch.account.positions.find((x) => x.symbol === SYMBOL);
  return p ? BigInt(p.qty) : 0n;
}

function decide(batch: Batch): unknown[] {
  if (!hello) return [];
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (!bar) return [];
  const close = Number(BigInt(bar.c)) / 10 ** priceScale;
  closes.push(close);
  if (closes.length > 400) closes = closes.slice(-400);
  emaFast = ema(emaFast, close, FAST);
  emaSlow = ema(emaSlow, close, SLOW);
  filledTrades += batch.fills.filter((f) => f.status === 'filled').length;

  if (batch.seq < warmupBars) return [];
  const qty = positionQty(batch);
  const cash = BigInt(batch.account.cash_quote_units);
  const equity = BigInt(batch.account.equity_quote_units);
  const mom = momentumBps();

  if (qty > 0n) {
    peakClose = Math.max(peakClose, close);
    const trailBps = peakClose === 0 ? 0 : (close / peakClose - 1) * 10_000;
    const heldLongEnough = batch.seq - entrySeq >= MIN_HOLD_BARS;
    if (heldLongEnough && trailBps <= -TRAIL_BPS) {
      cooldownUntil = batch.seq + COOLDOWN_BARS;
      peakClose = 0;
      sentBuy = false;
      entrySeq = -999;
      return [{ side: 'sell', client_id: `s${batch.seq}`, symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  peakClose = 0;
  if (batch.seq <= cooldownUntil) return [];
  const trendUp = closes.length >= SLOW && emaFast > emaSlow && close > emaSlow && mom >= ENTRY_MOM_BPS;
  const fallback = filledTrades === 0 && !sentBuy && batch.seq >= 1200;
  if (!trendUp && !fallback) return [];

  const targetBps = fallback && !trendUp ? 500n : BigInt(BUY_BPS);
  let notional = (equity * targetBps) / 10_000n;
  const cashCap = (cash * 98n) / 100n;
  if (notional > cashCap) notional = cashCap;
  if (notional < minNotional) return [];
  sentBuy = true;
  entrySeq = batch.seq;
  peakClose = close;
  return [{ side: 'buy', client_id: `b${batch.seq}`, symbol: SYMBOL, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line) as Hello | Batch | Done;
  if (msg.type === 'hello') {
    hello = msg;
    const s = msg.symbols.find((x) => x.symbol === SYMBOL) ?? msg.symbols[0];
    priceScale = s.price_scale;
    quoteScale = msg.capital.quote_scale;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    warmupBars = msg.warmup_bars ?? 0;
  } else if (msg.type === 'batch') {
    reply(msg.seq, decide(msg));
  } else if (msg.type === 'done') {
    break;
  }
}
