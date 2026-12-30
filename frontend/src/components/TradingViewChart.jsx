import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { createDatafeed, tickerFor } from '../services/datafeed';
import { formatAmount, priceDecimals } from '../utils/format';
import { isFilledCancel, isWaiting, leftOf, placedSize } from '../utils/orders';
import { createOrderBoxes } from './chartOrderBoxes';
import { reportError } from '../services/report';
import { useTheme } from '../theme';
import './TradingViewChart.css';

// Without the licensed bundle (a fresh clone of the open-source repo), the free chart instead.
const LightweightChart = lazy(() => import('./LightweightChart.jsx'));

// The Advanced Charts library is a licensed static bundle served from /charting_library/
// (copied in by scripts/setup-charting-library.sh). It loads its own chunks at runtime,
// so it is script-tag loaded rather than bundled by Vite. Not every install has it (it can't be
// redistributed): when it doesn't load, the page uses LightweightChart.jsx.
const LIBRARY_PATH = '/charting_library/';

let libraryPromise = null;
function loadLibrary() {
  if (window.TradingView?.widget) return Promise.resolve();
  libraryPromise ||= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `${LIBRARY_PATH}charting_library.standalone.js`;
    script.async = true;
    script.onload = () => (window.TradingView?.widget ? resolve() : reject(new Error('Charting library did not initialise')));
    script.onerror = () => {
      libraryPromise = null;
      reject(new Error('Failed to load the charting library'));
    };
    document.head.appendChild(script);
  });
  return libraryPromise;
}

// Chart colours per site theme (TradingView can't read our CSS variables).
const CHART_THEME = {
  dark: { bg: '#12161c', grid: 'rgba(255,255,255,0.04)', text: '#8a94a3', line: '#232a33' },
  light: { bg: '#ffffff', grid: 'rgba(0,0,0,0.06)', text: '#5a6575', line: '#e2e6ec' },
};
const overridesFor = (theme) => ({
  'paneProperties.background': CHART_THEME[theme].bg,
  'paneProperties.backgroundType': 'solid',
  'paneProperties.vertGridProperties.color': CHART_THEME[theme].grid,
  'paneProperties.horzGridProperties.color': CHART_THEME[theme].grid,
  'scalesProperties.textColor': CHART_THEME[theme].text,
  'scalesProperties.lineColor': CHART_THEME[theme].line,
  'mainSeriesProperties.candleStyle.upColor': '#2ebd85',
  'mainSeriesProperties.candleStyle.downColor': '#f6465d',
  'mainSeriesProperties.candleStyle.borderUpColor': '#2ebd85',
  'mainSeriesProperties.candleStyle.borderDownColor': '#f6465d',
  'mainSeriesProperties.candleStyle.wickUpColor': '#2ebd85',
  'mainSeriesProperties.candleStyle.wickDownColor': '#f6465d',
});

const DISABLED_FEATURES = [
  'header_symbol_search',
  'header_compare',
  'header_saveload',
  'symbol_search_hot_key',
  'popup_hints',
];

const BID = '#2ebd85', ASK = '#f6465d', MUTED = '#6f7a89';
const isFilled = (o) => o.status === 'claimed' || isWaiting(o) || isFilledCancel(o);
const SHOW_TRADES_KEY = 'spot.chartTrades'; // 'off': no arrows for the wallet's past trades
const savedShowTrades = () => { try { return localStorage.getItem(SHOW_TRADES_KEY) !== 'off'; } catch { return true; } };
const LINE_STATUSES = new Set(['open', 'expired', 'placing', 'replacing']);

export default function TradingViewChart({ address, ammOnly = false, realChart = false, onTrade, orders = [], onCancelOrder, onMoveOrder }) {
  const containerRef = useRef(null);
  const widgetRef = useRef(null);
  const readyRef = useRef(false);
  const onTradeRef = useRef(onTrade);
  const addressRef = useRef(address); // the market we should show
  const shownRef = useRef(null);      // the market the chart was last told to show
  const [error, setError] = useState(null);
  // Which chart: the pair's price across every Solana DEX (the default), or the Manifest book's own
  // trades, or (markets with `realChart`) what the pair really traded at by any route. Only the visitor's click changes it, never the market's data. A pair with no Manifest
  // market (ammOnly) has only the all-DEX chart.
  const [chosenSource, setSource] = useState('amm');
  const source = ammOnly || (chosenSource === 'real' && !realChart) ? 'amm' : chosenSource;
  const ticker = tickerFor(address, source);
  const ammOnlyRef = useRef(ammOnly);
  ammOnlyRef.current = ammOnly;
  const toggleRef = useRef(null);
  const tradesBtnRef = useRef(null);
  const [showTrades, setShowTrades] = useState(savedShowTrades);
  const { theme } = useTheme();
  const themeRef = useRef(theme);    // the theme the chart is showing
  const [ready, setReady] = useState(0); // bumps when the chart is ready or shows a new market
  const linesRef = useRef(new Map());     // order id -> { key, line }   (open orders)
  const fillsRef = useRef(new Map());     // order id -> shape           (filled orders)
  const boxesRef = useRef(null);          // the boxes on those lines (drag, ✕)
  const handlersRef = useRef({});
  handlersRef.current = { onCancelOrder, onMoveOrder };
  onTradeRef.current = onTrade;
  addressRef.current = ticker; // the symbol the chart should show

  // Create the widget once; market changes are applied with setSymbol below.
  const startedRef = useRef(false);
  const generationRef = useRef(0); // bumped on unmount: a library load still in flight then gives up
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    const generation = ++generationRef.current;
    const gone = () => generationRef.current !== generation;
    const datafeed = createDatafeed((_address, fn) => onTradeRef.current(fn));
    loadLibrary().then(() => {
      if (gone() || !containerRef.current) return;
      const widget = new window.TradingView.widget({
        container: containerRef.current,
        library_path: LIBRARY_PATH,
        datafeed,
        symbol: (shownRef.current = addressRef.current),
        interval: '60',
        locale: 'en',
        theme: themeRef.current,
        autosize: true,
        timezone: 'Etc/UTC',
        disabled_features: DISABLED_FEATURES,
        enabled_features: ['hide_left_toolbar_by_default'],
        overrides: overridesFor(themeRef.current),
        loading_screen: { backgroundColor: CHART_THEME[themeRef.current].bg, foregroundColor: '#4c8dff' },
      });
      widgetRef.current = widget;
      // The chart switch, in TradingView's own toolbar.
      widget.headerReady().then(() => {
        if (gone()) return;
        const btn = widget.createButton({ align: 'left' });
        btn.setAttribute('title', 'Manifest: trades on the order book your limit orders rest on. All DEXs: the price of this pair across every Solana DEX (Jupiter), which can pass your limit price briefly without filling it.');
        btn.style.cursor = 'pointer';
        // Each name picks its own chart; clicking the one that's on, or between them, changes nothing.
        btn.addEventListener('click', (e) => { const picked = e.target.closest?.('[data-source]')?.dataset.source; if (picked && !ammOnlyRef.current) setSource(picked); });
        toggleRef.current = btn;
        const trades = widget.createButton({ align: 'left' });
        trades.style.cursor = 'pointer';
        trades.addEventListener('click', () => setShowTrades(on => !on));
        tradesBtnRef.current = trades;
        setReady(r => r + 1);
      }).catch(err => reportError('chart_toggle_failed', err));
      widget.onChartReady(() => {
        readyRef.current = true;
        // The market may have changed while the first chart was still loading.
        if (shownRef.current !== addressRef.current) widget.activeChart().setSymbol((shownRef.current = addressRef.current));
        setReady(r => r + 1);
      });
    }).catch(err => !gone() && setError(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => () => {
    generationRef.current++;
    startedRef.current = false;
    readyRef.current = false;
    boxesRef.current?.destroy();
    boxesRef.current = null;
    widgetRef.current?.remove();
    widgetRef.current = null;
  }, []);

  // Follow the site's light/dark setting. Our colours are re-applied whenever the chart is ready,
  // because TradingView restores the pane colours it saved from an earlier visit over `overrides`.
  useEffect(() => {
    const widget = widgetRef.current;
    if (!widget || !readyRef.current) return;
    const switching = themeRef.current !== theme;
    themeRef.current = theme;
    (switching ? widget.changeTheme(theme, { disableUndo: true }) : Promise.resolve())
      .then(() => widget.applyOverrides(overridesFor(theme)))
      .catch(err => reportError('chart_theme_failed', err));
  }, [theme, ready]);

  useEffect(() => {
    const widget = widgetRef.current;
    if (widget && readyRef.current && shownRef.current !== ticker) {
      widget.activeChart().setSymbol((shownRef.current = ticker), () => setReady(r => r + 1));
    }
  }, [ticker]);

  // The switch's label shows both charts, the current one highlighted.
  useEffect(() => {
    const btn = toggleRef.current;
    if (!btn) return;
    const on = 'font-weight:600;color:#4c8dff', off = 'opacity:.7';
    if (ammOnly) {
      btn.style.cursor = 'default';
      btn.setAttribute('title', 'No Manifest market for this pair yet, so this is its price across every Solana DEX (Jupiter).');
      btn.innerHTML = `<span style="${on}">All DEXs</span><span style="opacity:.6;padding-left:6px">· no Manifest market yet</span>`;
      return;
    }
    btn.style.cursor = 'pointer';
    btn.setAttribute('title', 'Manifest: trades on the order book your limit orders rest on. All DEXs: the price of this pair across every Solana DEX (Jupiter), which can pass your limit price briefly without filling it.'
      + (realChart ? ' Real trades: what this pair really traded at: its own pools and Manifest, plus the price through SOL (how most buyers arrive). No USD prices, no dust trades.' : ''));
    btn.innerHTML = `<span data-source="manifest" style="${source === 'manifest' ? on : off}">Manifest</span>`
      + '<span style="opacity:.5;padding:0 6px">|</span>'
      + `<span data-source="amm" style="${source === 'amm' ? on : off}">All DEXs</span>`
      + (realChart ? `<span style="opacity:.5;padding:0 6px">|</span><span data-source="real" style="${source === 'real' ? on : off}">Real trades</span>` : '');
  }, [source, ammOnly, realChart, ready]);

  // The switch for the arrows that mark the wallet's past trades; there once it has any here.
  const hasTrades = (orders || []).some(o => o.market === address && isFilled(o));
  useEffect(() => {
    const btn = tradesBtnRef.current;
    if (!btn) return;
    // TradingView wraps the button (and its divider): hide all of it.
    const slot = btn.closest('[class*="group-"]') || btn;
    slot.style.display = hasTrades ? '' : 'none';
    btn.setAttribute('aria-pressed', String(showTrades));
    btn.setAttribute('title', `${showTrades ? 'Hide' : 'Show'} the arrows marking your past trades`);
    btn.innerHTML = `<span style="${showTrades ? 'font-weight:600;color:#4c8dff' : 'opacity:.7'}">My trades: ${showTrades ? 'on' : 'off'}</span>`;
  }, [showTrades, hasTrades, ready]);
  useEffect(() => {
    try {
      if (showTrades) localStorage.removeItem(SHOW_TRADES_KEY); else localStorage.setItem(SHOW_TRADES_KEY, 'off');
    } catch { /* storage unavailable: lasts until the page closes */ }
  }, [showTrades]);

  // The wallet's open orders as price lines (drag to change the price, ✕ to cancel), filled ones
  // as "Sold" / "Bought" lines until they're collected (✕ collects), and its
  // filled orders as buy/sell markers.
  useEffect(() => {
    const widget = widgetRef.current;
    if (!widget || !readyRef.current) return;
    try {
      drawOrders(widget.activeChart());
    } catch (err) {
      reportError('chart_orders_failed', err); // drawing orders is a nicety; never break the chart
    }
  }, [orders, address, ready, theme, showTrades]);

  // Our licence is Advanced Charts: the Trading Platform's order lines aren't available, so open
  // orders are plain horizontal-line drawings with a box of ours on each (chartOrderBoxes.js; drag
  // either to change the price), and fills are arrows.
  function drawOrders(chart) {
    const here = (orders || []).filter(o => o.market === address);
    const open = new Map(here.filter(o => LINE_STATUSES.has(o.status) || isWaiting(o)).map(o => [o.id, o]));
    const filled = new Map(here.filter(o => showTrades && isFilled(o)).map(o => [o.id, o]));
    const removeEntity = (id) => { try { chart.removeEntity(id); } catch { /* already gone */ } };

    for (const [id, entry] of linesRef.current) {
      const o = open.get(id);
      if (!o || entry.key !== lineKey(o, address)) {
        if (entry.entityId) removeEntity(entry.entityId);
        entry.dead = true;
        linesRef.current.delete(id);
      }
    }
    for (const o of open.values()) {
      if (linesRef.current.has(o.id)) continue;
      const entry = { key: lineKey(o, address), entityId: null, order: o };
      linesRef.current.set(o.id, entry);
      const color = o.status === 'expired' ? MUTED : o.side === 'buy' ? BID : ASK;
      chart.createShape({ price: o.price }, {
        shape: 'horizontal_line',
        // Orders found only on-chain can't be edited here (no payout of ours to replace).
        lock: o.status !== 'open' || o.source === 'chain' || isWaiting(o),
        disableSave: true,
        disableUndo: true,
        overrides: { linecolor: color, linestyle: 2, linewidth: 1 },
      }).then((entityId) => {
        if (entry.dead) { removeEntity(entityId); return; }
        entry.entityId = entityId;
      }).catch(() => linesRef.current.delete(o.id));
    }
    drawBoxes([...open.values()]);

    for (const [id, holder] of fillsRef.current) {
      if (!filled.has(id) || holder.address !== address) {
        if (holder.entityId) removeEntity(holder.entityId);
        holder.dead = true;
        fillsRef.current.delete(id);
      }
    }
    for (const o of filled.values()) {
      if (fillsRef.current.has(o.id)) continue;
      const holder = { address, entityId: null };
      fillsRef.current.set(o.id, holder);
      const buy = o.side === 'buy';
      chart.createShape({ time: Math.floor((o.filledAt || o.almostFilledAt || o.claimedAt || o.updatedAt || o.createdAt) / 1000), price: o.price }, {
        shape: buy ? 'arrow_up' : 'arrow_down',
        text: `${buy ? 'Bought' : 'Sold'} ${formatQty(placedSize(o))}`, // what sold at this price; earlier fills were at others
        lock: true,
        disableSelection: true,
        disableSave: true,
        disableUndo: true,
        overrides: { color: buy ? BID : ASK, arrowColor: buy ? BID : ASK, fontsize: 11 },
      }).then((entityId) => {
        if (holder.dead) { removeEntity(entityId); return; }
        holder.entityId = entityId;
      }).catch(() => fillsRef.current.delete(o.id));
    }
  }

  function drawBoxes(open) {
    boxesRef.current ||= createOrderBoxes({
      getChart: () => (readyRef.current ? widgetRef.current?.activeChart() : null),
      getDocument: () => containerRef.current?.querySelector('iframe')?.contentDocument,
      onMove: (id, price) => { const o = linesRef.current.get(id)?.order; if (o) handlersRef.current.onMoveOrder?.(o, price); },
      onCancel: (id) => { const o = linesRef.current.get(id)?.order; if (o) handlersRef.current.onCancelOrder?.(o); },
    });
    boxesRef.current.set(open.map((o) => {
      const expired = o.status === 'expired', waiting = isWaiting(o), resting = o.status === 'open' && !waiting;
      const side = o.side === 'buy' ? (waiting ? 'Bought' : 'Buy') : (waiting ? 'Sold' : 'Sell');
      return {
        id: o.id,
        key: `${lineKey(o, address)}|${theme}`,
        label: `${side}${expired ? ' · expired' : resting || waiting ? '' : '…'}`,
        quantity: formatQty(waiting ? o.size : leftOf(o)),
        color: expired ? MUTED : o.side === 'buy' ? BID : ASK,
        background: CHART_THEME[theme].bg,
        movable: resting && o.source !== 'chain',
        cancelTitle: expired || waiting ? 'Collect to your wallet' : resting ? 'Cancel order' : null,
        // Follows the line while that is being dragged.
        getPrice: () => {
          const entityId = linesRef.current.get(o.id)?.entityId;
          try {
            const at = entityId && widgetRef.current.activeChart().getShapeById(entityId).getPoints()[0]?.price;
            return at > 0 ? at : o.price;
          } catch {
            return o.price;
          }
        },
      };
    }));
  }

  // Dragging an order's line opens the edit dialog at the new price; the line snaps back until
  // the edit is signed (then it's redrawn at the new price).
  useEffect(() => {
    const widget = widgetRef.current;
    if (!widget || !readyRef.current) return undefined;
    const onDrawing = (entityId, type) => {
      if (type !== 'points_changed') return;
      for (const [id, entry] of linesRef.current) {
        if (entry.entityId !== entityId) continue;
        let price = null;
        try {
          price = widget.activeChart().getShapeById(entityId).getPoints()[0]?.price;
        } catch { /* shape gone */ }
        // Once the chart is done with this drag: removing its line mid-event throws inside it.
        setTimeout(() => { try { widget.activeChart().removeEntity(entityId); } catch { /* ignore */ } }, 0);
        entry.dead = true;
        linesRef.current.delete(id);
        setReady(r => r + 1); // redraw at the order's real price
        if (price > 0 && Math.abs(price / entry.order.price - 1) > 1e-6) handlersRef.current.onMoveOrder?.(entry.order, Number(price.toFixed(priceDecimals(price))));
        return;
      }
    };
    widget.subscribe('drawing_event', onDrawing);
    return () => {
      try { widget.unsubscribe('drawing_event', onDrawing); } catch { /* widget gone */ }
    };
    // Again on every bump: the first can be the toolbar's, before the chart itself is ready.
  }, [ready]);

  return (
    <div className="tv-wrap">
      {error ? (
        <Suspense fallback={<div className="tv-error"><span className="spinner" /></div>}>
          <LightweightChart address={address} ammOnly={ammOnly} realChart={realChart} onTrade={onTrade} orders={orders} />
        </Suspense>
      ) : <div ref={containerRef} className="tv-container" />}
    </div>
  );
}

const lineKey = (o, address) => `${address}|${o.price}|${leftOf(o)}|${o.status}`;
const formatQty = (n) => formatAmount(n);
