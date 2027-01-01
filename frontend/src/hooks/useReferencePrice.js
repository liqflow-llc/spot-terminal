import { useEffect, useState } from 'react';
import { getJSON } from '../services/api';

const REFERENCE_REFRESH_MS = 30_000;

/**
 * Jupiter's market price for a market or pair: `{ price, address }` (null while loading).
 * Shared by the order book and order form so both stay in sync on a single request.
 */
export function useReferencePrice(address) {
  const [reference, setReference] = useState(null);

  useEffect(() => {
    if (!address) return undefined;
    let live = true;
    const load = () => getJSON(`/api/markets/${address}/reference`)
      .then(r => live && setReference({ price: r.price, address }))
      .catch(() => {});
    setReference(null);
    load();
    const t = setInterval(load, REFERENCE_REFRESH_MS);
    return () => { live = false; clearInterval(t); };
  }, [address]);

  return reference;
}
