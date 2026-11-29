// Selftest: boots the real server on an ephemeral port and sends sample
// requests through actual HTTP, asserting the returned action.
// Run:  node selftest.mjs

import { createDecideServer } from './server.mjs';

const server = createDecideServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const url = `http://127.0.0.1:${port}/decide`;

async function post(body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, json, reason: res.headers.get('x-decision-reason') };
}

let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures += 1;
}

// Strong-signal base market: spot $1,000 above the open, 30s left.
// Model z is huge (~83), favorite ask 0.97 passes EV after fees.
const strong = {
  secondsRemaining: 30,
  openPrice: 100000,
  spotPrice: 101000,
  yesBid: 0.96,
  yesAsk: 0.97,
  cash: 10,
  totalVolume: 0,
};

// (1) Late window, strong signal, tight favorite ask -> BUY YES
{
  const r = await post(strong);
  check('1. strong signal tau=30 -> BUY YES',
    r.status === 200 && r.json?.action === 'BUY' && r.json?.outcome === 'YES' && r.json?.maxCashUsd === 5,
    `got ${JSON.stringify(r.json)} (${r.reason})`);
}

// (2) Same prices but tau=200, outside the entry window -> HOLD
{
  const r = await post({ ...strong, secondsRemaining: 200 });
  check('2. tau=200 outside window -> HOLD',
    r.status === 200 && r.json?.action === 'HOLD',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
}

// (3) Favorite ask 0.995 exceeds every tier's cap (max 0.99) -> HOLD
{
  const r = await post({ ...strong, yesBid: 0.99, yesAsk: 0.995 });
  check('3. fav ask 0.995 -> HOLD',
    r.status === 200 && r.json?.action === 'HOLD',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
}

// (4) Holding YES, bid 0.99 >= 0.985 -> SELL
{
  const r = await post({
    ...strong, yesBid: 0.99, yesAsk: 0.999,
    position: { outcome: 'YES', shares: 5 },
  });
  check('4. holding YES bid 0.99 -> SELL',
    r.status === 200 && r.json?.action === 'SELL',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
}

// (5) Holding YES, model still strong, bid 0.90, tau=30 -> HOLD
// (no exit rule fires: bid < 0.985, model strong, tau too early for salvage)
{
  const r = await post({
    ...strong, yesBid: 0.90, yesAsk: 0.91,
    position: { outcome: 'YES', shares: 5 },
  });
  check('5. holding YES bid 0.90 strong model -> HOLD',
    r.status === 200 && r.json?.action === 'HOLD',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
}

// (6) Endgame: totalVolume 995 (R=5), flat, strong signal -> BUY capped at 0.6*R = 3.00
{
  const r = await post({ ...strong, totalVolume: 995 });
  check('6. endgame R=5 -> BUY maxCashUsd <= 3.00',
    r.status === 200 && r.json?.action === 'BUY' && typeof r.json?.maxCashUsd === 'number' && r.json.maxCashUsd <= 3.0 && r.json.maxCashUsd > 0,
    `got ${JSON.stringify(r.json)} (${r.reason})`);
}

// (7) Malformed / empty body -> HTTP 200 + HOLD
{
  const r = await post('');
  check('7. empty body -> 200 HOLD',
    r.status === 200 && r.json?.action === 'HOLD',
    `got status ${r.status} ${JSON.stringify(r.json)} (${r.reason})`);
}

// (8) Holding YES, tau=8, bid 0.94 -> SELL (salvage close: settlement scores
// $0 volume, closing banks the cycle). Model is strong, so this is not the
// stop-loss firing.
{
  const r = await post({
    ...strong, secondsRemaining: 8, yesBid: 0.94, yesAsk: 0.95,
    totalVolume: 500,
    position: { outcome: 'YES', shares: 5 },
  });
  check('8. holding YES tau=8 bid 0.94 -> SELL (salvage)',
    r.status === 200 && r.json?.action === 'SELL',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
}

// (9) Holding YES, tau=8, bid 0.80, model still strong -> HOLD
// (below the 0.93 salvage floor; tau=8 is too early for the 0.50 last-seconds
// floor; not a stop-loss because model p for YES is still high)
{
  const r = await post({
    ...strong, secondsRemaining: 8, yesBid: 0.80, yesAsk: 0.81,
    totalVolume: 500,
    position: { outcome: 'YES', shares: 5 },
  });
  check('9. holding YES tau=8 bid 0.80 strong model -> HOLD',
    r.status === 200 && r.json?.action === 'HOLD',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
}

// (10) Holding YES, bid 0.96, totalVolume 996, 5 shares -> sell notional 4.80
// crosses $1,000 -> SELL (crossing close at bid >= 0.95, below the normal
// 0.985 trigger)
{
  const r = await post({
    ...strong, yesBid: 0.96, yesAsk: 0.97,
    totalVolume: 996,
    position: { outcome: 'YES', shares: 5 },
  });
  check('10. holding YES bid 0.96 crossing volume -> SELL',
    r.status === 200 && r.json?.action === 'SELL',
    `got ${JSON.stringify(r.json)} (${r.reason})`);
}

server.close();
console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
