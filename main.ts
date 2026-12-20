// Hourly Solana Trading Bot Sprint entry.
//
// Strategy (chosen by backtesting two families on the kit's dev dataset; see README):
// slow per-asset trend following. Each asset gets a small seed position on the first
// tradeable bar (3.5% of equity each, ~25% invested total) so the bot participates
// from the start without betting the account on hour one. From bar 12 on, every 6
// bars it rebalances: assets whose EMA(16) of hourly closes sits above their EMA(48)
// share the account equally (capped at 24% each, under the 25% weight cap); assets
// in a downtrend are sold to cash. Fast EMAs whipsawed badly on hourly crypto noise
// in backtests; the slow pair kept most of the upside in an inverted (uptrend) mirror
// of the dev window while cutting the dev drawdown from buy-and-hold's ~11% to ~2%.
//
// Protocol: agent-fun/bars-replay/v1, one JSON line at a time on stdin/stdout.
// Orders decided on bar k fill at bar k+1's open. A sell's proceeds cannot fund a
// buy in the same reply, so a rebalance that needs sells sends them first and stages
// the buys for the next batch, when the proceeds are in cash. Deterministic: no
// clock, no randomness, no environment reads, no file output.

import { createInterface } from 'node:readline';

const SEED_WEIGHT = 0.035; // per asset on the first tradeable bar
const MAX_WEIGHT = 0.24; // per asset after a rebalance (cap is 0.25)
const TOTAL_WEIGHT = 0.98; // never target more than this fraction invested
const FAST_SPAN = 16;
const SLOW_SPAN = 48;
const FIRST_REBALANCE = 12; // tradeable bars of history before the first rebalance
const REBALANCE_EVERY = 6;
const MIN_DELTA_FRAC = 0.015; // ignore target changes smaller than 1.5% of equity
const MAX_SLIPPAGE_BPS = 10_000; // always fill; size is small vs pool depth

interface SymbolInfo {
  symbol: string;
  priceScale: number;
  qtyScale: number;
}

interface AssetState {
  info: SymbolInfo;
  closes: number; // bars seen so far
  emaFast: number;
  emaSlow: number;
  lastClose: number; // USDC per unit, 0 before the first bar
  qty: bigint; // held quantity at qtyScale, from the latest account snapshot
}

let symbols: AssetState[] = [];
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
let minNotional = 1_000_000n;
let seeded = false;
let stagedTargets: Map<string, number> | null = null;
let lastTargets: Map<string, number> | null = null; // targets behind the orders last sent
let retriedTargets = false; // one retry per target set, so a stubborn rejection cannot loop
let orderSeq = 0;

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

function nextId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

/** Current position value in quote units (micro-USDC), as a float for sizing math. */
function positionValue(a: AssetState): number {
  if (a.qty === 0n || a.lastClose <= 0) return 0;
  return (Number(a.qty) / 10 ** a.info.qtyScale) * a.lastClose * 1e6;
}

/**
 * Orders that move the account toward target weights (fractions of equity).
 * Sells and buys are never mixed in one reply: if any sell is needed, only sells
 * go out now and the caller stages the buys for the next batch.
 */
function ordersToward(targets: Map<string, number>): { orders: Order[]; needsStagedBuys: boolean } {
  const eq = Number(equity);
  const minDelta = MIN_DELTA_FRAC * eq;
  const sells: Order[] = [];
  const buys: { asset: AssetState; spend: number }[] = [];

  for (const a of symbols) {
    const targetValue = (targets.get(a.info.symbol) ?? 0) * eq;
    const currentValue = positionValue(a);
    const delta = targetValue - currentValue;
    if (delta < -minDelta && a.qty > 0n) {
      // Sell the excess fraction of the position (all of it when the target is 0).
      const frac = Math.min(1, -delta / currentValue);
      const sellQty = frac >= 0.999 ? a.qty : BigInt(Math.floor(Number(a.qty) * frac));
      if (sellQty > 0n) {
        sells.push({ side: 'sell', client_id: nextId(), symbol: a.info.symbol, qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (delta > minDelta && a.lastClose > 0) {
      buys.push({ asset: a, spend: delta });
    }
  }

  if (sells.length > 0) {
    return { orders: sells, needsStagedBuys: buys.length > 0 };
  }

  // Buys only: scale down pro-rata if they would overrun the cash on hand.
  const totalSpend = buys.reduce((sum, b) => sum + b.spend, 0);
  const cashFloat = Number(cash);
  const scale = totalSpend > cashFloat && totalSpend > 0 ? cashFloat / totalSpend : 1;
  const orders: Order[] = [];
  for (const b of buys) {
    const spend = BigInt(Math.floor(b.spend * scale));
    if (spend >= minNotional) {
      orders.push({ side: 'buy', client_id: nextId(), symbol: b.asset.info.symbol, notional_quote_units: spend.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return { orders, needsStagedBuys: false };
}

function decide(seq: number): Order[] {
  const t = seq - warmupBars; // tradeable-bar index
  if (t < 0) return []; // warm-up: orders would be rejected, just build history

  if (equity <= 0n) return [];

  if (!seeded) {
    const priced = symbols.filter((a) => a.lastClose > 0);
    if (priced.length === 0) return [];
    seeded = true;
    const targets = new Map(priced.map((a) => [a.info.symbol, SEED_WEIGHT]));
    lastTargets = targets;
    retriedTargets = false;
    return ordersToward(targets).orders;
  }

  if (t >= FIRST_REBALANCE && t % REBALANCE_EVERY === 0) {
    const onTrend = symbols.filter((a) => a.closes > 0 && a.emaFast > a.emaSlow);
    const targets = new Map<string, number>();
    if (onTrend.length > 0) {
      const each = Math.min(MAX_WEIGHT, TOTAL_WEIGHT / onTrend.length);
      for (const a of onTrend) targets.set(a.info.symbol, each);
    }
    const { orders, needsStagedBuys } = ordersToward(targets);
    if (needsStagedBuys) stagedTargets = targets;
    lastTargets = targets;
    retriedTargets = false;
    return orders;
  }

  if (stagedTargets !== null) {
    const targets = stagedTargets;
    stagedTargets = null;
    lastTargets = targets;
    return ordersToward(targets).orders;
  }

  return [];
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);

  if (msg.type === 'hello') {
    warmupBars = msg.warmup_bars ?? 0;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    cash = equity = BigInt(msg.capital.quote_units);
    symbols = msg.symbols.map((s: { symbol: string; price_scale: number; qty_scale: number }) => ({
      info: { symbol: s.symbol, priceScale: s.price_scale, qtyScale: s.qty_scale },
      closes: 0,
      emaFast: 0,
      emaSlow: 0,
      lastClose: 0,
      qty: 0n,
    }));
  } else if (msg.type === 'batch') {
    const bySymbol = new Map(symbols.map((a) => [a.info.symbol, a]));
    for (const bar of msg.bars) {
      const a = bySymbol.get(bar.symbol);
      if (!a) continue;
      const close = Number(BigInt(bar.c)) / 10 ** a.info.priceScale;
      a.lastClose = close;
      if (a.closes === 0) {
        a.emaFast = close;
        a.emaSlow = close;
      } else {
        a.emaFast += (2 / (FAST_SPAN + 1)) * (close - a.emaFast);
        a.emaSlow += (2 / (SLOW_SPAN + 1)) * (close - a.emaSlow);
      }
      a.closes += 1;
    }
    // A rejected buy (weight cap or cash at a gapped open) leaves the account short
    // of its targets: re-stage the same targets once for this batch's reply.
    if (
      stagedTargets === null &&
      lastTargets !== null &&
      !retriedTargets &&
      msg.fills.some((f: { side: string; status: string }) => f.side === 'buy' && f.status === 'rejected')
    ) {
      stagedTargets = lastTargets;
      retriedTargets = true;
    }
    cash = BigInt(msg.account.cash_quote_units);
    equity = BigInt(msg.account.equity_quote_units);
    for (const a of symbols) a.qty = 0n;
    for (const p of msg.account.positions) {
      const a = bySymbol.get(p.symbol);
      if (a) a.qty = BigInt(p.qty);
    }
    const orders = decide(msg.seq);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
