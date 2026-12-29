import { useEffect, useRef } from 'react';

/** Calls `onChange` when the server records a change to one of the wallet's orders (a fill, an expiry). */
export function useOrderEvents(wallet, onChange) {
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => {
    if (!wallet) return undefined;
    let es = null;
    // Dropped while the tab is hidden; the page refreshes itself when it's visible again.
    const sync = () => {
      if (document.visibilityState === 'hidden') { es?.close(); es = null; } else if (!es) {
        es = new EventSource(`/api/account/stream?wallet=${wallet}`);
        es.addEventListener('orders', () => latest.current());
      }
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => { document.removeEventListener('visibilitychange', sync); es?.close(); };
  }, [wallet]);
}
