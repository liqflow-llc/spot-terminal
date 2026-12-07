import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getInitialRelatedMarkets } from '../initialData';
import { getJSON } from '../services/api';
import { formatPct, formatPrice, formatUsd } from '../utils/format';
import { BRAND } from '../brand';

/** Visible, semantic per-market overview below the trading grid (survives React hydration). */
export default function MarketAbout({ market, address }) {
  const [related, setRelated] = useState(() => getInitialRelatedMarkets() || []);

  useEffect(() => {
    if (related.length > 0) return undefined;
    let live = true;
    getJSON('/api/markets?limit=25')
      .then((r) => {
        if (!live || !Array.isArray(r?.markets)) return;
        setRelated(r.markets.map((m) => ({
          address: m.address,
          symbol: m.symbol,
          baseName: m.base?.name || m.base?.symbol || '',
        })));
      })
      .catch(() => {});
    return () => { live = false; };
  }, [related.length]);

  if (!market) return null;

  const baseName = market.base.name || market.base.symbol;
  const quoteName = market.quote.name || market.quote.symbol;
  const otherMarkets = related.filter((m) => m.address !== market.address).slice(0, 24);

  const facts = [
    market.last != null && `Last price ${formatPrice(market.last)} ${market.quote.symbol}`,
    market.change24h != null && `${formatPct(market.change24h)} over 24 hours`,
    market.volume24hUsd != null && `${formatUsd(market.volume24hUsd)} traded in the last 24 hours`,
    market.bestBid != null && market.bestAsk != null && `best bid ${formatPrice(market.bestBid)}, best ask ${formatPrice(market.bestAsk)}`,
    market.orders != null && !market.noMarket && `${market.orders} open limit ${market.orders === 1 ? 'order' : 'orders'} on book`,
  ].filter(Boolean);

  return (
    <article className="market-about" aria-label={`About ${market.symbol}`}>
      <div className="market-about-inner">
        <div className="market-about-main">
          <h1>{baseName} ({market.symbol}) order book on Solana</h1>
          {facts.length > 0 && <p className="market-about-summary">{facts.join('; ')}.</p>}
          <p className="market-about-desc">
            {market.noMarket
              ? `Swap ${baseName} (${market.base.symbol}) against ${quoteName} (${market.quote.symbol}) on Solana via Jupiter, or create a zero-fee Manifest on-chain order book on ${BRAND}.`
              : `Trade ${baseName} (${market.base.symbol}) against ${quoteName} (${market.quote.symbol}) on a Solana on-chain order book with zero trading fees. Limit orders on ${BRAND} run on Manifest and settle directly to your wallet when they fill.`}
          </p>
          <dl className="market-about-facts">
            <div>
              <dt>Base token</dt>
              <dd>{baseName} ({market.base.symbol})</dd>
            </div>
            <div>
              <dt>Token mint</dt>
              <dd className="mono">
                <a href={`https://solscan.io/token/${market.base.mint}`} target="_blank" rel="noreferrer">{market.base.mint}</a>
              </dd>
            </div>
            <div>
              <dt>Quote token</dt>
              <dd>{quoteName} ({market.quote.symbol})</dd>
            </div>
            {!market.noMarket && (
              <div>
                <dt>Market account</dt>
                <dd className="mono">{market.address || address}</dd>
              </div>
            )}
            <div>
              <dt>Venue</dt>
              <dd>{market.noMarket ? 'Jupiter (no Manifest book yet)' : 'Manifest on-chain order book'}</dd>
            </div>
            <div>
              <dt>Trading fee</dt>
              <dd>0% (Solana network fees only)</dd>
            </div>
          </dl>
        </div>

        {otherMarkets.length > 0 && (
          <nav className="market-about-nav" aria-label="Other active markets">
            <h2>Other active markets</h2>
            <ul>
              {otherMarkets.map((m) => (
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
          <Link to="/">All Solana order books</Link>
          <Link to="/terms">Terms of Service</Link>
          <Link to="/privacy">Privacy Policy</Link>
        </footer>
      </div>
    </article>
  );
}
