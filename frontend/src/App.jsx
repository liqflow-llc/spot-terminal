import { useEffect, useState } from 'react';
import { Link, Navigate, Route, Routes, useSearchParams } from 'react-router-dom';
import TradePage from './components/TradePage.jsx';
import { lazy, Suspense } from 'react';
// Pages most visits never open load on demand.
const AccountPage = lazy(() => import('./components/AccountPage.jsx'));
const Terms = lazy(() => import('./legal/Terms.jsx'));
const Privacy = lazy(() => import('./legal/Privacy.jsx'));
const pageFallback = <div className="boot"><span className="spinner" /></div>;
import { getJSON } from './services/api';
import { getInitialHomeMarkets } from './initialData';
import { BRAND } from './brand';
import { useBrandTitleWhileConnecting } from './pageTitle';

/** Fallback directory view when /api/ is blocked (e.g. crawlers obeying robots.txt) or unreachable. */
function HomeFallback() {
  const markets = getInitialHomeMarkets() || [];
  return (
    <article className="ssr-article">
      <h1>{BRAND}: Solana order books</h1>
      <p>Trade Solana tokens on on-chain order books with zero trading fees. Limit orders cost no fees; market orders get the best price across Solana.</p>
      {markets.length > 0 && (
        <nav className="market-about-nav" aria-label="Most active markets">
          <h2>Most active markets</h2>
          <ul>
            {markets.map((m) => (
              <li key={m.address}>
                <Link to={`/trade/${m.address}`}>
                  {m.symbol}{m.baseName ? ` (${m.baseName})` : ''}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      )}
      <footer className="market-about-footer">
        <Link to="/terms">Terms of Service</Link>
        <Link to="/privacy">Privacy Policy</Link>
      </footer>
    </article>
  );
}

/** Send "/" to the busiest verified market. */
function DefaultMarket() {
  const [target, setTarget] = useState(null);
  useEffect(() => {
    getJSON('/api/markets?q=SOL/USDC&limit=1')
      .then(r => setTarget(r.markets[0]?.address || ''))
      .catch(() => setTarget(''));
  }, []);
  // As tall as the trading page that follows, so nothing moves when it opens.
  if (target === null) return <div className="app"><div className="trade-workspace"><div className="boot"><span className="spinner" /> Loading markets…</div></div></div>;
  if (!target) return <HomeFallback />;
  return <Navigate to={`/trade/${target}`} replace />;
}

/** Old juporderbook.com links: /orderbook?token=<symbol or mint> -> that token's busiest market. */
function LegacyOrderbook() {
  const [params] = useSearchParams();
  const token = params.get('token') || '';
  const [target, setTarget] = useState(null);
  useEffect(() => {
    getJSON(`/api/markets?q=${encodeURIComponent(token)}&limit=1`)
      .then(r => setTarget(r.markets[0]?.address || ''))
      .catch(() => setTarget(''));
  }, [token]);
  if (target === null) return <div className="boot"><span className="spinner" /> Loading…</div>;
  return target ? <Navigate to={`/trade/${target}`} replace /> : <Navigate to="/" replace />;
}

export default function App() {
  useBrandTitleWhileConnecting();
  return (
    <Routes>
      <Route path="/" element={<DefaultMarket />} />
      <Route path="/trade/:address" element={<TradePage />} />
      <Route path="/account" element={<Suspense fallback={pageFallback}><AccountPage /></Suspense>} />
      <Route path="/terms" element={<Suspense fallback={pageFallback}><Terms /></Suspense>} />
      <Route path="/privacy" element={<Suspense fallback={pageFallback}><Privacy /></Suspense>} />
      <Route path="/orderbook" element={<LegacyOrderbook />} />
      <Route path="*" element={<DefaultMarket />} />
    </Routes>
  );
}
