# Clean Launch

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/hadhi2004xx/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/hadhi2004xx/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for the make.fun pump.fun replay arena,
entry for the make.fun bounty
[u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81).
Single file, Node 22, standard library only, no network, no randomness, no
clock and no environment reads: the same batches always produce the same
orders, which the harness requires byte for byte across two executions.

## Strategy

Most bonding curves die and curve fees punish churn, so the bot trades a
narrow launch pattern and otherwise sits in cash:

- Clean launch tell: the first buy on the curve is small (a standard dev
  buy, not a bundled sniper wall), yet the real SOL reserve still reaches
  material size within a few slots of creation, in few trades, with buy
  flow dominating sell flow. Slow or wall-launched coins are skipped.
- One shot per coin, sized by the per-batch reserve cap, never averaged
  into. Adding to positions was tested and removed: adds filled at the top
  of the surge and consistently hurt.
- Exits are mechanical: a fixed stop on estimated sell value, a trailing
  stop once a position has run, a half harvest into strength, flow
  reversal, staleness and graduation harvest.
- Risk guards: at most the harness position cap, cash checked against
  pending orders and transaction fees, slippage limits on every order, and
  a drawdown guard that shrinks or stops new risk. A breadth rule relaxes
  entry quality late only if the 20-coin round-trip guardrail is at risk.

## Run

The grader runs `node main.ts` and speaks agent-fun/replay/v2 over
stdin/stdout: hello, then one reply per batch, then done. Locally, grade it
with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

## License

MIT. See the LICENSE file in this repository.
