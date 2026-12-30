import { useEffect, useState } from 'react';
import { getJSON } from '../services/api';

const POLL_MS = 30_000;
const SCAN_POLL_MS = 3_000; // while the server is still reading the wallet's history

/**
 * The wallet's own trades of this market's pair: { trades, done } (null while loading). `orders`
 * is the live list, so a new fill shows at once. Pass wallet = null to switch it off.
 */
export function useMyTrades(wallet, address, orders) {
  const [mine, setMine] = useState(null);
  const fills = wallet ? (orders || []).map(o => o.filledAtoms || 0).join() : '';

  useEffect(() => setMine(null), [wallet, address]);
  useEffect(() => {
    if (!wallet || !address) return undefined;
    let live = true, timer = null;
    const load = async () => {
      let next = POLL_MS;
      if (document.visibilityState === 'visible') {
        try {
          const r = await getJSON(`/api/account/trades?wallet=${wallet}&market=${address}`);
          if (!live) return;
          setMine(r);
          if (!r.done) next = SCAN_POLL_MS;
        } catch (err) {
          if (!live) return;
          setMine(m => m || { trades: [], done: true, error: err.message });
        }
      }
      timer = setTimeout(load, next);
    };
    load();
    return () => { live = false; clearTimeout(timer); };
  }, [wallet, address, fills]);

  return mine;
}
