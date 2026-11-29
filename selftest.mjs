// Selftest v3: boots the real server on an ephemeral port and sends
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

// (5) Position open in the same market, bid 0.99 at tau=30 -> SELL (ladder).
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
// at bid 0.96 (projected 1000.70) with plenty of time left -> HOLD (demand
// the ladder price on the crossing cycle, do not dump it cheap).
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

// (8) minOrderSize: cash $4.50 cannot afford 5 shares at ask 0.97
// (5-share cost ~ $4.91) -> HOLD.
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

// (12) Stop-loss pair. tau=30, S only $14 above K: stateless sigma_comb
// ~ 16.77, z ~ 0.83, p_hold ~ 0.80 (< 0.85, hard stop armed, p - 0.08 ~ 0.72).
// (12a) bid 0.75 within p - 0.08 -> SELL. (12b) bid 0.60 far below -> HOLD.
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'm12a', tau: 30, S: 100014, cash: 5, volume: 100,
    position: pos('m12a', 'YES', 5, 4.85),
    yesBids: [[0.75, 100]], yesAsks: [[0.76, 100]],
  }));
  check('12a. hard stop, bid 0.75 >= p-0.08 -> SELL',
    r.status === 200 && r.json?.action === 'SELL' && /hard stop/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'm12b', tau: 30, S: 100014, cash: 5, volume: 100,
    position: pos('m12b', 'YES', 5, 4.85),
    yesBids: [[0.60, 100]], yesAsks: [[0.61, 100]],
  }));
  check('12b. hard stop armed, bid 0.60 < p-0.08 -> HOLD (no dump)',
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

// (15) BANK-mode harvest: build 30 completed cycles in memory over an hour
// (position open -> null per market) so pace rho is safely above the BANK
// line; then a tau=24 setup at ask 0.962 fails the round-trip gate priced
// against b_exp 0.98 (mu = 0) but passes the 180/tau harvest z gate and the
// settlement-EV margin -> BUY flagged harvest.
await withServer(async (url) => {
  for (let i = 0; i < 30; i += 1) {
    const mid = `h${i}`;
    await post(url, obs({
      ts: T0 + i * 110, marketId: mid, tau: 120, S: 100000, K: 100000,
      position: pos(mid, 'YES', 5, 4.85),
      yesBids: [[0.50, 100]], yesAsks: [[0.51, 100]],
    }));
    await post(url, obs({
      ts: T0 + i * 110 + 50, marketId: mid, tau: 120, S: 100000, K: 100000,
      yesBids: [[0.50, 100]], yesAsks: [[0.51, 100]],
    }));
  }
  const r = await post(url, obs({
    ts: T0 + 3600, marketId: 'hfinal', tau: 24, S: 100150, K: 100000,
    cash: 10, volume: 294, cycles: 30,
    yesBids: [[0.96, 100]], yesAsks: [[0.962, 100]],
  }));
  check('15. BANK surplus harvest -> BUY (harvest)',
    r.status === 200 && r.json?.action === 'BUY' && /harvest/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

// (16) Recovery rebuild: cash $4.70 (< $4.96) but 5 shares affordable at
// ask 0.90 (cost ~ $4.58) with a strong signal and EV margin -> BUY.
await withServer(async (url) => {
  const r = await post(url, obs({
    ts: T0, marketId: 'm16', tau: 30, cash: 4.70,
    yesBids: [[0.90, 100]], yesAsks: [[0.90, 100]],
  }));
  check('16. recovery rebuild at ask 0.90, cash 4.70 -> BUY (recovery)',
    r.status === 200 && r.json?.action === 'BUY' && /recovery/.test(r.reason),
    `got ${JSON.stringify(r.json)} (${r.reason})`);
});

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
