/**
 * PROJECT MONDAY — 24/7 Autonomous Alpha Radar Cloud Daemon
 * Runs on a 5-minute cron schedule in the cloud.
 * Evaluates real-time Coinbase order flow & multi-confluence technicals,
 * audits pending/active limit orders, and maintains the authoritative signals desk in Supabase Cloud.
 */

import { StrategyEngine } from '../js/engine/strategyEngine.js';
import { NewsContextEngine } from '../js/engine/newsContextEngine.js';
import { formatLevelPrice, isStablecoinAsset, MAX_CONCURRENT_SIGNALS } from '../js/engine/signalEngine.js';
import { toEpochMs, computeBtcImpulseDirection, computeBtcRegime, evaluateBreakevenPromotion, isStrongBtcMacro } from '../js/engine/marketStateEngine.js';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://nzvnjfogvwvgjgbqqsxy.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im56dm5qZm9ndnd2Z2pnYnFxc3h5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTE2Mjc2NTAsImV4cCI6MjEwNzIwMzY1MH0._1SPrzenFcZOB7pM0FsO0Nc82DUmTJP74LWGZp6b7wU';

const TARGET_ASSETS = [
  'BTC', 'ETH', 'SOL', 'XRP', 'ADA', 'AVAX', 'NEAR', 'LINK',
  'SUI', 'DOGE', 'AAVE', 'INJ', 'LTC', 'UNI', 'PEPE'
];

function formatSupabaseRow(sig) {
  let meta = {};
  if (sig.strategy) {
    try { meta = typeof sig.strategy === 'string' ? JSON.parse(sig.strategy) : sig.strategy; } catch (e) {}
  }
  if (sig.closed_at) {
    meta.closedAt = toEpochMs(sig.closed_at);
  }

  return {
    id: sig.id,
    user_id: sig.user_id || 'guest_autopilot',
    market: sig.market || 'Crypto',
    asset: sig.asset,
    direction: sig.direction,
    entry_price: Number(sig.entry_price),
    stop_loss: Number(sig.stop_loss),
    target_price: Number(sig.target_price),
    position_size: Number(sig.position_size || 0),
    risk_usd: Number(sig.risk_usd || 0),
    reward_usd: Number(sig.reward_usd || 0),
    rr_ratio: Number(sig.rr_ratio || 2.0),
    status: sig.status,
    result: sig.result || null,
    pnl_usd: Number(sig.pnl_usd || 0),
    r_multiple: Number(sig.r_multiple || 0),
    exit_price: sig.exit_price ? Number(sig.exit_price) : null,
    timeframe: sig.timeframe || '5M',
    strategy: JSON.stringify(meta),
    created_at: sig.created_at || new Date().toISOString()
  };
}

async function fetchCoinbaseCandles(symbol, granularity) {
  const url = `https://api.exchange.coinbase.com/products/${symbol}-USD/candles?granularity=${granularity}`;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'Monday-Alpha-Radar-Daemon/1.0' } });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) return null;
    return data.map(c => ({
      time: c[0] * 1000,
      low: parseFloat(c[1]),
      high: parseFloat(c[2]),
      open: parseFloat(c[3]),
      close: parseFloat(c[4]),
      volume: parseFloat(c[5])
    })).sort((a, b) => a.time - b.time);
  } catch (err) {
    return null;
  }
}

async function runDaemon() {
  console.log(`[Alpha Radar Daemon] Starting autonomous market sweep at ${new Date().toISOString()}...`);
  const strategyEngine = new StrategyEngine();

  // 1. Fetch user standards (minRR, minConfluence, eventShield) & current Alpha Signals from Supabase Cloud
  let userStandards = { minRR: 2.0, minConfluence: 75, eventShieldEnabled: true };
  try {
    const cfgRes = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades?id=eq.CONFIG_AUTOPILOT_GUEST&select=strategy`, {
      headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` }
    });
    if (cfgRes.ok) {
      const cfgRows = await cfgRes.json();
      if (Array.isArray(cfgRows) && cfgRows[0]?.strategy) {
        const parsedCfg = JSON.parse(cfgRows[0].strategy);
        const ap = parsedCfg.autopilotSettings || {};
        userStandards = {
          minRR: Math.max(1.5, Math.min(5.0, Number(ap.minRR) || 2.0)),
          minConfluence: Math.max(50, Math.min(95, Number(ap.minConfluence) || 75)),
          eventShieldEnabled: ap.eventShieldEnabled !== false
        };
      }
    }
  } catch (e) {}

  let existingSignals = [];
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades?select=*&status=like.SIGNAL_*&order=created_at.desc&limit=120`, {
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`
      }
    });
    if (res.ok) {
      existingSignals = await res.json();
    }
  } catch (e) {
    console.warn('[Alpha Radar Daemon] Could not fetch existing cloud signals:', e.message);
  }

  console.log(`[Alpha Radar Daemon] Loaded ${existingSignals.length} signals | Standards: MinRR=1:${userStandards.minRR}, MinConf=${userStandards.minConfluence}%`);

  // 2. Fetch News Catalyst Feed & Reference BTC/ETH 5M+1H Candles (Macro Shield + SMT)
  const newsEngine = new NewsContextEngine();
  await newsEngine.fetchBreakingNewsFeed().catch(() => {});

  const [eth5MCandles, btc1HCandles] = await Promise.all([
    fetchCoinbaseCandles('ETH', 300),
    fetchCoinbaseCandles('BTC', 3600)
  ]);

  let btcMacroDirection = null;
  let btcMacroStrong = false;
  let btcMacroChop = false;
  let btcImpulseDir = null;
  let btcStrongBull = false;
  let btcStrongBear = false;
  if (btc1HCandles && btc1HCandles.length >= 20) {
    const btcHtf = strategyEngine.calculateHTFTrend(btc1HCandles);
    btcMacroDirection = btcHtf.direction;
    btcMacroStrong = isStrongBtcMacro(btcHtf);
    btcMacroChop = !!(btcHtf.isChop || (btcHtf.adx !== null && btcHtf.adx < 18));
    btcImpulseDir = computeBtcImpulseDirection(btc1HCandles);
    const btcRegime = computeBtcRegime(btc1HCandles, btcHtf.adx);
    btcStrongBull = btcRegime.strongBull;
    btcStrongBear = btcRegime.strongBear;
  }

  const updatedSignals = [];
  const now = Date.now();

  // 3. Sweep all target assets
  for (const asset of TARGET_ASSETS) {
    if (isStablecoinAsset(asset)) continue;
    try {
      await new Promise(r => setTimeout(r, 180)); // Polite throttle for Coinbase REST
      const [c1H, c5M] = await Promise.all([
        asset === 'BTC' && btc1HCandles ? Promise.resolve(btc1HCandles) : fetchCoinbaseCandles(asset, 3600),
        fetchCoinbaseCandles(asset, 300)
      ]);

      if (!c1H || c1H.length < 20 || !c5M || c5M.length < 20) {
        continue;
      }

      const currentPrice = c5M[c5M.length - 1].close;

      // --- Audit Existing Signals for this asset (Only candles since signal was issued) ---
      const assetSignals = existingSignals.filter(s => s.asset === asset);
      for (const sig of assetSignals) {
        let meta = {};
        if (sig.strategy) {
          try { meta = JSON.parse(sig.strategy); } catch (e) {}
        }
        const sigIssuedAt = Number(meta.issuedAt) || new Date(sig.created_at).getTime() || now;
        const candlesSinceIssue = c5M.filter(c => (c.time + 5 * 60 * 1000) >= sigIssuedAt);
        const evalCandles = candlesSinceIssue.length > 0 ? candlesSinceIssue : [c5M[c5M.length - 1]];
        const candleHigh = Math.max(...evalCandles.map(c => c.high), currentPrice);
        const candleLow = Math.min(...evalCandles.map(c => c.low), currentPrice);
        const isLong = (sig.direction || 'LONG').toUpperCase() === 'LONG';
        const entryP = Number(sig.entry_price);
        let slP = Number(sig.stop_loss);
        const tpP = Number(sig.target_price);
        const initSl = Number(meta.initialStopLoss || slP);
        const initRiskDist = Math.abs(entryP - initSl);

        // Check Pending limit order fill or expiration
        if (sig.status === 'SIGNAL_PENDING') {
          const filled = isLong ? (candleLow <= entryP && candleHigh >= slP) : (candleHigh >= entryP && candleLow <= slP);
          const expired = now >= (meta.expiresAt || (new Date(sig.created_at).getTime() + 2700000));
          const assetHtf = strategyEngine.calculateHTFTrend(c1H);
          const expectedHtf = isLong ? 'BULLISH' : 'BEARISH';
          const trendFlipped = assetHtf.isChop || (assetHtf.direction !== 'UNCLEAR' && assetHtf.direction !== expectedHtf);

          if (expired) {
            sig.status = 'SIGNAL_EXPIRED';
            meta.closedAt = now;
            sig.closed_at = new Date(now).toISOString();
            sig.strategy = JSON.stringify(meta);
            updatedSignals.push(sig);
          } else if (trendFlipped) {
            sig.status = 'SIGNAL_INVALIDATED';
            meta.invalidatedReason = assetHtf.isChop ? '1H market entered sideways chop.' : `1H trend shifted to ${assetHtf.direction}.`;
            meta.closedAt = now;
            sig.closed_at = new Date(now).toISOString();
            sig.strategy = JSON.stringify(meta);
            updatedSignals.push(sig);
          } else if (filled) {
            sig.status = 'SIGNAL_ACTIVE';
            meta.filledAt = now;
            meta.initialStopLoss = initSl;
            sig.strategy = JSON.stringify(meta);
            updatedSignals.push(sig);
            console.log(`[FILL] ${asset} ${sig.direction} Limit Order filled cleanly at ~$${entryP}!`);
          }
        }
        // Check Active order SL / TP / +1.50R Breakeven Lock / 6h Zombie Expiration chronologically since filledAtMs
        else if (sig.status === 'SIGNAL_ACTIVE') {
          const filledAtMs = toEpochMs(meta.filledAt || sigIssuedAt, sigIssuedAt);
          const candlesSinceFill = c5M.filter(c => toEpochMs(c.time) >= filledAtMs);
          const activeEvalCandles = candlesSinceFill.length > 0 ? candlesSinceFill : [c5M[c5M.length - 1]];

          let resolvedOutcome = null;
          let bePromoted = false;
          for (const c of activeEvalCandles) {
            const cHigh = Math.max(Number(c.high), currentPrice === c.close ? currentPrice : Number(c.high));
            const cLow = Math.min(Number(c.low), currentPrice === c.close ? currentPrice : Number(c.low));
            const slHit = isLong ? (cLow <= slP) : (cHigh >= slP);
            const tpHit = isLong ? (cHigh >= tpP) : (cLow <= tpP);
            if (slHit) {
              resolvedOutcome = meta.breakEvenLocked ? 'BE' : 'SL';
              break;
            }
            if (tpHit) {
              resolvedOutcome = 'TP';
              break;
            }
            if (!meta.breakEvenLocked && initRiskDist > 0 && entryP > 0) {
              const beEval = evaluateBreakevenPromotion({
                entryPrice: entryP,
                initialStopLoss: initSl,
                currentStopLoss: slP,
                targetPrice: tpP,
                direction: sig.direction,
                highOrPrice: isLong ? cHigh : cLow
              });
              if (beEval.promoted) {
                meta.initialStopLoss = initSl;
                meta.breakEvenLocked = true;
                slP = beEval.level;
                sig.stop_loss = beEval.level;
                bePromoted = true;
              }
            }
          }

          if (!resolvedOutcome && currentPrice > 0) {
            if (isLong ? (currentPrice <= slP) : (currentPrice >= slP)) {
              resolvedOutcome = meta.breakEvenLocked ? 'BE' : 'SL';
            } else if (isLong ? (currentPrice >= tpP) : (currentPrice <= tpP)) {
              resolvedOutcome = 'TP';
            }
          }

          if (resolvedOutcome === 'BE' || resolvedOutcome === 'SL') {
            if (resolvedOutcome === 'BE') {
              sig.status = 'SIGNAL_BE_HIT';
              sig.result = 'BREAKEVEN';
              sig.r_multiple = 0.4;
              console.log(`[BREAKEVEN SAFE] ${asset} ${sig.direction} closed with protected profit (+0.40R).`);
            } else {
              sig.status = 'SIGNAL_SL_HIT';
              sig.result = 'LOSS';
              sig.r_multiple = -1.0;
              console.log(`[STOP LOSS] ${asset} ${sig.direction} stopped out (-1.0R).`);
            }
            sig.closed_at = new Date(now).toISOString();
            meta.closedAt = now;
            sig.strategy = JSON.stringify(meta);
            updatedSignals.push(sig);
          } else if (resolvedOutcome === 'TP') {
            sig.status = 'SIGNAL_TP_HIT';
            sig.result = 'WIN';
            sig.r_multiple = Number(sig.rr_ratio) || 2.0;
            sig.closed_at = new Date(now).toISOString();
            meta.closedAt = now;
            sig.strategy = JSON.stringify(meta);
            updatedSignals.push(sig);
            console.log(`[TARGET HIT] ${asset} ${sig.direction} hit target (+${sig.r_multiple}R)!`);
          } else if (!meta.tradeId && (now - filledAtMs) > (6 * 60 * 60 * 1000)) {
            sig.status = 'SIGNAL_EXPIRED';
            sig.closed_at = new Date(now).toISOString();
            meta.closedAt = now;
            meta.invalidatedReason = '6h structural window elapsed without resolution.';
            sig.strategy = JSON.stringify(meta);
            updatedSignals.push(sig);
            console.log(`[EXPIRED] ${asset} ${sig.direction} archived after 6h chop.`);
          } else if (bePromoted) {
            sig.strategy = JSON.stringify(meta);
            updatedSignals.push(sig);
            console.log(`[BE LOCKED] ${asset} ${sig.direction} reached +1.50R — SL protected (+0.40R) at $${slP}.`);
          }
        }
      }

      // --- Evaluate New Confluence Opportunities ---
      const liveDeskCount = existingSignals.filter(s => s.status === 'SIGNAL_PENDING' || s.status === 'SIGNAL_ACTIVE').length;
      if (liveDeskCount >= MAX_CONCURRENT_SIGNALS) {
        continue;
      }
      const hasActiveSetup = existingSignals.some(s => s.asset === asset && (s.status === 'SIGNAL_PENDING' || s.status === 'SIGNAL_ACTIVE'));
      if (hasActiveSetup) {
        continue;
      }

      // Post-resolution cooldown: 90m after SL/invalidation to stop choppy re-entries; 30m after TP/BE
      const recentlyResolved = existingSignals.some(s => {
        if (s.asset !== asset || !['SIGNAL_SL_HIT', 'SIGNAL_TP_HIT', 'SIGNAL_BE_HIT', 'SIGNAL_INVALIDATED'].includes(s.status)) return false;
        let m = {};
        try { m = JSON.parse(s.strategy || '{}'); } catch (e) {}
        const cAt = Number(m.closedAt) || (s.closed_at ? new Date(s.closed_at).getTime() : 0);
        const cooldownMs = (s.status === 'SIGNAL_SL_HIT' || s.status === 'SIGNAL_INVALIDATED') ? (90 * 60 * 1000) : (30 * 60 * 1000);
        return cAt > 0 && (now - cAt) < cooldownMs;
      });
      if (recentlyResolved) {
        continue;
      }

      const eventRisk = newsEngine.getOverallEventRisk(asset, 'Crypto');
      if (userStandards.eventShieldEnabled && eventRisk && eventRisk.isShieldTriggered) {
        console.log(`[Alpha Radar Daemon] Shield blocked ${asset}: ${eventRisk.badge}`);
        continue;
      }

      const evalResult = strategyEngine.evaluate(
        asset,
        c1H,
        c5M,
        eth5MCandles || c5M,
        currentPrice,
        '$',
        'ETH',
        { userStandards, eventRisk, btcMacroDirection, btcMacroStrong, btcMacroChop, btcImpulseDir, btcStrongBull, btcStrongBear }
      );

      // 🔒 STRICT INSTITUTIONAL GATE: Require CONFIRMED state + configured confluence + realistic structural RR
      const isConfirmed = evalResult && evalResult.state === 'CONFIRMED';
      const hasGradeA = Number(evalResult?.confluenceScore || 0) >= userStandards.minConfluence;
      const levels = evalResult?.levels;
      const targetVal = levels ? (levels.takeProfit || levels.target) : null;
      const hasValidLevels = levels && levels.entry && levels.stopLoss && targetVal && !levels.slTooWide && levels.isRealisticTarget !== false;
      const rr = Number(levels?.rrRatio) || 0;

      if (isConfirmed && hasGradeA && hasValidLevels && rr >= userStandards.minRR) {
        const entryPrice = formatLevelPrice(levels.entry, asset);
        const stopLossPrice = formatLevelPrice(levels.stopLoss, asset);
        const takeProfitPrice = formatLevelPrice(targetVal, asset);
        const roundedRisk = Math.abs(entryPrice - stopLossPrice);
        const roundedReward = Math.abs(takeProfitPrice - entryPrice);
        const verifiedRR = roundedRisk > 0 ? +(roundedReward / roundedRisk).toFixed(2) : 0;

        // Physical & post-rounding R:R sanity check (never publish degraded <1.85R blueprints)
        if (entryPrice > 0 && stopLossPrice > 0 && takeProfitPrice > 0 && entryPrice !== stopLossPrice && entryPrice !== takeProfitPrice && verifiedRR >= 1.85) {
          const sigId = `SIG-${asset}-${now}`;
          const validityMinutes = 45;
          const meta = {
            setupType: evalResult.setupType || null,
            confluenceScore: evalResult.confluenceScore || 80,
            confluenceGrade: evalResult.confluenceGrade || 'GRADE A',
            rationale: Array.isArray(evalResult.reasoning) && evalResult.reasoning.length > 0
              ? evalResult.reasoning.slice(0, 3)
              : ['1H HTF Directional Confluence', 'Institutional Order Flow Retracement', 'Strict 1:2 R:R Asymmetry'],
            currencySymbol: '$',
            validityMinutes,
            issuedAt: now,
            expiresAt: now + (validityMinutes * 60 * 1000)
          };

          const newSignalRow = {
            id: sigId,
            user_id: 'guest_autopilot',
            market: 'Crypto',
            asset,
            direction: evalResult.direction || 'LONG',
            entry_price: entryPrice,
            stop_loss: stopLossPrice,
            target_price: takeProfitPrice,
            position_size: 0,
            risk_usd: 0,
            reward_usd: 0,
            rr_ratio: verifiedRR,
            status: 'SIGNAL_PENDING',
            result: null,
            pnl_usd: 0,
            r_multiple: 0,
            exit_price: null,
            timeframe: '5M',
            strategy: JSON.stringify(meta),
            created_at: new Date(now).toISOString()
          };

          updatedSignals.push(newSignalRow);
          existingSignals.unshift(newSignalRow);
          console.log(`[NEW SETUP] ${asset} ${newSignalRow.direction} Limit @ $${entryPrice} (Target: $${takeProfitPrice}, RR: ${verifiedRR.toFixed(2)})`);
        }
      }
    } catch (err) {
      console.warn(`[Alpha Radar Daemon] Error processing ${asset}:`, err.message);
    }
  }

  // 4. Upsert all new and updated signals into Supabase Cloud
  if (updatedSignals.length > 0) {
    console.log(`[Alpha Radar Daemon] Pushing ${updatedSignals.length} signal updates to Supabase Cloud...`);
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades`, {
        method: 'POST',
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(updatedSignals.map(formatSupabaseRow))
      });
      console.log(`[Alpha Radar Daemon] Supabase upsert response status: ${res.status}`);
      if (!res.ok) {
        const errorText = await res.text();
        console.error('[Alpha Radar Daemon] Supabase upsert error details:', errorText);
      }
    } catch (pushErr) {
      console.error('[Alpha Radar Daemon] Failed to upsert signals:', pushErr.message);
    }
  } else {
    console.log('[Alpha Radar Daemon] All existing signals in equilibrium. No new setups triggered.');
  }

  console.log('[Alpha Radar Daemon] Market sweep complete.');
}

runDaemon().catch(console.error);
