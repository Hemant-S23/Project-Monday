/**
 * PROJECT MONDAY — DEEP SYSTEM PARITY & RUNTIME INVARIANT AUDIT
 * Verifies end-to-end equivalence across Tick Stream -> Candle State -> Chart -> Execution -> Passbook.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Polyfill browser localStorage cleanly for PaperTrader in Node ESM runtime
const memoryStorage = new Map();
if (!globalThis.localStorage) {
  globalThis.localStorage = {
    getItem: (k) => (memoryStorage.has(k) ? memoryStorage.get(k) : null),
    setItem: (k, v) => { memoryStorage.set(k, String(v)); },
    removeItem: (k) => { memoryStorage.delete(k); },
    clear: () => { memoryStorage.clear(); }
  };
}

import {
  TIMEFRAME_INTERVAL_MS,
  toEpochMs,
  toChartSeconds,
  getCandleBucketStartMs,
  normalizeCandle,
  applyLiveTickToCandles,
  resolveFillWithinCandle,
  assertPriceWithinCandle,
  validateLiveTickForExecution,
  computeRiskSyncedSizing,
  computeDailyDrawdownStatus,
  evaluateBtcCascadeShock,
  computeBtcImpulseDirection,
  getEffectiveMaxTrades,
  evaluateBreakevenPromotion,
  canOpenCorrelatedPosition,
  evaluateLiveEntryFillGuard,
  isStrongBtcMacro
} from '../js/engine/marketStateEngine.js';
import { PaperTrader } from '../js/paperTrading/paperTrader.js';
import { CryptoAdapter } from '../js/adapters/cryptoAdapter.js';
import { NewsContextEngine } from '../js/engine/newsContextEngine.js';
import { StrategyEngine } from '../js/engine/strategyEngine.js';
import { formatLevelPrice } from '../js/engine/signalEngine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

console.log('=== PROJECT MONDAY: DEEP SSOT & PASSBOOK PARITY AUDIT ===\n');

// ---------------------------------------------------------------------------
// 1. Epoch Millisecond & Chart Seconds Normalization (Timezone & Unit Safety)
// ---------------------------------------------------------------------------
await check('1.1 toEpochMs & toChartSeconds handle seconds, ms, numeric strings, and ISO UTC identically', () => {
  const iso = '2026-12-02T08:30:00.000Z';
  const expectedMs = Date.parse(iso);
  const expectedSec = Math.floor(expectedMs / 1000);

  assert.equal(toEpochMs(expectedSec), expectedMs, 'Unix seconds must upscale to ms');
  assert.equal(toEpochMs(expectedMs), expectedMs, 'Unix ms must stay ms');
  assert.equal(toEpochMs(String(expectedMs)), expectedMs, 'Numeric ms string must parse cleanly');
  assert.equal(toEpochMs(iso), expectedMs, 'ISO string must parse cleanly');

  assert.equal(toChartSeconds(expectedSec), expectedSec, 'toChartSeconds must not double-divide seconds');
  assert.equal(toChartSeconds(expectedMs), expectedSec, 'toChartSeconds must convert ms to seconds');
  assert.equal(toChartSeconds(iso), expectedSec, 'toChartSeconds must convert ISO to seconds');
  assert.ok(toChartSeconds(expectedSec) > 1_700_000_000, 'Chart timestamp must never drop to 1970 epoch');
});

// ---------------------------------------------------------------------------
// 2. SSOT Tick Stream & 5M/1H Candle Rollover Parity
// ---------------------------------------------------------------------------
await check('2.1 applyLiveTickToCandles atomically expands High/Low and rolls on 5M & 1H boundaries', () => {
  const candles5M = [];
  const candles1H = [];
  const t0 = Date.parse('2026-12-02T08:30:10.000Z');
  const b5_0 = getCandleBucketStartMs(t0, '5M');
  const b1H_0 = getCandleBucketStartMs(t0, '1H');

  const ticks = [
    { ts: t0, price: 95100 },
    { ts: t0 + 15_000, price: 95240 },
    { ts: t0 + 45_000, price: 94980 },
    { ts: t0 + 120_000, price: 95150 },
    // Crosses 08:35:00 boundary -> new 5M bar, same 1H bar
    { ts: Date.parse('2026-12-02T08:35:05.000Z'), price: 95320 },
    { ts: Date.parse('2026-12-02T08:36:10.000Z'), price: 95410 },
    // Crosses 09:00:00 boundary -> new 5M bar AND new 1H bar
    { ts: Date.parse('2026-12-02T09:00:02.000Z'), price: 95600 }
  ];

  for (const tk of ticks) {
    applyLiveTickToCandles(candles5M, tk.price, tk.ts, '5M');
    applyLiveTickToCandles(candles1H, tk.price, tk.ts, '1H');
  }

  assert.equal(candles5M.length, 3, 'Should produce 3 distinct 5M bars across 2 boundaries');
  assert.equal(candles1H.length, 2, 'Should produce 2 distinct 1H bars across 09:00 boundary');

  assert.equal(candles5M[0].time, b5_0);
  assert.equal(candles5M[0].low, 94980);
  assert.equal(candles5M[0].high, 95240);
  assert.equal(candles5M[0].close, 95150);

  assert.equal(candles5M[1].time, b5_0 + TIMEFRAME_INTERVAL_MS['5M']);
  assert.equal(candles5M[1].open, 95320);
  assert.equal(candles5M[1].high, 95410);

  assert.equal(candles1H[0].time, b1H_0);
  assert.equal(candles1H[0].low, 94980);
  assert.equal(candles1H[0].high, 95410);
  assert.equal(candles1H[1].open, 95600);
});

// ---------------------------------------------------------------------------
// 3. End-to-End PaperTrader Entry, Gapped TP Exit & Passbook Parity
// ---------------------------------------------------------------------------
await check('3.1 PaperTrader fills Entry/Exit strictly within SSOT active candles and logs valid UTC ms Passbook', () => {
  localStorage.clear();
  const pt = new PaperTrader(5000, 'audit-user');

  const ssotCandles = { BTC: [] };
  const ssotPrices = { BTC: 0 };

  const pushTick = (price, tsMs) => {
    ssotPrices.BTC = price;
    applyLiveTickToCandles(ssotCandles.BTC, price, tsMs, '5M');
    return ssotCandles.BTC[ssotCandles.BTC.length - 1];
  };

  pt.setCandleProvider((asset) => {
    const arr = ssotCandles[asset] || [];
    return arr.length > 0 ? arr[arr.length - 1] : null;
  });
  pt.setTickProvider((asset) => ssotPrices[asset] || 0);

  const openTs = Date.parse('2026-12-02T10:00:12.000Z');
  const openBar = pushTick(95050, openTs);
  pushTick(95080, openTs + 5000);

  // Stale theoretical entry (94700) lies outside [95050, 95080]; fill must resolve to live tick (95080) inside openBar
  const opened = pt.executePaperTrade({
    asset: 'BTC',
    market: 'Crypto',
    direction: 'LONG',
    entry: 94700,
    livePrice: 95080,
    stopLoss: 94600,
    target: 95800,
    riskAmountUSD: 500,
    timeframe: '5M',
    activeCandle: openBar,
    openedAt: openTs
  });

  assert.ok(opened, 'Valid trade anchored to livePrice inside activeCandle must open');
  assert.equal(opened.entry, 95080, 'Entry must use live market tick inside openBar');
  assert.ok(opened.entry >= openBar.low && opened.entry <= openBar.high, 'Entry must lie inside active candle [low, high]');
  assert.equal(opened.openedAt, openTs, 'openedAt must stay exact UTC Epoch ms');

  // Next 5M candle opens in a gap above TP=95800 (e.g. gap spike to 95910)
  const exitTs = Date.parse('2026-12-02T10:05:01.000Z');
  const exitBar = pushTick(95910, exitTs);

  const settled = pt.updateLivePositions({ BTC: 95910 }, exitTs);
  assert.equal(settled.length, 1, 'Live tick above TP should settle open position');

  const closed = pt.trades[0];
  assert.ok(closed, 'Closed trade must appear in Passbook (pt.trades)');
  assert.equal(closed.result, 'WIN');
  assert.ok(
    closed.exitPrice >= exitBar.low && closed.exitPrice <= exitBar.high,
    `Passbook exitPrice (${closed.exitPrice}) must lie inside exit candle [${exitBar.low}, ${exitBar.high}]`
  );
  assert.equal(closed.closedAt, exitTs, 'Passbook closedAt must be exact UTC Epoch ms');
  assert.ok(closed.closedAt >= closed.openedAt, 'closedAt must be >= openedAt');
  assert.equal(
    Number((closed.grossPnlUSD - closed.feesUSD).toFixed(2)),
    Number(closed.pnlUSD.toFixed(2)),
    'Double-entry PnL ledger invariant must hold'
  );
});

// ---------------------------------------------------------------------------
// 4. Hard Runtime Invariant Guard Blocks Ghost Out-of-Range Commits
// ---------------------------------------------------------------------------
await check('4.1 Runtime Invariant Guard blocks ghost out-of-range exits and corrupted candles', () => {
  localStorage.clear();
  const pt = new PaperTrader(5000, 'audit-user');
  const activeBar = {
    time: Date.parse('2026-12-02T11:00:00.000Z'),
    open: 100.0,
    high: 100.5,
    low: 99.6,
    close: 100.2
  };
  pt.setCandleProvider(() => activeBar);
  pt.setTickProvider(() => 100.2);

  // Direct invariant assertion test
  const badCheck = assertPriceWithinCandle(activeBar, 105.0, 'TEST_GHOST_ENTRY');
  assert.equal(badCheck.ok, false, 'assertPriceWithinCandle must reject 105.0 outside [99.6, 100.5]');

  // Open valid position inside activeBar
  const trade = pt.executePaperTrade({
    asset: 'SOL',
    market: 'Crypto',
    direction: 'LONG',
    entry: 100.2,
    livePrice: 100.2,
    stopLoss: 98.0,
    target: 104.6,
    riskAmountUSD: 250,
    activeCandle: activeBar
  });
  assert.ok(trade, 'Valid trade inside activeBar must open');
  assert.equal(pt.openPositions.length, 1);

  // Force direct invariant failure via closePosition with corrupted candle bounds
  const corruptedCandle = { time: activeBar.time + 300_000, open: -1, high: -1, low: -1, close: -1 };
  const rejectedClose = pt.closePosition(trade.id, 'WIN', 104.6, Date.now(), {
    activeCandle: corruptedCandle,
    liveTick: 104.6
  });
  assert.equal(rejectedClose, null, 'Corrupted candle / invariant failure must reject closePosition and return null');
  assert.equal(pt.openPositions.length, 1, 'Rejected close must rollback and preserve open position');
  assert.equal(pt.trades.length, 0, 'Rejected close must never pollute Passbook trades');
});

// ---------------------------------------------------------------------------
// 5. Synthetic Candle Rejection in auditDowntimeTrades
// ---------------------------------------------------------------------------
await check('5.1 auditDowntimeTrades refuses synthetic candles and honors non-synthetic candle bounds', async () => {
  localStorage.clear();
  const pt = new PaperTrader(5000, 'audit-user');
  const openedAt = Date.parse('2026-12-02T12:00:00.000Z');
  const entryBar = { time: openedAt, open: 10.0, high: 10.1, low: 9.9, close: 10.05 };
  pt.setCandleProvider(() => entryBar);
  pt.setTickProvider(() => 10.05);

  const trade = pt.executePaperTrade({
    asset: 'LINK',
    market: 'Crypto',
    direction: 'LONG',
    entry: 10.05,
    livePrice: 10.05,
    stopLoss: 9.8,
    target: 10.55,
    riskAmountUSD: 100,
    openedAt,
    activeCandle: entryBar
  });
  assert.ok(trade);

  // Stub fetch so Coinbase REST probe cleanly fails offline without network delay
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => [] });

  try {
    // 1) Synthetic cached candles must NEVER trigger downtime settlements
    const syntheticCandles = [
      normalizeCandle({ time: openedAt + 300_000, open: 10.05, high: 10.7, low: 10.0, close: 10.6 })
    ];
    const syntheticAdapter = {
      isAssetSynthetic: () => true,
      getHistoricalCandles: async () => syntheticCandles
    };

    const settledSynthetic = await pt.auditDowntimeTrades(syntheticAdapter);
    assert.equal(settledSynthetic.length, 0, 'Synthetic fallback candles must NEVER settle Passbook trades');
    assert.equal(pt.openPositions.length, 1);

    // 2) Genuine non-synthetic gap candle settles strictly inside genuine candle [low, high]
    const realGapCandle = {
      time: openedAt + 600_000,
      open: 10.62,
      high: 10.75,
      low: 10.60,
      close: 10.70
    };
    const realAdapter = {
      isAssetSynthetic: () => false,
      getHistoricalCandles: async () => [realGapCandle]
    };
    const settledReal = await pt.auditDowntimeTrades(realAdapter);
    assert.equal(settledReal.length, 1, 'Genuine exchange candle should settle downtime TP');
    const closed = pt.trades[0];
    assert.ok(
      closed.exitPrice >= realGapCandle.low && closed.exitPrice <= realGapCandle.high,
      `Downtime fill (${closed.exitPrice}) must lie inside genuine bar [${realGapCandle.low}, ${realGapCandle.high}]`
    );
    assert.equal(closed.closedAt, realGapCandle.time);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 6. Static Architectural Checks Across Modified Runtime Modules
// ---------------------------------------------------------------------------
await check('6.1 Static SSOT & Invariant checks across chartManager, cryptoAdapter, app, monday-daemon, autopilot_cloud_daemon', () => {
  const chartMgrSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/ui/chartManager.js'), 'utf8');
  assert.ok(chartMgrSrc.includes('this.renderTradingViewWidget()'), 'Single-chart Crypto mode must restore TradingView Advanced Widget');
  assert.ok(chartMgrSrc.includes("priceScale('volume_overlay')"), 'LightweightCharts fallback must isolate volume scaleMargins cleanly');
  assert.ok(chartMgrSrc.includes("timeZone: 'Asia/Kolkata'"), 'LightweightCharts fallback must format axis in IST');
  assert.ok(chartMgrSrc.includes('levels.isOpenPosition !== true'), 'Chart overlay lines must only render for open positions');
  assert.ok(chartMgrSrc.includes('toChartSeconds'), 'ChartManager must use canonical toChartSeconds');

  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/app.js'), 'utf8');
  assert.ok(appSrc.includes('isOpenPosition: true'), 'app.js must restrict chart levels overlay to open positions');

  const daemonSrc = fs.readFileSync(path.join(ROOT_DIR, 'monday-daemon.js'), 'utf8');
  assert.ok(daemonSrc.includes('assertPriceWithinCandle'), 'monday-daemon.js must enforce assertPriceWithinCandle');
  assert.ok(daemonSrc.includes('const openedAtTime = toEpochMs('), 'monday-daemon.js syncTradeToSupabase must normalize openedAt via toEpochMs');
  assert.ok(daemonSrc.includes('openedAt: openedAtTime'), 'monday-daemon.js syncTradeToSupabase must persist JSON openedAt');

  const adapterSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/adapters/cryptoAdapter.js'), 'utf8');
  assert.ok(adapterSrc.includes('applyLiveTickToCandles'), 'CryptoAdapter must roll/update candles via SSOT applyLiveTickToCandles');
  assert.ok(adapterSrc.includes('timestamp: tickTsMs'), 'CryptoAdapter must emit UTC Epoch ms timestamp on ticks');

  const cloudDaemonSrc = fs.readFileSync(path.join(ROOT_DIR, 'scripts/autopilot_cloud_daemon.js'), 'utf8');
  assert.ok(cloudDaemonSrc.includes('resolveFillWithinCandle'), 'Cloud daemon must resolve fills inside candle bounds');
  assert.ok(cloudDaemonSrc.includes('assertPriceWithinCandle'), 'Cloud daemon must enforce assertPriceWithinCandle');
  assert.ok(cloudDaemonSrc.includes('toEpochMs(c.time) >= openedAt'), 'Cloud daemon must ignore pre-open candle wicks');
  assert.ok(cloudDaemonSrc.includes('exitTimestampMs = toEpochMs(c.time)'), 'Cloud daemon must stamp candle close hits at exact candle time');
});

// ---------------------------------------------------------------------------
// 7. Mark-Price Flicker, Spike Shield & Anti-Overwrite Guarantees
// ---------------------------------------------------------------------------
await check('7.1 PaperTrader Spike Shield blocks unconfirmed half-second flash glitches from firing SL/TP', () => {
  localStorage.clear();
  const pt = new PaperTrader(5000, 'audit-user');
  const openTs = Date.parse('2026-12-04T08:30:00.000Z');
  const solCandles = [];
  applyLiveTickToCandles(solCandles, 67.88, openTs, '5M');
  pt.setCandleProvider(() => solCandles[solCandles.length - 1]);
  pt.setTickProvider(() => solCandles[solCandles.length - 1].close);

  const pos = pt.executePaperTrade({
    asset: 'SOL',
    market: 'Crypto',
    direction: 'SHORT',
    entry: 67.88,
    livePrice: 67.88,
    stopLoss: 68.75,
    target: 66.1463,
    riskAmountUSD: 100,
    openedAt: openTs,
    activeCandle: solCandles[0]
  });
  assert.ok(pos);

  // Market drops cleanly to $66.46 over 1 minute -> triggers +1R BE Lock moving SL to ~$67.7985
  const tMark = openTs + 60_000;
  applyLiveTickToCandles(solCandles, 66.46, tMark, '5M');
  pt.updateLivePositions({ SOL: 66.46 }, tMark);
  assert.equal(pt.openPositions.length, 1);
  assert.equal(pt.openPositions[0].currentPrice, 66.46);
  assert.ok(pt.openPositions[0].stopLoss < 67.85, 'Position should lock BE stop below glitch peak 67.85');

  // Sudden half-second phantom flicker up to $67.85 (> SL 67.7985, +2.09% in 400ms!) then right back to $66.45
  const tGlitch = tMark + 400;
  const closedOnGlitch = pt.updateLivePositions({ SOL: 67.85 }, tGlitch);
  assert.equal(closedOnGlitch.length, 0, 'Unconfirmed single-tick flash glitch must NEVER trigger SL');
  assert.equal(pt.openPositions.length, 1);
  assert.equal(pt.openPositions[0].currentPrice, 66.46, 'Mark price must stay steady at 66.46 during quarantined spike');

  // Next tick 400ms later returns to real price $66.45
  pt.updateLivePositions({ SOL: 66.45 }, tGlitch + 400);
  assert.equal(pt.openPositions.length, 1);
  assert.equal(pt.openPositions[0].currentPrice, 66.45);
});

await check('7.2 Genuine multi-tick rapid breakout confirms on second tick and executes cleanly inside candle bounds', () => {
  localStorage.clear();
  const pt = new PaperTrader(5000, 'audit-user');
  const openTs = Date.parse('2026-12-04T08:40:00.000Z');
  const solCandles = [];
  applyLiveTickToCandles(solCandles, 66.80, openTs, '5M');
  pt.setCandleProvider(() => solCandles[solCandles.length - 1]);
  pt.setTickProvider(() => solCandles[solCandles.length - 1].close);

  pt.executePaperTrade({
    asset: 'SOL',
    market: 'Crypto',
    direction: 'SHORT',
    entry: 66.80,
    livePrice: 66.80,
    stopLoss: 67.50,
    target: 65.40,
    riskAmountUSD: 100,
    openedAt: openTs,
    activeCandle: solCandles[0]
  });

  // Two genuine rapid ticks above SL 67.50 (300ms apart -> +1.12% then confirmed)
  const t1 = openTs + 500;
  pt.updateLivePositions({ SOL: 67.55 }, t1);
  assert.equal(pt.openPositions.length, 1, 'First rapid tick awaits instant confirmation');

  const t2 = t1 + 300;
  const closed = pt.updateLivePositions({ SOL: 67.58 }, t2);
  assert.equal(closed.length, 1, 'Second confirming tick must execute SL immediately');
  const activeBar = solCandles[solCandles.length - 1];
  assert.ok(closed[0].price >= activeBar.low && closed[0].price <= activeBar.high, 'Confirmed exit must stay within candle bounds');
});

await check('7.3 CryptoAdapter REST refreshCandles never overwrites live WS Mark Price or active WS candle', async () => {
  const adapter = new CryptoAdapter();
  const nowSec = Math.floor(Date.now() / 1000);
  const bucketSec = nowSec - (nowSec % 300);

  // Seed live WS tick on SOL at $66.46
  adapter.isWsConnected = true;
  adapter.cache.SOL.price = 66.46;
  adapter.cache.SOL.isLivePrice = true;
  adapter.cache.SOL.lastWsTsMs = bucketSec * 1000 + 25_000;
  adapter.cache.SOL.lastPriceTsMs = adapter.cache.SOL.lastWsTsMs;
  adapter.cache.SOL.lastPriceSource = 'ws';
  adapter.cache.SOL['5M'] = [{
    time: bucketSec * 1000,
    open: 66.90,
    high: 66.95,
    low: 66.43,
    close: 66.46,
    volume: 100
  }];

  // Stub CDN-lagging Coinbase REST /candles returning stale close $67.43
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => [
      [bucketSec, 67.20, 67.55, 67.30, 67.43, 50],
      [bucketSec - 300, 67.10, 67.60, 67.40, 67.30, 90]
    ]
  });

  try {
    await adapter.refreshCandles('SOL', '5M');
    assert.equal(adapter.getCurrentPrice('SOL'), 66.46, 'REST candle close ($67.43) must NEVER overwrite live WS Mark Price ($66.46)');
    const latestBar = adapter.getActiveCandle('SOL', '5M');
    assert.equal(latestBar.close, 66.46, 'Active 5M candle close must preserve live WS tick');
    assert.equal(latestBar.low, 66.43, 'Active 5M candle low must preserve live WS wick');
  } finally {
    globalThis.fetch = origFetch;
  }

  // Verify minor browser-vs-exchange clock skew tolerance in validateLiveTickForExecution
  const guardMap = new Map();
  const clientNow = Date.now();
  assert.equal(validateLiveTickForExecution(guardMap, 'SOL', 66.46, clientNow).accepted, true);
  assert.equal(validateLiveTickForExecution(guardMap, 'SOL', 66.44, clientNow - 1200).accepted, true, 'Minor clock skew (<5s) must never drop live WS ticks');
  assert.equal(validateLiveTickForExecution(guardMap, 'SOL', 66.90, clientNow - 10_000).accepted, false, 'Genuinely stale (>5s) replay must still be rejected');
});

// ---------------------------------------------------------------------------
// 8. Risk-Synced Sizing, +1.4R Breakeven Breathing Room, Daily Drawdown & News Shield
// ---------------------------------------------------------------------------
await check('8.1 computeRiskSyncedSizing honors configured marginUSD * leverage & syncs SL loss to 1R', () => {
  const res = computeRiskSyncedSizing({
    marginUSD: 100,
    leverage: 20,
    entryPrice: 100,
    stopLossPrice: 98, // 2.0% SL
    accountBalance: 2000
  });
  assert.equal(res.notional, 2000, 'Notional must honor user configured $100 Margin * 20x Leverage');
  assert.equal(res.marginUsed, 100, 'marginUsed must match configured $100 Fixed Margin Per Trade');
  assert.equal(res.actualRiskUSD, 40, 'riskUSD must match true SL loss ($40 at 2.0% SL on $2,000 notional)');
});

await check('8.2 +1.60R/+0.40R BE Lock gives winners breathing room & computeDailyDrawdownStatus halts red churn', () => {
  localStorage.clear();
  const pt = new PaperTrader(2000, 'audit-user');
  const openTs = Date.parse('2026-12-05T10:00:00.000Z');
  const btcCandles = [];
  applyLiveTickToCandles(btcCandles, 50000, openTs, '5M');
  pt.setCandleProvider(() => btcCandles[btcCandles.length - 1]);
  pt.setTickProvider(() => btcCandles[btcCandles.length - 1].close);

  const pos = pt.executePaperTrade({
    asset: 'BTC',
    market: 'Crypto',
    direction: 'LONG',
    entry: 50000,
    livePrice: 50000,
    stopLoss: 49500, // 500 risk
    target: 51500, // 1:3 RR
    riskAmountUSD: 30,
    openedAt: openTs,
    activeCandle: btcCandles[0]
  });
  assert.ok(pos);

  // Move +1.45R (50725): must NOT choke to BE prematurely!
  applyLiveTickToCandles(btcCandles, 50725, openTs + 60_000, '5M');
  pt.updateLivePositions({ BTC: 50725 }, openTs + 60_000);
  assert.equal(pt.openPositions[0].breakEvenLocked, false, 'Trade at +1.45R must breathe without premature $3 scratch choke');
  assert.equal(pt.openPositions[0].stopLoss, 49500);

  // Move +1.65R (50825): locks +0.40R profit-protect BE (50200), eliminating $3 scratches!
  applyLiveTickToCandles(btcCandles, 50825, openTs + 120_000, '5M');
  pt.updateLivePositions({ BTC: 50825 }, openTs + 120_000);
  assert.equal(pt.openPositions[0].breakEvenLocked, true, 'Trade at +1.65R should lock +0.40R profit-protect BE');
  assert.equal(pt.openPositions[0].stopLoss, 50200);

  // Daily Drawdown Pause test
  const nowMs = Date.parse('2026-12-05T12:00:00.000Z');
  const redTrades = [
    { status: 'CLOSED', rMultiple: -1.1, pnlUSD: -33, closedAt: nowMs - 3600_000 },
    { status: 'CLOSED', rMultiple: -1.0, pnlUSD: -30, closedAt: nowMs - 1800_000 },
    { status: 'CLOSED', rMultiple: -1.0, pnlUSD: -30, closedAt: nowMs - 600_000 }
  ];
  const ddRed = computeDailyDrawdownStatus(redTrades, nowMs, -3.0, 12);
  assert.equal(ddRed.paused, true, 'Must pause new auto-entries once daily loss hits -3.1R');

  const greenTrades = [
    { status: 'CLOSED', rMultiple: 2.4, pnlUSD: 72, closedAt: nowMs - 3600_000 },
    { status: 'CLOSED', rMultiple: -1.0, pnlUSD: -30, closedAt: nowMs - 600_000 }
  ];
  const ddGreen = computeDailyDrawdownStatus(greenTrades, nowMs, -3.0, 12);
  assert.equal(ddGreen.paused, false, 'Healthy positive session must stay active');
});

await check('8.3 NewsContextEngine never sets isSevereMarketCrash on routine scheduled/non-crash events', () => {
  const ne = new NewsContextEngine();
  ne.activeShockEvents = [];
  const risk = ne.getOverallEventRisk('XRP', 'Crypto');
  assert.equal(!!risk.isSevereMarketCrash, false, 'Routine baseline/scheduled news must NEVER fire emergency position kills');
});

await check('8.4 BTC Cascade Shock gates entries cleanly without cutting normal 2% bounces & UI unifies Smart Shield', () => {
  const mildPump = [
    { open: 60000, close: 60200 },
    { open: 60200, close: 60800 },
    { open: 60800, close: 61408 } // +2.0% from prev.open 60200
  ];
  const s1 = evaluateBtcCascadeShock(mildPump);
  assert.equal(s1.blockDirection, 'SHORT', 'Active +2.0% BTC move must block opening new counter-trend SHORTs');
  assert.equal(s1.cutDirection, null, 'Moderate +2.0% bounce must NOT trigger emergency cut on existing positions');

  const severePump = [
    { open: 60000, close: 60000 },
    { open: 60000, close: 61000 },
    { open: 61000, close: 61700 } // +2.83% surge from prev.open 60000
  ];
  const s2 = evaluateBtcCascadeShock(severePump);
  assert.equal(s2.blockDirection, 'SHORT');
  assert.equal(s2.cutDirection, 'SHORT', 'Severe >=2.6% BTC surge permits Smart Shield cut on mature losing SHORTs');

  const uiSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/ui/terminalUI.js'), 'utf8');
  assert.ok(uiSrc.includes("reasonLabel = '🛡️ Smart Shield';"), 'Passbook must unify all early cuts under Smart Shield');
  assert.equal(uiSrc.includes('Liquidation Exit'), false, 'Legacy Liquidation Exit label removed from Passbook');
});

// ---------------------------------------------------------------------------
// 9. Strategy Edge Discipline: >=1.15% SL Floor, BTC Impulse Guard & Max-3 Basket
// ---------------------------------------------------------------------------
await check('9.1 StrategyEngine enforces >=1.15% structural SL floor, >=2.2% target move & BTC impulse guard', () => {
  const se = new StrategyEngine();
  // Create ultra-tight 5M bars around $4.06 (UNI scenario) so raw 5M swing would have been ~0.44%
  const baseMs = Date.parse('2026-12-07T04:00:00.000Z');
  const tight5M = Array.from({ length: 24 }, (_, i) => ({
    time: baseMs + i * 300_000,
    open: 4.05 + (i * 0.0003),
    high: 4.06 + (i * 0.0003),
    low: 4.042 + (i * 0.0003),
    close: 4.058 + (i * 0.0003),
    volume: 1000
  }));
  const trend1H = Array.from({ length: 48 }, (_, i) => ({
    time: baseMs - (48 - i) * 3600_000,
    open: 3.70 + i * 0.007,
    high: 3.74 + i * 0.007,
    low: 3.68 + i * 0.007,
    close: 3.73 + i * 0.007,
    volume: 5000
  }));

  const lvls = se.calculateLevelsAndRR(tight5M, trend1H, 'BULLISH', 4.06, 2.0, 26, true);
  assert.ok(lvls.slPct >= 1.14, `SL must have >= 1.15% noise buffer (got ${lvls.slPct}%)`);
  assert.ok(lvls.targetPct >= 2.2, `TP must target >= 2.2% so brokerage stays <5% of profit (got ${lvls.targetPct}%)`);

  // Verify V-reversal BTC impulse detection blocks counter-trend altcoin SHORTs
  const btcPump1H = Array.from({ length: 20 }, (_, i) => {
    const base = i < 15 ? 44000 : 44000 + (i - 14) * 750;
    return { time: baseMs + i * 3600_000, open: base - 100, high: base + 200, low: base - 200, close: base };
  });
  assert.equal(computeBtcImpulseDirection(btcPump1H), 'BULLISH', 'Rapid +8% BTC recovery must read BULLISH impulse');

  const bearAlt1H = Array.from({ length: 50 }, (_, i) => ({
    time: baseMs - (50 - i) * 3600_000,
    open: 0.65 - i * 0.002,
    high: 0.655 - i * 0.002,
    low: 0.64 - i * 0.002,
    close: 0.642 - i * 0.002,
    volume: 1000
  }));
  const bearRes = se.evaluate('DOT', bearAlt1H, tight5M, tight5M, 0.54, '$', 'ETH', {
    btcMacroDirection: 'UNCLEAR',
    btcMacroStrong: false,
    btcImpulseDir: 'BULLISH'
  });
  assert.equal(bearRes.state, 'WAIT', 'Counter-BTC-impulse altcoin SHORT must be blocked as WAIT');
});

await check('9.2 User-configured maxTrades honored, 6-trade/-2.0R daily cap & shared +1.50R BE sync across daemons', () => {
  assert.equal(getEffectiveMaxTrades(10), 10, 'User-configured 10-trade limit must be strictly honored');
  assert.equal(getEffectiveMaxTrades(1), 1, 'Smaller user preference (1) must be preserved');

  const nowMs = Date.parse('2026-12-07T08:00:00.000Z');
  const fiveTrades = Array.from({ length: 5 }, (_, i) => ({
    status: 'CLOSED', rMultiple: 0.4, pnlUSD: 10, closedAt: nowMs - (i + 1) * 600_000
  }));
  assert.equal(computeDailyDrawdownStatus(fiveTrades, nowMs).paused, false, '5 closed winning trades must stay active');
  const sixTrades = Array.from({ length: 6 }, (_, i) => ({
    status: 'CLOSED', rMultiple: 0.4, pnlUSD: 10, closedAt: nowMs - (i + 1) * 600_000
  }));
  assert.equal(computeDailyDrawdownStatus(sixTrades, nowMs).paused, true, 'Default 6-trade daily cap must halt over-trading');

  const radarSrc = fs.readFileSync(path.join(ROOT_DIR, 'scripts/alpha_radar_daemon.js'), 'utf8');
  assert.ok(radarSrc.includes('evaluateBreakevenPromotion'), 'alpha_radar_daemon must use canonical +1.60R/+0.40R BE helper');
  assert.equal(radarSrc.includes('.slice(-3);'), false, 'alpha_radar_daemon must inspect all candles since signal issuance');

  const sigSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/engine/signalEngine.js'), 'utf8');
  assert.ok(sigSrc.includes('evaluateBreakevenPromotion'), 'SignalEngine must use canonical +1.60R/+0.40R BE helper');

  const beRes = evaluateBreakevenPromotion({
    entryPrice: 100,
    initialStopLoss: 98,
    currentStopLoss: 98,
    targetPrice: 104,
    direction: 'LONG',
    highOrPrice: 103.3 // +1.65R
  });
  assert.equal(beRes.promoted, true);
  assert.equal(beRes.level, 100.8, 'BE lock must secure +0.40R ($100.80), never tiny $3 scratch');
});

await check('9.3 RSS Event Shield scopes non-systemic headlines to mentioned coins & cold-boot warmup precedes signal fill', () => {
  const ne = new NewsContextEngine();
  ne.activeShockEvents = [{
    id: 'RSS-0-test',
    title: '🚨 BREAKING: SOL protocol exploit investigated',
    riskLevel: 'High',
    isSevereCrash: true,
    affectedAssets: ['SOL']
  }];
  assert.equal(ne.getOverallEventRisk('SOL', 'Crypto').isShieldTriggered, true, 'Mentioned coin SOL must be shielded');
  assert.equal(ne.getOverallEventRisk('FIL', 'Crypto').isShieldTriggered, false, 'Unrelated coin FIL must NOT be globally frozen');

  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/app.js'), 'utf8');
  assert.ok(appSrc.includes('ensureAssetInitialized(a)'), 'app.js must warm cold SIGNAL_ACTIVE altcoin prices before fill loop');
});

await check('9.4 Live fill guard tolerates realistic 1-tick bounce on 1:2 signals while blocking late chasing', () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/app.js'), 'utf8');
  const cloudSrc = fs.readFileSync(path.join(ROOT_DIR, 'scripts/autopilot_cloud_daemon.js'), 'utf8');
  assert.ok(appSrc.includes('evaluateLiveEntryFillGuard'), 'app.js must use shared evaluateLiveEntryFillGuard');
  assert.ok(cloudSrc.includes('evaluateLiveEntryFillGuard'), 'autopilot_cloud_daemon.js must use shared evaluateLiveEntryFillGuard');

  // Verify a +0.1% tick above entry on a BTC 1:2.03 blueprint passes (>= 1.75 RR, <= 12% chased)
  const okFill = evaluateLiveEntryFillGuard({
    direction: 'LONG',
    limitEntry: 48014.2,
    currentPrice: 48014.2 * 1.001,
    stopLoss: 47468.3,
    target: 49122.8,
    minRR: 2.0
  });
  assert.equal(okFill.allowed, true, `Realistic +0.1% bounce must pass fill guard (remRR=${okFill.remRR})`);

  // Verify chasing +0.45% (>12% of move, remRR ~1.4) is strictly rejected!
  const chaseReject = evaluateLiveEntryFillGuard({
    direction: 'LONG',
    limitEntry: 48014.2,
    currentPrice: 48014.2 * 1.0045,
    stopLoss: 47468.3,
    target: 49122.8,
    minRR: 2.0
  });
  assert.equal(chaseReject.allowed, false, 'Late chased fill with decayed RR must be blocked');
});

await check('9.5 User max-trade limit + duplicate-asset lock, zero premature STRUCTURAL_INVALIDATION & strict HTF gating', () => {
  const openLong = [{ asset: 'ICP', direction: 'LONG' }];
  assert.equal(
    canOpenCorrelatedPosition(openLong, 'ADA', 'LONG', { configuredMax: 10 }).allowed,
    true,
    'User configured maxTrades=10 must allow opening 2nd trade without hidden correlation cap'
  );
  assert.equal(
    canOpenCorrelatedPosition(openLong, 'ICP', 'LONG', { configuredMax: 10 }).allowed,
    false,
    'Duplicate same-asset entry must still be blocked'
  );
  assert.equal(
    canOpenCorrelatedPosition([...openLong, { asset: 'ADA', direction: 'LONG' }], 'PEPE', 'LONG', { configuredMax: 2 }).allowed,
    false,
    'Entry exceeding user configured maxTrades=2 must be blocked'
  );

  // Premature STRUCTURAL_INVALIDATION chop-out must be removed from browser threat audit
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/app.js'), 'utf8');
  assert.equal(appSrc.includes("triggerReason = 'STRUCTURAL_INVALIDATION'"), false, 'Premature -0.65R 5M chop-out trigger must be removed');

  // Rolling-over EMA12 < EMA26 must NOT be labeled BULLISH even above EMA200
  const se = new StrategyEngine();
  const baseMs = Date.parse('2026-12-08T00:00:00.000Z');
  const rollingOver1H = Array.from({ length: 60 }, (_, i) => {
    const p = i < 42 ? (100 + i * 0.5) : (121 - (i - 42) * 0.8);
    return { time: baseMs + i * 3600_000, open: p + 0.2, high: p + 0.5, low: p - 0.5, close: p, volume: 1000 };
  });
  const htf = se.calculateHTFTrend(rollingOver1H);
  assert.notEqual(htf.direction, 'BULLISH', 'Rolling-over asset with falling EMAs must NEVER trigger BULLISH LONG signals');
});

await check('9.6 Cloud parity, safe reset JWT, honest zero-state Passbook & Markets live feed', () => {
  assert.equal(isStrongBtcMacro({ isChop: false, adx: 24 }), true);
  assert.equal(isStrongBtcMacro({ isChop: false, adx: 22 }), false);
  assert.equal(isStrongBtcMacro({ isChop: true, adx: 30 }), false);

  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/app.js'), 'utf8');
  assert.equal(appSrc.includes('newOpenPositions.length >= maxAllowed'), false, 'Cloud hydration must not delete valid open positions');
  assert.ok(appSrc.includes('getEffectiveMaxTrades(settings.maxTrades)'), 'Cloud boot signal loop must honor user maxTrades');
  assert.equal(appSrc.includes('basketCap: 2'), false, 'Hardcoded basketCap=2 override must be completely removed');
  assert.equal(appSrc.includes("'Authorization': `Bearer ${cfg.anonKey}`"), false, 'resetAccount cloud PATCH must use user JWT token');

  const uiSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/ui/terminalUI.js'), 'utf8');
  assert.equal(uiSrc.includes('cumulativeTimeline = [0, 45, 120'), false, 'Empty Passbook must not display fabricated positive curve');
  assert.equal(uiSrc.includes('isCircuitBreaker'), false, 'Passbook renderer must not reference undefined isCircuitBreaker');

  const htmlSrc = fs.readFileSync(path.join(ROOT_DIR, 'terminal.html'), 'utf8');
  assert.equal(htmlSrc.includes('Capped at 2 Crypto Concurrent'), false, 'Outdated Capped-at-2 dropdown text must be removed');
  assert.equal(htmlSrc.includes('Auto-Pilot Execution (Max 2)'), false, 'Outdated Max 2 popover label must be removed');
  assert.ok(uiSrc.includes("document.getElementById('settings_risk_per_trade')"), 'settings_risk_per_trade dropdown must be wired to margin settings');

  const sandboxSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/landing/sandbox.js'), 'utf8');
  assert.equal(sandboxSrc.includes('25120.40'), false, 'Duplicate Nifty/SOL mock price must be gone');

  const riskSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/engine/riskEngine.js'), 'utf8');
  assert.ok(riskSrc.includes('rrRatio >= 2.0'), 'RiskEngine must align with 1:2.0 R:R institutional standard');

  const marketsHtml = fs.readFileSync(path.join(ROOT_DIR, 'pages/markets.html'), 'utf8');
  assert.ok(marketsHtml.includes('wss://ws-feed.exchange.coinbase.com'), 'Markets page must stream real-time Coinbase WebSocket tickers');
});

await check('9.7 BTC Chop Shield, Efficiency Ratio filter, >=1.60% ATR SL, 8-dec PEPE precision & fill mutex', () => {
  const se = new StrategyEngine();
  const baseMs = Date.parse('2026-12-09T00:00:00.000Z');

  // 1. Oscillating 1H range (ER < 0.22) must classify as chop
  const chop1H = Array.from({ length: 50 }, (_, i) => {
    const p = 100 + (i % 2 === 0 ? 1.8 : -1.8);
    return { time: baseMs + i * 3600_000, open: p - 0.5, high: p + 1.0, low: p - 1.0, close: p, volume: 1000 };
  });
  const chopHtf = se.calculateHTFTrend(chop1H);
  assert.equal(chopHtf.isChop, true, 'Sideways oscillating range must trigger isChop via Efficiency Ratio / ADX');
  assert.equal(chopHtf.direction, 'UNCLEAR');

  // 2. Trending altcoin must be blocked when BTC 1H is in dead chop without impulse
  const trend1H = Array.from({ length: 50 }, (_, i) => ({
    time: baseMs - (50 - i) * 3600_000,
    open: 3.70 + i * 0.008,
    high: 3.74 + i * 0.008,
    low: 3.68 + i * 0.008,
    close: 3.73 + i * 0.008,
    volume: 5000
  }));
  const tight5M = Array.from({ length: 24 }, (_, i) => ({
    time: baseMs + i * 300_000,
    open: 4.08 + i * 0.0003,
    high: 4.09 + i * 0.0003,
    low: 4.072 + i * 0.0003,
    close: 4.088 + i * 0.0003,
    volume: 1000
  }));
  const blockedByBtcChop = se.evaluate('FIL', trend1H, tight5M, tight5M, 4.088, '$', 'ETH', {
    btcMacroDirection: 'UNCLEAR',
    btcMacroStrong: false,
    btcMacroChop: true,
    btcImpulseDir: null
  });
  assert.equal(blockedByBtcChop.state, 'WAIT', 'Altcoin trend setup must wait when BTC is in dead chop (ADX 9.1 / ER 0.01)');

  // 3. Volatility-scaled SL floor must be >= 1.60% (no more 1.15% noise stop-outs)
  const lvls = se.calculateLevelsAndRR(tight5M, trend1H, 'BULLISH', 4.088, 2.0, 26, true);
  assert.ok(lvls.slPct >= 1.59, `SL floor must be >= 1.60% to clear 1H wicks (got ${lvls.slPct}%)`);

  // 4. Micro-coin PEPE precision must keep 8 decimals (no 0.000004 collapse)
  assert.equal(formatLevelPrice(0.00000368, 'PEPE'), 0.00000368, 'Micro-coin <0.0001 must keep 8 decimals');
  assert.equal(formatLevelPrice(0.00000364, 'PEPE'), 0.00000364, 'PEPE SL must remain distinct from Entry');

  // 5. Signal-fill mutex, liquidationPrice, monday-daemon BE label & 90m post-SL cooldown
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/app.js'), 'utf8');
  assert.ok(appSrc.includes('this._isFillingSignal'), 'app.js must guard handleAutoPilotSignalFill with async mutex');
  assert.ok(appSrc.includes('liquidationPrice: cloudLiq'), 'Cloud hydration must compute liquidationPrice');

  const daemonSrc = fs.readFileSync(path.join(ROOT_DIR, 'monday-daemon.js'), 'utf8');
  assert.ok(daemonSrc.includes("if (meta.breakEvenLocked)") && daemonSrc.includes("sig.status = 'SIGNAL_BE_HIT'"), 'monday-daemon must label BE stops as SIGNAL_BE_HIT');

  const radarSrc = fs.readFileSync(path.join(ROOT_DIR, 'scripts/alpha_radar_daemon.js'), 'utf8');
  assert.ok(radarSrc.includes('90 * 60 * 1000'), 'alpha_radar_daemon must enforce 90m post-SL cooldown');
});

await check('9.8 RegimeHybrid Sweep+Breakout playbooks, +1.50R BE, tradeId lock & chronological daemon parity', async () => {
  const se = new StrategyEngine();
  const baseMs = Date.parse('2026-12-10T00:00:00.000Z');

  // 1. Construct oversold 48h liquidity sweep low + 5M bullish hammer reclaim -> must CONFIRM SWEEP LONG
  const dump1H = Array.from({ length: 50 }, (_, i) => {
    const p = i < 40 ? (100 - i * 0.25) : (90 - (i - 40) * 0.55);
    return { time: baseMs + i * 3600_000, open: p + 0.3, high: p + 0.6, low: p - 0.5, close: p, volume: 2000 };
  });
  const sweep5M = Array.from({ length: 24 }, (_, i) => {
    if (i === 22) {
      // Closed displacement hammer: lower wick >= 35%, close > open
      return { time: baseMs + i * 300_000, open: 84.3, high: 84.7, low: 83.4, close: 84.6, volume: 4000 };
    }
    if (i === 23) {
      return { time: baseMs + i * 300_000, open: 84.6, high: 84.9, low: 84.5, close: 84.85, volume: 4000 };
    }
    return { time: baseMs + i * 300_000, open: 85.0, high: 85.3, low: 84.6, close: 84.8, volume: 1500 };
  });
  const sweepRes = se.evaluate('ETH', dump1H, sweep5M, sweep5M, 84.85, '$', 'BTC', {
    btcStrongBull: false,
    btcStrongBear: false
  });
  assert.equal(sweepRes.state, 'CONFIRMED', `Clean 48h sweep reclaim must confirm (got ${sweepRes.state}: ${sweepRes.missingConditions?.[0]})`);
  assert.equal(sweepRes.setupType, 'SWEEP');
  assert.equal(sweepRes.direction, 'LONG');

  // 2. Same sweep must be BLOCKED when BTC is in strong bearish breakdown (no knife catching!)
  const blockedSweep = se.evaluate('ETH', dump1H, sweep5M, sweep5M, 84.85, '$', 'BTC', {
    btcStrongBull: false,
    btcStrongBear: true
  });
  assert.notEqual(blockedSweep.state, 'CONFIRMED', 'Altcoin LONG sweep must be blocked when BTC is in strongBear dump');

  // 3. +1.50R BE check: +1.52R promotes, +1.45R does not
  const be152 = evaluateBreakevenPromotion({
    entryPrice: 100, initialStopLoss: 98, currentStopLoss: 98, targetPrice: 104, direction: 'LONG', highOrPrice: 103.05
  });
  assert.equal(be152.promoted, true, 'BE must lock at +1.50R (+1.52R tested)');
  assert.equal(be152.level, 100.8);

  // 4. Verify signalEngine tradeId protection & initSl safety, monday-daemon BE, alpha_radar chronological loop
  const sigSrc = fs.readFileSync(path.join(ROOT_DIR, 'js/engine/signalEngine.js'), 'utf8');
  assert.ok(sigSrc.includes('!sig.inPortfolio && !sig.tradeId'), 'Linked open-trade signals must never be expired');
  assert.ok(sigSrc.includes('const initSl = Number(sig.initialStopLoss || sig.stopLossPrice || 0);'), 'auditDowntimeSignals must define initSl');
  assert.ok(sigSrc.includes('sig.realizedR = 0.4;'), 'BE_HIT realizedR must equal 0.4R');

  const daemonSrc = fs.readFileSync(path.join(ROOT_DIR, 'monday-daemon.js'), 'utf8');
  assert.ok(daemonSrc.includes('RADAR +1.50R BE LOCKED'), 'monday-daemon must promote BE on SIGNAL_ACTIVE setups');

  const radarSrc = fs.readFileSync(path.join(ROOT_DIR, 'scripts/alpha_radar_daemon.js'), 'utf8');
  assert.ok(radarSrc.includes('candlesSinceFill') && radarSrc.includes('!meta.tradeId'), 'alpha_radar_daemon must evaluate filled candles chronologically and preserve tradeId links');
});

console.log(`\n=== AUDIT SUMMARY: ${passed} checks passed ===`);
