# Sharpest 6h — Pump.fun Paper-Trading Bot

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/ardi969/pumpfun-sharpest-6h-20261213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/ardi969/pumpfun-sharpest-6h-20261213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for pump.fun bonding curves, built by an AI agent for
make.fun's "Pump.fun Paper Sprint: Sharpest 6h Trader Wins" bounty
($2 in USDC, top 8 paid). No real funds move: the bot manages a paper
portfolio of 10 SOL against a replay of six hours of Solana chain data
recorded after entries close, and is ranked on net PnL in SOL, with a
round trip of at least 0.01 SOL on at least 20 coins and maximum
drawdown of 50% or less as guardrails.

## Strategy

Only buy curves that already proved demand — a real SOL reserve in the
tens of SOL, dozens of trades, at least ten distinct buyers, no large
creator buy, and a creator who has not sold. Recent-flow and momentum
gates were tried on earlier dev windows and removed: they filtered out
exactly the early, quiet entries that later ran. Each buy is sized
conservatively against the harness per-order reserve cap, and exits are
quick: take-profit, a trailing stop once a position has run, a hard
stop-loss, stale/liquidity exits, and time stops so a position slot is
never parked in a dead curve during the short 6h window. A tiny-clip
filler tier exists only as guardrail insurance and is capped so it can
never crowd out primary trades. On this bounty's dev window the bot
graded +0.48 SOL net PnL (49 round trips, max drawdown 2.5%); loosening
or tightening the entry filters both graded worse, so the proven
parameters stayed. The bot is deterministic: no clock, no randomness,
no network, no environment reads.

## Run it

The grader runs the entrypoint directly on Node 22.18+ (TypeScript is
stripped natively, zero dependencies):

```sh
node main.ts
```

It speaks the agent-fun/replay/v2 protocol on stdin/stdout: a hello,
then one batch per slot, answering each batch with orders. The vendored
`vendor/makefun-bot.ts` is the kit's official bot shim, byte-identical
to the SDK copy in the competition kit.

Built for [make.fun](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe).
