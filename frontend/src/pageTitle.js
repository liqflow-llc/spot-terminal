import { useEffect } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { BRAND } from './brand';

// Preserve the server-rendered per-page <title> immediately on load (never wipe it to the
// bare brand name for crawlers or visitors). Only temporarily show the brand while a wallet
// connection prompt is actively in progress.
const initialTitle = typeof document !== 'undefined' ? document.title : BRAND;

let wanted = null;
let connecting = false;

const apply = () => {
  if (typeof document === 'undefined') return;
  if (connecting) {
    document.title = BRAND;
  } else if (wanted) {
    document.title = wanted;
  } else if (initialTitle) {
    document.title = initialTitle;
  }
};

/** Sets the tab title for the active route/market. */
export function setPageTitle(title) {
  wanted = title;
  apply();
}

/** Keeps the tab title to the brand while a wallet connects, for wallets that read it then. */
export function useBrandTitleWhileConnecting() {
  const { connecting: now } = useWallet();
  useEffect(() => {
    connecting = now;
    if (now || wanted) apply();
  }, [now]);
}
