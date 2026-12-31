import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import { useToast } from './Toasts.jsx';
import { getJSON, postJSON } from '../services/api';
import { explorerTx, isUserRejection } from '../services/signing';
import { useSign } from '../hooks/useSign';
import { formatAmount, formatDateTime, formatPrice } from '../utils/format';
import { filledOf, isDustLeft, isFilledCancel, isWaiting, leftOf } from '../utils/orders';
import { reportError } from '../services/report';
import './AccountPanel.css';
import EditOrderModal from './EditOrderModal.jsx';
import CollectAllButton from './CollectAllButton.jsx';
import SettleAllModal from './SettleAllModal.jsx';

// Orders that still hold something: resting, or filled and waiting for a withdraw ('unclaimed').
const OPEN = new Set(['placing', 'open', 'unclaimed', 'claiming', 'expired', 'replacing']);
const TABS = ['Open orders', 'Order history', 'Balances'];

const STATUS = {
  placing: 'Placing',
  open: 'Open',
  unclaimed: 'Filled · withdraw',
  claiming: 'Paying out',
  claimed: 'Filled · paid to wallet',
  cancelled: 'Cancelled',
  closed: 'Closed',
  failed: 'Failed',
  claim_failed: 'Filled · withdraw needed',
  expired: 'Expired · withdraw',
  replacing: 'Updating',
  filled: 'Filled',
};
// Trades from the wallet's history that weren't resting orders: a Jupiter swap names the DEXs it
// went through (Manifest included), a Manifest market order its venue.
const tradeLabel = (t) => {
  if (t.venue !== 'jupiter') return 'Market · Manifest';
  const dexes = t.dexes || [];
  return `Swap · Jupiter${dexes.length ? ` (${dexes.slice(0, 2).join(', ')}${dexes.length > 2 ? ` +${dexes.length - 2}` : ''})` : ''}`;
};
const placedThrough = (o) => (o.app ? `Placed through ${o.app}.` : '');
const HISTORY_POLL_MS = 5000;

export default function AccountPanel({ account, market, wallet, onChange, action }) {
  const sign = useSign();
  const { setVisible } = useWalletModal();
  const toast = useToast();
  const [tab, setTab] = useState(TABS[0]);
  const [busy, setBusy] = useState(null);
  const [editing, setEditing] = useState(null);
  const [cancelling, setCancelling] = useState(null); // Cancel all's dialog: { market } (null: every market)
  const [allMarkets, setAllMarkets] = useState(true); // open orders: every market, or only this one

  const orders = account?.orders || [];
  // An edited order is one order: only its latest version is listed, with everything it filled.
  const open = orders.filter(o => OPEN.has(o.status) && !o.replacedBy);
  const shownOpen = allMarkets ? open : open.filter(o => o.market === market?.address);
  const elsewhere = open.length - shownOpen.length;

  // History: this server's records, plus what the chain shows (orders placed anywhere, and Jupiter
  // and Manifest market trades), read in the background the first time (see /api/history).
  const [chain, setChain] = useState(null);
  useEffect(() => {
    if (!wallet || tab !== 'Order history') return undefined;
    let live = true, timer = null;
    const load = () => getJSON(`/api/history?wallet=${wallet}`)
      .then((r) => {
        if (!live) return;
        setChain(r);
        if (!r.scan?.done) timer = setTimeout(load, HISTORY_POLL_MS);
      })
      .catch(() => live && setChain(c => c || { orders: [], trades: [], scan: { done: true, failed: true } }));
    load();
    return () => { live = false; clearTimeout(timer); };
  }, [wallet, tab]);
  useEffect(() => setChain(null), [wallet]);
  const recorded = new Set(orders.filter(o => o.sequenceNumber).map(o => `${o.market}:${o.sequenceNumber}`));
  const history = [
    // Not the attempts that never reached the market (approved too late, say): nothing happened.
    ...orders.filter(o => !OPEN.has(o.status) && !o.replacedBy && o.status !== 'failed'),
    ...(chain?.orders || []).filter(o => !OPEN.has(o.status) && !recorded.has(`${o.market}:${o.sequenceNumber}`)),
    ...(chain?.trades || []).map(t => ({ ...t, status: 'trade', filled: t.size })),
  ].map(o => (isFilledCancel(o) ? { ...o, status: 'filled' } : o))
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));

  async function run(key, request, successTitle) {
    setBusy(key);
    try {
      const prepare = () => postJSON(request.url, { wallet, ...request.body });
      const res = await sign(await prepare(), prepare);
      toast({ kind: 'success', title: successTitle, link: explorerTx(res.signature) });
      onChange?.();
    } catch (err) {
      if (isUserRejection(err)) toast({ title: 'Cancelled in wallet' });
      else {
        toast({ kind: 'error', title: 'Failed', message: err.message });
        reportError(`${request.url.split('/').pop()}_failed`, err, { wallet, market: market?.address });
      }
    } finally {
      setBusy(null);
    }
  }

  const cancel = (o) => run(o.id, { url: '/api/orders/cancel', body: { orderId: o.id } },
    o.status === 'expired' ? 'Withdrawn to wallet' : isDustLeft(o) ? 'Collected to wallet' : 'Order cancelled, funds returned');
  // Actions started from the chart's order lines.
  useEffect(() => {
    if (!action) return;
    if (action.type === 'cancel') (action.order.status === 'unclaimed' ? collect : cancel)(action.order);
    else if (action.type === 'edit' && action.order.status === 'open') setEditing({ ...action.order, initialPrice: action.price });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action]);
  // A filled order's proceeds: withdraws everything waiting on its market.
  const collect = (o) => run(o.id, { url: '/api/orders/withdraw', body: { market: o.market } }, 'Withdrawn to wallet');
  // What open orders have filled so far can be collected while they keep trading. It's one pot per
  // market, so one row per market gets the button: the one that filled, unless a row there already
  // collects everything (a finished or expired order's).
  const collectOn = new Map(); // order id -> [{ symbol, amount }]
  for (const [address, tokens] of Object.entries(account?.waiting || {})) {
    const rows = shownOpen.filter(o => o.market === address);
    if (rows.some(o => isWaiting(o) || o.status === 'expired')) continue;
    const resting = rows.filter(o => o.status === 'open');
    const row = resting.find(o => o.remaining < o.size) || resting[0];
    if (row) collectOn.set(row.id, tokens);
  }
  const collectPartial = (o) => run(`partial:${o.id}`, { url: '/api/orders/withdraw', body: { market: o.market } }, 'Collected to wallet');
  // Cancel all covers what's listed: every market's orders, or this one's.
  const cancellable = shownOpen.filter(o => o.status === 'open' || o.status === 'expired');
  const withdraw = () => run('withdraw', { url: '/api/orders/withdraw', body: { market: market.address } }, 'Withdrawn to wallet');

  return (
    <>
      <div className="panel-title">
        <div className="tabs">
          {TABS.map(t => (
            <button key={t} type="button" className={`tab ${tab === t ? 'active' : ''}`} onClick={() => setTab(t)}>
              {t}{t === 'Open orders' && shownOpen.length ? ` (${shownOpen.length})` : ''}
            </button>
          ))}
        </div>
        <div className="ap-title-actions">
        {tab === 'Open orders' && wallet && (
          <label className="ap-check" title="Show your open orders on every market, not only this one">
            <input type="checkbox" checked={allMarkets} onChange={e => setAllMarkets(e.target.checked)} /> All Markets
          </label>
        )}
        {tab === 'Open orders' && wallet && (
          <CollectAllButton wallet={wallet} collectable={account ? account.collectable : null} disabled={!!busy} onDone={onChange} />
        )}
        {tab === 'Open orders' && cancellable.length > 1 && (
          <button type="button" className="btn small" disabled={!!busy} onClick={() => setCancelling({ market: allMarkets ? null : market?.address })} title={`Cancel every open order ${allMarkets ? 'on every market' : 'on this market'} and return the funds`}>
            {`Cancel all (${cancellable.length})`}
          </button>
        )}
        </div>
      </div>
      <div className="ap-body">
        {!wallet ? (
          <div className="ap-empty">
            <button type="button" className="btn" onClick={() => setVisible(true)}>Connect wallet</button>
            <span className="muted">to see your orders and balances</span>
          </div>
        ) : !account ? (
          <div className="ap-empty"><span className="spinner" /></div>
        ) : tab === 'Balances' ? (
          <Balances account={account} market={market} onWithdraw={withdraw} busy={busy === 'withdraw'} />
        ) : (
          <OrdersTable
            orders={tab === 'Open orders' ? shownOpen : history}
            market={market}
            onCancel={tab === 'Open orders' ? cancel : null}
            onCollect={collect}
            collectOn={collectOn}
            onCollectPartial={collectPartial}
            onEdit={tab === 'Open orders' ? setEditing : null}
            busy={busy}
            empty={tab === 'Open orders' ? (elsewhere ? `No open orders on this market (${elsewhere} on other markets)` : 'No open orders') : chain && !chain.scan?.done ? 'Reading your history from the blockchain…' : 'No past orders yet'}
          />
        )}
        {wallet && account && tab === 'Order history' && chain?.scan && (
          <div className="ap-note muted">
            {chain.scan.failed ? 'Couldn\'t read your on-chain history right now.'
              : !chain.scan.done ? <><span className="spinner" /> Reading your history from the blockchain ({chain.scan.scanned} transactions so far)…</>
              : `Includes your orders and swaps from the blockchain over the last ${chain.scan.sinceDays} days, wherever you placed them.`}
          </div>
        )}
      </div>
      {cancelling && wallet && <SettleAllModal key={wallet} mode="cancel" wallet={wallet} market={cancelling.market} onClose={() => setCancelling(null)} onDone={onChange} />}
      {editing && <EditOrderModal order={{ ...editing, remaining: (orders.find(o => o.id === editing.id) || editing).remaining }} onClose={() => setEditing(null)} onDone={onChange} />}
    </>
  );
}

/** "3h 20m" / "2d 4h" until an order expires, or null. */
function expiresIn(o) {
  if (!o.expiresAt) return null;
  const m = Math.max(1, Math.floor((o.expiresAt - Date.now()) / 60000));
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}

function OrdersTable({ orders, market, onCancel, onCollect, collectOn, onCollectPartial, onEdit, busy, empty }) {
  if (!orders.length) return <div className="ap-empty muted">{empty}</div>;
  return (
    <table className="ap-table">
      <thead>
        <tr>
          <th>Time</th><th>Pair</th><th>Side</th><th className="r">Price</th>
          {onCancel ? <th className="r" title="What's left to fill">Remaining</th> : <th className="r">Amount</th>}
          <th className="r">Filled</th><th>Status</th>{onCancel && <th>Expires</th>}<th />
        </tr>
      </thead>
      <tbody>
        {orders.map(o => {
          const filled = filledOf(o);
          const share = filled == null || !o.size ? null : `${Math.max(0, Math.min(100, filled / o.size * 100)).toFixed(1)}%`;
          const earlier = o.earlierFills?.map(f => `${formatAmount(f.size)} at ${formatPrice(f.price)}`).join(', ');
          const link = o.claimSignature || o.cancelSignature || o.placeSignature || o.signature;
          return (
            <tr key={o.id} className={o.market === market?.address ? '' : 'other-market'}>
              <td className="num muted">{onCancel ? formatDateTime(o.createdAt).split(' ').map(t => <div key={t}>{t}</div>) : formatDateTime(o.createdAt)}</td>
              <td>{o.market && o.symbol ? <Link className="ap-pair" to={`/trade/${o.market}`} title={`Go to ${o.symbol}`}>{o.symbol}</Link> : o.symbol || '—'}</td>
              <td className={o.side === 'buy' ? 'bid' : 'ask'}>{o.side === 'buy' ? 'Buy' : 'Sell'}</td>
              <td className="r num">{formatPrice(o.price)}</td>
              <td className="r num">{formatAmount(!onCancel ? o.size : o.status === 'unclaimed' ? 0 : leftOf(o))}</td>
              <td className="r num" title={earlier ? `Includes what it ${o.side === 'buy' ? 'bought' : 'sold'} before you changed the order: ${earlier}` : undefined}>{share == null ? '—' : onCancel ? <>{share}<span className="ap-filled muted">{formatAmount(filled)} of {formatAmount(o.size)}</span></> : share}</td>
              <td>
                {o.status === 'trade'
                  ? <span className="status claimed" title={[o.venue === 'jupiter' && o.dexes?.length ? `Routed through ${o.dexes.join(', ')}.` : '', placedThrough(o)].filter(Boolean).join(' ')}>{tradeLabel(o)}</span>
                  : o.source === 'chain'
                  ? <span className={`status ${o.status}`} title={[placedThrough(o), OPEN.has(o.status)
                    ? 'This site has no record of it (placed through another app or SpotTerminal server). You can cancel it here, and withdraw any fill from the Account page.'
                    : o.status === 'cancelled' && o.filled == null ? 'How much filled before the cancel isn\'t in your wallet\'s transactions (fills happen in the taker\'s).' : ''].filter(Boolean).join(' ')}>{STATUS[o.status] || o.status} · Manifest</span>
                  : isDustLeft(o)
                  ? <span className="status claiming" title={`Filled except ${formatAmount(o.remaining)}, too little for anyone to take. Collect moves everything to your wallet.`}>Filled · collect</span>
                  : o.status === 'claimed' && o.remainderOnBook
                    ? <span className="status claimed" title="Paid out. What was left (worth under $5) is still on the book; cancel it and withdraw from the Account page.">Filled · paid to wallet*</span>
                    : <span className={`status ${o.status}`} title={o.error || o.note || (o.status === 'unclaimed' ? 'Filled completely. Withdraw moves it to your wallet; so does placing or cancelling an order on this market.' : o.collectedInto ? 'Collected when you placed your next order on this market.' : '')}>{STATUS[o.status] || o.status}</span>}
                {link && <a className="tx-link" href={explorerTx(link)} target="_blank" rel="noreferrer">↗</a>}
              </td>
              {onCancel && <td className="num muted">{o.status === 'expired' ? 'expired' : o.status === 'unclaimed' ? '—' : (expiresIn(o) || 'never')}</td>}
              <td className="r ap-actions">
                {onCancel && collectOn.has(o.id) && (
                  <button type="button" className="btn small primary" disabled={!!busy} onClick={() => onCollectPartial(o)} title="Move what has filled so far to your wallet. The order stays on the book.">
                    {busy === `partial:${o.id}` ? '…' : `Collect ${collectOn.get(o.id).map(t => `${formatAmount(t.amount)} ${t.symbol}`).join(' + ')}`}
                  </button>
                )}
                {onEdit && o.status === 'open' && o.source !== 'chain' && !isDustLeft(o) && (
                  <button type="button" className="btn small" disabled={!!busy} onClick={() => onEdit(o)}>Edit</button>
                )}
                {onCancel && o.status === 'unclaimed' && (
                  <button type="button" className="btn small primary" disabled={!!busy} onClick={() => onCollect(o)}>{busy === o.id ? '…' : 'Withdraw'}</button>
                )}
                {onCancel && (o.status === 'open' || o.status === 'expired') && (
                  <button type="button" className={`btn small ${o.status === 'expired' || isDustLeft(o) ? 'primary' : ''}`} disabled={busy === o.id} onClick={() => onCancel(o)}>
                    {busy === o.id ? '…' : o.status === 'expired' ? 'Withdraw' : isDustLeft(o) ? 'Collect' : 'Cancel'}
                  </button>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Balances({ account, market, onWithdraw, busy }) {
  if (!market) return null;
  const inMarket = account.inMarket;
  const hasLeftovers = inMarket && (inMarket.base > 0 || inMarket.quote > 0);
  return (
    <div className="ap-balances">
      <table className="ap-table">
        <thead><tr><th>Token</th><th className="r">In wallet</th><th className="r">Waiting in market</th></tr></thead>
        <tbody>
          <tr><td>{market.base.symbol}</td><td className="r num">{formatAmount(account.wallet?.base)}</td><td className="r num">{formatAmount(inMarket?.base || 0)}</td></tr>
          <tr><td>{market.quote.symbol}</td><td className="r num">{formatAmount(account.wallet?.quote)}</td><td className="r num">{formatAmount(inMarket?.quote || 0)}</td></tr>
        </tbody>
      </table>
      <div className="ap-withdraw">
        <span className="muted">
          {hasLeftovers
            ? 'What your orders have bought or sold waits in the market until you withdraw it.'
            : 'Nothing waiting in this market.'}
        </span>
        {hasLeftovers && <button type="button" className="btn small" disabled={busy} onClick={onWithdraw}>{busy ? '…' : 'Withdraw to wallet'}</button>}
      </div>
    </div>
  );
}
