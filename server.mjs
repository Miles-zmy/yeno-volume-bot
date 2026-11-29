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
// closed by a SELL. The exit logic below is built around that: it always
// prefers closing the cycle (profitably if possible, at a bounded salvage
// loss near expiry if necessary) over letting it settle.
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

// Strategy thresholds (strict tier — the backtested configuration)
const ENTRY_TAU_MIN = 15;          // enter only with 15..60 seconds remaining
const ENTRY_TAU_MAX = 60;
const STOP_LOSS_P = 0.80;          // bail if held-side model prob drops below
const P_CAP = 0.999;               // never trust the model beyond 99.9%

// Exit thresholds (see decide() for the priority order).
const CROSSING_BID_MIN = 0.95;     // closing sell that completes $1,000
const SELL_BID_TRIGGER = 0.985;    // normal profitable close
const SALVAGE_TAU_1 = 10;          // near expiry: close at bid >= 0.93 ...
const SALVAGE_BID_1 = 0.93;
const SALVAGE_TAU_2 = 5;           // ... or, at the very end, bid >= 0.50
const SALVAGE_BID_2 = 0.50;

// PACE TIERS (primary mechanism — HEURISTIC beyond tier 1, NOT BACKTESTED):
// Reaching $1,000 needs ~101 fully closed cycles (~$9.9 volume each) out of
// 288 markets per 24h, so the strict backtested entry alone (~23 entries/day,
// ~$230 volume) CANNOT qualify. Tier selection is driven by the required
// volume per remaining market when a run clock is present:
//   required <= $3.00 -> tier 1 strict : z >= 180/tau,        ask <= 0.98
//   required <= $4.00 -> tier 2        : z >= max(3, 150/tau), ask <= 0.985
//   required <= $5.00 -> tier 3        : z >= max(3, 120/tau), ask <= 0.99
//   required >  $5.00 -> tier 4        : z >= max(3, 90/tau),  ask <= 0.99
//                                        (+ re-entry churn; always allowed)
// Without a run clock we default to tier 2: strict-only cannot reach the
// volume target, so the default accepts the looser tier's risk (see README).
// The fee-adjusted EV > 0 check applies in EVERY tier — a share whose
// fee-adjusted cost >= model p is never bought, however loose the tier.
const TIERS = [
  { name: 'tier1-strict', zNum: 180, zFloor: false, askCap: 0.98 },
  { name: 'tier2',        zNum: 150, zFloor: true,  askCap: 0.985 },
  { name: 'tier3',        zNum: 120, zFloor: true,  askCap: 0.99 },
  { name: 'tier4',        zNum: 90,  zFloor: true,  askCap: 0.99 },
];
const DEFAULT_TIER_IDX = 1;        // no run clock -> tier 2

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
// Decision
// ---------------------------------------------------------------------------

function decide(req) {
  const { tau, K, S, A, cash, totalVolume, position } = req;
  const { projAvg, z, pYes } = modelProbability(req);

  // ---- Holding a position: exit logic only ----
  // Priority order matters. Volume counts ONLY from fully closed cycles, so
  // letting a position settle scores $0 of volume — closing is the default,
  // holding is the exception.
  if (position) {
    const heldBid = position.outcome === 'YES' ? req.yesBid : req.noBid;
    const pHeld = position.outcome === 'YES' ? pYes : 1 - pYes;
    const sellNotional = heldBid * position.shares;

    // (a) Crossing close: this sell completes the $1,000 target and leaves us
    // terminal flat — the evaluator stops here. A slightly lower bid is fine.
    if (totalVolume + sellNotional >= VOLUME_TARGET && heldBid >= CROSSING_BID_MIN) {
      return { body: { action: 'SELL' }, reason: `crossing sell: volume ${totalVolume} + ${sellNotional.toFixed(2)} >= ${VOLUME_TARGET}, bid ${heldBid} >= ${CROSSING_BID_MIN}` };
    }
    // (b) Normal profitable close into strength.
    if (heldBid >= SELL_BID_TRIGGER) {
      return { body: { action: 'SELL' }, reason: `exit: held bid ${heldBid} >= ${SELL_BID_TRIGGER}` };
    }
    // (c) Stop-loss: the model no longer believes in the held side.
    if (pHeld < STOP_LOSS_P && heldBid > 0.01) {
      return { body: { action: 'SELL' }, reason: `stop-loss: held-side model p ${pHeld.toFixed(3)} < ${STOP_LOSS_P}` };
    }
    // (d) Salvage close near expiry: a cycle that settles adds $0 volume,
    // while closing banks ~$9+ of volume (buy + sell notional). Qualification
    // requires the volume; cash ranking only matters among qualifiers. So
    // near expiry we accept a bounded loss to make the cycle count.
    if (tau <= SALVAGE_TAU_1 && heldBid >= SALVAGE_BID_1) {
      return { body: { action: 'SELL' }, reason: `salvage close: tau ${tau} <= ${SALVAGE_TAU_1}, bid ${heldBid} >= ${SALVAGE_BID_1} (settlement would score $0 volume)` };
    }
    if (tau <= SALVAGE_TAU_2 && heldBid >= SALVAGE_BID_2) {
      return { body: { action: 'SELL' }, reason: `salvage close (last seconds): tau ${tau} <= ${SALVAGE_TAU_2}, bid ${heldBid} >= ${SALVAGE_BID_2} (settlement would score $0 volume)` };
    }
    // (e) Hold — only while there is still time and price room for a better
    // close (or a settlement we genuinely cannot avoid).
    return { body: { action: 'HOLD' }, reason: 'holding for a better close' };
  }

  // ---- Flat: entry logic ----
  if (tau < ENTRY_TAU_MIN || tau > ENTRY_TAU_MAX) {
    return { body: { action: 'HOLD' }, reason: `tau ${tau} outside entry window [${ENTRY_TAU_MIN}, ${ENTRY_TAU_MAX}]` };
  }

  const favYes = projAvg > K;
  const outcome = favYes ? 'YES' : 'NO';
  const ask = favYes ? req.yesAsk : req.noAsk;
  const zFav = Math.abs(z);
  const pFav = Math.min(normCdf(zFav), P_CAP);

  // Thresholds come from the pace tier (see TIERS note above). Tier 1's z
  // threshold is 180/tau, NOT a flat 3: the original backtest measured
  // "z >= 3" on an un-factored sigma (without the tau/60 term); on the
  // corrected sigma the same dollar-distance rule is z >= 180/tau. A flat
  // z >= 3 on the corrected sigma is a looser, untested rule — the looser
  // tiers approach it only via their zNum/tau with a floor of 3, and only
  // when pace demands the volume.
  let tierIdx = DEFAULT_TIER_IDX;
  let paceNote = 'no run clock, default tier';
  if (req.runRemainingSec !== undefined) {
    const remainingVolume = Math.max(0, VOLUME_TARGET - totalVolume);
    const remainingMarkets = req.runRemainingSec / MARKET_PERIOD_SEC;
    const requiredPerMarket = remainingMarkets > 0
      ? remainingVolume / remainingMarkets
      : (remainingVolume > 0 ? Infinity : 0);
    tierIdx = requiredPerMarket <= 3.00 ? 0
      : requiredPerMarket <= 4.00 ? 1
      : requiredPerMarket <= 5.00 ? 2
      : 3;
    paceNote = `required/market ${requiredPerMarket === Infinity ? 'inf' : requiredPerMarket.toFixed(2)}`;
  }
  const tier = TIERS[tierIdx];
  const askCap = tier.askCap;
  const zMin = tier.zFloor ? Math.max(3, tier.zNum / tau) : tier.zNum / tau;
  const mode = `${tier.name} (${paceNote})`;

  if (zFav < zMin) {
    return { body: { action: 'HOLD' }, reason: `z_fav ${zFav.toFixed(2)} < ${zMin.toFixed(2)} (${mode})` };
  }
  if (ask > askCap) {
    return { body: { action: 'HOLD' }, reason: `fav ask ${ask} > cap ${askCap} (${mode})` };
  }

  // Expected value per share after fees: cost/share = ask*(1.01 + 0.07*(1-ask))
  const costPerShare = ask * (1.01 + 0.07 * (1 - ask));
  const evPerShare = pFav - costPerShare;
  if (evPerShare <= 0) {
    return { body: { action: 'HOLD' }, reason: `EV/share ${evPerShare.toFixed(4)} <= 0 (p ${pFav.toFixed(4)} vs cost ${costPerShare.toFixed(4)})` };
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
    reason: `entry ${outcome}: z ${zFav.toFixed(2)} >= ${zMin.toFixed(2)}, ask ${ask} <= ${askCap}, EV/share ${evPerShare.toFixed(4)} (${mode})`,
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
