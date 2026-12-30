import { useState } from 'react';
import { formatAmount, formatDateTime, formatPrice, formatTradeTime, priceDecimals } from '../utils/format';
import './Trades.css';
import './OrderBook.css'; // venue badge style
import { VENUE_INFO } from '../venues';
import { useMyTrades } from '../hooks/useMyTrades';
import Tooltip from './Tooltip.jsx';

/** Everyone's recent trades on this market, or only the connected wallet's own. */
export default function Trades({ trades, market, address, wallet, orders, empty }) {
  const [showMine, setShowMine] = useState(false);
  const mine = useMyTrades(showMine ? wallet : null, address, orders);
  const rows = showMine ? (wallet && mine?.trades) || [] : trades;
  const decimals = priceDecimals(market?.last ?? rows[0]?.price);

  let note = empty || 'No recent trades. New fills appear here live.';
  if (showMine) {
    if (!wallet) note = 'Connect your wallet to see your trades here.';
    else if (!mine) note = <span className="spinner" />;
    else if (mine.error) note = mine.error;
    else if (!mine.done) note = <><span className="spinner" /> Reading your wallet&apos;s history…</>;
    else note = `You haven't traded ${market?.symbol || 'this pair'} yet.`;
  }
  const about = (t) => {
    const when = formatDateTime(t.time);
    if (!showMine || !market) return when;
    return `${t.side === 'buy' ? 'Bought' : 'Sold'} ${formatAmount(t.size)} ${market.base.symbol} for ${formatAmount(t.size * t.price)} ${market.quote.symbol}${t.via === 'jupiter' ? ' through Jupiter' : ''}, ${when}`;
  };
  return (
    <>
      <div className="panel-title">
        <div className="tabs">
          <button type="button" className={`tab ${showMine ? '' : 'active'}`} onClick={() => setShowMine(false)}>Market trades</button>
          <button type="button" className={`tab ${showMine ? 'active' : ''}`} onClick={() => setShowMine(true)}>My trades</button>
        </div>
      </div>
      <div className="tr-head"><span>Price ({market?.quote.symbol || '—'})</span><span>Amount ({market?.base.symbol || '—'})</span><span>Time</span></div>
      <div className="tr-body">
        {!rows.length && <div className="tr-empty muted">{note}</div>}
        {rows.map((t, i) => {
          const cells = (
            <>
              <span className={`num ${t.side === 'buy' ? 'bid' : 'ask'}`}>
                {formatPrice(t.price, decimals)}
                {t.venue === 'archer' && <Tooltip text={VENUE_INFO.archer} underline={false}><span className="venue-badge archer">A</span></Tooltip>}
              </span>
              <span className="num">{formatAmount(t.size)}</span>
              <span className="num muted">{formatTradeTime(t.time)}</span>
            </>
          );
          // Live trades are inferred from book snapshots, so they have no single transaction to link.
          return t.signature
            ? <a key={`${t.signature}${i}`} className="tr-row" title={about(t)} href={`https://solscan.io/tx/${t.signature}`} target="_blank" rel="noreferrer">{cells}</a>
            : <div key={`${t.time}-${i}`} className="tr-row" title={about(t)}>{cells}</div>;
        })}
      </div>
    </>
  );
}
