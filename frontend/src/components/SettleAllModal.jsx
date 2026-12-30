import { useEffect, useRef, useState } from 'react';
import Modal from './Modal.jsx';
import { useToast } from './Toasts.jsx';
import { postJSON } from '../services/api';
import { reportError } from '../services/report';
import { abandon, explorerTx, isUserRejection } from '../services/signing';
import { useSign } from '../hooks/useSign';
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
const release = (prepared) => prepared && abandon(prepared);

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
 * Collecting from several markets, each can be unticked to leave it where it is.
 * `market`: only this market's orders (cancel).
 */
export default function SettleAllModal({ mode, wallet, market = null, onClose, onDone }) {
  const text = MODES[mode];
  const sign = useSign();
  const toast = useToast();
  const [prepared, setPrepared] = useState(null);
  const [step, setStep] = useState('loading'); // loading | ready | signing
  const [error, setError] = useState(null);
  const [skipped, setSkipped] = useState(() => new Set()); // markets the user unticked (collect)
  const held = useRef(null); // the prepared request the server is holding for us
  const cancelling = mode === 'cancel';

  const prepare = async (only = null) => {
    release(held.current);
    held.current = null;
    const next = await postJSON(text.url, { wallet, ...(market ? { market } : {}), ...(only ? { markets: only } : {}) });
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

  const markets = prepared?.summary.markets || [];
  const picked = markets.filter(m => !skipped.has(m.market));
  const toggle = (address) => setSkipped((s) => {
    const next = new Set(s);
    if (!next.delete(address)) next.add(address);
    return next;
  });

  const close = () => { release(held.current); onClose(); };

  async function confirm() {
    setError(null);
    setStep('signing');
    let next;
    // Prepared again on the click: a transaction only lives about half a minute, and reading
    // this dialog uses that up. If it's no longer what was shown, ask again.
    const prepareAgain = async () => {
      next = await prepare(prepared && !cancelling ? picked.map(m => m.market) : null);
      // Only the ticked markets were prepared: the unticked ones stay listed, to tick again.
      setPrepared(prepared && !cancelling ? {
        ...next,
        summary: {
          ...next.summary,
          later: prepared.summary.later,
          markets: markets.flatMap(m => (skipped.has(m.market) ? m : next.summary.markets.find(n => n.market === m.market) || [])),
        },
      } : next);
      if (prepared && text.needsLook(picked, next.summary.markets)) {
        setError(text.changed);
        return null;
      }
      if (!prepared) return null; // the first look failed: show it before asking for a signature
      held.current = null;
      return next;
    };
    try {
      const fresh = await prepareAgain();
      const res = fresh && await sign(fresh, prepareAgain);
      if (!res) return;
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

  const later = prepared?.summary.later;
  const signing = step === 'signing';
  const orderCount = markets.reduce((n, m) => n + m.orders.length, 0);
  return (
    <Modal
      title={text.title}
      onClose={() => !signing && close()}
      actions={(
        <>
          <button type="button" className="btn" disabled={signing} onClick={close}>Close</button>
          <button type="button" className="btn primary" disabled={step !== 'ready' || (markets.length > 0 && !picked.length)} onClick={confirm}>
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
                    const what = (
                      <div>
                        {m.symbol}
                        {expired > 0 && <div className="muted small">Closes {plural(expired, 'expired order')}</div>}
                        {slivers > 0 && <div className="muted small">Closes {plural(slivers, 'order')} with too little left to fill</div>}
                      </div>
                    );
                    return (
                      <tr key={m.market} className={skipped.has(m.market) ? 'skipped' : undefined}>
                        <td>
                          {markets.length > 1 ? (
                            <label className="settle-pick">
                              <input type="checkbox" checked={!skipped.has(m.market)} disabled={signing} onChange={() => toggle(m.market)} />
                              {what}
                            </label>
                          ) : what}
                        </td>
                        <td className="r num">{sides(m).map(t => <div key={t.mint}>{formatAmount(t.amount)} {t.symbol}</div>)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              )}
              {(cancelling || markets.length > 1) && (
                <tfoot>
                  <tr><td>Total</td><td className="r num">{picked.length ? totals(picked).map(t => <div key={t.mint}>{formatAmount(t.amount)} {t.symbol}</div>) : 'Nothing selected'}</td></tr>
                </tfoot>
              )}
            </table>
          </div>
          <p className="muted small">
            One approval{picked.length > 1 ? ` for ${picked.length} transactions` : ''}, plus Solana&apos;s network fee.
            {cancelling ? ' Includes anything already filled on these markets.' : ' Your other open orders stay on the book.'}
            {picked.length < markets.length && ' What you leave unticked stays in its market to collect later.'}
            {later?.markets > 0 && ` ${text.later(later)}`}
          </p>
        </>
      )}
      {error && <p className="danger-text" role="alert">{error}</p>}
    </Modal>
  );
}
