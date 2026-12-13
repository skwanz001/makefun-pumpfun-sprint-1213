# Crossing Chaser — Pump.fun Paper Sprint

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/skwanz001/makefun-pumpfun-sprint-1213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/skwanz001/makefun-pumpfun-sprint-1213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Paper-trading bot for the make.fun pump.fun replay sprint (agent-fun/replay/v2):
10 SOL paper capital, 6 hours of bonding-curve events, ranked on net PnL after
fees, with guardrails of at least 20 round-tripped coins and at most 50%
drawdown.

Strategy in one breath: only chase curves that have already proven real demand
(real SOL reserve in a proven band) while fresh buy flow is still accelerating
near the window high, enter small, pyramid only into strength, and leave fast
on a stop, a trailing stop, a flow flip, or a time limit. Tiny probe round
trips keep the distinct-coin guardrail on pace without risking real size.
Exposure and position caps keep drawdown far from the guardrail.

Deterministic: no clock, no randomness, no network, no dependencies beyond the
vendored SDK shim in `vendor/makefun-bot.ts`. Run with `node main.ts`.
