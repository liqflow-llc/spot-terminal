import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useWallet } from '@solana/wallet-adapter-react';
import { WalletMultiButton } from '@solana/wallet-adapter-react-ui';
import TopBar from './TopBar.jsx';
import Modal from './Modal.jsx';
import { useToast } from './Toasts.jsx';
import CollectAllButton from './CollectAllButton.jsx';
import { getJSON, postJSON } from '../services/api';
import { explorerTx, isUserRejection } from '../services/signing';
import { useSign } from '../hooks/useSign';
import { CONTACT_EMAIL } from '../legal/legalMeta.js';
import '../legal/Legal.css';
import './AccountPage.css';
import { reportError } from '../services/report';
import { formatAmount } from '../utils/format';
import { usePushNotifications } from '../hooks/usePushNotifications';
import { useOrderEvents } from '../hooks/useOrderEvents';
import { useTheme } from '../theme';
import { setPageTitle } from '../pageTitle';
import { BRAND, REPO_URL } from '../brand';

const sol = (n) => `${Number(n || 0).toFixed(5)} SOL`;
const explorerAccount = (address) => `https://solscan.io/account/${address}`;
const shortAddr = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;

// One CSV per tax app, each in the format that app documents for custom imports.
const TAX_APPS = [
  { id: 'koinly', name: 'Koinly', howto: 'Add a new wallet named SpotTerminal (pick the custom / other option if asked), then use Import from file and upload the Koinly CSV. Koinly matches its deposits and withdrawals with your imported Solana wallet by transaction ID, and the token columns include each mint address so the right token is picked.' },
  { id: 'cointracker', name: 'CoinTracker', howto: 'Go to Wallets → Add wallets, search for CSV, and upload the CoinTracker CSV as a wallet named SpotTerminal. CoinTracker pairs its sends and receives with your Solana wallet as transfers.' },
  { id: 'coinledger', name: 'CoinLedger', howto: 'Upload the CoinLedger CSV under Import → Other Account (the universal manual import), then use Edit Name to call it SpotTerminal. Deposits and withdrawals are self-transfers there.' },
  { id: 'awaken', name: 'Awaken', howto: 'Add a new account using CSV upload and upload the Awaken CSV. With your Solana wallet also imported, Awaken matches the transfers between the two accounts. Amounts are limited to 8 decimal places, so dust below that is left out.' },
  { id: 'cointracking', name: 'CoinTracking', howto: 'Use the bulk import (Enter Coins → Import). The file follows the bulk-import column order with Trade, Deposit and Withdrawal types and SpotTerminal as the exchange. If it only accepts its Excel template, paste these rows into the template.' },
];

export default function AccountPage() {
  const { publicKey } = useWallet();
  const sign = useSign();
  const wallet = publicKey?.toBase58() || null;
  const toast = useToast();
  const [payout, setPayout] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => { setPageTitle(`Account · ${BRAND}`); }, []);

  // Bumped after anything that changes the account (withdraw, close), to reload what depends on it.
  const [changed, setChanged] = useState(0);
  const load = useCallback(() => {
    if (!wallet) return setPayout(null);
    setError(null);
    getJSON(`/api/payout-accounts?wallet=${wallet}`).then(setPayout).catch(err => setError(err.message));
  }, [wallet]);
  useEffect(load, [load, changed]);
  // The first visit reads the wallet's history from the chain in the background, which is where
  // payout accounts set up through another SpotTerminal server come from: reload until it's done.
  useEffect(() => {
    if (!payout?.scan || payout.scan.done) return undefined;
    const t = setTimeout(load, 4000);
    return () => clearTimeout(t);
  }, [payout, load]);

  // Fill proceeds and leftovers waiting in Manifest markets (in the wallet's seat there).
  const [funds, setFunds] = useState(null);
  const [collectable, setCollectable] = useState(null); // markets with something for Collect all
  const loadFunds = useCallback(() => {
    if (!wallet) { setCollectable(null); return setFunds(null); }
    getJSON(`/api/account/funds?wallet=${wallet}`).then((r) => { setFunds(r.markets); setCollectable(r.collectable); }).catch(() => setFunds([]));
  }, [wallet]);
  useEffect(loadFunds, [loadFunds]);
  useOrderEvents(wallet, loadFunds);
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') loadFunds(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [loadFunds]);

  async function moveFunds(m) {
    setBusy(`funds:${m.market}`);
    try {
      const prepare = () => (m.collectOrderId
        ? postJSON('/api/orders/cancel', { wallet, orderId: m.collectOrderId })
        : postJSON('/api/orders/withdraw', { wallet, market: m.market }));
      const res = await sign(await prepare(), prepare);
      toast({ kind: 'success', title: m.collectOrderId ? 'Collected to wallet' : 'Withdrawn to wallet', link: explorerTx(res.signature) });
    } catch (err) {
      if (!isUserRejection(err)) {
        toast({ kind: 'error', title: 'Not withdrawn', message: err.message });
        reportError('account_withdraw_failed', err, { wallet, market: m.market });
      }
    } finally {
      setBusy(null);
      loadFunds();
      setChanged(c => c + 1);
    }
  }

  async function closeAccount() {
    setConfirming(false);
    setBusy('Preparing…');
    try {
      const prepare = () => postJSON('/api/payout-accounts/close', { wallet });
      const prepared = await prepare();
      setBusy('Approve in your wallet…');
      const res = await sign(prepared, prepare);
      toast({
        kind: 'success',
        title: res.refundedSol > 0 ? `Account closed: refunded ${sol(res.refundedSol)}` : 'Account closed',
        message: res.cancelled ? `${res.cancelled} open order${res.cancelled === 1 ? ' was' : 's were'} cancelled and the funds returned to your wallet.` : undefined,
        link: explorerTx(res.signature),
      });
    } catch (err) {
      if (!isUserRejection(err)) {
        toast({ kind: 'error', title: 'Account not closed', message: err.message });
        reportError('close_account_failed', err, { wallet });
      }
    } finally {
      setBusy(null);
      loadFunds();
      setChanged(c => c + 1);
    }
  }

  const scanning = payout?.scan && !payout.scan.done;
  const count = payout?.accounts.length || 0;
  const openOrders = payout?.openOrders || 0;
  const ordersText = `${openOrders} open order${openOrders === 1 ? '' : 's'}`;
  const push = usePushNotifications(wallet);
  const { pref: themePref, setPref: setThemePref } = useTheme();
  const [tax, setTax] = useState(null); // { entries, years }
  const [taxYear, setTaxYear] = useState('');
  // The summary includes what the chain shows; the first visit reads the wallet's history in the
  // background, so poll until that's done.
  useEffect(() => {
    if (!wallet) return setTax(null);
    let live = true, timer = null;
    const load = () => getJSON(`/api/tax/summary?wallet=${wallet}`).then((r) => {
      if (!live) return;
      setTax(r);
      if (r.scan && !r.scan.done) timer = setTimeout(load, 5000);
    }).catch(() => live && setTax(null));
    load();
    return () => { live = false; clearTimeout(timer); };
  }, [wallet, changed]);

  return (
    <div className="app account-page">
      <TopBar />
      <main className="account-main">
        <h1>Account</h1>

        <section className="account-card">
          <div className="account-card-head">
            <h2>Waiting in markets</h2>
            {wallet && <CollectAllButton wallet={wallet} collectable={collectable} disabled={!!busy} onDone={() => { loadFunds(); setChanged(c => c + 1); }} />}
          </div>
          <p className="muted">
            What your orders have bought or sold waits here until you withdraw it to your wallet. Only you can move it.
          </p>
          {!wallet ? (
            <div className="account-connect">
              <span>Connect your wallet to see your funds.</span>
              <WalletMultiButton />
            </div>
          ) : !funds ? (
            <div className="account-row"><span className="spinner" /> Loading…</div>
          ) : funds.length === 0 ? (
            <div className="account-row">None right now.</div>
          ) : (
            <table className="funds-table">
              <thead><tr><th>Market</th><th className="r">Waiting</th><th /></tr></thead>
              <tbody>
                {funds.map(m => {
                  const canWithdraw = m.base.free > 0 || m.quote.free > 0;
                  return (
                    <tr key={m.market}>
                      <td><Link to={`/trade/${m.market}`}>{m.symbol}</Link></td>
                      <td className="r num">
                        {[m.base, m.quote].filter(t => t.amount > 0).map(t => (
                          <div key={t.symbol}>{formatAmount(t.amount)} {t.symbol}</div>
                        ))}
                        {m.remainder > 0 && <div className="muted small">{formatAmount(m.remainder)} {m.base.symbol} still on the book</div>}
                      </td>
                      <td className="r">
                        {m.collectOrderId || canWithdraw ? (
                          <button type="button" className="btn small primary" disabled={!!busy} onClick={() => moveFunds(m)}>
                            {busy === `funds:${m.market}` ? '…' : m.collectOrderId ? 'Collect' : 'Withdraw'}
                          </button>
                        ) : (
                          <span className="muted small" title="Held for the automatic payout this older order was placed with">Paid out when the order fills</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {funds?.some(m => m.collectOrderId) && (
            <p className="muted small">
              Collect cancels a leftover too small for anyone to fill and moves everything to your wallet.
            </p>
          )}

          {wallet && payout?.accounts.length > 0 && (
            <>
              <h3>Payout accounts</h3>
              <p className="muted small">
                No longer used for new orders. They were set up when orders came with a pre-signed payout, hold no
                tokens, and your wallet controls them. Get their SOL rent back below.
              </p>
              <ul className="payout-list">
                {payout.accounts.map(a => (
                  <li key={a.address}>
                    <a href={explorerAccount(a.address)} target="_blank" rel="noreferrer" className="num">{shortAddr(a.address)}</a>
                    <span className="num">{sol(a.lamports / 1e9)}</span>
                    {a.onChain ? (
                      <span className="muted" title="Found on the blockchain: set up through another SpotTerminal server, which may be using it for an order's payout.">found on-chain</span>
                    ) : (
                      <span className="muted">{a.inUse ? 'backing an open order' : 'free'}</span>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>

        <section className="account-card">
          <h2>Notifications</h2>
          <p className="muted">
            Get a notification on this device when an order fills and is ready to withdraw, or expires.
            Works with the site closed.
          </p>
          {!wallet ? (
            <div className="account-connect">
              <span>Connect your wallet to turn on notifications.</span>
              <WalletMultiButton />
            </div>
          ) : push.status === 'unsupported' ? (
            <p className="muted small">
              This browser doesn&apos;t support notifications. On iPhone, add this site to your home screen
              (Share → Add to Home Screen) and open it from there.
            </p>
          ) : push.status === 'blocked' ? (
            <p className="muted small">Notifications are blocked for this site. Allow them in your browser&apos;s site settings, then reload.</p>
          ) : (
            <>
              <div className="account-row">
                {push.status === 'on' ? '🔔 On for this device' : '🔕 Off'}
              </div>
              <button
                type="button"
                className={`btn ${push.status === 'on' ? '' : 'primary'}`}
                disabled={push.status === 'working'}
                onClick={push.status === 'on' ? push.disable : push.enable}
              >
                {push.status === 'working' ? '…' : push.status === 'on' ? 'Turn off' : 'Turn on notifications'}
              </button>
              {push.error && <div className="account-row error">{push.error}</div>}
            </>
          )}
        </section>

        <section className="account-card">
          <h2>Appearance</h2>
          <div className="segmented" role="radiogroup" aria-label="Theme">
            {[['system', 'System'], ['light', 'Light'], ['dark', 'Dark']].map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={themePref === value}
                className={themePref === value ? 'active' : ''}
                onClick={() => setThemePref(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <p className="muted small">System follows your device&apos;s light or dark setting. Saved in this browser.</p>
        </section>

        <section className="account-card">
          <h2>Tax reports</h2>
          <p className="muted">
            Your SpotTerminal activity as a CSV file for your tax app. Import your Solana wallet in the app as usual,
            then add this file as a separate account named SpotTerminal. Money moving into and out of SpotTerminal keeps
            your wallet&apos;s transaction IDs, so the app pairs it as transfers between your own accounts, and each
            limit order fill is a trade at your order&apos;s price.
          </p>
          <p className="muted small">
            If you traded when orders used payout accounts, that includes their rent: it isn&apos;t spent, it moves to an
            account you control and comes back when you close it, so it&apos;s a non-taxable transfer both ways (only network
            fees are a cost). There&apos;s no need to add the payout accounts to your tax app as wallets; that would count
            the rent twice.
          </p>
          {!wallet ? (
            <div className="account-row">Connect your wallet to download your reports.</div>
          ) : !tax ? (
            <div className="account-row"><span className="spinner" /> Loading…</div>
          ) : tax.entries === 0 && tax.scan && !tax.scan.done ? (
            <div className="account-row"><span className="spinner" /> Reading your SpotTerminal activity from the blockchain ({tax.scan.scanned} transactions so far)…</div>
          ) : tax.entries === 0 ? (
            <div className="account-row">No SpotTerminal activity yet.</div>
          ) : (
            <>
              <label className="account-row tax-year">
                Period
                <select value={taxYear} onChange={e => setTaxYear(e.target.value)}>
                  <option value="">All time</option>
                  {tax.years.map(y => <option key={y} value={y}>{y}</option>)}
                </select>
              </label>
              <div className="tax-apps">
                {TAX_APPS.map(a => (
                  <a
                    key={a.id}
                    className="btn"
                    href={`/api/tax/export?wallet=${wallet}&app=${a.id}${taxYear ? `&year=${taxYear}` : ''}`}
                    download
                  >
                    {a.name} CSV
                  </a>
                ))}
              </div>
              <div className="tax-howto">
                {TAX_APPS.map(a => (
                  <details key={a.id}>
                    <summary>How to import into {a.name}</summary>
                    <p>{a.howto}</p>
                  </details>
                ))}
              </div>
              <p className="muted small">
                Market orders and instant fills through Jupiter, and network fees, are ordinary transactions in your
                wallet, so they come in with your wallet import, not this file. Import each period once: re-importing
                the same rows can create duplicates in some apps.
              </p>
            </>
          )}
        </section>

        <section className="account-card">
          <h2>Close account and refund SOL rent</h2>
          <p className="muted">
            New orders need no deposit. If you placed orders before 29 December 2026, your payout accounts still hold
            a small SOL rent: closing your account refunds it. Your wallet may warn about a nonce, because that&apos;s
            what these accounts are.
          </p>

          {!wallet && (
            <div className="account-connect">
              <span>Connect your wallet to see your account.</span>
              <WalletMultiButton />
            </div>
          )}

          {wallet && !payout && !error && <div className="account-row"><span className="spinner" /> Loading…</div>}
          {wallet && error && <div className="account-row error">{error} <button type="button" className="btn small" onClick={load}>Retry</button></div>}

          {wallet && payout && (
            count === 0 && openOrders === 0 ? (
              scanning
                ? <div className="account-row"><span className="spinner" /> Looking for your account on the blockchain…</div>
                : <div className="account-row">Nothing to close or refund.</div>
            ) : (
              <>
                {openOrders > 0 && (
                  <p className="account-warning">This also cancels your {ordersText} and returns their funds to your wallet.</p>
                )}
                <button
                  type="button"
                  className="btn danger"
                  disabled={!!busy}
                  onClick={() => (openOrders > 0 ? setConfirming(true) : closeAccount())}
                >
                  {busy || (count > 0 ? `Close account and refund ${sol(payout.totalSol)}` : 'Close account')}
                </button>
              </>
            )
          )}
        </section>

        {confirming && (
          <Modal
            title="Close account?"
            danger
            onClose={() => setConfirming(false)}
            actions={(
              <>
                <button type="button" className="btn" onClick={() => setConfirming(false)}>Keep account</button>
                <button type="button" className="btn danger" onClick={closeAccount}>Cancel orders and close</button>
              </>
            )}
          >
            <p>
              This cancels your <strong>{ordersText}</strong> and returns their funds to your wallet
              {count > 0 && <> and refunds <strong>{sol(payout.totalSol)}</strong> of rent</>}.
            </p>
          </Modal>
        )}

        <p className="legal-links account-legal">
          <Link to="/terms">Terms of Service</Link>
          <Link to="/privacy">Privacy Policy</Link>
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
          <a href={REPO_URL} target="_blank" rel="noopener noreferrer">GitHub</a>
        </p>
        <p className="legal-links oss-note">
          {BRAND} is completely open source. You can read every line, or run it on your own computer
          with one command: see the README on GitHub.
        </p>
      </main>
    </div>
  );
}
