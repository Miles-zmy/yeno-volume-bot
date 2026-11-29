# YeNo Volume Bot — POST /decide

Zero-dependency Node.js endpoint for the builderr.ai **YeNo Volume Bot
Challenge** (qualification round). Paper trading only — no real funds.

## Rules summary

- `POST /decide` is called once per BTC 5-minute up/down binary market.
- The response is exactly one of:
  - `{"action":"HOLD"}`
  - `{"action":"BUY","outcome":"YES"|"NO","maxCashUsd":<number>}`
  - `{"action":"SELL"}`
- A human-readable reason is returned in the `X-Decision-Reason` response
  header, never in the body.
- Start: $10 simulated cash. Max **1** open position. Each BUY ≤ **$5
  including fees**.
- Fees per fill: 1% of notional + protocol fee `0.07 × shares × price × (1 − price)`.
- Decisions are stateless and O(1) (well under the 200 ms timeout).
- Malformed requests or missing essential fields → HTTP 200 `{"action":"HOLD"}`.

## Official scoring (verbatim) and what it forces

> "Eligible paper volume is simulated gross executed BUY notional plus
> simulated gross executed SELL notional from fully closed cycles. Partial
> fills and split exits remain one cycle. Rejections, cancellations,
> settlements, redemptions, zero fills, and unfinished positions add zero.
> A bot qualifies at the first completed cycle that reaches $1,000, provided
> it is then terminal flat with no pending action; the evaluator stops there.
> Among qualifiers, highest simulated settled cash at that first clean
> crossing ranks first."

Design consequences:

- **Holding to settlement earns ZERO volume.** Only a BUY closed by a SELL
  counts, so a position must be sold before expiry for its cycle to count.
  But closing is not worth any price: holding to settlement is itself
  positive-EV, so v2 sells only at ladder prices (or on a priced stop-loss,
  or for the final crossing) and never firesales to bank volume.
- **The volume target needs ~101 closed cycles.** A max-size cycle is worth
  ~$9.9 of volume (buy $5 + sell ~$4.9), so $1,000 ≈ 101 cycles out of 288
  five-minute markets in 24 h. The strict backtested entry alone (~23
  entries/day) would yield only ~$230 of volume — nowhere near qualifying.
  Volume has to be *bought* with looser z gates and a budgeted λ (below) —
  but it can only be bought with price discipline intact, because the
  round-trip fees on $1,000 of volume (~$10.7–11.4) rival the entire $10
  starting bankroll.
- **Multiple cycles per market are allowed and count separately.** The bot
  is stateless, so after a SELL closes a cycle it may BUY again in the same
  market if the entry rules pass again (re-entry churn).

## Probability model (as implemented)

Settlement: the closing 60-second TWAP ≥ open price `K` → YES wins.

```
P(YES) = Φ(z),        z = (proj_avg − K) / σ_eff

proj_avg = ((60 − τ)·A + τ·S) / 60      if τ ≤ 60
         = S                             if τ > 60
           (A = realized average price so far in the window, S = spot, τ = seconds left)

σ_vol  = 0.00006 · S                     (0.006% of spot, per √second)
σ_TWAP = σ_vol · (τ/60) · √(τ/3)         if τ ≤ 60
       = σ_vol · √(τ − 40)               if τ > 60
σ_eff  = max(1.25 · σ_TWAP, 3.5)         (dollars)
```

## Strategy (v2 — round-trip pricing)

### Why v2

v1 priced entries on **settlement EV**: it asked "is this share worth more
than its fee-adjusted cost if held to settlement?" But the scoring counts
only closed cycles, so no position is ever held to settlement — every entry
is really a round trip, and round-trip fees (~2.2¢/share: ~1% + protocol fee
on *both* legs) exceeded the spread v1's rules captured (buy 0.98–0.99, sell
0.985). In expert-review simulation v1 stalled at ~$700–850 of volume with
its cash bled out: at a net loss ≥ 1% per $1 of volume, a $10 bankroll
arithmetically cannot buy $1,000 of volume. v2 prices the **round trip**
instead, and lets a cash-budgeted λ buy volume only when it is affordable.

### Entry (only when flat, τ ∈ [20, 60] s)

- Favored side = YES if `proj_avg > K`, else NO.
- **Round-trip net-value gate** (this is the only EV check — the v1
  settlement-EV test is gone). A buy at ask `a` is allowed only if

  ```
  a · (1.08 − 0.07·a)  ≤  0.9794 + λ · (a + 0.99)
  ```

  The left side is the fee-included cost per share of buying at `a`
  (1% fee + protocol fee). `0.9794` is the net proceeds per share of selling
  at 0.99 — `0.99 · (1 − 0.01 − 0.07·(1 − 0.99)) = 0.979407` — i.e. the gate
  prices every entry against a 0.99 exit. The right side adds a volume
  credit: the cycle earns `(a + 0.99)` dollars of volume per share, and λ
  is how much expected cash we may spend per $1 of it.
- **λ (volume budget):**

  ```
  λ = min(λ_pace, 0.8 · (cash − 2.5) / V_rem),   floored at 0
  ```

  where `V_rem = 1000 − totalVolume` (no buys at all if `V_rem ≤ 0`), and
  λ = 0 whenever cash ≤ $2.50. The budget term tightens automatically as
  cash falls, so buy-sell churn loops cannot form. What λ buys, in maximum
  acceptable ask:

  | λ | Max ask |
  |---|---|
  | 0 | ≈ 0.9675 |
  | 0.2% | ≈ 0.972 |
  | 0.4% | ≈ 0.976 |
  | 0.6% | ≈ 0.980 (the hard cap binds) |

- **Hard cap:** never buy at ask > **0.98**, whatever λ says.
- **z gate (pace-driven, price never loosens):** on-pace →
  `z ≥ max(3, 150/τ)`; behind or severely behind → `z ≥ max(3, 90/τ)`;
  no run clock → `z ≥ max(3, 90/τ)`.
- **Tail protection:** if ask < 0.95, the z threshold **doubles**. A very
  low ask on the model's favored side usually means the market believes
  volatility is higher than our constant σ — the same dollar distance is
  then less significant than the model thinks.
- Size = `min($5, cash)`, rounded down to cents.
- **Endgame:** a BUY must never itself push cumulative volume to ≥ $1,000 —
  the crossing must happen on the closing SELL of a cycle, after which the
  bot is terminal flat. When remaining volume `R = 1000 − totalVolume < $10`,
  the buy is capped at `0.6·R`, and skipped entirely if that cap is < $0.50.

### Exit (when holding), in priority order

1. **Crossing close** — this sell's notional completes $1,000
   (`totalVolume + bid × shares ≥ 1000`) and bid ≥ **0.95** → SELL. The run
   ends here, terminal flat. (One-time exception to the ladder floors:
   paying ~$0.30 extra once to lock in qualification is worth it.)
2. **Time-laddered profit close** — the less time remains, the lower the
   bid we accept:

   | τ remaining | Sell if bid ≥ |
   |---|---|
   | > 30 s | 0.99 |
   | 12–30 s | 0.985 |
   | ≤ 12 s | 0.98 (0.97 when behind pace) |

   The ≤ 12 s rung *is* the salvage rule — it replaces v1's τ≤10 s / 0.93
   and τ≤5 s / 0.50 salvage floors, which are **deleted**. There is no
   cheaper salvage: at p ≈ 0.999, selling at 0.93 instead of holding to
   settlement surrenders ~$0.42/share (≈ 4.3% per $1 of volume bought, ~4×
   the sustainable average), and the 0.50 rule surrendered ≥ $1.63/share.
   Never sell below 0.965 just to bank volume.
3. **Stop-loss with a price condition** — held-side model p < **0.80** AND
   bid ≥ **p − 0.08** AND bid > 0.01 → SELL. If the bid has collapsed far
   below model value, dumping crystallizes the full loss; the bot holds
   and re-evaluates on the next call instead.
4. Otherwise HOLD — holding to settlement is positive-EV, and a settled
   cycle's $0 volume is cheaper than a firesale.

### Pace state

Pace compares cycles still needed against opportunities still expected:

```
required cycles = V_rem / (1.97 · min($5, cash))
expected        = (run seconds remaining / 300) · 0.37     (FILL_RATE)
```

| State | Condition | λ_pace | z gate |
|---|---|---|---|
| on-pace | expected ≥ required × 1.15 | 0.002 | max(3, 150/τ) |
| behind | expected ≥ required × 0.80 | 0.004 | max(3, 90/τ) |
| severely behind | otherwise | 0.006 | max(3, 90/τ) |

Behind and severely behind differ **only in λ** — falling behind buys more
volume budget and a looser z, never a worse price. **No run clock →
treated as behind** (λ_pace = 0.004, z ≥ max(3, 90/τ)).

## Request fields & aliases

Field names from the evaluator are not guaranteed; all aliases are normalized
in one function (`normalizeRequest` in `server.mjs`).

| Meaning | Accepted fields |
|---|---|
| Seconds remaining (τ) | `secondsRemaining`, `tau`, `timeRemainingSec` |
| Open price (K) | `openPrice`, `strike`, `K` |
| Spot price (S) | `spotPrice`, `price`, `S` |
| Realized window average (A) | `windowAvgPrice`, `realizedAvg`, `avgPrice` |
| Quotes | `yesBid`, `yesAsk`, `noBid`, `noAsk` |
| Cash | `cash`, `balance` |
| Cumulative volume | `totalVolume`, `volume` |
| Position | `position: {outcome, shares}` or `positionOutcome` + `positionShares` |
| Run clock | `runRemainingSec`, or `runElapsedSec` / `elapsedSec` (remaining = 86400 − elapsed) |

Notes:

- If only the YES book is given, the NO book is derived from the binary
  complement: NO bid = 1 − YES ask, NO ask = 1 − YES bid.
- If the realized window average is absent, spot is used as an approximation
  (exact only if the price has been flat; it biases `proj_avg` toward spot).

## Run it

```bash
node server.mjs            # listens on PORT (env) or 8787
node selftest.mjs          # boots the server on an ephemeral port, runs 16 HTTP cases
```

Example:

```bash
curl -s -X POST localhost:8787/decide -H 'Content-Type: application/json' -d '{
  "secondsRemaining": 30, "openPrice": 100000, "spotPrice": 101000,
  "yesBid": 0.96, "yesAsk": 0.97, "cash": 10, "totalVolume": 0
}'
# {"action":"BUY","outcome":"YES","maxCashUsd":5}
```

## Caveats

**(a) The z gates are pace heuristics on the corrected σ, not the
backtested rule.** The original backtest reported its entry rule as
"z ≥ 3", but that z was measured on an *un-factored* σ_TWAP (without the
τ/60 term); on the corrected σ implemented here, the backtest-equivalent
dollar-distance rule would be z ≥ 180/τ. v2 does not use 180/τ: its z gates
(max(3, 150/τ) on-pace, max(3, 90/τ) behind, floored at 3) deliberately sit
between the two, because the binding discipline in v2 is supposed to be the
round-trip *price* gate, not the z distance. That is a judgment call, not a
backtested one — if the model's σ understates true volatility (see the tail
protection), the z gates will admit trades the backtest never validated.

**(b) The backtest evidence is thin, and λ deliberately trades expected
cash for volume.** The validated configuration rests on ~53 trades out of
661 settled markets. Breakeven win rates after fees are ≈ 98% at an ask of
0.98 and ≈ 99% at 0.99, while the settlement rule itself is only 98.9%
accurate. The round-trip gate never pays more than the 0.99-exit math
allows (hard ask cap 0.98), but λ > 0 still accepts slightly negative
expected cash per cycle in exchange for volume — bounded by the cash-budget
term, which shrinks λ to 0 as cash approaches $2.50, leaving only genuinely
profitable round trips (ask ≤ ~0.9675). The gate also prices the exit at
0.99 exactly; if realized exit bids average lower, the constant 0.9794
should be replaced with the realized value and every λ buys less than
intended.

**(c) The pace machinery is a heuristic.** The pace thresholds (×1.15 /
×0.80), the FILL_RATE constant (0.37 expected cycles per market — a
stateless stand-in for a fill rate the bot cannot observe), the λ_pace
values, and the no-clock "behind" default are judgment calls driven by the
scoring rule's arithmetic (~101 closed cycles needed), not by backtested
optimization. The review's key sensitivity: qualifying needs roughly ≥ 105
entries/day at ask ≤ ~0.976; if the real book offers fewer, no parameter
tuning of this strategy shape reaches $1,000.
