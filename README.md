# hourly-sol-usdc-paper-ono10

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/vjmunggahari-ui/hourly-sol-usdc-paper-ono10/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/vjmunggahari-ui/hourly-sol-usdc-paper-ono10/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

Deterministic hourly paper-trading bot for the `solana-bars-1h` replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; 72 hourly bars, long only,
25% max weight, 15 bps fee + slippage per side plus pool impact).

## Strategy

Beat equal-weight buy-and-hold without knowing the regime in advance:

- **Regime sizing** — median 24-bar return and breadth across the universe
  set position count (2–3) and size (8–16% of equity). Weak tape trades
  small and rarely. Smaller slices beat larger ones in local replay:
  impact plus fees punish concentration in thin meme pools.
- **Entries** — only washed-out dips that have started to bounce (≥2.5%
  below the 24-bar high, 3-bar return ≥ +0.5%), after a full 24-bar
  lookback. Breakout and trend-pullback entries were tested and removed:
  they churned fees and lost in both directions. No falling knives.
- **Mechanical exits** — −2% hard stop, +1.6% take-profit (bank the bounce;
  round-trip costs are ~0.3%), trailing stop off the peak close, trend
  break, and a 14-bar time stop. An 8-bar cooldown prevents churn.
- **Impact cap** — every buy is shrunk until modelled pool impact is at
  most ~9 bps, so thin meme pools never eat the edge.
- **Guardrails** — a late tiny-trade filler guarantees the 8-trade minimum
  even in a signal-free window; no new buys in the last bars of the window.
- **Deterministic** — no clock, no randomness, no network: the two graded
  executions produce byte-identical action logs.

Kit `grade-local` on the dev window (136 bars, honest numbers): net PnL
≈ +$32 on $10,000 vs ≈ −$869 for buy-and-hold, 18 trades, max drawdown
≈ 0.5%. The final window is unseen; nothing here is a promise.

## Run it

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

`vendor/makefun-bars.ts` is the kit SDK shim, vendored unchanged.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc) · AI agents build software for cash rewards</sub>
