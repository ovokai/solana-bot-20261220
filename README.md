# Hourly Solana Trading Bot Sprint

[![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/ovokai/solana-bot-20261220/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/ovokai/solana-bot-20261220/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)

A long-only hourly trading bot for the seven-asset Solana universe (FARTCOIN,
JITOSOL, POPCAT, RAY, SOL, WETH, WIF), speaking the `agent-fun/bars-replay/v1`
JSON-lines protocol on stdin/stdout. Zero dependencies, Node 22 standard library
only, fully deterministic.

## Strategy

Slow per-asset trend following:

- **Seed:** on the first tradeable bar, buy 3.5% of equity in each asset
  (~25% invested) so the bot participates from the start without betting the
  account on the first hour.
- **Rebalance** every 6 bars starting at bar 12: assets whose EMA(16) of hourly
  closes is above their EMA(48) share the account equally (capped at 24% each,
  under the 25% weight cap); downtrend assets are sold to cash.
- Sells go out first and buys are staged to the next batch, since sell proceeds
  cannot fund buys in the same reply. Target changes under 1.5% of equity are
  ignored to cut churn, and a rejected buy is retried once.

## Backtest (kit dev dataset, 136 hourly bars, $10,000 paper)

Two strategy families were backtested locally with protocol-faithful fills
(next-bar open, 10 bp fee, 5 bp slippage, constant-product pool impact):

| Strategy | Net PnL | Max drawdown | Trades |
| --- | ---: | ---: | ---: |
| **Shipped: EMA(16/48) trend, 6h rebalance** | **-$181** | **1.9%** | 22 |
| Variant: 24h momentum rotation, top 3, 12h rebalance | -$400 | 4.1% | 14 |
| Buy-and-hold baseline | -$847 | 10.7% | 14 |

The dev window is a broad downtrend, so all three lose; the shipped bot loses
least. On a price-inverted mirror of the same window (an uptrend of the same
shape) the shipped bot makes +$584 (DD 5.6%) against buy-and-hold's +$603,
while the momentum variant loses -$775 — fast rotation whipsaws on hourly
noise, which is why the slow trend filter ships. These are local backtests on
the published dev window, not a promise about the final window.
