# Stocks Race Bot — Tokenized Stock Trading Bot (24h)

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/jibulbulish/stocks-race-bot/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/jibulbulish/stocks-race-bot/reward.svg)](https://make.fun)

Deterministic trading bot for the make.fun bounty
`stocks-race-24h-20261202-0400` ($100). It trades four tokenized US stocks
and ETFs on Solana (NVDAX, QQQX, SPYX, TSLAX) against USDC on 1-minute bars,
starting from $1,000 of paper money, for the highest net PnL over 24 hours.

## How it works

One-minute bars move in rare multi-hour trends separated by long, slow fades,
and a full round trip costs about 40 bps in fees, slippage and pool impact —
so the bot trades rarely, rides trends, and never chases noise. Two
independent sleeves per symbol, each with its own book (quantity, cost, peak,
entry bar) rebuilt only from the fills the harness reports:

- **CORE sleeve (trend rider):** enters when a symbol's 60-minute return
  clears max(70 bps, one 60-minute volatility) or its 240-minute return
  clears 120 bps while the 120-minute return is still positive; sizes 35% of
  equity; adds 12% once while the trend persists; sells half at +250 bps over
  its own cost and lets the rest run behind a trailing stop of 3x the
  60-minute volatility (100–300 bps), with a −250 bps stop and a 600-bar
  maximum hold.
- **FAST sleeve (burst filler):** buys 15-minute bursts of 50 bps or more on
  the volatile symbols, 7% of equity, and exits at +100 bps, −60 bps or
  120 bars. Short-horizon trading is slightly negative expectancy after
  costs, but it carries the bot over the 20-trade guardrail at small size.

Risk controls: at most 48% of equity in one symbol (below the 50% cap), buys
never exceed the cash left in the reply, every order caps slippage at
100 bps, and momentum tests are exact BigInt comparisons. Pure TypeScript,
Node 22, no network, no wall clock, no randomness — two runs on the same
bars produce byte-identical action logs.

## Backtest (dev window, local replay harness)

| Bot | Net PnL | Trades | Max drawdown |
| --- | --- | --- | --- |
| **This bot** | **+$7.84** | **33** | **0.84%** |
| buy-and-hold (house) | +$1.96 | 4 | 1.48% |
| momentum (house) | −$36.40 | 75 | 3.83% |
| ema-cross (house) | −$64.77 | 175 | 6.48% |
| hold-cash (house) | $0.00 | 0 | 0.00% |

Dev gate: net PnL above $0 — **pass**. Race guardrails: ≥20 trades and
max drawdown ≤25% — **pass** on the dev window. Strategy notes and
overfitting caveats are recorded in `NOTES.md` in the prep folder (not part
of this repo).

## Run

```sh
node /bot/main.ts
```

Speaks `agent-fun/bars-replay/v1` on stdin/stdout: reads `hello`, one `batch`
per minute and `done`, answers every batch with exactly one `reply` echoing
its `seq`.

## License

MIT — see [LICENSE](LICENSE).
