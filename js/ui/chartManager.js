/**
 * Chart Manager (PRD Section 25 & 32)
 * Dual-Engine Charting:
 * 1. Indian Market (NSE / BSE): TradingView Lightweight Charts (Canvas Engine)
 *    - 100% reliable local rendering, zero licensing popups, zero fallback to Apple
 *    - Real-time candle ticks from CryptoAdapter
 *    - Native Canvas price lines for Entry, Target, and Stop Loss
 *    - Full Dark/Light mode theme sync
 *    - Quick shortcut button to TradingView Web
 * 2. Crypto Market (Binance): TradingView Advanced Chart Widget (iframe)
 *    - Preserved completely untouched as requested
 */
import { MultiChartManager, MULTI_CHART_LAYOUTS } from './multiChartManager.js';
import { toChartSeconds, getCandleBucketStartMs } from '../engine/marketStateEngine.js';

export class ChartManager {
  constructor(containerId, options = {}) {
    this.containerId = containerId;
    this.options = options;
    this.currentAsset = 'BTC';
    this.currentMarket = 'Crypto';
    this.currentTimeframe = '60'; // 60 = 1H, 5 = 5M
    this.rawTimeframe = '1H';
    this.currentTheme = 'dark';
    this.activeLevels = null;
    this.adapter = null;

    // Lightweight Charts instances
    this.lwChart = null;
    this.candleSeries = null;
    this.volumeSeries = null;
    this.emaSeries = null;
    this.entryPriceLine = null;
    this.targetPriceLine = null;
    this.slPriceLine = null;
    this.resizeObserver = null;
    this.currentBar = null;
    this.multiChartManager = null;
  }

  setAdapter(adapter) {
    this.adapter = adapter;
    if (this.multiChartManager) {
      this.multiChartManager.setAdapter(adapter);
    }
  }

  setAdapters(adapters) {
    this.adapters = adapters;
    if (this.multiChartManager) {
      this.multiChartManager.setAdapters(adapters);
    }
  }

  init(asset = 'BTC', timeframe = '60', market = 'Crypto', theme = null, adapter = null) {
    this.currentAsset = asset;
    this.currentMarket = market;
    this.currentTimeframe = timeframe;
    this.rawTimeframe = timeframe === '5' ? '5M' : '1H';
    if (theme) this.currentTheme = theme;
    if (adapter) {
      this.adapter = adapter;
    }

    if (!this.multiChartManager) {
      this.multiChartManager = new MultiChartManager(this.containerId, {
        adapter: this.adapter,
        adapters: this.adapters,
        onActiveChartChange: (sc) => {
          this.currentAsset = sc.asset;
          this.rawTimeframe = sc.timeframe;
          this.currentMarket = sc.market;
        },
        onSingleChartSelected: () => {
          this.render();
        },
        onExecuteInstantTrade: (order) => {
          if (this.options && typeof this.options.onExecuteInstantTrade === 'function') {
            this.options.onExecuteInstantTrade(order);
          }
        }
      });
      this.multiChartManager.init(this.currentAsset, this.rawTimeframe, this.currentMarket);
    }

    this.render();
  }

  render() {
    if (this.multiChartManager && this.multiChartManager.activeLayoutId !== '1') {
      this.destroyLightweightChart();
      this.multiChartManager.applyLayout(this.multiChartManager.activeLayoutId);
      return;
    }

    this.destroyLightweightChart();
    if (this.currentMarket === 'Crypto') {
      // Restore full TradingView Advanced Chart Widget (tools, indicators, Fib, zoom, IST)
      // synced cleanly to Coinbase Spot USD symbols matching CryptoAdapter & PaperTrader SSOT.
      this.renderTradingViewWidget();
    } else {
      this.renderLightweightChart();
    }
  }

  setTheme(_theme) {
    this.currentTheme = 'dark';

    if (this.multiChartManager) {
      this.multiChartManager.setTheme('dark');
    }

    if (this.lwChart) {
      this.lwChart.applyOptions({
        layout: {
          background: { type: 'solid', color: '#090d16' },
          textColor: '#94a3b8'
        },
        grid: {
          vertLines: { color: 'rgba(255, 255, 255, 0.04)' },
          horzLines: { color: 'rgba(255, 255, 255, 0.04)' }
        },
        timeScale: {
          borderColor: 'rgba(255, 255, 255, 0.08)'
        },
        rightPriceScale: {
          borderColor: 'rgba(255, 255, 255, 0.08)'
        }
      });
    }
  }

  setAsset(asset, market = null) {
    if (market) this.currentMarket = market;
    this.currentAsset = asset;
    this.render();
  }

  setMarket(market, defaultAsset = null) {
    this.currentMarket = market;
    if (defaultAsset) this.currentAsset = defaultAsset;
    this.render();
  }

  setTimeframe(tf) {
    this.rawTimeframe = tf.toUpperCase();
    const tfMap = {
      '1m': '1', '1M': '1',
      '3m': '3', '3M': '3',
      '5m': '5', '5M': '5',
      '15m': '15', '15M': '15',
      '30m': '30', '30M': '30',
      '45m': '45', '45M': '45',
      '1h': '60', '1H': '60',
      '2h': '120', '2H': '120',
      '3h': '180', '3H': '180',
      '4h': '240', '4H': '240',
      '1d': 'D', '1D': 'D',
      '1w': 'W', '1W': 'W'
    };
    const tvTf = tfMap[tf] || tf;
    if (this.currentTimeframe === tvTf) return;
    this.currentTimeframe = tvTf;
    this.render();
  }

  // =========================================================================
  // 1. TRADINGVIEW ADVANCED WIDGET (CRYPTO ENGINE - UNTOUCHED)
  // =========================================================================
  renderTradingViewWidget() {
    const container = document.getElementById(this.containerId);
    if (!container) return;

    const cleanAsset = (this.currentAsset || 'BTC').toUpperCase().replace(/(\/USD|USDT|USD)$/, '');
    // Institutional USD feeds on TradingView (Pure U.S. Dollar - Zero Tether/USDT)
    const majorCoinbaseUsd = [
      'BTC', 'ETH', 'SOL', 'DOGE', 'XRP', 'ADA', 'AVAX', 'LINK', 'NEAR', 
      'SUI', 'APT', 'DOT', 'MATIC', 'SHIB', 'LTC', 'BCH', 'UNI', 'ATOM', 
      'XLM', 'ALGO', 'FIL', 'ICP', 'AAVE', 'RENDER', 'INJ', 'TIA', 'OP', 
      'ARB', 'PEPE', 'STRK', 'ZEC', 'CRV', 'MKR', 'FET', 'GRT', 'KAS'
    ];
    let symbol = majorCoinbaseUsd.includes(cleanAsset)
      ? `COINBASE:${cleanAsset}USD`
      : (cleanAsset === 'BNB' ? 'BINANCE:BNBUSD' : `CRYPTO:${cleanAsset}USD`);
    // Default to Indian Standard Time (IST / Asia/Kolkata) matching Delta Exchange and local clock
    let timezone = "Asia/Kolkata";

    container.innerHTML = `
      <div class="tradingview-widget-container" style="width: 100%; height: 100%; position: absolute; inset: 0;">
        <div class="tradingview-widget-container__widget" style="width: 100%; height: 100%;"></div>
      </div>
    `;

    const widgetWrapper = container.querySelector('.tradingview-widget-container');
    const script = document.createElement('script');
    script.type = 'text/javascript';
    script.src = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js';
    script.async = true;
    script.innerHTML = JSON.stringify({
      autosize: true,
      symbol: symbol,
      interval: this.currentTimeframe,
      timezone: timezone,
      theme: this.currentTheme || "dark",
      style: "1",
      locale: "en",
      enable_publishing: false,
      allow_symbol_change: false,
      calendar: false,
      hide_top_toolbar: false,
      hide_side_toolbar: false,
      support_host: "https://www.tradingview.com"
    });

    widgetWrapper.appendChild(script);

    if (this.activeLevels) {
      this.updateLevelsOverlay(this.activeLevels);
    }
  }

  // =========================================================================
  // 2. TRADINGVIEW LIGHTWEIGHT CHARTS (INDIAN MARKET CANVAS ENGINE)
  // =========================================================================
  destroyLightweightChart() {
    if (this._lwRetryTimer) {
      clearInterval(this._lwRetryTimer);
      this._lwRetryTimer = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.lwChart) {
      try {
        this.lwChart.remove();
      } catch (err) {
        console.warn('[ChartManager] Error destroying lwChart:', err);
      }
      this.lwChart = null;
      this.candleSeries = null;
      this.volumeSeries = null;
      this.emaSeries = null;
      this.entryPriceLine = null;
      this.targetPriceLine = null;
      this.slPriceLine = null;
      this.currentBar = null;
    }
  }

  async renderLightweightChart() {
    const container = document.getElementById(this.containerId);
    if (!container) return;

    this.destroyLightweightChart();

    // Check if LightweightCharts global library is ready
    if (!window.LightweightCharts) {
      let retryCount = 0;
      this._lwRetryTimer = setInterval(() => {
        retryCount++;
        if (window.LightweightCharts) {
          clearInterval(this._lwRetryTimer);
          this._lwRetryTimer = null;
          this.renderLightweightChart();
        } else if (retryCount > 25) {
          clearInterval(this._lwRetryTimer);
          this._lwRetryTimer = null;
          console.error('[ChartManager] LightweightCharts library failed to load.');
        }
      }, 80);
      return;
    }

    const isDark = this.currentTheme !== 'light';
    const assetUpper = this.currentAsset.toUpperCase();
    const snapshot = this.adapter && typeof this.adapter.getSnapshot === 'function'
      ? this.adapter.getSnapshot(this.currentAsset)
      : null;
    const currentPrice = snapshot ? snapshot.price : (this.adapter ? this.adapter.getCurrentPrice(this.currentAsset) : 0);
    const changePct = snapshot ? snapshot.changePercent : 0;
    const isUp = changePct >= 0;
    const priceDecimals = currentPrice > 0 && currentPrice < 0.001 ? 6 : (currentPrice > 0 && currentPrice < 0.1 ? 5 : (currentPrice > 0 && currentPrice < 10 ? 4 : 2));
    const minMove = Number((1 / Math.pow(10, priceDecimals)).toFixed(priceDecimals));
    const formattedHeaderPrice = currentPrice > 0
      ? `$${Number(currentPrice).toLocaleString('en-US', { minimumFractionDigits: Math.min(2, priceDecimals), maximumFractionDigits: priceDecimals })}`
      : 'Syncing...';

    container.innerHTML = `
      <div class="lw-chart-wrapper" id="lw_chart_wrapper">
        <div class="lw-chart-header">
          <div class="lw-header-left">
            <span class="lw-asset-tag">
              <i class="ph ph-chart-candlestick"></i> COINBASE • ${assetUpper}/USD
            </span>
            <span class="lw-live-price" id="lw_header_price">
              ${formattedHeaderPrice}
            </span>
            <span class="lw-live-change ${isUp ? 'bullish' : 'bearish'}" id="lw_header_change">
              ${isUp ? '+' : ''}${changePct.toFixed(2)}%
            </span>
            <span class="lw-indicator-badges">
              <span class="lw-indicator-pill"><i class="ph ph-clock"></i> ${this.rawTimeframe || '1H'}</span>
              <span class="lw-indicator-pill">EMA 20</span>
              <span class="lw-indicator-pill">VOL</span>
            </span>
          </div>
          <div class="lw-header-right">
            <a 
              href="https://www.tradingview.com/chart/?symbol=COINBASE:${encodeURIComponent(assetUpper)}USD" 
              target="_blank" 
              rel="noopener noreferrer" 
              class="tv-shortcut-btn" 
              title="Open Coinbase chart on TradingView in new tab"
            >
              <i class="ph ph-arrow-square-out"></i> TV Web ↗
            </a>
          </div>
        </div>
        <div class="lw-canvas-container" id="lw_canvas_container"></div>
      </div>
    `;

    const canvasContainer = document.getElementById('lw_canvas_container');
    if (!canvasContainer) return;

    const chartWidth = canvasContainer.clientWidth || container.clientWidth || 600;
    const chartHeight = canvasContainer.clientHeight || (container.clientHeight - 42) || 400;

    const chart = window.LightweightCharts.createChart(canvasContainer, {
      width: chartWidth,
      height: chartHeight,
      layout: {
        background: { type: 'solid', color: isDark ? '#090d16' : '#ffffff' },
        textColor: isDark ? '#94a3b8' : '#475569',
        fontSize: 11,
        fontFamily: "'JetBrains Mono', 'Fira Code', monospace"
      },
      grid: {
        vertLines: { color: isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(0, 0, 0, 0.05)' },
        horzLines: { color: isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(0, 0, 0, 0.05)' }
      },
      crosshair: {
        mode: window.LightweightCharts.CrosshairMode.Normal,
        vertLine: {
          color: isDark ? 'rgba(56, 189, 248, 0.4)' : 'rgba(2, 132, 199, 0.4)',
          width: 1,
          style: window.LightweightCharts.LineStyle.Dashed
        },
        horzLine: {
          color: isDark ? 'rgba(56, 189, 248, 0.4)' : 'rgba(2, 132, 199, 0.4)',
          width: 1,
          style: window.LightweightCharts.LineStyle.Dashed
        }
      },
      localization: {
        timeFormatter: (ts) => new Date(ts * 1000).toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata',
          day: '2-digit',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        })
      },
      timeScale: {
        borderColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.08)',
        timeVisible: true,
        secondsVisible: false,
        tickMarkFormatter: (ts) => new Date(ts * 1000).toLocaleTimeString('en-IN', {
          timeZone: 'Asia/Kolkata',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        })
      },
      rightPriceScale: {
        borderColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.08)',
        scaleMargins: { top: 0.10, bottom: 0.22 }
      }
    });

    this.lwChart = chart;

    // 1. Candlestick Series (with dynamic altcoin precision)
    this.candleSeries = chart.addCandlestickSeries({
      upColor: '#10b981',
      downColor: '#f43f5e',
      borderUpColor: '#10b981',
      borderDownColor: '#f43f5e',
      wickUpColor: '#10b981',
      wickDownColor: '#f43f5e',
      priceFormat: { type: 'price', precision: priceDecimals, minMove }
    });

    // 2. Volume Histogram Series (isolated bottom pane so bars never overlap candles)
    this.volumeSeries = chart.addHistogramSeries({
      priceFormat: { type: 'volume' },
      priceScaleId: 'volume_overlay',
      lastValueVisible: false,
      priceLineVisible: false
    });
    chart.priceScale('volume_overlay').applyOptions({
      scaleMargins: { top: 0.85, bottom: 0 }
    });

    // 3. 20 EMA Line Indicator
    this.emaSeries = chart.addLineSeries({
      color: '#38bdf8',
      lineWidth: 1.5,
      title: 'EMA 20',
      crosshairMarkerVisible: true
    });

    // Fetch and populate candle data
    const adapterTf = this.rawTimeframe === '5M' ? '5M' : '1H';
    let rawCandles = [];
    if (this.adapter && typeof this.adapter.getHistoricalCandles === 'function') {
      rawCandles = await this.adapter.getHistoricalCandles(this.currentAsset, adapterTf, 60);
    }

    if (rawCandles && rawCandles.length > 0) {
      const formattedCandles = rawCandles.map(c => ({
        time: toChartSeconds(c.time),
        open: Number(c.open),
        high: Number(c.high),
        low: Number(c.low),
        close: Number(c.close)
      })).filter((c, idx, arr) => idx === 0 || c.time > arr[idx - 1].time);

      this.candleSeries.setData(formattedCandles);

      const volumeData = rawCandles.map(c => ({
        time: toChartSeconds(c.time),
        value: c.volume || 100000,
        color: c.close >= c.open ? 'rgba(16, 185, 129, 0.35)' : 'rgba(244, 63, 94, 0.35)'
      })).filter((c, idx, arr) => idx === 0 || c.time > arr[idx - 1].time);

      this.volumeSeries.setData(volumeData);

      const emaData = this.calculateEMA(formattedCandles, 20);
      this.emaSeries.setData(emaData);

      if (formattedCandles.length > 0) {
        this.currentBar = { ...formattedCandles[formattedCandles.length - 1] };
      }

      this.lwChart.timeScale().fitContent();
    }

    // Auto-fit on resize
    if (window.ResizeObserver) {
      this.resizeObserver = new ResizeObserver(entries => {
        if (!entries || entries.length === 0) return;
        const rect = entries[0].contentRect;
        if (rect && rect.width > 0 && rect.height > 0 && this.lwChart) {
          this.lwChart.applyOptions({
            width: rect.width,
            height: rect.height
          });
        }
      });
      this.resizeObserver.observe(canvasContainer);
    }

    if (this.activeLevels) {
      this.updateLevelsOverlay(this.activeLevels);
    }
  }

  calculateEMA(candles, period = 20) {
    if (!candles || candles.length < 2) return [];
    const k = 2 / (period + 1);
    const emaData = [];
    let ema = candles[0].close;

    let lastDec = 2;
    for (let i = 0; i < candles.length; i++) {
      const close = candles[i].close;
      ema = (close * k) + (ema * (1 - k));
      lastDec = ema < 0.001 ? 6 : (ema < 0.1 ? 5 : (ema < 10 ? 4 : 2));
      if (i >= Math.min(period - 1, 5)) {
        emaData.push({
          time: candles[i].time,
          value: +ema.toFixed(lastDec)
        });
      }
    }
    return emaData;
  }

  onRealtimeTick(tick) {
    if (this.multiChartManager && this.multiChartManager.activeLayoutId !== '1') {
      this.multiChartManager.onRealtimeTick(tick);
      return;
    }

    if (!tick || !this.candleSeries || !this.currentBar) return;
    if (tick.asset && tick.asset.toUpperCase() !== this.currentAsset.toUpperCase()) return;

    const price = Number(tick.price);
    if (!Number.isFinite(price) || price <= 0) return;

    const adapterTf = this.rawTimeframe === '5M' ? '5M' : '1H';
    const bucketSec = toChartSeconds(getCandleBucketStartMs(tick.timestamp || Date.now(), adapterTf));
    if (bucketSec > this.currentBar.time) {
      // Atomic bar rollover matching CryptoAdapter & PaperTrader SSOT candle bucket
      this.currentBar = {
        time: bucketSec,
        open: price,
        high: price,
        low: price,
        close: price
      };
    } else {
      this.currentBar.close = price;
      if (price > this.currentBar.high) this.currentBar.high = price;
      if (price < this.currentBar.low) this.currentBar.low = price;
    }

    try {
      this.candleSeries.update(this.currentBar);
    } catch (e) {
      // Ignore timestamp ordering race
    }

    // Update header price badge with dynamic precision
    const priceEl = document.getElementById('lw_header_price');
    if (priceEl) {
      const dec = price < 0.001 ? 6 : (price < 0.1 ? 5 : (price < 10 ? 4 : 2));
      priceEl.textContent = `$${price.toLocaleString('en-US', { minimumFractionDigits: Math.min(2, dec), maximumFractionDigits: dec })}`;
    }
  }

  // =========================================================================
  // 3. OVERLAYS (NATIVE CANVAS PRICE LINES + HTML BADGES)
  // =========================================================================
  updateLevelsOverlay(levels) {
    this.activeLevels = levels;

    // Native Canvas Price Lines: render strictly when an actual open position exists (never for 0-position developing setups)
    if (this.candleSeries && window.LightweightCharts) {
      if (this.entryPriceLine) {
        try { this.candleSeries.removePriceLine(this.entryPriceLine); } catch (e) {}
        this.entryPriceLine = null;
      }
      if (this.targetPriceLine) {
        try { this.candleSeries.removePriceLine(this.targetPriceLine); } catch (e) {}
        this.targetPriceLine = null;
      }
      if (this.slPriceLine) {
        try { this.candleSeries.removePriceLine(this.slPriceLine); } catch (e) {}
        this.slPriceLine = null;
      }

      if (!levels || levels.isOpenPosition !== true) {
        return;
      }

      if (typeof levels.entry === 'number') {
        this.entryPriceLine = this.candleSeries.createPriceLine({
          price: levels.entry,
          color: '#38bdf8',
          lineWidth: 2,
          lineStyle: window.LightweightCharts.LineStyle.Dashed,
          axisLabelVisible: true,
          title: 'ENTRY'
        });
      }
      if (levels && typeof levels.target === 'number') {
        this.targetPriceLine = this.candleSeries.createPriceLine({
          price: levels.target,
          color: '#10b981',
          lineWidth: 2,
          lineStyle: window.LightweightCharts.LineStyle.Solid,
          axisLabelVisible: true,
          title: 'TARGET'
        });
      }
      if (levels && typeof levels.stopLoss === 'number') {
        this.slPriceLine = this.candleSeries.createPriceLine({
          price: levels.stopLoss,
          color: '#f43f5e',
          lineWidth: 2,
          lineStyle: window.LightweightCharts.LineStyle.Solid,
          axisLabelVisible: true,
          title: 'STOP LOSS'
        });
      }
    }
  }
}
