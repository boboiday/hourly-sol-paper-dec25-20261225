// Hourly SOL/USDC paper-trading bot for the bars-replay/v1 harness.
//
// Strategy, in one breath: cash by default; buy washed-out dips in small
// slices when a 9-hour drop of at least 3% finally prints an up bar, take
// profit at +3% and cut at -5%; keep a small breakout sleeve so a genuine
// uptrend is not watched from the sidelines; and if the tape is so quiet
// that almost nothing has traded by bar 52, put on small liquid positions
// so the minimum-trade guardrail is met honestly. Every decision is made
// on a closed bar from the batch the harness sends, and the orders in the
// reply fill at the next bar's open, so slice size is kept modest to keep
// pool price impact (which grows with trade size) from eating the edge.

import { createInterface } from 'node:readline';

type Mode = 'dip' | 'trend' | 'act';

interface SymbolInfo {
  symbol: string;
  priceScale: number;
  qtyScale: number;
}

interface Track {
  closes: number[];
  entry: number | null;
  peak: number | null;
  since: number;
  lastBuy: number;
  mode: Mode | null;
  pendingSell: boolean;
}

interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

const DIP_LOOKBACK = 9;
const DIP_THRESHOLD = -0.03;
const DIP_SLICE_USD = 800;
const DIP_TAKE_PROFIT = 0.03;
const STOP_LOSS = -0.05;
const MAX_POSITION_USD = 2400;
const MAX_INVESTED_USD = 7000;
const BREAKOUT_SLICE_USD = 600;
const BREAKOUT_MIN_BAR = 18;
const ACTIVITY_BAR = 52;
const ACTIVITY_SLICE_USD = 450;
const MAX_HOLD_BARS = 36;
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 400;

const symbols = new Map<string, SymbolInfo>();
const tracks = new Map<string, Track>();
let quoteScale = 6;
let filledOrders = 0;
let orderSeq = 0;

function trackFor(symbol: string): Track {
  let track = tracks.get(symbol);
  if (track === undefined) {
    track = {
      closes: [],
      entry: null,
      peak: null,
      since: -999,
      lastBuy: -999,
      mode: null,
      pendingSell: false,
    };
    tracks.set(symbol, track);
  }
  return track;
}

function priceOf(symbol: string, raw: string): number {
  const info = symbols.get(symbol);
  const scale = info === undefined ? 0 : info.priceScale;
  return Number(BigInt(raw)) / 10 ** scale;
}

function positionValueUsd(symbol: string, qtyRaw: string, close: number): number {
  const info = symbols.get(symbol);
  if (info === undefined) return 0;
  const qty = Number(BigInt(qtyRaw)) / 10 ** info.qtyScale;
  return qty * close;
}

function retOver(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const past = closes[closes.length - 1 - bars];
  if (past === undefined || past <= 0) return null;
  return closes[closes.length - 1] / past - 1;
}

function nextClientId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

function buyOrder(symbol: string, usd: number): OrderOut {
  const units = BigInt(Math.round(usd * 10 ** quoteScale));
  return {
    side: 'buy',
    client_id: nextClientId(),
    symbol,
    notional_quote_units: units.toString(),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  };
}

function sellOrder(symbol: string, qtyRaw: string): OrderOut {
  return {
    side: 'sell',
    client_id: nextClientId(),
    symbol,
    qty: qtyRaw,
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  };
}

function noteBuy(track: Track, close: number, heldUsd: number, sliceUsd: number, seq: number, mode: Mode): void {
  if (track.entry === null || heldUsd <= 20) {
    track.entry = close;
    track.since = seq;
    track.peak = close;
    track.mode = mode;
  } else {
    track.entry = (track.entry * heldUsd + close * sliceUsd) / (heldUsd + sliceUsd);
    if (mode === 'trend') track.mode = 'trend';
  }
  track.lastBuy = seq;
}

function shouldExit(track: Track, close: number, seq: number): boolean {
  if (track.entry === null || track.mode === null) return false;
  const ret = close / track.entry - 1;
  if (track.mode === 'act') {
    return ret >= 0.008 || ret <= -0.02 || seq - track.since >= 6;
  }
  if (ret <= STOP_LOSS) return true;
  if (seq - track.since >= MAX_HOLD_BARS) return true;
  if (track.mode === 'dip' && ret >= DIP_TAKE_PROFIT) return true;
  if (track.mode === 'trend') {
    const peak = track.peak ?? close;
    if (ret >= 0.015 && close <= peak * 0.98) return true;
    const mom12 = retOver(track.closes, 12);
    if (mom12 !== null && mom12 < -0.005) return true;
  }
  return false;
}

function decide(batch: any): OrderOut[] {
  const seq: number = batch.seq;
  const orders: OrderOut[] = [];

  for (const fill of batch.fills ?? []) {
    if (fill.status === 'filled') filledOrders += 1;
  }

  const heldQty = new Map<string, string>();
  for (const position of batch.account.positions ?? []) {
    heldQty.set(position.symbol, position.qty);
  }

  for (const bar of batch.bars ?? []) {
    const track = trackFor(bar.symbol);
    track.closes.push(priceOf(bar.symbol, bar.c));
  }

  const cashUsd = Number(BigInt(batch.account.cash_quote_units)) / 10 ** quoteScale;
  const equityUsd = Number(BigInt(batch.account.equity_quote_units)) / 10 ** quoteScale;

  const heldUsd = new Map<string, number>();
  let investedUsd = 0;
  for (const symbol of symbols.keys()) {
    const track = trackFor(symbol);
    const close = track.closes[track.closes.length - 1] ?? 0;
    const qty = heldQty.get(symbol);
    const value = qty === undefined ? 0 : positionValueUsd(symbol, qty, close);
    heldUsd.set(symbol, value);
    investedUsd += value;
    if (value <= 20 && track.pendingSell) {
      track.pendingSell = false;
      track.entry = null;
      track.mode = null;
      track.peak = null;
    }
    if (value > 20 && track.entry !== null) {
      track.peak = Math.max(track.peak ?? close, close);
    }
  }

  // Breadth: how many symbols sit above their close from 12 bars ago.
  let breadth = 0;
  for (const symbol of symbols.keys()) {
    const mom = retOver(trackFor(symbol).closes, 12);
    if (mom !== null && mom > 0) breadth += 1;
  }

  let plannedSpendUsd = 0;
  const tryBuy = (symbol: string, sliceUsd: number, mode: Mode): boolean => {
    const track = trackFor(symbol);
    const close = track.closes[track.closes.length - 1];
    if (close === undefined || close <= 0) return false;
    const held = heldUsd.get(symbol) ?? 0;
    if (held + sliceUsd > MAX_POSITION_USD) return false;
    if (held + sliceUsd > equityUsd * 0.24) return false;
    if (investedUsd + plannedSpendUsd + sliceUsd > MAX_INVESTED_USD + 500) return false;
    if (plannedSpendUsd + sliceUsd > cashUsd * 0.98) return false;
    orders.push(buyOrder(symbol, sliceUsd));
    plannedSpendUsd += sliceUsd;
    noteBuy(track, close, held, sliceUsd, seq, mode);
    return true;
  };

  for (const symbol of symbols.keys()) {
    const track = trackFor(symbol);
    const closes = track.closes;
    const close = closes[closes.length - 1];
    if (close === undefined || close <= 0) continue;
    const held = heldUsd.get(symbol) ?? 0;

    if (held > 20 && !track.pendingSell && shouldExit(track, close, seq)) {
      const qty = heldQty.get(symbol);
      if (qty !== undefined) {
        orders.push(sellOrder(symbol, qty));
        track.pendingSell = true;
        continue;
      }
    }
    if (track.pendingSell) continue;

    // Dip sleeve: a washed-out 9-hour drop that has just turned up.
    const dipRet = retOver(closes, DIP_LOOKBACK);
    const turnedUp = closes.length >= 2 && close > closes[closes.length - 2];
    if (
      dipRet !== null &&
      dipRet <= DIP_THRESHOLD &&
      turnedUp &&
      seq - track.lastBuy >= 3 &&
      investedUsd + plannedSpendUsd < MAX_INVESTED_USD
    ) {
      if (tryBuy(symbol, DIP_SLICE_USD, 'dip')) continue;
    }

    // Breakout sleeve: a fresh high for the window with broad participation,
    // so a real uptrend is ridden with a trailing exit instead of missed.
    if (
      seq >= BREAKOUT_MIN_BAR &&
      breadth >= 3 &&
      seq - track.lastBuy >= 6 &&
      closes.length > 6
    ) {
      const priorMax = Math.max(...closes.slice(0, -1));
      const mom6 = retOver(closes, 6);
      if (close >= priorMax * 0.999 && mom6 !== null && mom6 >= 0.005) {
        tryBuy(symbol, BREAKOUT_SLICE_USD, 'trend');
      }
    }
  }

  // Activity guarantee: on a dead-quiet tape, small liquid positions keep
  // the trade count honest instead of failing the guardrail in cash.
  if (seq >= ACTIVITY_BAR && filledOrders + orders.length < 8) {
    for (const symbol of ['SOL', 'WETH', 'JITOSOL', 'RAY']) {
      if (filledOrders + orders.length >= 10) break;
      if (!symbols.has(symbol)) continue;
      const track = trackFor(symbol);
      if ((heldUsd.get(symbol) ?? 0) > 20 || track.pendingSell) continue;
      if (seq - track.lastBuy < 2) continue;
      tryBuy(symbol, ACTIVITY_SLICE_USD, 'act');
    }
  }

  return orders.slice(0, 16);
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      quoteScale = msg.capital?.quote_scale ?? 6;
      for (const entry of msg.symbols ?? []) {
        symbols.set(entry.symbol, {
          symbol: entry.symbol,
          priceScale: entry.price_scale,
          qtyScale: entry.qty_scale,
        });
        trackFor(entry.symbol);
      }
    } else if (msg.type === 'batch') {
      const orders = decide(msg);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
