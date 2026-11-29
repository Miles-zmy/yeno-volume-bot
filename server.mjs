// YeNo Volume Bot v3 — POST /decide endpoint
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
// v3 is the comprehensive fix pass over v2 (see audit-v2.md):
//  - REAL schema only: market.secondsToClose, reference.btcMidUsd /
//    openingTargetUsd, account.cashUsd / eligibleVolumeUsd / position
//    (snake_case), books as L2 [[price, size], ...] arrays. No aliases, no
//    YES/NO complement derivation. (Fixes D1-D5, D15.)
//  - Reference validity gate: missing / provisional / future-stamped target /
//    observedAt older than 2.0 s -> HOLD. (Fixes D6.)
//  - Share-based sizing: always exactly 5 shares (books' minOrderSize);
//    maxCashUsd = fee-inclusive cost of 5 shares at the limit ask. (Fixes D7.)
//  - Crossing arithmetic includes the open cycle's buy_gross_usd. (Fixes D8.)
//  - In-process memory: per-market tick buffer -> realized window average A
//    with a sampling-error charge in quadrature (stateless fallback with the
//    full A:=S error when coverage is low); first-seen timestamp anchors the
//    run clock; per-market cycle counts + re-entry cooldown. Memory is an
//    optimization only — every path degrades conservatively without it.
//    (Fixes D9, D10, D13.)
//  - Depth-aware entries: ask depth within the limit price and immediate
//    exit depth are both required. (Fixes D12.)
//  - Wider entry zones: pre-window tau in (60, 100], in-window [22, 60].
//    (Addresses D11 / Q3.)
//  - Pace controller emits a single volume shadow price mu that prices BOTH
//    the entry round-trip gate and the exit ladder (Q4): BANK (mu = 0, plus
//    settlement-harvest of surplus setups), CRUISE (mu = 0.002), SPEND
//    (mu budgeted on free cash above one max buy + a stop reserve).
//
// Run:  node server.mjs        (PORT env, default 8787)

import http from 'node:http';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_TARGET_VOLUME = 1000; // overridden by rules.targetVolumeUsd
const DEFAULT_MAX_BUY_USD = 5;      // overridden by rules.maximumBuyCashUsd
const DEFAULT_RUN_HOURS = 24;       // overridden by rules.evaluationWindowHours

// Probability model (adjudicated — Part B):
//   settlement: closing 60s TWAP >= open price K  ->  YES wins
//   P(YES) = Phi(z),  z = (proj_avg - K) / sigma_comb
const SIGMA_VOL_PER_USD = 0.00006; // sigma_vol = 0.006% of spot per sqrt(second)
const K_MULT = 1.25;               // multiplicative correction on sigma_TWAP
const SIGMA_FLOOR = 3.5;           // $ noise floor on sigma

// Reference validity (Part A): reject stale / provisional reference data.
// Contract book-age limit is 2 s; the house bot used 1.5 s. We use 2.0 s.
const REF_MAX_AGE_SEC = 2.0;

// Entry zones (Part D): pre-window (60, 100], in-window [22, 60].
const ENTRY_TAU_MIN = 22;
const ENTRY_TAU_MAX = 100;
const WINDOW_SEC = 60;             // settlement TWAP window length

const ASK_HARD_CAP = 0.98;         // never buy above 0.98
const TAIL_ASK = 0.95;             // ask below this -> z threshold doubles
const MIN_SHARES = 5;              // books' minOrderSize in the sample schema
const MAX_CYCLES_PER_MARKET = 3;   // memory-based per-market cycle cap
const REENTRY_COOLDOWN_SEC = 2;    // after our SELL in the same market

// Pace / mu controller (Part E)
const MU_CRUISE = 0.002;
const MU_SPEND_CAP = 0.006;
const FREE_CASH_FLOOR = 4.96;      // one max buy (5 shares @ 0.98 incl. fees)
const STOP_RESERVE = 0.70;         // ~ two stop-outs of headroom
const CYCLE_VOLUME_REF = 9.8;      // ~ buy+sell gross of one 5-share cycle
const BANK_RHO_LARGE = 1.35;       // cyclesNeeded >= 20
const BANK_RHO_MID = 1.6;          // cyclesNeeded < 20
const BANK_RHO_SMALL = 2.0;        // cyclesNeeded <= 5
const HARVEST_MIN_ELAPSED_SEC = 600; // don't harvest on a freshly anchored clock
const EV_MARGIN = 0.02;            // settlement-EV margin for harvest / rebuild

// Exit (Parts E, F)
const CROSSING_BID_RICH = 0.99;    // demand ladder price on the crossing cycle
const CROSSING_BID_FORCED = 0.95;  // ... unless < 45 min remain
const CROSSING_FORCED_REMAINING_SEC = 45 * 60;
const DEADLINE_REMAINING_SEC = 30 * 60; // terminal-flat insurance window
const DEADLINE_BID_MIN = 0.90;
const LADDER_TAU_HIGH = 30;
const LADDER_TAU_LOW = 12;

// Recovery mode (Part G)
const RECOVERY_TRIGGER_CASH = 4.96; // below cost of 5 shares @ 0.98
const RECOVERY_MIN_CASH = 2.50;

// Memory bounds
const TICK_RETENTION_SEC = 900;    // per-market tick buffer horizon
const MARKET_RETENTION_SEC = 3600; // prune market state idle longer than this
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

function floorCents(x) {
  return Math.floor(x * 100) / 100;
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

// Largest ask whose fee-inclusive cost of exactly MIN_SHARES shares fits a
// cash cap (the evaluator converts maxCashUsd to shares at this same cost).
function maxAffordableAsk(cashCap) {
  if (!(cashCap > 0)) return 0;
  return largestTrue((a) => MIN_SHARES * buyCostPerShare(a) <= cashCap);
}

// Largest ask passing the round-trip gate against expected exit bid bExp
// with volume shadow price mu:
//   a * (1.08 - 0.07a) <= r(bExp) + mu * (a + bExp)
function maxGateAsk(bExp, mu) {
  const r = sellNetPerShare(bExp);
  return largestTrue((a) => buyCostPerShare(a) <= r + mu * (a + bExp));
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

// ---------------------------------------------------------------------------
// In-process memory (Part C) — an optimization, never a correctness
// dependency. Everything below must work (conservatively) on empty memory:
// a cold process has no tick buffer (stateless A fallback), no run clock
// (neutral CRUISE pace), and no cycle counts.
// ---------------------------------------------------------------------------

function createMemory() {
  return {
    firstSeenTs: null, // run-clock anchor: timestamp of the first call ever
    markets: new Map(), // marketId -> market state
    cycleEvents: [], // timestamps of observed completed cycles (all markets)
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
      harvest: false, // current open position (if any) was a harvest buy
      lastSeen: 0,
    };
    mem.markets.set(marketId, st);
  }
  return st;
}

// Record the tick, detect a completed cycle in this market (position went
// open -> null between calls), and prune stale state. Called only for calls
// whose reference passed the validity gate.
function recordObservation(mem, obs) {
  const st = marketState(mem, obs.marketId);
  st.lastSeen = obs.timestamp;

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

  // Cycle detection for this market.
  const currPos = (obs.position && obs.position.market_id === obs.marketId)
    ? obs.position
    : null;
  if (st.lastPos && !currPos) {
    st.cycles += 1;
    st.harvest = false;
    mem.cycleEvents.push(obs.timestamp);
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
  const evCutoff = obs.timestamp - 7200;
  while (mem.cycleEvents.length && mem.cycleEvents[0] < evCutoff) mem.cycleEvents.shift();
}

// ---------------------------------------------------------------------------
// Realized window average A from the tick buffer (Part C).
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
// Probability model (Part B formulas; Part C combined sigma).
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
// Pace / mu controller (Part E).
//
// State: V_done (account.eligibleVolumeUsd), cycles done/needed, and the
// memory run clock. Recent completion rate comes from memory cycle events
// (last hour), falling back to completedCycles / elapsed. The pace ratio
//   rho = (rate * remaining) / cyclesNeeded
// selects the mode; mu is the single volume shadow price that prices both
// entries and exits:
//   BANK   (rho safely above the ~98-99% line): mu = 0 — never pay for
//          volume; surplus setups may be harvested to settlement instead.
//   CRUISE (0.9 <= rho < BANK line): mu = 0.002.
//   SPEND  (rho < 0.9): mu = min(0.006, free cash / V_rem), where free cash
//          is cash above one max buy ($4.96) plus a $0.70 stop reserve.
// Unknown clock (cold memory) -> neutral CRUISE values.
// ---------------------------------------------------------------------------

function paceState(obs, mem) {
  const Vrem = Math.max(0, obs.targetVolume - obs.volume);
  const cyclesNeeded = Math.ceil(Vrem / CYCLE_VOLUME_REF);
  const base = { Vrem, cyclesNeeded, rho: null, remaining: null, elapsed: null, clockKnown: false };

  if (mem.firstSeenTs === null) {
    return { ...base, mode: 'CRUISE', mu: MU_CRUISE };
  }
  const runSec = obs.runHours * 3600;
  const elapsed = clamp(obs.timestamp - mem.firstSeenTs, 0, runSec);
  const remaining = runSec - elapsed;

  const recentWindow = clamp(elapsed, 1, 3600);
  const hourAgo = obs.timestamp - 3600;
  let recent = 0;
  for (const t of mem.cycleEvents) if (t >= hourAgo) recent += 1;
  const rate = recent > 0
    ? recent / recentWindow
    : obs.completedCycles / Math.max(elapsed, 1);

  const rho = cyclesNeeded > 0 ? (rate * remaining) / cyclesNeeded : Infinity;
  const bankThreshold = cyclesNeeded <= 5 ? BANK_RHO_SMALL
    : cyclesNeeded < 20 ? BANK_RHO_MID
    : BANK_RHO_LARGE;

  if (rho >= bankThreshold) {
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

// Expected exit bid used to price entries (Part D gate 2): the ladder rung
// a position entered now can realistically be sold at.
function expectedExitBid(tau) {
  if (tau >= 40) return 0.99;
  if (tau >= 25) return 0.985;
  return 0.98;
}

function zGate(tau, numerator) {
  return Math.max(3, numerator / tau);
}

// ---------------------------------------------------------------------------
// Request normalization — the REAL schema only (Part A). Returns null when
// an essential structural field is missing or unparseable (-> 200 HOLD).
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

// Reference validity gate (Part A): the contract instructs bots to reject
// stale or provisional reference data rather than infer the unobservable.
function referenceValid(obs) {
  if (obs.S === null || obs.K === null || obs.S <= 0 || obs.K <= 0) return false;
  if (obs.refProvisional) return false;
  if (obs.refObservedAt === null) return false;
  if (obs.timestamp - obs.refObservedAt > REF_MAX_AGE_SEC) return false;
  if (obs.refTargetObservedAt !== null && obs.refTargetObservedAt > obs.timestamp) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Exit logic (Part F), priority order:
//   1. deadline guard   2. crossing close   3. harvest hold
//   4. two-tier stop-loss   5. normal ladder
// (If the crossing is projected but the bid is below the demanded price, the
// ladder is skipped — do not dump the crossing cycle cheap while time
// remains — but the stop-loss and deadline guard still apply.)
// ---------------------------------------------------------------------------

function stopLossFires(obs, pos, model, bid) {
  const pHold = pos.outcome === 'YES' ? model.pYes : 1 - model.pYes;
  // Hard stop (both coverage regimes): model has collapsed; sell only if the
  // book still pays within 0.08 of model value — never dump into a void.
  if (pHold < 0.85 && bid >= pHold - 0.08 && bid > 0.01) {
    return `hard stop-loss: held-side p ${pHold.toFixed(3)} < 0.85, bid ${bid} >= p - 0.08`;
  }
  // Soft stop.
  if (model.coverage >= 0.8) {
    if (pHold < 0.95 && bid >= pHold - 0.03) {
      return `soft stop-loss: held-side p ${pHold.toFixed(3)} < 0.95, bid ${bid} >= p - 0.03`;
    }
  } else {
    // Without a trustworthy A the model's late-window p whipsaws; use the
    // market itself: bid has fallen >= 0.04 below our entry price proxy
    // (buy_gross / shares) while still >= 0.90.
    const entryPx = pos.shares > 0 ? pos.buy_gross_usd / pos.shares : null;
    if (entryPx !== null && entryPx > 0 && bid <= entryPx - 0.04 && bid >= 0.90) {
      return `soft stop-loss (market): bid ${bid} <= entry ${entryPx.toFixed(3)} - 0.04`;
    }
  }
  return null;
}

function decideExit(obs, pos, model, pace, st) {
  const book = obs.books[pos.outcome];
  const bid = bestBid(book);
  if (bid === null) {
    return { body: { action: 'HOLD' }, reason: 'holding: no bid on held side' };
  }
  const remaining = pace.remaining; // null when the clock is unknown

  // 1. Deadline guard: terminal-flat insurance in the last 30 minutes.
  if (remaining !== null && remaining < DEADLINE_REMAINING_SEC && bid >= DEADLINE_BID_MIN) {
    return { body: { action: 'SELL' }, reason: `deadline guard: ${remaining.toFixed(0)}s left in run, bid ${bid} >= ${DEADLINE_BID_MIN}` };
  }

  // 2. Crossing close: eligible volume jumps by buy_gross + sell_gross when
  // this cycle closes (the open cycle's buy leg is NOT yet in
  // eligibleVolumeUsd). Demand ladder prices unless < 45 min remain.
  const projected = obs.volume + pos.buy_gross_usd + pos.shares * bid;
  const crossingPending = projected >= obs.targetVolume;
  if (crossingPending) {
    const needBid = (remaining !== null && remaining < CROSSING_FORCED_REMAINING_SEC)
      ? CROSSING_BID_FORCED
      : CROSSING_BID_RICH;
    if (bid >= needBid) {
      return { body: { action: 'SELL' }, reason: `crossing close: projected volume ${projected.toFixed(2)} >= ${obs.targetVolume}, bid ${bid} >= ${needBid}` };
    }
  }

  // 4 (before 3's hold): stop-loss applies to harvest positions too.
  const stopReason = stopLossFires(obs, pos, model, bid);

  // 3. Harvest positions are cash plays: hold to settlement, exit only via
  // the stop rules or the deadline guard — never sell them for volume.
  if (st.harvest) {
    if (stopReason) return { body: { action: 'SELL' }, reason: stopReason };
    return { body: { action: 'HOLD' }, reason: 'harvest position: holding to settlement' };
  }

  // 4. Stop-loss (normal positions).
  if (stopReason) {
    return { body: { action: 'SELL' }, reason: stopReason };
  }

  // 5. Normal ladder — evaluated every call, so bid >= 0.99 sells at any tau.
  // Skipped while a crossing is pending below its demanded price.
  if (!crossingPending) {
    const reservation = obs.tau > LADDER_TAU_HIGH ? 0.99
      : obs.tau > LADDER_TAU_LOW ? 0.985
      : (pace.mode === 'SPEND' ? 0.97 : 0.98);
    if (bid >= reservation) {
      return { body: { action: 'SELL' }, reason: `ladder close: tau ${obs.tau}, bid ${bid} >= ${reservation} (${pace.mode})` };
    }
  }

  // 6. Otherwise hold — including riding a near-certain position to
  // settlement at tau <= 5 rather than selling below reservation: a settled
  // cycle's $0 volume is cheaper than a firesale.
  return {
    body: { action: 'HOLD' },
    reason: crossingPending
      ? 'crossing pending: holding for a better bid'
      : 'holding (no deadline, crossing, stop, or ladder rule met)',
  };
}

// ---------------------------------------------------------------------------
// Entry logic (Parts D, E harvest, G recovery) — flat only.
// ---------------------------------------------------------------------------

function decideEntry(obs, model, pace, st) {
  const { tau } = obs;
  if (tau < ENTRY_TAU_MIN || tau > ENTRY_TAU_MAX) {
    return { body: { action: 'HOLD' }, reason: `tau ${tau} outside entry zones [${ENTRY_TAU_MIN}, 60] / (60, ${ENTRY_TAU_MAX}]` };
  }
  if (pace.Vrem <= 0) {
    return { body: { action: 'HOLD' }, reason: 'volume target already reached' };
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
  const ask = bestAsk(book);
  if (ask === null) {
    return { body: { action: 'HOLD' }, reason: `no ask on favored side ${outcome} (one-sided book)` };
  }
  if (ask > ASK_HARD_CAP) {
    return { body: { action: 'HOLD' }, reason: `fav ask ${ask} > hard cap ${ASK_HARD_CAP}` };
  }
  const pFav = favYes ? model.pYes : 1 - model.pYes;
  const zFav = Math.abs(model.z);
  const cashCap = Math.min(obs.cash, obs.maxBuy);

  // ---- Recovery mode (Part G): cash below the cost of 5 shares @ 0.98.
  // Rebuild trades only: must afford exactly 5 shares at the current ask,
  // pass the strict z gate, and clear a settlement-EV margin; they are
  // marked harvest (held to settlement for max cash).
  if (obs.cash < RECOVERY_TRIGGER_CASH) {
    if (obs.cash < RECOVERY_MIN_CASH) {
      return { body: { action: 'HOLD' }, reason: `recovery: cash ${obs.cash.toFixed(2)} < ${RECOVERY_MIN_CASH} floor` };
    }
    let G = zGate(tau, 150);
    if (ask < TAIL_ASK) G *= 2;
    if (zFav < G) {
      return { body: { action: 'HOLD' }, reason: `recovery: z_fav ${zFav.toFixed(2)} < ${G.toFixed(2)}` };
    }
    const aAff = maxAffordableAsk(cashCap);
    if (aAff < ask) {
      return { body: { action: 'HOLD' }, reason: `recovery: cannot afford ${MIN_SHARES} shares at ask ${ask} (affordable up to ${aAff.toFixed(3)})` };
    }
    if (pFav - buyCostPerShare(ask) <= EV_MARGIN) {
      return { body: { action: 'HOLD' }, reason: `recovery: settlement-EV margin ${(pFav - buyCostPerShare(ask)).toFixed(4)} <= ${EV_MARGIN}` };
    }
    if (askDepthWithin(book, ask) < MIN_SHARES) {
      return { body: { action: 'HOLD' }, reason: 'recovery: ask depth < 5 shares' };
    }
    const maxCashUsd = floorCents(MIN_SHARES * buyCostPerShare(aAff));
    if (maxCashUsd <= 0) {
      return { body: { action: 'HOLD' }, reason: 'recovery: non-positive size' };
    }
    return {
      body: { action: 'BUY', outcome, maxCashUsd },
      reason: `recovery rebuild ${outcome}: ask ${ask}, z ${zFav.toFixed(2)}, EV margin ${(pFav - buyCostPerShare(ask)).toFixed(4)} (harvest)`,
      harvest: true,
    };
  }

  // ---- Normal entry (Part D).
  // Gate 1: z. SPEND may use the loose 90/tau numerator ONLY with a
  // trustworthy realized A (coverage >= 0.8); stateless, keep 150/tau.
  const looseZ = pace.mode === 'SPEND' && model.coverage >= 0.8;
  let G = zGate(tau, looseZ ? 90 : 150);
  if (ask < TAIL_ASK) G *= 2; // tail protection
  if (zFav < G) {
    return { body: { action: 'HOLD' }, reason: `z_fav ${zFav.toFixed(2)} < ${G.toFixed(2)} (${pace.mode}, coverage ${model.coverage.toFixed(2)})` };
  }

  // Gate 2 + sizing: the limit ask is the largest ask passing BOTH the
  // round-trip gate (priced against the tau-dependent expected exit bid,
  // credited mu per $1 of cycle volume) and the 5-share affordability cap.
  const bExp = expectedExitBid(tau);
  const aLimit = Math.min(
    ASK_HARD_CAP,
    maxGateAsk(bExp, pace.mu),
    maxAffordableAsk(cashCap),
  );

  if (aLimit < ask) {
    // ---- Harvest alternative (Part E, BANK only): a surplus setup that
    // fails the round-trip gate may still be a settlement hold if it passes
    // the stricter 180/tau z gate and a settlement-EV margin. Never on an
    // unknown or freshly anchored clock (surplus cannot be verified).
    if (pace.mode === 'BANK' && pace.clockKnown && pace.elapsed !== null
      && pace.elapsed >= HARVEST_MIN_ELAPSED_SEC) {
      let Gh = zGate(tau, 180);
      if (ask < TAIL_ASK) Gh *= 2;
      const aAff = maxAffordableAsk(cashCap);
      if (zFav >= Gh && aAff >= ask
        && pFav - buyCostPerShare(ask) > EV_MARGIN
        && askDepthWithin(book, aAff) >= MIN_SHARES) {
        const maxCashUsd = floorCents(MIN_SHARES * buyCostPerShare(Math.min(ASK_HARD_CAP, aAff)));
        if (maxCashUsd > 0) {
          return {
            body: { action: 'BUY', outcome, maxCashUsd },
            reason: `harvest ${outcome}: ask ${ask}, z ${zFav.toFixed(2)} >= ${Gh.toFixed(2)}, settlement-EV margin ${(pFav - buyCostPerShare(ask)).toFixed(4)} (BANK surplus)`,
            harvest: true,
          };
        }
      }
    }
    return { body: { action: 'HOLD' }, reason: `round-trip/affordability gate: limit ask ${aLimit.toFixed(4)} < ask ${ask} (b_exp ${bExp}, mu ${pace.mu.toFixed(4)}, ${pace.mode})` };
  }

  // Gate 3: depth. Ask depth within the limit price must cover 5 shares,
  // and there must be immediate exit depth: >= 5 shares of bids at most one
  // tick (0.01) below the entry ask (the house bot's immediate-exit
  // requirement; see README note on the >= 0.97 formulation).
  if (askDepthWithin(book, aLimit) < MIN_SHARES) {
    return { body: { action: 'HOLD' }, reason: `ask depth within limit ${aLimit.toFixed(3)} < ${MIN_SHARES} shares` };
  }
  const exitLevel = Math.max(ask - 0.01, 0.90);
  if (bidDepthAtOrAbove(book, exitLevel) < MIN_SHARES) {
    return { body: { action: 'HOLD' }, reason: `no immediate exit depth: < ${MIN_SHARES} shares bid at >= ${exitLevel.toFixed(2)}` };
  }

  // Gate 4: size = exactly 5 shares at the limit ask, fees included,
  // rounded down to cents (aLimit >= ask leaves headroom for the rounding).
  const maxCashUsd = floorCents(MIN_SHARES * buyCostPerShare(aLimit));
  if (maxCashUsd <= 0) {
    return { body: { action: 'HOLD' }, reason: 'non-positive size' };
  }
  return {
    body: { action: 'BUY', outcome, maxCashUsd },
    reason: `entry ${outcome}: z ${zFav.toFixed(2)} >= ${G.toFixed(2)}, ask ${ask} <= limit ${aLimit.toFixed(4)} (b_exp ${bExp}, mu ${pace.mu.toFixed(4)}, ${pace.mode}, coverage ${model.coverage.toFixed(2)})`,
    harvest: false,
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

  if (obs.position) {
    // A position in a DIFFERENT market: we cannot sell it here, and the
    // one-position rule blocks buying. HOLD always.
    if (obs.position.market_id !== obs.marketId) {
      return { body: { action: 'HOLD' }, reason: 'position open in a different market' };
    }
    return decideExit(obs, obs.position, model, pace, st);
  }
  return decideEntry(obs, model, pace, st);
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
      // Anchor the run clock on the first structurally valid call.
      if (mem.firstSeenTs === null) mem.firstSeenTs = obs.timestamp;

      if (!referenceValid(obs)) {
        send(200, { action: 'HOLD' }, 'stale/provisional reference');
        return;
      }
      try {
        recordObservation(mem, obs);
        const result = decide(obs, mem);
        // Book-keeping for memory: our own SELL arms the re-entry cooldown;
        // a harvest BUY flags the position this market will show next.
        const st = marketState(mem, obs.marketId);
        if (result.body.action === 'SELL') st.lastSellTs = obs.timestamp;
        if (result.body.action === 'BUY') st.harvest = result.harvest === true;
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
  const port = Number(process.env.PORT) || 8787;
  createDecideServer().listen(port, () => {
    console.log(`yeno-bot v3 /decide listening on :${port}`);
  });
}
