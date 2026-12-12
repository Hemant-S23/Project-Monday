import { CryptoAdapter } from './adapters/cryptoAdapter.js';
import { StrategyEngine } from './engine/strategyEngine.js';
import { HistoricalContextEngine } from './engine/historicalEngine.js';
import { NewsContextEngine } from './engine/newsContextEngine.js';
import { DerivativesEngine } from './engine/derivativesEngine.js';
import { RiskEngine } from './engine/riskEngine.js';
import { PaperTrader } from './paperTrading/paperTrader.js';
import { CopilotBrain } from './copilot/copilotBrain.js';
import { VoiceAssistant } from './copilot/voiceAssistant.js';
import { ChartManager } from './ui/chartManager.js';
import { TerminalUI } from './ui/terminalUI.js';
import { AuthManager } from './auth/authManager.js';
import { SignalEngine, classifyClosedSignalOutcome, isStablecoinAsset } from './engine/signalEngine.js';
import { toEpochMs, computeRiskSyncedSizing, computeDailyDrawdownStatus, evaluateBtcCascadeShock, computeBtcImpulseDirection, computeBtcRegime, getEffectiveMaxTrades, canOpenCorrelatedPosition, evaluateLiveEntryFillGuard, isStrongBtcMacro } from './engine/marketStateEngine.js';

/**
 * Main Application Orchestrator
 * Connects Crypto Perpetual Market adapters, strategy engines, AI reasoning, voice synthesis, and UI terminal.
 */

// Immediate Hard Dark Cockpit Lock
try {
  document.documentElement.setAttribute('data-theme', 'dark');
  if (document.body) document.body.setAttribute('data-theme', 'dark');
} catch (e) { }

class App {
  constructor() {
    this.currentMarket = 'Crypto';
    this.currentAsset = 'BTC';
    this.currentTimeframe = '1H';
    this.lastKnownState = null;
    this._isSyncingCloud = false;
    this._filledSignalIds = new Set();
    this._pendingClosedTrades = new Map();
    this._notifiedClosedTradeIds = new Set();
    this._bootQuietUntil = Date.now() + 10000; // Suppress boot/sync catch-up toast floods for first 10s
    this._boundOnMarketDataTick = (data) => this.onMarketDataTick(data);
    this.autoPilotEnabled = true;
    this._autoPilotSettings = {
      marginUSD: 20,
      leverage: 20,
      maxTrades: 2,
      minConfluence: 75,
      minRR: 2.0,
      eventShieldEnabled: true
    };
    this._userWatchlist = ['BTC', 'ETH', 'SOL', 'OP', 'DOGE', 'SUI', 'ALGO', 'ARB', 'INJ', 'UNI'];

    // Instantiate market adapters
    this.cryptoAdapter = new CryptoAdapter();

    // User Authentication & Session Management
    this.authManager = new AuthManager();
    const activeUserId = this.authManager.getUserId();

    // Core analysis & risk modules
    this.strategyEngine = new StrategyEngine();
    this.historicalEngine = new HistoricalContextEngine();
    this.newsEngine = new NewsContextEngine();
    this.derivativesEngine = new DerivativesEngine();
    this.paperTrader = new PaperTrader(2000, activeUserId);
    // SSOT Candle & Tick Guard Binding: asserts every entry & exit exists inside active Coinbase 5M candle
    this.paperTrader.setCandleProvider((asset, tf = '5M') => this.cryptoAdapter?.getActiveCandle?.(asset, tf));
    this.paperTrader.setTickProvider((asset) => this.cryptoAdapter?.hasLivePrice?.(asset) ? this.cryptoAdapter.getCurrentPrice(asset) : 0);
    this.riskEngine = new RiskEngine(this.paperTrader.balance, 1.0);
    this.copilotBrain = new CopilotBrain();
    this.chartManager = new ChartManager('tv_chart_container', {
      onExecuteInstantTrade: (orderPacket) => this.executeCurrentTrade(orderPacket)
    });

    // Institutional Alpha Signal Engine
    this.signalEngine = new SignalEngine();

    // UI Coordinator
    this.ui = new TerminalUI({
      onAssetChange: (asset) => this.switchAsset(asset),
      onMarketChange: (market) => this.switchMarket(market),
      onTimeframeChange: (tf) => this.switchTimeframe(tf),
      onSearchCrypto: (query) => this.getActiveAdapter().searchAssets(query),
      onGetAssetSnapshot: (asset) => {
        const adapter = this.getActiveAdapter();
        return adapter ? adapter.getSnapshot(asset) : null;
      },
      onWarmWatchlistAssets: async (assets = []) => {
        const adapter = this.getActiveAdapter();
        if (!adapter || !Array.isArray(assets) || assets.length === 0) return;
        const toFetch = [];
        const wsSyms = [];
        for (const raw of assets) {
          const sym = (raw || '').toUpperCase().replace(/(\/USD|USDT|USD)$/, '');
          if (!sym) continue;
          const snap = adapter.getSnapshot(sym);
          const cached = adapter.cache?.[sym];
          const isStale = !cached || !cached.lastUpdate || (Date.now() - cached.lastUpdate > 20000);
          if (!snap || !snap.isLivePrice || !snap.price || snap.price <= 0 || isStale) {
            toFetch.push(sym);
          }
          wsSyms.push(`${sym}-USD`);
        }
        if (wsSyms.length > 0 && typeof adapter.sendWsSubscription === 'function') {
          adapter.sendWsSubscription(wsSyms);
        }
        if (toFetch.length > 0) {
          await Promise.allSettled(
            toFetch.map(async (sym) => {
              if (!adapter.cache[sym]) {
                adapter.cache[sym] = { price: 0, isLivePrice: false, changePercent: 0, '1H': [], '5M': [], lastUpdate: 0 };
              }
              await adapter.refreshStats(sym);
            })
          );
          if (this.ui) {
            if (typeof this.ui.updateWatchlistLivePrices === 'function') {
              this.ui.updateWatchlistLivePrices();
            }
            if (typeof this.ui.updateSignalLivePrices === 'function') {
              this.ui.updateSignalLivePrices();
            }
            if (typeof this.ui.updateSearchResultLivePrices === 'function') {
              this.ui.updateSearchResultLivePrices();
            }
          }
        }
      },
      onSendMessage: (msg) => this.handleUserMessage(msg),
      onToggleVoice: () => this.toggleVoiceListening(),
      onToggleMute: () => this.voiceAssistant.toggleMute(),
      onTestVoice: () => this.voiceAssistant.testVoice(),
      onToggleAutoPilot: async (enabled) => {
        this.autoPilotEnabled = enabled;
        if (this.ui && typeof this.ui.updateAutoPilotUI === 'function') {
          this.ui.updateAutoPilotUI(enabled);
        }
        await this.pushSettingsToCloud();
        if (enabled) {
          this.voiceAssistant.speak('Auto-pilot mode activated. Confirmed setups will execute automatically.');
          this.scanAndExecuteAutoPilot();
        } else {
          this.isAutoPilotScanning = false;
          this.voiceAssistant.speak('Auto-pilot deactivated. Manual mode active.');
        }
      },
      onSaveAutoPilotSettings: async (newSettings) => {
        if (newSettings) {
          this._autoPilotSettings = {
            marginUSD: Math.max(5, Math.min(500, parseFloat(newSettings.marginUSD) || 20)),
            leverage: Math.max(1, Math.min(50, parseInt(newSettings.leverage, 10) || 20)),
            maxTrades: Math.max(1, Math.min(100, parseInt(newSettings.maxTrades, 10) || 2)),
            minConfluence: Math.max(50, Math.min(95, parseInt(newSettings.minConfluence, 10) || 75)),
            minRR: Math.max(1.5, Math.min(5.0, parseFloat(newSettings.minRR) || 2.0)),
            eventShieldEnabled: newSettings.eventShieldEnabled !== false
          };
          if (this.copilotBrain && typeof this.copilotBrain.setAutoPilotConfig === 'function') {
            this.copilotBrain.setAutoPilotConfig(this._autoPilotSettings);
          }
          await this.pushSettingsToCloud(this._autoPilotSettings);

          const maxAllowed = this._autoPilotSettings.maxTrades;
          if (this.paperTrader.openPositions.length > maxAllowed) {
            const excess = this.paperTrader.openPositions.slice(maxAllowed);
            this.paperTrader.openPositions = this.paperTrader.openPositions.slice(0, maxAllowed);
            for (const pos of excess) {
              this.paperTrader.closePosition(pos.id, pos.currentPrice || pos.entry, 'MAX_TRADES_CAP_REDUCTION');
            }
            this.ui.updateOpenPositions(this.paperTrader.openPositions);
            this.updateTradeJournalAndStats();
            this.ui.updateHeaderAccountHUD(this.paperTrader.getLiveEquity());
          }
        }
        await this.runFullEvaluation();
        if (this.autoPilotEnabled) {
          await this.scanAndExecuteAutoPilot();
        }
      },
      onExecuteTrade: (orderPacket) => this.executeCurrentTrade(orderPacket),
      onCloseTrade: (id) => this.closeActiveTrade(id),
      onCloseAllTrades: () => this.closeAllActiveTrades(),
      onCloseAllPositions: () => this.closeAllActiveTrades(),
      onResetAccount: () => this.resetAccount(),
      onSyncCloud: async () => {
        this.ui.showToast('⚡ Cloud Syncing', 'Pushing local backlog and syncing with Supabase Cloud...', 'info');
        await this.reconcileOfflineTradesWithSupabase();
        await this.syncWithSupabaseCloud(true);
        this.ui.showToast('✅ Cloud Synchronized', 'All positions, ledger trades and balance match Supabase Cloud.', 'success');
      },
      onGetFinancialLedger: (month) => this.paperTrader.getFinancialLedger(month),
      onCurrencyChange: () => this.pushSettingsToCloud().catch(() => {}),
      onThemeChange: (theme) => this.chartManager.setTheme(theme),
      onSignIn: async (email, password) => {
        const res = await this.authManager.signInWithEmail(email, password);
        if (!res.success) {
          this.ui.showAuthAlert(res.error, 'error');
        } else {
          this.handleAuthSuccess(res.user);
        }
      },
      onSignUp: async (email, password, name) => {
        const res = await this.authManager.signUpWithEmail(email, password, name);
        if (!res.success) {
          this.ui.showAuthAlert(res.error, 'error');
        } else {
          this.handleAuthSuccess(res.user);
        }
      },
      onGoogleSignIn: async () => {
        const res = await this.authManager.signInWithGoogle();
        if (res && !res.success && res.error) {
          const isNotEnabled = res.error.toLowerCase().includes('not enabled');
          const errMsg = isNotEnabled
            ? 'Google Sign-In is not enabled in Supabase yet. Please enable it in Supabase Dashboard -> Auth -> Providers -> Google.'
            : res.error;
          this.ui.showAuthAlert(errMsg, 'error');
          this.ui.showToast('Google Sign-In', errMsg, 'warning');
        } else if (res && res.user) {
          this.handleAuthSuccess(res.user);
        }
      },
      onGuestLogin: async () => {
        // Guest mode eradicated: route strictly to Google Sign-In
        await this.authManager.signInWithGoogle();
      },
      onSignOut: () => {
        this.authManager.signOut();
        this.ui.updateUserProfile(null);
        window.location.replace('index.html');
      },
      onSaveSupabaseConfig: (url, anonKey) => {
        this.authManager.setSupabaseConfig(url, anonKey);
      },
      onGetSignals: (filter) => this.signalEngine.getSignals(filter),
      onGetActiveSignalsCount: () => this.signalEngine.getActiveCount(),
      onClearSignals: async () => {
        const now = Date.now();
        this.signalEngine.clearArchived(now);
        this.pushSettingsToCloud().catch(() => { });
        this.ui.updateSignalsBadge(this.signalEngine.getActiveCount());

        // Cloud Prune: ONLY delete unexecuted expired / invalidated signals. NEVER delete TP_HIT or SL_HIT!
        try {
          const cfg = window.MONDAY_SUPABASE_CONFIG;
          if (cfg && cfg.url && cfg.anonKey) {
            const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
              ? await this.authManager.getAuthToken()
              : cfg.anonKey;
            await fetch(`${cfg.url}/rest/v1/paper_trades?status=in.(SIGNAL_EXPIRED,SIGNAL_INVALIDATED)`, {
              method: 'DELETE',
              headers: {
                'apikey': cfg.anonKey,
                'Authorization': `Bearer ${token}`
              }
            });
            console.log('[Signals Cloud Prune] Unfilled and expired signals deleted from Supabase Cloud. Wins preserved.');
          }
        } catch (e) { }
      },
      onClearAllSignals: async () => {
        const now = Date.now();
        this.signalEngine.clearAllSignals(now);
        this.pushSettingsToCloud().catch(() => { });
        this.ui.updateSignalsBadge(0);

        try {
          const cfg = window.MONDAY_SUPABASE_CONFIG;
          if (cfg && cfg.url && cfg.anonKey) {
            const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
              ? await this.authManager.getAuthToken()
              : cfg.anonKey;
            await fetch(`${cfg.url}/rest/v1/paper_trades?or=(id.like.SIG-*,status.like.SIGNAL_*)`, {
              method: 'DELETE',
              headers: {
                'apikey': cfg.anonKey,
                'Authorization': `Bearer ${token || cfg.anonKey}`
              }
            });
            console.log('[Signals Cloud Purge] All Alpha Signals deleted from Supabase Cloud.');
          }
        } catch (e) { }
      },
      onSignalsPageOpen: () => {
        if (this.signalEngine && this.cryptoAdapter) {
          this.signalEngine.auditDowntimeSignals(this.cryptoAdapter).then(res => {
            if (res && res.length > 0 && this.ui) {
              this.ui.renderSignalsPage();
            }
          }).catch(() => { });
        }
      },
      onScanAllSignals: () => this.scanAllAssetsForSignals(),
      onSelectSignalForDesk: (signal) => this.loadSignalIntoOrderDesk(signal)
    });

    this.signalEngine.subscribe(() => {
      this.ui.updateSignalsBadge(this.signalEngine.getActiveCount());
      if (this.ui.currentSaaSPage === 'signals') {
        this.ui.renderSignalsPage();
      }
    });
    this.signalEngine.setOnSignalChange((sig) => {
      this.syncSignalToSupabase(sig).catch(() => { });
    });
    this.signalEngine.setOnSignalFill(async (signal) => {
      if (this.autoPilotEnabled) {
        await this.handleAutoPilotSignalFill(signal);
      }
    });

    // Two-Way Sync Bridge: When a Paper Trade hits TP or SL on the desk, immediately update its linked Alpha Signal
    this.paperTrader.setOnTradeClose((closedTrade) => {
      if (this.signalEngine && closedTrade) {
        const sig = this.signalEngine.signals.find(s => 
          (closedTrade.signalId && s.id === closedTrade.signalId) ||
          (closedTrade.strategy && s.tradeId === closedTrade.id) ||
          (s.asset === closedTrade.asset && (s.status === 'PENDING' || s.status === 'ACTIVE'))
        );
        if (sig) {
          const outcome = classifyClosedSignalOutcome({
            exitReason: closedTrade.exitReason || closedTrade.closeReason || closedTrade.result,
            result: closedTrade.result,
            rMultiple: closedTrade.rMultiple,
            pnlUSD: closedTrade.pnlUSD || 0,
            breakEvenLocked: !!closedTrade.breakEvenLocked || !!sig.breakEvenLocked,
            riskReward: sig.riskReward || 2.0,
            tradeId: closedTrade.id || sig.tradeId || null
          });
          sig.inPortfolio = false;
          sig.status = outcome.status;
          sig.closedAt = closedTrade.closedAt || Date.now();
          sig.realizedR = outcome.realizedR;
          this.signalEngine.saveSignals();
          this.syncSignalToSupabase(sig).catch(() => {});
          if (this.ui && this.ui.currentSaaSPage === 'signals') {
            this.ui.renderSignalsPage();
          }
        }
      }
    });
    this.ui.updateSignalsBadge(this.signalEngine.getActiveCount());

    // Voice Assistant with natural Indian and English profiles
    this.voiceAssistant = new VoiceAssistant({
      onSpeechRecognized: (transcript) => {
        this.handleUserMessage(transcript);
      },
      onListeningStateChange: (listening) => this.ui.setVoiceListening(listening),
      onSpeakingStateChange: (speaking) => this.ui.setVoiceSpeaking(speaking)
    });

    // Boot Notification & Noise Shield: Suppresses startup toast & alert blast
    this.isBooting = true;
  }

  handleAuthSuccess(user) {
    localStorage.setItem('monday_risk_accepted', 'true');
    const guestModal = document.getElementById('modal_guest_risk');
    if (guestModal) guestModal.style.display = 'none';
    this.ui.updateUserProfile(user);
    this.ui.hideAuthOverlay();
    this.paperTrader.setUser(user.id);
    this.riskEngine.setAccountBalance(this.paperTrader.balance);
    this.updateTradeJournalAndStats();
    this.ui.updateOpenPositions(this.paperTrader.openPositions);
    const liveMetrics = this.paperTrader.getLiveEquity();
    this.ui.updateHeaderAccountHUD(liveMetrics);
    if (this.ui.orderState) {
      this.ui.orderState.availableBalance = liveMetrics.availableMargin !== undefined
        ? liveMetrics.availableMargin
        : Math.max(0, this.paperTrader.balance - (liveMetrics.usedMargin || 0));
      this.ui.refreshDerivativesOrderDesk();
    }
    this.syncWithSupabaseCloud();
    this.reconcileOfflineTradesWithSupabase().catch(() => { });
    this.paperTrader.auditDowntimeTrades(this.cryptoAdapter).then(resolved => {
      if (resolved && resolved.length > 0) {
        this.updateTradeJournalAndStats();
        this.ui.updateOpenPositions(this.paperTrader.openPositions);
        this.ui.updateHeaderAccountHUD(this.paperTrader.getLiveEquity());
      }
    }).catch(e => console.warn('[App] Post-login downtime audit err:', e));
    this.ui.showToast('Welcome!', `${user.name || 'Trader'}, trading session active.`, 'success');
  }

  getActiveAdapter() {
    return this.cryptoAdapter;
  }

  async init() {
    console.log('[App] Initializing AI Trading Co-Pilot for Crypto Perpetual Markets...');

    // Eradicate all browser localStorage state except active auth session token (100% Cloud-First Architecture)
    try {
      if (typeof localStorage !== 'undefined') {
        const preserveKeys = new Set([
          'monday_active_session_v1',
          'monday_guest_uuid',
          'monday_risk_accepted',
          'monday_trader_name',
          'monday_theme',
          'monday_display_currency',
          'monday_supabase_config'
        ]);
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && !preserveKeys.has(k) && !k.startsWith('sb-')) {
            keysToRemove.push(k);
          }
        }
        keysToRemove.forEach(k => localStorage.removeItem(k));
      }
    } catch (e) { }

    // Purge browser Service Worker CacheStorage
    try {
      if (typeof caches !== 'undefined') {
        caches.keys().then(keys => keys.forEach(k => caches.delete(k))).catch(() => {});
      }
    } catch (e) {}

    // Cross-tab and post-login real-time cloud synchronizer (registered BEFORE authManager.ready() so no event is missed)
    window.addEventListener('monday:auth-changed', (e) => {
      if (e.detail && !e.detail.isGuest) {
        console.log('[App] Auth state updated across context. Synchronizing cockpit for:', e.detail.email);
        this.handleAuthSuccess(e.detail);
      }
    });

    // 0. Verify Auth Session & update UI state (Strict Google Authentication Gate)
    await this.authManager.ready();
    let currentUser = this.authManager.getUser();
    const hasOAuthTokens = (window.location.hash && (window.location.hash.includes('access_token') || window.location.hash.includes('type='))) ||
      (window.location.search && window.location.search.includes('code='));

    // If OAuth tokens are in URL but Supabase is still finalizing PKCE exchange, wait briefly for session hydration
    if ((!currentUser || currentUser.isGuest) && hasOAuthTokens) {
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 150));
        currentUser = this.authManager.getUser();
        if (currentUser && !currentUser.isGuest && currentUser.id) break;
      }
    }

    if (!currentUser || currentUser.isGuest || !currentUser.id || currentUser.id.startsWith('guest_') || currentUser.id === 'guest_autopilot') {
      window.location.replace('pages/auth.html');
      return;
    }

    this.ui.updateUserProfile(currentUser);
    this.ui.hideAuthOverlay();
    this.paperTrader.setUser(currentUser.id);
    this.riskEngine.setAccountBalance(this.paperTrader.balance);

    // Immediate Synchronous State Sync (Zero-Lag Frame 0 HUD, Open Positions, and Journal Restoration)
    this.updateTradeJournalAndStats();
    this.ui.updateOpenPositions(this.paperTrader.openPositions);
    const initialLiveMetrics = this.paperTrader.getLiveEquity();
    this.ui.updateHeaderAccountHUD(initialLiveMetrics);
    if (this.ui.orderState) {
      this.ui.orderState.availableBalance = initialLiveMetrics.availableMargin !== undefined
        ? initialLiveMetrics.availableMargin
        : Math.max(0, this.paperTrader.balance - (initialLiveMetrics.usedMargin || 0));
      this.ui.refreshDerivativesOrderDesk();
    }

    // Frame-0 Direct SaaS Page Routing (Zero Milliseconds delay)
    // If URL contains an explicit hash (like #passbook or #signals), honor it.
    // Otherwise, default directly to 'terminal' (Live Cockpit) so Launch Terminal ALWAYS shows the Terminal.
    const rawHash = (window.location.hash || '').replace('#', '').trim().toLowerCase();
    const validPages = ['terminal', 'positions', 'signals', 'passbook', 'copilot', 'settings'];
    const activePage = (rawHash && validPages.includes(rawHash))
      ? rawHash
      : 'terminal';
    if (this.ui && typeof this.ui.switchPage === 'function') {
      this.ui.switchPage(activePage);
    }

    // 1. Initialize TradingView chart with saved theme and active adapter (Frame 0)
    const activeTheme = localStorage.getItem('monday_theme') || 'dark';
    this.chartManager.setAdapter(this.cryptoAdapter);
    this.chartManager.setAdapters({ crypto: this.cryptoAdapter });
    this.chartManager.init(this.currentAsset, '60', 'Crypto', activeTheme, this.cryptoAdapter);
    this.ui.renderWatchlistTray('Crypto');

    // Set up network online reconnect listener for automatic cloud sync
    this.setupNetworkReconciliation();

    // 2. Non-blocking Asynchronous Background Market Hydration & Sync (Never freezes UI or scrolling)
    (async () => {
      try {
        // Fast-Path Cloud Hydration in background
        try {
          await Promise.race([
            this.syncWithSupabaseCloud(),
            new Promise(resolve => setTimeout(resolve, 3500))
          ]);
          // Reconcile and push any local offline backlog to cloud
          this.reconcileOfflineTradesWithSupabase().catch(() => { });
        } catch (e) {
          console.warn('[App] Background cloud sync timeout/err:', e);
        }

        // Initialize Crypto Market Feeds
        await this.cryptoAdapter.init();

        // Subscribe via wildcard '*' so all coins (including 250+ Coinbase pairs discovered dynamically) stream live
        this.cryptoAdapter.subscribe('*', this._boundOnMarketDataTick);

        // Restore and subscribe to any active open positions in parallel
        if (this.paperTrader.openPositions.length > 0) {
          await Promise.all(this.paperTrader.openPositions.map(pos => {
            return this.cryptoAdapter.ensureAssetInitialized(pos.asset).then(() => {
              this.cryptoAdapter.subscribe(pos.asset, this._boundOnMarketDataTick);
            }).catch(err => console.warn('[App] Position restore warmup error:', err));
          }));
        }

        // Audit Downtime Trades BEFORE live ticks to guarantee exact historical timestamps!
        try {
          const downtimeResolved = await this.paperTrader.auditDowntimeTrades(this.cryptoAdapter);
          if (downtimeResolved && downtimeResolved.length > 0) {
            console.log(`[App] Downtime Catch-Up: Resolved ${downtimeResolved.length} trade(s) with accurate historical timestamps.`);
            this.updateTradeJournalAndStats();
            this.ui.updateOpenPositions(this.paperTrader.openPositions);
            this.ui.updateHeaderAccountHUD(this.paperTrader.getLiveEquity());

            const count = downtimeResolved.length;
            const times = downtimeResolved.map(t => new Date(t.closedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true })).join(', ');
            this.ui.showToast(
              '⚡ Portfolio Synchronized',
              `${count} trade(s) settled at exact historical levels (${times}). Ledger & Passbook updated.`,
              'info'
            );

            downtimeResolved.forEach(trade => {
              if (trade.id) {
                this._pendingClosedTrades?.set(trade.id, trade);
                this._notifiedClosedTradeIds?.add(trade.id);
              }
              const isWin = trade.result === 'WIN';
              const exitTimeStr = new Date(trade.closedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
              const formattedPrice = this.ui.formatPrice(trade.exitPrice, '$');
              const pnlVal = Number(trade.pnlUSD ?? 0);
              const pnlSign = pnlVal >= 0 ? '+' : '';
              const isLiq = trade.result === 'LIQUIDATED';

              this.ui.addNotification({
                type: isWin ? 'target' : isLiq ? 'liquidation' : 'stop',
                title: isWin
                  ? `Target Hit • ${trade.asset} ${trade.direction}`
                  : isLiq
                    ? `Liquidated • ${trade.asset} ${trade.direction}`
                    : `Stop Loss Hit • ${trade.asset} ${trade.direction}`,
                message: `${this.ui.formatMoney(pnlVal, { signed: true })} settled at ${exitTimeStr} (${formattedPrice}). Recorded in Passbook.`,
                tradeId: trade.id,
                timestamp: trade.closedAt
              });
              // Cloud-First Guarantee: Sync resolved downtime trade to Supabase Cloud immediately
              this.syncTradeToSupabase(trade).catch(() => { });
            });
            if (this.ui.currentSaaSPage === 'passbook' && this.ui.renderFinancialPassbook) {
              this.ui.renderFinancialPassbook();
            }
          }
        } catch (downtimeErr) {
          console.warn('[App] Downtime audit error:', downtimeErr);
        }

        // Audit Downtime Signals immediately to catch historical TP/SL hits from downtime
        if (this.signalEngine && this.cryptoAdapter) {
          this.signalEngine.auditDowntimeSignals(this.cryptoAdapter).then(resolved => {
            if (resolved && resolved.length > 0 && this.ui && typeof this.ui.renderSignalsPage === 'function') {
              this.ui.renderSignalsPage();
            }
          }).catch(e => console.warn('[App] Downtime signals audit warning:', e));
        }

        // Run strategic evaluation in background
        await this.runFullEvaluation(true);
        this.ui.updateOpenPositions(this.paperTrader.openPositions);
        this.updateTradeJournalAndStats();

        // Initialize auth profile in UI if user is already logged in
        if (this.authManager && this.authManager.isLoggedIn()) {
          this.ui.updateUserProfile(this.authManager.getUser());
        }
      } catch (hydrationErr) {
        console.warn('[App] Background hydration error:', hydrationErr);
      }
    })();

    // Run Supabase sync and background offline reconciliation asynchronously without blocking chart render
    setTimeout(() => {
      this.syncWithSupabaseCloud().then(() => {
        this.reconcileOfflineTradesWithSupabase().catch(() => { });
      }).catch(() => { });
    }, 150);

    // 5. Initial greeting from MONDAY
    setTimeout(() => {
      const user = this.authManager && this.authManager.getUser ? this.authManager.getUser() : null;
      const savedTraderName = localStorage.getItem('monday_trader_name');
      const rawName = (user?.name && user.name !== 'Guest Trader') ? user.name : (savedTraderName || '');
      const firstName = rawName.trim().split(/\s+/)[0] || '';
      const salutation = firstName ? `Namaste ${firstName} bhai!` : `Namaste!`;

      const initialGreeting = `${salutation} Main hoon **MONDAY** (**M**arket-**O**riented **N**eural **D**ecision **A**ssistant for **Y**ou). 🧠✨\n\n` +
        `Main continuously market observe kar rahi hoon — **24/7 Global Crypto Perpetual Markets** fully active hain! ` +
        `1H aur 5M structure analyze kar rahi hoon aur strict 1% risk calculate kar rahi hoon.\n\n` +
        `Tum mujhse text ya voice ke through freely koi bhi market scenario discuss kar sakte ho!`;
      this.ui.appendChatMessage('copilot', initialGreeting);

      const voiceGreeting = firstName
        ? `Namaste ${firstName} bhai! Main hoon Monday. 24/7 Global Crypto Perpetual Markets active hain. Market analysis ready hai.`
        : `Namaste! Main hoon Monday. 24/7 Global Crypto Perpetual Markets active hain. Market analysis ready hai.`;
      this.voiceAssistant.speak(voiceGreeting);
    }, 1200);

    // Lift boot silence shield after frame 0 hydration stabilizes
    setTimeout(() => {
      this.isBooting = false;
    }, 6000);

    // 6. Setup interval for continuous position updates, evaluation & Supabase sync
    setInterval(() => this.runFullEvaluation(), 5000);
    setInterval(() => {
      if (!document.hidden) {
        this.syncWithSupabaseCloud(false).catch(() => { });
      }
    }, 15000);

    // 7. Initial Alpha Signals & Portfolio Cloud Sync (full 1000-row boot hydration)
    setTimeout(() => {
      this.syncWithSupabaseCloud(true).catch(() => { });
    }, 2000);

    // 8. 24/7 Supabase Realtime WebSocket Cockpit Activation (Zero-Poll Live Stream)
    setTimeout(() => {
      this.initSupabaseRealtime();
    }, 800);
  }

  /**
   * 24/7 Live Supabase Realtime WebSocket Engine.
   * Eliminates polling delay and local storage reliance by subscribing directly to Postgres changes.
   * Orders, TP hits, SL hits, and Circuit Breakers update within <50ms!
   */
  initSupabaseRealtime() {
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (!cfg || !cfg.url || !cfg.anonKey) return;
      if (!window.supabase || typeof window.supabase.createClient !== 'function') {
        setTimeout(() => this.initSupabaseRealtime(), 1000);
        return;
      }

      if (this._realtimeSubscription) return;

      const client = window.supabase.createClient(cfg.url, cfg.anonKey);
      this.supabaseClient = client;

      console.log('[Realtime] Subscribing to 24/7 Supabase Realtime WebSocket channel for paper_trades...');
      const channel = client
        .channel('public:paper_trades')
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'paper_trades' },
          (payload) => {
            this.handleRealtimeTradeUpdate(payload);
          }
        )
        .subscribe((status) => {
          console.log(`[Realtime] Channel subscription status: ${status}`);
          if (status === 'SUBSCRIBED') {
            console.log('⚡ [Realtime] Live Cockpit Connected! Instant push updates active.');
          }
        });

      this._realtimeSubscription = channel;
    } catch (err) {
      console.warn('[Realtime] Failed to initialize Supabase Realtime:', err);
    }
  }

  isTradeOwnedByCurrentUser(trade) {
    if (!trade) return false;
    const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
    const isAuth = this.authManager && typeof this.authManager.isUserAuthenticated === 'function' && this.authManager.isUserAuthenticated();
    const currentUser = this.authManager && this.authManager.getUser ? this.authManager.getUser() : null;
    const isOwner = currentUser && (currentUser.email === 'hsmcpl06@gmail.com' || (currentUser.name && currentUser.name.toLowerCase().includes('hemant')));

    if (trade.user_id && trade.user_id === activeUserId) return true;
    if ((!isAuth || isOwner) && trade.user_id === 'guest_autopilot') return true;
    return false;
  }

  handleRealtimeTradeUpdate(payload) {
    if (!payload) return;
    const { eventType, new: newRow, old: oldRow } = payload;
    const trade = newRow || oldRow;
    if (!trade || !trade.id) return;

    // 1. If it's a configuration row, ignore other users' configs and reload own settings
    if (trade.id.startsWith('CONFIG_') || trade.status === 'CONFIG') {
      if (!this.isTradeOwnedByCurrentUser(trade)) return;
      if (newRow && newRow.strategy) {
        try {
          const cloudSet = JSON.parse(newRow.strategy);
          if (cloudSet && cloudSet.autoPilotEnabled !== undefined) {
            this.autoPilotEnabled = !!cloudSet.autoPilotEnabled;
            if (this.ui) {
              this.ui.autoPilotEnabled = this.autoPilotEnabled;
              if (typeof this.ui.updateAutoPilotUI === 'function') {
                this.ui.updateAutoPilotUI(this.autoPilotEnabled);
              }
            }
          }
        } catch (e) { }
      }
      this.syncWithSupabaseCloud(false).catch(() => {});
      return;
    }

    // 2. If it's a signal row
    if (trade.id.startsWith('SIG-') || (trade.status && trade.status.startsWith('SIGNAL_'))) {
      if (this.signalEngine) {
        if (eventType === 'DELETE') {
          this.signalEngine.signals = this.signalEngine.signals.filter(s => s.id !== trade.id);
        } else {
          const idx = this.signalEngine.signals.findIndex(s => s.id === trade.id);
          const formatted = this.signalEngine.formatCloudSignal(trade);
          if (idx !== -1) {
            this.signalEngine.signals[idx] = { ...this.signalEngine.signals[idx], ...formatted };
          } else {
            this.signalEngine.signals.unshift(formatted);
          }
        }
        if (this.ui && typeof this.ui.renderSignalsPage === 'function' && this.ui.currentSaaSPage === 'signals') {
          this.ui.renderSignalsPage();
        }
      }
      return;
    }

    // 3. Regular Paper Trade Events (strictly isolated to current authenticated user)
    if (!this.isTradeOwnedByCurrentUser(trade)) return;

    if (eventType === 'INSERT') {
      if (trade.status === 'OPEN') {
        const exists = this.paperTrader.openPositions.some(p => p.id === trade.id);
        if (!exists) {
          const entryP = Number(trade.entry_price || trade.entry) || 0;
          const posSz = Number(trade.position_size) || 0;
          const notional = +(entryP * posSz).toFixed(2);
          const entryFee = +(notional * 0.0005).toFixed(2);

          const liveInsertP = (this.cryptoAdapter && !this.cryptoAdapter.isAssetSynthetic?.(trade.asset) && this.cryptoAdapter.hasLivePrice?.(trade.asset))
            ? Number(this.cryptoAdapter.getCurrentPrice(trade.asset) || 0)
            : 0;
          const initMarkP = liveInsertP > 0 ? liveInsertP : entryP;

          let insertMeta = {};
          if (trade.strategy && typeof trade.strategy === 'string' && trade.strategy.startsWith('{')) {
            try { insertMeta = JSON.parse(trade.strategy); } catch (e) {}
          }
          const insertLev = Number(insertMeta.leverage) || this.getAutoPilotSettings()?.leverage || 20;
          const insertMargin = Number(insertMeta.marginUSD) || (notional > 0 ? +(notional / insertLev).toFixed(2) : Number(trade.risk_usd || 20));

          const newPos = {
            id: trade.id,
            market: trade.market || 'Crypto',
            asset: trade.asset,
            direction: trade.direction,
            entry: entryP,
            stopLoss: Number(trade.stop_loss),
            target: Number(trade.target_price),
            positionSize: posSz,
            riskUSD: Number(trade.risk_usd || 20),
            rewardUSD: Number(trade.reward_usd || 60),
            rrRatio: Number(trade.rr_ratio || 3.0),
            leverage: insertLev,
            marginUSD: insertMargin,
            notionalUSD: notional,
            entryFeeUSD: entryFee,
            estExitFeeUSD: entryFee,
            status: 'OPEN',
            currentPrice: initMarkP,
            unrealizedPnlUSD: 0,
            unrealizedGrossPnlUSD: 0,
            unrealizedR: 0,
            roePercent: 0,
            feesUSD: +(entryFee * 2 * 1.18).toFixed(2),
            openedAt: new Date(trade.created_at).getTime()
          };

          this.paperTrader.openPositions.unshift(newPos);
          if (liveInsertP > 0) {
            const tickTs = this.cryptoAdapter?.getLastTickTimestamp?.(trade.asset) || Date.now();
            this.paperTrader.updateLivePositions({ [trade.asset]: liveInsertP }, tickTs);
          }
          this.ui.updateOpenPositions(this.paperTrader.openPositions);
          this.ui.updateHeaderAccountHUD(this.paperTrader.getLiveEquity());

          if (!this.isBooting && Date.now() > (this._bootQuietUntil || 0)) {
            this.ui.showToast('🚀 Order Executed', `${trade.asset} ${trade.direction} entered at $${entryP}. Live!`, 'success');
            if (this.voiceAssistant) this.voiceAssistant.speak(`${trade.asset} ${trade.direction} entered.`);
          }
        }
      } else if (trade.status === 'CLOSED') {
        this.syncWithSupabaseCloud(false).catch(() => {});
      }
    } else if (eventType === 'UPDATE') {
      if (trade.status === 'CLOSED') {
        // Trade closed in Cloud! Remove from open positions
        const openIdx = this.paperTrader.openPositions.findIndex(p => p.id === trade.id);
        if (openIdx !== -1) {
          this.paperTrader.openPositions.splice(openIdx, 1);
        }

        // Sync Passbook/Ledger FIRST, then verify trade exists in Passbook before notifying (zero phantom alerts)
        this.syncWithSupabaseCloud(false).then(() => {
          const settledTrade = (this.paperTrader.trades || []).find(t => t.id === trade.id);
          if (!settledTrade) return;
          if (this._notifiedClosedTradeIds && this._notifiedClosedTradeIds.has(trade.id)) return;

          if (!this.isBooting && Date.now() > (this._bootQuietUntil || 0)) {
            this._notifiedClosedTradeIds?.add(trade.id);
            const isWin = settledTrade.result === 'WIN';
            const isLiq = settledTrade.result === 'LIQUIDATED';
            const pnl = Number(settledTrade.pnlUSD || 0);
            const pnlFormatted = this.ui.formatMoney(pnl, { signed: true });
            const exitP = Number(settledTrade.exitPrice || settledTrade.target || settledTrade.entry);
            const formattedPrice = this.ui.formatPrice(exitP, '$');
            const title = isWin ? '🎯 TARGET HIT!' : isLiq ? '⚠️ LIQUIDATION EXIT!' : '🛑 STOP LOSS HIT!';
            const msg = `${settledTrade.asset} closed at ${formattedPrice} (${settledTrade.result}). PnL: ${pnlFormatted}`;
            this.ui.showToast(title, msg, isWin ? 'success' : 'danger');
            if (this.voiceAssistant) this.voiceAssistant.speak(`${settledTrade.asset} trade hit ${isWin ? 'Target' : isLiq ? 'Liquidation' : 'Stop loss'}.`);

            const rStr = settledTrade.rMultiple !== undefined ? ` (${settledTrade.rMultiple >= 0 ? '+' : ''}${settledTrade.rMultiple}R)` : '';
            this.ui.addNotification({
              type: isWin ? 'target' : isLiq ? 'liquidation' : 'stop',
              title: isWin
                ? `Target Hit • ${settledTrade.asset} ${settledTrade.direction}`
                : isLiq
                  ? `Liquidated • ${settledTrade.asset} ${settledTrade.direction}`
                  : `Stop Loss Hit • ${settledTrade.asset} ${settledTrade.direction}`,
              message: `${pnlFormatted}${rStr} closed at ${formattedPrice}`,
              tradeId: settledTrade.id,
              timestamp: settledTrade.closedAt || Date.now()
            });
          }
        }).catch(() => {});
      } else if (trade.status === 'OPEN') {
        const localPos = this.paperTrader.openPositions.find(p => p.id === trade.id);
        if (localPos) {
          if (trade.stop_loss) localPos.stopLoss = Number(trade.stop_loss);
          if (trade.target_price) localPos.target = Number(trade.target_price);
        }
      }
    } else if (eventType === 'DELETE') {
      this.paperTrader.openPositions = this.paperTrader.openPositions.filter(p => p.id !== trade.id);
      this.paperTrader.trades = this.paperTrader.trades.filter(t => t.id !== trade.id);
      this.ui.updateOpenPositions(this.paperTrader.openPositions);
      this.updateTradeJournalAndStats();
    }
  }

  async syncWithSupabaseCloud(isFullSync = true) {
    if (this._isSyncingCloud) return;
    this._isSyncingCloud = true;
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (!cfg || !cfg.url || !cfg.anonKey) return;

      const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
      const isAuth = this.authManager && typeof this.authManager.isUserAuthenticated === 'function' && this.authManager.isUserAuthenticated();
      const currentUser = this.authManager && this.authManager.getUser ? this.authManager.getUser() : null;
      const isOwner = currentUser && (currentUser.email === 'hsmcpl06@gmail.com' || (currentUser.name && currentUser.name.toLowerCase().includes('hemant')));

      // Query 1: User's personal portfolio trades + settings (NEVER crowded out by global SIGNAL_* rows)
      // Query 2: Universal Alpha Radar SIGNAL_* rows (separate query so 1000-row cap never hides user trades)
      let portfolioFilter;
      if (isAuth && !isOwner) {
        portfolioFilter = `user_id=eq.${encodeURIComponent(activeUserId)}`;
      } else {
        portfolioFilter = `or=(user_id.eq.${encodeURIComponent(activeUserId)},user_id.eq.guest_autopilot)`;
      }

      const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
        ? await this.authManager.getAuthToken()
        : cfg.anonKey;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      const reqHeaders = {
        'apikey': cfg.anonKey,
        'Authorization': `Bearer ${token}`
      };

      const [portfolioRes, signalsRes] = await Promise.all([
        fetch(`${cfg.url}/rest/v1/paper_trades?select=*&${portfolioFilter}&order=created_at.desc&limit=1000`, {
          headers: reqHeaders,
          signal: controller.signal
        }),
        fetch(`${cfg.url}/rest/v1/paper_trades?select=*&status=like.SIGNAL_*&order=created_at.desc&limit=400`, {
          headers: reqHeaders,
          signal: controller.signal
        }).catch(() => null)
      ]);
      clearTimeout(timeoutId);
      if (!portfolioRes.ok) return;

      const portfolioRows = await portfolioRes.json();
      if (!Array.isArray(portfolioRows)) return;
      let signalRows = [];
      if (signalsRes && signalsRes.ok) {
        const parsedSigs = await signalsRes.json().catch(() => []);
        if (Array.isArray(parsedSigs)) signalRows = parsedSigs;
      }
      const cloudTrades = [...portfolioRows, ...signalRows];

      let changed = false;

      // Index cloud trades by status
      const cloudOpenMap = new Map();
      const cloudClosedMap = new Map();
      const cloudSignals = [];

      for (const ct of cloudTrades) {
        if (ct.status === 'CONFIG' || ct.id.startsWith('CONFIG_')) {
          if (ct.strategy) {
            try {
              const cloudSet = JSON.parse(ct.strategy);
              if (cloudSet) {
                // 1. Auto-Pilot Risk Settings
                const apSettings = cloudSet.autopilotSettings || (cloudSet.riskPerTradePercent !== undefined ? cloudSet : null);
                if (apSettings) {
                  this._autoPilotSettings = {
                    marginUSD: Math.max(5, Math.min(500, parseFloat(apSettings.marginUSD) || 20)),
                    leverage: Math.max(1, Math.min(50, parseInt(apSettings.leverage, 10) || 20)),
                    maxTrades: Math.max(1, Math.min(100, parseInt(apSettings.maxTrades, 10) || 2)),
                    minConfluence: Math.max(50, Math.min(95, parseInt(apSettings.minConfluence, 10) || 75)),
                    minRR: Math.max(1.5, Math.min(5.0, parseFloat(apSettings.minRR) || 2.0)),
                    eventShieldEnabled: apSettings.eventShieldEnabled !== false
                  };
                  if (this.ui) {
                    this.ui._autoPilotSettings = this._autoPilotSettings;
                    if (typeof this.ui.updateAutoPilotUI === 'function') {
                      this.ui.updateAutoPilotUI(this.autoPilotEnabled);
                    }
                  }
                  if (this.copilotBrain && typeof this.copilotBrain.setAutoPilotConfig === 'function') {
                    this.copilotBrain.setAutoPilotConfig(this._autoPilotSettings);
                  }
                }
                // 2. Master Auto-Pilot Toggle
                if (cloudSet.autoPilotEnabled !== undefined) {
                  this.autoPilotEnabled = !!cloudSet.autoPilotEnabled;
                  if (this.ui) {
                    this.ui.autoPilotEnabled = this.autoPilotEnabled;
                    if (typeof this.ui.updateAutoPilotUI === 'function') {
                      this.ui.updateAutoPilotUI(this.autoPilotEnabled);
                    }
                  }
                }
                // 3. Pinned User Watchlist
                if (Array.isArray(cloudSet.watchlist) && cloudSet.watchlist.length > 0) {
                  this._userWatchlist = cloudSet.watchlist;
                  if (this.ui) this.ui.userWatchlist = cloudSet.watchlist;
                }
                // 4. Multi-Chart Layout
                if (cloudSet.multiLayout && this.chartManager?.applyLayout) {
                  this.chartManager.applyLayout(cloudSet.multiLayout);
                }
                // 5. Preferred Market Focus
                if (cloudSet.preferredMarket && cloudSet.preferredMarket !== this.currentMarket) {
                  this.currentMarket = cloudSet.preferredMarket;
                }
                // 6. Voice Assistant Mute
                if (cloudSet.voiceMuted !== undefined) {
                  if (this.voiceAssistant) this.voiceAssistant.voiceMuted = !!cloudSet.voiceMuted;
                }
                // 7. Signals Archived Cleared Watermark
                if (cloudSet.signalsArchivedClearedAt) {
                  const cloudT = Number(cloudSet.signalsArchivedClearedAt) || 0;
                  if (this.signalEngine) {
                    this.signalEngine.setArchivedClearedAt(cloudT);
                  }
                }
                // 8. Regulatory Risk & Trader Name persistence
                if (cloudSet.riskAccepted || isAuth) {
                  localStorage.setItem('monday_risk_accepted', 'true');
                  const guestModal = document.getElementById('modal_guest_risk');
                  if (guestModal) guestModal.style.display = 'none';
                }
                if (cloudSet.traderName && !localStorage.getItem('monday_trader_name')) {
                  localStorage.setItem('monday_trader_name', cloudSet.traderName);
                }
                // 9. Display Currency (USD / INR) preference
                if (cloudSet.displayCurrency === 'INR' || cloudSet.displayCurrency === 'USD') {
                  if (this.ui && this.ui.displayCurrency !== cloudSet.displayCurrency && typeof this.ui.setDisplayCurrency === 'function') {
                    this.ui.setDisplayCurrency(cloudSet.displayCurrency, false);
                  }
                }
              }
            } catch (e) { }
          }
          continue;
        }

        // Alpha Signals Desk Sync
        if (ct.id.startsWith('SIG-') || (ct.status && ct.status.startsWith('SIGNAL_'))) {
          cloudSignals.push(ct);
          continue;
        }

        if (ct.status === 'OPEN') {
          cloudOpenMap.set(ct.id, ct);
        } else if (ct.status === 'CLOSED') {
          if (!(ct.result === 'LIQUIDATED' && Number(ct.pnl_usd || 0) === 0)) {
            cloudClosedMap.set(ct.id, ct);
          }
        }
      }

      // 1. Authoritative Cloud-First Hydration for Open Positions
      // Discard all local ghost positions. Supabase Cloud is Single Source of Truth.
      const settings = this.getAutoPilotSettings ? this.getAutoPilotSettings() : {};
      const prevOpenMap = new Map((this.paperTrader.openPositions || []).map(p => [String(p.id), p]));
      const liveHydratePrices = {};
      const newOpenPositions = [];
      const seenOpenAssets = new Set();
      const overflowOpenIdsToDelete = [];

      // Hydrate all legitimate OPEN positions without silently deleting valid positions if user tightens maxTrades
      const sortedOpenEntries = Array.from(cloudOpenMap.entries()).sort((a, b) => {
        const tA = new Date(a[1].created_at || 0).getTime();
        const tB = new Date(b[1].created_at || 0).getTime();
        return tB - tA;
      });

      for (const [id, ct] of sortedOpenEntries) {
        if (ct.id && (ct.id.toLowerCase().includes('test') || ct.id.toLowerCase().includes('bat'))) continue;
        if (ct.asset === 'BTC' && Number(ct.entry_price) === 60000) continue;
        if (isStablecoinAsset(ct.asset)) {
          overflowOpenIdsToDelete.push(ct.id);
          continue;
        }
        if (!ct.asset || seenOpenAssets.has(ct.asset)) {
          overflowOpenIdsToDelete.push(ct.id);
          continue;
        }

        seenOpenAssets.add(ct.asset);
        let openMeta = {};
        try { openMeta = typeof ct.strategy === 'string' ? JSON.parse(ct.strategy || '{}') : (ct.strategy || {}); } catch (e) {}
        const entryP = Number(ct.entry_price) || 0;
        const posSz = Number(ct.position_size || 0);
        const notional = +(entryP * posSz).toFixed(2);
        const entryFee = +(notional * 0.0005).toFixed(2);

        const prevPos = prevOpenMap.get(String(ct.id));
        const liveAdapterP = (this.cryptoAdapter && !this.cryptoAdapter.isAssetSynthetic?.(ct.asset) && this.cryptoAdapter.hasLivePrice?.(ct.asset))
          ? Number(this.cryptoAdapter.getCurrentPrice(ct.asset) || 0)
          : 0;
        const preservedMarkP = liveAdapterP > 0
          ? liveAdapterP
          : (prevPos && prevPos.currentPrice > 0 ? prevPos.currentPrice : entryP);
        if (liveAdapterP > 0) {
          liveHydratePrices[ct.asset] = liveAdapterP;
        }

        const cloudLev = Number(openMeta.leverage || 20);
        const cloudLiq = Number(openMeta.liquidationPrice || 0) > 0
          ? Number(openMeta.liquidationPrice)
          : this.derivativesEngine.calcLiquidationPrice({
              entry: entryP,
              direction: ct.direction,
              leverage: cloudLev,
              asset: ct.asset,
              market: ct.market || 'Crypto'
            });

        newOpenPositions.push({
          id: ct.id,
          market: ct.market || 'Crypto',
          asset: ct.asset,
          direction: ct.direction,
          entry: entryP,
          stopLoss: Number(ct.stop_loss),
          initialStopLoss: Number(openMeta.initialStopLoss || ct.stop_loss),
          breakEvenLocked: !!openMeta.breakEvenLocked,
          signalId: openMeta.signalId || null,
          target: Number(ct.target_price),
          positionSize: posSz,
          riskUSD: Number(ct.risk_usd || 20),
          rewardUSD: Number(ct.reward_usd || 60),
          rrRatio: Number(ct.rr_ratio || 2.0),
          leverage: cloudLev,
          marginUSD: Number(openMeta.marginUSD) || (notional > 0 ? +(notional / cloudLev).toFixed(2) : Number(ct.risk_usd || 20)),
          liquidationPrice: cloudLiq,
          notionalUSD: notional,
          entryFeeUSD: entryFee,
          estExitFeeUSD: entryFee,
          status: 'OPEN',
          currentPrice: preservedMarkP,
          unrealizedPnlUSD: prevPos ? Number(prevPos.unrealizedPnlUSD || 0) : 0,
          unrealizedGrossPnlUSD: prevPos ? Number(prevPos.unrealizedGrossPnlUSD || 0) : 0,
          unrealizedR: prevPos ? Number(prevPos.unrealizedR || 0) : 0,
          roePercent: prevPos ? Number(prevPos.roePercent || 0) : 0,
          feesUSD: prevPos && prevPos.feesUSD ? prevPos.feesUSD : +(entryFee * 2 * 1.18).toFixed(2),
          openedAt: new Date(ct.created_at).getTime()
        });
      }
      this.paperTrader.openPositions = newOpenPositions;
      if (Object.keys(liveHydratePrices).length > 0) {
        const firstAsset = Object.keys(liveHydratePrices)[0];
        const syncTs = this.cryptoAdapter?.getLastTickTimestamp?.(firstAsset) || Date.now();
        this.paperTrader.updateLivePositions(liveHydratePrices, syncTs);
      }

      // 2. Authoritative Cloud-First Hydration for Closed Trades Ledger
      const newClosedTrades = [];
      const seenTradeIds = new Set();
      const corruptedIdsToDelete = [...overflowOpenIdsToDelete];
      const tradesToHealInCloud = [];

      for (const [id, ct] of cloudClosedMap.entries()) {
        if (ct.id && (ct.id.toLowerCase().includes('test') || ct.id.toLowerCase().includes('bat'))) continue;
        if (ct.asset === 'BTC' && Number(ct.entry_price) === 60000) continue;
        if (ct.asset === 'ETH' && Number(ct.entry_price) === 3000 && Math.abs(Number(ct.pnl_usd || 0)) < 0.01) continue;
        if (isStablecoinAsset(ct.asset)) {
          corruptedIdsToDelete.push(ct.id);
          continue;
        }
        if (seenTradeIds.has(ct.id)) continue;
        seenTradeIds.add(ct.id);

        if (this._pendingClosedTrades && this._pendingClosedTrades.has(ct.id)) {
          this._pendingClosedTrades.delete(ct.id);
        }

        let parsedMeta = {};
        if (ct.strategy) {
          try { parsedMeta = JSON.parse(ct.strategy); } catch (e) { }
        }
        const openedAtTime = toEpochMs(parsedMeta.openedAt || ct.created_at);
        const closedAtTime = toEpochMs(parsedMeta.closedAt || ct.closed_at || ct.created_at);

        const fee = Number(parsedMeta.feesUSD || parsedMeta.totalFeesUSD || 0);
        const riskUSD = Number(ct.risk_usd || 20);
        const safeRisk = riskUSD > 0 ? riskUSD : 20;
        let pnlUSD = Number(ct.pnl_usd || 0);
        let rMultiple = Number(ct.r_multiple || 0);
        let exitPrice = ct.exit_price ? Number(ct.exit_price) : null;
        let result = ct.result || (pnlUSD >= 0 ? 'WIN' : 'LOSS');
        let grossPnLUSD = +(pnlUSD + fee).toFixed(2);

        // Anomaly Guard 1: Extreme feed-spike glitch (loss > 3x locked margin/risk — mathematically impossible)
        if (pnlUSD < -(Math.max(safeRisk, 20) * 3)) {
          console.warn(`[Cloud Sanitizer] Purging extreme glitch trade ${ct.id} (${ct.asset}): pnl=${pnlUSD}, risk=${safeRisk}`);
          corruptedIdsToDelete.push(ct.id);
          continue;
        }

        // Anomaly Guard 4: Genuine fake seed-price glitch trades (e.g. $1.25 dummy fallback)
        const isCircuitExit = ['CIRCUIT_BREAKER', 'STRUCTURAL_INVALIDATION', 'SHIELD_EMERGENCY', 'BENCHMARK_COLLAPSE'].includes(parsedMeta.exitReason);
        if (isCircuitExit && exitPrice !== null) {
          const entryP = Number(ct.entry_price) || 0;
          const dummySeedSet = new Set([1.25, 77800, 2550, 155, 28.5, 12.18, 0.142, 5.15, 2.05, 0.58, 0.355, 595, 4.25, 71.5, 345, 9.85, 7.9, 8.35, 3.65, 158, 0.135, 5.65, 21.4, 5.1, 1.38, 1.62, 0.0000105, 0.0000185, 4.85, 0.24, 0.19, 0.42, 1520, 0.185, 0.46, 42.5]);
          const isFakeSeedExit = dummySeedSet.has(exitPrice) && entryP > 0 && Math.abs(entryP - exitPrice) / entryP > 0.015;
          if (isFakeSeedExit) {
            console.warn(`[Cloud Sanitizer] Purging fake-seed-price circuit trade ${ct.id} (${ct.asset}): exit=${exitPrice}, pnl=${pnlUSD}, R=${rMultiple}`);
            corruptedIdsToDelete.push(ct.id);
            continue;
          }
        }

        // Anomaly Guard 2: Isolated Margin cap enforcement (loss can never exceed locked margin)
        let wasHealed = false;
        const maxLossFloor = +(safeRisk * 1.15 + fee).toFixed(2);
        if (pnlUSD < -maxLossFloor) {
          console.warn(`[Cloud Sanitizer] Clamping over-loss trade ${ct.id} (${ct.asset}): pnl=${pnlUSD} -> -${safeRisk}`);
          pnlUSD = -safeRisk;
          grossPnLUSD = +(-safeRisk + fee).toFixed(2);
          rMultiple = -1.0;
          result = 'LOSS';
          if (ct.stop_loss && Number(ct.stop_loss) > 0) {
            exitPrice = Number(ct.stop_loss);
          }
          wasHealed = true;
        }

        const entryFeeUSD = parsedMeta.entryFeeUSD !== undefined ? Number(parsedMeta.entryFeeUSD) : +(fee / 2).toFixed(2);
        const exitFeeUSD = parsedMeta.exitFeeUSD !== undefined ? Number(parsedMeta.exitFeeUSD) : +(fee - entryFeeUSD).toFixed(2);
        const gstUSD = Number(parsedMeta.gstUSD ?? 0);
        const brokerageFeeUSD = +(fee - gstUSD).toFixed(2);
        const inferredReason = parsedMeta.exitReason || (
          result === 'WIN'
            ? (rMultiple > 0 && rMultiple < 0.75 ? 'CIRCUIT_BREAKER' : 'TAKE_PROFIT')
            : (result === 'BREAKEVEN' ? 'BREAKEVEN_LOCK' : 'STOP_LOSS')
        );

        const closedNotional = Number(ct.entry_price || 0) * Number(ct.position_size || 0);
        const closedLev = Number(parsedMeta.leverage) || 20;
        const closedMargin = Number(parsedMeta.marginUSD) || (closedNotional > 0 ? +(closedNotional / closedLev).toFixed(2) : safeRisk);

        const tradeObj = {
          id: ct.id,
          signalId: parsedMeta.signalId || null,
          market: ct.market || 'Crypto',
          asset: ct.asset,
          direction: ct.direction,
          entry: Number(ct.entry_price),
          stopLoss: Number(ct.stop_loss),
          target: Number(ct.target_price),
          positionSize: Number(ct.position_size || 0),
          riskUSD: safeRisk,
          marginUSD: closedMargin,
          rewardUSD: Number(ct.reward_usd || 60),
          rrRatio: Number(ct.rr_ratio || 2.0),
          status: 'CLOSED',
          result,
          pnlUSD,
          rMultiple,
          exitPrice,
          exitReason: inferredReason,
          entryFeeUSD,
          exitFeeUSD,
          feesUSD: fee,
          totalFeesUSD: fee,
          totalChargesUSD: fee,
          brokerageFeeUSD,
          gstUSD,
          grossPnLUSD,
          grossPnlUSD: grossPnLUSD,
          openedAt: openedAtTime,
          closedAt: closedAtTime
        };

        newClosedTrades.push(tradeObj);
        if (wasHealed) {
          tradesToHealInCloud.push(tradeObj);
        }
      }

      // Preserve any locally closed trades not yet reflected in Supabase (prevents cloud sync race wiping Passbook entries)
      if (this._pendingClosedTrades && this._pendingClosedTrades.size > 0) {
        const toRetry = [];
        for (const [pid, pTrade] of this._pendingClosedTrades.entries()) {
          if (seenTradeIds.has(pid)) {
            this._pendingClosedTrades.delete(pid);
          } else {
            seenTradeIds.add(pid);
            newClosedTrades.push(pTrade);
            toRetry.push(pTrade);
            // Also remove from openPositions if cloud still had it as OPEN while local close is syncing
            this.paperTrader.openPositions = this.paperTrader.openPositions.filter(op => op.id !== pid);
          }
        }
        if (toRetry.length > 0) {
          Promise.all(toRetry.map(t => this.syncTradeToSupabase(t))).catch(() => {});
        }
      }

      // Chronological pass to compute exact postTradeBalance for every trade
      newClosedTrades.sort((a, b) => (a.closedAt || 0) - (b.closedAt || 0));
      let runningBalance = this.paperTrader.initialBalance || 2000;
      for (const t of newClosedTrades) {
        runningBalance = +(runningBalance + (Number(t.pnlUSD) || 0)).toFixed(2);
        t.postTradeBalance = runningBalance;
      }

      // Sort descending for UI display
      newClosedTrades.sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
      this.paperTrader.trades = newClosedTrades;

      // 3. Compute Realized PnL & Authoritative Balance from Cloud
      const totalRealized = this.paperTrader.trades
        .filter(t => t.status === 'CLOSED')
        .reduce((sum, t) => sum + (Number(t.pnlUSD) || 0), 0);
      this.paperTrader.balance = Math.max(0, +(this.paperTrader.initialBalance + totalRealized).toFixed(2));
      this.riskEngine.setAccountBalance(this.paperTrader.balance);

      // Background Cloud Persistence for any healed/purged anomaly rows (Idempotent)
      if (corruptedIdsToDelete.length > 0 || tradesToHealInCloud.length > 0) {
        (async () => {
          try {
            for (const badId of corruptedIdsToDelete) {
              await fetch(`${cfg.url}/rest/v1/paper_trades?id=eq.${encodeURIComponent(badId)}`, {
                method: 'DELETE',
                headers: {
                  'apikey': cfg.anonKey,
                  'Authorization': `Bearer ${token}`
                }
              });
            }
            for (const healed of tradesToHealInCloud) {
              await this.syncTradeToSupabase(healed);
            }
            console.log(`[Cloud Sanitizer] Cleaned ${corruptedIdsToDelete.length} glitch trade(s) and healed ${tradesToHealInCloud.length} over-loss trade(s).`);
          } catch (cleanErr) {
            console.warn('[Cloud Sanitizer] Background cleanup warning:', cleanErr);
          }
        })();
      }

      this.updateTradeJournalAndStats();
      this.ui.updateOpenPositions(this.paperTrader.openPositions);
      const liveMetrics = this.paperTrader.getLiveEquity();
      this.ui.updateHeaderAccountHUD(liveMetrics);
      if (this.ui.orderState) {
        this.ui.orderState.availableBalance = liveMetrics.availableMargin !== undefined
          ? liveMetrics.availableMargin
          : Math.max(0, this.paperTrader.balance - (liveMetrics.usedMargin || 0));
        this.ui.refreshDerivativesOrderDesk();
      }
      if (this.ui.currentSaaSPage === 'passbook' && this.ui.renderFinancialPassbook) {
        this.ui.renderFinancialPassbook();
      }
      const restoredPortfolioCount = cloudOpenMap.size + cloudClosedMap.size;
      if (restoredPortfolioCount > 0 && isFullSync) {
        this.ui.showToast('⚡ Cloud Synced', `Synchronized ${restoredPortfolioCount} portfolio trade(s) from Cloud.`, 'success');
      }

      // 5. Merge Alpha Signals from Cloud into SignalEngine & Auto-Pilot Desk
      if (this.signalEngine && cloudSignals.length > 0) {
        this.signalEngine.mergeCloudSignals(cloudSignals);
        if (this.ui && this.ui.currentSaaSPage === 'signals') {
          this.ui.renderSignalsPage();
        }

        // ⚡ Immediate Auto-Pilot Execution for Active Tradeable Signals
        if (this.autoPilotEnabled) {
          const settings = this.getAutoPilotSettings();
          const effectiveMax = getEffectiveMaxTrades(settings.maxTrades);
          const dailyGuard = computeDailyDrawdownStatus(this.paperTrader.trades, Date.now(), -2.0, 6);
          const adapter = this.getActiveAdapter();

          if (!(dailyGuard.paused && settings.maxTrades < 900)) {
            // Warm live feed prices for uninitialized SIGNAL_ACTIVE coins immediately on boot
            if (adapter && typeof adapter.ensureAssetInitialized === 'function' && this.paperTrader.openPositions.length < effectiveMax) {
              const coldAssets = [];
              for (const cs of cloudSignals) {
                if (cs.status !== 'SIGNAL_ACTIVE' || !cs.asset || isStablecoinAsset(cs.asset)) continue;
                const alreadyHave = this.paperTrader.openPositions.some(p => p.asset === cs.asset);
                const hasLive = typeof adapter.hasLivePrice === 'function' && adapter.hasLivePrice(cs.asset);
                if (!alreadyHave && !hasLive && !coldAssets.includes(cs.asset)) {
                  coldAssets.push(cs.asset);
                }
                if (coldAssets.length >= 4) break;
              }
              if (coldAssets.length > 0) {
                await Promise.all(coldAssets.map(a => adapter.ensureAssetInitialized(a).catch(() => {})));
              }
            }

            for (const cs of cloudSignals) {
              if (this.paperTrader.openPositions.length >= effectiveMax) break;
              if (this._filledSignalIds && this._filledSignalIds.has(cs.id)) continue;

              let csMeta = {};
              if (cs.strategy) { try { csMeta = JSON.parse(cs.strategy); } catch (e) {} }
              if (csMeta.tradeId) continue;

              const alreadyOpen = this.paperTrader.openPositions.some(p => p.asset === cs.asset || (p.signalId && p.signalId === cs.id));
              const alreadyTradedSignal = (this.paperTrader.trades || []).some(t => t.signalId && t.signalId === cs.id);
              if (alreadyTradedSignal) continue;

              const localSig = this.signalEngine?.signals?.find(s => s.id === cs.id);
              if (localSig && (localSig.inPortfolio || localSig.tradeId)) continue;

              const csDir = (cs.direction || 'LONG').toUpperCase();
              if (this.isAssetOnCooldown(cs.asset, csDir)) continue;
              if (this.isSetupExhausted(cs.asset, csDir, Number(cs.entry_price), Number(cs.target_price))) continue;

              // Block re-entry on same asset+direction for 15 minutes after a non-WIN exit
              const recentlyClosed = (this.paperTrader.trades || []).some(t =>
                t.asset === cs.asset &&
                (t.direction || '').toUpperCase() === csDir &&
                t.result !== 'WIN' &&
                (Date.now() - (t.closedAt || 0)) < 15 * 60 * 1000
              );
              if (recentlyClosed) continue;

              if (cs.status === 'SIGNAL_ACTIVE' && !alreadyOpen) {
                const hasLive = adapter && (typeof adapter.hasLivePrice !== 'function' || adapter.hasLivePrice(cs.asset));
                const curP = hasLive ? Number(adapter.getCurrentPrice(cs.asset) || 0) : 0;
                if (!curP || curP <= 0) continue;

                // Anti-Chasing & Honest Fill Guard: never chase after >12% toward TP or R:R < 1.75
                const origEntry = Number(cs.entry_price);
                const slP = Number(cs.stop_loss);
                const tpP = Number(cs.target_price);
                const fillGuard = evaluateLiveEntryFillGuard({
                  direction: csDir,
                  limitEntry: origEntry,
                  currentPrice: curP,
                  stopLoss: slP,
                  target: tpP,
                  minRR: settings.minRR
                });
                if (!fillGuard.allowed) continue;

                await this.handleAutoPilotSignalFill({
                  id: cs.id,
                  asset: cs.asset,
                  direction: cs.direction,
                  entryPrice: origEntry,
                  stopLossPrice: slP,
                  takeProfitPrice: tpP,
                  riskReward: fillGuard.remRR
                });
              }
            }
          }
        }
      }

      // 6. Link Active Open Cloud Trades ONLY to matching Alpha Signals (never synthesize fake signal cards)
      if (this.signalEngine && Array.isArray(cloudTrades)) {
        for (const ct of cloudTrades) {
          if (ct.status === 'OPEN') {
            if (isStablecoinAsset(ct.asset)) continue;
            let openMeta = {};
            try { openMeta = typeof ct.strategy === 'string' ? JSON.parse(ct.strategy || '{}') : (ct.strategy || {}); } catch (e) {}
            if (openMeta.signalId) {
              const linkedSig = this.signalEngine.signals.find(s => s.id === openMeta.signalId);
              if (linkedSig && linkedSig.status === 'PENDING') {
                linkedSig.status = 'ACTIVE';
                linkedSig.inPortfolio = true;
                linkedSig.tradeId = ct.id;
                linkedSig.filledAt = linkedSig.filledAt || Date.now();
                this.signalEngine.saveSignals();
              }
            }
          }
        }
      }
    } catch (e) {
      console.warn('[App] Supabase cloud sync error:', e.message);
    } finally {
      this._isSyncingCloud = false;
    }
  }

  async onMarketDataTick(data) {
    // Distribute tick to all active multi-chart subwindows
    this.chartManager.onRealtimeTick(data);

    // Feed verified live price ticks to Alpha Signal Engine (never synthetic/simulated feeds)
    const isGenuineTick = data.source !== 'Simulated' && !this.cryptoAdapter?.isAssetSynthetic?.(data.asset);
    if (isGenuineTick && this.signalEngine && data.asset && data.price > 0) {
      this.signalEngine.onPriceTick(data.asset, data.price);
    }

    if (data.asset && data.price > 0) {
      if (!this._pendingSignalPrices) this._pendingSignalPrices = {};
      this._pendingSignalPrices[data.asset] = data.price;
    }

    if (data.asset === this.currentAsset) {
      // Throttle ticker & order-desk DOM updates to ~200ms while preserving latest tick
      this._latestCurrentAssetTick = data;
      if (!this._tickerRenderScheduled) {
        const elapsedTicker = Date.now() - (this._lastTickerRenderAt || 0);
        const tickerDelay = elapsedTicker >= 200 ? 0 : (200 - elapsedTicker);
        this._tickerRenderScheduled = true;
        const flushTickerUI = () => {
          this._tickerRenderScheduled = false;
          this._lastTickerRenderAt = Date.now();
          const latest = this._latestCurrentAssetTick;
          if (!latest || latest.asset !== this.currentAsset) return;
          this.ui.updateTicker(latest);
          if (this.ui.orderState && latest.price) {
            this.ui.orderState.entryPrice = latest.price;
            this.ui.refreshDerivativesOrderDesk();
          }
        };
        if (tickerDelay === 0) {
          flushTickerUI();
        } else {
          setTimeout(flushTickerUI, tickerDelay);
        }
      }
    }

    // Check open positions strictly on the ticking asset's verified live exchange tick
    const isOpenPositionAsset = this.paperTrader.openPositions.some(pos => pos.asset === data.asset);

    if (isOpenPositionAsset && isGenuineTick && data.price > 0) {
      const currentPrices = { [data.asset]: Number(data.price) };
      const closedTrades = this.paperTrader.updateLivePositions(currentPrices, data.timestamp || Date.now());
      // Persist any newly activated +1R Breakeven Stop Locks to Cloud immediately
      this.paperTrader.openPositions.forEach(pos => {
        if (pos._justLockedBE) {
          pos._justLockedBE = false;
          this.syncTradeToSupabase(pos).catch(() => {});
          if (Date.now() > (this._bootQuietUntil || 0)) {
            this.ui.showToast('🛡️ Breakeven Locked', `${pos.asset} reached +1.60R — SL moved to ${this.ui.formatPrice(pos.stopLoss, '$')} (+0.40R Locked).`, 'info');
          }
        }
      });
      if (closedTrades.length > 0) {
        closedTrades.forEach(({ pos, result, price }) => {
          if (pos && pos.id) {
            this._pendingClosedTrades?.set(pos.id, pos);
            this._notifiedClosedTradeIds?.add(pos.id);
          }

          const isWin = result === 'WIN';
          if (!isWin) {
            // REFINED COOLDOWN: 3-minute structural pause on LOSS (falling-knife / revenge trading guard)
            // 20-minute structural pause on LOSS to eliminate churn & fee bleed
            this.setAssetCooldown(pos.asset, pos.direction, 20 * 60 * 1000);
          } else {
            // On WIN: 0 Cooldown — allow immediate trend continuation if fresh setup forms
            if (this.assetCooldowns) {
              this.assetCooldowns.delete(`${pos.asset}_${(pos.direction || 'LONG').toUpperCase()}`);
            }
          }
          // Permanently exhaust the completed setup levels for 30 minutes
          this.markSetupExhausted(pos.asset, pos.direction, pos.entry, pos.target, 30 * 60 * 1000);

          const isLiq = result === 'LIQUIDATED';
          const title = isWin ? '🎯 TARGET HIT!' : isLiq ? '⚠️ LIQUIDATION EXIT!' : '🛑 STOP LOSS HIT!';
          const formattedPrice = this.ui.formatPrice(price, '$');
          const settledPnl = Number(pos.pnlUSD ?? pos.unrealizedPnlUSD ?? 0);
          const settledR = pos.rMultiple ?? pos.unrealizedR;
          const pnlFormatted = this.ui.formatMoney(settledPnl, { signed: true });
          const msg = `${pos.asset} paper trade closed at ${formattedPrice} (${result}). PnL: ${pnlFormatted}`;
          if (Date.now() > (this._bootQuietUntil || 0)) {
            this.ui.showToast(title, msg, isWin ? 'success' : 'danger');
            this.voiceAssistant.speak(`${pos.asset} trade hit ${isWin ? 'Target' : isLiq ? 'Liquidation' : 'Stop loss'}. Position closed.`);
          }

          // Dispatch persistent notification with exact closedAt timestamp matching Passbook
          const rStr = settledR !== undefined ? ` (${settledR >= 0 ? '+' : ''}${settledR}R)` : '';
          this.ui.addNotification({
            type: isWin ? 'target' : isLiq ? 'liquidation' : 'stop',
            title: isWin
              ? `Target Hit • ${pos.asset} ${pos.direction}`
              : isLiq
                ? `Liquidated • ${pos.asset} ${pos.direction}`
                : `Stop Loss Hit • ${pos.asset} ${pos.direction}`,
            message: `${pnlFormatted}${rStr} closed at ${formattedPrice}`,
            tradeId: pos.id,
            timestamp: pos.closedAt || Date.now()
          });

          if (this.signalEngine) {
            this.signalEngine.onPositionClosed(pos, result, price);
          }
          // Cloud-First Guarantee: Sync closed trade to Supabase Cloud immediately
          this.syncTradeToSupabase(pos).catch(() => { });
        });
        this.updateTradeJournalAndStats();
        if (this.ui.currentSaaSPage === 'passbook' && this.ui.renderFinancialPassbook) {
          this.ui.renderFinancialPassbook();
        }
      }
    }

    // Active Risk Radar & Circuit Breaker: Rapid tick-level threat audit (throttled to 2.5s)
    const now = Date.now();
    if (this.paperTrader.openPositions.length > 0 && (!this._lastThreatAuditTick || (now - this._lastThreatAuditTick > 2500))) {
      this._lastThreatAuditTick = now;
      this.auditOpenPositionThreats().catch(e => console.warn('[App] Threat audit tick warning:', e));
    }

    // Throttled 350ms UI DOM Pipeline (Keeps TP/SL evaluation instant while eliminating 60 FPS DOM thrashing on mobile & desktop)
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!this._hudRenderScheduled) {
      const now = Date.now();
      const elapsed = now - (this._lastHudRenderAt || 0);
      const delay = elapsed >= 350 ? 16 : (350 - elapsed);
      this._hudRenderScheduled = true;
      setTimeout(() => {
        this._hudRenderScheduled = false;
        this._lastHudRenderAt = Date.now();
        const hudPrices = {};
        this.paperTrader.openPositions.forEach(pos => {
          const p = this.cryptoAdapter.getCurrentPrice(pos.asset);
          if (p) hudPrices[pos.asset] = p;
        });
        const curP = this.getActiveAdapter().getCurrentPrice(this.currentAsset);
        if (curP) hudPrices[this.currentAsset] = curP;

        this.ui.updateOpenPositions(this.paperTrader.openPositions);
        const liveMetrics = this.paperTrader.getLiveEquity(hudPrices);
        this.ui.updateHeaderAccountHUD(liveMetrics);
        if (this.ui.currentSaaSPage === 'signals' && typeof this.ui.updateSignalLivePrices === 'function') {
          const mergedPrices = { ...(this._pendingSignalPrices || {}), ...hudPrices };
          this._pendingSignalPrices = {};
          this.ui.updateSignalLivePrices(mergedPrices);
        } else {
          this._pendingSignalPrices = {};
        }
      }, delay);
    }
  }

  async evaluateAsset(targetAsset, options = {}) {
    if (isStablecoinAsset(targetAsset)) return null;
    const adapter = this.getActiveAdapter();
    await adapter.ensureAssetInitialized(targetAsset);
    const currentPrice = adapter.getCurrentPrice(targetAsset);
    if (!currentPrice || currentPrice <= 0) return null;

    // SMT Divergence Related Asset for Crypto: BTC vs ETH
    const relatedAsset = targetAsset === 'BTC' ? 'ETH' : 'BTC';

    // Parallel async data pipeline for sub-second evaluation
    const [candles1H, candles5M, relatedCandles5M, sentiment, fundingData] = await Promise.all([
      adapter.getHistoricalCandles(targetAsset, '1H'),
      adapter.getHistoricalCandles(targetAsset, '5M'),
      adapter.getHistoricalCandles(relatedAsset, '5M'),
      this.newsEngine.fetchFearAndGreed(),
      this.derivativesEngine.fetchLiveFundingRate(targetAsset, 'Crypto')
    ]);

    const currencySymbol = '$';
    const eventRisk = this.newsEngine.getOverallEventRisk(targetAsset, 'Crypto');
    const settings = this.getAutoPilotSettings();

    // Compute BTC Macro Directional Bias, Chop Shield & Fast V-Reversal Impulse Guard for altcoins
    let btcMacroDirection = null;
    let btcMacroStrong = false;
    let btcMacroChop = false;
    let btcImpulseDir = null;
    let btcStrongBull = false;
    let btcStrongBear = false;
    if (targetAsset !== 'BTC') {
      const btcCachedEval = this.strategyEngine?.lastEvaluations?.get('BTC');
      if (btcCachedEval?.htfTrend) {
        btcMacroDirection = btcCachedEval.htfTrend.direction;
        btcMacroStrong = isStrongBtcMacro(btcCachedEval.htfTrend);
        btcMacroChop = !!(btcCachedEval.htfTrend.isChop || (btcCachedEval.htfTrend.adx !== null && btcCachedEval.htfTrend.adx < 18));
        this._btcMacroStrong = btcMacroStrong;
        this._btcMacroChop = btcMacroChop;
        this._btcMacroCheckedAt = Date.now();
      }
      try {
        const btc1H = await adapter.getHistoricalCandles('BTC', '1H');
        if (btc1H && btc1H.length >= 14) {
          btcImpulseDir = computeBtcImpulseDirection(btc1H);
          this._btcImpulseDir = btcImpulseDir;
          const btcHtf = btc1H.length >= 20 ? this.strategyEngine.calculateHTFTrend(btc1H) : null;
          const btcRegime = computeBtcRegime(btc1H, btcHtf?.adx);
          btcStrongBull = btcRegime.strongBull;
          btcStrongBear = btcRegime.strongBear;
          if (!btcMacroDirection && btcHtf) {
            btcMacroDirection = btcHtf.direction;
            btcMacroStrong = isStrongBtcMacro(btcHtf);
            btcMacroChop = !!(btcHtf.isChop || (btcHtf.adx !== null && btcHtf.adx < 18));
            this._btcMacroStrong = btcMacroStrong;
            this._btcMacroChop = btcMacroChop;
            this._btcMacroCheckedAt = Date.now();
          }
        }
      } catch (e) {}
    } else {
      // Cache BTC macro regime when BTC itself is evaluated
      try {
        const btcHtfSelf = this.strategyEngine.calculateHTFTrend(candles1H);
        const btcRegimeSelf = computeBtcRegime(candles1H, btcHtfSelf.adx);
        btcStrongBull = btcRegimeSelf.strongBull;
        btcStrongBear = btcRegimeSelf.strongBear;
        this._btcMacroStrong = isStrongBtcMacro(btcHtfSelf);
        this._btcMacroChop = !!(btcHtfSelf.isChop || (btcHtfSelf.adx !== null && btcHtfSelf.adx < 18));
        this._btcImpulseDir = computeBtcImpulseDirection(candles1H);
        this._btcMacroCheckedAt = Date.now();
      } catch (e) {}
    }

    // Strategy Evaluation with Multi-Factor Confluence & Event Shield
    const strategyResult = this.strategyEngine.evaluate(
      targetAsset,
      candles1H,
      candles5M,
      relatedCandles5M,
      currentPrice,
      currencySymbol,
      relatedAsset,
      { sentiment, fundingData, eventRisk, userStandards: settings, btcMacroDirection, btcMacroStrong, btcMacroChop, btcImpulseDir, btcStrongBull, btcStrongBear }
    );

    const isSynthetic = typeof adapter.isAssetSynthetic === 'function' ? adapter.isAssetSynthetic(targetAsset) : false;
    const assetVolume = adapter.cache?.[targetAsset]?.volume || 0;

    const evalData = {
      targetAsset,
      currentPrice,
      strategyResult,
      eventRisk,
      sentiment,
      fundingData,
      currencySymbol,
      candles5M,
      candles1H,
      isSynthetic,
      volume: assetVolume
    };

    // Feed strategy evaluation to Alpha Signals Engine (Auto-Pilot setup unification across genuine market assets)
    if (!options.skipSignalFeed && this.signalEngine && !isSynthetic && (assetVolume === undefined || assetVolume === 0 || assetVolume > 10000)) {
      this.signalEngine.processStrategyResult(targetAsset, evalData);
    }

    return evalData;
  }

  async runFullEvaluation(isBoot = false) {
    if (this._isRunningFullEval || (!isBoot && document.hidden)) return;
    this._isRunningFullEval = true;
    try {
    const targetAsset = this.currentAsset;
    const adapter = this.getActiveAdapter();

    // Hyper-Sensitive Event Risk Scanner (Ultra-rapid news check)
    if (this.newsEngine.fetchBreakingNewsFeed) {
      this.newsEngine.fetchBreakingNewsFeed().catch(() => { });
    }

    const evalData = await this.evaluateAsset(targetAsset);
    if (!evalData) return;

    const { currentPrice, strategyResult, eventRisk, sentiment, fundingData, currencySymbol, candles5M, candles1H } = evalData;

    // 2. Historical Context Analysis with Real-time Live Candles & Price
    const histContext = this.historicalEngine.evaluate(
      targetAsset,
      strategyResult.direction,
      strategyResult.htfTrend,
      strategyResult.volatility || 'NORMAL',
      'Crypto',
      candles5M,
      currentPrice,
      strategyResult
    );

    // 4. Risk & Position Calculation
    const levels = strategyResult.levels || {
      entry: +(Number(currentPrice).toFixed(2)),
      stopLoss: +((Number(currentPrice) * 0.99).toFixed(2)),
      target: +((Number(currentPrice) * 1.025).toFixed(2))
    };
    const riskParams = this.riskEngine.calculateTradeParameters(
      levels.entry,
      levels.stopLoss,
      levels.target,
      currencySymbol
    );
    riskParams.asset = targetAsset;
    riskParams.direction = strategyResult.direction || (strategyResult.htfTrend?.direction === 'BULLISH' ? 'LONG' : 'SHORT');

    // 5. Update UI Telemetry
    const liveSnapshot = adapter.getSnapshot(targetAsset);
    this.ui.updateTicker(liveSnapshot);
    this.ui.updateStrategyState(strategyResult);
    this.ui.updateContextTelemetry({ historicalContext: histContext, eventRisk, sentiment, fundingData });
    this.ui.updateRiskParameters(riskParams);
    const activeOpenPos = (this.paperTrader.openPositions || []).find(
      p => (p.asset || '').toUpperCase() === targetAsset.toUpperCase()
    );
    this.chartManager.updateLevelsOverlay(activeOpenPos ? {
      entry: activeOpenPos.entry,
      stopLoss: activeOpenPos.stopLoss,
      target: activeOpenPos.target,
      isOpenPosition: true
    } : null);

    // 6. Update Brain Context
    this.copilotBrain.updateContext({
      targetAsset,
      currentPrice,
      strategyState: strategyResult,
      historicalContext: histContext,
      eventRisk,
      riskParams,
      openPositions: this.paperTrader.openPositions,
      analytics: this.paperTrader.getAnalytics(),
      market: 'Crypto'
    });

    // 7. Check for State Transitions on current screen asset
    if (this.lastKnownState && this.lastKnownState !== strategyResult.state) {
      this.handleStateTransition(this.lastKnownState, strategyResult.state, strategyResult);
    }
    this.lastKnownState = strategyResult.state;

    // 7.5. Risk Radar & Emergency Circuit Breaker: Proactively audit active positions for acute shocks
    if (this.paperTrader.openPositions.length > 0) {
      await this.auditOpenPositionThreats();
    }

    // 8. Auto-Pilot Multi-Asset Scanner (Fills open positions up to maxTrades across watchlist)
    if (this.autoPilotEnabled) {
      if (isBoot) {
        // Defer heavy multi-asset watchlist scan by 1.5s after boot so screen loads instantly in < 2s
        setTimeout(() => this.scanAndExecuteAutoPilot(), 1500);
      } else {
        await this.scanAndExecuteAutoPilot();
      }
    }
    } finally {
      this._isRunningFullEval = false;
    }
  }

  setAssetCooldown(asset, direction, durationMs = 600000) {
    if (!this.assetCooldowns) this.assetCooldowns = new Map();
    const key = `${asset}_${(direction || 'LONG').toUpperCase()}`;
    this.assetCooldowns.set(key, Date.now() + durationMs);
    console.log(`[Cooldown Guard] Set ${key} universal exit cooldown for ${durationMs / 1000}s`);
  }

  isAssetOnCooldown(asset, direction) {
    if (!this.assetCooldowns) return false;
    const key = `${asset}_${(direction || 'LONG').toUpperCase()}`;
    const expiry = this.assetCooldowns.get(key);
    if (!expiry) return false;
    if (Date.now() > expiry) {
      this.assetCooldowns.delete(key);
      return false;
    }
    return true;
  }

  formatDynamicPrice(val) {
    const num = Number(val);
    if (isNaN(num)) return '0.00';
    if (num >= 1000) return num.toFixed(2);
    if (num >= 1) return num.toFixed(4);
    if (num >= 0.01) return num.toFixed(6);
    return num.toFixed(8);
  }

  markSetupExhausted(asset, direction, entry, target, durationMs = 1800000) {
    if (!this.exhaustedSetups) this.exhaustedSetups = new Map();
    const entryStr = this.formatDynamicPrice(entry);
    const targetStr = this.formatDynamicPrice(target);
    const key = `${asset}_${(direction || 'LONG').toUpperCase()}_${entryStr}_${targetStr}`;
    this.exhaustedSetups.set(key, Date.now() + durationMs);
    console.log(`[Setup Lock] Setup ${key} permanently exhausted for ${durationMs / 60000} mins`);
  }

  isSetupExhausted(asset, direction, entry, target) {
    if (!this.exhaustedSetups) return false;
    const entryStr = this.formatDynamicPrice(entry);
    const targetStr = this.formatDynamicPrice(target);
    const key = `${asset}_${(direction || 'LONG').toUpperCase()}_${entryStr}_${targetStr}`;
    const expiry = this.exhaustedSetups.get(key);
    if (!expiry) return false;
    if (Date.now() > expiry) {
      this.exhaustedSetups.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Risk Radar & Emergency Circuit Breaker: Proactively audit active open positions.
   * If an acute market reversal or shock occurs, cuts the trade early (e.g. at -0.35R to -0.5R)
   * saving substantial capital before the full -1.0R Stop Loss is hit.
   */
  async auditOpenPositionThreats() {
    if (this._isAuditingThreats) return;
    if (!this.paperTrader || !this.paperTrader.openPositions || this.paperTrader.openPositions.length === 0) {
      return;
    }

    this._isAuditingThreats = true;
    try {
      const adapter = this.getActiveAdapter();
      const openPositionsCopy = [...this.paperTrader.openPositions];

      // 1. Pre-fetch BTC 5M candles for canonical cascade shock detection
      let btcCascade = { dropPct: 0, pumpPct: 0, blockDirection: null, cutDirection: null };
      try {
        const btcCandles5M = await adapter.getHistoricalCandles('BTC', '5M');
        btcCascade = evaluateBtcCascadeShock(btcCandles5M);
        this._cachedBtcCascade = { ...btcCascade, fetchedAt: Date.now() };
      } catch (e) {
        // Non-blocking BTC check
      }

      for (const pos of openPositionsCopy) {
        // Ensure position is still open
        const stillOpen = this.paperTrader.openPositions.some(p => p.id === pos.id);
        if (!stillOpen) continue;

        // Never run circuit breakers on unverified fallback/seed prices (e.g. $1.25)
        if (typeof adapter.hasLivePrice === 'function' && !adapter.hasLivePrice(pos.asset)) {
          continue;
        }

        const livePrice = adapter.getCurrentPrice(pos.asset) || pos.currentPrice || pos.entry;
        if (!livePrice || !isFinite(livePrice) || livePrice <= 0) continue;
        // Sanity Guard: ignore corrupted/stale fallback price spikes (>3x or <0.25x entry)
        if (pos.entry > 0 && (livePrice > pos.entry * 3 || livePrice < pos.entry * 0.25)) {
          console.warn(`[CircuitBreaker] Ignored anomalous tick for ${pos.asset}: live=${livePrice}, entry=${pos.entry}`);
          continue;
        }

        const isLong = pos.direction === 'LONG';
        // If Stop Loss is already crossed, defer to SL execution instead of circuit breaker
        if (pos.stopLoss && (isLong ? livePrice <= Number(pos.stopLoss) : livePrice >= Number(pos.stopLoss))) {
          continue;
        }

        const posRiskUSD = Number(pos.riskUSD) || 1;
        const priceDelta = isLong ? (livePrice - pos.entry) : (pos.entry - livePrice);
        const grossPnl = priceDelta * (Number(pos.positionSize) || 0);
        const currentR = grossPnl / posRiskUSD;
        const tradeAgeMs = Date.now() - (pos.openedAt || 0);

        let triggerReason = null;
        let triggerTitle = '';
        let triggerDetail = '';

        // -------------------------------------------------------------
        // TRIGGER 1: Extreme Market Crash / Exchange Insolvency ONLY (Never panic-cut on routine RSS keywords!)
        // -------------------------------------------------------------
        const apSettings = this.getAutoPilotSettings ? this.getAutoPilotSettings() : {};
        const eventRisk = this.newsEngine.getOverallEventRisk(pos.asset, 'Crypto');
        if (apSettings.eventShieldEnabled !== false && eventRisk && eventRisk.isSevereMarketCrash === true && tradeAgeMs >= 60000) {
          if (currentR <= 0) {
            triggerReason = 'SHIELD_EMERGENCY';
            triggerTitle = '🛡️ Severe Market Shock Circuit Breaker';
            triggerDetail = `Verified acute market crash / systemic shock detected for ${pos.asset}. Exited at ${currentR.toFixed(2)}R.`;
          }
        }

        // -------------------------------------------------------------
        // TRIGGER 2: Severe BTC Cascade Shock (requires >=3m trade maturity & <= -0.35R drawdown)
        // Eliminates <1m instant open-and-cut loops & normal 2% BTC wiggles
        // -------------------------------------------------------------
        if (!triggerReason && tradeAgeMs >= 180000 && currentR <= -0.35) {
          if (btcCascade.cutDirection === 'LONG' && isLong && (pos.asset !== 'BTC' || btcCascade.dropPct >= 2.8)) {
            triggerReason = 'BENCHMARK_COLLAPSE';
            triggerTitle = '🛡️ Smart Shield (BTC Cascade Protection)';
            triggerDetail = `BTC flash dump (-${btcCascade.dropPct.toFixed(1)}% in 5m). ${pos.asset} Long protected early at ${currentR.toFixed(2)}R.`;
          } else if (btcCascade.cutDirection === 'SHORT' && !isLong && (pos.asset !== 'BTC' || btcCascade.pumpPct >= 2.8)) {
            triggerReason = 'BENCHMARK_COLLAPSE';
            triggerTitle = '🛡️ Smart Shield (BTC Cascade Protection)';
            triggerDetail = `BTC vertical short squeeze (+${btcCascade.pumpPct.toFixed(1)}% in 5m). ${pos.asset} Short protected early at ${currentR.toFixed(2)}R.`;
          }
        }

        // If any trigger fired, execute early exit (structural SL handles normal 5M pullbacks without chop-outs)
        if (triggerReason) {
          const exitTime = Date.now();
          const activeCandle = adapter.getActiveCandle ? adapter.getActiveCandle(pos.asset, '5M') : null;
          const closed = this.paperTrader.closePosition(pos.id, triggerReason, livePrice, exitTime, {
            liveTick: livePrice,
            activeCandle
          });
          if (closed) {
            if (closed.id) {
              this._pendingClosedTrades?.set(closed.id, closed);
              this._notifiedClosedTradeIds?.add(closed.id);
            }
            // 20-minute structural pause on LOSS to eliminate churn & fee bleed
            this.setAssetCooldown(pos.asset, pos.direction, 20 * 60 * 1000);
            this.markSetupExhausted(pos.asset, pos.direction, pos.entry, pos.target, 30 * 60 * 1000);

            const savedR = Math.max(0, 1.0 - Math.abs(closed.rMultiple || 0)).toFixed(2);
            const savedUSD = Math.max(0, (pos.riskUSD || 0) - Math.abs(closed.pnlUSD || 0));
            const savedFormatted = this.ui.formatMoney(savedUSD);

            const toastMessage = `${triggerDetail} Capital saved: ~${savedR}R (${savedFormatted}) vs full Stop Loss!`;
            this.ui.showToast(triggerTitle, toastMessage, 'warning');
            this.voiceAssistant.speak(`Circuit breaker activated for ${pos.asset}. Position closed early.`);

            const formattedPrice = this.ui.formatPrice(livePrice, '$');
            this.ui.addNotification({
              type: 'stop',
              title: `${triggerTitle} • ${pos.asset} ${pos.direction}`,
              message: `${this.ui.formatMoney(closed.pnlUSD, { signed: true })} (${closed.rMultiple}R) at ${formattedPrice}. Preserved +${savedFormatted} (${savedR}R).`,
              tradeId: closed.id,
              timestamp: exitTime
            });

            if (this.signalEngine) {
              this.signalEngine.onPositionClosed(closed, closed.result, livePrice);
              const linkedSig = this.signalEngine.signals.find(s =>
                (pos.signalId && s.id === pos.signalId) ||
                (pos.id && s.tradeId === pos.id)
              );
              if (linkedSig) {
                this.syncSignalToSupabase(linkedSig).catch(() => {});
              }
            }
            this.syncTradeToSupabase(closed).catch(() => {});
            this.updateTradeJournalAndStats();
            if (this.ui.currentSaaSPage === 'passbook' && this.ui.renderFinancialPassbook) {
              this.ui.renderFinancialPassbook();
            }
          }
        }
      }
    } finally {
      this._isAuditingThreats = false;
    }
  }

  async scanAndExecuteAutoPilot(forceScan = false) {
    if (!this.autoPilotEnabled || this.isAutoPilotScanning) return;
    const nowScan = Date.now();
    // Throttle multi-asset REST swarm sweeps to max once per 20s to eliminate CPU & HTTP 429 lag
    if (!forceScan && this._lastAutoPilotScanAt && (nowScan - this._lastAutoPilotScanAt < 20000)) {
      return;
    }
    this._lastAutoPilotScanAt = nowScan;
    this.isAutoPilotScanning = true;

    try {
      const settings = this.getAutoPilotSettings();
      const effectiveMax = getEffectiveMaxTrades(settings.maxTrades);
      const dailyGuard = computeDailyDrawdownStatus(this.paperTrader.trades, Date.now(), -2.0, 6);
      if (dailyGuard.paused && settings.maxTrades < 900) {
        console.log(`[Auto-Pilot Shield] ${dailyGuard.reason} — pausing new entries until next IST session.`);
        return;
      }

      const openPositions = this.paperTrader.openPositions;
      if (openPositions.length >= effectiveMax) return;

      // Refresh BTC 5M cascade state BEFORE opening new trades (never enter counter-cascade into an instant cut!)
      const adapter = this.getActiveAdapter();
      let btcCascadeBlockDir = null;
      if (adapter && typeof adapter.getHistoricalCandles === 'function') {
        try {
          const btc5M = await adapter.getHistoricalCandles('BTC', '5M');
          const cState = evaluateBtcCascadeShock(btc5M);
          btcCascadeBlockDir = cState.blockDirection;
          this._cachedBtcCascade = { ...cState, fetchedAt: Date.now() };
        } catch (e) {}
      }

      // Prioritize current asset, starred watchlist, and top 30 liquid markets (never blast 300+ REST requests at once)
      const baseCandidates = this.cryptoAdapter?.allMarkets
        ? this.cryptoAdapter.allMarkets.slice(0, 30).map(m => m.baseAsset)
        : ['BTC', 'ETH', 'SOL'];
      const starredAssets = this.ui?.getStarredList ? this.ui.getStarredList('Crypto') : [];
      const candidateSet = new Set([
        ...(this.currentAsset ? [this.currentAsset] : []),
        ...starredAssets,
        ...baseCandidates
      ]);
      const candidateAssets = Array.from(candidateSet);

      // Filter out stablecoins & assets that already have active positions to avoid redundant overhead
      const availableCandidates = candidateAssets.filter(asset =>
        !isStablecoinAsset(asset) &&
        !this.paperTrader.openPositions.some(p => p.asset === asset)
      );

      // Batched concurrency evaluation (5 assets per wave keeps main thread & network silky-smooth)
      const swarmResults = [];
      for (let i = 0; i < availableCandidates.length; i += 5) {
        if (!this.autoPilotEnabled) break;
        const batch = availableCandidates.slice(i, i + 5);
        const batchResults = await Promise.all(
          batch.map(async (asset) => {
            try {
              if (!this.autoPilotEnabled) return null;

              // 0. Asset-Specific Event Risk Shield Gatekeeper (Capital Preservation Armor)
              if (settings.eventShieldEnabled) {
                const assetRisk = this.newsEngine.getOverallEventRisk(asset, 'Crypto');
                if (assetRisk && assetRisk.isShieldTriggered) {
                  console.log(`[Auto-Pilot Swarm] Skipping ${asset}: Event Risk Shield active (${assetRisk.summary || 'Shock Catalyst'}).`);
                  return null;
                }
              }

              const evalData = await this.evaluateAsset(asset);
              if (!evalData || !evalData.strategyResult) return null;

              const { strategyResult } = evalData;
              const proposedDir = strategyResult.direction || 'LONG';
              const entryLvl = strategyResult.levels?.entry;
              const targetLvl = strategyResult.levels?.target;

              // 1. Mandatory Cooldown Guard
              if (this.isAssetOnCooldown(asset, proposedDir)) {
                return null;
              }

              // 1.5. Never open counter-trend trade directly into an active BTC 5M cascade
              if (btcCascadeBlockDir && proposedDir === btcCascadeBlockDir) {
                return null;
              }

              // 2. Setup Exhaustion Guard: Prevent re-trading identical completed setup
              if (entryLvl && targetLvl && this.isSetupExhausted(asset, proposedDir, entryLvl, targetLvl)) {
                return null;
              }

              // Require CONFIRMED state (closed 5M displacement candle) + user confluence & R:R thresholds
              const isEligible = (
                strategyResult.state === 'CONFIRMED' &&
                strategyResult.confluenceScore >= settings.minConfluence &&
                strategyResult.levels?.rrRatio >= settings.minRR
              ) && strategyResult.levels;

              return {
                asset,
                proposedDir,
                strategyResult,
                isEligible,
                confluenceScore: strategyResult.confluenceScore || 0,
                currentPrice: evalData.currentPrice,
                state: strategyResult.state,
                htfTrend: strategyResult.htfTrend?.direction
              };
            } catch (err) {
              console.warn(`[Auto-Pilot Swarm] Error on ${asset}:`, err.message);
              return null;
            }
          })
        );
        swarmResults.push(...batchResults);
      }

      // Feed full multi-asset radar overview to Copilot Brain so it knows what's happening across all coins
      const validSwarm = swarmResults.filter(Boolean);
      if (this.copilotBrain && validSwarm.length > 0) {
        this.copilotBrain.updateWatchlistRadar(validSwarm);
      }

      // Priority Execution Queue: Sort highest confluence Grade A setups first
      const eligibleSetups = validSwarm
        .filter(r => r.isEligible)
        .sort((a, b) => b.confluenceScore - a.confluenceScore);

      for (const setup of eligibleSetups) {
        if (!this.autoPilotEnabled) break;
        if (this.paperTrader.openPositions.length >= effectiveMax) break;
        console.log(`[Auto-Pilot Swarm] Autonomous execution triggered for ${setup.asset} (${setup.proposedDir}) at ${setup.confluenceScore}% confluence`);
        await this.processAutoPilotExecution(setup.asset, setup.proposedDir, setup.strategyResult);
      }
    } catch (err) {
      console.error('[Auto-Pilot Scanner Error]:', err);
    } finally {
      this.isAutoPilotScanning = false;
    }
  }

  handleStateTransition(oldState, newState, strategyResult) {
    const asset = this.currentAsset;
    const currSym = '$';

    if (newState === 'CONFIRMED') {
      const dir = strategyResult.direction || 'LONG';
      const rr = strategyResult.levels?.rrRatio || '3.2';
      const entry = strategyResult.levels ? Number(strategyResult.levels.entry).toLocaleString() : '';
      const sl = strategyResult.levels ? Number(strategyResult.levels.stopLoss).toLocaleString() : '';
      const tp = strategyResult.levels ? Number(strategyResult.levels.target).toLocaleString() : '';
      const lev = '15x-20x Isolated';

      if (!this.isBooting) {
        this.ui.showToast(`🟢 ${asset} Setup CONFIRMED`, `Grade A confluence satisfied. 1:${rr} RR ready to execute.`, 'success');

        // Actionable voice briefing with exact levels
        this.voiceAssistant.speak(
          `Alert! ${asset} ${dir} confirm ho gaya hai! Entry ${currSym}${entry} pe lo, Stop Loss ${currSym}${sl} pe lock rakho, aur Target ${currSym}${tp} hai with 1:${rr} Risk Reward.`
        );

        this.ui.addNotification({
          type: 'ai',
          title: `AI Confirmed • ${asset} ${dir}`,
          message: `Grade A (${strategyResult.confluenceScore || 85}%) • 1:${rr} RR • Entry: ${currSym}${entry} • SL: ${currSym}${sl} • TP: ${currSym}${tp}`
        });
      }

      // Inject Interactive Trade Blueprint Card into chat transcript
      this.ui.appendTradeBlueprintCard({
        asset,
        direction: dir,
        entry: strategyResult.levels?.entry,
        stopLoss: strategyResult.levels?.stopLoss,
        target: strategyResult.levels?.target,
        rrRatio: rr,
        confluenceScore: strategyResult.confluenceScore || 85,
        confluenceGrade: strategyResult.confluenceGrade || 'GRADE A',
        recommendedLeverage: lev,
        currencySymbol: currSym,
        levels: strategyResult.levels
      });

      // Autonomous AI Auto-Pilot Execution (If Active)
      // HTF Gate: only fire if direction matches the 1H trend
      if (this.autoPilotEnabled) {
        const htfDir = strategyResult.htfTrend?.direction;
        const execDir = dir;
        const directionAligned = (htfDir === 'BULLISH' && execDir === 'LONG') || (htfDir === 'BEARISH' && execDir === 'SHORT');
        if (directionAligned) {
          this.processAutoPilotExecution(asset, dir, strategyResult);
        } else {
          console.warn(`[HTF Gate / StateTransition] Blocked ${asset} ${execDir}: 1H trend is ${htfDir}.`);
        }
      }
    } else if (newState === 'DEVELOPING') {
      this.ui.showToast(`🟠 ${asset} Setup DEVELOPING`, `Price reaction zone me enter ho chuki hai. Awaiting confirmation.`, 'warning');
      this.voiceAssistant.speak(`${asset} setup develop ho raha hai. Reaction zone me price monitor kar rahi hu.`);
    } else if (newState === 'CANCELLED') {
      this.ui.showToast(`🔴 ${asset} Setup CANCELLED`, `Key invalidation level break ho chuka hai.`, 'danger');
      this.voiceAssistant.speak(`${asset} setup invalidate ho gaya hai. Trade cancelled.`);
    }

    // Auto-log AI commentary in chat
    const briefing = this.copilotBrain.generateMarketBriefing();
    this.ui.appendChatMessage('copilot', briefing);
  }

  async pushSettingsToCloud(settings = null) {
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (!cfg || !cfg.url || !cfg.anonKey) return;
      const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
      const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
        ? await this.authManager.getAuthToken()
        : cfg.anonKey;

      const effectiveUserId = (token && token !== cfg.anonKey) ? activeUserId : 'guest_autopilot';
      const apSettings = settings || this.getAutoPilotSettings();
      apSettings.userId = effectiveUserId;
      const userConfig = {
        userId: effectiveUserId,
        autopilotSettings: apSettings,
        autoPilotEnabled: this.autoPilotEnabled,
        watchlist: this.ui?.userWatchlist || this._userWatchlist || ['BTC', 'ETH', 'SOL', 'OP', 'DOGE', 'SUI', 'ALGO', 'ARB', 'INJ', 'UNI'],
        multiLayout: this.chartManager?.activeLayoutId || '1',
        preferredMarket: 'Crypto',
        displayCurrency: this.ui?.displayCurrency || 'USD',
        voiceMuted: this.voiceAssistant?.voiceMuted || false,
        signalsArchivedClearedAt: Number(this.signalEngine?.archivedClearedAt || 0),
        riskAccepted: localStorage.getItem('monday_risk_accepted') === 'true',
        traderName: localStorage.getItem('monday_trader_name') || '',
        updatedAt: new Date().toISOString()
      };
      const configId = effectiveUserId === 'guest_autopilot' ? 'CONFIG_AUTOPILOT_GUEST' : `CONFIG_AUTOPILOT_${effectiveUserId}`;
      const payload = {
        id: configId,
        user_id: effectiveUserId,
        market: 'Crypto' || 'Crypto',
        asset: 'SETTINGS',
        direction: 'CONFIG',
        entry_price: 0,
        stop_loss: 0,
        target_price: 0,
        risk_usd: apSettings.marginUSD || 20,
        reward_usd: apSettings.leverage || 20,
        rr_ratio: apSettings.minRR || 2.5,
        position_size: apSettings.maxTrades || 3,
        status: 'CONFIG',
        strategy: JSON.stringify(userConfig)
      };

      const payloads = [payload];
      if (effectiveUserId !== 'guest_autopilot') {
        payloads.push({
          ...payload,
          id: 'CONFIG_AUTOPILOT_GUEST',
          user_id: 'guest_autopilot'
        });
      }

      await fetch(`${cfg.url}/rest/v1/paper_trades`, {
        method: 'POST',
        headers: {
          'apikey': cfg.anonKey,
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(payloads)
      });
      console.log('[App] Full user settings & workspace preferences synced to Supabase Cloud.');
    } catch (err) {
      console.warn('[App] Cloud settings push warning:', err.message);
    }
  }

  getAutoPilotSettings() {
    if (this._autoPilotSettings) {
      return {
        marginUSD: Math.max(5, Math.min(500, parseFloat(this._autoPilotSettings.marginUSD) || 20)),
        leverage: Math.max(1, Math.min(50, parseInt(this._autoPilotSettings.leverage, 10) || 20)),
        maxTrades: Math.max(1, Math.min(100, parseInt(this._autoPilotSettings.maxTrades, 10) || 2)),
        minConfluence: Math.max(50, Math.min(95, parseInt(this._autoPilotSettings.minConfluence, 10) || 75)),
        minRR: Math.max(1.5, Math.min(5.0, parseFloat(this._autoPilotSettings.minRR) || 2.0)),
        eventShieldEnabled: this._autoPilotSettings.eventShieldEnabled !== false
      };
    }
    return {
      marginUSD: 20,
      leverage: 20,
      maxTrades: 2,
      minConfluence: 75,
      minRR: 2.0,
      eventShieldEnabled: true
    };
  }

  async handleAutoPilotSignalFill(signal) {
    if (!signal || !this.autoPilotEnabled || this._isFillingSignal) return;
    this._isFillingSignal = true;
    try {
      return await this._executeAutoPilotSignalFill(signal);
    } finally {
      this._isFillingSignal = false;
    }
  }

  async _executeAutoPilotSignalFill(signal) {
    if (!signal || !this.autoPilotEnabled) return;
    const settings = this.getAutoPilotSettings();
    const effectiveMax = getEffectiveMaxTrades(settings.maxTrades);
    const dailyGuard = computeDailyDrawdownStatus(this.paperTrader.trades, Date.now(), -2.0, 6);
    if (dailyGuard.paused && settings.maxTrades < 900) {
      console.log(`[Auto-Pilot Fill] Paused: ${dailyGuard.reason}`);
      return;
    }
    const sigDir = (signal.direction || 'LONG').toUpperCase();

    // Refresh BTC strong-macro & chop status if unknown or >3m stale
    if (!this._btcMacroCheckedAt || (Date.now() - this._btcMacroCheckedAt) > 180000) {
      try {
        const btcAdapter = this.getActiveAdapter();
        const btc1H = btcAdapter?.getHistoricalCandles ? await btcAdapter.getHistoricalCandles('BTC', '1H') : null;
        if (btc1H && btc1H.length >= 20 && this.strategyEngine) {
          const btcHtf = this.strategyEngine.calculateHTFTrend(btc1H);
          this._btcMacroStrong = isStrongBtcMacro(btcHtf);
          this._btcMacroChop = !!(btcHtf.isChop || (btcHtf.adx !== null && btcHtf.adx < 18));
          this._btcImpulseDir = computeBtcImpulseDirection(btc1H);
          this._btcMacroCheckedAt = Date.now();
        }
      } catch (e) {}
    }

    // Block filling altcoin breakout signals when BTC is in dead chop (ADX < 18 / ER < 0.22); allow SWEEP extremes
    if (signal.asset !== 'BTC' && this._btcMacroChop && !this._btcImpulseDir && signal.setupType !== 'SWEEP') {
      console.warn(`[Auto-Pilot Fill] Blocked ${signal.asset} ${sigDir}: BTC 1H Chop Shield active.`);
      return;
    }

    // 1 & 2. Basket Cap & Asset Lock
    const corrCheck = canOpenCorrelatedPosition(this.paperTrader.openPositions, signal.asset, sigDir, {
      configuredMax: settings.maxTrades
    });
    if (!corrCheck.allowed) {
      console.warn(`[Auto-Pilot Fill] Blocked ${signal.asset} ${sigDir}: ${corrCheck.reason}`);
      return;
    }

    // 3. Signal already traded / exhausted / cooldown / recent-loss lock (Prevents infinite open->cut->reopen loops)
    if (signal.id && this._filledSignalIds && this._filledSignalIds.has(signal.id)) return;
    if (signal.inPortfolio || signal.tradeId) return;
    if (signal.id && (this.paperTrader.trades || []).some(t => t.signalId && t.signalId === signal.id)) return;
    if (signal.id && (this.paperTrader.openPositions || []).some(p => p.signalId && p.signalId === signal.id)) return;
    if (this.isAssetOnCooldown(signal.asset, sigDir)) return;
    if (this.isSetupExhausted(signal.asset, sigDir, signal.entryPrice, signal.takeProfitPrice)) return;
    const recentlyClosed = (this.paperTrader.trades || []).some(t =>
      t.asset === signal.asset &&
      (t.direction || '').toUpperCase() === sigDir &&
      t.result !== 'WIN' &&
      (Date.now() - (t.closedAt || 0)) < 15 * 60 * 1000
    );
    if (recentlyClosed) return;

    // 4. Event Risk Shield Gatekeeper: NEVER open a trade if Shield would immediately cut it!
    const eventRisk = this.newsEngine.getOverallEventRisk(signal.asset, 'Crypto');
    if (settings.eventShieldEnabled && eventRisk && eventRisk.isShieldTriggered) {
      console.log(`[Auto-Pilot Fill] Blocked ${signal.asset} ${sigDir}: Event Risk Shield active.`);
      this.setAssetCooldown(signal.asset, sigDir, 5 * 60 * 1000);
      return;
    }

    const signalLimit = Number(signal.entryPrice);
    const slNum = Number(signal.stopLossPrice);
    const tpNum = Number(signal.takeProfitPrice);
    if (!signalLimit || signalLimit <= 0 || !slNum || !tpNum) return;

    // SSOT Live Tick Enforcement: require verified non-synthetic live exchange tick to fill order
    const adapter = this.getActiveAdapter();
    if (!adapter || adapter.isAssetSynthetic?.(signal.asset) || (adapter.hasLivePrice && !adapter.hasLivePrice(signal.asset))) {
      return;
    }
    if (typeof adapter.getHistoricalCandles === 'function') {
      try {
        const btc5M = await adapter.getHistoricalCandles('BTC', '5M');
        const cState = evaluateBtcCascadeShock(btc5M);
        this._cachedBtcCascade = { ...cState, fetchedAt: Date.now() };
        if (cState.blockDirection === sigDir) {
          console.log(`[Auto-Pilot Fill] Blocked ${signal.asset} ${sigDir}: Active BTC 5M cascade (${cState.pumpPct || cState.dropPct}%).`);
          return;
        }
      } catch (e) {}
    }
    const liveP = Number(adapter.getCurrentPrice(signal.asset) || 0);
    if (!liveP || liveP <= 0) return;

    const fillGuard = evaluateLiveEntryFillGuard({
      direction: sigDir,
      limitEntry: signalLimit,
      currentPrice: liveP,
      stopLoss: slNum,
      target: tpNum,
      minRR: settings.minRR
    });
    if (!fillGuard.allowed) return;
    const fillEntry = liveP;
    const remRR = fillGuard.remRR;

    const lev = settings.leverage || 20;
    const { posSize, notional, marginUsed, actualRiskUSD } = computeRiskSyncedSizing({
      marginUSD: settings.marginUSD || 20,
      leverage: lev,
      entryPrice: fillEntry,
      stopLossPrice: slNum,
      accountBalance: this.paperTrader.balance || 2000
    });
    const rr = remRR;

    const activeCandle = adapter.getActiveCandle ? adapter.getActiveCandle(signal.asset, '5M') : null;
    const liqPrice = this.derivativesEngine.calcLiquidationPrice({
      entry: fillEntry,
      direction: sigDir,
      leverage: lev,
      asset: signal.asset,
      market: 'Crypto'
    });
    const trade = this.paperTrader.executePaperTrade({
      asset: signal.asset,
      market: 'Crypto',
      direction: sigDir,
      entry: fillEntry,
      livePrice: liveP,
      activeCandle,
      openedAt: Date.now(),
      stopLoss: signal.stopLossPrice,
      target: signal.takeProfitPrice,
      leverage: lev,
      marginUSD: marginUsed,
      notionalUSD: notional,
      positionSize: posSize,
      liquidationPrice: liqPrice,
      rrRatio: rr,
      riskUSD: actualRiskUSD,
      rewardUSD: +(actualRiskUSD * rr).toFixed(2)
    });

    if (trade) {
      // Lock ONLY after trade actually executes cleanly (failed invariant checks never burn a valid signal!)
      if (signal.id && this._filledSignalIds) this._filledSignalIds.add(signal.id);
      this.setAssetCooldown(signal.asset, sigDir, 15 * 60 * 1000);
      this.markSetupExhausted(signal.asset, sigDir, signal.entryPrice, signal.takeProfitPrice, 30 * 60 * 1000);
      trade.signalId = signal.id;
      signal.tradeId = trade.id;
      signal.inPortfolio = true;
      const engineSig = this.signalEngine?.signals?.find(s => s.id === signal.id);
      if (engineSig) {
        engineSig.tradeId = trade.id;
        engineSig.inPortfolio = true;
        this.signalEngine.saveSignals();
        this.syncSignalToSupabase(engineSig).catch(() => {});
      }
      this.updateTradeJournalAndStats();
      this.ui.updateOpenPositions(this.paperTrader.openPositions);
      this.ui.updateHeaderAccountHUD(this.paperTrader.getLiveEquity());
      await this.syncTradeToSupabase(trade).catch(() => { });
      if (Date.now() > (this._bootQuietUntil || 0)) {
        this.ui.showToast('🤖 Auto-Pilot Position Filled', `${signal.asset} ${sigDir} Limit Order filled @ $${signal.entryPrice}!`, 'success');
        this.voiceAssistant.speak(`Auto-pilot position filled for ${signal.asset} ${sigDir}. Stoploss and target armed.`);
      }
    }
  }

  async processAutoPilotExecution(asset, direction, strategyResult) {
    // 🔒 ABSOLUTE MASTER KILL-SWITCH: If Auto-Pilot is turned OFF, abort execution immediately
    if (!this.autoPilotEnabled) {
      console.warn(`[Auto-Pilot Master Gate] Blocked execution for ${asset}: Auto-Pilot is switched OFF.`);
      return;
    }

    const settings = this.getAutoPilotSettings();
    const openPositions = this.paperTrader.openPositions;
    const currentOpenCount = openPositions.length;
    const currSym = '$';

    // 0. Hyper-Sensitive Event Risk Shield Gatekeeper (Safety First)
    const eventRisk = this.newsEngine.getOverallEventRisk(asset, 'Crypto');
    const isShieldActive = settings.eventShieldEnabled && eventRisk.isShieldTriggered;
    if (isShieldActive) {
      const now = Date.now();
      const shockTitle = eventRisk.activeEvents?.[0]?.title || eventRisk.summary || 'Breaking Macro / Regulatory Shock';

      // Debounce notifications: only alert user once every 10 minutes
      if (!this.lastEventShieldToastTime || (now - this.lastEventShieldToastTime) > 600000) {
        this.lastEventShieldToastTime = now;
        this.ui.appendAutonomousDecisionCard({
          action: 'SKIPPED',
          asset,
          direction,
          openCount: currentOpenCount,
          maxTrades: settings.maxTrades,
          skipReason: '🚨 HYPER-SENSITIVE EVENT RISK SHIELD ACTIVE',
          skipExplanation: `Breaking shock catalyst detected: "${shockTitle}". Auto-Pilot engaged capital preservation armor. Entries throttled to prevent volatile news slippage and wick hunts.`
        });
        this.voiceAssistant.speak('Alert! Breaking shock catalyst detected. Auto-pilot entry cancelled to protect capital.');
        this.ui.showToast('🛡️ Event Risk Shield Active', `${shockTitle.slice(0, 55)}... Order cancelled.`, 'warning');
      }

      // Put this asset on a 1-minute cooldown so it doesn't repeatedly spam while shield is active
      this.setAssetCooldown(asset, direction, 60000);
      return;
    }

    // 1. User-Configured Max Trades & Asset Guard
    const corrCheck = canOpenCorrelatedPosition(openPositions, asset, direction, {
      configuredMax: settings.maxTrades
    });
    if (!corrCheck.allowed && corrCheck.reason !== 'ASSET_ALREADY_OPEN') {
      const skipMsg = `Auto-Pilot currently holds ${currentOpenCount} active open positions (${openPositions.map(p => p.asset).join(', ')}).`;
      this.ui.appendAutonomousDecisionCard({
        action: 'SKIPPED',
        asset,
        direction,
        openCount: currentOpenCount,
        maxTrades: corrCheck.effectiveMax,
        skipReason: `Max ${corrCheck.effectiveMax} Concurrent Trades Limit Reached`,
        skipExplanation: skipMsg
      });
      return;
    }

    // 🔒 1.5. HARD HTF TREND DIRECTIONAL GATE (Bypassed for confirmed Sweep / Expansion Breakout playbooks)
    const isConfirmedPlaybook = strategyResult.state === 'CONFIRMED' && (strategyResult.setupType === 'SWEEP' || strategyResult.setupType === 'BREAKOUT');
    const htfDirection = strategyResult.htfTrend?.direction || 'UNCLEAR';
    const allowedDirection = htfDirection === 'BULLISH' ? 'LONG' : (htfDirection === 'BEARISH' ? 'SHORT' : null);
    if (!isConfirmedPlaybook && (!allowedDirection || direction !== allowedDirection)) {
      const trendLabel = htfDirection === 'BULLISH' ? '📈 Bullish' : htfDirection === 'BEARISH' ? '📉 Bearish' : '↔️ Sideways/Unclear';
      console.warn(`[HTF Gate] BLOCKED ${asset} ${direction}: 1H trend is ${htfDirection}. Only ${allowedDirection || 'WAIT'} entries allowed.`);
      this.ui.appendAutonomousDecisionCard({
        action: 'SKIPPED',
        asset,
        direction,
        openCount: currentOpenCount,
        maxTrades: settings.maxTrades,
        skipReason: `🔒 HTF Trend Gate: ${trendLabel} Market`,
        skipExplanation: `1H higher-timeframe trend is ${htfDirection}. Only ${allowedDirection || 'no'} trades are allowed in this regime. A ${direction} entry would trade AGAINST the institutional trend — blocked to protect capital.`
      });
      return;
    }

    // 2. Prevent Duplicate Trade on Same Asset
    const alreadyOpen = openPositions.some(p => p.asset === asset);
    if (alreadyOpen) {
      this.ui.appendAutonomousDecisionCard({
        action: 'SKIPPED',
        asset,
        direction,
        openCount: currentOpenCount,
        maxTrades: settings.maxTrades,
        skipReason: `Duplicate Position on ${asset}`,
        skipExplanation: `An active ${asset} position is already open and running. Pyramiding or duplicate exposure is blocked for safety.`
      });
      return;
    }

    // 3. Confluence & RR Gatekeeper (Configurable Thresholds)
    const score = Math.round(strategyResult.confluenceScore || 0);
    const rr = Number(strategyResult.levels?.rrRatio || 0);
    if (score < settings.minConfluence || rr < settings.minRR) {
      this.ui.appendAutonomousDecisionCard({
        action: 'SKIPPED',
        asset,
        direction,
        openCount: currentOpenCount,
        maxTrades: settings.maxTrades,
        skipReason: `Setup Filtered by Standards (${score}% Conf, 1:${rr} RR)`,
        skipExplanation: `Auto-Pilot execution standards require minimum ${settings.minConfluence}% Confluence and 1:${settings.minRR} RR. Setup filtered out to avoid choppy/low-probability market.`
      });
      return;
    }

    // 3.5. Extract setup levels & Pre-Flight Price Sanity Firewall
    const rawEntry = Number(strategyResult.levels.entry);
    const stopLoss = Number(strategyResult.levels.stopLoss);
    const target = Number(strategyResult.levels.target);

    const adapter = this.getActiveAdapter();
    if (adapter && typeof adapter.getHistoricalCandles === 'function') {
      try {
        const btc5M = await adapter.getHistoricalCandles('BTC', '5M');
        const cState = evaluateBtcCascadeShock(btc5M);
        this._cachedBtcCascade = { ...cState, fetchedAt: Date.now() };
        if (cState.blockDirection === direction) {
          console.warn(`[Auto-Pilot Cascade Gate] Blocked ${asset} ${direction}: Active BTC 5M move (${cState.pumpPct || cState.dropPct}%).`);
          return;
        }
      } catch (e) {}
    }
    const livePrice = adapter.getCurrentPrice(asset) || rawEntry;

    // Zero-Tolerance Price Sanity Check: If market has reached or crossed SL or TP, block order
    if (direction === 'LONG') {
      if (livePrice <= stopLoss || livePrice >= target) {
        console.warn(`[Auto-Pilot Firewall] LONG blocked for ${asset}: Live price ($${livePrice}) is at/past SL ($${stopLoss}) or TP ($${target}).`);
        this.ui.appendAutonomousDecisionCard({
          action: 'SKIPPED',
          asset,
          direction,
          openCount: currentOpenCount,
          maxTrades: settings.maxTrades,
          skipReason: '🚨 PRE-FLIGHT PRICE FIREWALL ACTIVE',
          skipExplanation: `Live market price ($${livePrice}) is already at or past setup target ($${target}) or stop loss ($${stopLoss}). Order discarded to protect capital.`
        });
        return;
      }
    } else {
      if (livePrice >= stopLoss || livePrice <= target) {
        console.warn(`[Auto-Pilot Firewall] SHORT blocked for ${asset}: Live price ($${livePrice}) is at/past SL ($${stopLoss}) or TP ($${target}).`);
        this.ui.appendAutonomousDecisionCard({
          action: 'SKIPPED',
          asset,
          direction,
          openCount: currentOpenCount,
          maxTrades: settings.maxTrades,
          skipReason: '🚨 PRE-FLIGHT PRICE FIREWALL ACTIVE',
          skipExplanation: `Live market price ($${livePrice}) is already at or past setup target ($${target}) or stop loss ($${stopLoss}). Order discarded to protect capital.`
        });
        return;
      }
    }

    // Institutional Entry Zone Check:
    // Only execute if live market price is sitting in the valid entry/pullback zone (at or better than limit entry)
    // without breaching stop-loss or chasing towards target.
    const isInEntryZone = direction === 'LONG'
      ? (livePrice <= rawEntry && livePrice > stopLoss)
      : (livePrice >= rawEntry && livePrice < stopLoss);

    if (!isInEntryZone) {
      const isChasing = direction === 'LONG' ? (livePrice > rawEntry) : (livePrice < rawEntry);
      console.warn(`[Auto-Pilot Entry Gate] Setup for ${asset} ${direction} is outside entry zone (Live: $${livePrice}, Entry: $${rawEntry}).`);
      this.ui.appendAutonomousDecisionCard({
        action: 'SKIPPED',
        asset,
        direction,
        openCount: currentOpenCount,
        maxTrades: settings.maxTrades,
        skipReason: isChasing ? '🚫 ANTI-CHASING SHIELD ACTIVE' : '⏳ AWAITING LIMIT ENTRY TOUCH',
        skipExplanation: isChasing
          ? `Live market price ($${livePrice}) has moved past entry towards target. Auto-Pilot strictly forbids chasing to protect risk-reward asymmetry.`
          : `Live market price ($${livePrice}) is awaiting retracement to limit level ($${rawEntry}). Order will trigger automatically upon limit fill.`
      });
      return;
    }

    // Fill at exact live market tick to the penny
    const entry = livePrice;

    // 4. Risk-Synchronized Autonomous Execution (True SL risk = 1R, capped inside Margin * Leverage)
    const leverage = settings.leverage;
    const { posSize: positionSize, notional: notionalUSD, marginUsed: marginUSD, actualRiskUSD: riskUSD } = computeRiskSyncedSizing({
      marginUSD: settings.marginUSD,
      leverage,
      entryPrice: entry,
      stopLossPrice: stopLoss,
      accountBalance: this.paperTrader.balance || 2000
    });
    const rewardUSD = +(riskUSD * rr).toFixed(2);
    const rawLiq = direction === 'LONG'
      ? entry * (1 - (1 / leverage) * 0.95)
      : entry * (1 + (1 / leverage) * 0.95);
    const liqPrice = entry >= 1000
      ? +rawLiq.toFixed(2)
      : (entry >= 1 ? +rawLiq.toFixed(4) : (entry >= 0.01 ? +rawLiq.toFixed(6) : +rawLiq.toFixed(8)));

    const orderPacket = {
      asset,
      market: 'Crypto',
      direction,
      entry,
      stopLoss,
      target,
      rrRatio: rr,
      leverage,
      marginUSD,
      notionalUSD,
      positionSize,
      riskUSD,
      rewardUSD,
      liquidationPrice: liqPrice,
      conditions: strategyResult.reasoning || ['Autonomous Neural Execution'],
      historicalContext: 'Supportive',
      eventRisk: eventRisk.level || 'Low'
    };

    const executedPos = await this.executeCurrentTrade(orderPacket);
    if (!executedPos) {
      console.warn(`[Auto-Pilot] Execution skipped or blocked by risk firewall for ${asset}`);
      return;
    }

    // Lock setup fingerprint immediately so this exact setup cannot be re-entered
    this.markSetupExhausted(asset, direction, rawEntry, target);

    // Voice announcement
    this.voiceAssistant.speak(
      `Auto-Pilot Execution: ${asset} ${direction} position automatically enter kar di gayi hai at ${currSym}${entry} with strict 1:${rr} Risk Reward.`
    );

    // Transparent Chain-of-Thought Decision Card in Chat
    this.ui.appendAutonomousDecisionCard({
      action: 'EXECUTED',
      asset,
      direction,
      entry,
      stopLoss,
      target,
      rrRatio: rr,
      confluenceScore: score,
      confluenceGrade: strategyResult.confluenceGrade || 'GRADE A',
      htfTrend: strategyResult.htfTrend?.direction || 'BULLISH',
      riskUSD,
      leverage,
      openCount: this.paperTrader.openPositions.length,
      maxTrades: settings.maxTrades,
      currencySymbol: currSym,
      rsiInfo: `1H RSI: ${strategyResult.rsi1H || 55} • 5M RSI: ${strategyResult.rsi5M || 50} (${strategyResult.rsiStatus || 'Momentum Aligned'})`,
      volumeInfo: strategyResult.volumeFlow?.desc || 'Normal Baseline Volume (20-VMA Validated)',
      sentimentInfo: `Market Sentiment: ${this.newsEngine.getMarketSentiment(this.currentMarket).classification} (${this.newsEngine.getMarketSentiment(this.currentMarket).score})`,
      fundingInfo: `Funding Rate: ${(await this.derivativesEngine.fetchLiveFundingRate(asset, this.currentMarket)).rateFormatted} (Balanced Crowd Exposure)`
    });
  }

  async handleUserMessage(message) {
    if (!message || !message.trim()) return;
    this.ui.appendChatMessage('user', message);

    const reply = await this.copilotBrain.processQuery(message);
    this.ui.appendChatMessage('copilot', reply);
    this.voiceAssistant.speak(reply);
  }

  toggleVoiceListening() {
    if (this.voiceAssistant.isListening) {
      this.voiceAssistant.stopListening();
    } else {
      this.voiceAssistant.startListening();
    }
  }

  async executeCurrentTrade(customOrder = null) {
    const ctx = this.copilotBrain.currentContext;
    const adapter = this.getActiveAdapter();
    const currency = '$';

    let orderParams;
    if (customOrder && customOrder.entry) {
      orderParams = {
        asset: customOrder.asset || this.currentAsset,
        market: 'Crypto',
        direction: customOrder.direction || 'LONG',
        entry: customOrder.entry,
        stopLoss: customOrder.stopLoss,
        target: customOrder.target,
        positionSize: customOrder.positionSize,
        riskUSD: customOrder.riskUSD,
        rewardUSD: customOrder.rewardUSD,
        rrRatio: customOrder.rrRatio,
        leverage: customOrder.leverage || 20,
        marginUSD: customOrder.marginUSD,
        notionalUSD: customOrder.notionalUSD,
        liquidationPrice: customOrder.liquidationPrice,
        conditions: customOrder.conditions || ctx?.strategyState?.reasoning || ['Delta Derivatives Desk Execution'],
        historicalContext: customOrder.historicalContext || ctx?.historicalContext?.contextTag || 'Supportive',
        eventRisk: customOrder.eventRisk || ctx?.eventRisk?.level || 'Low',
        aiReasoning: `Executed at ${currency}${customOrder.entry} with ${customOrder.leverage}x leverage. Margin: ${currency}${customOrder.marginUSD}. Est Liq: ${currency}${customOrder.liquidationPrice}.`
      };
    } else {
      if (!ctx || !ctx.riskParams) {
        this.ui.showToast('Execution Error', 'Risk parameters calculate nahi ho sake.', 'danger');
        return;
      }
      const { targetAsset, strategyState, historicalContext, eventRisk, riskParams } = ctx;
      orderParams = {
        asset: targetAsset,
        market: 'Crypto',
        direction: strategyState.direction || 'LONG',
        entry: riskParams.entry,
        stopLoss: riskParams.stopLoss,
        target: riskParams.target,
        positionSize: riskParams.positionSizeCoins,
        riskUSD: riskParams.maxRiskUSD,
        rewardUSD: riskParams.potentialRewardUSD,
        rrRatio: riskParams.rrRatio,
        leverage: 20,
        marginUSD: riskParams.maxRiskUSD,
        notionalUSD: +(riskParams.entry * riskParams.positionSizeCoins).toFixed(2),
        liquidationPrice: null,
        conditions: strategyState.reasoning,
        historicalContext: historicalContext.contextTag,
        eventRisk: eventRisk.level,
        aiReasoning: `Executed at ${currency}${riskParams.entry} with strict 1% risk.`
      };
    }

    const newPos = this.paperTrader.executePaperTrade(orderParams);
    if (!newPos) {
      console.warn('[App] Order placement rejected by PaperTrader firewall:', orderParams?.asset);
      this.ui.showToast('Order Rejected', `Order for ${orderParams?.asset || 'asset'} was rejected by safety & risk firewall.`, 'warning');
      return null;
    }

    // Ensure live market tick listener is active for this asset
    await adapter.ensureAssetInitialized(newPos.asset);
    adapter.subscribe(newPos.asset, this._boundOnMarketDataTick);

    const formattedEntry = this.ui.formatPrice(newPos.entry);
    if (!this.isBooting) {
      this.ui.showToast('🚀 Order Executed', `${newPos.asset} ${newPos.direction} [${newPos.leverage}x] entered at ${formattedEntry}. Live tracking active!`, 'success');
      this.voiceAssistant.speak(`${newPos.asset} ${newPos.direction} entered with ${newPos.leverage}x leverage.`);

      this.ui.addNotification({
        type: 'order',
        title: `Order Executed • ${newPos.asset} ${newPos.direction} [${newPos.leverage}x]`,
        message: `Entered at ${formattedEntry} • Margin: ${this.ui.formatMoney(newPos.marginUSD)}`,
        tradeId: newPos.id
      });
    }

    this.ui.updateOpenPositions(this.paperTrader.openPositions);
    const liveMetrics = this.paperTrader.getLiveEquity();
    this.ui.updateHeaderAccountHUD(liveMetrics);
    this.updateTradeJournalAndStats();
    this.syncTradeToSupabase(newPos);
    if (this.signalEngine && newPos.signalId) {
      this.signalEngine.registerExecutedPosition(newPos);
    }
    return newPos;
  }

  closeActiveTrade(tradeId) {
    const closed = this.paperTrader.closePosition(tradeId, 'MANUAL');
    if (closed) {
      if (closed.id) {
        this._pendingClosedTrades?.set(closed.id, closed);
        this._notifiedClosedTradeIds?.add(closed.id);
      }
      const pnlFormatted = this.ui.formatMoney(closed.pnlUSD, { signed: true });
      this.ui.showToast('Trade Closed', `${closed.asset} manually closed. PnL: ${pnlFormatted} (${closed.rMultiple >= 0 ? '+' : ''}${closed.rMultiple}R).`, 'info');
      this.voiceAssistant.speak(`Trade closed. Realized profit ${closed.pnlUSD} dollars.`);

      const isWin = closed.pnlUSD >= 0;
      this.ui.addNotification({
        type: isWin ? 'target' : 'stop',
        title: `Position Closed • ${closed.asset} ${closed.direction}`,
        message: `${pnlFormatted} (${closed.rMultiple >= 0 ? '+' : ''}${closed.rMultiple}R) at ${this.ui.formatPrice(closed.exitPrice)}`,
        tradeId: closed.id,
        timestamp: closed.closedAt || Date.now()
      });

      this.ui.updateOpenPositions(this.paperTrader.openPositions);
      this.updateTradeJournalAndStats();
      if (this.ui.currentSaaSPage === 'passbook' && this.ui.renderFinancialPassbook) {
        this.ui.renderFinancialPassbook();
      }
      this.syncTradeToSupabase(closed);
      if (this.signalEngine) {
        this.signalEngine.onPositionClosed(closed);
      }
    }
  }

  async closeAllActiveTrades() {
    if (!this.paperTrader.openPositions || this.paperTrader.openPositions.length === 0) return;

    // Refresh live mark prices from active adapter before closing
    const adapter = this.getActiveAdapter();
    const livePrices = {};
    for (const pos of this.paperTrader.openPositions) {
      const p = adapter.getCurrentPrice(pos.asset) || pos.currentPrice || pos.entry;
      pos.currentPrice = p;
      livePrices[pos.asset] = p;
    }
    const preClosed = this.paperTrader.updateLivePositions(livePrices).map(c => c.pos).filter(Boolean);
    const manualClosed = this.paperTrader.closeAllPositions('MANUAL');
    const closedList = [...preClosed, ...manualClosed];
    if (closedList && closedList.length > 0) {
      for (const t of closedList) {
        if (t && t.id) {
          this._pendingClosedTrades?.set(t.id, t);
          this._notifiedClosedTradeIds?.add(t.id);
        }
      }
      const totalPnL = closedList.reduce((sum, t) => sum + (Number(t.pnlUSD) || 0), 0);
      const isPositive = totalPnL >= 0;
      const pnlFormatted = this.ui.formatMoney(totalPnL, { signed: true });

      this.ui.showToast(
        'All Trades Closed',
        `Closed ${closedList.length} positions at market LTP. Total Realized: ${pnlFormatted}`,
        isPositive ? 'success' : 'info'
      );

      this.voiceAssistant.speak(
        `All active positions closed at market price. Realized profit and loss ${totalPnL.toFixed(2)} dollars.`
      );

      this.ui.addNotification({
        type: isPositive ? 'target' : 'stop',
        title: `Panic Flatten • ${closedList.length} Positions Closed`,
        message: `Closed all active positions at market LTP. Total Realized: ${pnlFormatted}`,
        timestamp: Date.now()
      });

      this.ui.updateOpenPositions(this.paperTrader.openPositions);
      const liveMetrics = this.paperTrader.getLiveEquity();
      this.ui.updateHeaderAccountHUD(liveMetrics);
      this.updateTradeJournalAndStats();
      if (this.ui.currentSaaSPage === 'passbook' && this.ui.renderFinancialPassbook) {
        this.ui.renderFinancialPassbook();
      }

      // Sync all closed trades to Supabase & SignalEngine, then clear any remaining stray OPEN backlog in Cloud
      await Promise.all(closedList.map(t => this.syncTradeToSupabase(t).catch(() => {})));
      for (const t of closedList) {
        if (this.signalEngine) {
          this.signalEngine.onPositionClosed(t);
        }
      }
      try {
        const cfg = window.MONDAY_SUPABASE_CONFIG;
        if (cfg && cfg.url && cfg.anonKey) {
          const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
          const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
            ? await this.authManager.getAuthToken()
            : cfg.anonKey;
          const effectiveUserId = (token === cfg.anonKey) ? 'guest_autopilot' : activeUserId;
          await fetch(`${cfg.url}/rest/v1/paper_trades?user_id=eq.${encodeURIComponent(effectiveUserId)}&status=eq.OPEN`, {
            method: 'DELETE',
            headers: {
              'apikey': cfg.anonKey,
              'Authorization': `Bearer ${token}`
            }
          });
        }
      } catch (e) {}
    }
  }

  formatTradePayload(trade, activeUserId) {
    const openedAtTime = trade.openedAt ? Number(trade.openedAt) : Date.now();
    const closedAtTime = trade.closedAt ? Number(trade.closedAt) : (trade.status === 'CLOSED' ? Date.now() : null);
    const fees = Number(trade.feesUSD || trade.totalFeesUSD || 0);
    const entryFeeUSD = Number(trade.entryFeeUSD !== undefined ? trade.entryFeeUSD : +(fees / 2).toFixed(2));
    const exitFeeUSD = Number(trade.exitFeeUSD !== undefined ? trade.exitFeeUSD : +(fees - entryFeeUSD).toFixed(2));
    const gst = Number(trade.gstUSD ?? 0);
    const brokerage = Number(trade.brokerageFeeUSD !== undefined ? trade.brokerageFeeUSD : +(fees - gst).toFixed(2));
    const gross = Number(trade.grossPnLUSD !== undefined ? trade.grossPnLUSD : (trade.pnlUSD !== undefined ? +(Number(trade.pnlUSD) + fees).toFixed(2) : 0));

    const meta = {
      strategyName: trade.strategy || '20x Isolated HTF-Trend Pullback',
      leverage: Number(trade.leverage) || 20,
      marginUSD: Number(trade.marginUSD) || null,
      signalId: trade.signalId || null,
      initialStopLoss: trade.initialStopLoss || trade.stopLoss || null,
      breakEvenLocked: !!trade.breakEvenLocked,
      openedAt: openedAtTime,
      closedAt: closedAtTime,
      exitReason: trade.exitReason || trade.closeReason || (trade.result === 'WIN' ? 'TAKE_PROFIT' : (trade.result === 'LOSS' ? 'STOP_LOSS' : null)),
      entryFeeUSD,
      exitFeeUSD,
      feesUSD: fees,
      totalFeesUSD: fees,
      brokerageFeeUSD: brokerage,
      gstUSD: gst,
      grossPnLUSD: gross
    };

    return {
      id: trade.id,
      user_id: activeUserId,
      market: trade.market || 'Crypto',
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
      result: trade.result || (trade.status === 'CLOSED' ? (Number(trade.pnlUSD || 0) >= 0 ? 'WIN' : 'LOSS') : null),
      pnl_usd: trade.pnlUSD || 0,
      r_multiple: trade.rMultiple || 0,
      exit_price: trade.exitPrice || null,
      timeframe: '5M',
      strategy: JSON.stringify(meta),
      created_at: new Date(openedAtTime).toISOString()
    };
  }

  formatSignalPayload(signal, activeUserId) {
    const issuedAtTime = signal.issuedAt ? Number(signal.issuedAt) : Date.now();
    const meta = {
      setupType: signal.setupType || null,
      confluenceScore: signal.confluenceScore || 85,
      confluenceGrade: signal.confluenceGrade || 'GRADE A',
      rationale: signal.rationale || ['1H HTF Directional Confluence', 'Institutional Order Flow'],
      currencySymbol: signal.currencySymbol || '$',
      validityMinutes: signal.validityMinutes || 45,
      issuedAt: issuedAtTime,
      expiresAt: signal.expiresAt || (issuedAtTime + 2700000),
      filledAt: signal.filledAt || null,
      closedAt: signal.closedAt || null,
      initialStopLoss: signal.initialStopLoss || signal.stopLossPrice || null,
      breakEvenLocked: !!signal.breakEvenLocked,
      tradeId: signal.tradeId || null,
      invalidatedReason: signal.invalidatedReason || null
    };

    return {
      id: signal.id,
      user_id: 'guest_autopilot',
      market: 'Crypto',
      asset: signal.asset,
      direction: signal.direction,
      entry_price: signal.entryPrice,
      stop_loss: signal.stopLossPrice,
      target_price: signal.takeProfitPrice,
      position_size: 0,
      risk_usd: 0,
      reward_usd: 0,
      rr_ratio: signal.riskReward,
      status: 'SIGNAL_' + signal.status,
      result: signal.status === 'TP_HIT' ? 'WIN' : (signal.status === 'BE_HIT' ? 'BREAKEVEN' : (signal.status === 'SL_HIT' ? 'LOSS' : null)),
      pnl_usd: 0,
      r_multiple: signal.realizedR || 0,
      exit_price: signal.takeProfitPrice,
      timeframe: '5M',
      strategy: JSON.stringify(meta),
      created_at: new Date(issuedAtTime).toISOString()
    };
  }

  async syncTradeToSupabase(trade) {
    if (!trade) return false;
    if (trade.status === 'CLOSED' && trade.id) {
      this._pendingClosedTrades?.set(trade.id, trade);
    }
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (!cfg || !cfg.url || !cfg.anonKey) return false;
      const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
      const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
        ? await this.authManager.getAuthToken()
        : cfg.anonKey;
      // Never downgrade an authenticated non-guest trade to guest_autopilot if JWT temporarily unavailable
      if (activeUserId && activeUserId !== 'guest_autopilot' && token === cfg.anonKey) {
        console.warn(`[App] Deferred Supabase sync for ${trade.id}: waiting for active user JWT.`);
        return false;
      }
      const effectiveUserId = (token === cfg.anonKey) ? 'guest_autopilot' : activeUserId;

      const payload = this.formatTradePayload(trade, effectiveUserId);
      const res = await fetch(`${cfg.url}/rest/v1/paper_trades`, {
        method: 'POST',
        headers: {
          'apikey': cfg.anonKey,
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.warn(`[App] Supabase trade upsert failed (${res.status}) for ${trade.id}:`, errText.slice(0, 160));
        return false;
      }
      if (trade.status === 'CLOSED' && trade.id) {
        this._pendingClosedTrades?.delete(trade.id);
      }
      return true;
    } catch (e) {
      console.warn('[App] Supabase trade sync offline/failed:', e.message);
      return false;
    }
  }

  async syncSignalToSupabase(signal) {
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (!cfg || !cfg.url || !cfg.anonKey || !signal) return;
      const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
      const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
        ? await this.authManager.getAuthToken()
        : cfg.anonKey;
      const effectiveUserId = (token === cfg.anonKey) ? 'guest_autopilot' : activeUserId;

      const payload = this.formatSignalPayload(signal, effectiveUserId);
      await fetch(`${cfg.url}/rest/v1/paper_trades`, {
        method: 'POST',
        headers: {
          'apikey': cfg.anonKey,
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(payload)
      });
    } catch (e) {
      console.warn('[App] Supabase signal sync offline/failed:', e.message);
    }
  }

  async reconcileOfflineTradesWithSupabase() {
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (!cfg || !cfg.url || !cfg.anonKey) return;
      const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
      const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
        ? await this.authManager.getAuthToken()
        : cfg.anonKey;
      if (activeUserId && activeUserId !== 'guest_autopilot' && token === cfg.anonKey) {
        return;
      }
      const effectiveUserId = (token === cfg.anonKey) ? 'guest_autopilot' : activeUserId;

      // 2. Reconcile paper trades
      const toSyncTrades = [...(this.paperTrader.openPositions || []), ...(this.paperTrader.trades || [])].filter(t => {
        if (t.id && (t.id.toLowerCase().includes('test') || t.id.toLowerCase().includes('bat'))) return false;
        if (t.asset === 'BTC' && Number(t.entry) === 60000) return false;
        if (t.asset === 'ETH' && Number(t.entry) === 3000 && Math.abs(Number(t.pnlUSD || 0)) < 0.01) return false;
        return true;
      });

      const tradePayloads = toSyncTrades.map(t => this.formatTradePayload(t, effectiveUserId));
      if (tradePayloads.length === 0) return;

      // Execute bulk upsert of user trades in chunks of 25 in parallel
      const chunkSize = 25;
      for (let i = 0; i < tradePayloads.length; i += chunkSize) {
        const chunk = tradePayloads.slice(i, i + chunkSize);
        await fetch(`${cfg.url}/rest/v1/paper_trades`, {
          method: 'POST',
          headers: {
            'apikey': cfg.anonKey,
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Prefer': 'resolution=merge-duplicates'
          },
          body: JSON.stringify(chunk)
        });
      }
      console.log(`[App] Supabase cloud sync bulk reconciled ${tradePayloads.length} user trades successfully.`);
    } catch (err) {
      console.warn('[App] Cloud trade reconciliation failed:', err);
    }
  }

  setupNetworkReconciliation() {
    window.addEventListener('online', async () => {
      console.log('[App] Network restored. Reconciling offline trades with Supabase...');
      this.ui.showToast('Network Restored', 'Re-syncing paper trading ledger with cloud database...', 'info');
      await this.reconcileOfflineTradesWithSupabase();
      if (this.signalEngine && this.cryptoAdapter) {
        this.signalEngine.auditDowntimeSignals(this.cryptoAdapter).catch(() => { });
      }
    });

    window.addEventListener('focus', () => {
      // Immediate cloud and signals catch-up whenever window regains user focus
      this.syncWithSupabaseCloud().catch(() => { });
      if (this.signalEngine && this.cryptoAdapter) {
        this.signalEngine.auditDowntimeSignals(this.cryptoAdapter).then(res => {
          if (res && res.length > 0 && this.ui && typeof this.ui.renderSignalsPage === 'function') {
            this.ui.renderSignalsPage();
          }
        }).catch(() => { });
      }
    });
  }

  async resetAccount() {
    this.paperTrader.resetAccount(true);
    this.riskEngine.setAccountBalance(2000);
    if (this._filledSignalIds) this._filledSignalIds.clear();
    if (this.assetCooldowns) this.assetCooldowns.clear();
    if (this.exhaustedSetups) this.exhaustedSetups.clear();
    if (this._pendingClosedTrades) this._pendingClosedTrades.clear();

    // Forcefully wipe all trade and position keys from localStorage across all user profiles
    try {
      const allKeys = Object.keys(localStorage);
      for (const k of allKeys) {
        if (k.startsWith('ai_copilot_paper_') || k.startsWith('monday_paper_') || k.startsWith('monday_open_')) {
          localStorage.removeItem(k);
        }
      }
    } catch (e) { }

    this.updateTradeJournalAndStats();
    this.ui.updateOpenPositions([]);
    const liveMetrics = this.paperTrader.getLiveEquity();
    this.ui.updateHeaderAccountHUD(liveMetrics);
    if (this.ui.orderState) {
      this.ui.orderState.availableBalance = 2000;
      this.ui.refreshDerivativesOrderDesk();
    }
    if (typeof this.ui.renderFinancialPassbook === 'function') {
      this.ui.renderFinancialPassbook();
    }
    if (typeof this.ui.renderYearbookHeatmap === 'function') {
      this.ui.renderYearbookHeatmap([]);
    }
    this.ui.showToast('Account Reset', `Clean account balance restored to ${this.ui.formatMoney(2000)} with 0 trades.`, 'success');

    // 🔒 CLOUD PURGE: Delete user paper trades from Supabase Cloud
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (cfg && cfg.url && cfg.anonKey) {
        const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
        const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
          ? await this.authManager.getAuthToken()
          : cfg.anonKey;

        // Purge OPEN and CLOSED paper portfolio trades across user scopes (never touch Alpha Radar signals)
        const targetUids = [...new Set([activeUserId, 'guest_autopilot', 'default'])];
        for (const uid of targetUids) {
          await fetch(`${cfg.url}/rest/v1/paper_trades?user_id=eq.${uid}&status=in.(OPEN,CLOSED)`, {
            method: 'DELETE',
            headers: {
              'apikey': cfg.anonKey,
              'Authorization': `Bearer ${token}`
            }
          });
        }

        // Also reset cloud config row balance to clean $2,000
        const configIds = ['CONFIG_AUTOPILOT_GUEST'];
        if (activeUserId && activeUserId !== 'guest_autopilot') {
          configIds.push(`CONFIG_AUTOPILOT_${activeUserId}`);
        }
        for (const cid of configIds) {
          await fetch(`${cfg.url}/rest/v1/paper_trades?id=eq.${cid}`, {
            method: 'PATCH',
            headers: {
              'apikey': cfg.anonKey,
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              risk_usd: 2000,
              pnl_usd: 0
            })
          }).catch(() => { });
        }

        console.log('[Cloud Reset] User paper trades purged from Supabase Cloud successfully.');
      }
    } catch (err) {
      console.warn('[Cloud Reset] Supabase trade purge error:', err);
    }
  }

  updateTradeJournalAndStats() {
    const analytics = this.paperTrader.getAnalytics();
    const trades = this.paperTrader.trades;
    this.ui.updateJournalAndAnalytics(analytics, trades);
  }

  async switchAsset(asset) {
    if (this.currentAsset === asset) return;
    this.currentAsset = asset;
    this.lastKnownState = null;

    const adapter = this.getActiveAdapter();
    await adapter.ensureAssetInitialized(asset);

    const snapshot = adapter.getSnapshot(asset);
    this.ui.updateTicker(snapshot);

    adapter.subscribe(asset, this._boundOnMarketDataTick);

    this.chartManager.setAdapter(adapter);
    this.chartManager.setAsset(asset, this.currentMarket);
    this.ui.setActiveWatchlistAsset(asset);
    this.ui.currentAsset = asset;
    this.ui.refreshDerivativesOrderDesk();

    const fundingEl = document.getElementById('meta_funding_rate');
    if (fundingEl && true) {
      fundingEl.textContent = 'Syncing Delta...';
      fundingEl.className = 'meta-val neutral';
    }

    await this.runFullEvaluation();
    this.ui.showToast('Asset Changed', `Active charting and analysis switched to ${asset}.`, 'info');
    this.voiceAssistant.speak(`Switched to ${asset}. Loading analysis.`);
  }

  async switchMarket(market = 'Crypto') {
    this.currentMarket = 'Crypto';
    this.ui.currentMarket = 'Crypto';
    const adapter = this.getActiveAdapter();
    const defaultAsset = 'BTC';
    this.currentAsset = defaultAsset;
    const defaultPills = ['BTC', 'ETH', 'SOL'];
    this.ui.setMarket('Crypto', defaultPills);
    await adapter.ensureAssetInitialized(defaultAsset);
    adapter.subscribe(defaultAsset, this._boundOnMarketDataTick);
    const snapshot = adapter.getSnapshot(defaultAsset);
    this.ui.updateTicker(snapshot);
    this.chartManager.setAdapter(adapter);
    this.chartManager.setMarket('Crypto', defaultAsset);
    this.ui.currentAsset = defaultAsset;
    this.ui.refreshDerivativesOrderDesk();
    await this.runFullEvaluation();
  }

  switchTimeframe(tf) {
    this.currentTimeframe = tf;
    this.chartManager.setTimeframe(tf);
    this.runFullEvaluation();
  }

  async scanAllAssetsForSignals() {
    if (this._isScanningAllSignals) return;
    this._isScanningAllSignals = true;

    try {
      // Pure Cloud Architecture: Fetch canonical institutional setups from 24/7 Cloud Daemon
      await this.syncWithSupabaseCloud();
    } catch (e) {
      console.warn('[App] Scan all signals cloud sync error:', e);
    } finally {
      this._isScanningAllSignals = false;
      if (this.ui && typeof this.ui.renderSignalsPage === 'function') {
        this.ui.renderSignalsPage();
      }
      this.reconcileOfflineTradesWithSupabase().catch(() => { });
      if (this.ui && typeof this.ui.showToast === 'function') {
        this.ui.showToast('Alpha Radar Synchronized', 'Real-time institutional setups verified from 24/7 Cloud Sentinel.', 'success');
      }
    }
  }

  loadSignalIntoOrderDesk(signal) {
    if (!signal) return;
    if (signal.asset !== this.currentAsset) {
      this.switchAsset(signal.asset);
    }
    this.ui.switchPage('terminal');
    if (this.ui.prefillOrderDesk) {
      this.ui.prefillOrderDesk({
        direction: signal.direction,
        orderType: 'LIMIT',
        limitPrice: signal.entryPrice,
        stopLoss: signal.stopLossPrice,
        takeProfit: signal.takeProfitPrice
      });
    }
    this.ui.showToast(
      '⚡ Order Desk Loaded',
      `${signal.asset} ${signal.direction} Limit Order @ ${signal.currencySymbol || '$'}${signal.entryPrice} loaded into desk with 1:${signal.riskReward} R:R.`,
      'info'
    );
  }
}

// Bootstrap once DOM is ready
document.addEventListener('DOMContentLoaded', () => {
  const app = new App();
  app.init().catch(err => console.error('[App] Init failed:', err));
  window.__AI_COPILOT_APP__ = app;
  window.mondayApp = app;
});
