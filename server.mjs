// YeNo Volume Bot v3.5 — POST /decide endpoint (v3.4 + split-exit crossing-projection guard, patch (a) only)
// Zero-dependency Node.js (node:http only).
//
// Competition: builderr.ai YeNo qualification round (paper trading).
// Start $10 simulated cash. Within a 24h run, cumulative BUY+SELL volume from
// FULLY CLOSED cycles must reach $1,000 while FLAT at the crossing moment;
// qualifiers are ranked by settled cash at that crossing (ties: lower max
// drawdown, then earlier crossing). Max 1 open position. Each BUY <= $5
// including fees. Fees per fill: 1% of notional + protocol fee
// 0.07 * shares * price * (1 - price).
//
// v3 was the comprehensive fix pass over v2 (real schema, memory-based
// realized average A, share-based sizing, mu pace controller — see
// audit-v2.md). v3.1 is a single consolidated patch from an expert
// adversarial review of v3:
//  F1 Sizing rounds UP to cents (ceil): floor-rounded maxCashUsd bought
//     < 5 shares at high asks and the evaluator rejected the BUY — the
//     whole 0.98 ask class was dead.
//  F2 Pace rate = min(lifetime rate, last-3h rate) from memory cycle
//     events; the old "last hour empty -> lifetime average" fallback let
//     a drought read as a surplus and flip the bot into BANK. BANK also
//     now requires elapsed >= 2h AND >= 12 memory cycles.
//  F3 The SPEND loose z gate (90/tau) is evidence-locked: A-coverage
//     >= 0.8 AND elapsed >= 1h AND >= 5 memory cycles AND rho < 0.9.
//     (Coverage alone is met almost immediately, so v3's lock was open.)
//  F4 Exit price tests use the depth-weighted average bid (VWAP) for the
//     held shares; ordinary ladder sells require full visible bid depth.
//  F5 Hard stop reworked: at p_hold < 0.85 the bot sells at any exit
//     price >= max(0.30, p - 0.25) — v3 only sold when the book agreed
//     with the model (bid >= p - 0.08), so in a real reversal (market
//     right, model wrong) the position rode to $0.
//  F6 Run clock anchors ONLY on a pristine-account call (cash >= 9.99,
//     zero volume / cycles, flat), with a re-anchor rule for the
//     smoke-test-then-real-run case; before that the clock is UNKNOWN
//     and pace is neutral (no BANK, no deadline rules).
//  F7 Deadline guard rewritten: no more <30min dump-at-0.90. The
//     crossing close's demanded bid now steps down near the deadline
//     (0.99 -> 0.95 <45min -> 0.90 <30min -> 0.50 <2min, the last two
//     only when the sale completes the crossing), and entries are
//     blocked in the run's final 600 s.
//  F8 Harvest entries REMOVED (BANK surplus just sets mu = 0). Recovery
//     threshold is $4.91 (5-share cost at 0.97) and recovery entries are
//     NORMAL cycles at mu = 0 — normal ladder/stop exits, not
//     hold-to-settlement rebuild bets.
//  F9 Expensive ask class (above the live-mu round-trip limit) is
//     rationed by a cash count budget instead of being banned: the pure
//     mu gate only unlocks 0.98 entries after ~$341 of cheap volume, so
//     v3 skipped the most common ask class all run.
//  F10 market_id comparisons are String()-coerced on both sides.
//
// v3.2 is the fix pass from the final audit of v3.1 (audit-v31-final.md):
//  A Expensive class banned in BANK — the count budget was mode-blind,
//    so in BANK (mu = 0, "never pay for volume") the bot still paid
//    $0.0588 per 0.98 -> 0.99 cycle, spending the exact quantity the
//    ranking is scored on (settled cash at the crossing).
//  B Crossing close: the demanded bid is now min(run-remaining schedule,
//    market-tau schedule: 0.98 / 0.95 / 0.90 at tau <= 12 / 5 / 2), and
//    completion may be claimed only on a FULL-depth sale — a partial
//    fill does not close the cycle and credits $0 volume. v3.1 stepped
//    down only on run time, so a crossing-completing sale at tau = 8
//    was refused and the position settled for $0.
//  C Pace cycle events are sourced from account.completedCycles deltas.
//    Position disappearance no longer records global pace events: a
//    position also disappears when its market SETTLES (a $0-volume
//    non-event), which inflated the pace rate toward phantom surplus.
//  D books.minOrderSize honored: shareCount = the favored book's
//    minOrderSize when it is > 5, else 5. Sizing, affordability, depth
//    gates and the expensive-class count budget all scale with it
//    (v3.1 parsed the field but hardcoded 5 everywhere).
//
// v3.3 is the final pass from the v3.2 regression audit (audit-v32.md)
// and the realistic-maker simulation (sim2/report.md):
//  E Execution-headroom sizing: maxCashUsd now buys >= shareCount
//    shares at one tick ABOVE the gate limit. v3.2 sized for exactly
//    shareCount at the limit (<= $0.01 of headroom after F1's ceil),
//    and entries fire precisely when the quote is stale-low — sim2
//    measured 83% of issued BUYs rejected at execution after an upward
//    requote inside the execution latency dropped the fill below the
//    book minimum. At aLimit 0.98 the buffered cost (5 * c(0.99) =
//    $5.003) exceeds the cap, so the size is min(cash, $5) — the
//    maximum headroom the rules permit.
//  F FIX C hardening (audit-v32 findings 1-2): the completedCycles
//    baseline is a high-water mark — a non-monotone snapshot (a
//    duplicated or stale account row) can no longer double-count a
//    completion — events recorded from a single call are capped at
//    512, and a run-clock (re-)anchor resets the baseline to the new
//    run's account value so its completions are not swallowed.
//  Recovery mode was traced end to end after sim2 showed it never
//    firing: no defect. The sim's sub-trigger cash readings were taken
//    while a position was open (the entry path is not consulted on
//    those calls) and flat cash never approached the $4.91 trigger;
//    selftest R1 proves the branch fires when reached.
//  Parameters unchanged: the sim2 sweep (z-gate numerator, mu cap,
//    expensive-class reserve) found no set beating the current one on
//    qualification (z120 was directional only, with worse end cash;
//    the mu cap and the reserve never bind at the operating point).
//
// Run:  node server.mjs        (PORT env, default 8080)

import http from 'node:http';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_TARGET_VOLUME = 1000; // overridden by rules.targetVolumeUsd
const DEFAULT_MAX_BUY_USD = 5;      // overridden by rules.maximumBuyCashUsd
const DEFAULT_RUN_HOURS = 24;       // overridden by rules.evaluationWindowHours

// Probability model (adjudicated):
//   settlement: closing 60s TWAP >= open price K  ->  YES wins
//   P(YES) = Phi(z),  z = (proj_avg - K) / sigma_comb
const SIGMA_VOL_PER_USD = 0.00006; // sigma_vol = 0.006% of spot per sqrt(second)
const K_MULT = 1.25;               // multiplicative correction on sigma_TWAP
const SIGMA_FLOOR = 3.5;           // $ noise floor on sigma

// Reference validity: reject stale / provisional reference data.
// Contract book-age limit is 2 s; the house bot used 1.5 s. We use 2.0 s.
const REF_MAX_AGE_SEC = 2.0;

// Entry zones: pre-window (60, 100], in-window [22, 60].
const ENTRY_TAU_MIN = 22;
const ENTRY_TAU_MAX = 100;
const WINDOW_SEC = 60;             // settlement TWAP window length

const ASK_HARD_CAP = 0.98;         // never buy above 0.98
const TAIL_ASK = 0.95;             // ask below this -> z threshold doubles
const MIN_SHARES = 5;              // books' minOrderSize in the sample schema
const MAX_CYCLES_PER_MARKET = 3;   // memory-based per-market cycle cap
const REENTRY_COOLDOWN_SEC = 2;    // after our SELL in the same market

// Pace / mu controller
const MU_CRUISE = 0.002;
const MU_SPEND_CAP = 0.006;
const FREE_CASH_FLOOR = 4.96;      // one max buy (5 shares @ 0.98 incl. fees)
const STOP_RESERVE = 0.70;         // ~ two stop-outs of headroom
const CYCLE_VOLUME_REF = 9.8;      // ~ buy+sell gross of one 5-share cycle
const PER_SHARE_CYCLE_VOLUME = CYCLE_VOLUME_REF / MIN_SHARES; // 1.96 (FIX D scaling)
const BANK_RHO_LARGE = 1.35;       // cyclesNeeded >= 20
const BANK_RHO_MID = 1.6;          // cyclesNeeded < 20
const BANK_RHO_SMALL = 2.0;        // cyclesNeeded <= 5
const BANK_MIN_ELAPSED_SEC = 7200; // F2: BANK needs >= 2h of observed run
const BANK_MIN_CYCLES = 12;        // F2: ... and >= 12 memory cycles
const LOOSE_MIN_ELAPSED_SEC = 3600; // F3: loose z gate evidence lock
const LOOSE_MIN_CYCLES = 5;

// Expensive ask class (F9): per-cycle realized costs used by the count
// budget. Cheap cycle (e.g. 0.97 -> 0.99) ~ $0.012; expensive cycle
// (0.98 -> 0.99) = $0.0588.
const EXPENSIVE_CYCLE_COST = 0.0588;
const CHEAP_CYCLE_COST = 0.012;

// Exit
const CROSSING_BID_RICH = 0.99;    // demanded bid on the crossing cycle
const CROSSING_BID_FORCED = 0.95;  // ... when < 45 min remain
const CROSSING_FORCED_REMAINING_SEC = 45 * 60;
const CROSSING_LATE_SEC = 30 * 60; // F7: < 30 min, crossing-completion bid
const CROSSING_LATE_BID = 0.90;
const CROSSING_FINAL_SEC = 120;    // F7: < 2 min, crossing-completion bid
const CROSSING_FINAL_BID = 0.50;
const ENTRY_DEADLINE_BLOCK_SEC = 600; // F7: no new entries in the last 600 s
const LADDER_TAU_HIGH = 30;
const LADDER_TAU_LOW = 12;

// FIX B (v3.2): market-tau relief tiers for the crossing close — when a
// sale completes the crossing, the demanded bid also steps down as the
// MARKET runs out of time, not only as the run does.
const CROSSING_TAU_12_SEC = 12;
const CROSSING_TAU_12_BID = 0.98;
const CROSSING_TAU_5_SEC = 5;
const CROSSING_TAU_5_BID = 0.95;
const CROSSING_TAU_2_SEC = 2;
const CROSSING_TAU_2_BID = 0.90;

// ---------------------------------------------------------------------------
// PARK-and-carry (new in v3.4; everything outside the PARK paths is v3.3)
//
// Terminal state: when ONE more SELL-closed cycle would cross the target
// (Vrem <= one reference cycle of volume), stop selling volume. Instead,
// carry strict-gate favorites (ask <= PARK_ASK_CAP) to settlement —
// settlement pays cash but credits zero volume — to build the ranking
// metric (cash at crossing), then cross with one normal sold cycle inside
// the final reserved window (remaining <= PARK_WINDOW_SEC lifts PARK and
// baseline logic owns everything again).
//
// Design constraints (from the pre-implementation verification):
//  - The PARK-active predicate is derived on EVERY call from account
//    fields (eligibleVolumeUsd, cashUsd) and the run clock ONLY. It never
//    reads completedCycles, so it behaves identically under both
//    evaluator semantics of that field (sells-only / settlements-counted).
//  - Cash guards gate park ENTRY (flat calls) only: a carry BUY drops
//    cash by ~$4.9, so a per-call cash predicate would deactivate PARK
//    the moment a carry is bought. The floor (10.50) is checked before
//    the buy: one full carry loss (~$4.92) still leaves >= $5.50, enough
//    for the final crossing ticket. The ceiling (17.50) means "enough
//    cash — just cross": above it PARK never activates.
//  - Carry-vs-normal classification lives ONLY in process memory
//    (mem.parkCarry). A restart loses it, and an unmarked position is
//    handled by the baseline exit logic — the failure direction is
//    always toward v3.3 baseline behavior, never toward holding a
//    position the bot cannot classify.
//  - While parked, pace modes are never consulted for entries or exits,
//    so pace drift during the volume stall (either completedCycles
//    semantics) cannot end or corrupt PARK. Baseline pace resumes when
//    PARK lifts at the final window — exactly as it would have behaved
//    without PARK.
//  - Carry sizing deliberately carries NO +1-tick execution headroom
//    (unlike baseline item E): maxCash is sized at exactly PARK_ASK_CAP,
//    so an execution requote above the cap buys < shareCount shares and
//    is rejected by the evaluator instead of filling above the cap.
// ---------------------------------------------------------------------------
const PARK_WINDOW_SEC = 120 * 60;   // final reserved window: PARK lifts at <= 2h left
const PARK_CASH_MIN = 10.50;        // entry floor: survive one full carry loss, keep >= $5.50
const PARK_CASH_MAX = 17.50;        // entry ceiling: above this, just cross normally
const PARK_ASK_CAP = 0.97; // carry entries only at ask <= cap

// Stop-loss (F5 hard-stop survival floor)
const HARD_STOP_ABS_FLOOR = 0.30;  // sell a collapsed position at >= 0.30
const HARD_STOP_TOL = 0.25;        // ... or >= p_hold - 0.25, whichever is higher

// Recovery mode (F8)
const RECOVERY_TRIGGER_CASH = 4.91; // cost of 5 shares @ 0.97 incl. fees
const RECOVERY_MIN_CASH = 2.50;

// Memory bounds
const MAX_CYCLE_EVENTS_PER_CALL = 512; // v3.3: cap FIX C delta recording per call (audit-v32 finding 2)
const TICK_RETENTION_SEC = 900;    // per-market tick buffer horizon
const MARKET_RETENTION_SEC = 3600; // prune market state idle longer than this
const EVENT_RETENTION_SEC = 26 * 3600; // cycle events: cover the whole run
const MAX_MARKETS = 64;

// ---------------------------------------------------------------------------
// Math helpers
// ---------------------------------------------------------------------------

// Standard normal CDF (Abramowitz & Stegun 26.2.17 polynomial, |eps| < 7.5e-8)
function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.319381530
    + t * (-0.356563782
    + t * (1.781477937
    + t * (-1.821255978
    + t * 1.330274429))));
  const tail = Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? 1 - tail : tail;
}

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

// F1: sizing rounds UP to cents. Floor rounding bought < 5 shares whenever
// 5 * cost(limit) had a fractional cent (at 0.98: $4.9559 -> $4.95 buys
// 4.994 shares -> evaluator rejection).
function ceilCents(x) {
  return Math.ceil(x * 100) / 100;
}

// Fee-included cost per share of BUYING at ask a:
//   a + 1% of a + 0.07 * a * (1 - a)  =  a * (1.08 - 0.07a)
function buyCostPerShare(a) {
  return a * (1.08 - 0.07 * a);
}

// Net proceeds per share of SELLING at bid b:
//   b * (1 - 0.01 - 0.07 * (1 - b))  =  b * (0.92 + 0.07b)
// At b = 0.99 -> 0.979407 ≈ 0.9794.
function sellNetPerShare(b) {
  return b * (0.92 + 0.07 * b);
}

// Largest x in [0, 1] for which pred(x) holds, assuming pred is monotone
// (true up to a point, false after). Returns 0 if pred(0) is false.
function largestTrue(pred) {
  if (!pred(0)) return 0;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60; i += 1) {
    const mid = (lo + hi) / 2;
    if (pred(mid)) lo = mid; else hi = mid;
  }
  return lo;
}

// Largest ask whose fee-inclusive cost of exactly `shares` shares fits a
// cash cap (the evaluator converts maxCashUsd to shares at this same cost).
function maxAffordableAsk(cashCap, shares) {
  if (!(cashCap > 0)) return 0;
  return largestTrue((a) => shares * buyCostPerShare(a) <= cashCap);
}

// Largest ask passing the round-trip gate against expected exit bid bExp
// with volume shadow price mu:
//   a * (1.08 - 0.07a) <= r(bExp) + mu * (a + bExp)
function maxGateAsk(bExp, mu) {
  const r = sellNetPerShare(bExp);
  return largestTrue((a) => buyCostPerShare(a) <= r + mu * (a + bExp));
}

// F1 sizing + v3.3 execution headroom: maxCashUsd for `shares` shares at
// one tick ABOVE the limit ask (buffered price min(aLimit + 0.01, 0.99)),
// ceiled to cents, capped at min(cash, rules max, $5). v3.2 sized for
// exactly `shares` at aLimit itself, leaving <= $0.01 of headroom after
// F1's ceil — and entries fire precisely when the quote is stale-low, so
// any upward requote inside the 250 ms execution latency dropped the
// fill below the book minimum and the evaluator rejected the BUY (sim2:
// 83% of issued BUYs rejected). The buffered amount buys >= `shares`
// shares at any execution ask <= aLimit + 0.01. At aLimit = 0.98 the
// buffered price is 0.99 and 5 * c(0.99) = $5.003 exceeds the cap, so
// maxCashUsd becomes min(cash, $5) — the maximum headroom the rules
// permit. Fills below the buffer buy slightly more than `shares` shares
// (exits use the actual position shares, so this is safe); fills inside
// the 1-tick requote band pay up to ~1 tick over the gate price — the
// deliberate cost of not losing the cycle to a sub-minimum rejection.
// Affordability is still judged at aLimit itself (maxAffordableAsk),
// unchanged: the buffer is execution headroom, not a strategy limit.
function sizeMaxCash(aLimit, obs, shares) {
  const bufferedPrice = Math.min(aLimit + 0.01, 0.99);
  return Math.min(
    ceilCents(shares * buyCostPerShare(bufferedPrice)),
    obs.cash,
    obs.maxBuy,
    DEFAULT_MAX_BUY_USD,
  );
}

// ---------------------------------------------------------------------------
// Book helpers — books are L2 arrays [[price, size], ...], best first.
// A side may be empty (one-sided book); never derive one side from the other.
// ---------------------------------------------------------------------------

function sanitizeBook(raw) {
  const clean = (levels) => {
    if (!Array.isArray(levels)) return [];
    const out = [];
    for (const lv of levels) {
      if (Array.isArray(lv) && isNum(lv[0]) && isNum(lv[1]) && lv[0] > 0 && lv[0] <= 1 && lv[1] > 0) {
        out.push([lv[0], lv[1]]);
      }
    }
    return out;
  };
  const bids = clean(raw?.bids).sort((x, y) => y[0] - x[0]);
  const asks = clean(raw?.asks).sort((x, y) => x[0] - y[0]);
  return { bids, asks, minOrderSize: isNum(raw?.minOrderSize) ? raw.minOrderSize : MIN_SHARES };
}

function bestBid(book) {
  return book && book.bids.length ? book.bids[0][0] : null;
}

function bestAsk(book) {
  return book && book.asks.length ? book.asks[0][0] : null;
}

// Total ask size available at prices <= limit (what a BUY could lift).
function askDepthWithin(book, limit) {
  let total = 0;
  for (const [px, sz] of book.asks) {
    if (px <= limit) total += sz;
  }
  return total;
}

// Total bid size at prices >= level (what a SELL could hit immediately).
function bidDepthAtOrAbove(book, level) {
  let total = 0;
  for (const [px, sz] of book.bids) {
    if (px >= level) total += sz;
  }
  return total;
}

// F4: depth-weighted average bid (VWAP) for selling `shares` across the
// bid levels, plus total visible bid depth. vwap is averaged over the
// shares that could actually be sold (min(shares, depth)); full is true
// when visible depth covers the whole position.
function exitEval(book, shares) {
  let depth = 0;
  let filled = 0;
  let notional = 0;
  let remaining = shares;
  for (const [px, sz] of book.bids) {
    depth += sz;
    if (remaining > 0) {
      const take = Math.min(sz, remaining);
      notional += take * px;
      filled += take;
      remaining -= take;
    }
  }
  return {
    topBid: bestBid(book),
    depth,
    filledShares: filled,
    vwap: filled > 0 ? notional / filled : null,
    full: depth >= shares,
  };
}

// ---------------------------------------------------------------------------
// In-process memory — an optimization, never a correctness dependency.
// Everything below must work (conservatively) on empty memory: a cold
// process has no tick buffer (stateless A fallback), no run clock (neutral
// CRUISE pace), and no cycle counts.
// ---------------------------------------------------------------------------

function createMemory() {
  return {
    firstSeenTs: null, // run-clock anchor (F6: pristine-account calls only)
    markets: new Map(), // marketId -> market state
    cycleEvents: [], // timestamps of completed cycles (all markets; FIX C: account-sourced)
    lastAccountCycles: null, // FIX C: baseline for account.completedCycles deltas
    expensiveUsed: 0, // F9: expensive-class entries issued this run
    parkCarry: new Map(), // PARK: marketId -> { outcome, ts, seen } carry markers (memory only; lost on restart -> baseline behavior)
    parkEngaged: false, // PARK: latch — true once PARK has been entry-eligible this run; scopes the final-window pace neutralization to runs that actually parked
  };
}

function marketState(mem, marketId) {
  let st = mem.markets.get(marketId);
  if (!st) {
    st = {
      ticks: [], // [{t, px}] sorted by t — reference.btcMidUsd observations
      lastPos: null, // position snapshot for THIS market from the prior call
      cycles: 0, // completed cycles observed in this market
      lastSellTs: null, // observation timestamp of our last SELL here
      lastSeen: 0,
    };
    mem.markets.set(marketId, st);
  }
  return st;
}

// Record the tick, source global pace cycle events from the account
// (FIX C), detect a completed cycle in this market (position went
// open -> null between calls; per-market cap bookkeeping only), and
// prune stale state. Called only for calls whose reference passed the
// validity gate.
function recordObservation(mem, obs) {
  const st = marketState(mem, obs.marketId);
  st.lastSeen = obs.timestamp;

  // FIX C: global pace cycle events come from the ACCOUNT's
  // completedCycles deltas — the evaluator's own count of closed cycles.
  // Position disappearance must NOT source them: a position also
  // disappears when its market settles or is redeemed, and a settled
  // cycle credits $0 volume, so counting it inflated the pace rate
  // toward phantom surplus (the F2 failure entering via the event
  // source). If the field is absent/non-numeric on a call, record
  // nothing for that call — a missing field is no evidence, which keeps
  // the pace estimate conservative.
  //
  // v3.3 hardening (audit-v32 findings 1-2): the baseline is a
  // HIGH-WATER MARK. v3.2 followed the baseline down as well as up, so
  // a non-monotone snapshot (a duplicated/replayed row, or an
  // interleaved adjacent-market row carrying a stale account state)
  // re-counted the same completion when the value recovered — the
  // phantom-surplus direction FIX C exists to kill, re-entering through
  // the event source (probe: twelve 0->1->0->1 oscillations satisfied
  // BANK's >= 12-cycle evidence test with 1 net completion). Now only
  // an increase over the highest value seen records events, so recorded
  // events can never exceed the account's lifetime completions under
  // any input sequence; lower values are ignored and the baseline is
  // left unchanged. The one legitimate reset — a new run in the same
  // process — is handled where the F6 clock (re-)anchors (see the HTTP
  // handler), which restarts the baseline from the new run's account.
  // Events recorded from a single call are capped at
  // MAX_CYCLE_EVENTS_PER_CALL: the delta was the one place an input
  // field directly controlled a loop bound.
  if (obs.completedCyclesPresent) {
    if (mem.lastAccountCycles === null) {
      mem.lastAccountCycles = obs.completedCycles;
    } else if (obs.completedCycles > mem.lastAccountCycles) {
      const delta = Math.min(
        obs.completedCycles - mem.lastAccountCycles,
        MAX_CYCLE_EVENTS_PER_CALL,
      );
      for (let i = 0; i < delta; i += 1) mem.cycleEvents.push(obs.timestamp);
      mem.lastAccountCycles = obs.completedCycles;
    }
    // value <= baseline: replay / stale snapshot — record nothing and
    // keep the high-water baseline.
  }

  // Tick buffer (keep sorted; calls are normally chronological).
  const ticks = st.ticks;
  const tick = { t: obs.timestamp, px: obs.S };
  if (!ticks.length || ticks[ticks.length - 1].t <= tick.t) ticks.push(tick);
  else {
    ticks.push(tick);
    ticks.sort((a, b) => a.t - b.t);
  }
  const cutoff = obs.timestamp - TICK_RETENTION_SEC;
  while (ticks.length && ticks[0].t < cutoff) ticks.shift();

  // Per-market cycle detection (F10: String()-coerced id comparison).
  // This drives ONLY the per-market cycle cap (conservative either way);
  // global pace events are account-sourced above (FIX C).
  const currPos = (obs.position && String(obs.position.market_id) === obs.marketId)
    ? obs.position
    : null;
  if (st.lastPos && !currPos) {
    st.cycles += 1;
  }
  st.lastPos = currPos
    ? { market_id: currPos.market_id, outcome: currPos.outcome, shares: currPos.shares }
    : null;

  // Prune idle markets and old cycle events.
  if (mem.markets.size > MAX_MARKETS) {
    for (const [id, m] of mem.markets) {
      if (id !== obs.marketId && m.lastSeen < obs.timestamp - MARKET_RETENTION_SEC) {
        mem.markets.delete(id);
      }
    }
  }
  const evCutoff = obs.timestamp - EVENT_RETENTION_SEC;
  while (mem.cycleEvents.length && mem.cycleEvents[0] < evCutoff) mem.cycleEvents.shift();
}

// ---------------------------------------------------------------------------
// Realized window average A from the tick buffer.
//
// The settlement window is [close-60, close], close = timestamp + tau.
// A is the time-weighted (trapezoidal) average of ticks inside the elapsed
// part [close-60, now]. Coverage = covered span / elapsed window length.
// The sampling error of A is charged with the Brownian-bridge gap formula
//   var(A) = sigma_vol^2 * (sum of gap^3 over consecutive ticks, plus the
//            leading edge gap and trailing gap, all cubed)
//            / (3 * elapsed^2)
// and enters proj_avg scaled by (60-tau)/60. With coverage < 0.8 (or an
// empty buffer, e.g. after a host restart) we fall back to the stateless
// estimator A := S charged with the FULL stateless error
// ((60-tau)/60) * sigma_vol * sqrt((60-tau)/3) — the exact std of (S - A)
// for a random walk. The charged error is never allowed below the stateless
// error attributable to the uncovered fraction; taking the min against the
// full stateless error keeps it conservative and monotone in information.
// ---------------------------------------------------------------------------

function windowAverage(st, now, tau, S, sigmaVol) {
  if (tau >= WINDOW_SEC) {
    // Closing window has not started; A plays no role.
    return { A: S, coverage: 1, sigmaAProj: 0 };
  }
  const close = now + tau;
  const winStart = close - WINDOW_SEC;
  const elapsedWin = WINDOW_SEC - tau; // > 0 here
  const statelessErr = (elapsedWin / WINDOW_SEC) * sigmaVol * Math.sqrt(elapsedWin / 3);

  const ticks = st.ticks.filter((tk) => tk.t >= winStart && tk.t <= now);
  if (ticks.length < 2) {
    return { A: S, coverage: 0, sigmaAProj: statelessErr };
  }
  const first = ticks[0];
  const last = ticks[ticks.length - 1];
  const span = last.t - first.t;
  const coverage = clamp(span / elapsedWin, 0, 1);
  if (coverage < 0.8) {
    return { A: S, coverage, sigmaAProj: statelessErr };
  }

  // Trapezoidal average over the covered span.
  let integral = 0;
  let gapCubeSum = Math.pow(first.t - winStart, 3) + Math.pow(now - last.t, 3);
  for (let i = 1; i < ticks.length; i += 1) {
    const dt = ticks[i].t - ticks[i - 1].t;
    integral += 0.5 * (ticks[i].px + ticks[i - 1].px) * dt;
    gapCubeSum += Math.pow(dt, 3);
  }
  const A = integral / span;
  const varA = (sigmaVol * sigmaVol * gapCubeSum) / (3 * elapsedWin * elapsedWin);
  const sigmaAProj = Math.min(
    (elapsedWin / WINDOW_SEC) * Math.sqrt(varA),
    statelessErr,
  );
  return { A, coverage, sigmaAProj };
}

// ---------------------------------------------------------------------------
// Probability model.
//   sigma_comb = max( sqrt((1.25*sigma_TWAP)^2 + (1.25*sigma_A_proj)^2), 3.5 )
// With full A coverage sigma_A_proj ≈ 0 and sigma_comb reduces to sigma_eff
// = max(1.25*sigma_TWAP, 3.5). The 1.25 factor is applied to the A error as
// well: the same calibration uncertainty that inflates sigma_TWAP applies to
// the estimated-average term.
// ---------------------------------------------------------------------------

function modelProbability(obs, win) {
  const { tau, K, S } = obs;
  const sigmaVol = SIGMA_VOL_PER_USD * S;
  const sigmaTwap = tau <= WINDOW_SEC
    ? sigmaVol * (tau / WINDOW_SEC) * Math.sqrt(tau / 3)
    : sigmaVol * Math.sqrt(tau - 40);

  let projAvg;
  if (tau > WINDOW_SEC) projAvg = S;
  else projAvg = ((WINDOW_SEC - tau) * win.A + tau * S) / WINDOW_SEC;

  const sigmaComb = Math.max(
    Math.hypot(K_MULT * sigmaTwap, K_MULT * win.sigmaAProj),
    SIGMA_FLOOR,
  );
  const z = (projAvg - K) / sigmaComb;
  const pYes = clamp(normCdf(z), 0.001, 0.999);
  return { projAvg, sigmaVol, sigmaTwap, sigmaComb, z, pYes, coverage: win.coverage };
}

// ---------------------------------------------------------------------------
// Pace / mu controller.
//
// State: V_done (account.eligibleVolumeUsd), cycles done/needed, and the
// memory run clock. The completion rate (F2) is estimated from memory
// cycle events ONLY (sourced from account.completedCycles deltas, FIX C),
// as min(lifetime rate, last-3h rate) — v3's fallback
// (last hour empty -> lifetime average of the ACCOUNT's completedCycles)
// let a drought read as a surplus. rho = (rate * remaining) / cyclesNeeded
// selects the mode; mu is the single volume shadow price for entries:
//   BANK   (rho safely above the ~98-99% line AND elapsed >= 2h AND
//          >= 12 memory cycles): mu = 0 — never pay for volume.
//   CRUISE (0.9 <= rho < BANK line): mu = 0.002.
//   SPEND  (rho < 0.9): mu = min(0.006, free cash / V_rem), where free cash
//          is cash above one max buy ($4.96) plus a $0.70 stop reserve.
// Unknown clock (no pristine anchor yet, F6) -> neutral CRUISE values.
// ---------------------------------------------------------------------------

function paceState(obs, mem) {
  const Vrem = Math.max(0, obs.targetVolume - obs.volume);
  const cyclesNeeded = Math.ceil(Vrem / CYCLE_VOLUME_REF);
  const memCycles = mem.cycleEvents.length;
  const base = { Vrem, cyclesNeeded, memCycles, rho: null, remaining: null, elapsed: null, clockKnown: false };

  if (mem.firstSeenTs === null) {
    return { ...base, mode: 'CRUISE', mu: MU_CRUISE };
  }
  const runSec = obs.runHours * 3600;
  const elapsed = clamp(obs.timestamp - mem.firstSeenTs, 0, runSec);
  const remaining = runSec - elapsed;

  // F2 rate: min(lifetime, last-3h), memory events only; 0 if none.
  let rate = 0;
  if (memCycles > 0) {
    const rateLifetime = memCycles / Math.max(elapsed, 1);
    const win3h = clamp(elapsed, 1, 3 * 3600);
    const t3 = obs.timestamp - 3 * 3600;
    let ev3 = 0;
    for (const t of mem.cycleEvents) if (t >= t3) ev3 += 1;
    rate = Math.min(rateLifetime, ev3 / win3h);
  }

  const rho = cyclesNeeded > 0 ? (rate * remaining) / cyclesNeeded : Infinity;
  const bankThreshold = cyclesNeeded <= 5 ? BANK_RHO_SMALL
    : cyclesNeeded < 20 ? BANK_RHO_MID
    : BANK_RHO_LARGE;

  if (rho >= bankThreshold && elapsed >= BANK_MIN_ELAPSED_SEC && memCycles >= BANK_MIN_CYCLES) {
    return { ...base, mode: 'BANK', mu: 0, rho, remaining, elapsed, clockKnown: true };
  }
  if (rho >= 0.9) {
    return { ...base, mode: 'CRUISE', mu: MU_CRUISE, rho, remaining, elapsed, clockKnown: true };
  }
  const mu = Math.min(
    MU_SPEND_CAP,
    Math.max(0, (obs.cash - FREE_CASH_FLOOR - STOP_RESERVE) / Math.max(Vrem, 1)),
  );
  return { ...base, mode: 'SPEND', mu, rho, remaining, elapsed, clockKnown: true };
}

// Expected exit bid used to price entries: the ladder rung a position
// entered now can realistically be sold at.
function expectedExitBid(tau) {
  if (tau >= 40) return 0.99;
  if (tau >= 25) return 0.985;
  return 0.98;
}

function zGate(tau, numerator) {
  return Math.max(3, numerator / tau);
}

// ---------------------------------------------------------------------------
// Request normalization — the REAL schema only. Returns null when an
// essential structural field is missing or unparseable (-> 200 HOLD).
// Reference *validity* (staleness / provisional) is a separate gate below.
// ---------------------------------------------------------------------------

function normalizeRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;

  const timestamp = body.timestamp;
  const market = body.market;
  const account = body.account;
  if (!isNum(timestamp)) return null;
  if (market === null || typeof market !== 'object') return null;
  if (typeof market.id !== 'string' && typeof market.id !== 'number') return null;
  if (!isNum(market.secondsToClose) || market.secondsToClose < 0) return null;
  if (account === null || typeof account !== 'object') return null;
  if (!isNum(account.cashUsd) || !isNum(account.eligibleVolumeUsd)) return null;

  const rules = (body.rules && typeof body.rules === 'object') ? body.rules : {};
  const ref = (body.reference && typeof body.reference === 'object') ? body.reference : null;

  // Position: account.position, snake_case fields. A non-null but
  // unparseable position is treated as malformed (never guess flat).
  let position = null;
  if (account.position !== null && account.position !== undefined) {
    const p = account.position;
    if (typeof p !== 'object'
      || (p.outcome !== 'YES' && p.outcome !== 'NO')
      || !isNum(p.shares) || p.shares <= 0) {
      return null;
    }
    position = {
      market_id: p.market_id,
      outcome: p.outcome,
      shares: p.shares,
      buy_gross_usd: isNum(p.buy_gross_usd) ? p.buy_gross_usd : 0,
      buy_fees_usd: isNum(p.buy_fees_usd) ? p.buy_fees_usd : 0,
      sell_gross_usd: isNum(p.sell_gross_usd) ? p.sell_gross_usd : 0,
      sell_fees_usd: isNum(p.sell_fees_usd) ? p.sell_fees_usd : 0,
    };
  }

  const booksRaw = (body.books && typeof body.books === 'object') ? body.books : {};
  return {
    timestamp,
    marketId: String(market.id),
    tau: market.secondsToClose,
    cash: account.cashUsd,
    volume: account.eligibleVolumeUsd,
    completedCycles: isNum(account.completedCycles) ? account.completedCycles : 0,
    completedCyclesPresent: isNum(account.completedCycles), // FIX C: delta sourcing needs presence
    position,
    maxBuy: isNum(rules.maximumBuyCashUsd) ? rules.maximumBuyCashUsd : DEFAULT_MAX_BUY_USD,
    targetVolume: isNum(rules.targetVolumeUsd) ? rules.targetVolumeUsd : DEFAULT_TARGET_VOLUME,
    runHours: isNum(rules.evaluationWindowHours) ? rules.evaluationWindowHours : DEFAULT_RUN_HOURS,
    // Reference fields (validity checked by referenceValid).
    S: ref && isNum(ref.btcMidUsd) ? ref.btcMidUsd : null,
    K: ref && isNum(ref.openingTargetUsd) ? ref.openingTargetUsd : null,
    refObservedAt: ref && isNum(ref.observedAt) ? ref.observedAt : null,
    refTargetObservedAt: ref && isNum(ref.targetObservedAt) ? ref.targetObservedAt : null,
    refProvisional: ref ? ref.targetProvisional === true : true,
    books: {
      YES: sanitizeBook(booksRaw.YES),
      NO: sanitizeBook(booksRaw.NO),
    },
  };
}

// Reference validity gate: the contract instructs bots to reject stale or
// provisional reference data rather than infer the unobservable.
function referenceValid(obs) {
  if (obs.S === null || obs.K === null || obs.S <= 0 || obs.K <= 0) return false;
  if (obs.refProvisional) return false;
  if (obs.refObservedAt === null) return false;
  if (obs.timestamp - obs.refObservedAt > REF_MAX_AGE_SEC) return false;
  if (obs.refTargetObservedAt !== null && obs.refTargetObservedAt > obs.timestamp) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Exit logic, priority order:
//   1. crossing close (demanded bid = min(run-remaining schedule F7,
//      market-tau schedule FIX B); completion requires full depth)
//   2. two-tier stop-loss (F5 hard stop)
//   3. normal ladder (F4: VWAP price test + full-depth requirement)
// While a crossing is projected but the exit price is below the demanded
// bid, the ladder is skipped — do not dump the crossing cycle cheap while
// time remains — but the stop-loss still applies.
// All price tests use the F4 depth-weighted average bid (VWAP) for the
// held shares, except the hard stop on insufficient depth (top bid, F5).
// ---------------------------------------------------------------------------

function stopLossFires(obs, pos, model, ev) {
  const pHold = pos.outcome === 'YES' ? model.pYes : 1 - model.pYes;
  // F5 hard stop: the model has collapsed. Sell at any realizable price at
  // or above the survival floor max(0.30, p - 0.25) — v3 required the book
  // to agree with the model (bid >= p - 0.08), which is exactly false in a
  // real reversal, so the position rode to $0. Price basis: depth-VWAP
  // when depth covers the position, else the top bid. If no bid reaches
  // the floor, HOLD — the book is gone and settlement is the only path.
  if (pHold < 0.85) {
    const floor = Math.max(HARD_STOP_ABS_FLOOR, pHold - HARD_STOP_TOL);
    const pxTest = ev.full ? ev.vwap : ev.topBid;
    if (pxTest !== null && pxTest >= floor) {
      return `hard stop-loss: held-side p ${pHold.toFixed(3)} < 0.85, exit px ${pxTest} >= floor ${floor.toFixed(3)}`;
    }
  }
  // Soft stop (price basis: depth-VWAP over the sellable shares).
  if (model.coverage >= 0.8) {
    if (pHold < 0.95 && ev.vwap !== null && ev.vwap >= pHold - 0.03) {
      return `soft stop-loss: held-side p ${pHold.toFixed(3)} < 0.95, vwap ${ev.vwap} >= p - 0.03`;
    }
  } else {
    // Without a trustworthy A the model's late-window p whipsaws; use the
    // market itself: VWAP has fallen >= 0.04 below our entry price proxy
    // (buy_gross / shares) while still >= 0.90.
    const entryPx = pos.shares > 0 ? pos.buy_gross_usd / pos.shares : null;
    if (entryPx !== null && entryPx > 0 && ev.vwap !== null && ev.vwap <= entryPx - 0.04 && ev.vwap >= 0.90) {
      return `soft stop-loss (market): vwap ${ev.vwap} <= entry ${entryPx.toFixed(3)} - 0.04`;
    }
  }
  return null;
}

function decideExit(obs, pos, model, pace) {
  const book = obs.books[pos.outcome];
  const ev = exitEval(book, pos.shares);
  if (ev.topBid === null || ev.vwap === null) {
    return { body: { action: 'HOLD' }, reason: 'holding: no bid on held side' };
  }
  const remaining = pace.remaining; // null when the clock is unknown

  // 1. Crossing close: eligible volume jumps by buy_gross + sell_gross
  // when this cycle closes (the open cycle's buy leg is NOT yet in
  // eligibleVolumeUsd). FIX B: completion may be claimed ONLY on a
  // full-depth sale — a partial fill does not close the cycle and
  // credits $0 volume, so on partial depth this branch does not fire
  // and the position falls through to the stops/ladder below.
  // The demanded bid is min(run-remaining schedule, market-tau
  // schedule). The run schedule (F7): 0.99 normally, 0.95 inside 45 min,
  // then 0.90 inside 30 min and 0.50 inside the final 2 min. The tau
  // schedule (FIX B) applies because this sale completes the crossing:
  // tau <= 12 -> 0.98, tau <= 5 -> 0.95, tau <= 2 -> 0.90 (no relief
  // above tau 12). v3.1 used the run schedule alone, so at tau = 8 with
  // hours of run left it demanded 0.99, refused a 0.985 VWAP, and the
  // market settled — the crossing was lost outright. Qualification is
  // a moment, not an end state: there is no separate "dump to get
  // flat" rule.
  // v3.5 patch (a): split-exit guard. After a partial SELL fill, the
  // snapshot's sell_gross_usd is the already-sold part of THIS cycle and
  // must count toward the crossing projection — but only when the
  // snapshot self-proves a split exit: sell_gross_usd > 0 AND
  // buy_gross_usd / shares > 1.0 (a full position's per-share buy gross
  // can never exceed the 0.99 max buy price; a residual-share snapshot
  // inflates the ratio, e.g. 9.800). The credit is capped at $5.50: one
  // cycle holds ~5 shares bought for <= $5 all-in, so its total sell
  // gross cannot exceed ~5.5 shares x $0.99. In every other snapshot
  // shape (sell_gross 0 / missing / full position) this adds exactly 0
  // and behavior is identical to v3.4.
  let splitSellGross = 0;
  if (isNum(pos.sell_gross_usd) && pos.sell_gross_usd > 0 && pos.shares > 0
    && pos.buy_gross_usd / pos.shares > 1.0) {
    splitSellGross = Math.min(pos.sell_gross_usd, 5.50);
  }
  const projected = obs.volume + pos.buy_gross_usd + splitSellGross + ev.vwap * ev.filledShares;
  const crossingPending = ev.full && projected >= obs.targetVolume;
  if (crossingPending) {
    let runBid = CROSSING_BID_RICH;
    if (remaining !== null) {
      if (remaining < CROSSING_FINAL_SEC) runBid = CROSSING_FINAL_BID;
      else if (remaining < CROSSING_LATE_SEC) runBid = CROSSING_LATE_BID;
      else if (remaining < CROSSING_FORCED_REMAINING_SEC) runBid = CROSSING_BID_FORCED;
    }
    let tauBid = Infinity;
    if (obs.tau <= CROSSING_TAU_2_SEC) tauBid = CROSSING_TAU_2_BID;
    else if (obs.tau <= CROSSING_TAU_5_SEC) tauBid = CROSSING_TAU_5_BID;
    else if (obs.tau <= CROSSING_TAU_12_SEC) tauBid = CROSSING_TAU_12_BID;
    const needBid = Math.min(runBid, tauBid);
    const binding = needBid === tauBid && needBid === runBid ? 'run+tau schedules'
      : needBid === tauBid ? 'tau schedule' : 'run schedule';
    if (ev.vwap >= needBid) {
      return { body: { action: 'SELL' }, reason: `crossing close: projected volume ${projected.toFixed(2)} >= ${obs.targetVolume}, vwap ${ev.vwap} >= ${needBid} (${binding})` };
    }
  }

  // 2. Stop-loss (applies also while a crossing is pending).
  const stopReason = stopLossFires(obs, pos, model, ev);
  if (stopReason) {
    return { body: { action: 'SELL' }, reason: stopReason };
  }

  // 3. Normal ladder — evaluated every call, so a 0.99 VWAP sells at any
  // tau. Skipped while a crossing is pending below its demanded price.
  // F4: an ordinary ladder sell additionally requires full visible bid
  // depth — a partial exit that strands < 5 shares is worse than waiting.
  if (!crossingPending) {
    const reservation = obs.tau > LADDER_TAU_HIGH ? 0.99
      : obs.tau > LADDER_TAU_LOW ? 0.985
      : (pace.mode === 'SPEND' ? 0.97 : 0.98);
    if (ev.full && ev.vwap >= reservation) {
      return { body: { action: 'SELL' }, reason: `ladder close: tau ${obs.tau}, vwap ${ev.vwap} >= ${reservation} (${pace.mode})` };
    }
  }

  // 4. Otherwise hold — including riding a near-certain position to
  // settlement at tau <= 5 rather than selling below reservation: a settled
  // cycle's $0 volume is cheaper than a firesale.
  return {
    body: { action: 'HOLD' },
    reason: crossingPending
      ? 'crossing pending: holding for a better bid'
      : 'holding (no crossing, stop, or ladder rule met)',
  };
}

// ---------------------------------------------------------------------------
// Entry logic — flat only.
// ---------------------------------------------------------------------------

function decideEntry(obs, model, pace, st, mem) {
  const { tau } = obs;
  if (tau < ENTRY_TAU_MIN || tau > ENTRY_TAU_MAX) {
    return { body: { action: 'HOLD' }, reason: `tau ${tau} outside entry zones [${ENTRY_TAU_MIN}, 60] / (60, ${ENTRY_TAU_MAX}]` };
  }
  if (pace.Vrem <= 0) {
    return { body: { action: 'HOLD' }, reason: 'volume target already reached' };
  }
  // F7(c): no new entries in the run's final 600 s (clock known) — a cycle
  // opened there cannot be managed to a clean crossing.
  if (pace.clockKnown && pace.remaining !== null && pace.remaining < ENTRY_DEADLINE_BLOCK_SEC) {
    return { body: { action: 'HOLD' }, reason: `entries blocked: ${pace.remaining.toFixed(0)}s left in run (< ${ENTRY_DEADLINE_BLOCK_SEC})` };
  }
  if (st.cycles >= MAX_CYCLES_PER_MARKET) {
    return { body: { action: 'HOLD' }, reason: `per-market cycle cap (${MAX_CYCLES_PER_MARKET}) reached` };
  }
  if (st.lastSellTs !== null && obs.timestamp - st.lastSellTs < REENTRY_COOLDOWN_SEC) {
    return { body: { action: 'HOLD' }, reason: 're-entry cooldown after SELL in this market' };
  }

  const favYes = model.projAvg > obs.K;
  const outcome = favYes ? 'YES' : 'NO';
  const book = obs.books[outcome];
  // FIX D: honor the favored book's minOrderSize (parsed at
  // normalization, hardcoded to 5 before v3.2). shareCount drives every
  // sizing, affordability and depth computation below; the sample
  // schema's 5 remains the floor when the field is absent or <= 5.
  const shareCount = isNum(book.minOrderSize) && book.minOrderSize > MIN_SHARES
    ? book.minOrderSize
    : MIN_SHARES;
  const ask = bestAsk(book);
  if (ask === null) {
    return { body: { action: 'HOLD' }, reason: `no ask on favored side ${outcome} (one-sided book)` };
  }
  if (ask > ASK_HARD_CAP) {
    return { body: { action: 'HOLD' }, reason: `fav ask ${ask} > hard cap ${ASK_HARD_CAP}` };
  }
  const zFav = Math.abs(model.z);
  const cashCap = Math.min(obs.cash, obs.maxBuy);
  const bExp = expectedExitBid(tau);
  const aAfford = maxAffordableAsk(cashCap, shareCount);
  const aLimit0 = Math.min(ASK_HARD_CAP, maxGateAsk(bExp, 0), aAfford);
  const aLimitMu = Math.min(ASK_HARD_CAP, maxGateAsk(bExp, pace.mu), aAfford);

  // Depth gates shared by every entry path: ask depth within the limit
  // price must cover shareCount shares, and there must be immediate exit
  // depth: >= shareCount shares of bids at most one tick (0.01) below
  // the entry ask (the house bot's immediate-exit requirement; see
  // README note).
  const depthOk = (limit) => {
    if (askDepthWithin(book, limit) < shareCount) {
      return `ask depth within limit ${limit.toFixed(3)} < ${shareCount} shares`;
    }
    const exitLevel = Math.max(ask - 0.01, 0.90);
    if (bidDepthAtOrAbove(book, exitLevel) < shareCount) {
      return `no immediate exit depth: < ${shareCount} shares bid at >= ${exitLevel.toFixed(2)}`;
    }
    return null;
  };

  // ---- Recovery mode (F8): cash below the cost of 5 shares @ 0.97.
  // Recovery entries are NORMAL cycles: strict z gate, round-trip gate at
  // mu = 0, exactly shareCount shares affordable at the current ask, F1
  // sizing — and they exit through the normal ladder/stops. (v3 marked
  // them harvest / hold-to-settlement; that turned a small bankroll into
  // a sequence of all-or-nothing settlement bets.)
  if (obs.cash < RECOVERY_TRIGGER_CASH) {
    if (obs.cash < RECOVERY_MIN_CASH) {
      return { body: { action: 'HOLD' }, reason: `recovery: cash ${obs.cash.toFixed(2)} < ${RECOVERY_MIN_CASH} floor` };
    }
    let Gr = zGate(tau, 150);
    if (ask < TAIL_ASK) Gr *= 2;
    if (zFav < Gr) {
      return { body: { action: 'HOLD' }, reason: `recovery: z_fav ${zFav.toFixed(2)} < ${Gr.toFixed(2)} (strict)` };
    }
    if (aAfford < ask) {
      return { body: { action: 'HOLD' }, reason: `recovery: cannot afford ${shareCount} shares at ask ${ask} (affordable up to ${aAfford.toFixed(3)})` };
    }
    if (aLimit0 < ask) {
      return { body: { action: 'HOLD' }, reason: `recovery: round-trip gate at mu=0: limit ask ${aLimit0.toFixed(4)} < ask ${ask}` };
    }
    const dFail = depthOk(aLimit0);
    if (dFail) return { body: { action: 'HOLD' }, reason: `recovery: ${dFail}` };
    const maxCashUsd = sizeMaxCash(aLimit0, obs, shareCount);
    if (maxCashUsd <= 0) {
      return { body: { action: 'HOLD' }, reason: 'recovery: non-positive size' };
    }
    return {
      body: { action: 'BUY', outcome, maxCashUsd },
      reason: `recovery entry ${outcome}: ask ${ask}, z ${zFav.toFixed(2)} >= ${Gr.toFixed(2)}, normal cycle at mu=0`,
    };
  }

  // ---- Gate 1: z. The SPEND loose gate (90/tau) is evidence-locked (F3):
  // coverage >= 0.8 alone is met almost immediately, so it additionally
  // requires a known clock with >= 1h elapsed, >= 5 memory cycles, and
  // rho < 0.9. Otherwise every mode uses the strict 150/tau gate.
  const looseZ = pace.mode === 'SPEND'
    && model.coverage >= 0.8
    && pace.clockKnown
    && pace.elapsed !== null && pace.elapsed >= LOOSE_MIN_ELAPSED_SEC
    && pace.memCycles >= LOOSE_MIN_CYCLES
    && pace.rho !== null && pace.rho < 0.9;
  let G = zGate(tau, looseZ ? 90 : 150);
  if (ask < TAIL_ASK) G *= 2; // tail protection
  if (zFav < G) {
    return { body: { action: 'HOLD' }, reason: `z_fav ${zFav.toFixed(2)} < ${G.toFixed(2)} (${pace.mode}, coverage ${model.coverage.toFixed(2)})` };
  }

  // ---- Normal entry: ask within the live-mu round-trip limit (this also
  // covers every ask <= aLimit0, the mu=0 limit: cheap entries are never
  // count-capped).
  if (ask <= aLimitMu) {
    const dFail = depthOk(aLimitMu);
    if (dFail) return { body: { action: 'HOLD' }, reason: dFail };
    const maxCashUsd = sizeMaxCash(aLimitMu, obs, shareCount);
    if (maxCashUsd <= 0) {
      return { body: { action: 'HOLD' }, reason: 'non-positive size' };
    }
    return {
      body: { action: 'BUY', outcome, maxCashUsd },
      reason: `entry ${outcome}: z ${zFav.toFixed(2)} >= ${G.toFixed(2)}, ask ${ask} <= limit ${aLimitMu.toFixed(4)} (b_exp ${bExp}, mu ${pace.mu.toFixed(4)}, ${pace.mode}, coverage ${model.coverage.toFixed(2)})`,
    };
  }

  // ---- Expensive class (F9): the ask is above the mu=0 limit AND above
  // the live-mu limit, so the mu budget alone would never fund it (at run
  // start mu ≈ 0.0043 keeps the 0.98 class shut until ~$341 of cheap
  // volume is done). These entries are rationed by a cash count budget
  // instead of banned. The outer bound is the gate at the controller's mu
  // cap (MU_SPEND_CAP): the most the pace controller can ever authorize
  // per $1 of volume; the count budget below does the actual rationing.
  //
  // FIX A (v3.2): the expensive class NEVER fires in BANK. BANK's rule
  // is absolute — mu = 0, never pay for volume — because qualifiers are
  // ranked by settled cash at the crossing, the exact quantity an
  // expensive cycle spends ($0.0588 against a $0 authorization). In
  // BANK an ask above the mu=0 limit is simply not entered; the count
  // budget rations the class in SPEND/CRUISE only.
  if (pace.mode === 'BANK') {
    return { body: { action: 'HOLD' }, reason: `expensive class banned in BANK: ask ${ask} > mu=0 limit ${aLimitMu.toFixed(4)} (BANK never pays for volume)` };
  }
  const aLimitOuter = Math.min(ASK_HARD_CAP, maxGateAsk(bExp, MU_SPEND_CAP), aAfford);
  if (ask > aLimitOuter) {
    return { body: { action: 'HOLD' }, reason: `round-trip/affordability gate: limit ask ${aLimitOuter.toFixed(4)} < ask ${ask} (b_exp ${bExp}, mu cap ${MU_SPEND_CAP}, ${pace.mode})` };
  }
  if (tau < 40) {
    return { body: { action: 'HOLD' }, reason: `expensive class: tau ${tau} < 40 (${pace.mode})` };
  }
  const bid = bestBid(book);
  if (bid === null || bid < 0.97 || bidDepthAtOrAbove(book, 0.97) < shareCount) {
    return { body: { action: 'HOLD' }, reason: `expensive class: need best bid >= 0.97 with >= ${shareCount} shares depth (bid ${bid})` };
  }
  let Gs = zGate(tau, 150); // strict gate, never the loose one
  if (ask < TAIL_ASK) Gs *= 2;
  if (zFav < Gs) {
    return { body: { action: 'HOLD' }, reason: `expensive class: z_fav ${zFav.toFixed(2)} < ${Gs.toFixed(2)} (strict)` };
  }
  // Count budget: after paying for this expensive cycle, the remaining
  // cash must still cover every other needed cycle at the cheap rate,
  // on top of one max buy ($4.96) plus the $0.70 stop reserve. FIX D:
  // per-cycle costs and per-cycle volume scale linearly with shareCount
  // (the cycles-needed figure here is recomputed at this entry's share
  // count; the pace controller's own cyclesNeeded stays the 5-share
  // reference, as the favored side is unknown when pace is computed).
  const cheapCost = CHEAP_CYCLE_COST * shareCount / MIN_SHARES;
  const expensiveCost = EXPENSIVE_CYCLE_COST * shareCount / MIN_SHARES;
  const cyclesNeededHere = Math.ceil(pace.Vrem / (shareCount * PER_SHARE_CYCLE_VOLUME));
  const maxExpensive = Math.floor(
    Math.max(0, obs.cash - FREE_CASH_FLOOR - STOP_RESERVE - cheapCost * cyclesNeededHere)
    / (expensiveCost - cheapCost),
  );
  if (mem.expensiveUsed >= maxExpensive) {
    return { body: { action: 'HOLD' }, reason: `expensive class: count budget exhausted (${mem.expensiveUsed}/${maxExpensive})` };
  }
  const dFail = depthOk(aLimitOuter);
  if (dFail) return { body: { action: 'HOLD' }, reason: `expensive class: ${dFail}` };
  const maxCashUsd = sizeMaxCash(aLimitOuter, obs, shareCount);
  if (maxCashUsd <= 0) {
    return { body: { action: 'HOLD' }, reason: 'expensive class: non-positive size' };
  }
  mem.expensiveUsed += 1;
  return {
    body: { action: 'BUY', outcome, maxCashUsd },
    reason: `expensive entry ${outcome}: ask ${ask} > mu limit ${aLimitMu.toFixed(4)}, within cap limit ${aLimitOuter.toFixed(4)}, count ${mem.expensiveUsed}/${maxExpensive} (b_exp ${bExp}, ${pace.mode})`,
  };
}

// ---------------------------------------------------------------------------
// PARK helpers
// ---------------------------------------------------------------------------

// Park ENTRY predicate — flat calls only. Pure function of account fields
// and the run clock; deliberately ignores completedCycles (both semantics
// safe) and memory cycle events.
function parkEntryEligible(obs, pace) {
  if (!pace.clockKnown || pace.remaining === null) return false;
  if (pace.remaining <= PARK_WINDOW_SEC) return false;
  const vrem = obs.targetVolume - obs.volume;
  if (vrem <= 0 || vrem > CYCLE_VOLUME_REF) return false;
  if (obs.cash < PARK_CASH_MIN || obs.cash > PARK_CASH_MAX) return false;
  return true;
}

// F5 hard-stop test, replicated for carry positions (the baseline
// stopLossFires also contains the soft stop, which must NOT fire on a
// carry: a carry is held to settlement unless the model has collapsed).
function parkHardStop(pos, model, ev) {
  const pHold = pos.outcome === 'YES' ? model.pYes : 1 - model.pYes;
  if (pHold >= 0.85) return null;
  const floor = Math.max(HARD_STOP_ABS_FLOOR, pHold - HARD_STOP_TOL);
  const pxTest = ev.full ? ev.vwap : ev.topBid;
  if (pxTest !== null && pxTest >= floor) {
    return `park carry hard stop: held-side p ${pHold.toFixed(3)} < 0.85, exit px ${pxTest} >= floor ${floor.toFixed(3)}`;
  }
  return null;
}

// Carry exit: hold to settlement. The ONLY sale is the F5 survival-floor
// hard stop. Crossing-close priority #1 and the ladder are overridden
// while parked — selling this position would cross early at a lower cash
// balance, which is exactly what PARK exists to avoid.
function decideCarryExit(obs, pos, model) {
  const book = obs.books[pos.outcome];
  const ev = exitEval(book, pos.shares);
  if (ev.topBid === null || ev.vwap === null) {
    return { body: { action: 'HOLD' }, reason: 'park carry: no bid, riding to settlement' };
  }
  const stopReason = parkHardStop(pos, model, ev);
  if (stopReason) {
    return { body: { action: 'SELL' }, reason: stopReason };
  }
  return {
    body: { action: 'HOLD' },
    reason: 'park carry: holding to settlement (crossing close and ladder overridden while parked)',
  };
}

// Carry entry: strict gate only (150/tau, tail-doubled — never the SPEND
// loose gate), ask <= PARK_ASK_CAP, positive settlement EV at the model
// probability, baseline depth gates. While parked there are NO normal,
// expensive-class or recovery entries: any sold cycle would cross early.
// Any gate failure is a HOLD, never a fallback to a normal entry.
function decideCarryEntry(obs, model, pace, st, mem) {
  const { tau } = obs;
  if (tau < ENTRY_TAU_MIN || tau > ENTRY_TAU_MAX) {
    return { body: { action: 'HOLD' }, reason: `park: tau ${tau} outside entry zones` };
  }
  if (st.cycles >= MAX_CYCLES_PER_MARKET) {
    return { body: { action: 'HOLD' }, reason: 'park: per-market cycle cap reached' };
  }
  if (st.lastSellTs !== null && obs.timestamp - st.lastSellTs < REENTRY_COOLDOWN_SEC) {
    return { body: { action: 'HOLD' }, reason: 'park: re-entry cooldown' };
  }
  const favYes = model.projAvg > obs.K;
  const outcome = favYes ? 'YES' : 'NO';
  const book = obs.books[outcome];
  const shareCount = isNum(book.minOrderSize) && book.minOrderSize > MIN_SHARES
    ? book.minOrderSize
    : MIN_SHARES;
  const ask = bestAsk(book);
  if (ask === null) {
    return { body: { action: 'HOLD' }, reason: `park: no ask on favored side ${outcome}` };
  }
  if (ask > PARK_ASK_CAP) {
    return { body: { action: 'HOLD' }, reason: `park: ask ${ask} > carry cap ${PARK_ASK_CAP}` };
  }
  const zFav = Math.abs(model.z);
  let G = zGate(tau, 150);
  if (ask < TAIL_ASK) G *= 2;
  if (zFav < G) {
    return { body: { action: 'HOLD' }, reason: `park: z_fav ${zFav.toFixed(2)} < ${G.toFixed(2)} (strict)` };
  }
  // Settlement EV gate: P(held side) must exceed the fee-inclusive cost
  // per share. Settlement is assumed to pay $1/share gross with no
  // redemption fee (contract: fees attach to fills) — see REPORT.md for
  // the sensitivity of this assumption.
  const pFav = favYes ? model.pYes : 1 - model.pYes;
  const cost = buyCostPerShare(ask);
  if (pFav <= cost) {
    return { body: { action: 'HOLD' }, reason: `park: settlement EV ${(pFav - cost).toFixed(4)}/share <= 0 at ask ${ask}` };
  }
  const cashCap = Math.min(obs.cash, obs.maxBuy);
  if (maxAffordableAsk(cashCap, shareCount) < ask) {
    return { body: { action: 'HOLD' }, reason: `park: cannot afford ${shareCount} shares at ask ${ask}` };
  }
  // Baseline depth gates (shared safety properties): ask depth at the
  // cap covers shareCount, and immediate exit depth exists one tick
  // below the ask (the hard stop needs a book to exit into).
  if (askDepthWithin(book, PARK_ASK_CAP) < shareCount) {
    return { body: { action: 'HOLD' }, reason: 'park: ask depth within cap < shareCount' };
  }
  const exitLevel = Math.max(ask - 0.01, 0.90);
  if (bidDepthAtOrAbove(book, exitLevel) < shareCount) {
    return { body: { action: 'HOLD' }, reason: 'park: no immediate exit depth for hard stop' };
  }
  // Cap-exact sizing (no +1-tick headroom — see constants block).
  const maxCashUsd = Math.min(
    ceilCents(shareCount * buyCostPerShare(PARK_ASK_CAP)),
    obs.cash, obs.maxBuy, DEFAULT_MAX_BUY_USD,
  );
  if (maxCashUsd <= 0) {
    return { body: { action: 'HOLD' }, reason: 'park: non-positive size' };
  }
  if (mem.parkCarry.size > 64) {
    const oldest = mem.parkCarry.keys().next().value;
    mem.parkCarry.delete(oldest);
  }
  mem.parkCarry.set(obs.marketId, { outcome, ts: obs.timestamp, seen: false });
  return {
    body: { action: 'BUY', outcome, maxCashUsd },
    reason: `park carry entry ${outcome}: ask ${ask} <= cap ${PARK_ASK_CAP}, z ${zFav.toFixed(2)} >= ${G.toFixed(2)}, EV ${(pFav - cost).toFixed(4)}/share, Vrem ${(obs.targetVolume - obs.volume).toFixed(2)}`,
  };
}

// ---------------------------------------------------------------------------
// Top-level decision
// ---------------------------------------------------------------------------

function decide(obs, mem) {
  const st = marketState(mem, obs.marketId);
  const sigmaVol = SIGMA_VOL_PER_USD * obs.S;
  const win = windowAverage(st, obs.timestamp, obs.tau, obs.S, sigmaVol);
  const model = modelProbability(obs, win);
  const pace = paceState(obs, mem);

  // PARK interception. Runs before baseline entry /
  // exit logic whenever the run clock is known. The carry marker is
  // consulted first: a marked position in THIS market is a carry while
  // the final window has not begun; at the final window the marker is
  // dropped and baseline logic owns the position (crossing attempt).
  // An unmarked position — including every position after a restart —
  // falls through to the baseline unchanged.
  if (pace.clockKnown && pace.remaining !== null) {
    const marker = mem.parkCarry.get(obs.marketId);
    if (obs.position && String(obs.position.market_id) === obs.marketId && marker) {
      marker.seen = true;
      if (pace.remaining > PARK_WINDOW_SEC) {
        return decideCarryExit(obs, obs.position, model);
      }
      mem.parkCarry.delete(obs.marketId);
    } else if (!obs.position && marker && marker.seen) {
      mem.parkCarry.delete(obs.marketId); // carry resolved (settled or sold)
    } else if (!obs.position && marker && !marker.seen && obs.timestamp - marker.ts > 300) {
      mem.parkCarry.delete(obs.marketId); // carry BUY never filled (market has closed)
    }
    if (!obs.position && parkEntryEligible(obs, pace)) {
      mem.parkEngaged = true;
      return decideCarryEntry(obs, model, pace, st, mem);
    }
    // Final-window pace neutralization (audit finding A26): if this run
    // actually parked and is now flat in the trigger zone inside the
    // final window, a BANK reading at this point may be phantom surplus
    // (settlements-counted completedCycles inflating the pace rate with
    // carry completions) — and BANK would ban the expensive class and
    // gate the final crossing entry at mu = 0, losing a qualification
    // the baseline would have won under the other semantics. Neutralize
    // BANK to CRUISE for the entry decision only; CRUISE/SPEND pass
    // through unchanged, exits keep the real pace (the crossing close
    // is mode-independent), and a run that never parked never reaches
    // this branch (parkEngaged latch), staying pure baseline.
    if (!obs.position && mem.parkEngaged && pace.remaining <= PARK_WINDOW_SEC) {
      const vrem = obs.targetVolume - obs.volume;
      if (vrem > 0 && vrem <= CYCLE_VOLUME_REF && pace.mode === 'BANK') {
        const neutralPace = { ...pace, mode: 'CRUISE', mu: MU_CRUISE };
        return decideEntry(obs, model, neutralPace, st, mem);
      }
    }
  }

  if (obs.position) {
    // A position in a DIFFERENT market: we cannot sell it here, and the
    // one-position rule blocks buying. HOLD always. (F10: String() ids.)
    if (String(obs.position.market_id) !== obs.marketId) {
      return { body: { action: 'HOLD' }, reason: 'position open in a different market' };
    }
    return decideExit(obs, obs.position, model, pace);
  }
  return decideEntry(obs, model, pace, st, mem);
}

// ---------------------------------------------------------------------------
// HTTP server. Each server instance owns a fresh memory store, so a process
// restart degrades to the conservative stateless behavior automatically.
// ---------------------------------------------------------------------------

export function createDecideServer() {
  const mem = createMemory();
  return http.createServer((req, res) => {
    const send = (status, obj, reason) => {
      const headers = { 'Content-Type': 'application/json' };
      if (reason) headers['X-Decision-Reason'] = String(reason).replace(/[^\x20-\x7E]/g, '?').slice(0, 200);
      res.writeHead(status, headers);
      res.end(JSON.stringify(obj));
    };

    if (req.method !== 'POST' || req.url !== '/decide') {
      send(404, { action: 'HOLD' }, 'unknown route');
      return;
    }

    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
      const obs = normalizeRequest(parsed);
      if (!obs) {
        send(200, { action: 'HOLD' }, 'malformed request or missing essential fields');
        return;
      }
      // F6: anchor the run clock ONLY on a pristine-account call (cash
      // >= 9.99, zero volume, zero cycles, flat). A pre-run smoke test
      // (whose sample account is pristine) would otherwise start the
      // clock early; the re-anchor rule covers that case: while no cycle
      // has been recorded, a pristine call more than 300 s after the
      // current anchor replaces it (the real run's first call). Calls
      // with a non-pristine account before any anchor leave the clock
      // UNKNOWN (neutral pace) instead of corrupting it.
      const pristine = obs.cash >= 9.99
        && obs.volume === 0
        && obs.completedCycles === 0
        && obs.position === null;
      if (pristine) {
        // v3.3: a clock (re-)anchor means a NEW run in this process, so
        // the FIX C high-water baseline restarts from this call's
        // account value (a pristine account reports 0) — otherwise the
        // old run's high-water mark would swallow the new run's early
        // completions. With the field absent there is no baseline yet;
        // the next present-field call sets it without recording.
        const anchorBaseline = obs.completedCyclesPresent ? obs.completedCycles : null;
        if (mem.firstSeenTs === null) {
          mem.firstSeenTs = obs.timestamp;
          mem.lastAccountCycles = anchorBaseline;
        } else if (mem.cycleEvents.length === 0 && obs.timestamp > mem.firstSeenTs + 300) {
          mem.firstSeenTs = obs.timestamp;
          mem.lastAccountCycles = anchorBaseline;
        }
      }

      if (!referenceValid(obs)) {
        send(200, { action: 'HOLD' }, 'stale/provisional reference');
        return;
      }
      try {
        recordObservation(mem, obs);
        const result = decide(obs, mem);
        // Book-keeping for memory: our own SELL arms the re-entry cooldown.
        const st = marketState(mem, obs.marketId);
        if (result.body.action === 'SELL') st.lastSellTs = obs.timestamp;
        send(200, result.body, result.reason);
      } catch {
        send(200, { action: 'HOLD' }, 'internal error, safe hold');
      }
    });
    req.on('error', () => send(200, { action: 'HOLD' }, 'request error, safe hold'));
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env.PORT) || 8080;
  createDecideServer().listen(port, () => {
    console.log(`yeno-bot v3.3 /decide listening on :${port}`);
  });
}
