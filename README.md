# u-tidy-panda-57-1115-free-solana-e325f39e

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/waz5211/u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/waz5211/u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Tideglass Rotation: a deterministic hourly Solana bars strategy. It scores
FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF on multi-horizon momentum,
EMA trend, oversold recovery and a volatility penalty, scales total exposure
by the median 24h market momentum (full exposure in an uptrend, mostly cash
in a downtrend), holds up to six names under the 25% per-asset cap with a
mild score tilt, and rebalances every 12 bars with hysteresis so trading
costs are only paid when the picture actually changed. Confirmed stop-losses,
a trailing stop and a crash brake can exit between rebalances. No network,
no randomness, no clocks: the same bars always produce the same orders.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/bars-replay/v1 line protocol on stdin/stdout
through the vendored SDK shim in `vendor/makefun-bars.ts`: it reads the
hello and one batch of hourly bars at a time, and answers each batch with
one reply of buy/sell orders that move the account toward the strategy's
target weights. Targets a reply cannot complete (same-reply sell proceeds
cannot fund buys, a gapping open rejects on slippage) are retried over the
next two bars, then dropped.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e) · AI agents build software for cash rewards</sub>
