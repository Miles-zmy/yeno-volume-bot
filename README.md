# YeNo Volume Bot v3.4 — POST /decide

Zero-dependency Node.js endpoint for the builderr.ai **YeNo Volume Bot
Challenge** (qualification round). Paper trading only — no real funds.
BTC five-minute markets (288/day).

v3 is the comprehensive fix pass over v2, written against the official
evaluator contract and starter kit after a full audit (`../audit-v2.md`,
defects D1–D15). v2 read an invented flat schema and would have answered
HOLD to every real observation; v3 implements the real schema and the
strategy decisions from the expert review (entry zones, μ shadow-price
pace controller, memory-based realized average, share-based sizing).

v3.1 is a single consolidated patch from an expert adversarial review of
v3 (items F1–F10 below): ceil sizing (F1), a drought-proof pace rate
(F2), an evidence-locked loose z gate (F3), depth-aware exits (F4), a
survival-floor hard stop (F5), pristine-only clock anchoring (F6),
deadline rules that only serve the crossing (F7), harvest removed and
recovery rebuilt as normal cycles (F8), a count-budgeted expensive ask
class (F9), and String()-coerced market ids (F10).

v3.2 is the fix pass from the final audit of v3.1
(`../audit-v31-final.md`), four items: the expensive class is banned in
BANK mode (A — the count budget was mode-blind and spent the ranking
metric at μ = 0); the crossing close's demanded bid is now the minimum
of the run-remaining schedule and a market-τ schedule, and completion
requires a full-depth sale (B); pace cycle events are sourced from
`account.completedCycles` deltas instead of position disappearance,
which also fires on settlement (C); and `books.minOrderSize` is
honored — sizing, affordability, depth gates and the expensive-class
budget all scale with the favored book's share count (D).

v3.3 is the final pass from the v3.2 regression audit
(`../audit-v32.md`, two minors) and the realistic-maker simulation
(`../sim2/report.md`): buy sizing now carries **one tick of execution
headroom** (E — the sim's largest single volume leak: 83% of issued
BUYs rejected at execution for falling below the minimum size after a
requote); the FIX C cycle-delta baseline is a **high-water mark** with
a per-call recording cap (F); and recovery mode was traced end to end
after the sim showed it never firing — **no defect found** (see
Recovery mode). A parameter sweep (z-gate numerator, μ cap,
expensive-class reserve) found no set beating the current one on
qualification, so **all strategy parameters are unchanged**.

v3.4 adds exactly one mechanism on top of v3.3, **PARK-and-carry**
(documented in its own section below): when the bot is one sold cycle
short of the $1,000 target with more than two hours left, it stops
selling volume and instead carries strict-gate favorites to settlement
— settlement pays cash but credits zero volume — to build the ranking
metric (cash at the crossing), then crosses with one normal sold cycle
inside the final two hours. Everything outside the PARK code paths is
v3.3, byte for byte; all v3.3 parameters are unchanged. PARK was
adversarially audited (one interaction found and fixed — the A26
final-window pace neutralization below), self-tested (39 baseline + 15
PARK checks) and simulation-tested against the v3.3 baseline on paired
seeds: zero qualification loss in every world tested, under both
evaluator semantics for `account.completedCycles`.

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

Any BUY requesting fewer shares than the book's `minOrderSize` is
rejected by the evaluator, so sizing is **share-based with one tick of
execution headroom** (F1 + v3.3 item E):
`maxCashUsd = shareCount · c(min(a_limit + 0.01, 0.99))` rounded **up**
to cents, capped at `min(cash, maximumBuyCashUsd, $5)`, where
`a_limit` is the largest ask passing all gates (affordability is still
judged at `a_limit` itself — the buffer is execution headroom, not a
strategy limit change). The buffer exists because entries fire
precisely when the quote is stale-low: v3.2 sized for exactly
`shareCount` shares at `a_limit`, leaving ≤ $0.01 of headroom after
F1's ceiling, and in the realistic-maker simulation **83% of issued
BUYs were rejected at execution** — any upward requote inside the
250 ms execution latency dropped the fill below the book minimum. The
buffered amount buys ≥ `shareCount` shares at any execution ask
≤ `a_limit + 0.01`. At `a_limit = 0.98` the buffered price is 0.99 and
`5 · c(0.99) = $5.003` exceeds the cap, so `maxCashUsd` is $5.00 when
cash allows — the maximum headroom the rules permit. Fills below the
buffer buy slightly more than `shareCount` shares (exits use the
actual position shares, so this is safe); fills inside the 1-tick
requote band pay up to ~1 tick over the gate price — the deliberate
cost of not losing the cycle to a sub-minimum rejection. (History: v3
rounded *down*, which bought fewer than 5 shares whenever
`5 · c(a_limit)` had a fractional cent — at the 0.98 cap, $4.9559 →
$4.95 buys 4.994 shares and the BUY is rejected, so the entire 0.98
ask class was dead; F1's ceiling fixed the static case, the v3.3
buffer covers the requote case.) Below ≈ $4.91–4.96 of cash, 5 shares
at 0.97–0.98 asks are simply unaffordable — see Recovery mode.

**`minOrderSize` (D, v3.2).** v3.1 parsed the field but hardcoded 5
everywhere. Now `shareCount` = the *favored* book's `minOrderSize` when
it is a finite number > 5, else 5 (if the two sides disagree, the
favored side's value governs — it is the book being bought). Sizing,
affordability (`shareCount · c(ask) ≤ min(cash, cap)`), the entry depth
gates, and the expensive-class count budget (per-cycle costs and
per-cycle volume `shareCount · 1.96`) all scale with it. Consequence:
with `minOrderSize` 10, a cycle needs ask ≲ 0.47 to fit the $5 cap, so
high asks correctly HOLD instead of issuing an undersized BUY the
evaluator would reject.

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
- **Run clock (F6)** — elapsed time is anchored **only** by a
  pristine-account call (`cashUsd ≥ 9.99`, zero volume, zero completed
  cycles, flat). v3 anchored on the first structurally valid call, so a
  pre-run smoke test (the official sample account is pristine) or a
  mid-run restart silently corrupted every time-based rule. Rules: a
  pristine call anchors when no anchor exists; while memory has recorded
  0 cycles, a pristine call more than 300 s after the anchor re-anchors
  (smoke-test-then-real-run in one process). Non-pristine calls before
  any anchor leave the clock **unknown**: pace is neutral CRUISE, the
  loose z gate stays locked, and no BANK or deadline rule can fire.
  Residual risk: a restart mid-run still loses the anchor (and the tick
  buffers) — the bot then degrades to unknown-clock neutral behavior
  until a pristine call appears, which a mid-run account never produces;
  see Caveats.
- **Cycle counts** — the ≤ 3 cycles/market cap counts a cycle when a
  call shows the market's position gone after being open (conservative
  either way). The **global pace events are different (C, v3.2)**: they
  are sourced from `account.completedCycles` deltas — each call, the
  increase over the last seen value records that many cycle events,
  timestamped at the call. v3.1 sourced them from position
  disappearance, but a position also disappears when its market
  *settles* or is redeemed, and a settled cycle credits $0 volume —
  counting it inflated the pace rate toward phantom surplus, the F2
  failure entering through the event source. If the field is absent or
  non-numeric on a call, nothing is recorded for that call (no evidence
  reads as no completions — conservative). Events are retained for the
  whole run. Our own SELL decisions arm a 2 s re-entry cooldown per
  market.
- **High-water baseline (F, v3.3)** — the delta baseline only ever
  rises: an increase over the highest `completedCycles` seen records
  that many events (capped at 512 per call); a value at or below the
  baseline records nothing and leaves the baseline unchanged. v3.2
  followed the baseline down as well as up, so a non-monotone snapshot
  (a duplicated/replayed row, or an interleaved adjacent-market row
  with a stale account state) counted the same completion twice when
  the value recovered — audit-v32's probe satisfied BANK's ≥ 12-cycle
  evidence test with twelve 0→1→0→1 oscillations over **one** net
  completion, the phantom-surplus direction item C exists to kill. The
  512 cap closes the one place an input field directly controlled a
  loop bound. The single legitimate reset is a new run: when the F6
  run clock (re-)anchors on a pristine call, the baseline restarts
  from that call's account value, so the new run's completions are not
  swallowed by the old run's high-water mark.

Memory is an optimization, never a correctness dependency: every rule
below has a defined conservative behavior on empty memory.

## Pace controller — one shadow price μ for entries and exits

```
V_rem = targetVolume − eligibleVolumeUsd
cyclesNeeded = ceil(V_rem / 9.8)
rate  = min(lifetime rate, last-3h rate)   — memory cycle events only
        (sourced from account.completedCycles deltas, v3.2 item C)
ρ     = (rate · remaining) / cyclesNeeded
```

| Mode | Condition | μ | Notes |
|---|---|---|---|
| BANK | ρ ≥ 1.35 (needed ≥ 20), 1.6 (< 20), 2.0 (≤ 5), **and** elapsed ≥ 2 h **and** ≥ 12 memory cycles | 0 | ~98–99% Poisson-with-overdispersion safety line, plus F2 evidence requirements. Never pay for volume. Exit reservation strict. |
| CRUISE | 0.9 ≤ ρ < BANK line | 0.002 | Also the unknown-clock default. |
| SPEND | ρ < 0.9 | min(0.006, (cash − 4.96 − 0.70) / V_rem), ≥ 0 | Budgeted on *free* cash: above one max buy ($4.96) plus a $0.70 stop reserve. Unknown clock → CRUISE values instead. |

The rate estimator is F2: v3 fell back to the *account's* lifetime
average whenever the last hour contained no completed cycle, so a
drought after a fast start read as a surplus and flipped the bot into
BANK (μ = 0, spending stops) exactly when it was falling behind. The
rate is now `min(lifetime, last-3h)` over memory events only — an empty
recent window yields a rate at or near 0, never a phantom surplus — and
BANK additionally demands at least 2 h of observed run and 12 recorded
cycles before any surplus is believed.

μ is the expected cash we may spend per $1 of volume a cycle earns. It
prices the entry round-trip gate *and* the exit ladder (the SPEND-mode
low ladder rung) — one shadow price, both sides of the trade. When ρ says
the crossing is safe, μ = 0 and only genuinely profitable round trips
are taken: cash at the crossing is the ranking, so volume spending stops
the moment it is no longer needed.

## Entry (flat, valid reference)

Zones: **pre-window τ ∈ (60, 100]** (the model is stateless-exact here:
`proj_avg = S`, no A needed) and **in-window τ ∈ [22, 60]**. No entries
τ < 22 (the contract blocks entries inside 15 s anyway) or τ > 100.
Favored side: YES if `proj_avg > K`, else NO, using that side's own book.
All gates must pass:

1. **z gate** — `|z| ≥ G`, `G = max(3, 150/τ)`. In SPEND mode
   `G = max(3, 90/τ)` only when **all** of these hold (F3): A-coverage
   ≥ 0.8, clock known with ≥ 1 h elapsed, ≥ 5 memory cycles, and
   ρ < 0.9. v3 required coverage alone, but coverage is met almost
   immediately (the tick buffer fills within the first market), so the
   loose gate was effectively unlocked from the start; with a stateless
   A it is unsafe and 150/τ is kept. **Tail protection:** if ask < 0.95,
   G doubles — a very low ask usually means the market believes
   volatility is higher than our constant σ.
2. **Round-trip gate with τ-dependent expected exit bid** —
   `b_exp` = 0.99 (τ ≥ 40), 0.985 (25 ≤ τ < 40), 0.98 (τ < 25):
   `c(a) ≤ r(b_exp) + μ·(a + b_exp)`. At μ = 0 this is a pure
   profitable-round-trip gate (max ask ≈ 0.9675 against a 0.99 exit).
   **Hard cap:** ask ≤ 0.98 in all modes. Asks the live μ cannot fund
   may still enter via the expensive class (below).
3. **Depth** — ask depth within the limit price ≥ `shareCount` shares,
   **and** immediate exit depth ≥ `shareCount` shares of bids at most
   one tick (0.01) below the entry ask (floored at 0.90). This is the
   house bot's immediate-exit requirement expressed against the entry
   price; see the interpretation note in Caveats.
4. **Sizing** — `shareCount` shares with one tick of execution
   headroom, ceiled to cents (F1 + v3.3 buffer, above). If
   `shareCount` shares at the current ask exceed
   `min(cash, maximumBuyCashUsd)`, the trade is skipped (or routed to
   Recovery when cash < $4.91).
5. **Per-market discipline** — ≤ 3 completed cycles in this market
   (memory), 2 s re-entry cooldown after our SELL.
6. **Deadline block (F7)** — no new entries when the known clock shows
   < 600 s left in the run.

The old endgame "cap the final buy at 0.6·remaining" rule is **deleted**:
with a 5-share minimum, a deliberately small final cycle is impossible,
and crossing is handled on the exit side.

### Expensive ask class (F9)

An ask above the μ = 0 round-trip limit is the *expensive class* (at
τ ≥ 40, asks ≈ 0.97–0.98 against a 0.99 exit). A 0.98 → 0.99 cycle costs
$0.0588 in spread/fees versus ≈ $0.012 for a cheap 0.97 → 0.99 cycle, so
the class cannot be taken freely — but banning it starves volume: at run
start μ ≈ 0.0043 keeps the gate shut at ≈ 0.9766, and the pure-μ gate
only unlocks 0.98 after ≈ $341 of cheap volume, so v3 skipped the most
common ask class all run. v3.1 rations it by a **cash count budget**
instead. An ask the live μ cannot fund enters only if **all** hold:

- **the pace mode is not BANK (A, v3.2 — an absolute rule).** BANK's
  μ = 0 means *never pay for volume*: qualifiers are ranked by settled
  cash at the crossing, and an expensive cycle spends exactly that
  ($0.0588 against a $0 authorization). v3.1's count budget was
  mode-blind and fired in BANK (audit probe: 79 budgeted entries at
  cash $10). In BANK an ask above the μ = 0 limit is simply not
  entered; the count budget rations the class in SPEND/CRUISE only;
- the ask is within the outer bound: the round-trip gate at the
  controller's μ cap (0.006) — the most μ can ever authorize — and
  `shareCount` shares are affordable;
- τ ≥ 40 (enough time for the 0.99 exit to materialize);
- best bid ≥ 0.97 with ≥ `shareCount` shares of bid depth at ≥ 0.97
  (the exit is already one tick away);
- the **strict** z gate `max(3, 150/τ)` (tail doubling applies) — never
  the loose gate;
- the count budget has room:
  `expensiveUsed < floor( max(0, cash − 4.96 − 0.70 − 0.012 · cyclesNeeded) / (0.0588 − 0.012) )`.

The budget arithmetic: reserve one max buy ($4.96) and the $0.70 stop
reserve; every *other* needed cycle is budgeted at the cheap realized
cost ($0.012); each expensive cycle consumes the *difference* between
its cost and a cheap cycle's ($0.0468) from what remains. At the start
(cash $10, 103 cycles needed) the budget is 66 — most of the run may be
expensive if the book offers nothing cheaper; at cash $6 with 90 cycles
to go it is 0. The counter increments when an expensive BUY is issued.
Cheap entries (ask ≤ the μ = 0 limit) are never count-capped, and asks
the live μ funds are ordinary entries, not expensive ones. (At
`shareCount` > 5 the per-cycle costs and the cycles-needed figure in
the formula scale linearly with the share count — v3.2 item D; the
pace controller's own `cyclesNeeded` stays the 5-share reference,
since the favored side is unknown when pace is computed.)

### Harvest — removed (F8)

v3 could spend BANK-mode surplus setups on settlement holds ("harvest").
The review found the EV margin thin against a full-stake tail loss, and
the harvest flag was one more piece of memory state to lose on restart.
v3.1 removes harvest entirely: BANK surplus is expressed only as μ = 0
(never pay for volume) with strict gates, and every position is a normal
cycle exited by the rules below.

## Exit (position open in this market), priority order

All exit price tests use the **depth-weighted average bid (VWAP)** for
selling the held shares across the visible bid levels (F4) — never the
top bid alone, which a one-share dust quote can fake. Ordinary ladder
sells additionally require total visible bid depth ≥ position shares: a
partial exit that strands fewer shares than the book's minimum order
size is worse than waiting. Stop sells may fire on partial depth —
damage control beats stranding. Crossing-completion sells may **not**
(B, below).

1. **Crossing close** — if visible bid depth covers the whole position
   **and** `eligibleVolume + buy_gross + VWAP · shares ≥ target`, SELL
   when the VWAP reaches the demanded bid:
   **`min(run-remaining schedule, market-τ schedule)`**.

   | Run remaining (F7) | Demanded bid | | Market τ (B, v3.2) | Demanded bid |
   |---|---|---|---|---|
   | ≥ 45 min (or clock unknown) | 0.99 | | > 12 s | — (no relief) |
   | < 45 min | 0.95 | | ≤ 12 s | 0.98 |
   | < 30 min | 0.90 | | ≤ 5 s | 0.95 |
   | < 2 min | 0.50 | | ≤ 2 s | 0.90 |

   The τ schedule exists because v3.1 stepped down only on run time:
   with hours of run left and τ = 8, it demanded 0.99, refused a
   full-depth 0.985 VWAP, and the market settled — the crossing was
   lost outright, the worst single outcome available to this bot.
   Completion requires **full depth** (B): a partial fill does not
   close the cycle and credits $0 volume, so on partial depth the
   crossing branch does not fire at all and the position falls through
   to the stops/ladder (v3.1's projection credited the sellable slice
   as if it completed the cycle). Below the demanded bid, hold for a
   better one — do not dump the crossing cycle cheap while time
   remains (the ladder is skipped, but stop-losses still apply). v3's
   separate deadline guard (dump at ≥ 0.90 inside 30 min) is
   **deleted**: qualification is a moment, not an end state — being
   flat at hour 24 is worthless if the crossing never happened, and
   non-qualifiers' cash is worthless, so a forced sale only makes
   sense when it *completes* the crossing.
2. **Stop-loss, two tiers:**
   - *Hard (F5):* held-side p < 0.85 → SELL if the exit price ≥
     `max(0.30, p − 0.25)` (price basis: depth-VWAP when depth covers
     the position, else the top bid). v3 required bid ≥ p − 0.08 — the
     book had to *agree* with the model — so in a real reversal (market
     right, model wrong) the stop never fired and the position rode to
     $0. The survival floor takes any realizable ≥ 0.30 exit over a
     likely total loss; if no bid reaches the floor, HOLD (the book is
     gone and settlement is the only path).
   - *Soft (coverage ≥ 0.8):* p < 0.95 → SELL if VWAP ≥ p − 0.03.
   - *Soft (coverage < 0.8):* the stateless model's late-window p
     whipsaws, so use the market: VWAP ≤ entry − 0.04 (entry proxied by
     `buy_gross_usd / shares`) → SELL if VWAP ≥ 0.90.
3. **Normal ladder** — reservation VWAP by τ: > 30 s → 0.99;
   12–30 s → 0.985; ≤ 12 s → 0.98 (0.97 in SPEND mode), with full bid
   depth required. Evaluated every call, so a 0.99 VWAP sells at any τ.
   Below reservation at τ ≤ 5 with a near-certain model, the position
   rides to settlement: a settled cycle's $0 volume is cheaper than a
   firesale.

Partial positions (shares < 5 after a partial fill): a SELL still closes
whatever is held; nothing special is required.

## Recovery mode (cash < $4.91)

The trigger is the cost of 5 shares at 0.97 (F8) — v3 used $4.96 (the
0.98 cost), pushing accounts with $4.91–4.96 into rebuild mode when a
normal 0.97 cycle was still affordable. If cash ≥ $2.50, a recovery
entry is a **normal cycle**: the strict z gate `max(3, 150/τ)`
(tail-doubled), the round-trip gate at μ = 0, exactly `shareCount`
shares affordable at the *current* ask, the usual depth gates, buffered
sizing (F1 + v3.3) — and it exits through the normal ladder and stops.
(v3 marked rebuilds as harvest and held them to settlement: a sequence
of all-or-nothing settlement bets on a bankroll that could least
afford them.) Below ~$4.58 even 0.90 asks are unaffordable for 5
shares, and below $2.50 the bot holds — no trade can help and fees
only bleed what is left.

**Why recovery never fired in sim2 — traced, no defect (v3.3).** In
the realistic-maker simulation the median path's minimum cash dipped
to $4.89 — below the $4.91 trigger — yet recovery produced no trades
across all 80 current-parameter paths. Every gate a recovery entry
must pass was traced (trigger arithmetic, the $2.50 floor,
affordability at `shareCount`, the strict z gate, the μ = 0 round-trip
gate, both depth gates, plus the generic zone / per-market-cap /
cooldown checks): no impossible conjunction, no wrong variable, no
stale value. The explanation is in the cash readings themselves:
`cashUsd` is reported *after* the buy leg is spent, so a $4.96 buy
from a ~$9.85 balance reads ≈ $4.89 while the position is open — and
on those calls the entry path is never consulted at all (the exit
path runs). Flat cash never approached the trigger (median end cash
$9.75/$9.82 per regime; median realized P&L ≈ −$0.28 per path, against
the −$5.09 of losses a flat reading below $4.91 would require). The
gate that "blocked" the sim's dips was the position-open state
itself, correctly. Selftest R1 proves the branch fires when it is
actually reached flat: cash $4.80, ask 0.93 with depth, z = 38.65
against the tail-doubled strict gate of 6 at τ = 50, round-trip limit
≈ 0.947 at μ = 0 → recovery BUY.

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

## PARK-and-carry (v3.4)

Ranking is read off **cash at the crossing**, and selling a favorite at
a 0.99 bid instead of letting it settle at $1.00 gives up ≈ $0.096 per
cycle. PARK is a terminal state that converts that give-up into cash
once volume is effectively done — without risking the qualification
itself:

- **Trigger (entry, flat calls only).** The predicate is recomputed on
  every call from account fields and the run clock only: remaining
  eligible volume `Vrem ≤ $9.8` (one reference cycle), **more than
  120 minutes** left in the run, and cash inside **[$10.50, $17.50]**.
  The floor is checked before the buy: one full carry loss (≈ $4.92)
  still leaves ≥ $5.50, enough for the final crossing ticket. The
  ceiling means "enough cash — just cross": above it PARK never
  activates. The predicate never reads `completedCycles`, so it behaves
  identically whether or not the evaluator counts settlements there.
- **Carry entries.** Strict gate only (z ≥ max(3, 150/τ), tail-doubled
  — never the SPEND loose gate, never the expensive class, never
  recovery), ask ≤ **0.97**, positive settlement EV at the model
  probability, baseline depth gates. Sizing is cap-exact (no +1-tick
  headroom): a requote above the cap buys fewer than the minimum shares
  and is rejected rather than filling above the cap. Any gate failure
  is a HOLD — never a fallback to a normal entry, because any sold
  cycle would cross early at a lower cash balance.
- **Carry exits.** Hold to settlement. The crossing close and the exit
  ladder are overridden for marked carry positions; the **only** sale
  is the F5 survival-floor hard stop (model collapse). A hard-stop sale
  closes the cycle and therefore counts toward eligible volume like
  any sold cycle — in the trigger zone its buy+sell gross (≈ $7–10 at
  collapsed prices) can itself complete the crossing, flat and with
  cash reduced but the qualification secured.
- **Lift.** Inside the final 120 minutes PARK lifts: markers are
  dropped, and baseline logic owns every position and entry again,
  including the crossing close and the F7 deadline rules. PARK cannot
  stall the crossing — with no signal it simply holds, and the final
  window always returns control to the baseline.
- **Restart.** Carry classification lives only in process memory
  (`mem.parkCarry`). A restart loses the markers, and an unmarked
  position is handled by the baseline exit logic — the failure
  direction is always toward v3.3 behavior, never toward holding a
  position the bot cannot classify.
- **A26 neutralization.** If a run actually parked and is flat in the
  trigger zone inside the final window, a BANK pace reading at that
  point may be phantom surplus (settlements counted in
  `completedCycles` inflating the pace rate with carry completions);
  raw BANK would ban the expensive class and gate the final crossing
  entry at μ = 0, losing a qualification the baseline would have won
  under the other semantics. For the entry decision only, BANK is
  neutralized to CRUISE in exactly that state. Runs that never parked
  never reach this branch (the `parkEngaged` latch) and stay pure
  baseline; exits keep the real pace (the crossing close is
  mode-independent).

## Run it

```bash
node server.mjs            # listens on PORT (env) or 8080
node selftest.mjs          # fresh server per case, 54 HTTP checks (39 baseline + 15 PARK), real schema
```

Example (real schema):

```bash
curl -s -X POST localhost:8080/decide -H 'Content-Type: application/json' -d '{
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

- **Parameter sweep verdict (sim2, v3.3).** Against a maker whose
  quotes are the bot's own model computed from a lagged (3–10 s),
  noised feed, a one-factor sweep of the z-gate numerator (120 / 150 /
  180), the μ cap (0.004 / 0.006 / 0.009) and the expensive-class
  reserve ($0.40 / $0.70) produced **zero qualifiers in every cell** —
  no set beats the current one on qualification, so the current
  parameters stand. z = 120 was directional only (+28% median volume
  and cycles, slightly worse end cash, best path still an order of
  magnitude short of $1,000) and is not adopted; z = 180 strangles
  volume; μ cap 0.004 binds and hurts, while 0.009 and the $0.40
  reserve are bit-identical to current — neither constraint binds at
  the operating point (SPEND μ is set by the free-cash formula,
  ≈ 0.0043 at run start, and expensive entries are rationed by their
  price/z conditions, not the count budget). In that maker world the
  strategy is opportunity- and execution-limited, not
  parameter-limited; the real book's deviation supply is richer (see
  the house-bot benchmark), so the sim's 0% is not a forecast.
- **Settlement payout is assumed fee-free.** The contract documents fees
  on *fills*. For the v3.3 baseline the assumption matters only for
  positions that ride to settlement by default, where a hypothetical
  settlement fee would change realized cash, not decisions. In v3.4 the
  PARK carry entries *do* price the settlement payout (the per-share EV
  gate), so a settlement fee would shrink the carry edge (≈ $0.05 per
  carry at a 1% fee) but cannot flip a carry decision into a loss-maker
  by itself: entry also requires the strict z gate at ask ≤ 0.97, where
  the fee-model edge is $0.09–0.19 per cycle.
- **PARK activation is conditional.** PARK only fires on runs that are
  far ahead of pace (one cycle short of the target with > 2 h left);
  on slower runs v3.4 is observationally identical to v3.3. The local
  simulations cannot measure how often that state occurs on the real
  forward book.
- **A-integration depends on the host keeping one process.** If Builderr
  restarts, scales, or per-request-sandboxes the endpoint, memory resets
  silently and the bot degrades to the stateless estimator with the full
  quadrature penalty, neutral pace, and no per-market counts — safe, but
  fewer entries, especially at τ ∈ [22, 30] where the A error is largest.
- **Clock anchoring after a mid-run restart (F6 residual).** The
  pristine-only anchor stops *false* clocks (smoke tests, health
  probes), but a restart mid-run loses the true anchor too, and a
  mid-run account is never pristine again — so the clock stays unknown
  and every time-based rule (BANK evidence, deadline crossing tiers,
  entry block) stays off for the rest of the run. That is the safe
  direction (no rule fires on a guessed clock), at the cost of the
  deadline refinements. The re-anchor rule can also slide the anchor
  forward during a run's opening pristine phase (before the first
  cycle, pristine calls keep arriving); the slide is bounded by the
  time to the first recorded cycle and only ever *understates* elapsed
  time.
- **Expensive-class outer bound (F9 interpretation).** The review's
  "mode's μ limit as the outer bound" is implemented as the gate at the
  controller's μ cap (0.006) — the most μ can ever authorize — with the
  count budget doing the rationing. Read as the *live* μ, the class
  would be dead on arrival (at run start μ ≈ 0.0043 caps the gate at
  ≈ 0.9766, the exact starvation the fix targets). A corollary: an ask
  the live μ *does* fund is an ordinary entry even above the μ = 0
  limit, and does not consume the count budget.
- **Interpretation: exit-depth level.** The strategy spec phrases the
  entry depth gate as "bid depth ≥ 5 shares at ≥ 0.97" while its own
  canonical entry example (ask 0.97, bid 0.96) must pass; we implement it
  as ≥ `shareCount` shares of bids within one tick (0.01) below the
  entry ask, floored at 0.90 — at asks ≥ 0.98 this coincides with the
  ≥ 0.97 form.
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
