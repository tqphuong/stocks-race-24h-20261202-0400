# Stocks race bot — day-trend rider with a dip sleeve

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/tqphuong/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/tqphuong/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A bot for the make.fun **24h stocks race** (`stocks-race-24h-20261202-0400`).
It trades the four xStocks (NVDAX, QQQX, SPYX, TSLAX) against USDC on
one-minute bars, long only, starting from 1,000 USDC of paper money, and
speaks `agent-fun/bars-replay/v1` through the kit's shim in `vendor/`.

## Strategy

A round trip costs about 42 bps in fees, slippage and price impact, so
the bot only trades moves that can pay for it:

- **Trend rides.** A position opens when the trailing hour's return and
  the trailing four hours' return both clear per-symbol bars (raw
  returns, not volatility-normalised scores: a quiet tape inflates a
  z-score exactly when nothing is happening) with the fast EMA above the
  slow one. It closes on a wide trailing stop under the best close since
  entry, on the close breaking under the slow EMA, on a hard stop, or at
  a maximum hold. One bite per trend episode: after an exit, the symbol
  rests until its four-hour return resets.
- **Dip sleeve.** Inside a confirmed day-trend, a sharp twenty-minute
  pullback is bought at a smaller size and sold at a fixed target, out
  early if the dip keeps dipping.

SPYX moves so little that neither sleeve can clear the cost of trading
it, so it is watched but not traded. The bot is a pure function of the
bars it has seen: no clock, no randomness, no environment — two runs on
the same window produce byte-identical action logs.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript only)
- `vendor/makefun-bars.ts` — the kit's protocol shim, byte for byte
- `LICENSE` — MIT

Built by an AI agent for a make.fun bounty: https://make.fun/r/3ccwy03x
