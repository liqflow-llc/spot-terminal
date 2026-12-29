import { useEffect, useRef, useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import Modal from './Modal.jsx';
import { useToast } from './Toasts.jsx';
import { postJSON } from '../services/api';
import { reportError } from '../services/report';
import { explorerTx, isUserRejection, signAndSubmit } from '../services/signing';
import { formatAmount } from '../utils/format';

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
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const release = (prepared) => prepared && postJSON('/api/tx/abandon', { id: prepared.id }).catch(() => {});

/** Everything waiting for the wallet, in every market: shows what it is, then collects it in one approval. */
export default function CollectAllModal({ wallet, onClose, onDone }) {
  const { signAllTransactions } = useWallet();
  const toast = useToast();
  const [prepared, setPrepared] = useState(null);
  const [step, setStep] = useState('loading'); // loading | ready | signing
  const [error, setError] = useState(null);
  const held = useRef(null); // the prepared request the server is holding for us

  const prepare = async () => {
    release(held.current);
    held.current = null;
    const next = await postJSON('/api/orders/collect-all', { wallet });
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

  async function collect() {
    setError(null);
    setStep('signing');
    try {
      // Prepared again on the click: a transaction only lives about half a minute, and reading
      // this dialog uses that up. More may have filled since; if there's less, ask again.
      const next = await prepare();
      setPrepared(next);
      if (prepared && paysLess(prepared.summary.markets, next.summary.markets)) {
        setError('What can be collected has changed. Check it, then collect.');
        return;
      }
      if (!prepared) return; // the first look failed: show it before asking for a signature
      held.current = null;
      const res = await signAndSubmit(next, signAllTransactions);
      const landed = new Set(res.collected.map(c => c.market));
      const { markets } = next.summary;
      toast({ kind: 'success', title: 'Collected to wallet', message: amountsText(totals(markets.filter(m => landed.has(m.market)))), link: explorerTx(res.signature) });
      if (res.failed.length) {
        const names = res.failed.map(f => markets.find(m => m.market === f.market)?.symbol).join(', ');
        toast({ kind: 'error', title: `Not collected: ${names}`, message: res.failed[0].error });
      }
      onDone?.();
      onClose();
    } catch (err) {
      if (isUserRejection(err)) toast({ title: 'Cancelled in wallet' });
      else {
        setError(err.message);
        reportError('collect_all_failed', err, { wallet });
      }
    } finally {
      setStep('ready');
    }
  }

  const markets = prepared?.summary.markets || [];
  const later = prepared?.summary.later || 0;
  const signing = step === 'signing';
  return (
    <Modal
      title="Collect all"
      onClose={() => !signing && close()}
      actions={(
        <>
          <button type="button" className="btn" disabled={signing} onClick={close}>Close</button>
          <button type="button" className="btn primary" disabled={step !== 'ready'} onClick={collect}>
            {signing ? (prepared ? 'Approve in your wallet…' : 'Checking…') : error ? 'Try again' : 'Collect to wallet'}
          </button>
        </>
      )}
    >
      {step === 'loading' && <p><span className="spinner" /> Checking what&apos;s waiting in every market…</p>}
      {markets.length > 0 && (
        <>
          <p>This moves to your wallet:</p>
          <table className="collect-table">
            <tbody>
              {markets.map(m => (
                <tr key={m.market}>
                  <td>
                    {m.symbol}
                    {m.expired > 0 && <div className="muted small">Closes {plural(m.expired, 'expired order')}</div>}
                    {m.leftovers > 0 && <div className="muted small">Closes {plural(m.leftovers, 'order')} with too little left to fill</div>}
                  </td>
                  <td className="r num">{sides(m).map(t => <div key={t.mint}>{formatAmount(t.amount)} {t.symbol}</div>)}</td>
                </tr>
              ))}
            </tbody>
            {markets.length > 1 && (
              <tfoot>
                <tr><td>Total</td><td className="r num">{totals(markets).map(t => <div key={t.mint}>{formatAmount(t.amount)} {t.symbol}</div>)}</td></tr>
              </tfoot>
            )}
          </table>
          <p className="muted small">
            One approval{markets.length > 1 ? ` for ${markets.length} transactions` : ''}, plus Solana&apos;s network fee. Your other open orders stay on the book.
            {later > 0 && ` ${plural(later, 'more market')} will be left to collect after this.`}
          </p>
        </>
      )}
      {error && <p className="danger-text" role="alert">{error}</p>}
    </Modal>
  );
}
