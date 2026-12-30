import { useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import Modal from './Modal.jsx';
import { useToast } from './Toasts.jsx';
import { postJSON } from '../services/api';
import { reportError } from '../services/report';
import { explorerTx, isUserRejection, signAndSubmit } from '../services/signing';
import { formatAmount, toInputString, toInputStringDown } from '../utils/format';

/** Change an open order's price and amount: one approval replaces the order. */
export default function EditOrderModal({ order, onClose, onDone }) {
  const { publicKey, signAllTransactions } = useWallet();
  const toast = useToast();
  // Dragging the order's line on the chart opens this with the new price filled in.
  const [price, setPrice] = useState(toInputString(order.initialPrice ?? order.price, 10));
  // The new order is for what's left of this one, which can shrink while this is open: until the
  // user types an amount, it follows the order, and the server uses what's left at that moment.
  const left = order.remaining ?? order.size;
  const [typed, setTyped] = useState(null);
  const amount = typed ?? toInputStringDown(left, order.baseDecimals);
  const filled = order.size - left;
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [riskMessage, setRiskMessage] = useState(null); // backend's far-from-market warning

  async function save(acknowledgePriceRisk = false) {
    setError(null);
    setBusy('Preparing…');
    try {
      const prepared = await postJSON('/api/orders/edit', { wallet: publicKey.toBase58(), orderId: order.id, price, size: typed ?? 'remaining', acknowledgePriceRisk });
      setBusy('Approve in your wallet…');
      const res = await signAndSubmit(prepared, signAllTransactions);
      toast({ kind: 'success', title: 'Order updated', message: `${formatAmount(prepared.summary.size)} at ${price}`, link: explorerTx(res.signature) });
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
        <label className="of-field"><span className="of-field-label">Price</span><input inputMode="decimal" value={price} onChange={e => { setRiskMessage(null); setPrice(clean(e.target.value)); }} autoFocus /></label>
        <label className="of-field"><span className="of-field-label">Amount</span><input inputMode="decimal" value={amount} onChange={e => setTyped(clean(e.target.value))} /></label>
        {filled / order.size > 1e-9 && (
          <p className="muted small">
            {formatAmount(filled)} of {formatAmount(order.size)} already {order.side === 'buy' ? 'bought' : 'sold'}, so {formatAmount(left)} is left.
          </p>
        )}
        <p className="muted small">Replaces the order in one transaction. {filled / order.size > 1e-9 ? `What it has already ${order.side === 'buy' ? 'bought' : 'sold'} stays in the market until you collect it.` : ''} If you make it smaller, the difference goes back to your wallet.</p>
        {riskMessage && <p className="danger-text small">{riskMessage}</p>}
        {error && <p className="danger-text small">{error}</p>}
      </div>
    </Modal>
  );
}
