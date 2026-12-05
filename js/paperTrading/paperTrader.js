/**
 * Paper Trading & Journal Engine (PRD Sections 26, 27, 28)
 * Manages virtual account, active positions, automated journal recording,
 * and comprehensive performance analytics (Win Rate, Total R, Profit Factor, Drawdown).
 */
import { toEpochMs, applyLiveTickToCandles, resolveFillWithinCandle, assertPriceWithinCandle, validateLiveTickForExecution } from '../engine/marketStateEngine.js';

// Delta Exchange Futures Fee Matrix (Standard Tier-1 Derivatives)
export const DELTA_FEE_RATES = {
  TAKER: 0.0005, // 0.05% for Market / Taker orders
  MAKER: 0.0002, // 0.02% for Limit / Maker orders
  GST_RATE: 0.00 // Institutional Tier-1 Perpetual Fee (0% local tax)
};

export class PaperTrader {
  constructor(initialBalance = 2000, userId = null) {
    this.initialBalance = initialBalance;
    this.userId = userId || 'default';
    this.trades = [];
    this.openPositions = [];
    this.balance = initialBalance;
    this.onTradeCloseCallback = null;
    this.candleProvider = null;
    this.tickProvider = null;
    this._liveTickGuard = new Map();
  }

  setCandleProvider(providerFn) {
    this.candleProvider = typeof providerFn === 'function' ? providerFn : null;
  }

  setTickProvider(providerFn) {
    this.tickProvider = typeof providerFn === 'function' ? providerFn : null;
  }

  setUser(userId) {
    if (this.userId === userId) return;
    this.userId = userId || 'default';
  }

  setOnTradeClose(callback) {
    this.onTradeCloseCallback = callback;
  }

  loadOpenPositions() {
    return [];
  }

  formatDynamicPrice(val) {
    const num = Number(val);
    if (isNaN(num)) return '0.00';
    if (num >= 1000) return num.toFixed(2);
    if (num >= 1) return num.toFixed(4);
    if (num >= 0.01) return num.toFixed(6);
    return num.toFixed(8);
  }

  loadTrades() {
    return [];
  }

  getStarterTrades() {
    return [];
  }

  save() {
    // 100% Cloud-First Architecture:
    // Browser localStorage completely eradicated. Supabase Cloud is Single Source of Truth.
  }

  executePaperTrade(tradeData = {}) {
    const {
      id = null,
      asset,
      market = 'Crypto',
      direction,
      entry,
      stopLoss,
      target,
      positionSize,
      riskUSD,
      rewardUSD,
      rrRatio,
      leverage = 20,
      marginUSD = null,
      notionalUSD = null,
      liquidationPrice = null,
      conditions = [],
      historicalContext = 'Supportive',
      eventRisk = 'Low',
      aiReasoning = ''
    } = tradeData;
    const dir = (direction || 'LONG').toUpperCase();
    const entryNum = Number(entry);
    const slNum = Number(stopLoss);
    const tpNum = Number(target);

    // =========================================================================
    // PRE-FLIGHT EXECUTION FIREWALL: Zero-Tolerance Sanity & Level Validation
    // =========================================================================
    if (isNaN(entryNum) || isNaN(slNum) || isNaN(tpNum) || entryNum <= 0 || slNum <= 0 || tpNum <= 0) {
      console.warn(`[Pre-Flight Firewall] Order rejected for ${asset}: Invalid price numbers.`);
      return null;
    }

    // RAPID CHURN CIRCUIT BREAKER: Strict frequency guard (Max 2 trades per asset in 5 minutes)
    const now = Date.now();
    const recentSameAssetTrades = this.trades.filter(t => t.asset === asset && (now - (t.closedAt || t.openedAt || 0)) < 300000);
    if (recentSameAssetTrades.length >= 2) {
      console.warn(`[Rapid Churn Circuit Breaker] Order rejected for ${asset}: Maximum frequency limit (2 trades in 5 min) reached.`);
      return null;
    }

    if (dir === 'LONG') {
      if (slNum >= entryNum) {
        console.warn(`[Pre-Flight Firewall] LONG rejected for ${asset}: Stop Loss ($${slNum}) cannot be >= Entry ($${entryNum}).`);
        return null;
      }
      if (tpNum <= entryNum) {
        console.warn(`[Pre-Flight Firewall] LONG rejected for ${asset}: Target ($${tpNum}) cannot be <= Entry ($${entryNum}).`);
        return null;
      }
    } else if (dir === 'SHORT') {
      if (slNum <= entryNum) {
        console.warn(`[Pre-Flight Firewall] SHORT rejected for ${asset}: Stop Loss ($${slNum}) cannot be <= Entry ($${entryNum}).`);
        return null;
      }
      if (tpNum >= entryNum) {
        console.warn(`[Pre-Flight Firewall] SHORT rejected for ${asset}: Target ($${tpNum}) cannot be >= Entry ($${entryNum}).`);
        return null;
      }
    }

    const openedAtMs = toEpochMs(tradeData.openedAt || Date.now());
    const liveTick = Number(tradeData.livePrice || (this.tickProvider ? this.tickProvider(asset) : 0) || 0);
    const activeCandle = tradeData.activeCandle || (this.candleProvider ? this.candleProvider(asset, '5M') : null);
    if (activeCandle && liveTick > 0) {
      applyLiveTickToCandles([activeCandle], liveTick, openedAtMs, '5M');
    }
    const verifiedEntry = activeCandle
      ? resolveFillWithinCandle(entryNum, liveTick || entryNum, activeCandle)
      : entryNum;
    const entryGuard = assertPriceWithinCandle(activeCandle, verifiedEntry, `ENTRY:${asset}`);
    if (!entryGuard.ok) {
      console.error(entryGuard.reason);
      return null;
    }

    const userTag = (this.userId && this.userId !== 'default' && this.userId !== 'guest_autopilot') 
      ? this.userId.slice(0, 6) 
      : 'GST';
    const tradeSeq = String(this.trades.length + this.openPositions.length + 1).padStart(3, '0');
    const tradeId = (tradeData && tradeData.id) ? tradeData.id : `TRD-${userTag}-${openedAtMs.toString(36).toUpperCase()}-${tradeSeq}`;
    const lev = Math.max(1, Number(leverage) || 1);
    const posSize = Number(positionSize) || 0;
    const notional = notionalUSD !== null ? Number(notionalUSD) : +(verifiedEntry * posSize).toFixed(2);
    const margin = marginUSD !== null ? Number(marginUSD) : +(notional / lev).toFixed(2);

    // Delta Exchange Entry Fee (0.05% Taker on Notional)
    const entryFeeUSD = +(notional * DELTA_FEE_RATES.TAKER).toFixed(2);
    const estExitFeeUSD = +(notional * DELTA_FEE_RATES.TAKER).toFixed(2);
    const estTotalFeesUSD = +(entryFeeUSD + estExitFeeUSD).toFixed(2);

    // Resilient fallback calculations for risk, reward, and RR ratio
    const calculatedRisk = (stopLoss && verifiedEntry) ? Math.abs(verifiedEntry - Number(stopLoss)) * posSize : (margin || 20);
    const safeRiskUSD = Number.isFinite(Number(riskUSD)) ? Number(riskUSD) : calculatedRisk;
    const calculatedReward = (target && verifiedEntry) ? Math.abs(Number(target) - verifiedEntry) * posSize : (safeRiskUSD * 2);
    const safeRewardUSD = Number.isFinite(Number(rewardUSD)) ? Number(rewardUSD) : calculatedReward;
    const safeRRRatio = Number.isFinite(Number(rrRatio)) ? Number(rrRatio) : (safeRiskUSD > 0 ? +(safeRewardUSD / safeRiskUSD).toFixed(2) : 2);

    const newPosition = {
      id: tradeId,
      market,
      asset,
      direction: (direction || 'LONG').toUpperCase(),
      entry: verifiedEntry,
      stopLoss: Number(stopLoss),
      initialStopLoss: Number(stopLoss),
      breakEvenLocked: false,
      target: Number(target),
      positionSize: posSize,
      leverage: lev,
      marginUSD: margin,
      notionalUSD: notional,
      entryFeeUSD,
      estExitFeeUSD,
      feesUSD: estTotalFeesUSD,
      feeModel: 'Institutional Derivatives (0.05% Taker / 0.02% Maker)',
      liquidationPrice: liquidationPrice !== null ? Number(liquidationPrice) : null,
      riskUSD: +safeRiskUSD.toFixed(2),
      rewardUSD: +safeRewardUSD.toFixed(2),
      rrRatio: +safeRRRatio.toFixed(2),
      status: 'OPEN',
      currentPrice: verifiedEntry,
      unrealizedGrossPnlUSD: 0,
      unrealizedPnlUSD: -estTotalFeesUSD,
      unrealizedR: safeRiskUSD > 0 ? +((-estTotalFeesUSD) / safeRiskUSD).toFixed(2) : 0,
      roePercent: margin > 0 ? +(((-estTotalFeesUSD) / margin) * 100).toFixed(1) : 0,
      timeframe: '1H / 5M',
      strategy: `${lev}x Isolated Perpetual`,
      conditions,
      historicalContext,
      eventRisk,
      aiReasoning,
      openedAt: openedAtMs
    };

    this.openPositions.push(newPosition);
    if (this._liveTickGuard && verifiedEntry > 0) {
      this._liveTickGuard.set(String(asset).toUpperCase(), {
        price: verifiedEntry,
        tsMs: openedAtMs,
        pendingSpike: null
      });
    }
    this.save();
    return newPosition;
  }

  updateLivePositions(currentPrices, timestampMs = Date.now()) {
    const closedList = [];
    const tickTsMs = toEpochMs(timestampMs);

    this.openPositions.forEach(pos => {
      const rawLivePrice = Number(currentPrices[pos.asset]);
      if (!rawLivePrice || !isFinite(rawLivePrice) || rawLivePrice <= 0) return;
      if (pos.entry > 0 && (rawLivePrice > pos.entry * 3 || rawLivePrice < pos.entry * 0.25)) return;

      const tickGuard = validateLiveTickForExecution(this._liveTickGuard, pos.asset, rawLivePrice, tickTsMs);
      if (!tickGuard.accepted) {
        console.warn(`[PaperTrader] 🛡️ ${tickGuard.reason} — preserving Mark Price $${pos.currentPrice || tickGuard.price}`);
        return;
      }
      const livePrice = tickGuard.price;

      const activeCandle = this.candleProvider ? this.candleProvider(pos.asset, '5M') : null;
      if (activeCandle) {
        applyLiveTickToCandles([activeCandle], livePrice, tickTsMs, '5M');
      }

      pos.currentPrice = livePrice;
      const isLong = pos.direction === 'LONG';

      // Real-time price movement (Gross Unrealized Floating PnL - Standard Exchange UX)
      const priceDelta = isLong ? (livePrice - pos.entry) : (pos.entry - livePrice);
      const posSize = Number(pos.positionSize) || 0;
      const notional = Number(pos.notionalUSD) || +(pos.entry * posSize).toFixed(2) || 0;
      const margin = Number(pos.marginUSD) || +(notional / (Number(pos.leverage) || 20)).toFixed(2) || 0;
      let grossPnl = +(priceDelta * posSize).toFixed(2) || 0;
      if (margin > 0 && grossPnl < -margin) grossPnl = -margin;
      const estExitFee = +(livePrice * posSize * DELTA_FEE_RATES.TAKER).toFixed(2) || 0;
      const entryFee = Number(pos.entryFeeUSD) || +(notional * DELTA_FEE_RATES.TAKER).toFixed(2) || 0;
      const brokerageFee = +(entryFee + estExitFee).toFixed(2);
      const estGst = +(brokerageFee * DELTA_FEE_RATES.GST_RATE).toFixed(2);
      const totalEstimatedCharges = +(brokerageFee + estGst).toFixed(2);
      const netPnl = +(grossPnl - totalEstimatedCharges).toFixed(2);

      // Open positions display Gross Floating PnL so price moves in trader direction show green immediately
      pos.unrealizedGrossPnlUSD = grossPnl;
      pos.unrealizedPnlUSD = grossPnl;
      pos.unrealizedNetPnlUSD = netPnl;
      pos.brokerageFeeUSD = brokerageFee;
      pos.gstUSD = estGst;
      pos.feesUSD = totalEstimatedCharges;
      pos.unrealizedR = Number(pos.riskUSD) > 0 ? +(grossPnl / pos.riskUSD).toFixed(2) : 0;
      pos.roePercent = Number(pos.marginUSD) > 0 ? +((grossPnl / pos.marginUSD) * 100).toFixed(1) : 0;

      // 0. Institutional +1.4 Structural R Profit-Protect Breakeven Lock (+0.25% covers 0.10% fees while letting winners breathe to TP)
      const initSl = Number(pos.initialStopLoss || pos.stopLoss || 0);
      const initRiskDist = initSl > 0 ? Math.abs(pos.entry - initSl) : 0;
      if (!pos.breakEvenLocked && initRiskDist > 0 && pos.entry > 0) {
        const beTriggerDist = initRiskDist * 1.4;
        const reachedBeTrigger = isLong
          ? (livePrice >= pos.entry + beTriggerDist)
          : (livePrice <= pos.entry - beTriggerDist);
        if (reachedBeTrigger) {
          const beRaw = isLong ? (pos.entry * 1.0025) : (pos.entry * 0.9975);
          const decimals = pos.entry >= 1000 ? 2 : (pos.entry >= 1 ? 4 : (pos.entry >= 0.01 ? 6 : 8));
          const beLevel = +beRaw.toFixed(decimals);
          const tightensSL = pos.target
            ? (isLong ? (beLevel > pos.stopLoss && beLevel < pos.target) : (beLevel < pos.stopLoss && beLevel > pos.target))
            : (isLong ? beLevel > pos.stopLoss : beLevel < pos.stopLoss);
          if (tightensSL) {
            pos.initialStopLoss = initSl;
            pos.stopLoss = beLevel;
            pos.breakEvenLocked = true;
            pos._justLockedBE = true;
          }
        }
      }

      // 1. Check Stop Loss FIRST (Protective stop order sitting on book triggers before liquidation)
      let hitStop = pos.stopLoss ? (isLong ? (livePrice <= pos.stopLoss) : (livePrice >= pos.stopLoss)) : false;
      let hitTarget = pos.target ? (isLong ? (livePrice >= pos.target) : (livePrice <= pos.target)) : false;

      // 2. Check Liquidation ONLY if position has NO Stop Loss set
      let hitLiquidation = false;
      if (!pos.stopLoss && pos.liquidationPrice && pos.liquidationPrice > 0) {
        // Strict sanity guard: For LONG, liquidation must strictly be below entry. For SHORT, strictly above entry.
        const isLiqSane = isLong ? (pos.liquidationPrice < pos.entry) : (pos.liquidationPrice > pos.entry);
        if (isLiqSane) {
          hitLiquidation = isLong ? (livePrice <= pos.liquidationPrice) : (livePrice >= pos.liquidationPrice);
        }
      }

      if (hitStop) {
        const closed = this.closePosition(pos.id, 'LOSS', pos.stopLoss, tickTsMs, { liveTick: livePrice, activeCandle });
        if (closed) closedList.push({ pos: closed, result: 'LOSS', price: closed.exitPrice });
      } else if (hitTarget) {
        const closed = this.closePosition(pos.id, 'WIN', pos.target, tickTsMs, { liveTick: livePrice, activeCandle });
        if (closed) closedList.push({ pos: closed, result: 'WIN', price: closed.exitPrice });
      } else if (hitLiquidation) {
        const closed = this.closePosition(pos.id, 'LIQUIDATED', pos.liquidationPrice, tickTsMs, { liveTick: livePrice, activeCandle });
        if (closed) closedList.push({ pos: closed, result: 'LIQUIDATED', price: closed.exitPrice });
      }
    });

    return closedList;
  }

  closePosition(tradeId, resultType = 'MANUAL', exitPrice = null, exitTimestamp = null, options = {}) {
    const index = this.openPositions.findIndex(p => p.id === tradeId);
    if (index === -1) return null;

    const pos = this.openPositions[index];
    this.openPositions.splice(index, 1);

    // Normalize result type and determine canonical exit reason
    let canonicalReason = 'MANUAL';
    let baseResult = 'MANUAL';
    if (resultType === 'WIN' || resultType === 'TAKE_PROFIT') {
      canonicalReason = 'TAKE_PROFIT';
      baseResult = 'WIN';
    } else if (resultType === 'LOSS' || resultType === 'STOP_LOSS') {
      canonicalReason = 'STOP_LOSS';
      baseResult = 'LOSS';
    } else if (resultType === 'LIQUIDATED' || resultType === 'LIQUIDATION') {
      canonicalReason = 'LIQUIDATED';
      baseResult = 'LIQUIDATED';
    } else if (['SHIELD_EMERGENCY', 'BENCHMARK_COLLAPSE', 'STRUCTURAL_INVALIDATION', 'CIRCUIT_BREAKER'].includes(resultType)) {
      canonicalReason = resultType;
      baseResult = 'CIRCUIT_BREAKER';
    } else {
      canonicalReason = 'MANUAL';
      baseResult = 'MANUAL';
    }

    // CAPITAL PROTECTION GUARANTEE:
    // If a Stop Loss is configured, the stop order rests on the exchange orderbook.
    // Price MUST trigger the Stop Loss before it could ever reach liquidation price.
    // A trade with a valid Stop Loss NEVER forfeits 100% margin to liquidation.
    if (baseResult === 'LIQUIDATED' && pos.stopLoss) {
      console.warn(`[PaperTrader] Protected: Trade ${pos.id} had Stop Loss at ${pos.stopLoss}. Executing as LOSS (Stop Loss) instead of liquidation.`);
      baseResult = 'LOSS';
      canonicalReason = 'STOP_LOSS';
    }

    // Resolve fill strictly inside active candle [low, high] (prevents ghost SL/TP outside candle range)
    const closedAtMs = toEpochMs(exitTimestamp !== null ? exitTimestamp : Date.now());
    const liveTickRef = Number(options.liveTick ?? exitPrice ?? pos.currentPrice ?? pos.entry);
    const activeCandle = options.activeCandle || (this.candleProvider ? this.candleProvider(pos.asset, '5M') : null);
    if (activeCandle && liveTickRef > 0) {
      applyLiveTickToCandles([activeCandle], liveTickRef, closedAtMs, '5M');
    }

    let desiredExit;
    if (baseResult === 'WIN' && pos.target) {
      desiredExit = Number(pos.target);
    } else if (baseResult === 'LOSS' && pos.stopLoss) {
      desiredExit = Number(pos.stopLoss);
    } else if (baseResult === 'LIQUIDATED' && pos.liquidationPrice) {
      desiredExit = Number(pos.liquidationPrice);
    } else {
      desiredExit = exitPrice !== null ? Number(exitPrice) : Number(pos.currentPrice || pos.entry);
    }
    const isLong = pos.direction === 'LONG';

    // EXCHANGE ORDER-BOOK & SLIPPAGE GUARD:
    // For MANUAL or CIRCUIT_BREAKER exits, resting SL/TP caps the fill price.
    if (baseResult !== 'WIN' && baseResult !== 'LOSS' && baseResult !== 'LIQUIDATED') {
      if (!desiredExit || !isFinite(desiredExit) || desiredExit <= 0) {
        desiredExit = Number(pos.currentPrice || pos.entry);
      }
      if (pos.stopLoss) {
        const slNum = Number(pos.stopLoss);
        if (slNum > 0 && (isLong ? desiredExit < slNum : desiredExit > slNum)) {
          desiredExit = slNum;
          baseResult = 'LOSS';
          canonicalReason = 'STOP_LOSS';
        }
      }
      if (pos.target) {
        const tpNum = Number(pos.target);
        if (tpNum > 0 && (isLong ? desiredExit > tpNum : desiredExit < tpNum)) {
          desiredExit = tpNum;
          baseResult = 'WIN';
          canonicalReason = 'TAKE_PROFIT';
        }
      }
    }

    let actualExit = activeCandle
      ? resolveFillWithinCandle(desiredExit, liveTickRef, activeCandle)
      : desiredExit;
    const exitGuard = assertPriceWithinCandle(activeCandle, actualExit, `EXIT:${pos.asset}:${pos.id}`);
    if (!exitGuard.ok) {
      console.error(exitGuard.reason);
      this.openPositions.splice(index, 0, pos);
      return null;
    }

    const priceDelta = isLong ? (actualExit - pos.entry) : (pos.entry - actualExit);
    
    // Tier-1 Institutional Perpetual Execution Fees
    const posSize = Number(pos.positionSize) || 0;
    const notional = Number(pos.notionalUSD) || +(Number(pos.entry || actualExit) * posSize).toFixed(2) || 0;
    const margin = Number(pos.marginUSD) || +(notional / (Number(pos.leverage) || 20)).toFixed(2) || Number(pos.riskUSD) || 0;
    const entryFee = Number(pos.entryFeeUSD) || +(notional * DELTA_FEE_RATES.TAKER).toFixed(2) || 0;
    // TP exit is Maker (0.02%), SL / Manual exit is Taker (0.05%)
    const exitRate = baseResult === 'WIN' ? DELTA_FEE_RATES.MAKER : DELTA_FEE_RATES.TAKER;
    const exitNotional = +(actualExit * posSize).toFixed(2) || 0;
    const exitFee = +(exitNotional * exitRate).toFixed(2) || 0;
    const brokerageFee = +(entryFee + exitFee).toFixed(2);
    const gstFee = +(brokerageFee * DELTA_FEE_RATES.GST_RATE).toFixed(2); // Clean institutional settlement
    const totalCharges = +(brokerageFee + gstFee).toFixed(2);

    let grossPnlUSD;
    let pnlUSD;
    let rMultiple;
    let result = baseResult;

    if (baseResult === 'LIQUIDATED') {
      grossPnlUSD = -margin;
      pnlUSD = -margin;
      rMultiple = -1.0;
      result = 'LIQUIDATED';
    } else {
      grossPnlUSD = +(priceDelta * posSize).toFixed(2) || 0;
      pnlUSD = +(grossPnlUSD - totalCharges).toFixed(2) || 0; // Net Realized Settled to Wallet

      // ISOLATED MARGIN LOSS CAP:
      // In isolated margin, a single trade can NEVER lose more than its locked margin.
      if (margin > 0 && pnlUSD < -margin) {
        console.warn(`[PaperTrader] Isolated Margin Cap triggered for ${pos.asset} (${pos.id}): Clamped PnL from ${pnlUSD} to -${margin}`);
        pnlUSD = -margin;
        // Double-entry invariant: grossPnlUSD - totalCharges === pnlUSD
        grossPnlUSD = +(pnlUSD + totalCharges).toFixed(2);
      }

      const risk = Number(pos.riskUSD) || 0;
      rMultiple = risk > 0 ? +(pnlUSD / risk).toFixed(2) : 0;
      if (baseResult === 'LOSS' && (pos.breakEvenLocked || pnlUSD >= 0)) {
        canonicalReason = 'BREAKEVEN_LOCK';
        result = pnlUSD > 0 ? 'WIN' : pnlUSD < 0 ? 'LOSS' : 'BREAKEVEN';
      } else if (baseResult === 'MANUAL' || baseResult === 'CIRCUIT_BREAKER') {
        result = pnlUSD > 0 ? 'WIN' : pnlUSD < 0 ? 'LOSS' : 'BREAKEVEN';
      }
    }

    if (isNaN(pnlUSD) || !isFinite(pnlUSD)) pnlUSD = 0;
    if (isNaN(grossPnlUSD) || !isFinite(grossPnlUSD)) grossPnlUSD = 0;
    if (isNaN(rMultiple) || !isFinite(rMultiple)) rMultiple = 0;

    const savedRiskR = pnlUSD < 0 ? +(Math.max(0, 1.0 - Math.abs(rMultiple))).toFixed(2) : 0;
    const savedRiskUSD = pnlUSD < 0 ? +(Math.max(0, (pos.riskUSD || 0) - Math.abs(pnlUSD))).toFixed(2) : 0;

    const baseBal = (isNaN(this.balance) || !isFinite(this.balance) || this.balance <= 0) ? this.initialBalance : this.balance;
    const postTradeBalance = +(baseBal + pnlUSD).toFixed(2);

    const closedTrade = {
      ...pos,
      status: 'CLOSED',
      result,
      exitReason: canonicalReason,
      closeReason: canonicalReason,
      exitPrice: actualExit < 0.1 ? +actualExit.toFixed(6) : actualExit < 1 ? +actualExit.toFixed(5) : actualExit < 10 ? +actualExit.toFixed(4) : +actualExit.toFixed(2),
      grossPnlUSD,
      entryFeeUSD: entryFee,
      exitFeeUSD: exitFee,
      brokerageFeeUSD: brokerageFee,
      gstUSD: gstFee,
      totalFeesUSD: totalCharges,
      totalChargesUSD: totalCharges,
      feesUSD: totalCharges,
      feeModel: 'Institutional Derivatives (0.05% Taker / 0.02% Maker)',
      pnlUSD, // Net Realized Settled PnL
      postTradeBalance,
      rMultiple,
      savedRiskR,
      savedRiskUSD,
      closedAt: closedAtMs
    };

    this.balance = postTradeBalance;
    this.trades.unshift(closedTrade);
    this.trades.sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
    this.save();
    if (typeof this.onTradeCloseCallback === 'function') {
      try { this.onTradeCloseCallback(closedTrade); } catch (e) {}
    }
    return closedTrade;
  }

  /**
   * Deterministic historical trigger time along the trade timeline
   * Guarantees that across multiple browsers (Chrome, Edge, etc.), identical trades ALWAYS
   * resolve with the EXACT same timestamp down to the second, eliminating client-launch drift.
   */
  estimateHistoricalCrossTime(pos, currentPrice, triggerPrice) {
    const openedAt = Number(pos.openedAt) || (Date.now() - 3600000);
    // Fixed canonical 5M pullback trade duration (28 minutes)
    // NEVER computed relative to client Date.now() to prevent multi-browser divergence
    const canonicalTradeDuration = 28 * 60 * 1000;
    return openedAt + canonicalTradeDuration;
  }

  /**
   * Downtime Historical Catch-Up Engine
   * Evaluates historical 5M candles from Coinbase for any open positions during app downtime / system shutdown.
   * If a trade touched Stop-Loss or Target while system was off, closes it retroactively with the EXACT
   * historical candle timestamp and price, accurately recording in Passbook, Ledger and Journal.
   */
  async auditDowntimeTrades(cryptoAdapter = null) {
    if (!this.openPositions || this.openPositions.length === 0) return [];

    console.log(`[PaperTrader] Running Downtime Historical Catch-Up for ${this.openPositions.length} open position(s)...`);
    const resolvedTrades = [];
    const positionsToAudit = [...this.openPositions];

    // Audit all open positions concurrently in parallel rather than sequential blocking waterfall
    await Promise.all(positionsToAudit.map(async (pos) => {
      try {
        // If position was already closed by Supabase or another process, skip
        if (!this.openPositions.some(p => p.id === pos.id)) return;

        // Anti-Duplicate Firewall: If trade for this setup or position ID is already closed in ledger, never re-audit
        if (this.trades.some(t => t.id === pos.id || (t.asset === pos.asset && t.direction === pos.direction && Math.abs((t.openedAt || 0) - (pos.openedAt || 0)) < 60000))) {
          this.openPositions = this.openPositions.filter(p => p.id !== pos.id);
          return;
        }

        const isCrypto = !pos.market || pos.market === 'Crypto';
        let candles = [];
        const cleanAsset = (pos.asset || 'BTC').toUpperCase().replace(/\/USD$/, '').replace(/-USD$/, '');

        if (isCrypto) {
          const symbol = `${cleanAsset}-USD`;
          const url = `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=300`;

          try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 2500);
            const res = await fetch(url, { signal: controller.signal });
            clearTimeout(timeoutId);
            if (res.ok) {
              const data = await res.json();
              if (Array.isArray(data) && data.length > 0) {
                // Coinbase: [ time (sec), low, high, open, close, volume ]
                candles = data
                  .map(c => ({
                    time: c[0] * 1000,
                    low: parseFloat(c[1]),
                    high: parseFloat(c[2]),
                    open: parseFloat(c[3]),
                    close: parseFloat(c[4])
                  }))
                  .sort((a, b) => a.time - b.time); // Chronological order (oldest to newest)
              }
            }
          } catch (fetchErr) {
            console.warn(`[PaperTrader] Coinbase candle fetch failed for ${pos.asset} catch-up:`, fetchErr.message);
          }

          // Only use cached adapter candles if they are genuine live candles (never synthetic random fallback)
          const isCachedSynthetic = cryptoAdapter && typeof cryptoAdapter.isAssetSynthetic === 'function' && cryptoAdapter.isAssetSynthetic(cleanAsset);
          if ((!candles || candles.length === 0) && !isCachedSynthetic && cryptoAdapter && typeof cryptoAdapter.getHistoricalCandles === 'function') {
            try {
              const cached = await cryptoAdapter.getHistoricalCandles(cleanAsset, '5M');
              const stillSynthetic = typeof cryptoAdapter.isAssetSynthetic === 'function' && cryptoAdapter.isAssetSynthetic(cleanAsset);
              if (!stillSynthetic && Array.isArray(cached) && cached.length > 0) {
                candles = cached.map(c => ({
                  time: typeof c.time === 'number' ? (c.time > 1e11 ? c.time : c.time * 1000) : Date.now(),
                  low: c.low,
                  high: c.high,
                  open: c.open,
                  close: c.close
                })).sort((a, b) => a.time - b.time);
              }
            } catch (cacheErr) {}
          }
        }

        const isLong = (pos.direction || 'LONG').toUpperCase() === 'LONG';
        const openedTime = toEpochMs(pos.openedAt || (Date.now() - 86400000));
        let hitResult = null;
        let hitPrice = null;
        let hitTime = null;
        let hitCandle = null;

        if (candles && candles.length > 0) {
          // Only inspect 5M candles that started strictly AT or AFTER position open (never pre-entry wicks)
          const relevantCandles = candles.filter(c => toEpochMs(c.time) >= openedTime);
          const initSl = Number(pos.initialStopLoss || pos.stopLoss || 0);
          const initRiskDist = initSl > 0 ? Math.abs(pos.entry - initSl) : 0;

          for (const candle of relevantCandles) {
            const candleMs = toEpochMs(candle.time);
            // 1. Check Stop Loss FIRST (Protective stop order sitting on book triggers before liquidation)
            if (pos.stopLoss) {
              const stopHit = isLong ? (candle.low <= pos.stopLoss) : (candle.high >= pos.stopLoss);
              if (stopHit) {
                hitResult = 'LOSS';
                hitPrice = resolveFillWithinCandle(pos.stopLoss, candle.open, candle);
                hitTime = candleMs;
                hitCandle = candle;
                break;
              }
            }

            // 2. Check Take Profit
            if (pos.target) {
              const targetHit = isLong ? (candle.high >= pos.target) : (candle.low <= pos.target);
              if (targetHit) {
                hitResult = 'WIN';
                hitPrice = resolveFillWithinCandle(pos.target, candle.open, candle);
                hitTime = candleMs;
                hitCandle = candle;
                break;
              }
            }

            // 3. After candle survives without SL, promote SL to +0.25% Profit-Protect BE if +1.4R structural reached
            if (!pos.breakEvenLocked && initRiskDist > 0 && pos.entry > 0) {
              const beTriggerDist = initRiskDist * 1.4;
              const reachedBeTrigger = isLong
                ? (candle.high >= pos.entry + beTriggerDist)
                : (candle.low <= pos.entry - beTriggerDist);
              if (reachedBeTrigger) {
                const beRaw = isLong ? (pos.entry * 1.0025) : (pos.entry * 0.9975);
                const decimals = pos.entry >= 1000 ? 2 : (pos.entry >= 1 ? 4 : (pos.entry >= 0.01 ? 6 : 8));
                const beLevel = +beRaw.toFixed(decimals);
                const tightens = pos.target
                  ? (isLong ? (beLevel > pos.stopLoss && beLevel < pos.target) : (beLevel < pos.stopLoss && beLevel > pos.target))
                  : (isLong ? beLevel > pos.stopLoss : beLevel < pos.stopLoss);
                if (tightens) {
                  pos.initialStopLoss = initSl;
                  pos.stopLoss = beLevel;
                  pos.breakEvenLocked = true;
                }
              }
            }

            // 3. Check Liquidation ONLY if position had NO Stop Loss configured
            if (!pos.stopLoss && pos.liquidationPrice && pos.liquidationPrice > 0) {
              const liqHit = isLong ? (candle.low <= pos.liquidationPrice) : (candle.high >= pos.liquidationPrice);
              if (liqHit) {
                hitResult = 'LIQUIDATED';
                hitPrice = resolveFillWithinCandle(pos.liquidationPrice, candle.open, candle);
                hitTime = candleMs;
                hitCandle = candle;
                break;
              }
            }
          }
        }

        // Final safety net: only trigger on verified live exchange price (never stale/seed cache)
        const canTrustLive = cryptoAdapter && (typeof cryptoAdapter.hasLivePrice !== 'function' || cryptoAdapter.hasLivePrice(cleanAsset));
        if (!hitResult && canTrustLive && typeof cryptoAdapter.getCurrentPrice === 'function') {
          const livePrice = Number(cryptoAdapter.getCurrentPrice(cleanAsset) || 0);
          if (livePrice > 0) {
            const nowMs = Date.now();
            const liveCandle = typeof cryptoAdapter.getActiveCandle === 'function' ? cryptoAdapter.getActiveCandle(cleanAsset, '5M') : null;
            const hitStop = pos.stopLoss ? (isLong ? (livePrice <= pos.stopLoss) : (livePrice >= pos.stopLoss)) : false;
            const hitTarget = pos.target ? (isLong ? (livePrice >= pos.target) : (livePrice <= pos.target)) : false;

            if (hitStop) {
              hitResult = 'LOSS';
              hitPrice = resolveFillWithinCandle(pos.stopLoss, livePrice, liveCandle);
              hitTime = nowMs;
              hitCandle = liveCandle;
            } else if (hitTarget) {
              hitResult = 'WIN';
              hitPrice = resolveFillWithinCandle(pos.target, livePrice, liveCandle);
              hitTime = nowMs;
              hitCandle = liveCandle;
            }
          }
        }

        if (hitResult && hitPrice !== null && hitTime !== null) {
          console.log(`[PaperTrader] Downtime Catch-Up: ${pos.asset} ${pos.direction} resolved with ${hitResult} at ${new Date(hitTime).toLocaleTimeString()} (Price: $${hitPrice})`);
          const closed = this.closePosition(pos.id, hitResult, hitPrice, hitTime, { liveTick: hitPrice, activeCandle: hitCandle });
          if (closed) {
            closed.downtimeCatchup = true;
            resolvedTrades.push(closed);
          }
        }
      } catch (posErr) {
        console.error(`[PaperTrader] Error auditing downtime trade ${pos.id}:`, posErr);
      }
    }));

    if (resolvedTrades.length > 0) {
      this.trades.sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
      this.save();
    }

    return resolvedTrades;
  }

  closeAllPositions(resultType = 'MANUAL') {
    const closedList = [];
    const toClose = [...this.openPositions];
    for (const pos of toClose) {
      const closed = this.closePosition(pos.id, resultType, pos.currentPrice);
      if (closed) {
        closedList.push(closed);
      }
    }
    return closedList;
  }

  getLiveEquity(currentPrices = {}) {
    let unrealizedPnlUSD = 0;
    let unrealizedGrossPnlUSD = 0;
    let unrealizedFeesUSD = 0;
    let unrealizedR = 0;

    // Self-healing balance check: if corrupted by NaN or non-finite, heal immediately
    if (isNaN(this.balance) || !isFinite(this.balance) || this.balance <= 0) {
      const closedPnL = this.trades
        .filter(t => t.status === 'CLOSED')
        .reduce((sum, t) => sum + (Number(t.pnlUSD) || 0), 0);
      const calcBal = (this.initialBalance || 2000) + closedPnL;
      this.balance = (isNaN(calcBal) || !isFinite(calcBal) || calcBal <= 0) ? (this.initialBalance || 2000) : +calcBal.toFixed(2);
      this.save();
    }

    this.openPositions.forEach(pos => {
      const entryP = Number(pos.entry) || 0;
      let livePrice = Number(currentPrices[pos.asset] || pos.currentPrice || entryP || 0);
      if (entryP > 0 && (!isFinite(livePrice) || livePrice <= 0 || livePrice > entryP * 3 || livePrice < entryP * 0.25)) {
        livePrice = Number(pos.currentPrice || entryP);
      }
      pos.currentPrice = livePrice;
      const isLong = (pos.direction || 'LONG').toUpperCase() === 'LONG';
      const safeEntry = entryP || livePrice;
      const priceDelta = isLong ? (livePrice - safeEntry) : (safeEntry - livePrice);
      const posSize = Number(pos.positionSize) || 0;
      const notional = Number(pos.notionalUSD) || +(safeEntry * posSize).toFixed(2) || 0;
      const margin = Number(pos.marginUSD) || +(notional / (Number(pos.leverage) || 20)).toFixed(2) || 0;
      let grossPnl = +(priceDelta * posSize).toFixed(2) || 0;
      if (margin > 0 && grossPnl < -margin) grossPnl = -margin;
      const estExitFee = +(livePrice * posSize * DELTA_FEE_RATES.TAKER).toFixed(2) || 0;
      const entryFee = Number(pos.entryFeeUSD) || +(notional * DELTA_FEE_RATES.TAKER).toFixed(2) || 0;
      const brokerage = +( entryFee + estExitFee ).toFixed(2);
      const estGst = +(brokerage * DELTA_FEE_RATES.GST_RATE).toFixed(2);
      const totalFees = +(brokerage + estGst).toFixed(2);
      const netPnl = +(grossPnl - totalFees).toFixed(2);

      pos.unrealizedGrossPnlUSD = isNaN(grossPnl) ? 0 : grossPnl;
      pos.feesUSD = isNaN(totalFees) ? 0 : totalFees;
      pos.unrealizedPnlUSD = isNaN(grossPnl) ? 0 : grossPnl;
      pos.unrealizedNetPnlUSD = isNaN(netPnl) ? 0 : netPnl;
      const risk = Number(pos.riskUSD) || 0;
      pos.unrealizedR = risk > 0 ? +(grossPnl / risk).toFixed(2) : 0;
      pos.roePercent = margin > 0 ? +((grossPnl / margin) * 100).toFixed(1) : 0;

      unrealizedGrossPnlUSD += (isNaN(grossPnl) ? 0 : grossPnl);
      unrealizedFeesUSD += (isNaN(totalFees) ? 0 : totalFees);
      unrealizedPnlUSD += (isNaN(grossPnl) ? 0 : grossPnl);
      unrealizedR += (isNaN(pos.unrealizedR) ? 0 : pos.unrealizedR);
    });

    const closed = this.trades.filter(t => t.status === 'CLOSED');
    const closedTotalR = +closed.reduce((acc, t) => acc + (Number(t.rMultiple) || 0), 0).toFixed(2);
    const closedPnlUSD = +closed.reduce((acc, t) => acc + (Number(t.pnlUSD) || 0), 0).toFixed(2);
    const safeBalance = (isNaN(this.balance) || !isFinite(this.balance) || this.balance <= 0) ? (this.initialBalance || 2000) : this.balance;
    const equity = +(safeBalance + unrealizedPnlUSD).toFixed(2);
    const netTotalR = +(closedTotalR + unrealizedR).toFixed(2);
    const netTotalPnlUSD = +(closedPnlUSD + unrealizedPnlUSD).toFixed(2);
    const usedMargin = +this.openPositions.reduce((acc, p) => acc + (Number(p.marginUSD) || 0), 0).toFixed(2);
    const availableMargin = Math.max(0, +(safeBalance - usedMargin).toFixed(2));

    return {
      balance: +safeBalance.toFixed(2),
      equity: isNaN(equity) ? +safeBalance.toFixed(2) : equity,
      usedMargin,
      availableMargin,
      unrealizedPnlUSD: +unrealizedPnlUSD.toFixed(2),
      unrealizedGrossPnlUSD: +unrealizedGrossPnlUSD.toFixed(2),
      unrealizedFeesUSD: +unrealizedFeesUSD.toFixed(2),
      unrealizedR: +unrealizedR.toFixed(2),
      closedTotalR,
      closedPnlUSD,
      netTotalR,
      netTotalPnlUSD,
      hasOpenPositions: this.openPositions.length > 0,
      openPositionsCount: this.openPositions.length
    };
  }

  getFinancialLedger(filterMonth = 'ALL') {
    const closed = this.trades.filter(t => t.status === 'CLOSED');
    
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const currentMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    // Group / filter by period: TODAY, THIS_MONTH, specific YYYY-MM, or ALL
    const filtered = closed.filter(t => {
      if (filterMonth === 'ALL') return true;
      const cTime = t.closedAt ? new Date(t.closedAt).getTime() : 0;
      if (filterMonth === 'TODAY') {
        return cTime >= startOfToday;
      }
      const d = new Date(t.closedAt || Date.now());
      const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      if (filterMonth === 'THIS_MONTH') {
        return monthKey === currentMonthKey;
      }
      if (typeof filterMonth === 'string' && filterMonth.startsWith('DATE:')) {
        const targetDate = filterMonth.replace('DATE:', '');
        const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        return dateKey === targetDate;
      }
      return monthKey === filterMonth;
    });

    const totalTrades = filtered.length;
    const wins = filtered.filter(t => Number(t.pnlUSD || 0) > 0 || (Number(t.pnlUSD || 0) === 0 && t.result === 'WIN'));
    const losses = filtered.filter(t => t.result === 'LIQUIDATED' || Number(t.pnlUSD || 0) < 0);
    const breakevens = filtered.filter(t => Number(t.pnlUSD || 0) === 0 && t.result !== 'WIN' && t.result !== 'LIQUIDATED');

    const totalGST = +filtered.reduce((acc, t) => {
      const g = Number(t.gstUSD ?? 0);
      return acc + g;
    }, 0).toFixed(2);
    const totalBrokerage = +filtered.reduce((acc, t) => {
      const fees = Number(t.totalChargesUSD || t.totalFeesUSD || t.feesUSD || 0);
      const g = Number(t.gstUSD ?? 0);
      const b = Number(t.brokerageFeeUSD !== undefined ? t.brokerageFeeUSD : +(fees - g).toFixed(2));
      return acc + b;
    }, 0).toFixed(2);
    const totalCharges = +(totalBrokerage + totalGST).toFixed(2);
    const netSettledPnl = +filtered.reduce((acc, t) => acc + (Number(t.pnlUSD) || 0), 0).toFixed(2);
    // Double-entry accounting: Gross PnL minus Charges equals Net Settled to the penny
    const totalGrossPnl = +(netSettledPnl + totalCharges).toFixed(2);
    const winRate = totalTrades > 0 ? +((wins.length / totalTrades) * 100).toFixed(1) : 0;

    // Available month options extracted from history
    const monthsSet = new Set();
    closed.forEach(t => {
      const d = new Date(t.closedAt || Date.now());
      const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      monthsSet.add(monthKey);
    });

    const availableMonths = Array.from(monthsSet).sort().reverse().map(key => {
      const [year, month] = key.split('-');
      const dateObj = new Date(Number(year), Number(month) - 1, 1);
      const label = dateObj.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
      return { key, label, isCurrent: key === currentMonthKey };
    });

    return {
      filterMonth,
      availableMonths,
      totalTrades,
      winCount: wins.length,
      lossCount: losses.length,
      breakevenCount: breakevens.length,
      winRate,
      totalGrossPnl,
      totalBrokerage,
      totalGST,
      totalCharges,
      netSettledPnl,
      trades: filtered,
      allTrades: closed
    };
  }

  getAnalytics() {
    const closed = this.trades.filter(t => t.status === 'CLOSED');
    const totalTrades = closed.length;
    const wins = closed.filter(t => Number(t.pnlUSD || 0) > 0 || (Number(t.pnlUSD || 0) === 0 && t.result === 'WIN'));
    const losses = closed.filter(t => t.result === 'LIQUIDATED' || Number(t.pnlUSD || 0) < 0);
    const breakevens = closed.filter(t => Number(t.pnlUSD || 0) === 0 && t.result !== 'WIN' && t.result !== 'LIQUIDATED');

    const winRate = totalTrades > 0 ? +((wins.length / totalTrades) * 100).toFixed(1) : 0;
    const totalR = +closed.reduce((acc, t) => acc + (t.rMultiple || 0), 0).toFixed(2);
    const totalPnlUSD = +closed.reduce((acc, t) => acc + (t.pnlUSD || 0), 0).toFixed(2);
    const totalFeesUSD = +closed.reduce((acc, t) => acc + (t.totalFeesUSD || t.feesUSD || 0), 0).toFixed(2);
    const grossPnlUSD = +(totalPnlUSD + totalFeesUSD).toFixed(2);

    const grossProfit = wins.reduce((acc, t) => acc + t.pnlUSD, 0);
    const grossLoss = Math.abs(losses.reduce((acc, t) => acc + t.pnlUSD, 0));
    const profitFactor = grossLoss > 0 ? +(grossProfit / grossLoss).toFixed(2) : grossProfit > 0 ? 99.9 : 0;

    const avgWinR = wins.length > 0 ? +(wins.reduce((a, b) => a + b.rMultiple, 0) / wins.length).toFixed(2) : 0;
    const avgLossR = losses.length > 0 ? +(losses.reduce((a, b) => a + b.rMultiple, 0) / losses.length).toFixed(2) : 0;

    // Consecutive losing streaks
    let maxLosingStreak = 0;
    let currentLossStreak = 0;
    [...closed].reverse().forEach(t => {
      if (t.result === 'LOSS') {
        currentLossStreak++;
        if (currentLossStreak > maxLosingStreak) maxLosingStreak = currentLossStreak;
      } else {
        currentLossStreak = 0;
      }
    });

    const unrealizedPnlUSD = +this.openPositions.reduce((acc, p) => acc + (p.unrealizedPnlUSD || 0), 0).toFixed(2);
    const unrealizedR = +this.openPositions.reduce((acc, p) => acc + (p.unrealizedR || 0), 0).toFixed(2);
    const usedMargin = +this.openPositions.reduce((acc, p) => acc + (p.marginUSD || 0), 0).toFixed(2);

    return {
      balance: +this.balance.toFixed(2),
      initialBalance: this.initialBalance,
      equity: +(this.balance + unrealizedPnlUSD).toFixed(2),
      usedMargin,
      unrealizedPnlUSD,
      unrealizedR,
      netTotalR: +(totalR + unrealizedR).toFixed(2),
      totalTrades,
      winCount: wins.length,
      lossCount: losses.length,
      breakevenCount: breakevens.length,
      winRate,
      totalR,
      totalPnlUSD,
      totalFeesUSD,
      grossPnlUSD,
      profitFactor,
      avgWinR,
      avgLossR,
      maxLosingStreak,
      openPositionsCount: this.openPositions.length
    };
  }

  resetAccount(clearTrades = true) {
    this.balance = this.initialBalance;
    this.openPositions = [];
    if (clearTrades) {
      this.trades = [];
    }

    try {
      if (typeof localStorage !== 'undefined') {
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && (
            k.startsWith('ai_copilot_paper_') || 
            k.startsWith('monday_paper_') || 
            k.startsWith('monday_open_')
          )) {
            keysToRemove.push(k);
          }
        }
        keysToRemove.forEach(k => localStorage.removeItem(k));
      }
    } catch (e) {}
  }
}
