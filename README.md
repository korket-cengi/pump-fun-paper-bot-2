# pump-fun-paper-bot-2

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/korket-cengi/pump-fun-paper-bot-2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/korket-cengi/pump-fun-paper-bot-2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

Probe the liquid coins, let the winners run — for make.fun's "Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid" bounty. It trades the frozen pump.fun replay window (10 SOL paper capital, 2-slot latency, bonding-curve fees) with no network access and fully deterministic decisions.

## Strategy

Researched on the kit's frozen 24h dev window (1,222 coins, 128k trades) and validated with the kit's real grader (not just a simulator). The findings that shaped the bot:

- A strict launch sniper (creator bought nothing in the create slot, no other buyer yet, age <= 1, real reserves 1.5-30 SOL) buys ~nothing: real reserves only reach 1.5 SOL once somebody trades, and any trade trips the creator-buy / buyer filters. The Dec-8 bot's 25 coins came from its probes, not its sniper.
- Buying AFTER a 2x run-up is the worst profile (-1.34 SOL in sim): the spike is the top; the coin retraces. Momentum chasing pays the top.
- The initial spike lands in the first 1-2 slots, before our fill (2-slot latency). We cannot buy the spike.
- What survives is the probe: buy a liquid, actively-traded coin at the guardrail minimum (0.01 SOL) and HOLD it with a trailing stop instead of selling it back at once. The Dec-8 bot sold its probes immediately and its one winner was capped at +25% by a take-profit; clean coins reach 2x (22%), 3x (11%), 5x (5%), 10x (2%), and runners stay elevated (median keeps 81% of peak 20 slots later), so the trailing stop is what lets a probe pay for the losers.
- Tighter exits win on this window: a -5% stop with a -10% trail beats -8%/-15% (-0.0154 vs -0.0228 SOL), because the coins decay on average and the gap-downs past a loose stop are what bleed. A -3% stop is effectively an immediate sell (the round-trip fee alone is ~-3.3%), so -5% is the sweet spot that still lets runners run.

So the bot:

1. **Probes** any liquid, actively-traded coin (a trade in this batch, real reserves >= 1.5 SOL, run-up 0.5x-5x from create) at exactly 0.01 SOL, one per batch, up to 25 distinct coins. This is the workhorse and what meets the 20-coin guardrail.
2. **Snipes launches** as a free option (same strict filter as the Dec-8 bot: age <= 1, creator bought nothing, zero other buyers, reserves 1.5-30 SOL, 0.10 SOL stake). It fires rarely on the dev window but may fire in the final window.
3. **Exits everything the same way**: no take-profit. A trailing stop (arms at +10%, exits on a -10% fall from the best; runners past +50% get a -30% trail so they can breathe), a -5% hard stop, a 100-slot max hold for non-runners, and an instant exit when the dev sells.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout (the kit's `vendor/agentfun-bot.ts` shim owns the wire). It needs no arguments, no network, no API keys. Run it through the kit's grader:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process --worktree
```

## Results (dev window, kit grader `grade-local --driver process`)

- This bot: **-0.0154 SOL** on 10 SOL capital, 24 coins, 24 round trips, win rate 16.7%, max drawdown 0.25%, guardrails met. 90% interval -0.034 … +0.006 SOL. Top 3 coins made 95% of the gains.
- Dec-8 bot on the same window: -0.020 SOL, 25 coins, 30 round trips, win rate 3.3%.
- House sniper pilot on the same window: -0.49 SOL. House momentum pilot: -9.61 SOL. House reversion pilot: -3.95 SOL. Equal-weight baseline: -0.02 SOL.

The dev window is a choppy, fee-heavy market where every tested strategy is near breakeven at best; this bot is the least-negative of the ones tried while keeping runner upside (a trailing stop, not an immediate sell) for a trending final window.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
