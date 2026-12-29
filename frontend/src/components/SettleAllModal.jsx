import { useEffect, useRef, useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import Modal from './Modal.jsx';
import { useToast } from './Toasts.jsx';
import { postJSON } from '../services/api';
import { reportError } from '../services/report';
import { explorerTx, isUserRejection, signAndSubmit } from '../services/signing';
import { formatAmount, formatPrice } from '../utils/format';

const sides = (m) => [m.base, m.quote].filter(t => t.amount > 0);
/** What these markets pay out, per token. */
function totals(markets) {
  const byMint = new Map();
  for (const t of markets.flatMap(sides)) {
    byMint.set(t.mint, { ...t, amount: (byMint.get(t.mint)?.amount || 0) + t.amount });
  }
  return [...byMint.values()];
}
const amountsText = (tokens) => tokens.map(t => `${formatAmount(t.amount)} ${t.symbol}`).join(', ');
/** Whether `next` pays out less than what the user was shown, anywhere. */
const paysLess = (shown, next) => shown.some((m) => {
  const now = next.find(n => n.market === m.market);
  return !now || now.base.amount < m.base.amount || now.quote.amount < m.quote.amount;
});
/** Whether `next` cancels an order the user wasn't shown. */
const cancelsMore = (shown, next) => {
  const seen = new Set(shown.flatMap(m => m.orders.map(o => o.id)));
  return next.some(m => m.orders.some(o => !seen.has(o.id)));
};
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const release = (prepared) => prepared && postJSON('/api/tx/abandon', { id: prepared.id }).catch(() => {});

const MODES = {
  // Everything waiting for the wallet, in every market.
  collect: {
    url: '/api/orders/collect-all', title: 'Collect all', button: 'Collect to wallet', done: 'Collected to wallet', failed: 'Not collected',
    changed: 'What can be collected has changed. Check it, then collect.', needsLook: paysLess,
    later: (n) => `${plural(n.markets, 'more market')} will be left to collect after this.`,
  },
  // Every open order, on one market or all of them.
  cancel: {
    url: '/api/orders/cancel-all', title: 'Cancel all', button: 'Cancel orders', done: 'Orders cancelled, funds returned', failed: 'Not cancelled',
    changed: 'Your orders have changed. Check them, then cancel.', needsLook: cancelsMore,
    later: (n) => `${plural(n.orders, 'more order')} will be left to cancel after this.`,
  },
};

/**
 * Collect all / Cancel all: shows exactly what will happen, then does it in one approval.
 * `market`: only this market's orders (cancel).
 */
export default function SettleAllModal({ mode, wallet, market = null, onClose, onDone }) {
  const text = MODES[mode];
  const { signAllTransactions } = useWallet();
  const toast = useToast();
  const [prepared, setPrepared] = useState(null);
  const [step, setStep] = useState('loading'); // loading | ready | signing
  const [error, setError] = useState(null);
  const held = useRef(null); // the prepared request the server is holding for us

  const prepare = async () => {
    release(held.current);
    held.current = null;
    const next = await postJSON(text.url, { wallet, ...(market ? { market } : {}) });
    held.current = next;
    return next;
  };

  useEffect(() => {
    let live = true;
    prepare()
      .then((p) => { if (live) setPrepared(p); else release(p); })
      .catch(err => live && setError(err.message))
      .finally(() => live && setStep('ready'));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const close = () => { release(held.current); onClose(); };

  async function confirm() {
    setError(null);
    setStep('signing');
    try {
      // Prepared again on the click: a transaction only lives about half a minute, and reading
      // this dialog uses that up. If it's no longer what was shown, ask again.
      const next = await prepare();
      setPrepared(next);
      if (prepared && text.needsLook(prepared.summary.markets, next.summary.markets)) {
        setError(text.changed);
        return;
      }
      if (!prepared) return; // the first look failed: show it before asking for a signature
      held.current = null;
      const res = await signAndSubmit(next, signAllTransactions);
      const landed = new Set(res.collected.map(c => c.market));
      const all = next.summary.markets;
      toast({ kind: 'success', title: text.done, message: amountsText(totals(all.filter(m => landed.has(m.market)))), link: explorerTx(res.signature) });
      if (res.failed.length) {
        const names = res.failed.map(f => all.find(m => m.market === f.market)?.symbol).join(', ');
        toast({ kind: 'error', title: `${text.failed}: ${names}`, message: res.failed[0].error });
      }
      onDone?.();
      onClose();
    } catch (err) {
      if (isUserRejection(err)) toast({ title: 'Cancelled in wallet' });
      else {
        setError(err.message);
        reportError(`${mode}_all_failed`, err, { wallet });
      }
    } finally {
      setStep('ready');
    }
  }

  const markets = prepared?.summary.markets || [];
  const later = prepared?.summary.later;
  const signing = step === 'signing';
  const cancelling = mode === 'cancel';
  const orderCount = markets.reduce((n, m) => n + m.orders.length, 0);
  return (
    <Modal
      title={text.title}
      onClose={() => !signing && close()}
      actions={(
        <>
          <button type="button" className="btn" disabled={signing} onClick={close}>Close</button>
          <button type="button" className="btn primary" disabled={step !== 'ready'} onClick={confirm}>
            {signing ? (prepared ? 'Approve in your wallet…' : 'Checking…') : error ? 'Try again' : text.button}
          </button>
        </>
      )}
    >
      {step === 'loading' && <p><span className="spinner" /> {cancelling ? 'Checking your orders…' : 'Checking what\'s waiting in every market…'}</p>}
      {markets.length > 0 && (
        <>
          {cancelling && (
            <>
              <p>This cancels {plural(orderCount, 'order')}:</p>
              <div className="settle-list">
                <table className="settle-table">
                  <tbody>
                    {markets.flatMap(m => m.orders.map(o => (
                      <tr key={o.id}>
                        <td>{m.symbol}</td>
                        <td className={o.side === 'buy' ? 'bid' : 'ask'}>{o.side === 'buy' ? 'Buy' : 'Sell'}</td>
                        <td className="r num">{formatAmount(o.size)} at {formatPrice(o.price)}</td>
                      </tr>
                    )))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          <p>{cancelling ? 'And returns to your wallet:' : 'This moves to your wallet:'}</p>
          <div className="settle-list">
            <table className="settle-table">
              {!cancelling && (
                <tbody>
                  {markets.map((m) => {
                    const expired = m.orders.filter(o => o.status === 'expired').length;
                    const slivers = m.orders.length - expired;
                    return (
                      <tr key={m.market}>
                        <td>
                          {m.symbol}
                          {expired > 0 && <div className="muted small">Closes {plural(expired, 'expired order')}</div>}
                          {slivers > 0 && <div className="muted small">Closes {plural(slivers, 'order')} with too little left to fill</div>}
                        </td>
                        <td className="r num">{sides(m).map(t => <div key={t.mint}>{formatAmount(t.amount)} {t.symbol}</div>)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              )}
              {(cancelling || markets.length > 1) && (
                <tfoot>
                  <tr><td>Total</td><td className="r num">{totals(markets).map(t => <div key={t.mint}>{formatAmount(t.amount)} {t.symbol}</div>)}</td></tr>
                </tfoot>
              )}
            </table>
          </div>
          <p className="muted small">
            One approval{markets.length > 1 ? ` for ${markets.length} transactions` : ''}, plus Solana&apos;s network fee.
            {cancelling ? ' Includes anything already filled on these markets.' : ' Your other open orders stay on the book.'}
            {later?.markets > 0 && ` ${text.later(later)}`}
          </p>
        </>
      )}
      {error && <p className="danger-text" role="alert">{error}</p>}
    </Modal>
  );
}
