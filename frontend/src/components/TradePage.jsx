import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useWallet } from '@solana/wallet-adapter-react';
import TopBar from './TopBar.jsx';
import MarketHeader from './MarketHeader.jsx';
import OrderBook from './OrderBook.jsx';
import Trades from './Trades.jsx';
import TradingViewChart from './TradingViewChart.jsx';
import ErrorBoundary from './ErrorBoundary.jsx';
import OrderForm from './OrderForm.jsx';
import AccountPanel from './AccountPanel.jsx';
import NoMarketPanel from './NoMarketPanel.jsx';
import MarketAbout from './MarketAbout.jsx';
import { isPairAddress, useMarketStream } from '../hooks/useMarketStream';
import { useAccount } from '../hooks/useAccount';
import { useReferencePrice } from '../hooks/useReferencePrice';
import { setPageTitle } from '../pageTitle';
import { formatPrice } from '../utils/format';
import { BRAND } from '../brand';
import './TradePage.css';

const MOBILE_TABS = ['Chart', 'Book', 'Trades'];

export default function TradePage() {
  const { address } = useParams();
  const { publicKey } = useWallet();
  const wallet = publicKey?.toBase58() || null;
  const { market, book, trades, onTrade, error } = useMarketStream(address);
  const { account, refresh } = useAccount(wallet, address);
  const reference = useReferencePrice(market?.address);
  const [pickedPrice, setPickedPrice] = useState(null);
  const [mobileTab, setMobileTab] = useState('Chart');
  const [orderAction, setOrderAction] = useState(null); // from the chart: { type: 'cancel'|'edit', order, price }
  const navigate = useNavigate();
  // A pair with no Manifest market: Jupiter only, the all-DEX chart, and no book or trades.
  const noMarket = isPairAddress(address);

  // The pair got a Manifest market since this link was made: show that market instead. (Right
  // after switching, `market` can still be the previous one, so the tokens must match the pair.)
  useEffect(() => {
    if (!noMarket || !market || market.noMarket) return;
    const [baseMint, quoteMint] = address.split('-');
    if (market.base.mint === baseMint && market.quote.mint === quoteMint) navigate(`/trade/${market.address}`, { replace: true });
  }, [noMarket, market, address, navigate]);

  useEffect(() => {
    if (market) {
      const price = market.last ? ` ${formatPrice(market.last)} ${market.quote.symbol}` : '';
      setPageTitle(`${market.symbol}${price} · ${BRAND}`);
    }
  }, [market]);

  // Clicking a book level fills the order form's price.
  const pickPrice = useCallback((price) => setPickedPrice({ price, at: Date.now() }), []);

  if (error && !market) {
    return (
      <div className="app">
        <TopBar />
        <div className="boot">Market not found. <a href="/">Go to SOL/USDC</a></div>
      </div>
    );
  }

  return (
    <div className="app trade-page">
      <div className="trade-workspace">
        <TopBar />
        <MarketHeader market={market} />
        <div className="mobile-tabs">
          {MOBILE_TABS.map(t => (
            <button key={t} type="button" className={`tab ${mobileTab === t ? 'active' : ''}`} onClick={() => setMobileTab(t)}>{t}</button>
          ))}
        </div>
        <main className={`trade-grid show-${mobileTab.toLowerCase()}`}>
          <section className="panel area-book">
            {noMarket ? <NoMarketPanel market={market} /> : <OrderBook book={book} market={market} reference={reference} orders={account?.orders} onPick={pickPrice} />}
          </section>
          <section className="panel area-chart">
            <ErrorBoundary name="chart">
            <TradingViewChart
              address={address}
              ammOnly={noMarket}
              onTrade={onTrade}
              orders={account?.orders}
              onCancelOrder={(order) => setOrderAction({ type: 'cancel', order, at: Date.now() })}
              onMoveOrder={(order, price) => setOrderAction({ type: 'edit', order, price, at: Date.now() })}
            />
            </ErrorBoundary>
          </section>
          <section className="panel area-form">
            <OrderForm market={market} book={book} reference={reference} account={account} pickedPrice={pickedPrice} onPlaced={refresh} />
          </section>
          <section className="panel area-trades">
            <Trades trades={trades} market={market} address={address} wallet={wallet} orders={account?.orders} empty={noMarket ? `No ${market?.symbol || ''} order book yet, so no trades to show here. The chart shows where it trades on other Solana DEXs.` : undefined} />
          </section>
          <section className="panel area-account">
            <AccountPanel account={account} market={market} wallet={wallet} onChange={refresh} action={orderAction} />
          </section>
        </main>
      </div>
      <MarketAbout market={market} address={address} />
    </div>
  );
}
