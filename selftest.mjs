// Selftest v3.4: boots the real server on an ephemeral port and sends
// observations in the EXACT official schema (market / account / rules /
// reference / books with L2 [[price, size], ...] arrays) through HTTP.
// A fresh server per case keeps the in-process memory isolated.
// Two suites in one file, each in its own block scope:
//   - baseline v3.3 suite: 39 checks
//   - PARK suite (P1-P12): 15 checks
// Run:  node selftest.mjs

import { readFile } from 'node:fs/promises';
import { createDecideServer } from './server.mjs';

let totalFailures = 0;

// ===========================================================================
// Baseline v3.3 suite (39 checks)
// ===========================================================================
{
// Selftest v3.3: boots the real server on an ephemeral port and sends
// observations in the EXACT official schema (market / account / rules /
// reference / books with L2 [[price, size], ...] arrays) through HTTP.
// A fresh server per case keeps the in-process memory isolated.
// Run:  node selftest.mjs


let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures += 1;
}

async function withServer(fn) {
  const server = createDecideServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/decide`;
  try {
    await fn(url);
  } finally {
    server.close();
  }
}

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, json, reason: res.headers.get('x-decision-reason') || '' };
}

const T0 = 1789900000;

// Fee arithmetic duplicated from server.mjs for expectation checks
// (H1 verifies the sizing contract arithmetically as well as end to end).
function costT(a) { return a * (1.08 - 0.07 * a); }
function ceilCentsT(x) { return Math.ceil(x * 100) / 100; }

// Observation factory in the exact sample format.
function obs({
  ts, marketId = 'm1', tau = 30, K = 100000, S = 101000,
  cash = 10, volume = 0, cycles = 0, position = null,
  refAge = 0.6, targetAge = 5, provisional = false,
  yesBids = [[0.96, 100]], yesAsks = [[0.97, 100]],
  noBids = [[0.02, 100]], noAsks = [[0.03, 100]],
  yesMin = 5, noMin = 5,
  maxBuy = 5, target = 1000,
} = {}) {
  return {
    schemaVersion: 1,
    timestamp: ts,
    market: { id: marketId, secondsToClose: tau },
    account: { cashUsd: cash, eligibleVolumeUsd: volume, completedCycles: cycles, position },
    rules: {
      maximumBuyCashUsd: maxBuy, targetVolumeUsd: target,
      evaluationWindowHours: 24, onePositionAtATime: true, buyFeesIncludedInMaximum: true,
    },
    reference: {
      btcMidUsd: S, openingTargetUsd: K,
      observedAt: ts - refAge, targetObservedAt: ts - targetAge,
      targetProvisional: provisional,
    },
    books: {
      YES: { bids: yesBids, asks: yesAsks, minOrderSize: yesMin },
      NO: { bids: noBids, asks: noAsks, minOrderSize: noMin },
    },
  };
}

function pos(marketId, outcome, shares, buyGross) {
  return {
    market_id: marketId, outcome, shares,
    buy_gross_usd: buyGross, buy_fees_usd: 0.06, sell_gross_usd: 0, sell_fees_usd: 0,
  };
}

// Drive one full cycle in a market (position open -> null). FIX C: pace
// cycle events are sourced from account.completedCycles deltas, so the
// harness carries the account state on BOTH calls — the open call shows
// the pre-cycle state (cyclesBefore/volumeBefore), the flat call shows
// the completed state (defaults: exactly +1 cycle, +9.8 volume). The
// position disappearance alone no longer records a pace event.
async function driveCycle(url, {
  ts, marketId,
  cyclesBefore = 0, volumeBefore = 0,
  cyclesAfter = null, volumeAfter = null,
}) {
  const cA = cyclesAfter === null ? cyclesBefore + 1 : cyclesAfter;
  const vA = volumeAfter === null ? volumeBefore + 9.8 : volumeAfter;
  await post(url, obs({
    ts, marketId, tau: 120, S: 100000, K: 100000,
    cycles: cyclesBefore, volume: volumeBefore,
    position: pos(marketId, 'YES', 5, 4.85),
    yesBids: [[0.50, 100]], yesAsks: [[0.51, 100]],
  }));
  await post(url, obs({
    ts: ts + 50, marketId, tau: 120, S: 100000, K: 100000,
    cycles: cA, volume: vA,
    yesBids: [[0.50, 100]], yesAsks: [[0.51, 100]],
  }));
}

// (1) Official sample observation verbatim -> HOLD (no edge: z ~ 1.4).
{
  const sample = JSON.parse(await readFile(
    new URL('../official/starter-kit/yeno-sample-observation.json', import.meta.url), 'utf8'));
  await withServer(async (url) => {
    const r = await post(url, sample);
    check('1. sample observation verbatim -> HOLD',
      r.status === 200 && r.json?.action === 'HOLD',
      `got ${JSON.stringify(r.json)} (${r.reason})`);
  });
}

// (2) Strong favorite in-window with a memory-built A: drive calls from
// tau=55 down to tau=32.5 (same market, consistent close time) to build
// tick coverage >= 0.8 of the elapsed window, then the tau=30 call must
// BUY YES. Sizing: v3.2 issued 4.92 (5 shares at the gate limit
// ~0.9709, ceiled); v3.3 sizes at one tick above the limit (0.9809) ->
// ceilCents(5 * c(0.9809)) = 4.97 (execution headroom, item E).
await withServer(async (url) => {
  const C = T0 + 300; // market close time
  for (let tau = 55; tau >= 32.5; tau -= 2.5) {
    await post(url, obs({ ts: C - tau, marketId: 'm2', tau, S: 101000, K: 100000 }));
  }
  const r = await post(url, obs({ ts: C - 30, marketId: 'm2', tau: 30, S: 101000, K: 100000 }));
  check('2. strong favorite tau=30 with memory A -> BUY YES, buffered size 4.97',
    r.status === 200 && r.json?.action === 'BUY' && r.json?.outcome === 'YES'
      && typeof r.json?.maxCashUsd === 'number'
      && Math.abs(r.json.maxCashUsd - 4.97) < 1e-9,
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (3) Same strong setup but targetProvisional -> HOLD (validity gate).
await withServer(async (url) => {
  const r = await post(url, obs({ ts: T0, marketId: 'm3', provisional: true }));
  check('3. targetProvisional -> HOLD',
    r.status === 200 && r.json?.action === 'HOLD' && /stale\/provisional/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (4) Reference observedAt 10 s before timestamp -> HOLD (stale).
await withServer(async (url) => {
  const r = await post(url, obs({ ts: T0, marketId: 'm4', refAge: 10 }));
  check('4. stale reference (age 10s) -> HOLD',
    r.status === 200 && r.json?.action === 'HOLD' && /stale\/provisional/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (5) Position open in the same market, bid 0.99 at tau=30 -> SELL (ladder,
// full depth, VWAP 0.99 >= 0.985).
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'm5', tau: 30, cash: 5,
    position: pos('m5', 'YES', 5, 4.91),
    yesBids: [[0.99, 100]], yesAsks: [[0.999, 100]],
  }));
  check('5. position same market, bid 0.99 -> SELL',
    r.status === 200 && r.json?.action === 'SELL',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (6) Position open in a DIFFERENT market -> HOLD even with a strong signal.
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'm6', tau: 30,
    position: pos('some-other-market', 'YES', 5, 4.91),
  }));
  check('6. position in different market -> HOLD',
    r.status === 200 && r.json?.action === 'HOLD' && /different market/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (7) Crossing arithmetic includes the open cycle's buy leg:
// volume 992 + buy_gross 4.9 + sell 5*0.99 = 1001.85 >= 1000 -> SELL at 0.99;
// at VWAP 0.96 (projected 1001.70) with plenty of time left -> HOLD (demand
// the rich price on the crossing cycle, do not dump it cheap).
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'm7a', tau: 30, cash: 5, volume: 992,
    position: pos('m7a', 'YES', 5, 4.9),
    yesBids: [[0.99, 100]], yesAsks: [[0.999, 100]],
  }));
  check('7a. crossing close at bid 0.99 -> SELL',
    r.status === 200 && r.json?.action === 'SELL',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'm7b', tau: 30, cash: 5, volume: 992,
    position: pos('m7b', 'YES', 5, 4.9),
    yesBids: [[0.96, 100]], yesAsks: [[0.97, 100]],
  }));
  check('7b. crossing pending at bid 0.96, time remains -> HOLD',
    r.status === 200 && r.json?.action === 'HOLD',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (8) Recovery affordability: cash $4.50 (< $4.91 trigger) cannot afford
// 5 shares at ask 0.97 (5-share cost ~ $4.91) -> HOLD.
await withServer(async (url) => {
  const r = await post(url, obs({ ts: T0, marketId: 'm8', tau: 30, cash: 4.50 }));
  check('8. cash 4.50, ask 0.97 -> HOLD (cannot afford 5 shares)',
    r.status === 200 && r.json?.action === 'HOLD',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (9) One-sided book: YES asks empty -> no BUY on YES, no crash.
await withServer(async (url) => {
  const r = await post(url, obs({ ts: T0, marketId: 'm9', tau: 30, yesAsks: [] }));
  check('9. one-sided book (no YES asks) -> HOLD',
    r.status === 200 && r.json?.action === 'HOLD',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (10) tau=10 is below the entry floor (22) -> HOLD despite a strong signal.
await withServer(async (url) => {
  const r = await post(url, obs({ ts: T0, marketId: 'm10', tau: 10 }));
  check('10. tau=10 strong signal -> HOLD (entry floor)',
    r.status === 200 && r.json?.action === 'HOLD',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (11) Pre-window tau=80 (stateless-exact zone, proj_avg = S) -> BUY.
await withServer(async (url) => {
  const r = await post(url, obs({ ts: T0, marketId: 'm11', tau: 80 }));
  check('11. tau=80 pre-window strong signal -> BUY YES',
    r.status === 200 && r.json?.action === 'BUY' && r.json?.outcome === 'YES',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (12) F5 hard stop pair. tau=30, S only $14 above K: stateless
// sigma_comb ~ 16.77, z ~ 0.83, p_hold ~ 0.80 (< 0.85); survival floor
// = max(0.30, p - 0.25) ~ 0.55. (12a) VWAP 0.75 >= floor -> SELL.
// (12b) VWAP 0.20 < 0.30 absolute floor -> HOLD (book is gone; v3's
// p - 0.08 tolerance rule is replaced by the survival floor).
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'm12a', tau: 30, S: 100014, cash: 5, volume: 100,
    position: pos('m12a', 'YES', 5, 4.85),
    yesBids: [[0.75, 100]], yesAsks: [[0.76, 100]],
  }));
  check('12a. hard stop, vwap 0.75 >= survival floor -> SELL',
    r.status === 200 && r.json?.action === 'SELL' && /hard stop/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'm12b', tau: 30, S: 100014, cash: 5, volume: 100,
    position: pos('m12b', 'YES', 5, 4.85),
    yesBids: [[0.20, 100]], yesAsks: [[0.21, 100]],
  }));
  check('12b. hard stop armed, vwap 0.20 < 0.30 floor -> HOLD',
    r.status === 200 && r.json?.action === 'HOLD',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (13) Malformed JSON / empty body -> 200 HOLD.
await withServer(async (url) => {
  const r1 = await post(url, '{not json');
  const r2 = await post(url, '');
  check('13. malformed / empty body -> 200 HOLD',
    r1.status === 200 && r1.json?.action === 'HOLD'
      && r2.status === 200 && r2.json?.action === 'HOLD',
    `got ${r1.status} ${JSON.stringify(r1.json)} / ${r2.status} ${JSON.stringify(r2.json)}`);
});

// (14) Stateless fallback penalty: fresh server (no tick buffer), tau=30,
// gap $70 at S=100070. Naive z on sigma_eff alone is ~5.90 (would pass the
// 150/30 = 5 gate with a realized A), but the quadrature A-error charge
// inflates sigma_comb to ~16.8, so z ~ 4.17 < 5 -> HOLD.
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'm14', tau: 30, S: 100070, K: 100000,
    yesBids: [[0.97, 100]], yesAsks: [[0.97, 100]],
  }));
  check('14. stateless A penalty active -> HOLD (z gate)',
    r.status === 200 && r.json?.action === 'HOLD' && /z_fav/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (15) BANK mode (F2 evidence requirements met: >= 2h elapsed, >= 12
// memory cycles, rho above the line): surplus is expressed ONLY as mu = 0
// — harvest is removed. A strong setup at ask 0.95 passes the round-trip
// gate at mu = 0 (b_exp 0.98 at tau=24 -> limit ~ 0.956) -> normal BUY.
await withServer(async (url) => {
  await post(url, obs({ ts: T0, marketId: 'bank0' })); // pristine anchor
  for (let i = 0; i < 12; i += 1) {
    await driveCycle(url, {
      ts: T0 + i * 700, marketId: `b${i}`,
      cyclesBefore: i, volumeBefore: i * 9.8,
    });
  }
  const r = await post(url, obs({
    ts: T0 + 8000, marketId: 'bfinal', tau: 24, S: 100150, K: 100000,
    cash: 10, volume: 500, cycles: 52,
    yesBids: [[0.94, 100]], yesAsks: [[0.95, 100]],
  }));
  check('15. BANK surplus -> normal BUY at mu=0 (harvest removed)',
    r.status === 200 && r.json?.action === 'BUY' && /entry/.test(r.reason)
      && /BANK/.test(r.reason) && !/harvest/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (16) Recovery as a NORMAL cycle (F8): cash $4.70 (< $4.91) but 5 shares
// affordable at ask 0.90 (cost ~ $4.58), strict z passes, round-trip gate
// at mu=0 passes (limit ~ 0.965 vs b_exp 0.985) -> BUY, normal exit rules.
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'm16', tau: 30, cash: 4.70,
    yesBids: [[0.90, 100]], yesAsks: [[0.90, 100]],
  }));
  check('16. recovery at ask 0.90, cash 4.70 -> BUY (recovery, normal cycle)',
    r.status === 200 && r.json?.action === 'BUY' && /recovery/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (N1) F1 sizing + v3.3 headroom: ask 0.98, tau=50, strong z, bid 0.97
// depth 100 -> BUY via the expensive class. v3.2 issued exactly 4.96
// (ceil of $4.9559 at the 0.98 limit; floor rounding in v3 gave $4.95,
// buying only 4.994 shares). v3.3 sizes at the buffered price 0.99:
// 5 * c(0.99) = $5.003 exceeds the cap, so maxCashUsd = $5.00 — the
// maximum headroom the rules permit at the top ask class.
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'n1', tau: 50, S: 101000, K: 100000,
    yesBids: [[0.97, 100]], yesAsks: [[0.98, 100]],
  }));
  check('N1. ask 0.98 -> BUY, maxCashUsd = 5.00 (buffered sizing at cap)',
    r.status === 200 && r.json?.action === 'BUY' && r.json?.outcome === 'YES'
      && typeof r.json?.maxCashUsd === 'number'
      && Math.abs(r.json.maxCashUsd - 5.00) < 1e-9,
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (N2) F2 drought pace: 6 cycles complete early; the clock then jumps
// +2h with NO new cycles — the account itself still reports 6 completed
// cycles (a drought means no completions anywhere; under FIX C the
// account is the event source). v3's fallback (last hour empty ->
// account lifetime average) read a drought as rho ~ 4 -> BANK. The
// min(lifetime, 3h) memory rate must NOT bank: probe decision
// (z 4.17 < strict 5) reports mode SPEND.
await withServer(async (url) => {
  await post(url, obs({ ts: T0, marketId: 'dstart' })); // pristine anchor
  for (let i = 0; i < 6; i += 1) {
    await driveCycle(url, {
      ts: T0 + 100 + i * 120, marketId: `d${i}`,
      cyclesBefore: i, volumeBefore: i * 9.8,
    });
  }
  const r = await post(url, obs({
    ts: T0 + 7860, marketId: 'dprobe', tau: 30, S: 100070, K: 100000,
    cash: 10, volume: 294, cycles: 6,
  }));
  check('N2. drought after early cycles -> pace mode is not BANK',
    r.status === 200 && r.json?.action === 'HOLD'
      && /SPEND/.test(r.reason) && !/BANK/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (N3) F3 cold-start strict gate: fresh server, tau=30, z ~ 4.17 passes
// the loose 90/tau = 3 but fails the strict 150/tau = 5. The loose gate
// is evidence-locked (elapsed 0 < 1h) -> HOLD.
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'n3', tau: 30, S: 100070, K: 100000,
    yesBids: [[0.96, 100]], yesAsks: [[0.97, 100]],
  }));
  check('N3. cold start, z 4.17 -> HOLD (loose z gate locked)',
    r.status === 200 && r.json?.action === 'HOLD' && /z_fav/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (N4) F4 exit depth: position 5 shares, best bid 0.99 size 1, next level
// 0.90 size 100 -> depth-VWAP for 5 shares ~ 0.918 < 0.985 reservation at
// tau=30 -> ladder must NOT sell. (buy_gross 4.70 puts the entry proxy at
// 0.94, so the market-based soft stop — VWAP <= entry - 0.04 — stays out
// of the way and the ladder is what is being tested.)
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'n4', tau: 30, cash: 5,
    position: pos('n4', 'YES', 5, 4.70),
    yesBids: [[0.99, 1], [0.90, 100]], yesAsks: [[0.999, 100]],
  }));
  check('N4. thin top bid (VWAP 0.918) -> ladder HOLD',
    r.status === 200 && r.json?.action === 'HOLD',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (N5) F5 hard stop through model/market disagreement: p_hold ~ 0.28
// (< 0.85), best bid 0.40 — far below p - 0.08 (v3 held here and rode to
// settlement) but >= the 0.30 survival floor -> SELL.
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'n5', tau: 30, S: 99990, K: 100000, cash: 5,
    position: pos('n5', 'YES', 5, 4.85),
    yesBids: [[0.40, 100]], yesAsks: [[0.41, 100]],
  }));
  check('N5. hard stop at bid 0.40 despite model disagreement -> SELL',
    r.status === 200 && r.json?.action === 'SELL' && /hard stop/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (N6) F6 clock anchoring: a first call with a mid-run account (cash 7.5,
// volume 300, cycles 30) must NOT anchor the clock -> pace stays neutral
// CRUISE (probe z 4.17 fails the strict gate, reason shows CRUISE, never
// BANK). A later pristine call anchors; after 12 driven cycles and a
// +9000 s jump the pace reaches BANK and a strong setup BUYs as a normal
// BANK entry.
await withServer(async (url) => {
  const r1 = await post(url, obs({
    ts: T0, marketId: 'n6a', tau: 30, S: 100070, K: 100000,
    cash: 7.5, volume: 300, cycles: 30,
  }));
  const ok1 = r1.json?.action === 'HOLD' && /CRUISE/.test(r1.reason) && !/BANK/.test(r1.reason);
  await post(url, obs({ ts: T0 + 100, marketId: 'n6b' })); // pristine anchor
  for (let i = 0; i < 12; i += 1) {
    await driveCycle(url, {
      ts: T0 + 200 + i * 100, marketId: `n6c${i}`,
      cyclesBefore: i, volumeBefore: i * 9.8,
    });
  }
  const r2 = await post(url, obs({
    ts: T0 + 9100, marketId: 'n6probe', tau: 24, S: 100150, K: 100000,
    cash: 10, volume: 900, cycles: 102,
    yesBids: [[0.94, 100]], yesAsks: [[0.95, 100]],
  }));
  check('N6. non-pristine first call -> no clock; pristine anchors -> BANK reachable',
    ok1 && r2.status === 200 && r2.json?.action === 'BUY' && /BANK/.test(r2.reason),
    `first: ${JSON.stringify(r1.json)} (${r1.reason}); probe: ${JSON.stringify(r2.json)} (${r2.reason})`);
});

// (N7) F9 expensive class: cash 10, V_rem 1000 (cyclesNeeded 103),
// tau=50, ask 0.98, bid 0.97 depth 100, huge z -> count budget
// floor((10 - 4.96 - 0.70 - 0.012*103) / 0.0468) = 66 > 0 -> BUY.
// Counter-case: cash 6.00, cyclesNeeded 90 -> budget 0 -> HOLD.
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'n7a', tau: 50, S: 101000, K: 100000, cash: 10, volume: 0,
    yesBids: [[0.97, 100]], yesAsks: [[0.98, 100]],
  }));
  check('N7a. expensive class within count budget -> BUY',
    r.status === 200 && r.json?.action === 'BUY' && /expensive/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'n7b', tau: 50, S: 101000, K: 100000, cash: 6.00, volume: 118,
    yesBids: [[0.97, 100]], yesAsks: [[0.98, 100]],
  }));
  check('N7b. expensive class, count budget 0 -> HOLD',
    r.status === 200 && r.json?.action === 'HOLD' && /expensive/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (N8) F7 deadline rules: clock anchored at T0. At remaining ~1500 s a
// position whose sale at VWAP 0.92 completes the crossing -> SELL (the
// old crossing rule demanded 0.99/0.95; the old deadline guard is gone).
// At remaining ~500 s a fresh entry is blocked outright.
await withServer(async (url) => {
  await post(url, obs({ ts: T0, marketId: 'n8a' })); // pristine anchor
  const r1 = await post(url, obs({
    ts: T0 + 84900, marketId: 'n8b', tau: 30, cash: 5, volume: 992, cycles: 100,
    position: pos('n8b', 'YES', 5, 4.9),
    yesBids: [[0.92, 100]], yesAsks: [[0.93, 100]],
  }));
  const r2 = await post(url, obs({
    ts: T0 + 85900, marketId: 'n8c', tau: 30, cash: 5, volume: 992, cycles: 100,
  }));
  check('N8. crossing completion at remaining 1500s -> SELL; entry blocked at 500s',
    r1.status === 200 && r1.json?.action === 'SELL' && /crossing/.test(r1.reason)
      && r2.status === 200 && r2.json?.action === 'HOLD' && /entries blocked/.test(r2.reason),
    `sell: ${JSON.stringify(r1.json)} (${r1.reason}); entry: ${JSON.stringify(r2.json)} (${r2.reason})`);
});

// (A1) FIX A: expensive class banned in BANK. Same BANK setup as case 15
// (>= 2h elapsed, >= 12 account cycles, rho above the line), then an
// ask 0.98 / bid 0.97 setup with a huge z and count budget available.
// v3.1 issued an expensive BUY here (probe A in the audit: "count 1/79
// (BANK)") — spending settled cash at mu = 0. v3.2 must HOLD.
await withServer(async (url) => {
  await post(url, obs({ ts: T0, marketId: 'a1start' })); // pristine anchor
  for (let i = 0; i < 12; i += 1) {
    await driveCycle(url, {
      ts: T0 + i * 700, marketId: `a1b${i}`,
      cyclesBefore: i, volumeBefore: i * 9.8,
    });
  }
  const r = await post(url, obs({
    ts: T0 + 8000, marketId: 'a1final', tau: 50, S: 101000, K: 100000,
    cash: 10, volume: 500, cycles: 52,
    yesBids: [[0.97, 100]], yesAsks: [[0.98, 100]],
  }));
  check('A1. BANK + ask 0.98 + budget available -> HOLD (expensive banned in BANK)',
    r.status === 200 && r.json?.action === 'HOLD' && /BANK/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (B1) FIX B: crossing close steps down with market tau. Volume 992,
// position buy_gross 4.9, tau=8, full-depth VWAP 0.985: the sale
// completes the crossing (projected 1001.83). v3.1 demanded the run
// schedule's 0.99 (clock unknown) and HOLD ("crossing pending") while
// the market settled. The tau schedule (tau <= 12 -> 0.98) must SELL.
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'b1', tau: 8, cash: 5, volume: 992,
    position: pos('b1', 'YES', 5, 4.9),
    yesBids: [[0.985, 100]], yesAsks: [[0.99, 100]],
  }));
  check('B1. crossing at tau=8, VWAP 0.985 -> SELL (tau schedule)',
    r.status === 200 && r.json?.action === 'SELL' && /crossing/.test(r.reason)
      && /tau schedule/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (B2) FIX B rung boundary: same crossing setup at tau=8 with VWAP 0.96
// is below the tau<=12 rung (0.98) -> HOLD; at tau=4 the tau<=5 rung
// (0.95) applies -> SELL.
await withServer(async (url) => {
  const base = {
    marketId: 'b2', cash: 5, volume: 992,
    position: pos('b2', 'YES', 5, 4.9),
    yesBids: [[0.96, 100]], yesAsks: [[0.97, 100]],
  };
  const r1 = await post(url, obs({ ts: T0, tau: 8, ...base }));
  const r2 = await post(url, obs({ ts: T0 + 4, tau: 4, ...base }));
  check('B2. crossing VWAP 0.96: tau=8 -> HOLD, tau=4 -> SELL (tau<=5 rung)',
    r1.status === 200 && r1.json?.action === 'HOLD'
      && r2.status === 200 && r2.json?.action === 'SELL' && /crossing/.test(r2.reason),
    `tau8: ${JSON.stringify(r1.json)} (${r1.reason}); tau4: ${JSON.stringify(r2.json)} (${r2.reason})`);
});

// (B3) FIX B full-depth completion: volume 996, buy_gross 4.9, only 2 of
// 5 shares bid at 0.99. The partial projection (1002.88) must NOT claim
// completion — a partial fill closes nothing and credits $0 — and the
// ladder's own full-depth rule blocks it too. Model probability is high
// (S >> K) so no stop fires. v3.1 SOLD here (audit probe E).
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'b3', tau: 8, cash: 5, volume: 996,
    position: pos('b3', 'YES', 5, 4.9),
    yesBids: [[0.99, 2]], yesAsks: [[0.999, 100]],
  }));
  check('B3. crossing on 2/5 depth at 0.99 -> HOLD (no completion on partial depth)',
    r.status === 200 && r.json?.action === 'HOLD',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (C1) FIX C: pace events come from account.completedCycles deltas, not
// position disappearance. Drive 11 real cycles (account-counted), then
// a position disappears with completedCycles UNCHANGED (a settlement):
// memory must still hold 11 events, so BANK (needs >= 12) stays locked
// and the z-fail probe reports CRUISE. Then a disappearance WITH the
// account incremented to 12 credits the event: the same probe now
// reports BANK.
await withServer(async (url) => {
  await post(url, obs({ ts: T0, marketId: 'cstart' })); // pristine anchor
  for (let i = 0; i < 11; i += 1) {
    await driveCycle(url, {
      ts: T0 + 100 + i * 100, marketId: `c${i}`,
      cyclesBefore: i, volumeBefore: i * 9.8,
    });
  }
  // Phantom disappearance: position gone, account cycles unchanged (11).
  await post(url, obs({
    ts: T0 + 1300, marketId: 'cphant', tau: 120, S: 100000, K: 100000,
    cycles: 11, volume: 107.8,
    position: pos('cphant', 'YES', 5, 4.85),
    yesBids: [[0.50, 100]], yesAsks: [[0.51, 100]],
  }));
  await post(url, obs({
    ts: T0 + 1350, marketId: 'cphant', tau: 120, S: 100000, K: 100000,
    cycles: 11, volume: 107.8,
    yesBids: [[0.50, 100]], yesAsks: [[0.51, 100]],
  }));
  const probe = (ts, marketId, cycles) => post(url, obs({
    ts, marketId, tau: 30, S: 100070, K: 100000,
    cash: 10, volume: 500, cycles,
  }));
  const p1 = await probe(T0 + 8000, 'cprobe1', 11);
  const ok1 = p1.json?.action === 'HOLD' && /CRUISE/.test(p1.reason) && !/BANK/.test(p1.reason);
  // Credited disappearance: account increments 11 -> 12 as it closes.
  await post(url, obs({
    ts: T0 + 8100, marketId: 'ccredit', tau: 120, S: 100000, K: 100000,
    cycles: 11, volume: 500,
    position: pos('ccredit', 'YES', 5, 4.85),
    yesBids: [[0.50, 100]], yesAsks: [[0.51, 100]],
  }));
  await post(url, obs({
    ts: T0 + 8150, marketId: 'ccredit', tau: 120, S: 100000, K: 100000,
    cycles: 12, volume: 509.8,
    yesBids: [[0.50, 100]], yesAsks: [[0.51, 100]],
  }));
  const p2 = await probe(T0 + 8200, 'cprobe2', 12);
  check('C1. disappearance without account increment -> not credited; with increment -> credited',
    ok1 && p2.status === 200 && p2.json?.action === 'HOLD' && /BANK/.test(p2.reason),
    `phantom probe: ${JSON.stringify(p1.json)} (${p1.reason}); credited probe: ${JSON.stringify(p2.json)} (${p2.reason})`);
});

// (D1) FIX D: minOrderSize 10 on both books, ask 0.90, strong z. Ten
// shares at 0.90 cost ~$9.15 — unaffordable under the $5 cap (10 shares
// need ask <= ~0.47) -> HOLD. v3.1 sized for 5 shares and BUY (audit
// probe C).
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'd1x', tau: 30, yesMin: 10, noMin: 10,
    yesBids: [[0.96, 100]], yesAsks: [[0.90, 100]],
  }));
  check('D1. minOrderSize 10, ask 0.90 -> HOLD (10 shares unaffordable under $5 cap)',
    r.status === 200 && r.json?.action === 'HOLD' && /affordability/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (D2) FIX D: minOrderSize 10, ask 0.45, strong z, depth ok. The rules
// cap (maximumBuyCashUsd 4.72) puts the affordability limit at the ask,
// so sizing lands exactly on the ceiled 10-share cost at 0.45:
// ceilCents(10 * buyCostPerShare(0.45)) = ceilCents(4.71825) = 4.72.
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'd2x', tau: 30, yesMin: 10, noMin: 10, maxBuy: 4.72,
    yesBids: [[0.96, 100]], yesAsks: [[0.45, 100]],
  }));
  check('D2. minOrderSize 10, ask 0.45 -> BUY, maxCashUsd = 4.72 (10-share ceil sizing)',
    r.status === 200 && r.json?.action === 'BUY' && r.json?.outcome === 'YES'
      && typeof r.json?.maxCashUsd === 'number'
      && Math.abs(r.json.maxCashUsd - 4.72) < 1e-9,
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (H1) v3.3 execution-headroom sizing (item E). Arithmetic anchor: at a
// gate limit of 0.95 the buffered price is 0.96 and the size is
// ceilCents(5 * c(0.96)) = ceilCents(4.86144) = 4.87, which buys
// 4.87 / c(0.96) = 5.0088 >= 5 shares at the buffered price. (An exact
// 0.95 limit cannot be produced end to end — the mu=0 round-trip gate
// bottoms at ~0.9563, and an affordability-set 0.95 limit would cap
// maxCashUsd at $4.8141, below the buffered size — so the end-to-end
// half verifies the identical property on a real entry: the gate limit
// is parsed from the decision reason and the issued size must equal
// the buffered formula and buy >= 5 shares one tick above the limit.)
await withServer(async (url) => {
  const arithOk = Math.abs(ceilCentsT(5 * costT(0.96)) - 4.87) < 1e-9
    && (4.87 / costT(0.96)) >= 5;
  const r = await post(url, obs({ ts: T0, marketId: 'h1', tau: 30 }));
  const m = /limit ([\d.]+)/.exec(r.reason);
  const limit = m ? Number(m[1]) : NaN;
  const buffered = Math.min(limit + 0.01, 0.99);
  const expected = Math.min(ceilCentsT(5 * costT(buffered)), 5);
  const e2eOk = r.status === 200 && r.json?.action === 'BUY'
    && Number.isFinite(limit)
    && Math.abs(r.json.maxCashUsd - expected) < 1e-9
    && Math.abs(r.json.maxCashUsd - 4.97) < 1e-9
    && (r.json.maxCashUsd / costT(buffered)) >= 5;
  check('H1. headroom sizing: size buys >= 5 shares one tick above the limit',
    arithOk && e2eOk,
    `arith(0.95 limit -> 4.87, ${(4.87 / costT(0.96)).toFixed(4)} shares at 0.96); got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (C2) v3.3 high-water mark (audit-v32 finding 1): replay the audit's
// oscillation probe — completedCycles oscillates 0->1->0->1 twelve
// times at volume 950 (one NET completion). v3.2 followed the baseline
// down and recorded 12 phantom events, satisfying BANK's >= 12-cycle
// evidence test. The high-water baseline must record exactly 1 event:
// the z-fail probe at elapsed 8000 s reports SPEND, never BANK.
await withServer(async (url) => {
  await post(url, obs({ ts: T0, marketId: 'c2start' })); // pristine anchor
  for (let i = 0; i < 12; i += 1) {
    await post(url, obs({ ts: T0 + 100 + i * 20, marketId: 'c2osc', cycles: 1, volume: 950 }));
    await post(url, obs({ ts: T0 + 110 + i * 20, marketId: 'c2osc', cycles: 0, volume: 950 }));
  }
  const r = await post(url, obs({
    ts: T0 + 8000, marketId: 'c2probe', tau: 30, S: 100070, K: 100000,
    cash: 10, volume: 500, cycles: 1,
  }));
  check('C2. completedCycles oscillation -> 1 net event, pace not BANK (high-water mark)',
    r.status === 200 && r.json?.action === 'HOLD'
      && /SPEND/.test(r.reason) && !/BANK/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (C3) v3.3 delta integrity: a genuine jump in completedCycles records
// exactly that many events. After 9 driven cycles, a single call
// jumping the account 9 -> 12 (+3) must bring memory to exactly 12:
// the probe reaches BANK (needs >= 12). The +2 variant (9 -> 11) must
// NOT reach BANK (probe reports CRUISE) — together they pin the
// recorded count to the true delta at the evidence threshold.
await withServer(async (url) => {
  await post(url, obs({ ts: T0, marketId: 'c3start' })); // pristine anchor
  for (let i = 0; i < 9; i += 1) {
    await driveCycle(url, {
      ts: T0 + 100 + i * 100, marketId: `c3d${i}`,
      cyclesBefore: i, volumeBefore: i * 9.8,
    });
  }
  await post(url, obs({ ts: T0 + 1200, marketId: 'c3jump', cycles: 12, volume: 500 }));
  const r = await post(url, obs({
    ts: T0 + 8200, marketId: 'c3probe', tau: 30, S: 100070, K: 100000,
    cash: 10, volume: 500, cycles: 12,
  }));
  check('C3a. genuine +3 jump in completedCycles -> 12 events, BANK reachable',
    r.status === 200 && r.json?.action === 'HOLD' && /BANK/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});
await withServer(async (url) => {
  await post(url, obs({ ts: T0, marketId: 'c3start' })); // pristine anchor
  for (let i = 0; i < 9; i += 1) {
    await driveCycle(url, {
      ts: T0 + 100 + i * 100, marketId: `c3d${i}`,
      cyclesBefore: i, volumeBefore: i * 9.8,
    });
  }
  await post(url, obs({ ts: T0 + 1200, marketId: 'c3jump', cycles: 11, volume: 500 }));
  const r = await post(url, obs({
    ts: T0 + 8200, marketId: 'c3probe', tau: 30, S: 100070, K: 100000,
    cash: 10, volume: 500, cycles: 11,
  }));
  check('C3b. +2 jump -> 11 events, BANK still locked (delta recorded exactly)',
    r.status === 200 && r.json?.action === 'HOLD'
      && /CRUISE/.test(r.reason) && !/BANK/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (R1) Recovery fireability (item 3 diagnosis): the recovery branch was
// traced end to end after sim2 showed it never firing — no defect; the
// sim's sub-$4.91 cash readings were intra-position snapshots (the
// entry path is not consulted while a position is open) and flat cash
// never approached the trigger. Proof it fires when reached: flat cash
// $4.80 (< $4.91 trigger, >= $2.50 floor), ask 0.93 with depth, strong
// z (38.7 vs the tail-doubled strict gate 6 at tau=50), round-trip
// gate passing at mu=0 (limit ~0.947 vs b_exp 0.99) -> recovery BUY,
// sized 4.80 (cash binds under the buffered formula).
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'r1', tau: 50, cash: 4.80,
    yesBids: [[0.92, 100]], yesAsks: [[0.93, 100]],
  }));
  check('R1. recovery fires: cash 4.80, ask 0.93, strong z -> BUY (recovery)',
    r.status === 200 && r.json?.action === 'BUY' && /recovery/.test(r.reason)
      && typeof r.json?.maxCashUsd === 'number'
      && Math.abs(r.json.maxCashUsd - 4.80) < 1e-9,
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});
  totalFailures += failures;
}

// ===========================================================================
// PARK suite (15 checks)
// ===========================================================================
{
// PARK-and-carry selftests (P1-P12). Boots the shipped v3.4 server
// (./server.mjs) per case.
// Run:  node selftest-park.mjs


let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures += 1;
}

async function withServer(fn) {
  const server = createDecideServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/decide`;
  try { await fn(url); } finally { server.close(); }
}

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, json, reason: res.headers.get('x-decision-reason') || '' };
}

const T0 = 1789900000;
const H = 3600;

function obs({
  ts, marketId = 'm1', tau = 30, K = 100000, S = 101000,
  cash = 12, volume = 991, cycles = 50, position = null,
  yesBids = [[0.96, 100]], yesAsks = [[0.97, 100]],
  noBids = [[0.02, 100]], noAsks = [[0.03, 100]],
} = {}) {
  return {
    schemaVersion: 1,
    timestamp: ts,
    market: { id: marketId, secondsToClose: tau },
    account: { cashUsd: cash, eligibleVolumeUsd: volume, completedCycles: cycles, position },
    rules: {
      maximumBuyCashUsd: 5, targetVolumeUsd: 1000,
      evaluationWindowHours: 24, onePositionAtATime: true, buyFeesIncludedInMaximum: true,
    },
    reference: {
      btcMidUsd: S, openingTargetUsd: K,
      observedAt: ts - 0.6, targetObservedAt: ts - 5,
      targetProvisional: false,
    },
    books: {
      YES: { bids: yesBids, asks: yesAsks, minOrderSize: 5 },
      NO: { bids: noBids, asks: noAsks, minOrderSize: 5 },
    },
  };
}

function pos(marketId, outcome, shares, buyGross) {
  return {
    market_id: marketId, outcome, shares,
    buy_gross_usd: buyGross, buy_fees_usd: 0.06, sell_gross_usd: 0, sell_fees_usd: 0,
  };
}

// Anchor the run clock with a pristine call (cash 10, volume 0, flat),
// 10h before the scenario time. Neutral books (S = K, no edge).
async function anchor(url, scenarioTs) {
  await post(url, obs({
    ts: scenarioTs - 10 * H, marketId: 'anchor', tau: 120,
    S: 100000, K: 100000, cash: 10, volume: 0, cycles: 0,
    yesBids: [[0.50, 100]], yesAsks: [[0.51, 100]],
  }));
}

// Strong-favorite flat call in the park zone (volume 991, cash 12,
// elapsed 10h, remaining 14h). Stateless A (no ticks): z is huge.
function parkSignal(ts, extra = {}) {
  return obs({ ts, marketId: 'mp', tau: 30, ...extra });
}

// P1: park trigger + carry entry at ask 0.97, cap-exact size 4.91.
await withServer(async (url) => {
  const ts = T0 + 10 * H;
  await anchor(url, ts);
  const r = await post(url, parkSignal(ts));
  check('P1. park zone strong favorite ask 0.97 -> park carry BUY, size 4.91',
    r.json?.action === 'BUY' && r.json?.outcome === 'YES'
      && Math.abs(r.json?.maxCashUsd - 4.91) < 1e-9
      && /park carry entry/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// P2: ask 0.98 above carry cap -> HOLD while parked (baseline would take
// the expensive class at tau=45 with bid 0.97 depth: discriminator).
await withServer(async (url) => {
  const ts = T0 + 10 * H;
  await anchor(url, ts);
  const r = await post(url, obs({
    ts, marketId: 'mp', tau: 45,
    yesBids: [[0.97, 100]], yesAsks: [[0.98, 100]],
  }));
  check('P2. park zone ask 0.98 -> HOLD (no expensive-class fallback while parked)',
    r.json?.action === 'HOLD' && /park:/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// P3: carry position is NOT sold by crossing-close priority #1 / ladder.
await withServer(async (url) => {
  const ts = T0 + 10 * H;
  await anchor(url, ts);
  await post(url, parkSignal(ts)); // carry entry, marker set
  const r = await post(url, obs({
    ts: ts + 30, marketId: 'mp', tau: 30, cash: 7.09,
    position: pos('mp', 'YES', 5, 4.85),
    yesBids: [[0.99, 100]], yesAsks: [[0.99, 100]],
  }));
  check('P3. carry position with 0.99 bid in park window -> HOLD (no crossing sell)',
    r.json?.action === 'HOLD' && /park carry/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// P4: carry hard stop still fires on model collapse.
await withServer(async (url) => {
  const ts = T0 + 10 * H;
  await anchor(url, ts);
  await post(url, parkSignal(ts));
  const r = await post(url, obs({
    ts: ts + 30, marketId: 'mp', tau: 30, cash: 7.09, S: 99000,
    position: pos('mp', 'YES', 5, 4.85),
    yesBids: [[0.40, 100]], yesAsks: [[0.41, 100]],
  }));
  check('P4. carry position, model collapse, bid 0.40 >= floor 0.30 -> SELL (hard stop)',
    r.json?.action === 'SELL' && /park carry hard stop/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// P5: final window lifts PARK — the same carry position is then sold by
// the baseline crossing close.
await withServer(async (url) => {
  const ts = T0 + 10 * H;
  await anchor(url, ts);
  await post(url, parkSignal(ts));
  const r = await post(url, obs({
    ts: T0 + 22.5 * H, marketId: 'mp', tau: 30, cash: 7.09,
    position: pos('mp', 'YES', 5, 4.85),
    yesBids: [[0.99, 100]], yesAsks: [[0.99, 100]],
  }));
  check('P5. carry position in final window (1.5h left) -> baseline crossing SELL',
    r.json?.action === 'SELL' && /crossing close/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// P6a: cash below the park floor (10.49) -> baseline path, not park.
// Scenario built so the baseline actually buys: no account cycles
// (pace = SPEND, not BANK), tau 45 (expensive class allowed), bid 0.97
// depth for the expensive gate. Baseline takes the expensive class.
await withServer(async (url) => {
  const ts = T0 + 10 * H;
  await anchor(url, ts);
  const r = await post(url, obs({
    ts, marketId: 'mp', tau: 45, cash: 10.49, cycles: 0,
    yesBids: [[0.97, 100]], yesAsks: [[0.97, 100]],
  }));
  check('P6a. park zone cash 10.49 -> baseline BUY (not park carry)',
    r.json?.action === 'BUY' && !/park carry/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// P6b: cash above the park ceiling (17.51) -> baseline path, not park.
await withServer(async (url) => {
  const ts = T0 + 10 * H;
  await anchor(url, ts);
  const r = await post(url, obs({
    ts, marketId: 'mp', tau: 45, cash: 17.51, cycles: 0,
    yesBids: [[0.97, 100]], yesAsks: [[0.97, 100]],
  }));
  check('P6b. park zone cash 17.51 -> baseline BUY (not park carry)',
    r.json?.action === 'BUY' && !/park carry/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// P7: both completedCycles semantics — park eligibility and re-entry are
// identical whether a carry settlement increments completedCycles or not.
for (const [label, cyclesAfter] of [['sells-only', 50], ['settlements-counted', 51]]) {
  await withServer(async (url) => {
    const ts = T0 + 10 * H;
    await anchor(url, ts);
    await post(url, parkSignal(ts)); // carry entry in market mp
    // Carry settled (win): flat again, volume unchanged, cash restored,
    // completedCycles per the semantics under test. New market, new signal.
    const r = await post(url, obs({
      ts: ts + 400, marketId: 'mp2', tau: 30, cash: 12.09, cycles: cyclesAfter,
    }));
    check(`P7 (${label}). after carry settlement, park re-enters on next signal`,
      r.json?.action === 'BUY' && /park carry entry/.test(r.reason),
      `got ${JSON.stringify(r.json)} (${r.reason})`);
  });
}

// P8: restart mid-carry — process 1 enters a carry; process 2 (fresh
// memory: no marker, no clock anchor, exactly a real restart mid-run)
// receives the position and treats it with baseline logic: the crossing
// close sells it. Failure direction is toward baseline, never toward
// holding an unclassifiable position.
{
  const ts = T0 + 10 * H;
  await withServer(async (url) => {
    await anchor(url, ts);
    const r = await post(url, parkSignal(ts));
    if (r.json?.action !== 'BUY') throw new Error(`P8 setup failed: ${r.reason}`);
  });
  await withServer(async (url) => {
    const r = await post(url, obs({
      ts: ts + 30, marketId: 'mp', tau: 30, cash: 7.09,
      position: pos('mp', 'YES', 5, 4.85),
      yesBids: [[0.99, 100]], yesAsks: [[0.99, 100]],
    }));
    check('P8. unmarked position (restart) in park zone -> baseline crossing SELL',
      r.json?.action === 'SELL' && /crossing close/.test(r.reason),
      `got ${JSON.stringify(r.json)} (${r.reason})`);
  });
}

// P9: deadline interaction — inside the final window AND the last 600 s,
// baseline F7 blocks entries entirely (park already lifted).
await withServer(async (url) => {
  const ts = T0 + 10 * H;
  await anchor(url, ts);
  const r = await post(url, obs({
    ts: T0 + 24 * H - 500, marketId: 'mp', tau: 30,
  }));
  check('P9. flat in final 500s of run -> HOLD (baseline F7 entry block)',
    r.json?.action === 'HOLD' && /entries blocked/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// P10: park is bounded — no signal while parked is a HOLD, and once the
// final window begins the baseline entry path resumes (strong signal at
// 1.9h remaining produces a normal baseline BUY, not a park carry).
await withServer(async (url) => {
  const ts = T0 + 10 * H;
  await anchor(url, ts);
  const r1 = await post(url, obs({
    ts, marketId: 'mp', tau: 30, S: 100000, // no edge: z ~ 0
    yesBids: [[0.50, 100]], yesAsks: [[0.51, 100]],
    noBids: [[0.49, 100]], noAsks: [[0.50, 100]],
  }));
  const r2 = await post(url, obs({ ts: T0 + 22.1 * H, marketId: 'mp2', tau: 30 }));
  check('P10a. parked, no signal -> HOLD',
    r1.json?.action === 'HOLD' && /park:/.test(r1.reason),
    `got ${JSON.stringify(r1.json)} (${r1.reason})`);
  check('P10b. final window, strong signal -> baseline BUY (park lifted, no stall)',
    r2.json?.action === 'BUY' && !/park carry/.test(r2.reason),
    `got ${JSON.stringify(r2.json)} (${r2.reason})`);
});

// Drive 62 account cycle events (50 in one batch + 12 recent) at a
// non-park volume, so pace at the lift call reads BANK (rho >> 2.0,
// memCycles 62, recent 3h rate high). Neutral books: no entries.
async function driveBankPace(url) {
  await post(url, obs({
    ts: T0 + 20 * H, marketId: 'drv', tau: 120, S: 100000, K: 100000,
    volume: 500, cycles: 50, yesBids: [[0.50, 100]], yesAsks: [[0.51, 100]],
  }));
  for (let c = 51; c <= 62; c += 1) {
    await post(url, obs({
      ts: T0 + 21 * H, marketId: 'drv', tau: 120, S: 100000, K: 100000,
      volume: 500, cycles: c, yesBids: [[0.50, 100]], yesAsks: [[0.51, 100]],
    }));
  }
}
const liftCall = (url) => post(url, obs({
  ts: T0 + 22.1 * H, marketId: 'mp', tau: 45, cash: 12, cycles: 62,
  yesBids: [[0.97, 100]], yesAsks: [[0.97, 100]],
}));

// P11 (audit A26): run parked earlier; at the final window the pace
// reads BANK (as it would if carry settlements inflated completedCycles).
// Raw baseline would ban the expensive class and gate this 0.97 entry at
// mu=0 -> HOLD -> lost crossing. The park-scoped neutralization
// (BANK -> CRUISE for the entry) must produce a BUY.
await withServer(async (url) => {
  const ts = T0 + 10 * H;
  await anchor(url, ts);
  const entry = await post(url, parkSignal(ts, { cycles: 0 }));
  if (entry.json?.action !== 'BUY') throw new Error(`P11 setup failed: ${entry.reason}`);
  await driveBankPace(url);
  const r = await liftCall(url);
  check('P11. parked run, phantom-BANK pace in final window -> neutralized entry BUY',
    r.json?.action === 'BUY' && !/park carry/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// P12 (control): a run that NEVER parked, same BANK pace at the lift
// call, must keep pure baseline behavior (BANK bans the entry -> HOLD).
// Proves the neutralization is scoped to parked runs only.
await withServer(async (url) => {
  const ts = T0 + 10 * H;
  await anchor(url, ts);
  await driveBankPace(url);
  const r = await liftCall(url);
  check('P12. never-parked run, BANK pace in final window -> baseline HOLD (no neutralization)',
    r.json?.action === 'HOLD' && /banned in BANK/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});
  totalFailures += failures;
}

console.log(totalFailures === 0 ? '\nALL TESTS PASSED (39 baseline + 15 PARK)' : `\n${totalFailures} TEST(S) FAILED`);
process.exit(totalFailures === 0 ? 0 : 1);
