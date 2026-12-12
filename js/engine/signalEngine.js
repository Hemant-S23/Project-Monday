/**
 * MONDAY Alpha Radar — Institutional Signal & Execution Engine
 * Evaluates multi-asset confluence, issues structured limit orders with precise timestamps,
 * enforces dynamic validity windows, and autonomously manages order lifecycle.
 */

import { evaluateBreakevenPromotion } from './marketStateEngine.js';

export const MAX_CONCURRENT_SIGNALS = 6;

export const STABLECOIN_ASSETS = new Set([
  'USD1', 'USDT', 'USDC', 'DAI', 'FDUSD', 'USDE', 'PYUSD', 'TUSD', 'USDD',
  'RLUSD', 'EURC', 'USDP', 'BUSD', 'GUSD', 'PAX', 'FRAX', 'LUSD', 'SUSD',
  'CRVUSD', 'USDS', 'USDG', 'AUDD', 'CADC', 'GYEN', 'ZUSD', 'EURT', 'USDTB'
]);

export function isStablecoinAsset(asset) {
  if (!asset) return false;
  const clean = String(asset).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return STABLECOIN_ASSETS.has(clean);
}

/**
 * Normalizes a closed trade or cloud signal into canonical Alpha Radar status & realized R.
 * Prevents early circuit-breaker / manual green exits (+0.05R) from impersonating full +2.0R TP hits.
 */
export function classifyClosedSignalOutcome({ exitReason = '', result = '', rMultiple = null, pnlUSD = 0, breakEvenLocked = false, riskReward = 2.0, tradeId = null } = {}) {
  const rrTarget = Math.max(1.5, Number(riskReward) || 2.0);
  const hasNumericR = rMultiple !== null && rMultiple !== undefined && rMultiple !== '' && Number.isFinite(Number(rMultiple));
  const rawR = hasNumericR ? Number(rMultiple) : null;
  const reason = String(exitReason || '').toUpperCase();
  const res = String(result || '').toUpperCase();
  const pnl = Number(pnlUSD || 0);

  const isExplicitTP = reason === 'TAKE_PROFIT' || reason === 'TAKE PROFIT HIT' || reason === 'TP_HIT';
  const isEarlyOrProtectedReason = reason === 'CIRCUIT_BREAKER' || reason === 'MANUAL' || reason === 'BREAKEVEN_LOCK' || reason.includes('SHIELD') || reason.includes('BENCHMARK') || reason.includes('INVALIDATION');
  const minTrueTpR = Math.max(1.0, rrTarget * 0.7);
  const isLinkedPartialWin = !!tradeId && res === 'WIN' && rawR !== null && rawR > 0 && rawR < minTrueTpR;

  if (res === 'LOSS' || reason === 'STOP_LOSS' || (rawR !== null && rawR < 0) || pnl < 0) {
    const settledLossR = (rawR !== null && rawR < 0) ? +Math.max(-1.0, rawR).toFixed(2) : -1.0;
    return { status: 'SL_HIT', realizedR: settledLossR };
  }

  if (!isEarlyOrProtectedReason && !isLinkedPartialWin && (isExplicitTP || (res === 'WIN' && rawR !== null && rawR >= minTrueTpR) || (res === 'WIN' && !tradeId && rawR === null))) {
    const settledR = (rawR !== null && rawR >= 1.0) ? +rawR.toFixed(2) : +rrTarget.toFixed(2);
    return { status: 'TP_HIT', realizedR: settledR };
  }

  const settledR = (rawR !== null && rawR >= 0) ? +rawR.toFixed(2) : 0.1;
  return { status: 'BE_HIT', realizedR: settledR };
}

export function formatLevelPrice(val, asset) {
  const n = Number(val);
  if (isNaN(n)) return 0;
  if (asset === 'BTC') return +n.toFixed(1);
  if (asset === 'ETH' || asset === 'SOL') return +n.toFixed(2);
  if (n < 0.0001) return +n.toFixed(8);
  if (n < 0.001) return +n.toFixed(7);
  if (n < 0.1) return +n.toFixed(5);
  if (n < 1) return +n.toFixed(4);
  if (n < 100) return +n.toFixed(3);
  return +n.toFixed(2);
}

export class SignalEngine {
  constructor() {
    this.storageKey = 'monday_alpha_signals';
    this.archivedClearedAt = 0;
    // Eradicate browser localStorage signals on boot (100% Cloud-First)
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('monday_signals_cleared_at');
        localStorage.removeItem('monday_alpha_signals');
      }
    } catch (e) {}
    this.signals = [];
    this.listeners = new Set();
    this.lastScannedPrices = new Map();
    this.onSignalFillCallback = null;
    this.onSignalChangeCallback = null;
  }

  setArchivedClearedAt(timestamp) {
    const t = Number(timestamp) || 0;
    if (t > this.archivedClearedAt) {
      this.archivedClearedAt = t;
      this.notify();
    }
  }

  clearArchived(timestamp = Date.now()) {
    this.setArchivedClearedAt(timestamp);
    // Instant UI prune: remove ONLY unexecuted expired or invalidated setups.
    // NEVER delete completed trades (TP_HIT or SL_HIT) so Cumulative Alpha and win track record remain intact forever.
    this.signals = this.signals.filter(s => {
      if (!s.asset) return false;
      const issuedTime = Number(s.issuedAt) || 0;
      // Stale Unfilled Orders: Purge PENDING orders older than 24 hours
      if (issuedTime > 0 && (Date.now() - issuedTime > 24 * 60 * 60 * 1000) && s.status === 'PENDING') {
        return false;
      }
      // Keep all ACTIVE, PENDING, TP_HIT, BE_HIT, SL_HIT permanently safe
      if (s.status === 'EXPIRED' || s.status === 'INVALIDATED') {
        return false;
      }
      return true;
    });
    this.saveSignals();
  }

  clearAllSignals(timestamp = Date.now()) {
    this.signals = [];
    this.saveSignals();
    this.setArchivedClearedAt(timestamp);
  }

  setOnSignalFill(callback) {
    this.onSignalFillCallback = callback;
  }

  setOnSignalChange(callback) {
    this.onSignalChangeCallback = callback;
  }

  deduplicateSignals(list = null) {
    const target = list || this.signals;
    const seen = new Set();
    const deduped = [];

    for (const s of target) {
      if (!s || !s.asset) continue;
      const entryF = formatLevelPrice(s.entryPrice, s.asset);
      const direction = (s.direction || 'LONG').toUpperCase();
      // Distinguish signals uniquely by asset, direction, entry level, and calendar date:
      // Permanently collapses all phantom clone loops into a single authoritative setup
      const dateKey = s.issuedAt ? new Date(s.issuedAt).toDateString() : '';
      const sigKey = `${s.asset}_${direction}_${entryF}_${dateKey}`;

      if (!seen.has(sigKey)) {
        seen.add(sigKey);
        deduped.push(s);
      }
    }
    if (!list) {
      this.signals = deduped;
    }
    return deduped;
  }

  loadSignals() {
    // 100% Cloud-First Architecture:
    // Browser storage eradicated. Signals are synchronized purely from Supabase Cloud.
    return [];
  }

  saveSignals() {
    // In-memory update; zero browser localStorage writes
    this.deduplicateSignals();
    this.notify();
    if (typeof this.onSignalChangeCallback === 'function' && this.signals.length > 0) {
      try {
        this.onSignalChangeCallback(this.signals[0]);
      } catch (e) {}
    }
  }

  formatCloudSignal(ct) {
    if (!ct || !ct.asset) return null;
    let meta = {};
    if (ct.strategy) {
      try { meta = typeof ct.strategy === 'string' ? JSON.parse(ct.strategy) : ct.strategy; } catch (e) {}
    }
    const rawStatus = (ct.status || '').replace('SIGNAL_', '').trim();
    let status = rawStatus || (ct.result === 'WIN' ? 'TP_HIT' : (ct.result === 'BREAKEVEN' ? 'BE_HIT' : (ct.result === 'LOSS' ? 'SL_HIT' : 'ACTIVE')));
    const rrNum = Number(ct.rr_ratio) || 2.0;
    let realizedR = 0;

    if (status === 'TP_HIT' || status === 'BE_HIT' || status === 'SL_HIT') {
      const outcome = classifyClosedSignalOutcome({
        exitReason: meta.exitReason || (status === 'BE_HIT' ? 'BREAKEVEN_LOCK' : (status === 'SL_HIT' ? 'STOP_LOSS' : '')),
        result: ct.result || (status === 'TP_HIT' ? 'WIN' : (status === 'BE_HIT' ? 'BREAKEVEN' : 'LOSS')),
        rMultiple: ct.r_multiple,
        pnlUSD: ct.pnl_usd || 0,
        breakEvenLocked: !!meta.breakEvenLocked,
        riskReward: rrNum,
        tradeId: meta.tradeId || null
      });
      status = outcome.status;
      realizedR = outcome.realizedR;
    }

    const entryP = formatLevelPrice(ct.entry_price, ct.asset);
    const slP = formatLevelPrice(ct.stop_loss, ct.asset);
    const tpP = formatLevelPrice(ct.target_price, ct.asset);

    return {
      id: ct.id,
      tradeId: meta.tradeId || null,
      setupType: meta.setupType || null,
      asset: ct.asset,
      direction: ct.direction,
      orderType: 'LIMIT',
      entryPrice: entryP,
      stopLossPrice: slP,
      initialStopLoss: meta.initialStopLoss ? formatLevelPrice(meta.initialStopLoss, ct.asset) : slP,
      takeProfitPrice: tpP,
      riskReward: rrNum,
      confluenceScore: meta.confluenceScore || 85,
      confluenceGrade: meta.confluenceGrade || 'GRADE A',
      rationale: Array.isArray(meta.rationale) && meta.rationale.length > 0
        ? meta.rationale
        : ['1H HTF Directional Confluence', 'Institutional Order Flow'],
      currencySymbol: meta.currencySymbol || '$',
      issuedAt: meta.issuedAt || (ct.created_at ? new Date(ct.created_at).getTime() : Date.now()),
      validityMinutes: meta.validityMinutes || 45,
      expiresAt: meta.expiresAt || (Date.now() + 2700000),
      status,
      breakEvenLocked: !!meta.breakEvenLocked,
      inPortfolio: false,
      filledAt: meta.filledAt || null,
      closedAt: ct.closed_at ? new Date(ct.closed_at).getTime() : meta.closedAt || null,
      realizedR
    };
  }

  /**
   * Cross-Browser Cloud Reconciler:
   * Merges authoritative signals from Supabase Cloud into local Alpha Radar desk
   */
  mergeCloudSignals(cloudSignals = []) {
    if (!Array.isArray(cloudSignals)) return;
    let hasChanged = false;

    // Cloud Master Filter: Identify authoritative cloud signal IDs & keys
    const cloudIds = new Set(cloudSignals.map(ct => ct.id));
    const cloudKeys = new Set(cloudSignals.map(ct => `${ct.asset}_${ct.direction}_${formatLevelPrice(ct.entry_price, ct.asset)}`));

    // Pure Cloud Purge: Only eliminate local phantom setups that do not exist in the Cloud
    // Never delete completed win/loss history from memory on cloud merge
    const beforeCount = this.signals.length;
    this.signals = this.signals.filter(s => {
      if (s.inPortfolio || (s.tradeId && s.tradeId.startsWith('TRADE-'))) return true;
      if (s.status === 'TP_HIT' || s.status === 'BE_HIT' || s.status === 'SL_HIT') return true;
      const sKey = `${s.asset}_${s.direction}_${formatLevelPrice(s.entryPrice, s.asset)}`;
      return cloudIds.has(s.id) || cloudKeys.has(sKey);
    });
    if (this.signals.length !== beforeCount) {
      hasChanged = true;
    }

    for (const ct of cloudSignals) {
      if (!ct || !ct.asset) continue;
      let meta = {};
      if (ct.strategy) {
        try { meta = JSON.parse(ct.strategy); } catch (e) {}
      }
      const isMirrorArtifact = Array.isArray(meta.rationale) && meta.rationale[0] === 'Auto-Pilot Neural Execution';
      if (isStablecoinAsset(ct.asset) || isMirrorArtifact) {
        const pruneIdx = this.signals.findIndex(s => s.id === ct.id || isStablecoinAsset(s.asset));
        if (pruneIdx >= 0) {
          this.signals.splice(pruneIdx, 1);
          hasChanged = true;
        }
        continue;
      }
      const rawStatus = (ct.status || '').replace('SIGNAL_', '').trim();
      let status = rawStatus || (ct.result === 'WIN' ? 'TP_HIT' : (ct.result === 'BREAKEVEN' ? 'BE_HIT' : (ct.result === 'LOSS' ? 'SL_HIT' : 'ACTIVE')));
      const rrNum = Number(ct.rr_ratio) || 2.0;
      let realizedR = 0;

      if (status === 'TP_HIT' || status === 'BE_HIT' || status === 'SL_HIT') {
        const outcome = classifyClosedSignalOutcome({
          exitReason: meta.exitReason || (status === 'BE_HIT' ? 'BREAKEVEN_LOCK' : (status === 'SL_HIT' ? 'STOP_LOSS' : '')),
          result: ct.result || (status === 'TP_HIT' ? 'WIN' : (status === 'BE_HIT' ? 'BREAKEVEN' : 'LOSS')),
          rMultiple: ct.r_multiple,
          pnlUSD: ct.pnl_usd || 0,
          breakEvenLocked: !!meta.breakEvenLocked,
          riskReward: rrNum,
          tradeId: meta.tradeId || null
        });
        status = outcome.status;
        realizedR = outcome.realizedR;
      }

      const entryP = formatLevelPrice(ct.entry_price, ct.asset);
      const slP = formatLevelPrice(ct.stop_loss, ct.asset);
      const tpP = formatLevelPrice(ct.target_price, ct.asset);

      const existingIndex = this.signals.findIndex(s => 
        s.id === ct.id || 
        (meta.tradeId && s.tradeId === meta.tradeId) ||
        (s.asset === ct.asset && s.direction === ct.direction && Math.abs(Number(s.entryPrice) - Number(entryP)) < 0.001)
      );

      // Filter out cloud signals that were cleared by this user's archive watermark (unfilled expired only)
      const isArchived = status === 'INVALIDATED' || status === 'EXPIRED';
      const sigTime = ct.closed_at ? new Date(ct.closed_at).getTime() : (meta.closedAt || meta.issuedAt || (ct.created_at ? new Date(ct.created_at).getTime() : 0));
      if (isArchived && this.archivedClearedAt > 0 && sigTime <= this.archivedClearedAt) {
        // If it was already loaded locally, prune it
        if (existingIndex >= 0) {
          this.signals.splice(existingIndex, 1);
          hasChanged = true;
        }
        continue;
      }

      if (existingIndex >= 0) {
        const existing = this.signals[existingIndex];
        // Cloud-First Authority: Always mirror canonical cloud state, tradeId, setupType, breakeven lock, and realized R
        if (existing.status !== status || existing.stopLossPrice !== slP || !!existing.breakEvenLocked !== !!meta.breakEvenLocked || existing.realizedR !== realizedR || (meta.tradeId && existing.tradeId !== meta.tradeId) || (meta.setupType && !existing.setupType)) {
          existing.status = status;
          existing.stopLossPrice = slP;
          existing.breakEvenLocked = !!meta.breakEvenLocked;
          if (meta.tradeId) existing.tradeId = meta.tradeId;
          if (meta.setupType) existing.setupType = meta.setupType;
          existing.closedAt = ct.closed_at ? new Date(ct.closed_at).getTime() : (meta.closedAt || existing.closedAt || Date.now());
          existing.realizedR = realizedR;
          hasChanged = true;
        }
      } else {
        const newSig = {
          id: ct.id,
          tradeId: meta.tradeId || null,
          setupType: meta.setupType || null,
          asset: ct.asset,
          direction: ct.direction,
          orderType: 'LIMIT',
          entryPrice: entryP,
          stopLossPrice: slP,
          initialStopLoss: meta.initialStopLoss ? formatLevelPrice(meta.initialStopLoss, ct.asset) : slP,
          takeProfitPrice: tpP,
          riskReward: rrNum,
          confluenceScore: meta.confluenceScore || 85,
          confluenceGrade: meta.confluenceGrade || 'GRADE A',
          rationale: Array.isArray(meta.rationale) && meta.rationale.length > 0 
            ? meta.rationale 
            : ['1H HTF Directional Confluence', 'Institutional Order Flow'],
          currencySymbol: meta.currencySymbol || '$',
          issuedAt: meta.issuedAt || (ct.created_at ? new Date(ct.created_at).getTime() : Date.now()),
          validityMinutes: meta.validityMinutes || 45,
          expiresAt: meta.expiresAt || (Date.now() + 2700000),
          status: status,
          breakEvenLocked: !!meta.breakEvenLocked,
          inPortfolio: false,
          filledAt: meta.filledAt || null,
          closedAt: ct.closed_at ? new Date(ct.closed_at).getTime() : meta.closedAt || null,
          realizedR
        };
        this.signals.push(newSig);
        hasChanged = true;
      }
    }

    if (hasChanged) {
      // Prioritize active and pending signals over completed/archived
      this.signals.sort((a, b) => {
        const order = { 'PENDING': 3, 'ACTIVE': 2, 'TP_HIT': 1, 'SL_HIT': 1, 'EXPIRED': 0, 'INVALIDATED': 0 };
        const scoreA = order[a.status] !== undefined ? order[a.status] : 1;
        const scoreB = order[b.status] !== undefined ? order[b.status] : 1;
        if (scoreB !== scoreA) return scoreB - scoreA;
        return (b.issuedAt || 0) - (a.issuedAt || 0);
      });
      this.deduplicateSignals();
      this.saveSignals();
    }
  }

  subscribe(listener) {
    if (typeof listener === 'function') {
      this.listeners.add(listener);
    }
    return () => this.listeners.delete(listener);
  }

  notify() {
    this.listeners.forEach(cb => {
      try {
        cb(this.getSignals());
      } catch (e) {}
    });
  }

  /**
   * Process a strategy evaluation from StrategyEngine for an asset
   */
  processStrategyResult(asset, evalData) {
    if (!evalData || !evalData.strategyResult) return null;
    if (isStablecoinAsset(asset)) return null;
    const { strategyResult, currentPrice, currencySymbol = '$' } = evalData;

    // 1. Strict Real-Data Gate: For Crypto, reject any signals generated on synthetic/fallback candles
    if (currencySymbol === '$' && (evalData.isSynthetic || evalData.candlesAreSynthetic)) {
      return null;
    }

    // 2. Minimum Liquidity & Price Gate: Skip sub-cent penny tokens and dead assets (< $0.005 or zero volume)
    if (currencySymbol === '$') {
      if (!currentPrice || currentPrice < 0.005) {
        return null;
      }
      if (evalData.volume && evalData.volume > 0 && evalData.volume < 10000) {
        return null;
      }
    }

    // 3. Cooldown Gate: 90m after SL/Invalidation to avoid choppy churn; 30m after TP/BE
    const recentClosed = this.signals.find(s => {
      if (s.asset !== asset || !['SL_HIT', 'TP_HIT', 'BE_HIT', 'INVALIDATED'].includes(s.status) || !s.closedAt) return false;
      const cooldownMs = (s.status === 'SL_HIT' || s.status === 'INVALIDATED') ? (90 * 60 * 1000) : (30 * 60 * 1000);
      return (Date.now() - s.closedAt) < cooldownMs;
    });
    if (recentClosed) {
      return null;
    }

    // Check existing active or pending signal for this asset
    const existingActive = this.signals.find(s => 
      s.asset === asset && (s.status === 'PENDING' || s.status === 'ACTIVE')
    );

    // If an active signal exists, check for structural invalidation from engine
    if (existingActive) {
      if (strategyResult.state === 'CANCELLED' && existingActive.status === 'PENDING') {
        existingActive.status = 'INVALIDATED';
        existingActive.invalidatedReason = strategyResult.reasoning?.[0] || 'Market structure broken';
        existingActive.closedAt = Date.now();
        this.saveSignals();
      }
      return existingActive;
    }

    // Strict Desk Quality Cap: Prevent flooding >6 simultaneous correlated PENDING/ACTIVE setups
    const openSignalsCount = this.signals.filter(s => s.status === 'PENDING' || s.status === 'ACTIVE').length;
    if (openSignalsCount >= MAX_CONCURRENT_SIGNALS) {
      return null;
    }

    // 🔒 STRICT INSTITUTIONAL GATE: Only issue signals for CONFIRMED setups with Grade A (Confluence >= 75%)
    // Zero-tolerance for unconfirmed "DEVELOPING" or "WAIT" states.
    const levels = strategyResult.levels;
    const targetVal = levels ? (levels.takeProfit || levels.target) : null;
    const isConfirmed = strategyResult.state === 'CONFIRMED';
    const hasInstitutionalConfluence = (strategyResult.confluenceScore || 0) >= 75;
    const isStateEligible = strategyResult.state !== 'CANCELLED' && strategyResult.state !== 'NO SETUP';
    const hasValidLevels = levels && levels.entry && levels.stopLoss && targetVal;

    if (!isConfirmed || !hasInstitutionalConfluence || !isStateEligible || !hasValidLevels) {
      return null;
    }

    const minRR = Number(levels.rrRatio) || 2.0;
    if (minRR < 1.5) return null; // Strict Risk:Reward safety gate

    // 4. Math & Physical Distance Safety Gate:
    // Entry, Stop Loss, and Take Profit MUST have distinct values and minimum physical separation
    const entryVal = Number(levels.entry);
    const slVal = Number(levels.stopLoss);
    const tpVal = Number(targetVal);

    if (entryVal <= 0 || slVal <= 0 || tpVal <= 0) return null;
    if (entryVal === slVal || entryVal === tpVal || slVal === tpVal) return null;

    const minDistance = entryVal * 0.003; // minimum 0.3% physical separation
    if (Math.abs(entryVal - slVal) < minDistance || Math.abs(tpVal - entryVal) < minDistance) {
      return null;
    }

    // Directional integrity check
    const direction = strategyResult.direction || (entryVal < tpVal ? 'LONG' : 'SHORT');
    if (direction === 'LONG' && (tpVal <= entryVal || slVal >= entryVal)) {
      return null;
    }
    if (direction === 'SHORT' && (tpVal >= entryVal || slVal <= entryVal)) {
      return null;
    }

    // Auto-Pilot Pre-Flight Price Sanity Firewall: If market has reached or crossed SL or TP, block signal
    const livePrice = Number(currentPrice) || entryVal;
    if (direction === 'LONG') {
      if (livePrice <= slVal || livePrice >= tpVal) return null;
    } else {
      if (livePrice >= slVal || livePrice <= tpVal) return null;
    }

    const entryPrice = formatLevelPrice(entryVal, asset);
    const stopLossPrice = formatLevelPrice(slVal, asset);
    const takeProfitPrice = formatLevelPrice(tpVal, asset);

    // Final Guard: Verify that formatted numbers never collapse and post-rounding R:R remains >= 1.5
    if (entryPrice === stopLossPrice || entryPrice === takeProfitPrice || stopLossPrice === takeProfitPrice) {
      return null;
    }
    const roundedRisk = Math.abs(entryPrice - stopLossPrice);
    const roundedReward = Math.abs(takeProfitPrice - entryPrice);
    const verifiedRR = roundedRisk > 0 ? +(roundedReward / roundedRisk).toFixed(2) : 0;
    if (verifiedRR < 1.5) {
      return null;
    }

    // Dynamic Validity Window: 45 minutes for 5M pullback, 90 mins for 1H HTF confirmation
    const validityMinutes = strategyResult.htfTrend?.direction !== 'UNCLEAR' ? 45 : 30;
    const now = Date.now();

    const signal = {
      id: `SIG-${asset}-${now}`,
      asset,
      direction,
      setupType: strategyResult.setupType || null,
      orderType: 'LIMIT',
      entryPrice,
      stopLossPrice,
      takeProfitPrice,
      riskReward: verifiedRR,
      confluenceScore: strategyResult.confluenceScore || 80,
      confluenceGrade: strategyResult.confluenceGrade || 'GRADE A',
      rationale: Array.isArray(strategyResult.reasoning) && strategyResult.reasoning.length > 0
        ? strategyResult.reasoning.slice(0, 3)
        : ['1H HTF Directional Confluence', 'Institutional Liquidity Retracement', 'Strict 1:2 R:R Asymmetry'],
      currencySymbol,
      issuedAt: now,
      validityMinutes,
      expiresAt: now + (validityMinutes * 60 * 1000),
      status: 'PENDING', // PENDING -> ACTIVE -> TP_HIT | SL_HIT | EXPIRED | INVALIDATED
      inPortfolio: false,
      tradeId: null,
      filledAt: null,
      closedAt: null,
      realizedR: 0
    };

    // Prepend new signal
    this.signals.unshift(signal);
    this.saveSignals();
    return signal;
  }

  /**
   * Price ticker lifecycle watcher
   * Updates state on each price tick across coins
   */
  onPriceTick(asset, price) {
    if (!price || isNaN(price) || isStablecoinAsset(asset)) return;
    this.lastScannedPrices.set(asset, Number(price));

    const now = Date.now();
    let hasChanged = false;

    this.signals.forEach(signal => {
      if (signal.asset !== asset) return;
      if (signal.status !== 'PENDING' && signal.status !== 'ACTIVE') return;

      // 1. Check expiration for pending signals
      if (signal.status === 'PENDING' && now >= signal.expiresAt) {
        signal.status = 'EXPIRED';
        signal.closedAt = now;
        hasChanged = true;
        return;
      }

      // 2. Pending limit order state transitions
      if (signal.status === 'PENDING') {
        if (signal.direction === 'LONG') {
          // If price touches or dips below limit entry: ORDER FILLED
          if (price <= signal.entryPrice) {
            signal.status = 'ACTIVE';
            signal.filledAt = now;
            hasChanged = true;
            if (typeof this.onSignalFillCallback === 'function') {
              try { this.onSignalFillCallback(signal); } catch (e) { console.error('[SignalEngine] Fill callback error:', e); }
            }
          } 
          // If price shoots up directly to target BEFORE entering: INVALIDATED
          else if (price >= signal.takeProfitPrice) {
            signal.status = 'INVALIDATED';
            signal.invalidatedReason = 'Price hit target without triggering entry limit.';
            signal.closedAt = now;
            hasChanged = true;
          }
          // If price crashes past stop loss BEFORE entering: INVALIDATED
          else if (price <= signal.stopLossPrice) {
            signal.status = 'INVALIDATED';
            signal.invalidatedReason = 'Price breached invalidation level before entry.';
            signal.closedAt = now;
            hasChanged = true;
          }
        } else if (signal.direction === 'SHORT') {
          // If price rallies to or above limit entry: ORDER FILLED
          if (price >= signal.entryPrice) {
            signal.status = 'ACTIVE';
            signal.filledAt = now;
            hasChanged = true;
            if (typeof this.onSignalFillCallback === 'function') {
              try { this.onSignalFillCallback(signal); } catch (e) { console.error('[SignalEngine] Fill callback error:', e); }
            }
          }
          // If price dumps directly to target BEFORE entering: INVALIDATED
          else if (price <= signal.takeProfitPrice) {
            signal.status = 'INVALIDATED';
            signal.invalidatedReason = 'Price hit target without triggering entry limit.';
            signal.closedAt = now;
            hasChanged = true;
          }
          // If price pumps past stop loss BEFORE entering: INVALIDATED
          else if (price >= signal.stopLossPrice) {
            signal.status = 'INVALIDATED';
            signal.invalidatedReason = 'Price breached invalidation level before entry.';
            signal.closedAt = now;
            hasChanged = true;
          }
        }
      }

      // 3. Active position state transitions: Managed canonically by 24/7 Cloud Daemon
      // to prevent single-browser tick flickers from falsely triggering SL/TP prematurely
      else if (signal.status === 'ACTIVE' && !signal.id?.startsWith('SIG-')) {
        if (signal.direction === 'LONG') {
          if (price >= signal.takeProfitPrice) {
            signal.status = 'TP_HIT';
            signal.closedAt = now;
            signal.realizedR = signal.riskReward;
            hasChanged = true;
          } else if (price <= signal.stopLossPrice) {
            signal.status = 'SL_HIT';
            signal.closedAt = now;
            signal.realizedR = -1.0;
            hasChanged = true;
          }
        } else if (signal.direction === 'SHORT') {
          if (price <= signal.takeProfitPrice) {
            signal.status = 'TP_HIT';
            signal.closedAt = now;
            signal.realizedR = signal.riskReward;
            hasChanged = true;
          } else if (price >= signal.stopLossPrice) {
            signal.status = 'SL_HIT';
            signal.closedAt = now;
            signal.realizedR = -1.0;
            hasChanged = true;
          }
        }
      }
    });

    if (hasChanged) {
      this.saveSignals();
    }
  }

  /**
   * Directly registers an executed position into the signals desk
   * Ensures any trade taken by Auto-Pilot or manual desk immediately appears as an ACTIVE signal card
   */
  registerExecutedPosition(pos) {
    if (!pos || !pos.asset) return null;
    if (isStablecoinAsset(pos.asset)) return null;
    if (pos.id && (pos.id.toLowerCase().includes('test') || pos.id.toLowerCase().includes('bat'))) return null;
    if (pos.asset === 'BTC' && Number(pos.entry) === 60000) return null;
    const now = Date.now();
    const entryPrice = formatLevelPrice(pos.entry, pos.asset);
    const direction = (pos.direction || 'LONG').toUpperCase();

    // 1. Link ONLY to existing genuine Alpha Radar signal (never manufacture synthetic cards from arbitrary Auto-Pilot trades)
    let sig = this.signals.find(s => 
      (pos.signalId && s.id === pos.signalId) ||
      (pos.id && s.tradeId === pos.id) ||
      (s.asset === pos.asset && s.direction === direction && Math.abs(Number(s.entryPrice) - Number(entryPrice)) < 0.001)
    );
    if (sig) {
      if (sig.status === 'PENDING' || sig.status === 'ACTIVE') {
        sig.status = 'ACTIVE';
        sig.inPortfolio = true;
        sig.tradeId = pos.id;
        sig.filledAt = sig.filledAt || now;
        this.saveSignals();
      }
      return sig;
    }

    return null;
  }

  /**
   * Synchronizes signal status when an actual position closes in PaperTrader
   */
  onPositionClosed(closedPos, result = null, exitPrice = null) {
    if (!closedPos || !closedPos.asset) return;
    const now = Date.now();
    const sig = this.signals.find(s => 
      (closedPos.id && s.tradeId === closedPos.id) || 
      (s.asset === closedPos.asset && s.status === 'ACTIVE')
    );
    if (!sig) return;

    sig.inPortfolio = false;
    sig.closedAt = now;
    const pnlVal = Number(closedPos.pnlUSD ?? closedPos.realizedPnlUSD ?? 0);
    const outcome = classifyClosedSignalOutcome({
      exitReason: closedPos.exitReason || closedPos.closeReason || result,
      result: closedPos.result || result,
      rMultiple: closedPos.rMultiple,
      pnlUSD: pnlVal,
      breakEvenLocked: !!closedPos.breakEvenLocked || !!sig.breakEvenLocked,
      riskReward: sig.riskReward || 2.0,
      tradeId: closedPos.id || sig.tradeId || null
    });
    sig.status = outcome.status;
    sig.realizedR = outcome.realizedR;
    this.saveSignals();
  }

  /**
   * Synchronizes the inPortfolio flag with the live openPositions list
   */
  syncOpenPositions(openPositions = []) {
    const activeAssets = new Set((openPositions || []).map(p => p.asset));
    let hasChanged = false;
    this.signals.forEach(s => {
      if (s.status === 'ACTIVE') {
        const shouldBeIn = activeAssets.has(s.asset);
        if (s.inPortfolio !== shouldBeIn) {
          s.inPortfolio = shouldBeIn;
          hasChanged = true;
        }
      } else if (s.inPortfolio) {
        s.inPortfolio = false;
        hasChanged = true;
      }
    });
    if (hasChanged) {
      this.saveSignals();
    }
  }

  /**
   * Historical Downtime Catch-Up for Alpha Signals
   * Audits unresolved ACTIVE and PENDING signals against 5M historical candles
   * Ensures sleeping/throttled browser tabs catch all Target Hits & Stop Losses immediately on wake-up!
   */
  async auditDowntimeSignals(cryptoAdapter = null) {
    const now = Date.now();
    if (this._lastAuditDowntime && (now - this._lastAuditDowntime < 20000)) {
      return [];
    }
    this._lastAuditDowntime = now;

    const unresolved = this.signals.filter(s => s.status === 'PENDING' || s.status === 'ACTIVE');
    if (unresolved.length === 0) return [];

    let hasChanged = false;
    const resolved = [];

    await Promise.all(unresolved.map(async (sig) => {
      try {
        const cleanAsset = (sig.asset || 'BTC').toUpperCase().replace(/\/USD$/, '').replace(/-USD$/, '');
        let candles = [];

        // 1. Fetch recent 5M candles from Coinbase API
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
              candles = data.map(c => ({
                time: c[0] * 1000,
                low: parseFloat(c[1]),
                high: parseFloat(c[2]),
                open: parseFloat(c[3]),
                close: parseFloat(c[4])
              })).sort((a, b) => a.time - b.time);
            }
          }
        } catch (fetchErr) {}

        // Never audit synthetic random fallback candles
        const isSynth = typeof cryptoAdapter?.isAssetSynthetic === 'function' && cryptoAdapter.isAssetSynthetic(cleanAsset);
        if (!isSynth && (!candles || candles.length === 0) && cryptoAdapter && typeof cryptoAdapter.getHistoricalCandles === 'function') {
          try {
            const cached = await cryptoAdapter.getHistoricalCandles(cleanAsset, '5M');
            const stillSynth = typeof cryptoAdapter.isAssetSynthetic === 'function' && cryptoAdapter.isAssetSynthetic(cleanAsset);
            if (!stillSynth && Array.isArray(cached) && cached.length > 0) {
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

        if (!candles || candles.length === 0) return;

        const isLong = (sig.direction || 'LONG').toUpperCase() === 'LONG';
        const startTime = sig.issuedAt || (Date.now() - 86400000);
        // Strictly inspect candles started AT or AFTER signal issuance (zero pre-issue phantom fills)
        const relevantCandles = candles.filter(c => c.time >= startTime);

        // 6-hour Zombie Signal Expiration: prevent stuck chop signals from holding forever (never expire linked open trades)
        const activeStart = sig.filledAt || sig.issuedAt || 0;
        if (sig.status === 'ACTIVE' && !sig.inPortfolio && !sig.tradeId && activeStart > 0 && (now - activeStart) > 6 * 60 * 60 * 1000) {
          sig.status = 'EXPIRED';
          sig.closedAt = now;
          sig.invalidatedReason = '6h structural window elapsed cleanly.';
          hasChanged = true;
          resolved.push(sig);
          return;
        }

        const initSl = Number(sig.initialStopLoss || sig.stopLossPrice || 0);
        const initRiskDist = initSl > 0 ? Math.abs(Number(sig.entryPrice || 0) - initSl) : 0;

        for (const candle of relevantCandles) {
          // If still PENDING, check if candle touched limit entry
          if (sig.status === 'PENDING') {
            const entryTouched = isLong ? (candle.low <= sig.entryPrice) : (candle.high >= sig.entryPrice);
            if (entryTouched) {
              sig.status = 'ACTIVE';
              sig.filledAt = candle.time;
              hasChanged = true;
            }
          }

          // If ACTIVE, check SL, TP, then +1.0R Breakeven Protection
          if (sig.status === 'ACTIVE') {
            if (sig.stopLossPrice) {
              const slHit = isLong ? (candle.low <= sig.stopLossPrice) : (candle.high >= sig.stopLossPrice);
              if (slHit) {
                if (sig.breakEvenLocked) {
                  sig.status = 'BE_HIT';
                  sig.realizedR = 0.4;
                } else {
                  sig.status = 'SL_HIT';
                  sig.realizedR = -1.0;
                }
                sig.closedAt = candle.time;
                sig.inPortfolio = false;
                hasChanged = true;
                resolved.push(sig);
                break;
              }
            }

            if (sig.takeProfitPrice) {
              const tpHit = isLong ? (candle.high >= sig.takeProfitPrice) : (candle.low <= sig.takeProfitPrice);
              if (tpHit) {
                sig.status = 'TP_HIT';
                sig.closedAt = candle.time;
                sig.realizedR = sig.riskReward || 2.0;
                sig.inPortfolio = false;
                hasChanged = true;
                resolved.push(sig);
                break;
              }
            }

            if (!sig.breakEvenLocked && initRiskDist > 0 && sig.entryPrice > 0) {
              const beEval = evaluateBreakevenPromotion({
                entryPrice: sig.entryPrice,
                initialStopLoss: initSl,
                currentStopLoss: sig.stopLossPrice,
                targetPrice: sig.takeProfitPrice,
                direction: sig.direction,
                highOrPrice: isLong ? candle.high : candle.low
              });
              if (beEval.promoted) {
                sig.initialStopLoss = initSl;
                sig.stopLossPrice = beEval.level;
                sig.breakEvenLocked = true;
                hasChanged = true;
              }
            }
          }
        }
      } catch (err) {}
    }));

    if (hasChanged) {
      this.saveSignals();
      resolved.forEach(sig => {
        if (typeof this.onSignalChangeCallback === 'function') {
          try { this.onSignalChangeCallback(sig); } catch (e) {}
        }
      });
    }
    return resolved;
  }

  /**
   * Periodic interval cleanup (marks expired pending signals even if no new ticks)
   */
  checkTimeouts() {
    const now = Date.now();
    let hasChanged = false;

    this.signals.forEach(signal => {
      if (signal.status === 'PENDING' && now >= signal.expiresAt) {
        signal.status = 'EXPIRED';
        signal.closedAt = now;
        hasChanged = true;
      }
    });

    if (hasChanged) {
      this.saveSignals();
    }
  }

  getSignals(filter = 'ALL') {
    this.checkTimeouts();
    const visible = this.signals.filter(s => {
      const isArchived = s.status === 'EXPIRED' || s.status === 'INVALIDATED';
      if (isArchived && this.archivedClearedAt > 0) {
        const t = s.closedAt || s.issuedAt || 0;
        if (t <= this.archivedClearedAt) return false;
      }
      return true;
    });

    if (filter === 'PENDING') {
      return visible.filter(s => s.status === 'PENDING');
    }
    if (filter === 'ACTIVE') {
      return visible.filter(s => s.status === 'ACTIVE');
    }
    if (filter === 'COMPLETED') {
      return visible.filter(s => s.status === 'TP_HIT' || s.status === 'BE_HIT' || s.status === 'SL_HIT');
    }
    if (filter === 'EXPIRED') {
      return visible.filter(s => s.status === 'EXPIRED' || s.status === 'INVALIDATED');
    }
    return visible;
  }

  getActiveCount() {
    this.checkTimeouts();
    return this.signals.filter(s => s.status === 'PENDING' || s.status === 'ACTIVE').length;
  }

  getSignalById(id) {
    return this.signals.find(s => s.id === id) || null;
  }

  clearAll() {
    this.signals = [];
    this.saveSignals();
  }
}

