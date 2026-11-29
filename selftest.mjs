// Selftest v3.1: boots the real server on an ephemeral port and sends
// observations in the EXACT official schema (market / account / rules /
// reference / books with L2 [[price, size], ...] arrays) through HTTP.
// A fresh server per case keeps the in-process memory isolated.
// Run:  node selftest.mjs

import { readFile } from 'node:fs/promises';
import { createDecideServer } from './server.mjs';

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

// Observation factory in the exact sample format.
function obs({
  ts, marketId = 'm1', tau = 30, K = 100000, S = 101000,
  cash = 10, volume = 0, cycles = 0, position = null,
  refAge = 0.6, targetAge = 5, provisional = false,
  yesBids = [[0.96, 100]], yesAsks = [[0.97, 100]],
  noBids = [[0.02, 100]], noAsks = [[0.03, 100]],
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

// Drive one full cycle in a market (position open -> null) so memory
// records a completed cycle event. Inert prices (S = K) throughout.
async function driveCycle(url, { ts, marketId, volumeAfter = 0, cyclesAfter = 0 }) {
  await post(url, obs({
    ts, marketId, tau: 120, S: 100000, K: 100000,
    position: pos(marketId, 'YES', 5, 4.85),
    yesBids: [[0.50, 100]], yesAsks: [[0.51, 100]],
  }));
  await post(url, obs({
    ts: ts + 50, marketId, tau: 120, S: 100000, K: 100000,
    volume: volumeAfter, cycles: cyclesAfter,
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
// BUY YES with maxCashUsd = 5 shares at the limit ask (<= $5).
await withServer(async (url) => {
  const C = T0 + 300; // market close time
  for (let tau = 55; tau >= 32.5; tau -= 2.5) {
    await post(url, obs({ ts: C - tau, marketId: 'm2', tau, S: 101000, K: 100000 }));
  }
  const r = await post(url, obs({ ts: C - 30, marketId: 'm2', tau: 30, S: 101000, K: 100000 }));
  check('2. strong favorite tau=30 with memory A -> BUY YES, 5-share size <= 5',
    r.status === 200 && r.json?.action === 'BUY' && r.json?.outcome === 'YES'
      && typeof r.json?.maxCashUsd === 'number' && r.json.maxCashUsd >= 4.5 && r.json.maxCashUsd <= 5,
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
      volumeAfter: (i + 1) * 9.8, cyclesAfter: i + 1,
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

// (N1) F1 sizing: ask 0.98, tau=50, strong z, bid 0.97 depth 100 -> BUY
// via the expensive class with maxCashUsd exactly 4.96 (ceil of $4.9559;
// floor rounding in v3 gave $4.95, which buys only 4.994 shares).
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'n1', tau: 50, S: 101000, K: 100000,
    yesBids: [[0.97, 100]], yesAsks: [[0.98, 100]],
  }));
  check('N1. ask 0.98 -> BUY, maxCashUsd = 4.96 (ceil sizing)',
    r.status === 200 && r.json?.action === 'BUY' && r.json?.outcome === 'YES'
      && typeof r.json?.maxCashUsd === 'number'
      && r.json.maxCashUsd >= 4.9559 && r.json.maxCashUsd <= 5
      && Math.abs(r.json.maxCashUsd - 4.96) < 1e-9,
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (N2) F2 drought pace: 6 cycles complete early; the clock then jumps
// +2h with NO new cycles while the account claims 30 lifetime cycles.
// v3's fallback (last hour empty -> account lifetime average) read this
// as rho ~ 4 -> BANK. The min(lifetime, 3h) memory rate must NOT bank:
// probe decision (z 4.17 < strict 5) reports mode SPEND.
await withServer(async (url) => {
  await post(url, obs({ ts: T0, marketId: 'dstart' })); // pristine anchor
  for (let i = 0; i < 6; i += 1) {
    await driveCycle(url, { ts: T0 + 100 + i * 120, marketId: `d${i}` });
  }
  const r = await post(url, obs({
    ts: T0 + 7860, marketId: 'dprobe', tau: 30, S: 100070, K: 100000,
    cash: 10, volume: 294, cycles: 30,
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
      volumeAfter: (i + 1) * 9.8, cyclesAfter: i + 1,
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

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
