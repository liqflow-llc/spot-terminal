// Server-embedded initial market payload (for /trade/:address) so the first React render
// immediately matches the SSR market summary without waiting for an API round-trip.
let cached = undefined;

function readInitialPayload() {
  if (cached !== undefined) return cached;
  cached = null;
  if (typeof document === 'undefined') return cached;
  const el = document.getElementById('__SPOT_INITIAL__');
  if (!el?.textContent) return cached;
  try {
    cached = JSON.parse(el.textContent);
  } catch {
    cached = null;
  }
  return cached;
}

export function getInitialMarket(address) {
  const data = readInitialPayload();
  if (data?.market && data.market.address === address) return data.market;
  return null;
}

export function getInitialRelatedMarkets() {
  const data = readInitialPayload();
  return Array.isArray(data?.related) ? data.related : null;
}

export function getInitialHomeMarkets() {
  const data = readInitialPayload();
  return Array.isArray(data?.home?.markets) ? data.home.markets : null;
}
