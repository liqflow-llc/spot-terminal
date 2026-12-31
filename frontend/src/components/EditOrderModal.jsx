import { useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import Modal from './Modal.jsx';
import { useToast } from './Toasts.jsx';
import { postJSON } from '../services/api';
import { reportError } from '../services/report';
import { explorerTx, isUserRejection } from '../services/signing';
import { useSign } from '../hooks/useSign';
import { formatAmount, toInputString, toInputStringDown } from '../utils/format';
import { leftOf } from '../utils/orders';

/** Change an open order's price and amount: one approval replaces the order. */
export default function EditOrderModal({ order, onClose, onDone }) {
  const { publicKey } = useWallet();
  const sign = useSign();
  const toast = useToast();
  // Dragging the order's line on the chart opens this with the new price filled in.
  const [price, setPrice] = useState(toInputString(order.initialPrice ?? order.price, 10));
  // The amount is what's left to fill: that's what moves to the new price. More can fill while this
  // is open or being approved, so a typed amount is sent as the order's total, counting what had
  // filled when it was saved: the server takes off what has filled by then.
  const [typed, setTyped] = useState(null);
  const amount = typed ?? toInputStringDown(leftOf(order), order.baseDecimals);
  const filled = order.size - leftOf(order);
  const partly = filled / order.size > 1e-9;
  const verb = order.side === 'buy' ? 'bought' : 'sold';
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [riskMessage, setRiskMessage] = useState(null); // backend's far-from-market warning

  async function save(acknowledgePriceRisk = false) {
    const change = typed == null ? { size: 'remaining' } : { total: partly ? (filled + Number(typed)).toFixed(order.baseDecimals) : typed };
    setError(null);
    setBusy('Preparing…');
    try {
      const prepare = () => postJSON('/api/orders/edit', { wallet: publicKey.toBase58(), orderId: order.id, price, ...change, acknowledgePriceRisk });
      const prepared = await prepare();
      setBusy('Approve in your wallet…');
      const res = await sign(prepared, prepare);
      toast({ kind: 'success', title: 'Order updated', message: `${formatAmount(prepared.summary.size)} at ${price}${partly ? ` (${formatAmount(prepared.summary.total - prepared.summary.size)} already ${verb})` : ''}`, link: explorerTx(res.signature) });
      onDone?.();
      onClose();
    } catch (err) {
      if (err.code === 'PRICE_DEVIATION') setRiskMessage(err.message);
      else if (!isUserRejection(err)) {
        setError(err.message);
        reportError('edit_failed', err, { wallet: publicKey?.toBase58(), market: order.market });
      }
    } finally {
      setBusy(null);
    }
  }

  const valid = Number(price) > 0 && Number(amount) > 0;
  const clean = (v) => v.replace(/[^0-9.]/g, '');
  return (
    <Modal
      title={`Edit ${order.side === 'buy' ? 'buy' : 'sell'} order · ${order.symbol}`}
      danger={!!riskMessage}
      onClose={() => !busy && onClose()}
      actions={(
        <>
          <button type="button" className="btn" disabled={!!busy} onClick={onClose}>Cancel</button>
          {riskMessage
            ? <button type="button" className="btn danger" disabled={!!busy} onClick={() => save(true)}>{busy || 'Edit anyway'}</button>
            : <button type="button" className="btn primary" disabled={!!busy || !valid} onClick={() => save(false)}>{busy || 'Save'}</button>}
        </>
      )}
    >
      <div className="edit-order">
        {partly && (
          <div className="edit-filled">
            <div><span className="muted">Already {verb}</span><strong className="num">{formatAmount(filled)} of {formatAmount(order.size)} ({(filled / order.size * 100).toFixed(1)}%)</strong></div>
            <div className="edit-filled-bar"><span className={order.side} style={{ width: `${Math.min(100, filled / order.size * 100)}%` }} /></div>
          </div>
        )}
        <label className="of-field"><span className="of-field-label">Price</span><input inputMode="decimal" value={price} onChange={e => { setRiskMessage(null); setPrice(clean(e.target.value)); }} autoFocus /></label>
        <label className="of-field"><span className="of-field-label">{partly ? 'Remaining' : 'Amount'}</span><input inputMode="decimal" value={amount} onChange={e => setTyped(clean(e.target.value))} /></label>
        <p className="muted small">{partly ? `Only the remaining amount moves to the new price. What it has already ${verb} stays in the market until you collect it.` : 'Replaces the order in one transaction.'} If you make it smaller, the difference goes back to your wallet.</p>
        {riskMessage && <p className="danger-text small">{riskMessage}</p>}
        {error && <p className="danger-text small">{error}</p>}
      </div>
    </Modal>
  );
}
