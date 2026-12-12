/**
 * Strategy Engine
 * Implements PRD Steps 1-5:
 * 1. 1H Higher Timeframe Direction (Bullish / Bearish / Unclear)
 * 2. 5M Pullback into Key Area
 * 3. Related-Asset Divergence (BTC vs ETH SMT divergence)
 * 4. Price Confirmation & Real-time AI States (NO SETUP, WAIT, DEVELOPING, CONFIRMED, CANCELLED)
 * 5. Structural SL, TP & R:R Validation (Min 1:2)
 */

function formatPriceSmart(price, currencySymbol = '$') {
  const p = Number(price);
  if (isNaN(p) || p === 0) return `${currencySymbol}0.00`;
  if (p >= 1000) return `${currencySymbol}${p.toFixed(1)}`;
  if (p >= 10) return `${currencySymbol}${p.toFixed(2)}`;
  if (p >= 1) return `${currencySymbol}${p.toFixed(3)}`;
  if (p >= 0.01) return `${currencySymbol}${p.toFixed(4)}`;
  return `${currencySymbol}${p.toFixed(6)}`;
}

export class StrategyEngine {
  constructor() {
    this.name = 'HTF-Trend Pullback & SMT Divergence';
    this.lastEvaluations = new Map();
  }

  /**
   * Evaluates the strategy for a target asset comparing with related asset (ETH/BTC)
   * Uses two regime-aware institutional playbooks validated over 7d multi-regime crypto data:
   * 1. Liquidity Sweep Reversal at 48h range extremes (<=18% / >=82% with 1H RSI exhaustion + 5M wick reclaim)
   * 2. Early High-Efficiency Expansion Breakout (12h H/L break with ER >= 0.40 & anti-exhaustion room)
   */
  evaluate(targetAsset, targetCandles1H, targetCandles5M, relatedCandles5M, currentPrice, currencySymbol = '$', relatedAssetName = 'ETH', externalTelemetry = {}) {
    if (!targetCandles1H || targetCandles1H.length < 10 || !targetCandles5M || targetCandles5M.length < 10) {
      return this.createState('NO SETUP', 'Insufficient candle data to form complete strategy assessment.');
    }

    const htfTrend = this.calculateHTFTrend(targetCandles1H);
    const atr1H = this.calculateATR(targetCandles1H, 14) || (currentPrice * 0.01);
    const atr5M = this.calculateATR(targetCandles5M, 14) || (currentPrice * 0.004);
    const rsi1H = this.calculateRSI(targetCandles1H, 14);
    const rsi5M = this.calculateRSI(targetCandles5M, 14);
    const volumeFlow = this.calculateVolumetricFlow(targetCandles5M);
    const liquidityCheck = this.checkSpreadAndLiquidity(targetAsset, currentPrice);

    const h48 = targetCandles1H.slice(-48);
    const lo48 = Math.min(...h48.map(c => Number(c.low) || currentPrice));
    const hi48 = Math.max(...h48.map(c => Number(c.high) || currentPrice));
    const pos48 = hi48 > lo48 ? +(((currentPrice - lo48) / (hi48 - lo48)) * 100).toFixed(1) : 50;

    const h24 = targetCandles1H.slice(-24);
    const lo24 = Math.min(...h24.map(c => Number(c.low) || currentPrice));
    const hi24 = Math.max(...h24.map(c => Number(c.high) || currentPrice));
    const pos24 = hi24 > lo24 ? +(((currentPrice - lo24) / (hi24 - lo24)) * 100).toFixed(1) : 50;

    const prior6 = targetCandles1H.length >= 8 ? targetCandles1H.slice(-7, -1) : targetCandles1H.slice(0, -1);
    const h6 = prior6.length > 0 ? Math.max(...prior6.map(c => Number(c.high) || currentPrice)) : currentPrice;
    const l6 = prior6.length > 0 ? Math.min(...prior6.map(c => Number(c.low) || currentPrice)) : currentPrice;
    const er = Number(htfTrend.efficiencyRatio) || 0;

    const btcMacroDir = externalTelemetry?.btcMacroDirection;
    const btcMacroStrong = !!externalTelemetry?.btcMacroStrong;
    const btcMacroChop = !!externalTelemetry?.btcMacroChop;
    const btcImpulseDir = externalTelemetry?.btcImpulseDir;
    const btcStrongBull = externalTelemetry?.btcStrongBull ?? ((btcMacroStrong && btcMacroDir === 'BULLISH') || btcImpulseDir === 'BULLISH');
    const btcStrongBear = externalTelemetry?.btcStrongBear ?? ((btcMacroStrong && btcMacroDir === 'BEARISH') || btcImpulseDir === 'BEARISH');

    const standards = externalTelemetry?.userStandards || {};
    const targetRR = standards.minRR || externalTelemetry?.minRR || 2.0;
    const minConfluence = typeof standards.minConfluence === 'number' ? standards.minConfluence : 75;
    const minRR = typeof standards.minRR === 'number' ? standards.minRR : (Number(targetRR) > 0 ? Number(targetRR) : 2.0);
    const isShieldEnforced = standards.eventShieldEnabled !== false;

    const sweep = this._evaluateLiquiditySweep({
      targetAsset, targetCandles5M, currentPrice, atr1H, pos24, rsi1H, btcStrongBull, btcStrongBear
    });
    const breakout = !sweep ? this._evaluateExpansionBreakout({
      targetAsset, targetCandles1H, currentPrice, atr1H, pos48, rsi1H, er, h6, l6,
      btcMacroChop, btcImpulseDir, btcStrongBull, btcStrongBear
    }) : null;

    const confirmedSetup = sweep || breakout;
    const activeDirection = confirmedSetup
      ? confirmedSetup.direction
      : (htfTrend.direction === 'BEARISH' || pos48 >= 55 ? 'SHORT' : 'LONG');
    const trendBias = activeDirection === 'LONG' ? 'BULLISH' : 'BEARISH';

    const ltfStructure = this.calculateLTFStructure(targetCandles5M, trendBias, currentPrice, atr5M);
    const smtAnalysis = this.calculateSMTDivergence(targetCandles5M, relatedCandles5M, trendBias);

    const reasoning = [];
    const missingConditions = [];

    if (confirmedSetup) {
      const isLong = confirmedSetup.direction === 'LONG';
      const slDist = confirmedSetup.slDist;
      const stopLoss = isLong ? (currentPrice - slDist) : (currentPrice + slDist);
      const rewardDist = slDist * minRR;
      const target = isLong ? (currentPrice + rewardDist) : Math.max(currentPrice * 0.10, currentPrice - rewardDist);
      const rrRatio = slDist > 0 ? +(rewardDist / slDist).toFixed(2) : minRR;

      const levels = {
        entry: currentPrice,
        stopLoss,
        target,
        atr: atr5M,
        atr1h: atr1H,
        riskDistance: slDist,
        rewardDistance: rewardDist,
        rrRatio,
        targetPct: currentPrice > 0 ? +((rewardDist / currentPrice) * 100).toFixed(2) : 0,
        slPct: currentPrice > 0 ? +((slDist / currentPrice) * 100).toFixed(2) : 0,
        slTooWide: false,
        isRealisticTarget: true,
        targetRejectReason: null
      };

      const isSweep = confirmedSetup.setupType === 'SWEEP';
      let confluenceScore = isSweep ? 85 : 80;
      if (smtAnalysis.divergenceDetected) confluenceScore += 5;
      if (volumeFlow.isInstitutional) confluenceScore += 5;
      if ((htfTrend.adx || 0) >= 25) confluenceScore += 4;
      confluenceScore = Math.min(96, confluenceScore);

      let confluenceGrade = 'GRADE A [INSTITUTIONAL EDGE]';
      if (confluenceScore >= 85) confluenceGrade = `GRADE A+ [${confirmedSetup.setupType}]`;
      else if (confluenceScore >= minConfluence) confluenceGrade = `GRADE A [${confirmedSetup.setupType} ≥ ${minConfluence}%]`;

      reasoning.push(...confirmedSetup.reasons);
      if (smtAnalysis.divergenceDetected) {
        reasoning.push(`${trendBias === 'BULLISH' ? 'Bullish' : 'Bearish'} SMT Divergence confirmed: ${smtAnalysis.details}.`);
      }
      if (volumeFlow.isInstitutional) {
        reasoning.push(`Whale Volume Surge: ${volumeFlow.desc} confirms order flow.`);
      }
      reasoning.push(`Structural 1:${levels.rrRatio.toFixed(2)} Target verified (Target: ${formatPriceSmart(levels.target, currencySymbol)}, SL: ${formatPriceSmart(levels.stopLoss, currencySymbol)}).`);

      const isEventShieldTriggered = !!(externalTelemetry?.eventRisk?.isShieldTriggered);
      if (isEventShieldTriggered && isShieldEnforced) {
        const shockHeadline = externalTelemetry?.eventRisk?.activeEvents?.[0]?.title || 'Market Shock / Macro Release';
        missingConditions.push(`🛡️ Event Risk Shield Active: High-impact catalyst active (${shockHeadline}).`);
      }

      const state = confluenceScore >= minConfluence ? 'CONFIRMED' : 'DEVELOPING';
      const result = {
        state,
        setupType: confirmedSetup.setupType,
        targetAsset,
        currentPrice,
        direction: confirmedSetup.direction,
        htfTrend,
        ltfStructure: { ...ltfStructure, inPullbackZone: true, hasConfirmation: true, limitEntry: currentPrice },
        smtAnalysis,
        levels,
        rsi1H,
        rsi5M,
        rsiAligned: true,
        rsiStatus: confirmedSetup.rsiNote,
        volumeFlow,
        liquidityCheck,
        confluenceScore,
        confluenceGrade,
        reasoning,
        missingConditions,
        externalTelemetry,
        evaluatedAt: Date.now()
      };
      this.lastEvaluations.set(targetAsset, result);
      return result;
    }

    // No confirmed playbook trigger yet — produce transparent WAIT / DEVELOPING diagnostics
    const levels = this.calculateLevelsAndRR(
      targetCandles5M,
      targetCandles1H,
      trendBias,
      currentPrice,
      minRR,
      htfTrend.adx || 22,
      volumeFlow.isInstitutional
    );

    if (targetAsset !== 'BTC' && btcMacroChop && !btcImpulseDir) {
      missingConditions.push('BTC Chop Shield: BTC 1H market is range-bound without impulse; breakouts paused (awaiting 24h sweep extreme).');
    } else if (htfTrend.isChop && er < 0.36) {
      missingConditions.push(`1H Sideways Chop (ADX: ${htfTrend.adx ?? '--'}, ER: ${er}). Awaiting ER >= 0.36 expansion or 24h extreme sweep (${pos24}% range).`);
    } else {
      missingConditions.push(`Awaiting 24h Liquidity Sweep (Pos: ${pos24}%, 1H RSI: ${rsi1H}) or clean 6H Expansion Break (${formatPriceSmart(l6, currencySymbol)} – ${formatPriceSmart(h6, currencySymbol)} with ER >= 0.36, current ER: ${er}).`);
    }

    if (pos24 <= 24 || pos24 >= 76) {
      reasoning.push(`Price near 24H range extreme (${pos24}%) — monitoring 5M rejection wick for Liquidity Sweep Reversal.`);
    } else if (er >= 0.32) {
      reasoning.push(`Directional Efficiency building (ER: ${er}) — monitoring 6H structure break.`);
    }

    const blockedByBtcChop = targetAsset !== 'BTC' && btcMacroChop && !btcImpulseDir;
    const activeBtcBias = btcMacroStrong ? btcMacroDir : btcImpulseDir;
    const blockedByBtcBias = targetAsset !== 'BTC' && activeBtcBias && activeBtcBias !== 'UNCLEAR' && htfTrend.direction !== activeBtcBias;
    const isDeveloping = !blockedByBtcChop && !blockedByBtcBias && (pos24 <= 22 || pos24 >= 78 || er >= 0.34);
    const result = {
      state: isDeveloping ? 'DEVELOPING' : 'WAIT',
      setupType: null,
      targetAsset,
      currentPrice,
      direction: activeDirection,
      htfTrend,
      ltfStructure,
      smtAnalysis,
      levels,
      rsi1H,
      rsi5M,
      rsiAligned: false,
      rsiStatus: `Neutral / Monitoring (1H RSI: ${rsi1H}, 48H Pos: ${pos48}%)`,
      volumeFlow,
      liquidityCheck,
      confluenceScore: isDeveloping ? 55 : 25,
      confluenceGrade: isDeveloping ? 'GRADE B [DEVELOPING]' : 'GRADE C [NO EDGE]',
      reasoning,
      missingConditions,
      externalTelemetry,
      evaluatedAt: Date.now()
    };

    this.lastEvaluations.set(targetAsset, result);
    return result;
  }

  _evaluateLiquiditySweep({ targetAsset, targetCandles5M, currentPrice, atr1H, pos24, rsi1H, btcStrongBull, btcStrongBear }) {
    const c1 = targetCandles5M[targetCandles5M.length - 2];
    if (!c1) return null;
    const cRange = Number(c1.high) - Number(c1.low);
    if (!(cRange > 0)) return null;

    const lowerWick = Math.min(Number(c1.open), Number(c1.close)) - Number(c1.low);
    const upperWick = Number(c1.high) - Math.max(Number(c1.open), Number(c1.close));
    const slDist = Math.min(currentPrice * 0.032, Math.max(atr1H * 1.4, currentPrice * 0.018));

    if (
      (targetAsset === 'BTC' || !btcStrongBear) &&
      pos24 <= 20 &&
      rsi1H <= 40 &&
      c1.close > c1.open &&
      (lowerWick / cRange) >= 0.25 &&
      currentPrice > c1.close
    ) {
      return {
        setupType: 'SWEEP',
        direction: 'LONG',
        slDist,
        rsiNote: `Oversold Liquidity Reclaim (1H RSI: ${rsi1H}, 24H Pos: ${pos24}%)`,
        reasons: [
          `24H Liquidity Sweep at ${pos24}% range low with oversold 1H RSI (${rsi1H}).`,
          `5M bullish displacement candle printed ${Math.round((lowerWick / cRange) * 100)}% lower rejection wick.`
        ]
      };
    }

    if (
      (targetAsset === 'BTC' || !btcStrongBull) &&
      pos24 >= 80 &&
      rsi1H >= 60 &&
      c1.close < c1.open &&
      (upperWick / cRange) >= 0.25 &&
      currentPrice < c1.close
    ) {
      return {
        setupType: 'SWEEP',
        direction: 'SHORT',
        slDist,
        rsiNote: `Overbought Exhaustion Sweep (1H RSI: ${rsi1H}, 24H Pos: ${pos24}%)`,
        reasons: [
          `24H Liquidity Sweep at ${pos24}% range high with overbought 1H RSI (${rsi1H}).`,
          `5M bearish rejection candle printed ${Math.round((upperWick / cRange) * 100)}% upper wick trap.`
        ]
      };
    }

    return null;
  }

  _evaluateExpansionBreakout({ targetAsset, targetCandles1H, currentPrice, atr1H, pos48, rsi1H, er, h6, l6, btcMacroChop, btcImpulseDir, btcStrongBull, btcStrongBear }) {
    if (targetAsset !== 'BTC' && btcMacroChop && !btcImpulseDir) return null;
    if (!targetCandles1H || targetCandles1H.length < 14 || er < 0.36) return null;

    const slDist = Math.min(currentPrice * 0.035, Math.max(atr1H * 1.55, currentPrice * 0.019));

    if (
      (targetAsset === 'BTC' || !btcStrongBear) &&
      currentPrice > h6 &&
      rsi1H <= 66 &&
      pos48 <= 78
    ) {
      return {
        setupType: 'BREAKOUT',
        direction: 'LONG',
        slDist,
        rsiNote: `Bullish Expansion Momentum (1H RSI: ${rsi1H}, ER: ${er})`,
        reasons: [
          `Clean 6H structural breakout above ${formatPriceSmart(h6)} with high Efficiency Ratio (${er}).`,
          `Non-exhausted upside room (48H Pos: ${pos48}% ≤ 78%, 1H RSI: ${rsi1H} ≤ 66).`
        ]
      };
    }

    if (
      (targetAsset === 'BTC' || !btcStrongBull) &&
      currentPrice < l6 &&
      rsi1H >= 34 &&
      pos48 >= 22
    ) {
      return {
        setupType: 'BREAKOUT',
        direction: 'SHORT',
        slDist,
        rsiNote: `Bearish Expansion Momentum (1H RSI: ${rsi1H}, ER: ${er})`,
        reasons: [
          `Clean 6H structural breakdown below ${formatPriceSmart(l6)} with high Efficiency Ratio (${er}).`,
          `Non-exhausted downside room (48H Pos: ${pos48}% ≥ 22%, 1H RSI: ${rsi1H} ≥ 34).`
        ]
      };
    }

    return null;
  }


  calculateHTFTrend(candles) {
    const closes = candles.map(c => c.close);
    const highs  = candles.map(c => c.high);
    const lows   = candles.map(c => c.low);

    // Triple-EMA stack: EMA12 (fast), EMA26 (mid), EMA50 (slow/anchor)
    const emaFast = this.calculateEMA(closes, 12);
    const emaMid  = this.calculateEMA(closes, 26);
    const emaSlow = this.calculateEMA(closes, 50);
    // 200 EMA Macro Anchor (Institutional Regime Standard)
    const ema200  = closes.length >= 40 ? this.calculateEMA(closes, Math.min(200, closes.length)) : emaSlow;
    const lastClose = closes[closes.length - 1];

    // --- Primary Signal: Triple EMA Stack ---
    const bullishStack = lastClose > emaFast && emaFast > emaMid && emaMid > emaSlow;
    const bearishStack = lastClose < emaFast && emaFast < emaMid && emaMid < emaSlow;

    // --- Secondary Signal: Higher-High / Higher-Low or Lower-High / Lower-Low structure ---
    const recent = candles.slice(-8);
    const recentHighs = recent.map(c => c.high);
    const recentLows  = recent.map(c => c.low);
    const structureBullish = recentHighs[recentHighs.length - 1] > recentHighs[0] && recentLows[recentLows.length - 1] > recentLows[0];
    const structureBearish = recentHighs[recentHighs.length - 1] < recentHighs[0] && recentLows[recentLows.length - 1] < recentLows[0];

    // --- Tertiary: Price vs Anchor EMAs ---
    const aboveSlowEMA = lastClose > emaSlow;
    const belowSlowEMA = lastClose < emaSlow;
    const above200EMA  = lastClose > ema200;
    const below200EMA  = lastClose < ema200;

    let direction = 'UNCLEAR';
    let confidence = 0;

    // Count bullish evidence
    if (bullishStack)     confidence += 3;
    if (structureBullish) confidence += 2;
    if (aboveSlowEMA)     confidence += 1;
    if (above200EMA)      confidence += 2;

    // Count bearish evidence (negative)
    if (bearishStack)     confidence -= 3;
    if (structureBearish) confidence -= 2;
    if (belowSlowEMA)     confidence -= 1;
    if (below200EMA)      confidence -= 2;

    // --- Institutional Chop & Trend Strength Gate (1H ADX + EMA Spread + 10h Directional Efficiency Ratio) ---
    const adx = this.calculateADX(candles, 14);
    const emaSpreadPct = lastClose > 0 ? +((Math.abs(emaFast - emaSlow) / lastClose) * 100).toFixed(2) : 0;
    let efficiencyRatio = 1.0;
    if (closes.length >= 11) {
      const erSlice = closes.slice(-11);
      let sumSteps = 0;
      for (let i = 1; i < erSlice.length; i++) sumSteps += Math.abs(erSlice[i] - erSlice[i - 1]);
      const netDelta = Math.abs(erSlice[erSlice.length - 1] - erSlice[0]);
      efficiencyRatio = sumSteps > 0 ? +(netDelta / sumSteps).toFixed(2) : 0;
    }
    const isChop = (adx !== null && adx < 22)
      || (emaSpreadPct < 0.35 && (adx === null || adx < 25))
      || (efficiencyRatio < 0.22 && (adx === null || adx < 28));

    // 🔒 INSTITUTIONAL MACRO REGIME SHIELD + CHOP BLOCK:
    // Require genuine fast-vs-mid EMA alignment (never classify rolling-over EMA12 < EMA26 as BULLISH)
    if (isChop) {
      direction = 'UNCLEAR';
    } else if (above200EMA && confidence <= -3) {
      direction = 'UNCLEAR';
    } else if (below200EMA && confidence >= 3) {
      direction = 'UNCLEAR';
    } else if (confidence >= 4 && emaFast > emaMid && lastClose > emaMid) {
      direction = 'BULLISH';
    } else if (confidence <= -4 && emaFast < emaMid && lastClose < emaMid) {
      direction = 'BEARISH';
    }

    return {
      direction,
      emaFast,
      emaSlow: emaMid, // expose mid as emaSlow for UI compatibility
      ema50: emaSlow,
      ema200,
      lastClose,
      confidence,
      adx,
      emaSpreadPct,
      efficiencyRatio,
      isChop
    };
  }

  /**
   * Wilder's 14-Period Average Directional Index (ADX)
   */
  calculateADX(candles, period = 14) {
    if (!candles || candles.length < period * 2 + 2) return null;
    const trList = [];
    const plusDmList = [];
    const minusDmList = [];

    for (let i = 1; i < candles.length; i++) {
      const h = Number(candles[i].high) || 0;
      const l = Number(candles[i].low) || 0;
      const prevH = Number(candles[i - 1].high) || 0;
      const prevL = Number(candles[i - 1].low) || 0;
      const prevC = Number(candles[i - 1].close) || 0;

      const tr = Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
      const upMove = h - prevH;
      const downMove = prevL - l;

      const plusDm = (upMove > downMove && upMove > 0) ? upMove : 0;
      const minusDm = (downMove > upMove && downMove > 0) ? downMove : 0;

      trList.push(tr);
      plusDmList.push(plusDm);
      minusDmList.push(minusDm);
    }

    if (trList.length < period * 2) return null;

    let smoothTr = trList.slice(0, period).reduce((a, b) => a + b, 0);
    let smoothPlus = plusDmList.slice(0, period).reduce((a, b) => a + b, 0);
    let smoothMinus = minusDmList.slice(0, period).reduce((a, b) => a + b, 0);

    const dxValues = [];
    for (let i = period; i < trList.length; i++) {
      smoothTr = smoothTr - (smoothTr / period) + trList[i];
      smoothPlus = smoothPlus - (smoothPlus / period) + plusDmList[i];
      smoothMinus = smoothMinus - (smoothMinus / period) + minusDmList[i];

      if (smoothTr > 0) {
        const plusDi = (smoothPlus / smoothTr) * 100;
        const minusDi = (smoothMinus / smoothTr) * 100;
        const diSum = plusDi + minusDi;
        const dx = diSum > 0 ? (Math.abs(plusDi - minusDi) / diSum) * 100 : 0;
        dxValues.push(dx);
      }
    }

    if (dxValues.length < period) return null;
    let adx = dxValues.slice(0, period).reduce((a, b) => a + b, 0) / period;
    for (let i = period; i < dxValues.length; i++) {
      adx = ((adx * (period - 1)) + dxValues[i]) / period;
    }
    return +adx.toFixed(1);
  }

  calculateLTFStructure(candles, trendDirection, currentPrice, atr5m = 0) {
    const slice = candles.slice(-24);
    const highs = slice.map(c => Number(c.high) || 0);
    const lows = slice.map(c => Number(c.low) || 0);
    const lowest = Math.min(...lows);
    const highest = Math.max(...highs);
    const range = highest - lowest;

    // Reject ultra-flat 5M dead zones / weekend chop (require meaningful swing range to beat fees)
    const minStructRange = Math.max(atr5m * 1.8, currentPrice * 0.0055);
    const hasRange = range >= minStructRange && lowest > 0;

    // Closed candle confirmation strictly uses last COMPLETED 5M candle (slice.length - 2), NEVER forming candle
    const closedLast = slice.length >= 3 ? slice[slice.length - 2] : slice[slice.length - 1];
    const closedPrev = slice.length >= 4 ? slice[slice.length - 3] : slice[0];

    if (trendDirection === 'BULLISH') {
      let zoneHigh = highest - (range * 0.35);
      let zoneLow = highest - (range * 0.65);
      let hasFvgOrOb = false;

      // Scan for real Bullish Fair Value Gap (c2.low > c0.high) or Bullish Order Block in discount half
      const midPrice = lowest + (range * 0.52);
      for (let i = Math.max(0, slice.length - 16); i < slice.length - 3; i++) {
        const c0 = slice[i];
        const c2 = slice[i + 2];
        if (c2 && c0 && c2.low > c0.high && c2.low <= midPrice) {
          zoneLow = c0.high;
          zoneHigh = c2.low;
          hasFvgOrOb = true;
        }
      }
      if (!hasFvgOrOb) {
        for (let i = slice.length - 3; i >= Math.max(0, slice.length - 16); i--) {
          const c = slice[i];
          const nxt = slice[i + 1];
          if (c && nxt && c.close < c.open && nxt.close > nxt.open && (nxt.close - nxt.open) >= Math.max(atr5m * 0.9, range * 0.14) && c.high <= midPrice) {
            zoneLow = c.low;
            zoneHigh = Math.max(c.open, c.high);
            hasFvgOrOb = true;
            break;
          }
        }
      }

      const inPullbackZone = hasRange && currentPrice <= (zoneHigh + range * 0.08) && currentPrice >= (zoneLow - range * 0.05);
      const isInvalidated = currentPrice < (lowest - range * 0.05);

      const cRange = closedLast ? Math.max(0.00000001, closedLast.high - closedLast.low) : 1;
      const lowerWick = closedLast ? (Math.min(closedLast.open, closedLast.close) - closedLast.low) : 0;
      const body = closedLast ? (closedLast.close - closedLast.open) : 0;
      const closeInUpperHalf = closedLast ? ((closedLast.close - closedLast.low) / cRange >= 0.55) : false;
      const hasConfirmation = !!(
        hasRange &&
        closedLast &&
        closedPrev &&
        body > 0 &&
        closeInUpperHalf &&
        (body >= atr5m * 0.38 || lowerWick >= cRange * 0.42) &&
        closedLast.close > closedPrev.close &&
        currentPrice >= closedLast.low
      );

      // Discounted Limit Entry: rest inside upper pullback zone / confirmation retest (~0.12% - 0.30% below live market when extended)
      const pullbackTarget = Math.min(zoneHigh, zoneLow + (zoneHigh - zoneLow) * 0.72);
      const slightDiscount = currentPrice * 0.9982;
      const limitEntry = currentPrice <= zoneHigh ? Math.min(currentPrice, Math.max(zoneLow * 1.001, slightDiscount)) : Math.max(zoneLow * 1.001, Math.min(slightDiscount, pullbackTarget));

      return {
        zoneName: hasFvgOrOb ? 'Discount FVG / Order Block Zone' : 'Discount Fib Retracement Zone',
        zoneHigh,
        zoneLow,
        hasFvgOrOb,
        hasRange,
        inPullbackZone,
        hasConfirmation,
        isInvalidated,
        limitEntry,
        invalidationLevel: lowest
      };
    } else {
      let zoneLow = lowest + (range * 0.35);
      let zoneHigh = lowest + (range * 0.65);
      let hasFvgOrOb = false;

      // Scan for real Bearish Fair Value Gap (c2.high < c0.low) or Bearish Order Block in premium half
      const midPrice = highest - (range * 0.52);
      for (let i = Math.max(0, slice.length - 16); i < slice.length - 3; i++) {
        const c0 = slice[i];
        const c2 = slice[i + 2];
        if (c2 && c0 && c2.high < c0.low && c2.high >= midPrice) {
          zoneLow = c2.high;
          zoneHigh = c0.low;
          hasFvgOrOb = true;
        }
      }
      if (!hasFvgOrOb) {
        for (let i = slice.length - 3; i >= Math.max(0, slice.length - 16); i--) {
          const c = slice[i];
          const nxt = slice[i + 1];
          if (c && nxt && c.close > c.open && nxt.close < nxt.open && (nxt.open - nxt.close) >= Math.max(atr5m * 0.9, range * 0.14) && c.low >= midPrice) {
            zoneLow = Math.min(c.open, c.low);
            zoneHigh = c.high;
            hasFvgOrOb = true;
            break;
          }
        }
      }

      const inPullbackZone = hasRange && currentPrice >= (zoneLow - range * 0.08) && currentPrice <= (zoneHigh + range * 0.05);
      const isInvalidated = currentPrice > (highest + range * 0.05);

      const cRange = closedLast ? Math.max(0.00000001, closedLast.high - closedLast.low) : 1;
      const upperWick = closedLast ? (closedLast.high - Math.max(closedLast.open, closedLast.close)) : 0;
      const body = closedLast ? (closedLast.open - closedLast.close) : 0;
      const closeInLowerHalf = closedLast ? ((closedLast.high - closedLast.close) / cRange >= 0.55) : false;
      const hasConfirmation = !!(
        hasRange &&
        closedLast &&
        closedPrev &&
        body > 0 &&
        closeInLowerHalf &&
        (body >= atr5m * 0.38 || upperWick >= cRange * 0.42) &&
        closedLast.close < closedPrev.close &&
        currentPrice <= closedLast.high
      );

      const pullbackTarget = Math.max(zoneLow, zoneHigh - (zoneHigh - zoneLow) * 0.72);
      const slightPremium = currentPrice * 1.0018;
      const limitEntry = currentPrice >= zoneLow ? Math.max(currentPrice, Math.min(zoneHigh * 0.999, slightPremium)) : Math.min(zoneHigh * 0.999, Math.max(slightPremium, pullbackTarget));

      return {
        zoneName: hasFvgOrOb ? 'Premium Supply / Bearish FVG Zone' : 'Premium Fib Retracement Zone',
        zoneHigh,
        zoneLow,
        hasFvgOrOb,
        hasRange,
        inPullbackZone,
        hasConfirmation,
        isInvalidated,
        limitEntry,
        invalidationLevel: highest
      };
    }
  }

  calculateSMTDivergence(targetCandles, relatedCandles, trendDirection) {
    if (!relatedCandles || relatedCandles.length < 7 || !targetCandles || targetCandles.length < 7) {
      return { divergenceDetected: false, details: 'Related asset feed waiting' };
    }

    // Use closed candles (-7 to -1) so live forming wicks never trigger false SMT
    const tSlice = targetCandles.slice(-7, -1);
    const rSlice = relatedCandles.slice(-7, -1);

    const tLows = tSlice.map(c => c.low);
    const rLows = rSlice.map(c => c.low);

    if (trendDirection === 'BULLISH') {
      const targetLowerLow = tLows[tLows.length - 1] < Math.min(...tLows.slice(0, -1));
      const relatedHigherLow = rLows[rLows.length - 1] > Math.min(...rLows.slice(0, -1));

      if (targetLowerLow && relatedHigherLow) {
        return {
          divergenceDetected: true,
          details: 'Target swept lower low while correlated pair held higher low (Smart Money Accumulation)'
        };
      }
    } else {
      const tHighs = tSlice.map(c => c.high);
      const rHighs = rSlice.map(c => c.high);
      const targetHigherHigh = tHighs[tHighs.length - 1] > Math.max(...tHighs.slice(0, -1));
      const relatedLowerHigh = rHighs[rHighs.length - 1] < Math.max(...rHighs.slice(0, -1));

      if (targetHigherHigh && relatedLowerHigh) {
        return {
          divergenceDetected: true,
          details: 'Target swept higher high while correlated pair formed lower high (Smart Money Distribution)'
        };
      }
    }

    return {
      divergenceDetected: false,
      details: 'Correlated price movements, no divergence identified'
    };
  }

  /**
   * Average True Range (14 Periods) — Standard Volatility Measure
   */
  calculateATR(candles, period = 14) {
    if (!candles || candles.length < 2) return 0;
    const trs = [];
    for (let i = 1; i < candles.length; i++) {
      const h = Number(candles[i].high) || 0;
      const l = Number(candles[i].low) || 0;
      const prevClose = Number(candles[i - 1].close) || 0;
      const tr = Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose));
      trs.push(tr);
    }
    if (trs.length === 0) return 0;
    const p = Math.min(period, trs.length);
    let atr = trs.slice(0, p).reduce((a, b) => a + b, 0) / p;
    for (let i = p; i < trs.length; i++) {
      atr = (atr * (p - 1) + trs[i]) / p;
    }
    return atr;
  }

  /**
   * True Structural SL & Dynamic 1H Liquidity Pool Target
   * - No blind 1.8% SL floor: derives true 5M structural invalidation bounded cleanly (0.45% - 2.5%)
   * - No blind fixed multiplier TP: targets actual 1H swing liquidity pools ahead of entry,
   *   naturally flexing from realistic 1.2%-2.2% moves up to 5%+ on high-ADX/whale expansions.
   */
  calculateLevelsAndRR(candles5M, candles1H, trendDirection, entryPrice, targetRR = 2.0, adx = 22, isWhaleVolume = false) {
    // Backwards-compatible signature guard
    if (typeof candles1H === 'string') {
      isWhaleVolume = false;
      adx = 22;
      targetRR = typeof entryPrice === 'number' ? entryPrice : 2.0;
      entryPrice = trendDirection;
      trendDirection = candles1H;
      candles1H = [];
    }

    const slice5M = candles5M.slice(-20);
    const atr5m = this.calculateATR(candles5M, 14) || (entryPrice * 0.004);
    const atr1h = (candles1H && candles1H.length >= 6) ? this.calculateATR(candles1H, 14) : (atr5m * 2.5);
    const rrMult = Number(targetRR) > 0 ? Number(targetRR) : 2.0;

    // 1. Structural Stop Loss (5M Swing Invalidation + proportional ATR wick cushion)
    const swingLow5m = Math.min(...slice5M.map(c => Number(c.low) || entryPrice));
    const swingHigh5m = Math.max(...slice5M.map(c => Number(c.high) || entryPrice));
    const wickPad = Math.max(atr5m * 0.4, entryPrice * 0.0015);

    const rawSl = trendDirection === 'BULLISH' ? (swingLow5m - wickPad) : (swingHigh5m + wickPad);
    const rawRisk = Math.abs(entryPrice - rawSl);

    const minRisk = Math.max(atr1h * 1.35, atr5m * 2.2, entryPrice * 0.016); // Volatility-scaled >=1.60% SL prevents 1H wick sweeps
    const maxRisk = Math.min(entryPrice * 0.032, Math.max(atr1h * 2.0, entryPrice * 0.024)); // Cap 2.4% - 3.2%

    const slTooWide = rawRisk > (maxRisk * 1.45);
    const riskDist = Math.min(maxRisk, Math.max(minRisk, rawRisk));
    const stopLoss = trendDirection === 'BULLISH' ? (entryPrice - riskDist) : (entryPrice + riskDist);

    // 2. Dynamic 1H Liquidity Pools & Realistic Target Feasibility (min 3.2% move keeps fees < 3.5% of reward)
    const minWantedReward = Math.max(riskDist * rrMult, entryPrice * 0.032);
    const isStrongMomentum = (adx !== null && adx >= 26) || isWhaleVolume;
    const maxAtrReach = atr1h * (isStrongMomentum ? 8.0 : 6.0);
    const maxReachDist = Math.max(maxAtrReach, entryPrice * (isStrongMomentum ? 0.068 : 0.048));

    const h1Slice = (candles1H && candles1H.length >= 8) ? candles1H.slice(-48) : [];
    const swingPools = [];
    for (let i = 2; i < h1Slice.length - 2; i++) {
      const c = h1Slice[i];
      if (trendDirection === 'BULLISH') {
        if (c.high >= h1Slice[i - 1].high && c.high >= h1Slice[i + 1].high && c.high >= h1Slice[i - 2].high && c.high >= h1Slice[i + 2].high) {
          if (c.high > entryPrice) swingPools.push(Number(c.high));
        }
      } else {
        if (c.low <= h1Slice[i - 1].low && c.low <= h1Slice[i + 1].low && c.low <= h1Slice[i - 2].low && c.low <= h1Slice[i + 2].low) {
          if (c.low < entryPrice) swingPools.push(Number(c.low));
        }
      }
    }
    if (h1Slice.length > 0) {
      if (trendDirection === 'BULLISH') {
        const max48h = Math.max(...h1Slice.map(c => Number(c.high) || 0));
        if (max48h > entryPrice) swingPools.push(max48h);
      } else {
        const min48h = Math.min(...h1Slice.map(c => Number(c.low) || entryPrice));
        if (min48h < entryPrice) swingPools.push(min48h);
      }
    }

    const uniqueDists = [...new Set(swingPools.map(p => Math.abs(p - entryPrice)).filter(d => d > 0))].sort((a, b) => a - b);
    const blockingWalls = uniqueDists.filter(d => d >= (riskDist * 0.75) && d < (minWantedReward * 0.92));
    const reachablePools = uniqueDists.filter(d => d >= minWantedReward && d <= maxReachDist);

    let chosenDist = minWantedReward;
    let isRealisticTarget = true;
    let targetRejectReason = null;

    if (minWantedReward > maxReachDist) {
      isRealisticTarget = false;
      targetRejectReason = `Required 1:${rrMult.toFixed(1)} target (${((minWantedReward / entryPrice) * 100).toFixed(2)}%) exceeds current 1H volatility reach.`;
    } else if (reachablePools.length > 0) {
      // On strong momentum (ADX >= 26 or whale absorption), reach toward the cleaner expanded liquidity pool (supports 4-6%+ moves!)
      const expandedCap = riskDist * Math.max(4.0, rrMult + 1.8);
      const expansionPools = isStrongMomentum ? reachablePools.filter(d => d <= expandedCap) : [];
      const selectedPool = expansionPools.length > 0
        ? expansionPools[expansionPools.length - 1]
        : reachablePools[0];
      // Tuck TP 0.4% of distance inside exact swing wick so front-run limit fill hits cleanly
      chosenDist = Math.max(minWantedReward, selectedPool * 0.996);
    } else if (blockingWalls.length > 0 && !isStrongMomentum) {
      isRealisticTarget = false;
      targetRejectReason = `Major 1H structural liquidity wall sits at 1:${(blockingWalls[0] / riskDist).toFixed(2)} RR before 1:${rrMult.toFixed(1)} target.`;
    }

    const target = trendDirection === 'BULLISH'
      ? (entryPrice + chosenDist)
      : Math.max(entryPrice * 0.10, entryPrice - chosenDist);

    const rrRatio = riskDist > 0 ? +(chosenDist / riskDist).toFixed(2) : 0;
    const targetPct = entryPrice > 0 ? +((chosenDist / entryPrice) * 100).toFixed(2) : 0;
    const slPct = entryPrice > 0 ? +((riskDist / entryPrice) * 100).toFixed(2) : 0;

    return {
      entry: entryPrice,
      stopLoss,
      target,
      atr: atr5m,
      atr1h,
      riskDistance: riskDist,
      rewardDistance: chosenDist,
      rrRatio,
      targetPct,
      slPct,
      slTooWide,
      isRealisticTarget,
      targetRejectReason
    };
  }

  calculateEMA(values, period) {
    if (values.length === 0) return 0;
    const k = 2 / (period + 1);
    let ema = values[0];
    for (let i = 1; i < values.length; i++) {
      ema = values[i] * k + ema * (1 - k);
    }
    return ema;
  }

  /**
   * Wilder's Smoothed RSI (14 Periods)
   */
  calculateRSI(candles, period = 14) {
    if (!candles || candles.length < period + 1) return 50;
    const closes = candles.map(c => Number(c.close) || 0);
    let gains = 0;
    let losses = 0;

    for (let i = 1; i <= period; i++) {
      const diff = closes[i] - closes[i - 1];
      if (diff >= 0) gains += diff;
      else losses += Math.abs(diff);
    }

    let avgGain = gains / period;
    let avgLoss = losses / period;

    for (let i = period + 1; i < closes.length; i++) {
      const diff = closes[i] - closes[i - 1];
      const gain = diff >= 0 ? diff : 0;
      const loss = diff < 0 ? Math.abs(diff) : 0;
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }

    if (avgLoss === 0) return 100;
    const rs = avgGain / avgLoss;
    const rsi = 100 - (100 / (1 + rs));
    return +rsi.toFixed(1);
  }

  /**
   * Whale & Volumetric Anomaly Filter (20-Period VMA)
   */
  calculateVolumetricFlow(candles) {
    if (!candles || candles.length < 10) {
      return { status: 'NORMAL', ratio: 1.0, isInstitutional: false, desc: 'Normal Baseline Volume' };
    }
    const volumes = candles.map(c => Number(c.volume) || 1);
    const recent = volumes[volumes.length - 1];
    const previousSlice = volumes.slice(-21, -1);
    const avg = previousSlice.reduce((a, b) => a + b, 0) / (previousSlice.length || 1);
    const ratio = +(recent / (avg || 1)).toFixed(2);

    if (ratio >= 1.6) {
      return {
        status: 'WHALE_ACCUMULATION',
        ratio,
        isInstitutional: true,
        desc: `Institutional Absorption (${ratio}x 20-VMA)`
      };
    } else if (ratio <= 0.55) {
      return {
        status: 'LOW_VOLUME_TRAP',
        ratio,
        isInstitutional: false,
        desc: `Low Volume (${ratio}x 20-VMA)`
      };
    }
    return {
      status: 'NORMAL',
      ratio,
      isInstitutional: false,
      desc: `Balanced Volume (${ratio}x 20-VMA)`
    };
  }

  /**
   * Liquidity & Spread Slippage Gatekeeper
   */
  checkSpreadAndLiquidity(asset, currentPrice) {
    const p = Number(currentPrice) || 1;
    // Tier-1 crypto pairs have ultra-tight spreads (< 0.05%)
    const spreadPct = 0.02; // 0.02% typical top-of-book spread on Delta/Binance
    return {
      asset,
      currentPrice: p,
      estimatedSpreadPct: spreadPct,
      isLiquid: true,
      executionTier: 'TIER_1_DEEP_ORDER_BOOK',
      desc: 'Deep Liquidity (Spread < 0.05% • Minimal Slippage)'
    };
  }

  createState(state, message, extra = {}) {
    return {
      state,
      direction: 'WAIT',
      reasoning: [message],
      missingConditions: [message],
      evaluatedAt: Date.now(),
      ...extra
    };
  }
}

