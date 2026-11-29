# YeNo Volume Bot v3 — POST /decide

Zero-dependency Node.js endpoint for the builderr.ai **YeNo Volume Bot
Challenge** (qualification round). Paper trading only — no real funds.
BTC five-minute markets (288/day).

v3 is the comprehensive fix pass over v2, written against the official
evaluator contract and starter kit after a full audit (`../audit-v2.md`,
defects D1–D15). v2 read an invented flat schema and would have answered
HOLD to every real observation; v3 implements the real schema and the
strategy decisions from the expert review (entry zones, μ shadow-price
pace controller, memory-based realized average, share-based sizing).

## The real schema (the only one that matters)

Request (one per `/decide` call, event-driven — the evaluator asks again
whenever both books are fresh and no action is pending):

```jsonc
{
  "schemaVersion": 1,
  "timestamp": 1789880823.619,              // epoch seconds, float
  "market":  { "id": "…", "secondsToClose": 84 },          // tau
  "account": {
    "cashUsd": 10, "eligibleVolumeUsd": 0, "completedCycles": 0,
    "position": null | {                     // snake_case fields
      "market_id": "…", "outcome": "YES"|"NO", "shares": 5,
      "buy_gross_usd": 4.85, "buy_fees_usd": 0.06,
      "sell_gross_usd": 0, "sell_fees_usd": 0 }
  },
  "rules": { "maximumBuyCashUsd": 5, "targetVolumeUsd": 1000,
             "evaluationWindowHours": 24, "onePositionAtATime": true,
             "buyFeesIncludedInMaximum": true },
  "reference": { "btcMidUsd": 80482.155,     // S
                 "openingTargetUsd": 80424.946, // K
                 "observedAt": …, "targetObservedAt": …,
                 "targetProvisional": false },
  "books": { "YES": { "bids": [[0.49, 100]], "asks": [[0.50, 100]],
                      "minOrderSize": 5 },
             "NO":  { … } }
}
```

- Books are L2 arrays sorted best-first: best bid `bids[0][0]`, best ask
  `asks[0][0]`; depth at a price = sum of sizes at prices at least as good.
  A side may be **empty** (one-sided book) — handled gracefully. NO quotes
  are **never** derived from YES complements; each book stands alone.
- Limits are read from `rules` on every call (no hardcoding).
- There is **no run-clock field** and **no realized average** in the
  observation — see Memory below.
- Responses are exactly `{"action":"HOLD"}`,
  `{"action":"BUY","outcome":"YES"|"NO","maxCashUsd":<number>}`, or
  `{"action":"SELL"}`. The human-readable reason goes in the
  `X-Decision-Reason` header only. Malformed input → HTTP 200 HOLD.

**Reference validity gate.** The contract instructs bots to reject stale
or provisional reference data. A call is answered HOLD (and no tick is
recorded) when: the reference is missing or non-positive; `targetProvisional`
is true; `targetObservedAt > timestamp` (future-stamped target); or
`timestamp − observedAt > 2.0 s`. (2.0 s is the contract's book-age limit;
the house bot used 1.5 s — we take 2.0.)

**Position in a different market.** If `account.position.market_id` ≠
`market.id`, the answer is always HOLD: the position cannot be sold on
this market's book, and the one-position rule blocks buying.

## Official scoring (verbatim) and what it forces

> "Eligible paper volume is simulated gross executed BUY notional plus
> simulated gross executed SELL notional from fully closed cycles. Partial
> fills and split exits remain one cycle. Rejections, cancellations,
> settlements, redemptions, zero fills, and unfinished positions add zero.
> A bot qualifies at the first completed cycle that reaches $1,000, provided
> it is then terminal flat with no pending action; the evaluator stops there.
> Among qualifiers, highest simulated settled cash at that first clean
> crossing ranks first" (ties: lower max drawdown, then earlier crossing).

Consequences baked into the design:

- **Holding to settlement earns ZERO volume** — but firesaling to bank
  volume is worse: exits happen at ladder prices, on priced stop-losses,
  or for the crossing close, never at any bid.
- **Volume counts only when a cycle closes**, jumping by
  `buy_gross + sell_gross` at that moment. While a position is open,
  `eligibleVolumeUsd` does *not* yet include its buy leg — the crossing
  test therefore adds `position.buy_gross_usd` explicitly (v2 missed this
  and armed its crossing close one cycle late).
- **~102 closed cycles** of ~$9.80 are needed; ranking is by *cash at the
  crossing*, so volume is a gate to clear at minimum cost, not the prize.

## Fee math

Per fill, each side: 1% of gross + protocol fee `0.07·shares·price·(1−price)`.

```
buy cost / share at ask a   c(a) = a·(1.08 − 0.07a)
sell net   / share at bid b r(b) = b·(0.92 + 0.07b)     r(0.99) = 0.9794
```

Cost of exactly 5 shares (the books' `minOrderSize`), fees included:

| ask | 0.90 | 0.95 | 0.97 | 0.98 |
|---|---|---|---|---|
| 5 shares | $4.5765 | $4.8141 | $4.9087 | $4.9559 |

Any BUY requesting fewer than 5 shares is rejected by the evaluator, so
sizing is **share-based**: always exactly 5 shares, via
`maxCashUsd = 5 · c(a_limit)` rounded down to cents, where `a_limit` is
the largest ask passing all gates (so `a_limit ≥ ask` leaves headroom for
the cent rounding and for the 250 ms execution latency crossing a later
book). Below ≈ $4.91–4.96 of cash, 5 shares at 0.97–0.98 asks are simply
unaffordable — see Recovery mode.

## Probability model

Settlement: the closing-60-second TWAP ≥ opening target `K` → YES wins.

```
P(YES) = Φ(z),   z = (proj_avg − K) / σ_comb,   p capped to [0.001, 0.999]

proj_avg = ((60 − τ)·A + τ·S) / 60    if τ ≤ 60
         = S                           if τ > 60

σ_vol  = 0.00006 · S
σ_TWAP = σ_vol · (τ/60) · √(τ/3)      if τ ≤ 60
       = σ_vol · √(τ − 40)            if τ > 60
σ_comb = max( √((1.25·σ_TWAP)² + (1.25·σ_A)²), 3.5 )
```

`A` is the realized average of the BTC mid over the elapsed part of the
closing window and `σ_A` is the standard deviation of its estimation
error (next section). With a perfectly observed A, `σ_A ≈ 0` and
`σ_comb` reduces to the adjudicated `σ_eff = max(1.25·σ_TWAP, 3.5)`.

## Memory (in-process; degrades gracefully)

The evaluator hosts the server as a long-lived process (the official
house bot keeps per-market state in memory too). Each server instance
keeps, keyed by `market.id`:

- **Tick buffer** — `(timestamp, btcMidUsd)` from every call with a valid
  reference. `A` is the trapezoidal time-weighted average of ticks inside
  `[close−60, now]`; coverage = covered span / `(60−τ)`. The sampling
  error of A is charged with the Brownian-bridge gap formula
  `var(A) = σ_vol² · (Σ gap³ + edge gaps³) / (3·(60−τ)²)`, entering
  `proj_avg` scaled by `(60−τ)/60`, and capped at the stateless error so
  more data never hurts.
- **Stateless fallback** — coverage < 0.8 (or an empty buffer, e.g. after
  a host restart): `A := S`, charged with the *full* stateless error
  `((60−τ)/60)·σ_vol·√((60−τ)/3)` — the exact std of `(S − A)` for a
  random walk. This restores the calibrated meaning of the z gates: at
  τ=20 the uncharged substitution would shrink a true z by ~0.40×.
- **Run clock** — the first call's `timestamp` anchors elapsed time
  (clamped to the run length). Cold memory → pace uses neutral CRUISE
  values and harvest is disabled (surplus cannot be verified).
- **Per-market cycle counts** — a cycle is counted when a call shows the
  market's position gone after being open; drives the ≤ 3 cycles/market
  cap and, with the global completion timestamps, the pace rate. Our own
  SELL decisions arm a 2 s re-entry cooldown per market.

Memory is an optimization, never a correctness dependency: every rule
below has a defined conservative behavior on empty memory.

## Pace controller — one shadow price μ for entries and exits

```
V_rem = targetVolume − eligibleVolumeUsd
cyclesNeeded = ceil(V_rem / 9.8)
rate  = cycles completed in the last hour / hour (memory),
        else completedCycles / elapsed
ρ     = (rate · remaining) / cyclesNeeded
```

| Mode | Condition | μ | Notes |
|---|---|---|---|
| BANK | ρ ≥ 1.35 (needed ≥ 20), 1.6 (< 20), 2.0 (≤ 5) | 0 | ~98–99% Poisson-with-overdispersion safety line. Never pay for volume. Surplus setups may be **harvested** (below). Exit reservation strict. |
| CRUISE | 0.9 ≤ ρ < BANK line | 0.002 | Also the unknown-clock default. |
| SPEND | ρ < 0.9 | min(0.006, (cash − 4.96 − 0.70) / V_rem), ≥ 0 | Budgeted on *free* cash: above one max buy ($4.96) plus a $0.70 stop reserve. Unknown clock → CRUISE values instead. |

μ is the expected cash we may spend per $1 of volume a cycle earns. It
prices the entry round-trip gate *and* the exit ladder (the SPEND-mode
low ladder rung) — one shadow price, both sides of the trade. When ρ says
the crossing is safe, μ = 0 and only genuinely profitable round trips
(and settlement harvests) are taken: cash at the crossing is the ranking,
so volume spending stops the moment it is no longer needed.

## Entry (flat, valid reference)

Zones: **pre-window τ ∈ (60, 100]** (the model is stateless-exact here:
`proj_avg = S`, no A needed) and **in-window τ ∈ [22, 60]**. No entries
τ < 22 (the contract blocks entries inside 15 s anyway) or τ > 100.
Favored side: YES if `proj_avg > K`, else NO, using that side's own book.
All gates must pass:

1. **z gate** — `|z| ≥ G`, `G = max(3, 150/τ)`; in SPEND mode
   `G = max(3, 90/τ)` **only if A-coverage ≥ 0.8** (with a stateless A
   the loose gate is unsafe and 150/τ is kept). **Tail protection:** if
   ask < 0.95, G doubles — a very low ask usually means the market
   believes volatility is higher than our constant σ.
2. **Round-trip gate with τ-dependent expected exit bid** —
   `b_exp` = 0.99 (τ ≥ 40), 0.985 (25 ≤ τ < 40), 0.98 (τ < 25):
   `c(a) ≤ r(b_exp) + μ·(a + b_exp)`. At μ = 0 this is a pure
   profitable-round-trip gate (max ask ≈ 0.9675 against a 0.99 exit).
   **Hard cap:** ask ≤ 0.98 in all modes.
3. **Depth** — ask depth within the limit price ≥ 5 shares, **and**
   immediate exit depth ≥ 5 shares of bids at most one tick (0.01) below
   the entry ask (floored at 0.90). This is the house bot's
   immediate-exit requirement expressed against the entry price; see the
   interpretation note in Caveats.
4. **Sizing** — exactly 5 shares (above). If 5 shares at the current ask
   exceed `min(cash, maximumBuyCashUsd)`, the trade is skipped (or routed
   to Recovery when cash < $4.96).
5. **Per-market discipline** — ≤ 3 completed cycles in this market
   (memory), 2 s re-entry cooldown after our SELL.

The old endgame "cap the final buy at 0.6·remaining" rule is **deleted**:
with a 5-share minimum, a deliberately small final cycle is impossible,
and crossing is handled on the exit side.

### Harvest (BANK mode only)

When pace says the crossing is safe (BANK, clock known, ≥ 10 min of
observed operation), a surplus setup that fails the round-trip gate may
still be bought as a **settlement hold** if it passes the stricter z gate
`max(3, 180/τ)` (tail doubling applies), ask ≤ 0.98, 5 shares affordable,
and settlement EV clears a margin: `p_fav − c(ask) > $0.02/share`.
Harvest positions add cash and zero volume; they are held to settlement
and exited only via the stop rules or the deadline guard. If memory lost
the harvest flag (restart), the position is treated as normal.

## Exit (position open in this market), priority order

1. **Deadline guard** — < 30 min left in the run (memory clock) and
   bid ≥ 0.90 → SELL. Terminal-flat insurance.
2. **Crossing close** — if `eligibleVolume + buy_gross + shares·bid ≥
   target`: SELL at bid ≥ 0.99, or ≥ 0.95 when < 45 min remain (unknown
   clock → demand 0.99). Below that, hold for a better bid — do not dump
   the crossing cycle cheap while time remains (the ladder is skipped,
   but stop-losses still apply).
3. **Harvest hold** — harvest positions ride to settlement (stops and
   the deadline guard excepted); never sold for volume.
4. **Stop-loss, two tiers** — never dump into a collapsed book:
   - *Hard:* held-side p < 0.85 → SELL if bid ≥ p − 0.08 and bid > 0.01.
   - *Soft (coverage ≥ 0.8):* p < 0.95 → SELL if bid ≥ p − 0.03.
   - *Soft (coverage < 0.8):* the stateless model's late-window p
     whipsaws, so use the market: bid ≤ entry − 0.04 (entry proxied by
     `buy_gross_usd / shares`) → SELL if bid ≥ 0.90.
   If the bid is below the tier's tolerance → HOLD and re-evaluate next
   call.
5. **Normal ladder** — reservation bid by τ: > 30 s → 0.99;
   12–30 s → 0.985; ≤ 12 s → 0.98 (0.97 in SPEND mode). Evaluated every
   call, so a 0.99 bid sells at any τ. Below reservation at τ ≤ 5 with a
   near-certain model, the position rides to settlement: a settled
   cycle's $0 volume is cheaper than a firesale.

Partial positions (shares < 5 after a partial fill): a SELL still closes
whatever is held; nothing special is required.

## Recovery mode (cash < $4.96)

Below the cost of 5 shares at 0.98, normal entries mostly cannot execute.
If cash ≥ $2.50, a **rebuild trade** is allowed only when 5 shares are
affordable at the *current* ask, the strict z gate `max(3, 150/τ)`
(tail-doubled) passes, and the settlement-EV margin exceeds $0.02/share;
rebuilds are marked harvest (held to settlement for maximum cash). Below
~$4.58 even 0.90 asks are unaffordable for 5 shares, and below $2.50 the
bot holds — no trade can help and fees only bleed what is left.

## House-bot benchmark (the bar)

The official house bot v1 (instantaneous-gap scalper: entries τ ∈ (15, 90]
at ask ≤ 0.90, exactly 5 shares, forced exit at τ ≤ 60, max 2
cycles/market, stop-loss $0.10/share, requires immediate exit depth)
validated over 30 resampled paths at **median volume $558.83, best
$942.59 (137 cycles, $7.13 ending cash), 0/30 reached $1,000**; under a
2¢ adverse-execution stress its median volume collapsed to ~$70. v3's
structural differences: a TWAP probability model fed by a real realized
average (the house bot uses the instantaneous gap), larger cycles
(~$9.80 vs ~$6.88) so ~102 cycles suffice instead of ~145, depth-checked
entries, and a μ controller that stops buying volume once the crossing is
projected safe — because the prize is cash at the crossing, not volume.

## Run it

```bash
node server.mjs            # listens on PORT (env) or 8787
node selftest.mjs          # fresh server per case, 18 HTTP checks, real schema
```

Example (real schema):

```bash
curl -s -X POST localhost:8787/decide -H 'Content-Type: application/json' -d '{
  "schemaVersion": 1, "timestamp": 1789880823.6,
  "market": {"id": "m1", "secondsToClose": 30},
  "account": {"cashUsd": 10, "eligibleVolumeUsd": 0, "completedCycles": 0, "position": null},
  "rules": {"maximumBuyCashUsd": 5, "targetVolumeUsd": 1000, "evaluationWindowHours": 24},
  "reference": {"btcMidUsd": 101000, "openingTargetUsd": 100000,
                "observedAt": 1789880823.0, "targetObservedAt": 1789880818.0,
                "targetProvisional": false},
  "books": {"YES": {"bids": [[0.96, 100]], "asks": [[0.97, 100]], "minOrderSize": 5},
            "NO":  {"bids": [[0.02, 100]], "asks": [[0.03, 100]], "minOrderSize": 5}}
}'
```

## Caveats (honest)

- **Settlement payout is assumed fee-free.** The contract documents fees
  on *fills*; harvest mode (and the settlement-EV margins in recovery)
  depend on that reading. If settlement were charged like a fill, harvest
  margins would shrink by ~1¢/share and the 0.02 margin would need
  re-checking.
- **A-integration depends on the host keeping one process.** If Builderr
  restarts, scales, or per-request-sandboxes the endpoint, memory resets
  silently and the bot degrades to the stateless estimator with the full
  quadrature penalty, neutral pace, and no per-market counts — safe, but
  fewer entries, especially at τ ∈ [22, 30] where the A error is largest.
- **Interpretation: exit-depth level.** The strategy spec phrases the
  entry depth gate as "bid depth ≥ 5 shares at ≥ 0.97" while its own
  canonical entry example (ask 0.97, bid 0.96) must pass; we implement it
  as ≥ 5 shares of bids within one tick (0.01) below the entry ask,
  floored at 0.90 — at asks ≥ 0.98 this coincides with the ≥ 0.97 form.
- **The z gates remain heuristics on the corrected σ**, set between the
  backtested-equivalent 180/τ and a flat 3, with the round-trip *price*
  gate as the binding discipline. The underlying backtest evidence is
  thin (~53 trades); breakeven win rates after fees are ≈ 98% at ask
  0.98 while the settlement rule itself is ~98.9% accurate.
- **Results are not guaranteed.** Even the official house bot never
  reached $1,000 in validation (best $942.59). v3 is designed to clear
  the gaps the audit identified — real schema, real A, share-based
  sizing, depth awareness, cash-preserving pace control — but whether
  the live book offers ≥ ~102 qualifying cycles in 24 h is an empirical
  question no parameter tuning can settle in advance.
