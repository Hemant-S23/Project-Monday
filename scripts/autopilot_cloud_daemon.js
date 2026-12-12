/**
 * PROJECT MONDAY — 24/7 Cloud Auto-Pilot Execution Worker
 * Runs every 5 minutes on GitHub Actions, even when all user browsers are closed.
 *
 * Responsibilities:
 * 1. Reads Auto-Pilot configuration (CONFIG_AUTOPILOT_GUEST) from Supabase.
 * 2. Audits user's OPEN positions against 5M exchange candles to settle TP / SL hits.
 * 3. Evaluates SIGNAL_ACTIVE setups and opens new positions up to maxTrades,
 *    strictly enforcing Shield, duplicate-asset, signalId, and 15m post-loss locks.
 *
 * Requires GitHub Secret: SUPABASE_SERVICE_ROLE_KEY (to bypass RLS for user rows).
 */

import { NewsContextEngine } from '../js/engine/newsContextEngine.js';
import { StrategyEngine } from '../js/engine/strategyEngine.js';
import { isStablecoinAsset, classifyClosedSignalOutcome } from '../js/engine/signalEngine.js';
import {
  toEpochMs,
  normalizeCandle,
  resolveFillWithinCandle,
  assertPriceWithinCandle,
  computeRiskSyncedSizing,
  computeDailyDrawdownStatus,
  computeBtcImpulseDirection,
  getEffectiveMaxTrades,
  evaluateBreakevenPromotion,
  canOpenCorrelatedPosition,
  evaluateLiveEntryFillGuard,
  isStrongBtcMacro
} from '../js/engine/marketStateEngine.js';

const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://nzvnjfogvwvgjgbqqsxy.supabase.co').trim();
const SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const ANON_KEY = (process.env.SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im56dm5qZm9ndnd2Z2pnYnFxc3h5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTE2Mjc2NTAsImV4cCI6MjEwNzIwMzY1MH0._1SPrzenFcZOB7pM0FsO0Nc82DUmTJP74LWGZp6b7wU').trim();
const AUTH_KEY = SERVICE_KEY || ANON_KEY;

// New sb_secret_ keys must only be sent via 'apikey' header (not Bearer JWT)
const headers = {
  'apikey': AUTH_KEY,
  'Content-Type': 'application/json',
  ...(AUTH_KEY.startsWith('sb_') ? {} : { 'Authorization': `Bearer ${AUTH_KEY}` })
};

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const txt = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${url}: ${txt.slice(0, 200)}`);
  }
  if (!txt) return null;
  try { return JSON.parse(txt); } catch (e) { return null; }
}

async function getLivePriceAnd5MCandles(asset, granularity = 300, limit = 12) {
  // Primary: Coinbase public spot candles
  try {
    const cbRes = await fetch(`https://api.exchange.coinbase.com/products/${asset}-USD/candles?granularity=${granularity}`);
    if (cbRes.ok) {
      const raw = await cbRes.json();
      if (Array.isArray(raw) && raw.length > 0) {
        // Coinbase returns [time, low, high, open, close, volume] newest first
        const candles = raw.slice(0, limit).reverse().map(c => normalizeCandle({
          time: c[0] * 1000,
          low: Number(c[1]),
          high: Number(c[2]),
          open: Number(c[3]),
          close: Number(c[4])
        })).filter(Boolean);
        if (candles.length > 0) {
          const latestCandle = candles[candles.length - 1];
          return {
            price: latestCandle.close,
            latestCandle,
            candles
          };
        }
      }
    }
  } catch (e) {}

  // Fallback: Binance public 5m klines
  try {
    const bnRes = await fetch(`https://api.binance.com/api/v3/klines?symbol=${asset}USDT&interval=5m&limit=12`);
    if (bnRes.ok) {
      const raw = await bnRes.json();
      if (Array.isArray(raw) && raw.length > 0) {
        const candles = raw.map(c => normalizeCandle({
          time: Number(c[0]),
          open: Number(c[1]),
          high: Number(c[2]),
          low: Number(c[3]),
          close: Number(c[4])
        })).filter(Boolean);
        if (candles.length > 0) {
          const latestCandle = candles[candles.length - 1];
          return {
            price: latestCandle.close,
            latestCandle,
            candles
          };
        }
      }
    }
  } catch (e) {}

  return null;
}

function computePositionSize(marginUSD, leverage, entryPrice) {
  const notional = +(marginUSD * leverage).toFixed(2);
  const rawPos = notional / entryPrice;
  const posSize = entryPrice >= 1000
    ? +rawPos.toFixed(6)
    : (entryPrice >= 1 ? +rawPos.toFixed(4) : +rawPos.toFixed(2));
  return { notional, posSize };
}

async function main() {
  console.log(`[Cloud Auto-Pilot] Starting 24/7 sweep at ${new Date().toISOString()}`);
  if (!SERVICE_KEY) {
    console.warn('[Cloud Auto-Pilot] SUPABASE_SERVICE_ROLE_KEY secret is not set. Authenticated user rows are protected by RLS; exiting safely.');
    return;
  }

  // 1. Load user Auto-Pilot config
  const cfgRows = await fetchJson(`${SUPABASE_URL}/rest/v1/paper_trades?id=eq.CONFIG_AUTOPILOT_GUEST&select=*`, { headers });
  if (!Array.isArray(cfgRows) || cfgRows.length === 0) {
    console.log('[Cloud Auto-Pilot] No CONFIG_AUTOPILOT_GUEST found. Exiting.');
    return;
  }

  let parsedCfg = {};
  try { parsedCfg = JSON.parse(cfgRows[0].strategy || '{}'); } catch (e) {}
  const userId = parsedCfg.userId || parsedCfg.autopilotSettings?.userId;
  if (!userId || userId === 'guest_autopilot') {
    console.log('[Cloud Auto-Pilot] No authenticated userId bound to config. Exiting.');
    return;
  }

  const autoPilotEnabled = parsedCfg.autoPilotEnabled !== false;
  if (!autoPilotEnabled) {
    console.log(`[Cloud Auto-Pilot] Auto-Pilot is OFF for user ${userId}. Skipping.`);
    return;
  }

  const ap = parsedCfg.autopilotSettings || {};
  const settings = {
    marginUSD: Math.max(5, Math.min(500, Number(ap.marginUSD) || 100)),
    leverage: Math.max(1, Math.min(50, Number(ap.leverage) || 20)),
    maxTrades: Math.max(1, Math.min(100, Number(ap.maxTrades) || 10)),
    minRR: Math.max(1.5, Math.min(5.0, Number(ap.minRR) || 2.0)),
    eventShieldEnabled: ap.eventShieldEnabled !== false
  };

  console.log(`[Cloud Auto-Pilot] User=${userId} | MaxTrades=${settings.maxTrades} | Margin=$${settings.marginUSD} | Lev=${settings.leverage}x | Shield=${settings.eventShieldEnabled}`);

  // 2. Fetch ALL user OPEN trades + recent 200 CLOSED trades (never miss OPEN trades beyond 200 rows)
  const [openTrades, closedTrades] = await Promise.all([
    fetchJson(
      `${SUPABASE_URL}/rest/v1/paper_trades?user_id=eq.${encodeURIComponent(userId)}&status=eq.OPEN&order=created_at.desc`,
      { headers }
    ),
    fetchJson(
      `${SUPABASE_URL}/rest/v1/paper_trades?user_id=eq.${encodeURIComponent(userId)}&status=eq.CLOSED&order=created_at.desc&limit=200`,
      { headers }
    )
  ]);
  console.log(`[Cloud Auto-Pilot] Current Open=${openTrades.length}, Recent Closed=${closedTrades.length}`);

  // 3. Audit OPEN trades for offline TP / SL hits
  const stillOpen = [];
  for (const pos of openTrades) {
    if (isStablecoinAsset(pos.asset)) {
      await fetchJson(`${SUPABASE_URL}/rest/v1/paper_trades?id=eq.${encodeURIComponent(pos.id)}`, {
        method: 'DELETE',
        headers
      }).catch(() => {});
      continue;
    }
    const market = await getLivePriceAnd5MCandles(pos.asset);
    if (!market) {
      stillOpen.push(pos);
      continue;
    }

    let meta = {};
    try { meta = JSON.parse(pos.strategy || '{}'); } catch (e) {}
    const openedAt = toEpochMs(meta.openedAt || pos.created_at, Date.now());
    const isLong = (pos.direction || 'LONG').toUpperCase() === 'LONG';
    let sl = Number(pos.stop_loss);
    const initSl = Number(meta.initialStopLoss || sl);
    let breakEvenLocked = !!meta.breakEvenLocked;
    let beUpdated = false;
    const tp = Number(pos.target_price);
    const entry = Number(pos.entry_price);
    const riskUSD = Number(pos.risk_usd) || settings.marginUSD;
    const posSize = Number(pos.position_size) || computePositionSize(riskUSD, settings.leverage, entry).posSize;
    const initRiskDist = initSl > 0 ? Math.abs(entry - initSl) : 0;

    // Only inspect 5M candles started strictly AT or AFTER openedAt (never pre-entry phantom wicks)
    const relevantCandles = market.candles.filter(c => toEpochMs(c.time) >= openedAt);
    let exitResult = null;
    let exitPrice = null;
    let exitReason = null;
    let exitCandle = null;
    let exitTimestampMs = null;

    for (const c of relevantCandles) {
      const hitSL = isLong ? (c.low <= sl) : (c.high >= sl);
      const hitTP = isLong ? (c.high >= tp) : (c.low <= tp);
      if (hitSL) {
        exitResult = breakEvenLocked ? 'BREAKEVEN' : 'LOSS';
        exitPrice = resolveFillWithinCandle(sl, c.open, c);
        exitReason = breakEvenLocked ? 'BREAKEVEN_LOCK' : 'STOP_LOSS';
        exitCandle = c;
        exitTimestampMs = toEpochMs(c.time);
        break;
      }
      if (hitTP) {
        exitResult = 'WIN';
        exitPrice = resolveFillWithinCandle(tp, c.open, c);
        exitReason = 'TAKE_PROFIT';
        exitCandle = c;
        exitTimestampMs = toEpochMs(c.time);
        break;
      }
      if (!breakEvenLocked && initSl > 0 && entry > 0) {
        const beEval = evaluateBreakevenPromotion({
          entryPrice: entry,
          initialStopLoss: initSl,
          currentStopLoss: sl,
          targetPrice: tp,
          direction: pos.direction,
          highOrPrice: isLong ? c.high : c.low
        });
        if (beEval.promoted) {
          meta.initialStopLoss = initSl;
          meta.breakEvenLocked = true;
          sl = beEval.level;
          breakEvenLocked = true;
          beUpdated = true;
        }
      }
    }

    if (!exitResult && market.price > 0 && market.latestCandle) {
      if (isLong ? (market.price <= sl) : (market.price >= sl)) {
        exitResult = breakEvenLocked ? 'BREAKEVEN' : 'LOSS';
        exitPrice = resolveFillWithinCandle(sl, market.price, market.latestCandle);
        exitReason = breakEvenLocked ? 'BREAKEVEN_LOCK' : 'STOP_LOSS';
        exitCandle = market.latestCandle;
        exitTimestampMs = Date.now();
      } else if (isLong ? (market.price >= tp) : (market.price <= tp)) {
        exitResult = 'WIN';
        exitPrice = resolveFillWithinCandle(tp, market.price, market.latestCandle);
        exitReason = 'TAKE_PROFIT';
        exitCandle = market.latestCandle;
        exitTimestampMs = Date.now();
      } else if (!breakEvenLocked && initSl > 0 && entry > 0) {
        const beEval = evaluateBreakevenPromotion({
          entryPrice: entry,
          initialStopLoss: initSl,
          currentStopLoss: sl,
          targetPrice: tp,
          direction: pos.direction,
          highOrPrice: market.price
        });
        if (beEval.promoted) {
          meta.initialStopLoss = initSl;
          meta.breakEvenLocked = true;
          sl = beEval.level;
          breakEvenLocked = true;
          beUpdated = true;
        }
      }
    }

    if (exitResult && exitCandle) {
      const exitCheck = assertPriceWithinCandle(exitCandle, exitPrice, `CLOUD_EXIT:${pos.asset}:${exitReason}`);
      if (!exitCheck.ok) {
        console.warn(`[Cloud Auto-Pilot] Blocked invalid exit commit: ${exitCheck.reason}`);
        exitResult = null;
        exitPrice = null;
      }
    }

    if (!exitResult && beUpdated) {
      await fetchJson(`${SUPABASE_URL}/rest/v1/paper_trades?id=eq.${encodeURIComponent(pos.id)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          stop_loss: sl,
          strategy: JSON.stringify(meta)
        })
      });
      console.log(`[Cloud Auto-Pilot] BE Locked on ${pos.asset} ${pos.direction}: SL moved to $${sl}`);
    }

    if (exitResult) {
      const now = exitTimestampMs && exitTimestampMs >= openedAt ? exitTimestampMs : Date.now();
      const priceDelta = isLong ? (exitPrice - entry) : (entry - exitPrice);
      const grossPnl = +(priceDelta * posSize).toFixed(2);
      const entryNotional = +(entry * posSize).toFixed(2);
      const exitNotional = +(exitPrice * posSize).toFixed(2);
      const entryFee = +(entryNotional * 0.0005).toFixed(2);
      const exitRate = exitResult === 'WIN' ? 0.0002 : 0.0005;
      const exitFee = +(exitNotional * exitRate).toFixed(2);
      const fees = +(entryFee + exitFee).toFixed(2);
      let netPnl = +(grossPnl - fees).toFixed(2);
      let clampedGross = grossPnl;
      if (riskUSD > 0 && netPnl < -riskUSD) {
        netPnl = -riskUSD;
        // Double-entry invariant: grossPnl - fees === netPnl
        clampedGross = +(netPnl + fees).toFixed(2);
      }
      const rMultiple = +(netPnl / (riskUSD || 1)).toFixed(2);
      const finalDbResult = (exitResult === 'BREAKEVEN' || (exitReason === 'BREAKEVEN_LOCK'))
        ? (netPnl > 0 ? 'WIN' : netPnl < 0 ? 'LOSS' : 'BREAKEVEN')
        : exitResult;

      meta.closedAt = now;
      meta.exitReason = exitReason;
      meta.entryFeeUSD = entryFee;
      meta.exitFeeUSD = exitFee;
      meta.grossPnLUSD = clampedGross;
      meta.feesUSD = fees;
      meta.totalFeesUSD = fees;
      meta.brokerageFeeUSD = fees;
      meta.gstUSD = 0;

      await fetchJson(`${SUPABASE_URL}/rest/v1/paper_trades?id=eq.${encodeURIComponent(pos.id)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          status: 'CLOSED',
          result: finalDbResult,
          exit_price: exitPrice,
          pnl_usd: netPnl,
          r_multiple: rMultiple,
          strategy: JSON.stringify(meta)
        })
      });

      console.log(`[Cloud Auto-Pilot] Settled ${pos.asset} ${pos.direction} (${exitReason}) -> ${finalDbResult} $${netPnl} (${rMultiple}R)`);
      closedTrades.unshift({ ...pos, status: 'CLOSED', result: finalDbResult, strategy: JSON.stringify(meta) });

      // Sync linked signal cleanly using canonical outcome classifier (never mislabel early/BE closes as TP_HIT)
      if (meta.signalId) {
        const sigRows = await fetchJson(`${SUPABASE_URL}/rest/v1/paper_trades?id=eq.${encodeURIComponent(meta.signalId)}&select=*`, { headers });
        if (sigRows[0]) {
          let sigMeta = {};
          try { sigMeta = JSON.parse(sigRows[0].strategy || '{}'); } catch (e) {}
          const outcome = classifyClosedSignalOutcome({
            exitReason,
            result: finalDbResult,
            rMultiple,
            pnlUSD: netPnl,
            breakEvenLocked,
            riskReward: Number(sigRows[0].rr_ratio) || 2.0,
            tradeId: pos.id
          });
          sigMeta.closedAt = now;
          sigMeta.exitReason = exitReason;
          const dbSigResult = outcome.status === 'TP_HIT' ? 'WIN' : (outcome.status === 'BE_HIT' ? 'BREAKEVEN' : 'LOSS');
          await fetchJson(`${SUPABASE_URL}/rest/v1/paper_trades?id=eq.${encodeURIComponent(meta.signalId)}`, {
            method: 'PATCH',
            headers,
            body: JSON.stringify({
              status: `SIGNAL_${outcome.status}`,
              result: dbSigResult,
              r_multiple: outcome.realizedR,
              strategy: JSON.stringify(sigMeta)
            })
          });
        }
      }
    } else {
      stillOpen.push(pos);
    }
  }

  // 4. Evaluate SIGNAL_ACTIVE rows for new Auto-Pilot entries
  const dailyGuard = computeDailyDrawdownStatus(closedTrades, Date.now(), -2.0, 6);
  if (dailyGuard.paused) {
    console.log(`[Cloud Auto-Pilot] Capital Protection Pause: ${dailyGuard.reason}`);
    return;
  }

  const effectiveMaxTrades = getEffectiveMaxTrades(settings.maxTrades, 2);
  if (stillOpen.length >= effectiveMaxTrades) {
    console.log(`[Cloud Auto-Pilot] Max ${effectiveMaxTrades} trades open (${stillOpen.length}). No new entries.`);
    return;
  }

  const newsEngine = new NewsContextEngine();
  const strategyEngine = new StrategyEngine();
  const [btc1HData] = await Promise.all([
    getLivePriceAnd5MCandles('BTC', 3600, 60).catch(() => null),
    newsEngine.fetchBreakingNewsFeed().catch(() => {})
  ]);
  const btcHtf = btc1HData?.candles?.length >= 20 ? strategyEngine.calculateHTFTrend(btc1HData.candles) : null;
  const btcMacroStrong = isStrongBtcMacro(btcHtf);
  const btcMacroDir = btcHtf?.direction || null;
  const btcMacroChop = !!(btcHtf && (btcHtf.isChop || (btcHtf.adx !== null && btcHtf.adx < 18)));
  const btcImpulseDir = btc1HData?.candles?.length >= 14 ? computeBtcImpulseDirection(btc1HData.candles) : null;

  const activeSignals = await fetchJson(
    `${SUPABASE_URL}/rest/v1/paper_trades?status=eq.SIGNAL_ACTIVE&order=created_at.desc&limit=40`,
    { headers }
  );

  const tradedSignalIds = new Set();
  for (const t of [...stillOpen, ...closedTrades]) {
    try {
      const m = JSON.parse(t.strategy || '{}');
      if (m.signalId) tradedSignalIds.add(m.signalId);
    } catch (e) {}
  }

  for (const sig of activeSignals) {
    if (stillOpen.length >= effectiveMaxTrades) break;
    if (!sig.asset || isStablecoinAsset(sig.asset) || tradedSignalIds.has(sig.id)) continue;

    let sigMeta = {};
    try { sigMeta = JSON.parse(sig.strategy || '{}'); } catch (e) {}
    if (sigMeta.tradeId || sigMeta.breakEvenLocked) continue;

    const dir = (sig.direction || 'LONG').toUpperCase();
    // Block altcoin breakout setups when BTC is in dead chop (ADX < 18 / ER < 0.22); permit SWEEP extremes
    if (sig.asset !== 'BTC' && btcMacroChop && !btcImpulseDir && sigMeta.setupType !== 'SWEEP') {
      console.log(`[Cloud Auto-Pilot] Skipping ${sig.asset} ${dir}: BTC 1H Chop Shield active.`);
      continue;
    }
    if (sig.asset !== 'BTC' && btcMacroStrong && btcMacroDir && btcMacroDir !== 'UNCLEAR') {
      const expectedDir = btcMacroDir === 'BULLISH' ? 'LONG' : 'SHORT';
      if (dir !== expectedDir) continue;
    }

    const corrCheck = canOpenCorrelatedPosition(stillOpen, sig.asset, dir, {
      configuredMax: settings.maxTrades,
      basketCap: 2,
      btcMacroStrong
    });
    if (!corrCheck.allowed) {
      if (corrCheck.reason === 'CORRELATED_BETA_LOCK') {
        console.log(`[Cloud Auto-Pilot] Skipping ${sig.asset} ${dir}: Correlation Beta Lock (${corrCheck.sameDirCount}/${corrCheck.sameDirLimit} same-direction open).`);
      }
      continue;
    }

    // 15-min post-loss cooldown on same asset+direction
    const recentlyLost = closedTrades.some(t => {
      if (t.asset !== sig.asset || (t.direction || '').toUpperCase() !== dir || t.result === 'WIN') return false;
      let m = {};
      try { m = JSON.parse(t.strategy || '{}'); } catch (e) {}
      const closedAt = toEpochMs(m.closedAt || t.closed_at, 0);
      return closedAt > 0 && (Date.now() - closedAt) < 15 * 60 * 1000;
    });
    if (recentlyLost) continue;

    // Asset-scoped Event Risk Shield check
    const eventRisk = newsEngine.getOverallEventRisk(sig.asset, 'Crypto');
    if (settings.eventShieldEnabled && eventRisk && eventRisk.isShieldTriggered) {
      console.log(`[Cloud Auto-Pilot] Shield blocked ${sig.asset} ${dir}: ${eventRisk.badge}`);
      continue;
    }

    const market = await getLivePriceAnd5MCandles(sig.asset);
    if (!market || !market.price || market.price <= 0 || !market.latestCandle) continue;
    const curPrice = market.price;
    const entryCheck = assertPriceWithinCandle(market.latestCandle, curPrice, `CLOUD_ENTRY:${sig.asset}`);
    if (!entryCheck.ok) {
      console.warn(`[Cloud Auto-Pilot] Blocked invalid entry: ${entryCheck.reason}`);
      continue;
    }
    const origEntry = Number(sig.entry_price);
    const sl = Number(sig.stop_loss);
    const tp = Number(sig.target_price);
    const fillGuard = evaluateLiveEntryFillGuard({
      direction: dir,
      limitEntry: origEntry,
      currentPrice: curPrice,
      stopLoss: sl,
      target: tp,
      minRR: settings.minRR
    });
    if (!fillGuard.allowed) continue;
    const remRR = fillGuard.remRR;

    const entry = curPrice;
    const now = Date.now();
    const tradeId = `TRD-${userId.slice(0, 6)}-${now.toString(36).toUpperCase()}-${Math.floor(Math.random() * 900 + 100)}`;
    const totalRealized = closedTrades.reduce((s, t) => s + (Number(t.pnl_usd) || 0), 0);
    const liveBal = Math.max(200, 2000 + totalRealized);
    const { notional, posSize, actualRiskUSD } = computeRiskSyncedSizing({
      marginUSD: settings.marginUSD,
      leverage: settings.leverage,
      entryPrice: entry,
      stopLossPrice: sl,
      accountBalance: liveBal
    });
    const rr = remRR;
    const rewardUSD = +(actualRiskUSD * rr).toFixed(2);
    const entryFeeEst = +(notional * 0.0005).toFixed(2);
    const estFee = +(entryFeeEst * 2).toFixed(2);

    const tradeMeta = {
      strategyName: '20x Isolated HTF-Trend Pullback (24/7 Cloud)',
      signalId: sig.id,
      initialStopLoss: sl,
      breakEvenLocked: false,
      openedAt: now,
      closedAt: null,
      exitReason: null,
      entryFeeUSD: entryFeeEst,
      exitFeeUSD: entryFeeEst,
      feesUSD: estFee,
      totalFeesUSD: estFee,
      brokerageFeeUSD: estFee,
      gstUSD: 0
    };

    const payload = {
      id: tradeId,
      user_id: userId,
      market: 'Crypto',
      asset: sig.asset,
      direction: dir,
      entry_price: entry,
      stop_loss: sl,
      target_price: tp,
      position_size: posSize,
      risk_usd: actualRiskUSD,
      reward_usd: rewardUSD,
      rr_ratio: rr,
      status: 'OPEN',
      result: null,
      pnl_usd: 0,
      r_multiple: 0,
      exit_price: null,
      timeframe: '5M',
      strategy: JSON.stringify(tradeMeta),
      created_at: new Date(now).toISOString()
    };

    await fetchJson(`${SUPABASE_URL}/rest/v1/paper_trades`, {
      method: 'POST',
      headers: { ...headers, 'Prefer': 'resolution=merge-duplicates' },
      body: JSON.stringify(payload)
    });

    // Lock signal with tradeId in Supabase so neither cloud nor browser re-opens it
    sigMeta.tradeId = tradeId;
    await fetchJson(`${SUPABASE_URL}/rest/v1/paper_trades?id=eq.${encodeURIComponent(sig.id)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ strategy: JSON.stringify(sigMeta) })
    });

    stillOpen.push(payload);
    tradedSignalIds.add(sig.id);
    console.log(`[Cloud Auto-Pilot] Opened ${sig.asset} ${dir} @ $${entry} (${tradeId})`);
  }

  console.log('[Cloud Auto-Pilot] 24/7 sweep completed.');
}

main().catch(err => {
  console.error('[Cloud Auto-Pilot] Fatal error:', err);
  process.exit(1);
});
