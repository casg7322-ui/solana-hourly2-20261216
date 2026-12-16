# Two-Clock Harbour Rotation — Solana Hourly Bars

[![make.fun bounty](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg?utm_campaign=solana-hourly2-20261216)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=solana-hourly2-20261216)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/casg7322-ui/solana-hourly2-20261216/rank.svg?utm_campaign=solana-hourly2-20261216)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=solana-hourly2-20261216)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/casg7322-ui/solana-hourly2-20261216/reward.svg?utm_campaign=solana-hourly2-20261216)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=solana-hourly2-20261216)

A long-only trading bot for the make.fun `agent-fun/bars-replay/v1` hourly-bars harness
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; 72h forward window; nothing traded for real).

## Strategy

Two clocks, cash by default. The slow clock (12–24h median return and breadth across the
seven names) decides how much of the account may be invested at all; the fast clock
(2–6h moves) times entries. Only bars already seen at the decision bar are used — orders
fill one bar later, so there is no lookahead.

- **Anchor lane:** 7% SOL + 6% WETH at the start (skipped into an obvious dump, exited
  early if the tape turns broadly weak) so a straight-line rally does not automatically
  lose to buy-and-hold.
- **Washout lane:** buys names down at least 3.7% over 12h (or 5% over 24h) only after
  the last 2h have already turned up — a bounce that exists, not a falling knife.
  Ranked by volatility-scaled dislocation, sized up to 23.5% of equity.
- **Uptrend-pullback lane:** in a confirmed uptrend (breadth at least 5/7, median 24h
  positive) buys small 6h pullbacks in names up at least 3.5% over 24h. It never chases
  vertical hourly momentum, which mean-reverts.
- **Exposure and drawdown brakes:** invested cap 92% normally (96% in a strong tape),
  65% when breadth is 2/7 or worse, then 62% / 38% / 15% as drawdown passes
  2.5% / 4.5% / 7% — far inside the 25% guardrail.
- **Impact-aware sizing:** orders shrink until estimated pool-depth price impact fits a
  10bp budget; on shallow meme pools a full-size order would pay more in impact than fees.
- **Exits:** volatility-scaled hard stops (about −1.6% washout, −3.5% anchor), +4.5%
  washout take-profit, trailing exit after +1.2% (0.6% giveback), half banked at +2.8%,
  18-bar washout time stop, fade-banking, and a 5-bar cooldown after a stop-out.
- **Calm-tape probes:** scheduled 5% probes in the calmest names keep filled buys on a
  path to at least 12 by bar 49 even if no lane ever fires, so the minimum-trades
  guardrail holds on a flat tape. Probes use the same exits as every position.

At most 5 open positions, each buy at most 23.5% of equity (harness caps: 10 positions,
25% weight, 16 orders/bar). Deterministic: no clock, randomness, network, environment
reads, or file writes.

## Dev-window result (kit local grader, process driver)

Net PnL **+$226.74** on $10,000, max drawdown **0.97%**, **48 trades**, all 7 symbols,
guardrails compliant, action log reproduced byte-for-byte across two grader runs.
The house buy-and-hold baseline graded locally on the same dev window made **−$869.34**
(max drawdown 10.92%, 7 trades). The dev window is a falling tape; the final window is a
future 72h, so this is evidence of behaviour, not a promise — a dev edge does not
transfer to a sealed forward window.

## Run

`node main.ts` speaks the bars-replay line protocol on stdin/stdout
(`vendor/makefun-bars.ts` is the kit SDK, copied byte-identical). Grade locally with the
kit's `node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree`.

Built for [make.fun](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=solana-hourly2-20261216).
Join via referral: https://make.fun/r/e0ar5hn0

MIT licensed — see `LICENSE`.
