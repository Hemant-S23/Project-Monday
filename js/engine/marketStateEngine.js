/**
 * PROJECT MONDAY — SINGLE SOURCE OF TRUTH (SSOT) TICK, CANDLE & INVARIANT ENGINE
 * Shared identically by Chart Rendering, CryptoAdapter, PaperTrader, and Monday Daemon.
 * Eliminates feed divergence, synthetic ghost fills, and seconds/milliseconds/timezone drift.
 */

export const TIMEFRAME_INTERVAL_MS = {
  '1M': 60 * 1000,
  '3M': 3 * 60 * 1000,
  '5M': 5 * 60 * 1000,
  '15M': 15 * 60 * 1000,
  '30M': 30 * 60 * 1000,
  '1H': 60 * 60 * 1000,
  '4H': 4 * 60 * 60 * 1000,
  '1D': 24 * 60 * 60 * 1000
};

/**
 * Normalizes any timestamp (Unix seconds, Unix ms, numeric string, or ISO-8601 UTC string)
 * into strict integer UTC Epoch milliseconds (> 1e12 for modern dates).
 */
export function toEpochMs(input, fallbackMs = Date.now()) {
  if (input === null || input === undefined || input === '') return Math.trunc(fallbackMs);
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) return Math.trunc(fallbackMs);
    return input > 1e11 ? Math.trunc(input) : Math.trunc(input * 1000);
  }
  const str = String(input).trim();
  if (/^\d+(\.\d+)?$/.test(str)) {
    const num = Number(str);
    if (!Number.isFinite(num) || num <= 0) return Math.trunc(fallbackMs);
    return num > 1e11 ? Math.trunc(num) : Math.trunc(num * 1000);
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : Math.trunc(fallbackMs);
}

/**
 * Converts any timestamp to integer Unix seconds for TradingView Lightweight Charts.
 */
export function toChartSeconds(input) {
  return Math.floor(toEpochMs(input) / 1000);
}

/**
 * Resolves the canonical UTC bucket start in Epoch ms for a given timeframe.
 */
export function getCandleBucketStartMs(timestampMs, timeframe = '5M') {
  const tfKey = String(timeframe || '5M').toUpperCase();
  const intervalMs = TIMEFRAME_INTERVAL_MS[tfKey] || TIMEFRAME_INTERVAL_MS['5M'];
  const tsMs = toEpochMs(timestampMs);
  return Math.floor(tsMs / intervalMs) * intervalMs;
}

/**
 * Normalizes raw candle OHLCV objects so `time` is strictly UTC Epoch ms and numbers are finite.
 */
export function normalizeCandle(candle) {
  if (!candle) return null;
  const time = toEpochMs(candle.time, 0);
  const open = Number(candle.open);
  const high = Number(candle.high);
  const low = Number(candle.low);
  const close = Number(candle.close);
  if (!time || !Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) {
    return null;
  }
  return {
    time,
    open,
    high: Math.max(high, open, close),
    low: Math.min(low, open, close),
    close,
    volume: Number(candle.volume || 0)
  };
}

/**
 * Atomically applies a live exchange tick to an asset's chronological candle array (UTC ms).
 * Automatically rolls over to a new bar when crossing a 5M/1H bucket boundary so
 * active candle High/Low/Close ALWAYS encompasses every live tick.
 */
export function applyLiveTickToCandles(candles, tickPrice, tickTimestampMs = Date.now(), timeframe = '5M', maxBars = 120) {
  const price = Number(tickPrice);
  if (!Number.isFinite(price) || price <= 0) return null;
  const bucketStart = getCandleBucketStartMs(tickTimestampMs, timeframe);

  if (!Array.isArray(candles)) return null;
  const last = candles.length > 0 ? candles[candles.length - 1] : null;
  const lastTime = last ? toEpochMs(last.time, 0) : 0;

  if (!last || lastTime < bucketStart) {
    const newBar = {
      time: bucketStart,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: 0
    };
    candles.push(newBar);
    if (candles.length > maxBars) candles.shift();
    return newBar;
  }

  // Ensure stored bar time is canonical Epoch ms
  if (last.time !== lastTime) last.time = lastTime;
  if (price > last.high) last.high = price;
  if (price < last.low) last.low = price;
  last.close = price;
  return last;
}

/**
 * Resolves an actual exchange execution fill price inside a candle's [low, high] range.
 * If a Stop/Target/Limit order was gapped over (e.g. candle opened past target), fills at the
 * market tick / candle open inside [low, high] rather than fabricating a ghost price outside the bar.
 */
export function resolveFillWithinCandle(desiredPrice, liveTickOrOpen, activeCandle) {
  const desired = Number(desiredPrice);
  const fallback = Number(liveTickOrOpen);
  if (!activeCandle) return Number.isFinite(fallback) && fallback > 0 ? fallback : desired;

  const low = Number(activeCandle.low);
  const high = Number(activeCandle.high);
  if (!Number.isFinite(low) || !Number.isFinite(high)) {
    return Number.isFinite(fallback) && fallback > 0 ? fallback : desired;
  }

  const eps = Math.max(high, 1) * 1e-9;
  if (Number.isFinite(desired) && desired >= (low - eps) && desired <= (high + eps)) {
    return Math.min(high, Math.max(low, desired));
  }
  if (Number.isFinite(fallback) && fallback >= (low - eps) && fallback <= (high + eps)) {
    return Math.min(high, Math.max(low, fallback));
  }
  // If both fell outside due to stale bar or sudden tick, clamp strictly to the bar's closest edge
  const ref = Number.isFinite(fallback) && fallback > 0 ? fallback : desired;
  return ref > high ? high : low;
}

/**
 * HARD RUNTIME INVARIANT GUARD:
 * Verifies that executedPrice is finite, positive, and physically falls inside [activeCandle.low, activeCandle.high].
 * Prevents corrupted ticks, cross-feed gaps, or synthetic ghost fills from hitting Passbook or Supabase.
 */
export function assertPriceWithinCandle(activeCandle, executedPrice, context = 'EXECUTION') {
  const price = Number(executedPrice);
  if (!Number.isFinite(price) || price <= 0) {
    return { ok: false, reason: `[InvariantViolation:${context}] Invalid non-positive execution price: ${executedPrice}` };
  }
  if (!activeCandle) {
    return { ok: true, checkedCandle: false };
  }
  const low = Number(activeCandle.low);
  const high = Number(activeCandle.high);
  if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0 || high <= 0) {
    return { ok: false, reason: `[InvariantViolation:${context}] Corrupted candle bounds [${low}, ${high}]` };
  }
  const eps = Math.max(high, 1) * 1e-8;
  if (price < (low - eps) || price > (high + eps)) {
    return {
      ok: false,
      reason: `[InvariantViolation:${context}] Price ${price} fell outside active candle range [${low}, ${high}] @ ${new Date(toEpochMs(activeCandle.time)).toISOString()}`
    };
  }
  return { ok: true, checkedCandle: true, low, high, candleTimeMs: toEpochMs(activeCandle.time) };
}

/**
 * ABNORMAL FLASH-SPIKE & STALE-TICK EXECUTION SHIELD:
 * 1. Rejects out-of-order ticks older than the latest accepted exchange timestamp.
 * 2. Quarantines single-tick instantaneous jumps (> 1.0% inside < 2.5s) until confirmed
 *    by the immediate follow-up tick, eliminating half-second glitch SL/TP triggers
 *    while filling genuine fast breakouts/crashes within one confirming tick.
 */
export function validateLiveTickForExecution(stateMap, asset, rawPrice, timestampMs = Date.now(), options = {}) {
  const price = Number(rawPrice);
  const tsMs = toEpochMs(timestampMs);
  if (!Number.isFinite(price) || price <= 0) {
    return { accepted: false, reason: 'INVALID_PRICE', price: 0 };
  }
  if (!stateMap || !asset) {
    return { accepted: true, price, tsMs };
  }

  const maxJumpPct = Number(options.maxInstantJumpPct || 0.01);
  const instantWindowMs = Number(options.instantWindowMs || 2500);
  const confirmTolerancePct = Number(options.confirmTolerancePct || 0.008);

  const key = String(asset).toUpperCase();
  const prev = stateMap instanceof Map ? stateMap.get(key) : stateMap[key];

  if (!prev || !(prev.price > 0)) {
    const nextState = { price, tsMs, pendingSpike: null };
    if (stateMap instanceof Map) stateMap.set(key, nextState);
    else stateMap[key] = nextState;
    return { accepted: true, price, tsMs, initialized: true };
  }

  // Reject genuinely stale out-of-order replays (> 5s older to tolerate minor client-vs-exchange clock skew)
  if (tsMs < (prev.tsMs - 5000)) {
    return { accepted: false, reason: 'STALE_OUT_OF_ORDER_TICK', price: prev.price, tsMs: prev.tsMs };
  }

  const effectiveTsMs = Math.max(tsMs, prev.tsMs);
  const dt = Math.max(0, effectiveTsMs - prev.tsMs);
  const relJump = Math.abs(price - prev.price) / prev.price;

  if (relJump > maxJumpPct && dt < instantWindowMs) {
    const pending = prev.pendingSpike;
    if (pending && (effectiveTsMs - pending.tsMs) <= 3000) {
      const sameDirection =
        (pending.price > prev.price && price > prev.price) ||
        (pending.price < prev.price && price < prev.price);
      const nearPending = Math.abs(price - pending.price) / pending.price <= confirmTolerancePct;
      if (sameDirection && (nearPending || relJump > maxJumpPct)) {
        const confirmedState = { price, tsMs: effectiveTsMs, pendingSpike: null };
        if (stateMap instanceof Map) stateMap.set(key, confirmedState);
        else stateMap[key] = confirmedState;
        return { accepted: true, confirmedSpike: true, price, tsMs: effectiveTsMs };
      }
    }
    prev.pendingSpike = { price, tsMs: effectiveTsMs };
    return {
      accepted: false,
      reason: `FLASH_SPIKE_SHIELD (${key}: ${prev.price} -> ${price} in ${dt}ms)`,
      price: prev.price,
      tsMs: prev.tsMs
    };
  }

  const updatedState = { price, tsMs: effectiveTsMs, pendingSpike: null };
  if (stateMap instanceof Map) stateMap.set(key, updatedState);
  else stateMap[key] = updatedState;
  return { accepted: true, price, tsMs: effectiveTsMs };
}

/**
 * Computes institutional risk-synchronized position sizing so `riskUSD` matches true Stop-Loss distance,
 * caps exposure strictly inside configured `marginUSD * leverage`, and minimizes excessive notional fees.
 */
export function computeRiskSyncedSizing({ marginUSD = 20, leverage = 20, entryPrice, stopLossPrice, accountBalance = 2000 }) {
  const entry = Number(entryPrice) || 0;
  const sl = Number(stopLossPrice) || 0;
  const lev = Math.max(1, Number(leverage) || 20);
  const maxMargin = Math.max(5, Number(marginUSD) || 20);
  const bal = Math.max(50, Number(accountBalance) || 2000);
  if (entry <= 0) return { posSize: 0, notional: 0, marginUsed: maxMargin, actualRiskUSD: maxMargin };

  const maxNotional = +(maxMargin * lev).toFixed(2);
  const slDist = sl > 0 ? Math.abs(entry - sl) : 0;

  let desiredNotional = maxNotional;
  if (slDist > 0) {
    // True account risk budget: bounded to 1.5% of account equity and never exceeding configured margin cap
    const riskBudgetUSD = Math.max(5, +(Math.min(maxMargin, bal * 0.015)).toFixed(2));
    const rawPosByRisk = riskBudgetUSD / slDist;
    const riskNotional = rawPosByRisk * entry;
    desiredNotional = Math.min(maxNotional, Math.max(50, riskNotional));
  }

  const rawPos = desiredNotional / entry;
  const posSize = entry >= 1000
    ? +rawPos.toFixed(6)
    : (entry >= 1 ? +rawPos.toFixed(4) : (entry >= 0.01 ? +rawPos.toFixed(2) : Math.max(1, Math.round(rawPos))));
  const notional = +(posSize * entry).toFixed(2);
  const marginUsed = +(notional / lev).toFixed(2);
  const actualRiskUSD = slDist > 0 ? Math.max(1, +(posSize * slDist).toFixed(2)) : marginUsed;

  return { posSize, notional, marginUsed, actualRiskUSD };
}

/**
 * Evaluates today's (IST UTC+05:30) closed trades to enforce a daily loss / churn pause
 * and prevent choppy sessions from bleeding brokerage fees and consecutive losses.
 */
export function computeDailyDrawdownStatus(closedTrades = [], nowMs = Date.now(), maxDailyLossR = -2.0, maxDailyTrades = 6) {
  const IST_OFFSET_MS = 5.5 * 3600 * 1000;
  const todayIst = new Date(toEpochMs(nowMs) + IST_OFFSET_MS).toISOString().slice(0, 10);
  let dailyTradesCount = 0;
  let dailyNetR = 0;
  let dailyNetUSD = 0;

  if (Array.isArray(closedTrades)) {
    for (const t of closedTrades) {
      if (!t || (t.status && t.status !== 'CLOSED')) continue;
      let meta = {};
      if (typeof t.strategy === 'string' && t.strategy.startsWith('{')) {
        try { meta = JSON.parse(t.strategy); } catch (e) {}
      }
      const rawTs = t.closedAt ?? meta.closedAt ?? t.closed_at ?? t.created_at;
      if (!rawTs) continue;
      const closedMs = toEpochMs(rawTs, 0);
      if (!closedMs) continue;
      const tradeIst = new Date(closedMs + IST_OFFSET_MS).toISOString().slice(0, 10);
      if (tradeIst !== todayIst) continue;

      dailyTradesCount++;
      const netUsd = Number(t.pnlUSD ?? t.pnl_usd ?? 0);
      const riskUsd = Number(t.riskUSD ?? t.risk_usd ?? 0);
      const rVal = t.rMultiple !== undefined && t.rMultiple !== null
        ? Number(t.rMultiple)
        : (t.r_multiple !== undefined && t.r_multiple !== null ? Number(t.r_multiple) : (riskUsd > 0 ? netUsd / riskUsd : 0));
      dailyNetUSD += netUsd;
      dailyNetR += Number.isFinite(rVal) ? rVal : 0;
    }
  }

  dailyNetR = +dailyNetR.toFixed(2);
  dailyNetUSD = +dailyNetUSD.toFixed(2);
  const hitLossCap = dailyNetR <= maxDailyLossR;
  const hitTradeCap = dailyTradesCount >= maxDailyTrades;
  const paused = hitLossCap || hitTradeCap;
  const reason = hitLossCap
    ? `Daily loss guard reached (${dailyNetR}R <= ${maxDailyLossR}R today)`
    : (hitTradeCap ? `Daily trade quality cap reached (${dailyTradesCount}/${maxDailyTrades} trades today)` : null);

  return { paused, dailyTradesCount, dailyNetR, dailyNetUSD, reason };
}

/**
 * Evaluates 5M BTC benchmark candles to detect severe cascades cleanly:
 * - Blocks new counter-cascade entries when 5M move >= 1.8%
 * - Triggers Smart Shield early exit on mature (>= 3m), losing (<= -0.35R) positions ONLY on severe >= 2.6% surges/dumps
 */
export function evaluateBtcCascadeShock(btcCandles5M) {
  if (!Array.isArray(btcCandles5M) || btcCandles5M.length < 3) {
    return { dropPct: 0, pumpPct: 0, blockDirection: null, cutDirection: null };
  }
  const lastCandle = btcCandles5M[btcCandles5M.length - 1];
  const prevCandle = btcCandles5M[btcCandles5M.length - 2];
  const prev2Candle = btcCandles5M[btcCandles5M.length - 3];
  const openRef = Number(prevCandle?.open || prev2Candle?.open || 0);
  const currentRef = Number(lastCandle?.close || 0);
  if (!(openRef > 0) || !(currentRef > 0)) {
    return { dropPct: 0, pumpPct: 0, blockDirection: null, cutDirection: null };
  }
  const pctMove = ((currentRef - openRef) / openRef) * 100;
  const dropPct = pctMove < 0 ? +Math.abs(pctMove).toFixed(2) : 0;
  const pumpPct = pctMove > 0 ? +pctMove.toFixed(2) : 0;
  const blockDirection = dropPct >= 1.8 ? 'LONG' : (pumpPct >= 1.8 ? 'SHORT' : null);
  const cutDirection = dropPct >= 2.6 ? 'LONG' : (pumpPct >= 2.6 ? 'SHORT' : null);
  return { dropPct, pumpPct, blockDirection, cutDirection };
}

/**
 * Canonical BTC strong macro trend classifier (shared identically across browser & all daemons).
 */
export function isStrongBtcMacro(htfTrend, minAdx = 24) {
  return !!(htfTrend && !htfTrend.isChop && (Number(htfTrend.adx) || 0) >= minAdx);
}

/**
 * Computes fast 1H BTC directional impulse (4h change + EMA12/26 alignment) so V-reversals
 * block counter-trend altcoin traps even while lagging 1H EMA50/200 still reads UNCLEAR.
 */
export function computeBtcImpulseDirection(btc1HCandles) {
  if (!Array.isArray(btc1HCandles) || btc1HCandles.length < 14) return null;
  const closes = btc1HCandles.map(c => Number(c.close) || 0);
  const calcEma = (vals, p) => {
    const k = 2 / (p + 1);
    let e = vals[0];
    for (let i = 1; i < vals.length; i++) e = vals[i] * k + e * (1 - k);
    return e;
  };
  const ema12 = calcEma(closes, 12);
  const ema26 = calcEma(closes, 26);
  const latest = closes[closes.length - 1];
  const ref4h = Number(btc1HCandles[Math.max(0, btc1HCandles.length - 5)]?.open || closes[0]);
  if (!(ref4h > 0) || !(latest > 0)) return null;
  const pct4h = ((latest - ref4h) / ref4h) * 100;

  if (pct4h >= 2.0 && latest > ema12 && ema12 >= ema26) return 'BULLISH';
  if (pct4h <= -2.0 && latest < ema12 && ema12 <= ema26) return 'BEARISH';
  return null;
}

/**
 * Classifies active 1H BTC trend regimes (strongBull / strongBear) using EMA12/26,
 * 6-hour directional impulse, and ADX so counter-BTC falling knives / tops are blocked.
 */
export function computeBtcRegime(btc1HCandles, adxVal = null) {
  if (!Array.isArray(btc1HCandles) || btc1HCandles.length < 14) {
    return { strongBull: false, strongBear: false, chg6h: 0 };
  }
  const closes = btc1HCandles.map(c => Number(c.close) || 0);
  const calcEma = (vals, p) => {
    const k = 2 / (p + 1);
    let e = vals[0];
    for (let i = 1; i < vals.length; i++) e = vals[i] * k + e * (1 - k);
    return e;
  };
  const ema12 = calcEma(closes, 12);
  const ema26 = calcEma(closes, 26);
  const latest = closes[closes.length - 1];
  const ref6h = Number(btc1HCandles[Math.max(0, btc1HCandles.length - 7)]?.open || closes[0]);
  const chg6h = ref6h > 0 ? +(((latest - ref6h) / ref6h) * 100).toFixed(2) : 0;
  const adx = Number(adxVal) || 0;

  const strongBull = (ema12 > ema26 && latest > ema26 && (adx >= 22 || chg6h >= 1.5)) || chg6h >= 2.5;
  const strongBear = (ema12 < ema26 && latest < ema26 && (adx >= 22 || chg6h <= -1.5)) || chg6h <= -2.5;
  return { strongBull, strongBear, chg6h };
}

/**
 * Caps correlated live basket exposure (max 2 concurrent crypto positions by default unless test override >= 900).
 */
export function getEffectiveMaxTrades(configuredMax = 2, basketCap = 2) {
  const n = Math.max(1, parseInt(configuredMax, 10) || 2);
  if (n >= 900) return n;
  return Math.min(n, basketCap);
}

/**
 * Evaluates whether a trade or signal qualifies for Profit-Protect Breakeven promotion.
 * Waits until +1.50R (75% of a 1:2 move) and locks +0.40R (min +0.40%), rescuing stalling runners without choking winners.
 */
export function evaluateBreakevenPromotion({
  entryPrice,
  initialStopLoss,
  currentStopLoss,
  targetPrice = 0,
  direction = 'LONG',
  highOrPrice,
  triggerR = 1.5,
  lockR = 0.4,
  minLockPct = 0.004
} = {}) {
  const entry = Number(entryPrice) || 0;
  const initSl = Number(initialStopLoss || currentStopLoss) || 0;
  const curSl = Number(currentStopLoss) || 0;
  const tp = Number(targetPrice) || 0;
  const priceCheck = Number(highOrPrice) || 0;
  if (!(entry > 0) || !(initSl > 0) || !(priceCheck > 0)) {
    return { promoted: false, level: curSl };
  }

  const initRiskDist = Math.abs(entry - initSl);
  if (!(initRiskDist > 0)) return { promoted: false, level: curSl };

  const isLong = String(direction).toUpperCase() === 'LONG';
  const triggerDist = initRiskDist * triggerR;
  const reachedTrigger = isLong
    ? (priceCheck >= entry + triggerDist)
    : (priceCheck <= entry - triggerDist);
  if (!reachedTrigger) return { promoted: false, level: curSl };

  const lockDist = Math.max(initRiskDist * lockR, entry * minLockPct);
  const rawLevel = isLong ? (entry + lockDist) : (entry - lockDist);
  const decimals = entry >= 1000 ? 2 : (entry >= 1 ? 4 : (entry >= 0.01 ? 6 : 8));
  const beLevel = +rawLevel.toFixed(decimals);

  const tightens = tp > 0
    ? (isLong ? (beLevel > curSl && beLevel < tp) : (beLevel < curSl && beLevel > tp))
    : (isLong ? beLevel > curSl : beLevel < curSl);

  return tightens ? { promoted: true, level: beLevel } : { promoted: false, level: curSl };
}

/**
 * Prevents stacking correlated same-direction crypto positions (which turns a single BTC dip into -3R loss).
 * Permits at most 1 same-direction trade in choppy/neutral BTC regimes, and max 2 when BTC macro trend is strong.
 */
export function canOpenCorrelatedPosition(openPositions = [], proposedAsset, proposedDirection = 'LONG', options = {}) {
  const list = Array.isArray(openPositions) ? openPositions : [];
  const dir = String(proposedDirection || 'LONG').toUpperCase();
  const configuredMax = options.configuredMax ?? 2;
  const basketCap = options.basketCap ?? 2;
  const effectiveMax = getEffectiveMaxTrades(configuredMax, basketCap);

  if (effectiveMax < 900 && list.length >= effectiveMax) {
    return { allowed: false, reason: 'MAX_BASKET_REACHED', effectiveMax };
  }
  if (proposedAsset && list.some(p => p && p.asset === proposedAsset)) {
    return { allowed: false, reason: 'ASSET_ALREADY_OPEN', effectiveMax };
  }

  if (effectiveMax < 900) {
    const sameDirLimit = options.btcMacroStrong ? Math.min(2, effectiveMax) : 1;
    const sameDirCount = list.filter(p => p && String(p.direction || 'LONG').toUpperCase() === dir).length;
    if (sameDirCount >= sameDirLimit) {
      return {
        allowed: false,
        reason: 'CORRELATED_BETA_LOCK',
        sameDirCount,
        sameDirLimit,
        effectiveMax
      };
    }
  }

  return { allowed: true, reason: null, effectiveMax };
}

/**
 * Strict live entry fill & anti-chasing guard.
 * Blocks entries after >12% of the target run has already occurred or if remaining R:R dropped below 1.75.
 */
export function evaluateLiveEntryFillGuard({
  direction = 'LONG',
  limitEntry,
  currentPrice,
  stopLoss,
  target,
  minRR = 2.0,
  maxChasedPct = 0.12
} = {}) {
  const isLong = String(direction).toUpperCase() === 'LONG';
  const orig = Number(limitEntry) || 0;
  const cur = Number(currentPrice) || 0;
  const sl = Number(stopLoss) || 0;
  const tp = Number(target) || 0;
  if (!(orig > 0) || !(cur > 0) || !(sl > 0) || !(tp > 0)) {
    return { allowed: false, reason: 'INVALID_LEVELS', chasedPct: 1, remRR: 0, minFillRR: 1.75 };
  }

  const inZone = isLong ? (cur > sl && cur < tp) : (cur < sl && cur > tp);
  if (!inZone) {
    return { allowed: false, reason: 'OUT_OF_ZONE', chasedPct: 1, remRR: 0, minFillRR: 1.75 };
  }

  const totalRun = Math.abs(tp - orig);
  const chasedDist = isLong ? Math.max(0, cur - orig) : Math.max(0, orig - cur);
  const chasedPct = totalRun > 0 ? +(chasedDist / totalRun).toFixed(4) : 1;
  const remRisk = Math.abs(cur - sl);
  const remReward = Math.abs(tp - cur);
  const remRR = remRisk > 0 ? +(remReward / remRisk).toFixed(2) : 0;
  const minFillRR = Math.max(1.75, +((Number(minRR) || 2.0) - 0.25).toFixed(2));

  if (chasedPct > maxChasedPct || remRR < minFillRR) {
    return { allowed: false, reason: 'CHASE_OR_RR_DECAY', chasedPct, remRR, minFillRR };
  }

  return { allowed: true, reason: null, chasedPct, remRR, minFillRR };
}
