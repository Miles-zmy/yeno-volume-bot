// YeNo Volume Bot — POST /decide endpoint
// Zero-dependency Node.js (node:http only). Stateless, decision is O(1).
//
// Competition: builderr.ai YeNo qualification round (paper trading).
// Start $10 simulated cash. Within a 24h run, cumulative BUY+SELL volume must
// reach $1,000 while FLAT at the crossing moment; score = settled cash then.
// Max 1 open position. Each BUY <= $5 including fees.
// Fees per fill: 1% of notional + protocol fee 0.07 * shares * price * (1-price).
//
// SCORING (official): eligible volume is gross executed BUY notional plus
// gross executed SELL notional FROM FULLY CLOSED CYCLES ONLY. Settlements,
// redemptions, and unfinished positions add ZERO volume. Consequence: a
// position held to settlement earns no volume at all — every cycle must be
// closed by a SELL before expiry to count.
//
// STRATEGY v2: everything is priced on the ROUND TRIP. v1 gated entries on
// hold-to-settlement EV, but since every position must be sold early, the
// round-trip fees (~2.2c/share) exceeded the spread v1 captured and it bled
// cash, stalling around $700-850 of volume. v2's entry gate compares the
// fee-included buy cost against the net proceeds of selling at 0.99, plus a
// cash-budgeted lambda credit for the volume the cycle earns; exits follow
// a time ladder and never firesale (holding to settlement is positive-EV).
//
// Run:  node server.mjs        (PORT env, default 8787)

import http from 'node:http';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const VOLUME_TARGET = 1000;      // $ cumulative BUY+SELL volume to reach
const MAX_BUY_USD = 5;           // per-BUY cap, fees included
const RUN_SECONDS = 24 * 3600;   // 24h run
const MARKET_PERIOD_SEC = 300;   // one BTC 5-min market every 300s

// Probability model (adjudicated final version — see README):
//   settlement: closing 60s TWAP >= open price K  ->  YES wins
//   P(YES) = Phi(z),  z = (proj_avg - K) / sigma_eff
const SIGMA_VOL_PER_USD = 0.00006; // sigma_vol = 0.006% of spot per sqrt(second)
const K_MULT = 1.25;               // multiplicative correction on sigma_TWAP
const SIGMA_FLOOR = 3.5;           // $ noise floor on sigma_eff

// Strategy thresholds (v2 — round-trip pricing; see header and README)
const ENTRY_TAU_MIN = 20;          // enter only with 20..60 seconds remaining
const ENTRY_TAU_MAX = 60;
const STOP_LOSS_P = 0.80;          // stop-loss arms if held-side model prob drops below
const STOP_LOSS_BAND = 0.08;       // ...but only sells if bid >= p - band (never dump into a collapsed book)

// Round-trip entry gate. Net proceeds per share of SELLING at bid b are
// b * (1 - 0.01 - 0.07*(1-b))  (1% fee + protocol fee, per share); at the
// reference exit bid 0.99 that is 0.99 * 0.9893 = 0.979407 ≈ 0.9794.
// Fee-included cost per share of BUYING at ask a is a * (1.08 - 0.07*a).
const SELL_NET_AT_099 = 0.9794;    // net/share when selling at 0.99
const REFERENCE_SELL_BID = 0.99;   // exit price the entry gate prices against
const ASK_HARD_CAP = 0.98;         // never buy above 0.98, whatever lambda says
const TAIL_ASK = 0.95;             // ask below this -> z threshold doubles (tail protection)

// lambda: expected cash we may spend per $1 of volume a cycle earns.
// lambda = min(lambda_pace, 0.8 * (cash - 2.5) / V_rem), floored at 0 — the
// budget tightens automatically as cash falls, so churn loops cannot form.
// lambda_pace comes from the pace state (see paceState below).
const LAMBDA_PACE = { onPace: 0.002, behind: 0.004, severe: 0.006, noClock: 0.004 };
const LAMBDA_CASH_FLOOR = 2.5;     // the last $2.50 of cash is untouchable budget-wise
const LAMBDA_BUDGET_FRAC = 0.8;
const FILL_RATE = 0.37;            // expected completed cycles per market (pace math)

// Exit thresholds (see decide() for the priority order).
const CROSSING_BID_MIN = 0.95;     // closing sell that completes $1,000
const LADDER_BID_HIGH = 0.99;      // tau > 30:        sell only at bid >= 0.99
const LADDER_BID_MID = 0.985;      // 12 < tau <= 30:  sell at bid >= 0.985
const LADDER_BID_LOW = 0.98;       // tau <= 12:       sell at bid >= 0.98 ...
const LADDER_BID_LOW_BEHIND = 0.97; // ... or 0.97 when behind pace
const LADDER_TAU_HIGH = 30;
const LADDER_TAU_LOW = 12;
// Deliberately NO salvage floor below the ladder's lowest rung: the v1
// "sell at 0.93 / 0.50 near expiry just to bank volume" rules are deleted.
// Holding to settlement is positive-EV; a settled cycle's $0 volume is
// cheaper than a firesale.

// Pace (see paceState below): pace loosens only the z gate and lambda_pace —
// NEVER price. Price discipline is the round-trip gate plus the 0.98 hard
// cap, and it holds in every pace state. (The v1 pace-tier table, which
// loosened ask caps to 0.985/0.99 as pace worsened, is removed: loosening
// price when behind is exactly how v1 burned its cash.)

// Endgame: the $1,000 crossing must happen on a SELL while flat afterwards,
// so a BUY must never itself push cumulative volume to >= $1,000.
const ENDGAME_R = 10;              // when remaining volume R < $10 ...
const ENDGAME_BUY_FRACTION = 0.6;  // ... cap buy notional at 0.6 * R ...
const ENDGAME_MIN_BUY = 0.50;      // ... and skip buys smaller than $0.50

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

function pick(obj, names) {
  for (const n of names) {
    if (obj != null && isNum(obj[n])) return obj[n];
  }
  return undefined;
}

function floorCents(x) {
  return Math.floor(x * 100) / 100;
}

// ---------------------------------------------------------------------------
// Request normalization — the ONE place field aliases are resolved.
// Returns null when an essential field (tau, K, S, quotes) is missing.
// ---------------------------------------------------------------------------

function normalizeRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;

  const tau = pick(body, ['secondsRemaining', 'tau', 'timeRemainingSec']);
  const K = pick(body, ['openPrice', 'strike', 'K']);
  const S = pick(body, ['spotPrice', 'price', 'S']);
  if (tau === undefined || K === undefined || S === undefined) return null;
  if (tau < 0 || K <= 0 || S <= 0) return null;

  // Realized average of the settlement window so far. APPROXIMATION: when the
  // request does not carry it, fall back to the current spot price (exact only
  // if price has been flat; biases proj_avg toward spot late in the window).
  const A = pick(body, ['windowAvgPrice', 'realizedAvg', 'avgPrice']) ?? S;

  // Quotes. If only the YES book is given, derive the NO book from the binary
  // complement: NO bid = 1 - YES ask, NO ask = 1 - YES bid.
  let yesBid = pick(body, ['yesBid']);
  let yesAsk = pick(body, ['yesAsk']);
  let noBid = pick(body, ['noBid']);
  let noAsk = pick(body, ['noAsk']);
  if (noBid === undefined && yesAsk !== undefined) noBid = 1 - yesAsk;
  if (noAsk === undefined && yesBid !== undefined) noAsk = 1 - yesBid;
  if (yesBid === undefined && noAsk !== undefined) yesBid = 1 - noAsk;
  if (yesAsk === undefined && noBid !== undefined) yesAsk = 1 - noBid;
  if (yesBid === undefined || yesAsk === undefined ||
      noBid === undefined || noAsk === undefined) return null;

  const cash = pick(body, ['cash', 'balance']) ?? 0;
  const totalVolume = pick(body, ['totalVolume', 'volume']) ?? 0;

  // Position: either { position: { outcome, shares } } or flat fields.
  let position = null;
  const posObj = (body.position && typeof body.position === 'object') ? body.position : null;
  const posOutcome = posObj?.outcome ?? body.positionOutcome;
  const posShares = posObj ? pick(posObj, ['shares']) : pick(body, ['positionShares']);
  if ((posOutcome === 'YES' || posOutcome === 'NO') && isNum(posShares) && posShares > 0) {
    position = { outcome: posOutcome, shares: posShares };
  }

  // Run clock (optional): seconds remaining in the 24h run.
  let runRemainingSec = pick(body, ['runRemainingSec']);
  if (runRemainingSec === undefined) {
    const elapsed = pick(body, ['runElapsedSec', 'elapsedSec']);
    if (elapsed !== undefined) runRemainingSec = Math.max(0, RUN_SECONDS - elapsed);
  }

  return { tau, K, S, A, yesBid, yesAsk, noBid, noAsk, cash, totalVolume, position, runRemainingSec };
}

// ---------------------------------------------------------------------------
// Probability model (implement exactly as adjudicated)
// ---------------------------------------------------------------------------

function modelProbability({ tau, K, S, A }) {
  // Projected closing TWAP: inside the final 60s, blend the realized average
  // A (weight 60-tau) with the current spot S (weight tau); earlier, the
  // closing window has not started, so the projection is just the spot.
  const projAvg = tau <= 60 ? ((60 - tau) * A + tau * S) / 60 : S;

  const sigmaVol = SIGMA_VOL_PER_USD * S;
  const sigmaTwap = tau <= 60
    ? sigmaVol * (tau / 60) * Math.sqrt(tau / 3)
    : sigmaVol * Math.sqrt(tau - 40);
  const sigmaEff = Math.max(K_MULT * sigmaTwap, SIGMA_FLOOR);

  const z = (projAvg - K) / sigmaEff;
  return { projAvg, sigmaEff, z, pYes: normCdf(z) };
}

// ---------------------------------------------------------------------------
// Pace state
// ---------------------------------------------------------------------------

// Compares the cycles still needed against the opportunities still expected:
//   required cycles = V_rem / (1.97 * min($5, cash))   [~buy+sell notional
//                                                       per max-size cycle]
//   expected        = remaining markets * FILL_RATE
//   expected >= required * 1.15 -> on-pace        (lambda_pace 0.002, z 150/tau)
//   expected >= required * 0.80 -> behind         (lambda_pace 0.004, z 90/tau)
//   else                        -> severely behind (lambda_pace 0.006, z 90/tau)
// Behind and severely behind share the same z gate; only lambda changes.
// No run clock in the request: default to "behind" (lambda_pace 0.004).
function paceState(req) {
  const { cash, totalVolume, runRemainingSec } = req;
  if (runRemainingSec === undefined) {
    return { name: 'no-clock (behind default)', lambdaPace: LAMBDA_PACE.noClock, zNum: 90, behind: true };
  }
  const Vrem = Math.max(0, VOLUME_TARGET - totalVolume);
  const perCycleVolume = 1.97 * Math.min(MAX_BUY_USD, cash);
  const requiredCycles = perCycleVolume > 0 ? Vrem / perCycleVolume : Infinity;
  const expected = (runRemainingSec / MARKET_PERIOD_SEC) * FILL_RATE;
  if (expected >= requiredCycles * 1.15) {
    return { name: 'on-pace', lambdaPace: LAMBDA_PACE.onPace, zNum: 150, behind: false };
  }
  if (expected >= requiredCycles * 0.8) {
    return { name: 'behind', lambdaPace: LAMBDA_PACE.behind, zNum: 90, behind: true };
  }
  return { name: 'severely behind', lambdaPace: LAMBDA_PACE.severe, zNum: 90, behind: true };
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

function decide(req) {
  const { tau, K, S, A, cash, totalVolume, position } = req;
  const { projAvg, z, pYes } = modelProbability(req);
  const pace = paceState(req);

  // ---- Holding a position: exit logic only ----
  // Priority order matters. Volume counts ONLY from fully closed cycles, so
  // a position must be sold before expiry for the cycle to count — but v2
  // never firesales: holding to settlement is positive-EV, so we sell only
  // at ladder prices, on a priced stop-loss, or for the crossing close.
  if (position) {
    const heldBid = position.outcome === 'YES' ? req.yesBid : req.noBid;
    const pHeld = position.outcome === 'YES' ? pYes : 1 - pYes;
    const sellNotional = heldBid * position.shares;

    // (a) Crossing close: this sell completes the $1,000 target and leaves us
    // terminal flat — the evaluator stops here. A slightly lower bid is fine.
    if (totalVolume + sellNotional >= VOLUME_TARGET && heldBid >= CROSSING_BID_MIN) {
      return { body: { action: 'SELL' }, reason: `crossing sell: volume ${totalVolume} + ${sellNotional.toFixed(2)} >= ${VOLUME_TARGET}, bid ${heldBid} >= ${CROSSING_BID_MIN}` };
    }
    // (b) Time-laddered profit close: the less time remains, the lower the
    // bid we accept — but the ladder's lowest rung (0.98, or 0.97 when
    // behind pace) is also the salvage floor. There is no cheaper salvage:
    // never sell below it just to bank volume.
    const ladderBid = tau > LADDER_TAU_HIGH ? LADDER_BID_HIGH
      : tau > LADDER_TAU_LOW ? LADDER_BID_MID
      : (pace.behind ? LADDER_BID_LOW_BEHIND : LADDER_BID_LOW);
    if (heldBid >= ladderBid) {
      return { body: { action: 'SELL' }, reason: `ladder close: tau ${tau}, bid ${heldBid} >= ${ladderBid} (${pace.name})` };
    }
    // (c) Stop-loss WITH a price condition: the model no longer believes in
    // the held side, AND the book still pays close to model value. If the
    // bid has collapsed far below p, dumping crystallizes the full loss —
    // hold instead and re-evaluate on the next call.
    if (pHeld < STOP_LOSS_P && heldBid >= pHeld - STOP_LOSS_BAND && heldBid > 0.01) {
      return { body: { action: 'SELL' }, reason: `stop-loss: held-side p ${pHeld.toFixed(3)} < ${STOP_LOSS_P}, bid ${heldBid} >= p - ${STOP_LOSS_BAND} (${(pHeld - STOP_LOSS_BAND).toFixed(3)})` };
    }
    // (d) Hold: holding to settlement is positive-EV. Do not sell cheap for
    // volume — a settled cycle's $0 volume is cheaper than a firesale.
    return { body: { action: 'HOLD' }, reason: 'holding (no crossing, ladder rung, or priced stop-loss met)' };
  }

  // ---- Flat: entry logic ----
  if (tau < ENTRY_TAU_MIN || tau > ENTRY_TAU_MAX) {
    return { body: { action: 'HOLD' }, reason: `tau ${tau} outside entry window [${ENTRY_TAU_MIN}, ${ENTRY_TAU_MAX}]` };
  }

  const favYes = projAvg > K;
  const outcome = favYes ? 'YES' : 'NO';
  const ask = favYes ? req.yesAsk : req.noAsk;
  const zFav = Math.abs(z);
  const mode = pace.name;

  const Vrem = VOLUME_TARGET - totalVolume;
  if (Vrem <= 0) {
    return { body: { action: 'HOLD' }, reason: 'volume target already reached' };
  }

  // z gate: pace loosens z only, never price. Tail protection: a very low
  // ask usually means the market believes volatility is higher than our
  // constant sigma, so the same dollar distance is less significant —
  // double the z threshold below TAIL_ASK.
  let zMin = Math.max(3, pace.zNum / tau);
  if (ask < TAIL_ASK) zMin *= 2;
  if (zFav < zMin) {
    return { body: { action: 'HOLD' }, reason: `z_fav ${zFav.toFixed(2)} < ${zMin.toFixed(2)} (${mode})` };
  }
  if (ask > ASK_HARD_CAP) {
    return { body: { action: 'HOLD' }, reason: `fav ask ${ask} > hard cap ${ASK_HARD_CAP} (${mode})` };
  }

  // Round-trip net-value gate — this IS the entry EV check; it replaces
  // v1's hold-to-settlement EV test (do not re-add that test: a position is
  // never held to settlement for scoring, so settlement EV is the wrong
  // yardstick). Per share:
  //   buy cost incl. fees        = a * (1.08 - 0.07*a)
  //   sell net at bid 0.99       = 0.9794
  //   volume earned by the cycle = (a + 0.99) dollars, worth lambda each
  //   =>  a * (1.08 - 0.07*a) <= 0.9794 + lambda * (a + 0.99)
  // lambda is budgeted by cash: as cash falls toward the $2.50 floor the
  // budget term shrinks to 0 and only genuinely profitable round trips
  // (ask <= ~0.9675) pass.
  const lambda = cash <= LAMBDA_CASH_FLOOR ? 0
    : Math.max(0, Math.min(pace.lambdaPace, LAMBDA_BUDGET_FRAC * (cash - LAMBDA_CASH_FLOOR) / Vrem));
  const rtCost = ask * (1.08 - 0.07 * ask);
  const rtValue = SELL_NET_AT_099 + lambda * (ask + REFERENCE_SELL_BID);
  if (rtCost > rtValue) {
    return { body: { action: 'HOLD' }, reason: `round-trip gate: cost/share ${rtCost.toFixed(4)} > value ${rtValue.toFixed(4)} (lambda ${lambda.toFixed(4)}, ${mode})` };
  }

  // Size: min($5, cash), rounded down to cents. Endgame cap so the BUY itself
  // never crosses $1,000 (the crossing must be a SELL that leaves us flat).
  let size = floorCents(Math.min(MAX_BUY_USD, cash));
  const R = VOLUME_TARGET - totalVolume;
  if (R < ENDGAME_R) {
    const cap = floorCents(ENDGAME_BUY_FRACTION * R);
    if (cap < ENDGAME_MIN_BUY) {
      return { body: { action: 'HOLD' }, reason: `endgame: capped buy ${cap} < min ${ENDGAME_MIN_BUY}` };
    }
    size = Math.min(size, cap);
  }
  if (size <= 0) {
    return { body: { action: 'HOLD' }, reason: 'no cash available to buy' };
  }

  return {
    body: { action: 'BUY', outcome, maxCashUsd: size },
    reason: `entry ${outcome}: z ${zFav.toFixed(2)} >= ${zMin.toFixed(2)}, ask ${ask} <= ${ASK_HARD_CAP}, round-trip cost ${rtCost.toFixed(4)} <= value ${rtValue.toFixed(4)} (lambda ${lambda.toFixed(4)}, ${mode})`,
  };
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

export function createDecideServer() {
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
      const norm = normalizeRequest(parsed);
      if (!norm) {
        // Malformed input or missing essentials: safe HOLD, still HTTP 200.
        send(200, { action: 'HOLD' }, 'malformed request or missing essential fields');
        return;
      }
      try {
        const { body, reason } = decide(norm);
        send(200, body, reason);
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
    console.log(`yeno-bot /decide listening on :${port}`);
  });
}
