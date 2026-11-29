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
  counts. The exit logic therefore always prefers closing the cycle — at a
  bounded salvage loss near expiry if necessary — over letting it settle.
- **The volume target needs ~101 closed cycles.** A max-size cycle is worth
  ~$9.9 of volume (buy $5 + sell ~$4.9), so $1,000 ≈ 101 cycles out of 288
  five-minute markets in 24 h. The strict backtested entry alone (~23
  entries/day) would yield only ~$230 of volume — nowhere near qualifying.
  That is why the pace-tier system below is a primary mechanism, not an
  exception.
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

## Strategy

**Entry (only when flat, τ ∈ [15, 60] s):**

- Favored side = YES if `proj_avg > K`, else NO.
- Require the active tier's z threshold and ask cap (table below), and
  positive expected value after fees **in every tier**:
  `cost/share = ask · (1.01 + 0.07·(1 − ask))`, require `p_fav − cost/share > 0`,
  with `p_fav` from the model, capped at 0.999. A share whose fee-adjusted
  cost ≥ model p is never bought, however loose the tier.
- Size = `min($5, cash)`, rounded down to cents.
- **Endgame:** a BUY must never itself push cumulative volume to ≥ $1,000 —
  the crossing must happen on the closing SELL of a cycle, after which the
  bot is terminal flat. When remaining volume `R = 1000 − totalVolume < $10`,
  the buy is capped at `0.6·R`, and skipped entirely if that cap is < $0.50.

**Exit (when holding), in priority order:**

1. **Crossing close** — this sell's notional completes $1,000
   (`totalVolume + bid × shares ≥ 1000`) and bid ≥ **0.95** → SELL. The run
   ends here, terminal flat.
2. **Profitable close** — bid ≥ **0.985** → SELL.
3. **Stop-loss** — model probability of the held side < **0.80** and
   bid > 0.01 → SELL.
4. **Salvage close** — near expiry, close so the cycle counts instead of
   settling for $0 volume: τ ≤ 10 s and bid ≥ **0.93** → SELL; τ ≤ 5 s and
   bid ≥ **0.50** → SELL. Rationale: a settled cycle adds $0 volume, while
   closing banks ~$9+ of volume. Qualification requires the volume; cash
   ranking only matters among qualifiers.
5. Otherwise HOLD — only while there is still time and price room for a
   better close.

**Pace tiers (primary mechanism):** when the request carries a run clock,
the bot computes the required volume per remaining market
(`remaining volume / (remaining run seconds / 300)`) and selects a tier:

| Required $/market | Tier | z threshold | Ask cap |
|---|---|---|---|
| ≤ 3.00 | 1 — strict (backtested) | z ≥ 180/τ | ≤ 0.98 |
| ≤ 4.00 | 2 | z ≥ max(3, 150/τ) | ≤ 0.985 |
| ≤ 5.00 | 3 | z ≥ max(3, 120/τ) | ≤ 0.99 |
| > 5.00 | 4 | z ≥ max(3, 90/τ) | ≤ 0.99 (+ re-entry churn) |

**Default without a run clock: tier 2.** Strict-only cannot reach the volume
target (~$230/day vs $1,000 needed), so when pace is unknown the bot accepts
tier 2's looser thresholds rather than certainly failing to qualify. The
risk: tier 2 admits trades the backtest never validated (see caveats).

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
node selftest.mjs          # boots the server on an ephemeral port, runs 10 HTTP cases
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

**(a) Why tier 1's threshold is z ≥ 180/τ, not z ≥ 3.** The original backtest
reported its entry rule as "z ≥ 3", but that z was measured on an
*un-factored* σ_TWAP (without the τ/60 term). On the corrected σ implemented
here, z is larger by a factor of 60/τ, so the backtest-equivalent
dollar-distance rule is z ≥ 3·(60/τ) = 180/τ. Using a flat z ≥ 3 with the
corrected σ would be a looser rule that was never backtested — at τ = 15 s
it would admit trades at one quarter of the backtested distance threshold.
The looser tiers approach that territory only when pace demands it.

**(b) The backtest evidence is thin, and the loose tiers trade cash for
volume.** The validated configuration rests on ~53 trades out of 661 settled
markets. Breakeven win rates after fees are ≈ 98% at an ask of 0.98 and
≈ 99% at 0.99, while the settlement rule itself is only 98.9% accurate — so
at ask 0.99 the fee-adjusted breakeven win rate (~99%) exceeds what the
settlement model can deliver (98.9%), and fills there are expected to *lose*
cash on average. Tiers 3–4 go there anyway, deliberately: they trade
expected cash for qualification volume, and the tier system only reaches
them when the pace calculation says strict trading will not reach $1,000 at
all. A bot that finishes with $1,000 volume and slightly less cash still
qualifies; a cash-preserving bot at $230 volume does not. The EV > 0 check
still applies in every tier, using the model's own (possibly overconfident)
probability, capped at 0.999.

**(c) The pace tiers are a heuristic.** Only tier 1 has backtest support.
The tier boundaries, the no-clock default of tier 2, and the salvage-close
floors (0.93 / 0.50) are judgment calls driven by the scoring rule's
arithmetic (~101 closed cycles needed), not by backtested optimization.
