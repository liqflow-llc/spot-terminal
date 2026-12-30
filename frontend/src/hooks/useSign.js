import { useCallback } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { useToast } from '../components/Toasts.jsx';
import { signAndSubmit } from '../services/signing';

const ASK_AGAIN_MAX = 2;

/**
 * sign(prepared, again): one wallet approval, then send. A transaction only lives about half a
 * minute, and unlocking a wallet and a Ledger can use that up. The server then sends nothing and says
 * so (EXPIRED): `again` prepares a fresh request and the wallet is asked once more, unlocked by now.
 *
 * `again(previous)` must ask for the same thing the user already agreed to. If it no longer is, it
 * shows them what changed and returns null, and so does sign().
 */
export function useSign() {
  const { signAllTransactions } = useWallet();
  const toast = useToast();
  return useCallback(async (prepared, again) => {
    for (let asked = 1; ; asked++) {
      try {
        return await signAndSubmit(prepared, signAllTransactions);
      } catch (err) {
        if (err.code !== 'EXPIRED' || asked > ASK_AGAIN_MAX) throw err;
        toast({ title: 'Please approve once more', message: 'The first approval came too late, so nothing was sent. Your wallet is opening again with a fresh one.' });
        prepared = await again(prepared);
        if (!prepared) return null;
      }
    }
  }, [signAllTransactions, toast]);
}
