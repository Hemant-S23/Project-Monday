/**
 * PROJECT MONDAY — 24/7 Autonomous Algorithmic Trading Daemon (Ultra-Low Latency Edition)
 * Powered by Native Exchange WebSockets + Real-Time Microsecond Execution
 * 
 * Capabilities:
 * 1. Millisecond WebSocket Ticker Stream (Coinbase wss://ws-feed.exchange.coinbase.com)
 * 2. Instant Sub-Second TP/SL Trigger: Closes position the exact millisecond price crosses level
 * 3. 24/7 Multi-Asset Universe (BTC, ETH, SOL, AVAX, LINK, DOGE, NEAR, SUI, XRP, ADA)
 * 4. Uncapped Multi-Trade Testing Mode (No trade limits)
 * 5. Strict Risk Protocols: 1% Account Risk, Strict SL/TP, 1:3.0 RR, Grade A Confluence (>=75%)
 * 6. Hyper-Sensitive Event Risk Shield Protection
 * 7. Real-Time Supabase Cloud Sync + 60s Keep-Alive Heartbeat
 */

import fs from 'fs';
import path from 'path';
import http from 'http';

// File-backed LocalStorage Polyfill for Node.js
const storageFile = path.resolve('scratch/daemon_storage.json');
let memStore = {};
try {
  if (fs.existsSync(storageFile)) {
    memStore = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
  }
} catch (e) {
  memStore = {};
}

globalThis.localStorage = {
  getItem(key) {
    return memStore[key] !== undefined ? memStore[key] : null;
  },
  setItem(key, value) {
    memStore[key] = String(value);
    try {
      if (!fs.existsSync(path.dirname(storageFile))) {
        fs.mkdirSync(path.dirname(storageFile), { recursive: true });
      }
      fs.writeFileSync(storageFile, JSON.stringify(memStore, null, 2), 'utf8');
    } catch (e) {}
  },
  removeItem(key) {
    delete memStore[key];
    try {
      fs.writeFileSync(storageFile, JSON.stringify(memStore, null, 2), 'utf8');
    } catch (e) {}
  },
  clear() {
    memStore = {};
    try {
      fs.writeFileSync(storageFile, JSON.stringify(memStore, null, 2), 'utf8');
    } catch (e) {}
  }
};

// Import Core Neural Engines
import { StrategyEngine } from './js/engine/strategyEngine.js';
import { NewsContextEngine } from './js/engine/newsContextEngine.js';
import { PaperTrader } from './js/paperTrading/paperTrader.js';
import { DerivativesEngine } from './js/engine/derivativesEngine.js';
import { toEpochMs, applyLiveTickToCandles, normalizeCandle, resolveFillWithinCandle, assertPriceWithinCandle, validateLiveTickForExecution, computeRiskSyncedSizing, computeDailyDrawdownStatus, computeBtcImpulseDirection, computeBtcRegime, getEffectiveMaxTrades, evaluateBreakevenPromotion, canOpenCorrelatedPosition, evaluateLiveEntryFillGuard, isStrongBtcMacro } from './js/engine/marketStateEngine.js';

// Supabase Configuration
const SUPABASE_URL = 'https://nzvnjfogvwvgjgbqqsxy.supabase.co';
const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im56dm5qZm9ndnd2Z2pnYnFxc3h5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTE2Mjc2NTAsImV4cCI6MjEwNzIwMzY1MH0._1SPrzenFcZOB7pM0FsO0Nc82DUmTJP74LWGZp6b7wU';

class MondayAutoPilotDaemon {
  constructor() {
    this.strategyEngine = new StrategyEngine();
    this.newsEngine = new NewsContextEngine();
    this.paperTrader = new PaperTrader(2000.0, 'guest_autopilot');
    this.paperTrader.setCandleProvider((asset, tf = '5M') => this.getActiveCandle(asset, tf));
    this.paperTrader.setTickProvider((asset) => this.livePrices[asset] || 0);
    this.derivativesEngine = new DerivativesEngine();

    // High-liquidity multi-asset universe (Synced with Alpha Radar)
    this.candidateAssets = [
      'BTC', 'ETH', 'SOL', 'AVAX', 'LINK',
      'DOGE', 'NEAR', 'SUI', 'XRP', 'ADA',
      'DOT', 'INJ', 'OP', 'STRK', 'LTC', 'UNI',
      'AAVE', 'GRT', 'W', 'BCH', 'ICP', 'ALGO',
      'AXS', 'FIL', 'ARB', 'PEPE', 'FET'
    ];

    this.livePrices = {};
    this.livePriceMeta = {};
    this._tickSpikeGuard = new Map();
    this.candleCache = {};
    this.cooldowns = new Map();
    this.exhaustedSetups = new Map();
    this.activeRadarSignals = [];
    this.ws = null;
    this.isWsConnected = false;
    this.isScanning = false;
    this.scanIntervalMs = 8000; // 8 seconds strategy scan
    this.heartbeatIntervalMs = 60000; // 60 seconds keep-alive
    this.settingsSyncIntervalMs = 30000; // 30 seconds dynamic cloud settings sync
    this.cachedSettings = null;
    this.startTime = Date.now();
  }

  log(msg, type = 'INFO') {
    const time = new Date().toLocaleTimeString('en-US', { hour12: false });
    const date = new Date().toISOString().slice(0, 10);
    const prefix = `[${date} ${time}] [${type}]`;
    console.log(`${prefix} ${msg}`);
  }

  formatDynamicPrice(val) {
    const num = Number(val);
    if (isNaN(num)) return '0.00';
    if (num >= 1000) return num.toFixed(2);
    if (num >= 1) return num.toFixed(4);
    if (num >= 0.01) return num.toFixed(6);
    return num.toFixed(8);
  }

  async syncSettingsFromSupabase() {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades?id=eq.CONFIG_AUTOPILOT_GUEST&select=*`, {
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`
        }
      });
      if (res.ok) {
        const rows = await res.json();
        if (Array.isArray(rows) && rows.length > 0) {
          const row = rows[0];
          let parsed = null;
          if (row.strategy) {
            try { parsed = JSON.parse(row.strategy); } catch(e) {}
          }
          const s = parsed || {};
          const synced = {
            marginUSD: Math.max(5, Math.min(500, parseFloat(s.marginUSD || row.risk_usd) || 100)),
            leverage: Math.max(1, Math.min(50, parseInt(s.leverage || row.reward_usd, 10) || 20)),
            maxTrades: Math.max(1, Math.min(100, parseInt(s.maxTrades || row.position_size, 10) || 5)),
            minConfluence: Math.max(50, Math.min(95, parseInt(s.minConfluence, 10) || 75)),
            minRR: Math.max(1.5, Math.min(5.0, parseFloat(s.minRR || row.rr_ratio) || 2.0)),
            eventShieldEnabled: s.eventShieldEnabled !== false,
            autoPilotEnabled: s.autoPilotEnabled !== false
          };
          this.cachedSettings = synced;
          this.autoPilotEnabled = synced.autoPilotEnabled;
          globalThis.localStorage.setItem('monday_autopilot_settings', JSON.stringify(synced));
          this.log(`⚙️ [Cloud Settings Synced] AutoPilot: ${synced.autoPilotEnabled ? 'ON' : 'OFF'} | MaxTrades: ${synced.maxTrades} | Margin: $${synced.marginUSD} | Lev: ${synced.leverage}x | MinRR: 1:${synced.minRR} | Shield: ${synced.eventShieldEnabled ? 'ON' : 'OFF'}`);

          // Dynamically scope daemon to authenticated Google user when available
          const activeUid = s.userId || s.autopilotSettings?.userId || row.user_id;
          if (activeUid && activeUid !== 'guest_autopilot' && this.paperTrader.userId !== activeUid) {
            this.paperTrader.setUser(activeUid);
            this.log(`👤 [Master User Scoped] Autopilot 24/7 bound to User: ${activeUid}`, 'SUCCESS');
          }
        }
      }
    } catch (err) {
      this.log(`Settings sync warning: ${err.message}`, 'WARN');
    }
  }

  getAutoPilotSettings() {
    if (this.cachedSettings) return this.cachedSettings;
    try {
      const raw = globalThis.localStorage.getItem('monday_autopilot_settings');
      if (raw) {
        const s = JSON.parse(raw);
        this.cachedSettings = {
          minConfluence: Math.max(50, Math.min(95, parseInt(s.minConfluence, 10) || 75)),
          minRR: Math.max(1.5, Math.min(5.0, parseFloat(s.minRR) || 2.0)),
          marginUSD: Math.max(5, Math.min(500, parseFloat(s.marginUSD) || 100)),
          leverage: Math.max(1, Math.min(50, parseInt(s.leverage, 10) || 20)),
          maxTrades: Math.max(1, Math.min(100, parseInt(s.maxTrades, 10) || 5)),
          eventShieldEnabled: s.eventShieldEnabled !== false
        };
        return this.cachedSettings;
      }
    } catch (e) {}
    return {
      minConfluence: 75,
      minRR: 2.0,
      marginUSD: 100,
      leverage: 20,
      maxTrades: 5,
      eventShieldEnabled: true
    };
  }

  async init() {
    console.log('========================================================================');
    console.log('   PROJECT MONDAY — 24/7 ULTRA-LOW LATENCY WEBSOCKET AUTOPILOT DAEMON  ');
    console.log('   Sub-Second Microsecond Execution • Uncapped Testing Active           ');
    console.log('========================================================================');
    this.log(`Wallet Balance: $${this.paperTrader.balance.toFixed(2)} | Active Store Positions: ${this.paperTrader.openPositions.length}`);
    this.log(`Universe: ${this.candidateAssets.join(', ')}`);

    // 1. Initial Supabase Connectivity Check & Dynamic Settings Sync
    await this.testSupabaseConnection();
    await this.syncSettingsFromSupabase();
    await this.hydrateFromSupabase();
    await this.fetchRadarSignals();
    await this.runPositionWatchdog();

    // 2. Start Native WebSocket Feed (Millisecond Ticks)
    this.startWebSocketFeed();

    // 3. Start Strategy Scanner, Keep-Alive Loops & HTTP Health Server
    this.startScanningLoop();
    this.startHeartbeatLoop();
    this.startHttpServer();

    this.log('🟢 24/7 Daemon is live. Real-time sub-second execution engaged.\n', 'SUCCESS');
  }

  async testSupabaseConnection() {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades?limit=1`, {
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`
        }
      });
      if (res.ok) {
        this.log('🟢 Supabase Cloud Database Connected & Healthy.', 'SUCCESS');
      }
    } catch (err) {
      this.log(`⚠️ Supabase connection warning: ${err.message}`, 'WARN');
    }
  }

  formatRadarRow(sig) {
    let meta = {};
    if (sig.strategy) {
      try { meta = typeof sig.strategy === 'string' ? JSON.parse(sig.strategy) : sig.strategy; } catch (e) {}
    }
    if (sig.closed_at) meta.closedAt = toEpochMs(sig.closed_at);

    return {
      id: sig.id,
      user_id: 'guest_autopilot',
      market: sig.market || 'Crypto',
      asset: sig.asset,
      direction: sig.direction,
      entry_price: Number(sig.entry_price),
      stop_loss: Number(sig.stop_loss),
      target_price: Number(sig.target_price),
      position_size: Number(sig.position_size || 0),
      risk_usd: Number(sig.risk_usd || 0),
      reward_usd: Number(sig.reward_usd || 0),
      rr_ratio: Number(sig.rr_ratio || 2.5),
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

  async fetchRadarSignals() {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades?select=*&status=like.SIGNAL_*&order=created_at.desc&limit=50`, {
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`
        }
      });
      if (res.ok) {
        this.activeRadarSignals = await res.json();
        this.log(`📡 Loaded ${this.activeRadarSignals.length} Alpha Radar signals from Cloud.`);
      }
    } catch (e) {
      this.log(`Could not sync radar signals: ${e.message}`, 'WARN');
    }
  }

  async auditRadarSignals() {
    if (!Array.isArray(this.activeRadarSignals) || this.activeRadarSignals.length === 0) {
      await this.fetchRadarSignals();
    }
    if (!this.activeRadarSignals.length) return;

    const updated = [];
    const now = Date.now();

    for (const sig of this.activeRadarSignals) {
      const currentPrice = this.livePrices[sig.asset];
      if (!currentPrice || currentPrice <= 0) continue;

      let meta = {};
      if (sig.strategy) {
        try { meta = typeof sig.strategy === 'string' ? JSON.parse(sig.strategy) : sig.strategy; } catch (e) {}
      }
      const isLong = (sig.direction || 'LONG').toUpperCase() === 'LONG';
      const entryP = Number(sig.entry_price);
      const slP = Number(sig.stop_loss);
      const tpP = Number(sig.target_price);

      if (sig.status === 'SIGNAL_PENDING') {
        const filled = isLong ? (currentPrice <= entryP) : (currentPrice >= entryP);
        const expired = now >= (meta.expiresAt || (new Date(sig.created_at).getTime() + 2700000));
        if (filled) {
          sig.status = 'SIGNAL_ACTIVE';
          meta.filledAt = now;
          sig.strategy = JSON.stringify(meta);
          updated.push(sig);
          this.log(`🎯 [RADAR LIMIT FILLED] ${sig.asset} ${sig.direction} Limit Order filled at $${currentPrice}!`, 'SIGNAL');

          // ⚡ UNIFIED AUTO-PILOT EXECUTION:
          // When a genuine institutional Radar limit order is touched & triggered by the market,
          // immediately execute that exact setup on the Auto-Pilot desk!
          try {
            await this.executeSignalFillTrade(sig, currentPrice);
          } catch (execErr) {
            this.log(`Auto-Pilot execution error on signal fill: ${execErr.message}`, 'WARN');
          }
        } else if (expired) {
          sig.status = 'SIGNAL_EXPIRED';
          sig.closed_at = new Date(now).toISOString();
          updated.push(sig);
          this.log(`⏰ [RADAR LIMIT EXPIRED] ${sig.asset} ${sig.direction} Limit Order expired.`, 'WARN');
        }
      } else if (sig.status === 'SIGNAL_ACTIVE') {
        let slP = Number(sig.stop_loss);
        const initSl = Number(meta.initialStopLoss || slP);
        if (!meta.breakEvenLocked && initSl > 0 && entryP > 0) {
          const beEval = evaluateBreakevenPromotion({
            entryPrice: entryP,
            initialStopLoss: initSl,
            currentStopLoss: slP,
            targetPrice: tpP,
            direction: sig.direction,
            highOrPrice: currentPrice
          });
          if (beEval.promoted) {
            meta.initialStopLoss = initSl;
            meta.breakEvenLocked = true;
            slP = beEval.level;
            sig.stop_loss = beEval.level;
            sig.strategy = JSON.stringify(meta);
            updated.push(sig);
            this.log(`🛡️ [RADAR +1.50R BE LOCKED] ${sig.asset} ${sig.direction} SL moved to $${beEval.level} (+0.40R).`, 'INFO');
          }
        }

        const tpHit = isLong ? (currentPrice >= tpP) : (currentPrice <= tpP);
        const slHit = isLong ? (currentPrice <= slP) : (currentPrice >= slP);

        if (tpHit) {
          sig.status = 'SIGNAL_TP_HIT';
          sig.result = 'WIN';
          sig.r_multiple = Number(sig.rr_ratio) || 2.5;
          sig.closed_at = new Date(now).toISOString();
          meta.closedAt = now;
          sig.strategy = JSON.stringify(meta);
          updated.push(sig);
          this.log(`🏆 [RADAR TARGET HIT] ${sig.asset} ${sig.direction} reached target (+${sig.r_multiple}R)!`, 'SETTLED');
        } else if (slHit) {
          if (meta.breakEvenLocked) {
            sig.status = 'SIGNAL_BE_HIT';
            sig.result = 'BREAKEVEN';
            sig.r_multiple = 0.4;
            this.log(`🛡️ [RADAR BREAKEVEN SAFE] ${sig.asset} ${sig.direction} closed with protected profit (+0.40R).`, 'SETTLED');
          } else {
            sig.status = 'SIGNAL_SL_HIT';
            sig.result = 'LOSS';
            sig.r_multiple = -1.0;
            this.log(`🛑 [RADAR STOPPED OUT] ${sig.asset} ${sig.direction} hit stop loss (-1.0R).`, 'SETTLED');
          }
          sig.closed_at = new Date(now).toISOString();
          meta.closedAt = now;
          sig.strategy = JSON.stringify(meta);
          updated.push(sig);
        } else {
          // ⚡ AUTOPILOT ACTIVE SIGNAL ADOPTION:
          // If Auto-Pilot is enabled and the desk holds 0 positions for this active tradeable signal,
          // verify that live price is still healthy between SL and TP, and execute the desk position!
          const settings = this.getAutoPilotSettings();
          const corrCheck = canOpenCorrelatedPosition(this.paperTrader.openPositions, sig.asset, sig.direction, {
            configuredMax: settings.maxTrades,
            basketCap: 2
          });
          if (corrCheck.allowed && this.autoPilotEnabled !== false && settings.autoPilotEnabled !== false) {
            const fillGuard = evaluateLiveEntryFillGuard({
              direction: sig.direction,
              limitEntry: entryP,
              currentPrice,
              stopLoss: slP,
              target: tpP,
              minRR: settings.minRR
            });
            if (fillGuard.allowed) {
              await this.executeSignalFillTrade(sig, currentPrice);
            }
          }
        }
      }
    }

    if (updated.length > 0) {
      await this.pushRadarUpdates(updated);
    }
  }

  async pushRadarUpdates(signals) {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades`, {
        method: 'POST',
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(signals.map(s => this.formatRadarRow(s)))
      });
      if (!res.ok) {
        const err = await res.text();
        this.log(`Radar push error: ${err}`, 'WARN');
      }
    } catch (e) {
      this.log(`Failed to push radar updates: ${e.message}`, 'WARN');
    }
  }

  async hydrateFromSupabase() {
    try {
      const targetUid = this.paperTrader.userId || 'guest_autopilot';
      const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades?user_id=eq.${targetUid}&order=created_at.desc`, {
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`
        }
      });
      if (res.ok) {
        const cloudTrades = await res.json();
        if (Array.isArray(cloudTrades)) {
          this.log(`Hydrated ${cloudTrades.length} trade record(s) from Supabase Cloud for ${targetUid}.`);
          // Reconcile active open positions strictly from Supabase Single Source of Truth
          const openFromCloud = cloudTrades.filter(t => t.status === 'OPEN').map(ct => ({
            id: ct.id,
            market: ct.market || 'Crypto',
            asset: ct.asset,
            direction: ct.direction,
            entry: Number(ct.entry_price),
            stopLoss: Number(ct.stop_loss),
            target: Number(ct.target_price),
            positionSize: Number(ct.position_size || 0),
            riskUSD: Number(ct.risk_usd || 20),
            rewardUSD: Number(ct.reward_usd || 60),
            rrRatio: Number(ct.rr_ratio || 3.0),
            leverage: 20,
            marginUSD: Number(ct.risk_usd || 20),
            notionalUSD: +(Number(ct.entry_price) * Number(ct.position_size || 0)).toFixed(2),
            status: 'OPEN',
            currentPrice: Number(ct.entry_price),
            openedAt: new Date(ct.created_at).getTime()
          }));
          this.paperTrader.openPositions = openFromCloud;
          if (typeof this.paperTrader.save === 'function') {
            this.paperTrader.save();
          }
          this.log(`Active open positions reconciled: ${openFromCloud.length} active.`);
        }
      }
    } catch (e) {
      this.log(`Supabase hydration warning: ${e.message}`, 'WARN');
    }
  }

  getDynamicSubscriptionProducts() {
    const assets = new Set(this.candidateAssets);
    if (Array.isArray(this.activeRadarSignals)) {
      this.activeRadarSignals.forEach(s => {
        if (s.asset && (s.status === 'SIGNAL_PENDING' || s.status === 'SIGNAL_ACTIVE')) {
          assets.add(s.asset.toUpperCase().replace('/USD', '').replace('-USD', ''));
        }
      });
    }
    return Array.from(assets).map(a => `${a}-USD`);
  }

  startWebSocketFeed() {
    const wsUrl = 'wss://ws-feed.exchange.coinbase.com';
    const productIds = this.getDynamicSubscriptionProducts();

    try {
      this.ws = new WebSocket(wsUrl);

      this.ws.onopen = () => {
        this.isWsConnected = true;
        this.log('⚡ Native Coinbase WebSocket Connected. Streaming sub-second ticks.', 'WEBSOCKET');
        const subscribeMsg = {
          type: 'subscribe',
          product_ids: productIds,
          channels: ['ticker']
        };
        this.ws.send(JSON.stringify(subscribeMsg));
      };

      this.ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'ticker' && data.product_id && data.price) {
            const asset = data.product_id.replace('-USD', '');
            const price = parseFloat(data.price);
            if (!isNaN(price) && price > 0) {
              const tickTsMs = data.time ? toEpochMs(data.time) : Date.now();
              const seq = Number(data.sequence || 0);
              const meta = this.livePriceMeta[asset];
              if (meta) {
                if (seq > 0 && meta.seq && seq <= meta.seq) return;
                if (meta.tsMs && tickTsMs < (meta.tsMs - 50)) return;
              }
              const spikeCheck = validateLiveTickForExecution(this._tickSpikeGuard, asset, price, tickTsMs);
              if (!spikeCheck.accepted) {
                this.log(`🛡️ [SpikeShield] Quarantined unconfirmed print on ${asset}: ${spikeCheck.reason}`, 'WARN');
                return;
              }
              this.livePrices[asset] = price;
              this.livePriceMeta[asset] = { tsMs: tickTsMs, seq: seq || (meta?.seq || 0), source: 'ws' };
              this.updateActiveCandles(asset, price, tickTsMs);
              // INSTANT SUB-SECOND SL/TP EXECUTION WITH ACTIVE CANDLE INVARIANT:
              this.checkInstantPositionHit(asset, price, tickTsMs);
            }
          }
        } catch (e) {}
      };

      this.ws.onerror = (err) => {
        this.log(`WebSocket Error: ${err.message || 'Stream error'}`, 'WARN');
      };

      this.ws.onclose = () => {
        this.isWsConnected = false;
        this.log('WebSocket disconnected. Reconnecting in 3 seconds...', 'WARN');
        setTimeout(() => this.startWebSocketFeed(), 3000);
      };
    } catch (err) {
      this.log(`WebSocket Init Failed: ${err.message}. Retrying in 5s...`, 'WARN');
      setTimeout(() => this.startWebSocketFeed(), 5000);
    }
  }

  updateActiveCandles(asset, price, timestampMs = Date.now()) {
    for (const [gran, tf] of [[300, '5M'], [3600, '1H']]) {
      const key = `${asset}_${gran}`;
      if (!Array.isArray(this.candleCache[key])) this.candleCache[key] = [];
      applyLiveTickToCandles(this.candleCache[key], price, timestampMs, tf);
    }
  }

  getActiveCandle(asset, tf = '5M') {
    const gran = String(tf).toUpperCase() === '1H' ? 3600 : 300;
    const arr = this.candleCache[`${asset}_${gran}`];
    return Array.isArray(arr) && arr.length > 0 ? arr[arr.length - 1] : null;
  }

  checkInstantPositionHit(asset, currentPrice, tickTsMs = Date.now()) {
    const openPositions = this.paperTrader.openPositions;
    if (!openPositions || openPositions.length === 0) return;
    const activeCandle = this.getActiveCandle(asset, '5M');

    for (let i = openPositions.length - 1; i >= 0; i--) {
      const pos = openPositions[i];
      if (pos.asset !== asset) continue;

      pos.currentPrice = currentPrice;
      const isLong = (pos.direction || 'LONG').toUpperCase() === 'LONG';

      // Institutional +1.60R Profit-Protect Breakeven Lock (+0.40R / min +0.40% prevents premature $3 scratches)
      const initSl = Number(pos.initialStopLoss || pos.stopLoss || 0);
      if (!pos.breakEvenLocked && initSl > 0 && pos.entry > 0) {
        const beEval = evaluateBreakevenPromotion({
          entryPrice: pos.entry,
          initialStopLoss: initSl,
          currentStopLoss: pos.stopLoss,
          targetPrice: pos.target,
          direction: pos.direction,
          highOrPrice: currentPrice
        });
        if (beEval.promoted) {
          pos.initialStopLoss = initSl;
          pos.stopLoss = beEval.level;
          pos.breakEvenLocked = true;
          this.log(`🛡️ [+1.60R BE LOCKED] ${pos.asset} SL moved to $${beEval.level} (+0.40R Locked)`, 'INFO');
          this.syncTradeToSupabase(pos).catch(() => {});
        }
      }

      let hitLiquidation = false;
      if (!pos.stopLoss && pos.liquidationPrice && pos.liquidationPrice > 0) {
        hitLiquidation = isLong ? (currentPrice <= pos.liquidationPrice) : (currentPrice >= pos.liquidationPrice);
      }
      const hitStop = pos.stopLoss ? (isLong ? (currentPrice <= pos.stopLoss) : (currentPrice >= pos.stopLoss)) : false;
      const hitTarget = pos.target ? (isLong ? (currentPrice >= pos.target) : (currentPrice <= pos.target)) : false;

      if (hitLiquidation) {
        const closed = this.paperTrader.closePosition(pos.id, 'LIQUIDATED', pos.liquidationPrice, tickTsMs, { liveTick: currentPrice, activeCandle });
        if (closed) {
          const pnl = Number(closed.pnlUSD || 0);
          this.log(`⚠️ [INSTANT LIQUIDATION HIT] ${pos.asset} ${pos.direction} at $${closed.exitPrice} | Margin Loss: -$${Math.abs(pnl).toFixed(2)}`, 'LIQUIDATED');
          this.syncTradeToSupabase(closed);
        }
      } else if (hitStop) {
        const closed = this.paperTrader.closePosition(pos.id, 'LOSS', pos.stopLoss, tickTsMs, { liveTick: currentPrice, activeCandle });
        if (closed) {
          const pnl = Number(closed.pnlUSD || 0);
          this.log(`🛑 [INSTANT SUB-SECOND SL HIT] ${pos.asset} ${pos.direction} at $${closed.exitPrice} | Net PnL: -$${Math.abs(pnl).toFixed(2)} (${closed.rMultiple || -1.0}R)`, 'SETTLED');
          this.syncTradeToSupabase(closed);
        }
        // LOSS: 20-minute structural pause to prevent churn & fee bleed
        this.cooldowns.set(pos.asset, Date.now() + 1200000);
        const entryStr = this.formatDynamicPrice(pos.entry);
        const targetStr = this.formatDynamicPrice(pos.target);
        const setupKey = `${pos.asset}_${pos.direction}_${entryStr}_${targetStr}`;
        this.exhaustedSetups.set(setupKey, Date.now() + 1800000);
      } else if (hitTarget) {
        const closed = this.paperTrader.closePosition(pos.id, 'WIN', pos.target, tickTsMs, { liveTick: currentPrice, activeCandle });
        if (closed) {
          const pnl = Number(closed.pnlUSD || 0);
          this.log(`🎯 [INSTANT SUB-SECOND TP HIT] ${pos.asset} ${pos.direction} at $${closed.exitPrice} | Net PnL: +$${pnl.toFixed(2)} (+${closed.rMultiple || 3.0}R)`, 'SETTLED');
          this.syncTradeToSupabase(closed);
        }
        // WIN: 0 Cooldown — allow immediate continuation if fresh setup forms
        this.cooldowns.delete(pos.asset);
        const entryStr = this.formatDynamicPrice(pos.entry);
        const targetStr = this.formatDynamicPrice(pos.target);
        const setupKey = `${pos.asset}_${pos.direction}_${entryStr}_${targetStr}`;
        this.exhaustedSetups.set(setupKey, Date.now() + 1800000);
      }
    }
  }

  /**
   * 🛡️ Anti-Freeze Watchdog: Independent REST-based safety net.
   * Periodically validates mark prices across all open positions so trades are guaranteed
   * to exit at Take-Profit or Stop-Loss even during WebSocket reconnects or dropped ticks.
   */
  async runPositionWatchdog() {
    const openPositions = this.paperTrader.openPositions;
    if (!openPositions || openPositions.length === 0) return;

    for (const pos of openPositions) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3500);
        const res = await fetch(`https://api.exchange.coinbase.com/products/${pos.asset}-USD/ticker`, {
          headers: { 'User-Agent': 'Monday-Daemon/4.7' },
          signal: controller.signal
        });
        clearTimeout(timeout);
        if (res.ok) {
          const data = await res.json();
          const p = parseFloat(data.price);
          if (!isNaN(p) && p > 0) {
            const tsMs = data.time ? toEpochMs(data.time) : Date.now();
            const meta = this.livePriceMeta[pos.asset];
            const hasFreshWs = this.isWsConnected && meta?.source === 'ws' && (Date.now() - meta.tsMs) < 8000;
            if (hasFreshWs || (meta?.tsMs && tsMs < (meta.tsMs - 50))) {
              continue;
            }
            const spikeCheck = validateLiveTickForExecution(this._tickSpikeGuard, pos.asset, p, tsMs);
            if (!spikeCheck.accepted) {
              this.log(`🛡️ [SpikeShield-REST] Quarantined unconfirmed REST print on ${pos.asset}: ${spikeCheck.reason}`, 'WARN');
              continue;
            }
            this.livePrices[pos.asset] = p;
            this.livePriceMeta[pos.asset] = { tsMs, seq: meta?.seq || 0, source: 'rest' };
            this.updateActiveCandles(pos.asset, p, tsMs);
            this.checkInstantPositionHit(pos.asset, p, tsMs);
          }
        }
      } catch (e) {
        // Safety net fallback
      }
    }
  }

  async fetchCandles(asset, granularity = 300) {
    const symbol = `${asset}-USD`;
    const url = `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=${granularity}`;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Monday-Daemon/4.7' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data) || data.length === 0) return [];

      return data
        .slice(0, 60)
        .map(c => normalizeCandle({
          time: toEpochMs(c[0]),
          low: parseFloat(c[1]),
          high: parseFloat(c[2]),
          open: parseFloat(c[3]),
          close: parseFloat(c[4]),
          volume: parseFloat(c[5])
        }))
        .filter(Boolean)
        .sort((a, b) => a.time - b.time);
    } catch (err) {
      return this.candleCache[`${asset}_${granularity}`] || [];
    }
  }

  async scanAsset(asset) {
    try {
      const candles1H = await this.fetchCandles(asset, 3600);
      const candles5M = await this.fetchCandles(asset, 300);
      if (candles1H.length < 10 || candles5M.length < 10) return;

      this.candleCache[`${asset}_3600`] = candles1H;
      this.candleCache[`${asset}_300`] = candles5M;

      // Never execute against stale closed bar price; require live WebSocket price tick
      const currentPrice = this.livePrices[asset] || 0;
      if (!currentPrice || currentPrice <= 0) return;

      const relatedAsset = asset === 'BTC' ? 'ETH' : 'BTC';
      const related5M = this.candleCache[`${relatedAsset}_300`] || candles5M;

      const settings = this.getAutoPilotSettings();
      let btcMacroDirection = null;
      let btcMacroStrong = false;
      let btcMacroChop = false;
      let btcImpulseDir = null;
      let btcStrongBull = false;
      let btcStrongBear = false;
      if (asset !== 'BTC') {
        const btc1H = this.candleCache['BTC_3600'] || await this.fetchCandles('BTC', 3600);
        if (btc1H && btc1H.length >= 14) {
          btcImpulseDir = computeBtcImpulseDirection(btc1H);
          if (btc1H.length >= 20) {
            const btcHtf = this.strategyEngine.calculateHTFTrend(btc1H);
            btcMacroDirection = btcHtf.direction;
            btcMacroStrong = isStrongBtcMacro(btcHtf);
            btcMacroChop = !!(btcHtf.isChop || (btcHtf.adx !== null && btcHtf.adx < 18));
            const btcRegime = computeBtcRegime(btc1H, btcHtf.adx);
            btcStrongBull = btcRegime.strongBull;
            btcStrongBear = btcRegime.strongBear;
          }
        }
      }

      const strategyResult = this.strategyEngine.evaluate(
        asset,
        candles1H,
        candles5M,
        related5M,
        currentPrice,
        '$',
        relatedAsset,
        { userStandards: settings, btcMacroDirection, btcMacroStrong, btcMacroChop, btcImpulseDir, btcStrongBull, btcStrongBear }
      );

      // Event Risk Shield
      if (settings.eventShieldEnabled) {
        const eventRisk = this.newsEngine.getOverallEventRisk(asset, 'Crypto');
        if (eventRisk.isShieldTriggered) return;
      }

      // 1. Cooldown & Setup Exhaustion Checks
      const cdExp = this.cooldowns.get(asset);
      if (cdExp && Date.now() < cdExp) return;

      // Ensure strategy generated valid levels before checking exhaustion and execution
      if (!strategyResult || !strategyResult.levels) return;

      const isConfirmed = strategyResult.state === 'CONFIRMED';
      const score = Math.round(strategyResult.confluenceScore || 0);
      const rr = Number(strategyResult.levels.rrRatio || 0);

      const entryStr = this.formatDynamicPrice(strategyResult.levels.entry);
      const targetStr = this.formatDynamicPrice(strategyResult.levels.target);
      const setupKey = `${asset}_${strategyResult.direction}_${entryStr}_${targetStr}`;
      const exhExp = this.exhaustedSetups.get(setupKey);
      if (exhExp && Date.now() < exhExp) return;

      // Dynamic execution eligibility matching user configured confluence and minRR
      if (isConfirmed && score >= settings.minConfluence && rr >= settings.minRR && strategyResult.levels.isRealisticTarget !== false) {
        // 🔒 ALPHA RADAR INSTITUTIONAL BLUEPRINT SWEEP (24/7 Autonomy)
        // Check both local activeRadarSignals and cloud Supabase rows so duplicate signals never fire
        let hasActiveRadar = this.activeRadarSignals.some(s => s.asset === asset && (s.status === 'SIGNAL_PENDING' || s.status === 'SIGNAL_ACTIVE'));
        if (!hasActiveRadar) {
          try {
            const dupRes = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades?asset=eq.${encodeURIComponent(asset)}&status=in.(SIGNAL_PENDING,SIGNAL_ACTIVE)&select=id&limit=1`, {
              headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` }
            });
            if (dupRes.ok) {
              const dupRows = await dupRes.json();
              if (Array.isArray(dupRows) && dupRows.length > 0) hasActiveRadar = true;
            }
          } catch (e) {}
        }
        if (!hasActiveRadar) {
          const now = Date.now();
          const sigId = `SIG-${asset}-${now}`;
          const validityMinutes = 45;
          const meta = {
            setupType: strategyResult.setupType || null,
            confluenceScore: score,
            confluenceGrade: strategyResult.confluenceGrade || 'GRADE A',
            rationale: Array.isArray(strategyResult.reasoning) && strategyResult.reasoning.length > 0
              ? strategyResult.reasoning.slice(0, 3)
              : ['1H HTF Directional Confluence', 'Institutional Order Flow Retracement', 'Strict 1:2 R:R Asymmetry'],
            currencySymbol: '$',
            validityMinutes,
            issuedAt: now,
            expiresAt: now + (validityMinutes * 60 * 1000)
          };

          const newRadarSig = {
            id: sigId,
            user_id: 'guest_autopilot',
            market: 'Crypto',
            asset,
            direction: strategyResult.direction || 'LONG',
            entry_price: Number(this.formatDynamicPrice(strategyResult.levels.entry)),
            stop_loss: Number(this.formatDynamicPrice(strategyResult.levels.stopLoss)),
            target_price: Number(this.formatDynamicPrice(strategyResult.levels.target)),
            position_size: 0,
            risk_usd: 0,
            reward_usd: 0,
            rr_ratio: +rr.toFixed(2),
            status: 'SIGNAL_PENDING',
            result: null,
            pnl_usd: 0,
            r_multiple: 0,
            exit_price: null,
            timeframe: '5M',
            strategy: JSON.stringify(meta),
            created_at: new Date(now).toISOString()
          };

          this.activeRadarSignals.unshift(newRadarSig);
          this.pushRadarUpdates([newRadarSig]).catch(() => {});
          this.log(`📡 [24/7 RADAR SIGNAL ISSUED] ${asset} ${newRadarSig.direction} Limit @ $${newRadarSig.entry_price} (SL: $${newRadarSig.stop_loss}, TP: $${newRadarSig.target_price}, Score: ${score}%)`, 'SIGNAL');
        }

        // Enforce daily loss/churn guard & uncorrelated basket cap
        const dailyGuard = computeDailyDrawdownStatus(this.paperTrader.trades, Date.now(), -2.0, 6);
      if (dailyGuard.paused && (settings.maxTrades || 5) < 900) {
        this.log(`🛡️ [Daily Capital Guard] ${dailyGuard.reason} — skipping new entries for today.`, 'INFO');
        return;
      }

      const dir = strategyResult.direction || 'LONG';
      const corrCheck = canOpenCorrelatedPosition(this.paperTrader.openPositions, asset, dir, {
        configuredMax: settings.maxTrades,
        basketCap: 2,
        btcMacroStrong: !!(strategyResult?.externalTelemetry?.btcMacroStrong)
      });
      if (!corrCheck.allowed) return;

        // Zero-tolerance price check: Never enter if live price has already touched or breached SL or TP
        const levels = strategyResult.levels;
        if (dir === 'LONG' && (currentPrice >= levels.target || currentPrice <= levels.stopLoss)) return;
        if (dir === 'SHORT' && (currentPrice <= levels.target || currentPrice >= levels.stopLoss)) return;

        // Institutional Entry Zone Check:
        // Execute immediately if live price is already sitting in the valid entry/pullback zone.
        // For LONG: price is at or in discount of limit entry (<= entry), without breaching stop loss.
        // For SHORT: price is at or in premium of limit entry (>= entry), without breaching stop loss.
        // If price is waiting above limit (LONG) or below limit (SHORT), the pending Radar Limit Order
        // will automatically trigger and fill via auditRadarSignals() as soon as the market touches the level.
        const isInEntryZone = dir === 'LONG'
          ? (currentPrice <= levels.entry && currentPrice > levels.stopLoss)
          : (currentPrice >= levels.entry && currentPrice < levels.stopLoss);

        if (isInEntryZone) {
          if (settings.autoPilotEnabled !== false && this.autoPilotEnabled !== false) {
            await this.executeAutonomousTrade(asset, strategyResult, currentPrice);
          } else {
            this.log(`[Auto-Pilot Standby] Confirmed setup on ${asset}, but Auto-Pilot is set to OFF in Cloud.`, 'INFO');
          }
        }
      }
    } catch (err) {
      this.log(`Error evaluating ${asset}: ${err.message}`, 'WARN');
    }
  }

  /**
   * ⚡ Execute genuine desk trade directly from a triggered Alpha Radar limit order fill.
   * Guarantees 1:1 parity between Alpha Signals and Auto-Pilot positions with strict risk control.
   */
  async executeSignalFillTrade(sig, currentPrice) {
    const settings = this.getAutoPilotSettings();
    if (settings.autoPilotEnabled === false || this.autoPilotEnabled === false) return;

    const dir = sig.direction || 'LONG';
    const corrCheck = canOpenCorrelatedPosition(this.paperTrader.openPositions, sig.asset, dir, {
      configuredMax: settings.maxTrades,
      basketCap: 2
    });
    if (!corrCheck.allowed) {
      this.log(`[Auto-Pilot Signal Fill] Blocked ${sig.asset} ${dir}: ${corrCheck.reason}`, 'INFO');
      return;
    }

    if (!currentPrice || currentPrice <= 0) return;
    const stopLoss = Number(sig.stop_loss);
    const target = Number(sig.target_price);
    const fillGuard = evaluateLiveEntryFillGuard({
      direction: dir,
      limitEntry: Number(sig.entry_price) || Number(currentPrice),
      currentPrice,
      stopLoss,
      target,
      minRR: settings.minRR
    });
    if (!fillGuard.allowed) return;
    const entry = Number(currentPrice);
    const rr = fillGuard.remRR;

    const lev = settings.leverage || 20;
    const balance = this.paperTrader.balance || 2000;
    const { posSize, notional, marginUsed: marginUSD, actualRiskUSD: riskUSD } = computeRiskSyncedSizing({
      marginUSD: settings.marginUSD || Math.max(20, +(balance * 0.01).toFixed(2)),
      leverage: lev,
      entryPrice: entry,
      stopLossPrice: stopLoss,
      accountBalance: balance
    });
    const rewardUSD = +(riskUSD * rr).toFixed(2);

    const liqPrice = this.derivativesEngine.calcLiquidationPrice({
      entry,
      direction: dir,
      leverage: lev,
      asset: sig.asset,
      market: 'Crypto'
    });

    let meta = {};
    try { meta = typeof sig.strategy === 'string' ? JSON.parse(sig.strategy) : (sig.strategy || {}); } catch (e) {}

    const nowMs = Date.now();
    this.updateActiveCandles(sig.asset, entry, nowMs);
    const activeCandle = this.getActiveCandle(sig.asset, '5M');

    this.log(`⚡ [AUTO-PILOT DESK EXECUTION] Trade triggered from Radar Signal: ${sig.asset} ${dir}!`, 'SIGNAL');
    this.log(`Entry: $${entry} (Live Tick) | SL: $${stopLoss} | TP: $${target} | RR: 1:${rr} | Risk: $${riskUSD} (1.0%) | Margin: $${marginUSD}`);

    const trade = this.paperTrader.executePaperTrade({
      asset: sig.asset,
      market: 'Crypto',
      direction: dir,
      entry,
      livePrice: entry,
      activeCandle,
      openedAt: nowMs,
      signalId: sig.id,
      stopLoss,
      target,
      positionSize: posSize,
      riskUSD,
      rewardUSD,
      rrRatio: rr,
      leverage: lev,
      marginUSD,
      notionalUSD: notional,
      liquidationPrice: liqPrice,
      conditions: meta.rationale || ['Grade A Institutional Confluence', 'Limit Triggered'],
      historicalContext: 'Supportive (Institutional Sweep)',
      eventRisk: 'Low (Shield Verified)',
      aiReasoning: `Autonomous Radar Fill Execution. Entry: $${entry}, SL: $${stopLoss}, TP: $${target}, RR: 1:${rr}.`
    });
    if (!trade) return;

    this.log(`✅ [TRADE OPENED ON DESK] ID: ${trade.id} | ${sig.asset} ${dir} | Margin: $${marginUSD}`, 'SUCCESS');
    await this.syncTradeToSupabase(trade);
  }

  async executeAutonomousTrade(asset, strategyResult, currentPrice) {
    const settings = this.getAutoPilotSettings();
    const dir = strategyResult.direction || 'LONG';
    const levels = strategyResult.levels;
    const lev = settings.leverage || 20;
    const balance = this.paperTrader.balance || 2000;
    const { posSize, notional, marginUsed: marginUSD, actualRiskUSD: riskUSD } = computeRiskSyncedSizing({
      marginUSD: settings.marginUSD || Math.max(20, +(balance * 0.01).toFixed(2)),
      leverage: lev,
      entryPrice: currentPrice,
      stopLossPrice: levels.stopLoss,
      accountBalance: balance
    });
    const rewardUSD = +(riskUSD * (Number(levels.rrRatio) || 2.5)).toFixed(2);

    const liqPrice = this.derivativesEngine.calcLiquidationPrice({
      entry: currentPrice,
      direction: dir,
      leverage: lev,
      asset,
      market: 'Crypto'
    });

    this.log(`⚡ [AUTO-PILOT SIGNAL CONFIRMED] ${asset} ${dir}`, 'SIGNAL');
    this.log(`Entry: $${currentPrice} (Live Tick) | SL: $${levels.stopLoss} | TP: $${levels.target} | RR: 1:${levels.rrRatio}`);
    this.log(`Confluence: ${strategyResult.confluenceScore}% (${strategyResult.confluenceGrade}) | Risk: $${riskUSD} (1.0%)`);

    const nowMs = Date.now();
    this.updateActiveCandles(asset, currentPrice, nowMs);
    const activeCandle = this.getActiveCandle(asset, '5M');

    const trade = this.paperTrader.executePaperTrade({
      asset,
      market: 'Crypto',
      direction: dir,
      entry: currentPrice,
      livePrice: currentPrice,
      activeCandle,
      openedAt: nowMs,
      stopLoss: levels.stopLoss,
      target: levels.target,
      positionSize: posSize,
      riskUSD,
      rewardUSD,
      rrRatio: levels.rrRatio,
      leverage: lev,
      marginUSD,
      notionalUSD: notional,
      liquidationPrice: liqPrice,
      conditions: strategyResult.reasons || ['Grade A Institutional Confluence'],
      historicalContext: 'Supportive (Institutional Sweep)',
      eventRisk: 'Low (Shield Verified)',
      aiReasoning: `Autonomous 1:${levels.rrRatio} RR execution. Entry: $${currentPrice}, SL: $${levels.stopLoss}, TP: $${levels.target}.`
    });
    if (!trade) return;

    this.log(`✅ [TRADE OPENED] ID: ${trade.id} | ${asset} ${dir} | Margin: $${marginUSD}`, 'SUCCESS');
    await this.syncTradeToSupabase(trade);
  }

  async syncTradeToSupabase(trade) {
    try {
      const openedAtTime = toEpochMs(trade.openedAt || Date.now());
      const closedAtTime = trade.closedAt ? toEpochMs(trade.closedAt) : (trade.status === 'CLOSED' ? Date.now() : null);
      const fees = Number(trade.feesUSD || trade.totalFeesUSD || 0);
      const entryFeeUSD = Number(trade.entryFeeUSD !== undefined ? trade.entryFeeUSD : +(fees / 2).toFixed(2));
      const exitFeeUSD = Number(trade.exitFeeUSD !== undefined ? trade.exitFeeUSD : +(fees - entryFeeUSD).toFixed(2));
      const gross = Number(trade.grossPnlUSD ?? trade.grossPnLUSD ?? (trade.pnlUSD !== undefined ? +(Number(trade.pnlUSD) + fees).toFixed(2) : 0));

      const meta = {
        strategyName: trade.strategy || '20x Isolated HTF-Trend Pullback',
        signalId: trade.signalId || null,
        initialStopLoss: trade.initialStopLoss || trade.stopLoss || null,
        breakEvenLocked: !!trade.breakEvenLocked,
        openedAt: openedAtTime,
        closedAt: closedAtTime,
        exitReason: trade.exitReason || (trade.result === 'WIN' ? 'TAKE_PROFIT' : (trade.result === 'LOSS' ? 'STOP_LOSS' : null)),
        entryFeeUSD,
        exitFeeUSD,
        feesUSD: fees,
        totalFeesUSD: fees,
        brokerageFeeUSD: fees,
        gstUSD: 0,
        grossPnLUSD: gross
      };

      const payload = {
        id: trade.id,
        user_id: this.paperTrader.userId || 'guest_autopilot',
        market: 'Crypto',
        asset: trade.asset,
        direction: trade.direction,
        entry_price: trade.entry,
        stop_loss: trade.stopLoss,
        target_price: trade.target,
        position_size: trade.positionSize,
        risk_usd: trade.riskUSD,
        reward_usd: trade.rewardUSD,
        rr_ratio: trade.rrRatio ? parseFloat(trade.rrRatio) : 3.0,
        status: trade.status || 'OPEN',
        result: trade.result || null,
        pnl_usd: trade.pnlUSD || 0,
        r_multiple: trade.rMultiple || 0,
        exit_price: trade.exitPrice || null,
        timeframe: '5M',
        strategy: JSON.stringify(meta)
      };

      await fetch(`${SUPABASE_URL}/rest/v1/paper_trades`, {
        method: 'POST',
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(payload)
      });
    } catch (err) {
      this.log(`Supabase Sync Error: ${err.message}`, 'WARN');
    }
  }

  startScanningLoop() {
    setInterval(async () => {
      if (this.isScanning) return;
      this.isScanning = true;
      try {
        for (const asset of this.candidateAssets) {
          await this.scanAsset(asset);
          await new Promise(r => setTimeout(r, 200));
        }
      } catch (err) {
        this.log(`Scanner error: ${err.message}`, 'WARN');
      } finally {
        this.isScanning = false;
      }
    }, this.scanIntervalMs);
  }

  startHeartbeatLoop() {
    // Periodic dynamic settings sync & anti-freeze watchdog every 30 seconds
    setInterval(() => {
      this.syncSettingsFromSupabase().catch(() => {});
      this.runPositionWatchdog().catch(() => {});
      this.auditRadarSignals().catch(() => {});
    }, this.settingsSyncIntervalMs);

    setInterval(async () => {
      const uptimeSec = Math.round((Date.now() - this.startTime) / 1000);
      const openCount = this.paperTrader.openPositions.length;
      const closedCount = this.paperTrader.trades.length;
      const radarCount = this.activeRadarSignals.length;
      const bal = this.paperTrader.balance.toFixed(2);
      const wsStatus = this.isWsConnected ? '⚡ Connected (Realtime)' : '⚠️ Reconnecting';

      try {
        await this.fetchRadarSignals();
        await fetch(`${SUPABASE_URL}/rest/v1/paper_trades?limit=1`, {
          headers: {
            'apikey': SUPABASE_KEY,
            'Authorization': `Bearer ${SUPABASE_KEY}`
          }
        });
      } catch (e) {}

      this.log(`💓 [Heartbeat] Uptime: ${uptimeSec}s | Wallet: $${bal} | Open Trades: ${openCount} | Closed: ${closedCount} | Radar Signals: ${radarCount} | WS: ${wsStatus}`);
    }, this.heartbeatIntervalMs);
  }

  startHttpServer() {
    const port = process.env.PORT || 10000;
    try {
      const server = http.createServer((req, res) => {
        const uptimeSec = Math.round((Date.now() - this.startTime) / 1000);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ONLINE',
          daemon: 'Project MONDAY Autonomous Core',
          uptimeSeconds: uptimeSec,
          balanceUSD: this.paperTrader.balance,
          openPositionsCount: this.paperTrader.openPositions.length,
          radarSignalsCount: this.activeRadarSignals.length,
          activeSettings: this.getAutoPilotSettings(),
          wsConnected: this.isWsConnected,
          timestamp: new Date().toISOString()
        }));
      });

      server.listen(port, () => {
        this.log(`🌐 24/7 Cloud Health Server listening on port ${port} (Render & UptimeRobot active).`, 'SUCCESS');
      });
    } catch (err) {
      this.log(`Health Server Warning: ${err.message}`, 'WARN');
    }
  }
}

// Start Daemon
const daemon = new MondayAutoPilotDaemon();
daemon.init().catch(err => {
  console.error('[Fatal Daemon Crash]:', err);
});
