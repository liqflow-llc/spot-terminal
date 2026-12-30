import { useCallback, useEffect, useRef, useState } from 'react';
import { getJSON } from '../services/api';
import { getInitialMarket } from '../initialData';

/** "<baseMint>-<quoteMint>": a pair with no Manifest market, traded through Jupiter only. */
export const isPairAddress = (address) => /^[1-9A-HJ-NP-Za-km-z]{32,44}-[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address || '');
export const pairAddress = (baseMint, quoteMint) => `${baseMint}-${quoteMint}`;

/** Live data for one market: ticker, aggregated book and recent trades, over one EventSource. */
export function useMarketStream(address) {
  const [market, setMarket] = useState(() => getInitialMarket(address));
  const [book, setBook] = useState(null);
  const [trades, setTrades] = useState([]);
  const [error, setError] = useState(null);
  const tradeListeners = useRef(new Set());

  useEffect(() => {
    if (!address) return undefined;
    let closed = false;
    const initial = getInitialMarket(address);
    setMarket((prev) => (prev?.address === address ? prev : initial));
    setBook(null);
    setTrades([]);
    setError(null);

    getJSON(`/api/markets/${address}`)
      .then(m => !closed && setMarket(m))
      .catch(err => {
        if (closed) return;
        // Keep rendering server-hydrated market data when live refresh is blocked (e.g. crawlers
        // obeying robots.txt Disallow: /api/) or transiently unavailable; only fail on 404 or missing data.
        if (!initial || err?.status === 404) setError(err.message);
      });
    // A pair with no Manifest market ("<base>-<quote>") has no book or trades to stream.
    if (isPairAddress(address)) return () => { closed = true; };
    getJSON(`/api/markets/${address}/trades?limit=80`).then(r => !closed && setTrades(r.trades)).catch(() => {});

    // The server polls the chain for every open stream, so drop it while the tab is hidden and
    // reconnect (with a fresh book) when it's visible again.
    let es = null;
    const open = () => {
      if (es || closed) return;
      es = new EventSource(`/api/stream?market=${encodeURIComponent(address)}`);
      es.addEventListener('book', (e) => setBook(JSON.parse(e.data)));
      es.addEventListener('ticker', (e) => setMarket(JSON.parse(e.data)));
      es.addEventListener('trade', (e) => {
        const trade = JSON.parse(e.data);
        setTrades(ts => [trade, ...ts].slice(0, 120));
        // The chart is the Manifest market's own; Archer trades show in the list only.
        if (trade.venue !== 'archer') tradeListeners.current.forEach(fn => fn(trade));
      });
      // A batch of earlier trades (Archer's when its stream connects, or this market's from before
      // the server's own record): merge without duplicates.
      es.addEventListener('trades', (e) => {
        const batch = JSON.parse(e.data);
        setTrades(ts => {
          const seen = new Set(ts.map(t => `${t.signature}|${t.time}|${t.size}`));
          return [...ts, ...batch.filter(t => !seen.has(`${t.signature}|${t.time}|${t.size}`))]
            .sort((a, b) => b.time - a.time).slice(0, 120);
        });
      });
    };
    const close = () => {
      es?.close();
      es = null;
    };
    const onVisibility = () => (document.visibilityState === 'hidden' ? close() : open());
    if (document.visibilityState !== 'hidden') open();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      closed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      close();
    };
  }, [address]);

  /** Subscribe to live trades (used by the chart). Returns an unsubscribe function. */
  const onTrade = useCallback((fn) => {
    tradeListeners.current.add(fn);
    return () => tradeListeners.current.delete(fn);
  }, []);

  return { market, book, trades, onTrade, error };
}
