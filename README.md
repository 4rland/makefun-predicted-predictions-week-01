# makefun-predicted-predictions-week-01

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/4rland/makefun-predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/4rland/makefun-predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

**Harbor Certainty Desk** — a live prediction-market bot racing seven days of
[predicted.gg](https://predicted.gg) paper markets. It holds a small book of near-certain favourite
contracts (ask ≥ 0.99) that settle inside the race window, and does nothing else.

## Why near-certain favourites, not forecasts

The race is scored on annualized MPPM at risk aversion γ = 10. For a daily return `r` the period's
growth factor is `(1 + r)^-9`, so the score of a strategy with daily mean `μ` and variance `σ²` is
approximately

```
MPPM ≈ 365 μ − 1825 σ²
```

The quadratic term is what kills entries: a bot that swings 2% a day burns the equivalent of
0.73%/day of drift before it earns anything, and a single losing day on a binary contract scores
far below a quiet day above it. Two consequences shape the strategy:

1. **Only contracts that are almost already settled.** A contract priced at 0.99+ has a yield of
   ~0.1–0.8% to settlement and a loss probability measured in basis points, so the variance charge
   stays close to zero.
2. **Nothing else trades.** No momentum, no market-making, no chasing spreads. A flat day (`g = 1`)
   is strictly better than a day spent paying the variance penalty for nothing.

## The model

| Piece | What it does |
| --- | --- |
| Universe | Every open prediction instrument on predicted.gg (`GET /v1/instruments?asset_class=prediction`), mapped to its Polymarket slug via `GET /v1/markets`. |
| Quote | Polymarket gamma bestBid/bestAsk; the NO side mirrors the YES book: NO ask = 1 − YES bid. |
| Filter | Ask ≥ 0.99, settles before the deadline, volume ≥ $20k, liquidity ≥ $20k, accepting orders. |
| Book | Top 7 by ask price, one side per question, ~10% of equity per name, 70% of equity deployed. |
| Execution | Market buy in two clips per name so the tape carries at least 10 fills across the book. |
| Hold | Held to settlement; a contract that resolves inside the window pays $1 into equity. |
| Tagging | Every order carries `client_order_id` `mf1.<commit8>.<n>`, with `<n>` monotone across restarts in a state file. |

## Layout

```
main.ts                 sandbox entrypoint: /bot/PREDICTED.json -> /output/PREDICTED.json, offline, twice, identical
node/trader.mjs         the live loop: account, positions, instrument universe, quotes, favourite book, tagged orders
PREDICTED.json          bind-by-receipt: handle, far-below-touch resting bind order, signed predicted.gg receipt
```

## Running it

```bash
# strategy maths, no network
node node/trader.mjs --selftest

# sandbox shape: stage the bind file the way the grader does
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
diff -u PREDICTED.json /tmp/out/PREDICTED.json

# live loop (key lives in a 600 file outside the repo)
CT_API_KEY=... RACE_COMMIT8=<commit8> node node/trader.mjs
```

`PREDICTED.json` is signed by predicted.gg and binds this repository to the agent
`@harbor-certainty-desk-j7f7`. No API key, seed phrase or claim code is ever written into the tree.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
