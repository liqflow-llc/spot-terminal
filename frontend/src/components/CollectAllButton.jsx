import { useState } from 'react';
import SettleAllModal from './SettleAllModal.jsx';
import './SettleAll.css';

/** `collectable`: in how many markets something is waiting (null while loading). */
export default function CollectAllButton({ wallet, collectable, disabled = false, onDone }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {/* The hover text is on a wrapper: not every browser shows a disabled button's own. */}
      <span className="collect-all-wrap" title={collectable == null ? undefined : collectable ? 'Move everything your orders have bought or sold, on every market, to your wallet' : "There's nothing to collect"}>
        <button type="button" className="btn small primary collect-all" disabled={!collectable || disabled} onClick={() => setOpen(true)}>Collect all</button>
      </span>
      {open && wallet && <SettleAllModal key={wallet} mode="collect" wallet={wallet} onClose={() => setOpen(false)} onDone={onDone} />}
    </>
  );
}
