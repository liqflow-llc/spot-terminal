// End-to-end test of order placement, fills, withdrawals and cancels against the REAL Manifest
// program on a local validator (no real funds). Manifest's mainnet program is SBPF v3, which
// needs solana-test-validator 4.x (3.0.13 reports "Program is not deployed"; `agave-install
// update`). Start the validator first:
//
//   solana-test-validator --reset --ledger /tmp/ledger \
//     --url https://api.mainnet-beta.solana.com \
//     --clone-upgradeable-program MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms
//
// then, from backend/: node test/localnet-e2e.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import assert from 'assert/strict';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-e2e-'));
process.env.RPC_URL = process.env.RPC_URL || 'http://127.0.0.1:8899';
process.env.WS_URL = process.env.WS_URL || 'ws://127.0.0.1:8900';
process.env.DATA_DIR = dataDir;
process.env.WATCH_POLL_MS = process.env.WATCH_POLL_MS || '2000'; // keeper polling; production uses 5s

const { Keypair, LAMPORTS_PER_SOL, PublicKey, Transaction, sendAndConfirmTransaction } = await import('@solana/web3.js');
const spl = await import('@solana/spl-token');
const { Market, createSwapInstruction } = await import('@bonasa-tech/manifest-sdk');
const { connection } = await import('../src/solana.js');
const { ManifestMarkets } = await import('../src/venues/manifest/markets.js');
const { vaultAddress } = await import('../src/venues/manifest/instructions.js');
const { OrderStore } = await import('../src/orders/orderStore.js');
const { OrderService } = await import('../src/orders/orderService.js');
const { Keeper, loadKeeperKeypair } = await import('../src/orders/keeper.js');
const { Ledger } = await import('../src/orders/ledger.js');
const { assertNoNonce, makeLegacy } = await import('./lib/legacyOrder.mjs');
const { ChainHistory, deriveHistory, deriveTaxEntries } = await import('../src/history/chainHistory.js');

const NATIVE = spl.NATIVE_MINT;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log('  ', ...a);

async function airdrop(pk, sol) {
    const sig = await connection.requestAirdrop(pk, sol * LAMPORTS_PER_SOL);
    await connection.confirmTransaction(sig, 'confirmed');
}

async function tokenBalance(owner, mint) {
    if (mint.equals(NATIVE)) return BigInt(await connection.getBalance(owner, 'confirmed'));
    try {
        return BigInt((await connection.getTokenAccountBalance(spl.getAssociatedTokenAddressSync(mint, owner), 'confirmed')).value.amount);
    } catch {
        return 0n;
    }
}

async function waitFor(fn, label, timeoutMs = 30_000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        const v = await fn();
        if (v) return v;
        await sleep(500);
    }
    throw new Error(`Timed out waiting for: ${label}`);
}

// ---------- setup ----------
console.log('Setting up accounts, mints and markets…');
const maker = Keypair.generate();   // the app user
const taker = Keypair.generate();   // someone (e.g. Jupiter) trading against the user's orders
const keeper = loadKeeperKeypair();
await Promise.all([airdrop(maker.publicKey, 100), airdrop(taker.publicKey, 100), airdrop(keeper.publicKey, 2)]);

const BASE = await spl.createMint(connection, taker, taker.publicKey, null, 6);
const QUOTE = await spl.createMint(connection, taker, taker.publicKey, null, 6);
for (const owner of [maker, taker]) {
    for (const mint of [BASE, QUOTE]) {
        const ata = await spl.getOrCreateAssociatedTokenAccount(connection, taker, mint, owner.publicKey);
        await spl.mintTo(connection, taker, mint, ata.address, taker, 1_000_000n * 10n ** 6n);
    }
}
// Taker also needs a wSOL account to receive SOL from swaps.
await spl.getOrCreateAssociatedTokenAccount(connection, taker, NATIVE, taker.publicKey);

async function createMarket(base, quote) {
    const { ixs, signers } = await Market.setupIxs(connection, base, quote, taker.publicKey);
    await sendAndConfirmTransaction(connection, new Transaction().add(...ixs), [taker, ...signers]);
    return signers[0].publicKey.toBase58();
}
const mBQ = await createMarket(BASE, QUOTE);
const mBS = await createMarket(BASE, NATIVE);
log('markets', mBQ, '(BASE/QUOTE)', mBS, '(BASE/SOL)');

const markets = new ManifestMarkets();
await markets.scan();
const store = new OrderStore();
const ledger = new Ledger(path.join(dataDir, 'ledger.json'));
const service = new OrderService({ markets, store, keeperPubkey: keeper.publicKey, ledger });
const keeperSvc = new Keeper({ markets, store, keypair: keeper, ledger });
service.onPlaced = (id) => keeperSvc.track(id);
service.keeper = keeperSvc;
keeperSvc.start();
const inferred = []; // trades the market poller inferred from snapshots
markets.on('fills', (address, fills) => fills.forEach(f => inferred.push({ address, ...f })));

/** What a wallet does: sign every transaction it is handed, then send them back. */
async function signAndSubmit(prepared, { refund = false } = {}) {
    const signer = maker;
    // Only refunding old nonce accounts may touch a nonce.
    if (!refund) assertNoNonce(prepared);
    const signed = prepared.transactions.map(b64 => {
        const tx = Transaction.from(Buffer.from(b64, 'base64'));
        tx.partialSign(signer);
        return tx.serialize({ requireAllSignatures: false }).toString('base64');
    });
    return service.submit({ id: prepared.id, signed });
}

async function placeOrder(params) {
    const prepared = await service.prepareOrder({ wallet: maker.publicKey.toBase58(), ...params });
    assert.equal(prepared.step, 'sign', 'no setup step, ever');
    assert.equal(prepared.transactions.length, 1, 'just the order');
    const res = await signAndSubmit(prepared);
    return store.get(res.orderId);
}

const isFilled = (id) => waitFor(() => store.get(id).status === 'unclaimed' && store.get(id), 'keeper notices the fill');
const withdraw = async (market) => signAndSubmit(await service.prepareWithdraw({ wallet: maker.publicKey.toBase58(), market }));
const legacy = (order, opts = {}) => makeLegacy({ connection, store, ledger, order, owner: maker, keeper, ...opts });

async function swap(market, { baseIn, inAtoms }) {
    const m = await markets.refresh(market);
    const base = m.baseMint(), quote = m.quoteMint();
    const ix = createSwapInstruction({
        payer: taker.publicKey,
        market: new PublicKey(market),
        traderBase: spl.getAssociatedTokenAddressSync(base, taker.publicKey),
        traderQuote: spl.getAssociatedTokenAddressSync(quote, taker.publicKey),
        baseVault: vaultAddress(market, base),
        quoteVault: vaultAddress(market, quote),
        tokenProgramBase: spl.TOKEN_PROGRAM_ID,
    }, { params: { inAtoms: inAtoms.toString(), outAtoms: '0', isBaseIn: baseIn, isExactIn: true } });
    const pre = quote.equals(NATIVE) && !baseIn ? [
        // Fund taker's wSOL for SOL-in swaps.
        (await import('@solana/web3.js')).SystemProgram.transfer({ fromPubkey: taker.publicKey, toPubkey: spl.getAssociatedTokenAddressSync(NATIVE, taker.publicKey), lamports: inAtoms }),
        spl.createSyncNativeInstruction(spl.getAssociatedTokenAddressSync(NATIVE, taker.publicKey)),
    ] : [];
    await sendAndConfirmTransaction(connection, new Transaction().add(...pre, ix), [taker]);
}

const seatBalance = async (market, isBase) => {
    const m = await markets.refresh(market);
    return m.hasSeat(maker.publicKey) ? BigInt(m.getWithdrawableBalanceAtoms(maker.publicKey, isBase).toString()) : 0n;
};

let failures = 0;
async function test(name, fn) {
    console.log(`\n▶ ${name}`);
    try {
        await fn();
        console.log('  ✔ passed');
    } catch (err) {
        failures++;
        console.log('  ✘ FAILED:', err.message);
    }
}

// ---------- tests ----------

await test('Sell order fully filled → waits in the market, one withdraw moves it to the wallet', async () => {
    const quoteBefore = await tokenBalance(maker.publicKey, QUOTE);
    const baseBefore = await tokenBalance(maker.publicKey, BASE);
    const order = await placeOrder({ market: mBQ, side: 'sell', price: '2.5', size: '10' });
    assert.equal(order.status, 'open');
    assert.ok(!order.claimTx && !order.nonce, 'no payout is signed or stored');
    assert.equal(baseBefore - await tokenBalance(maker.publicKey, BASE), 10_000_000n, 'exactly 10 BASE left the wallet');

    await swap(mBQ, { baseIn: false, inAtoms: 30_000_000n }); // taker buys with 30 QUOTE, more than enough
    const filled = await isFilled(order.id);
    assert.equal(filled.filledAtoms, '10000000');
    assert.equal(await tokenBalance(maker.publicKey, QUOTE), quoteBefore, 'nothing moves without the owner');
    const seen = inferred.filter(f => f.address === mBQ);
    assert.ok(seen.some(f => f.side === 'buy' && Math.abs(f.price - 2.5) < 1e-9 && Math.abs(f.size - 10) < 1e-9), 'the fill was inferred from snapshots (buy 10 @ 2.5)');
    const res = await withdraw(mBQ);
    assert.equal(await tokenBalance(maker.publicKey, QUOTE) - quoteBefore, 25_000_000n, 'all 25 QUOTE in the wallet');
    assert.equal(store.get(order.id).status, 'claimed');
    assert.equal(store.get(order.id).claimSignature, res.signature);
    await assert.rejects(service.prepareWithdraw({ wallet: maker.publicKey.toBase58(), market: mBQ }), /Nothing to withdraw/);
});

await test('Buy order paid in SOL, fully filled → base tokens withdrawn', async () => {
    const baseBefore = await tokenBalance(maker.publicKey, BASE);
    const order = await placeOrder({ market: mBS, side: 'buy', price: '0.5', size: '4' });
    await swap(mBS, { baseIn: true, inAtoms: 5_000_000n }); // taker sells 5 BASE
    await isFilled(order.id);
    await withdraw(mBS);
    assert.equal(await tokenBalance(maker.publicKey, BASE) - baseBefore, 4_000_000n, 'exactly 4 BASE');
});

await test('Sell for SOL, fully filled → withdrawn as native SOL (wSOL unwrapped)', async () => {
    const order = await placeOrder({ market: mBS, side: 'sell', price: '0.4', size: '2' });
    const solBefore = await tokenBalance(maker.publicKey, NATIVE);
    await swap(mBS, { baseIn: false, inAtoms: 1_000_000_000n }); // taker buys with 1 SOL
    await isFilled(order.id);
    await withdraw(mBS);
    const gained = await tokenBalance(maker.publicKey, NATIVE) - solBefore;
    log('wallet +', gained, 'lamports native SOL');
    assert.ok(gained <= 800_000_000n && gained > 800_000_000n - 100_000n, '0.8 SOL as native SOL, minus the network fee');
    assert.equal(await connection.getAccountInfo(spl.getAssociatedTokenAddressSync(NATIVE, maker.publicKey)), null, 'no wSOL account left behind');
});

await test('Partially filled then cancelled → everything back in the wallet', async () => {
    const baseBefore = await tokenBalance(maker.publicKey, BASE);
    const quoteBefore = await tokenBalance(maker.publicKey, QUOTE);
    const order = await placeOrder({ market: mBQ, side: 'sell', price: '3', size: '10' });
    await swap(mBQ, { baseIn: false, inAtoms: 12_000_000n }); // buys 4 BASE
    await sleep(3000);
    assert.equal(store.get(order.id).status, 'open', 'a partial fill leaves it open');
    await signAndSubmit(await service.prepareCancel({ wallet: maker.publicKey.toBase58(), orderId: order.id }));
    assert.equal(store.get(order.id).status, 'cancelled');
    assert.equal(await tokenBalance(maker.publicKey, BASE) - baseBefore, -4_000_000n, 'only the 4 BASE that sold are gone');
    assert.equal(await tokenBalance(maker.publicKey, QUOTE) - quoteBefore, 12_000_000n, '12 QUOTE received');
    assert.equal(await seatBalance(mBQ, true), 0n);
    assert.equal(await seatBalance(mBQ, false), 0n);
});

await test('Withdrawing a partial fill keeps the order open; the rest filling is still noticed', async () => {
    const quoteBefore = await tokenBalance(maker.publicKey, QUOTE);
    const order = await placeOrder({ market: mBQ, side: 'sell', price: '5', size: '4' });
    await swap(mBQ, { baseIn: false, inAtoms: 15_000_000n }); // 3 of 4
    await withdraw(mBQ);
    assert.equal(await tokenBalance(maker.publicKey, QUOTE) - quoteBefore, 15_000_000n);
    assert.equal(store.get(order.id).status, 'open');
    assert.equal(store.get(order.id).collectedAtoms, '3000000');
    await swap(mBQ, { baseIn: false, inAtoms: 10_000_000n }); // the last one: only 5 QUOTE arrive in the market
    await isFilled(order.id);
    await withdraw(mBQ);
    assert.equal(await tokenBalance(maker.publicKey, QUOTE) - quoteBefore, 20_000_000n);
    assert.equal(store.get(order.id).status, 'claimed');
});

await test('Order that crosses the spread executes immediately and is ready to withdraw', async () => {
    // An ask rests at 2.0; the user's buy at 2.2 takes it in full on arrival (self-trade is allowed on Manifest).
    const ask = await placeOrder({ market: mBQ, side: 'sell', price: '2', size: '3' });
    const order = await placeOrder({ market: mBQ, side: 'buy', price: '2.2', size: '3' });
    await isFilled(order.id);
    await isFilled(ask.id);
    await withdraw(mBQ);
    assert.equal(store.get(order.id).status, 'claimed');
    assert.equal(store.get(ask.id).status, 'claimed');
    assert.equal(await seatBalance(mBQ, true), 0n);
    assert.equal(await seatBalance(mBQ, false), 0n);
});

await test('Cancelling one order collects another\'s partial fill, without mistaking one for the other', async () => {
    const quoteBefore = await tokenBalance(maker.publicKey, QUOTE);
    const a = await placeOrder({ market: mBQ, side: 'sell', price: '5', size: '4' });
    const b = await placeOrder({ market: mBQ, side: 'sell', price: '9', size: '1' });
    await swap(mBQ, { baseIn: false, inAtoms: 10_000_000n }); // fills 2 of A's 4 BASE at 5
    await signAndSubmit(await service.prepareCancel({ wallet: maker.publicKey.toBase58(), orderId: b.id }));
    assert.equal(await tokenBalance(maker.publicKey, QUOTE) - quoteBefore, 10_000_000n, 'A\'s 10 QUOTE came along');
    await sleep(2500); // give the keeper a chance to get it wrong
    assert.equal(store.get(b.id).status, 'cancelled');
    assert.equal(store.get(a.id).status, 'open');
    await swap(mBQ, { baseIn: false, inAtoms: 10_000_000n }); // fills the rest of A
    await isFilled(a.id);
    await withdraw(mBQ);
    assert.equal(await tokenBalance(maker.publicKey, QUOTE) - quoteBefore, 20_000_000n);
});

await test('Placing another order uses what a filled one left in the market, and returns the rest', async () => {
    const quoteBefore = await tokenBalance(maker.publicKey, QUOTE);
    const sold = await placeOrder({ market: mBQ, side: 'sell', price: '2.5', size: '10' });
    await swap(mBQ, { baseIn: false, inAtoms: 25_000_000n });
    await isFilled(sold.id);
    const next = await placeOrder({ market: mBQ, side: 'buy', price: '1', size: '10' }); // locks 10 of the 25 QUOTE
    assert.equal(await tokenBalance(maker.publicKey, QUOTE) - quoteBefore, 15_000_000n, 'the other 15 QUOTE are in the wallet');
    assert.equal(store.get(sold.id).status, 'claimed');
    assert.equal(store.get(sold.id).collectedInto, next.id);
    assert.equal(await seatBalance(mBQ, false), 0n);
    await signAndSubmit(await service.prepareCancel({ wallet: maker.publicKey.toBase58(), orderId: next.id }));
    assert.equal(await tokenBalance(maker.publicKey, QUOTE) - quoteBefore, 25_000_000n);
});

await test('Cancelled or withdrawn through another app: never shown as filled by mistake, never stuck', async () => {
    const wallet = maker.publicKey.toBase58();
    const other = new OrderService({ markets, store: { forWallet: () => [], active: () => [], get: () => null, update() {}, noncesFor: () => [], noncesInUse: () => new Set() }, keeperPubkey: keeper.publicKey });
    const viaOther = async (prepared) => other.submit({ id: prepared.id, signed: prepared.transactions.map(b64 => { const tx = Transaction.from(Buffer.from(b64, 'base64')); tx.partialSign(maker); return tx.serialize().toString('base64'); }) });
    const a = await placeOrder({ market: mBQ, side: 'sell', price: '6', size: '2' });
    await viaOther(await other.prepareCancel({ wallet, orderId: `chain:${mBQ}:${a.sequenceNumber}` }));
    await waitFor(() => store.get(a.id).missingSince, 'keeper sees it left the book');
    assert.equal(store.get(a.id).status, 'open', 'not taken for a fill');
    store.update(a.id, { missingSince: Date.now() - 6 * 60_000 });
    keeperSvc.sweep();
    assert.equal(store.get(a.id).status, 'closed');

    const b = await placeOrder({ market: mBQ, side: 'sell', price: '2', size: '2' });
    await swap(mBQ, { baseIn: false, inAtoms: 4_000_000n });
    await isFilled(b.id);
    const moved = await other.prepareWithdraw({ wallet, market: mBQ });
    const { signature } = await viaOther(moved);
    // This withdrawal isn't in the server's ledger; put it there so the reconciliation below adds up.
    ledger.add({ key: `withdraw:${signature}`, wallet, kind: 'withdraw', sig: signature, market: mBQ, moves: [{ mint: QUOTE.toBase58(), atoms: 4_000_000n, dir: 'out' }] });
    ledger.add({ key: `cancel:other`, wallet, kind: 'cancel', sig: 'other', market: mBQ, moves: [{ mint: BASE.toBase58(), atoms: 2_000_000n, dir: 'out' }] });
    await sleep(1000);
    await markets.refresh(mBQ);
    keeperSvc.sweep();
    assert.equal(store.get(b.id).status, 'claimed', 'nothing left to withdraw, so it stops asking');
});

await test('An order placed with a pre-signed payout, before they were removed, still pays out by itself', async () => {
    const quoteBefore = await tokenBalance(maker.publicKey, QUOTE);
    const order = await legacy(await placeOrder({ market: mBQ, side: 'sell', price: '2.5', size: '10' }));
    await swap(mBQ, { baseIn: false, inAtoms: 25_000_000n });
    await waitFor(() => store.get(order.id).status === 'claimed', 'keeper pays out');
    assert.equal(await tokenBalance(maker.publicKey, QUOTE) - quoteBefore, 25_000_000n - 10n, 'with no approval');
});

await test('Withdrawing leaves an older order\'s partial proceeds for its payout', async () => {
    const quoteBefore = await tokenBalance(maker.publicKey, QUOTE);
    const old = await legacy(await placeOrder({ market: mBQ, side: 'sell', price: '5', size: '4' }));
    await swap(mBQ, { baseIn: false, inAtoms: 10_000_000n }); // 2 of 4
    const fresh = await placeOrder({ market: mBQ, side: 'sell', price: '4', size: '1' });
    await swap(mBQ, { baseIn: false, inAtoms: 4_000_000n });
    await isFilled(fresh.id);
    await withdraw(mBQ);
    const got = await tokenBalance(maker.publicKey, QUOTE) - quoteBefore;
    assert.ok(got >= 4_000_000n && got <= 4_000_010n, `only the new order's 4 QUOTE (got ${got})`);
    await swap(mBQ, { baseIn: false, inAtoms: 10_000_000n });
    await waitFor(() => store.get(old.id).status === 'claimed', 'the older order pays out in full');
    assert.ok(await tokenBalance(maker.publicKey, QUOTE) - quoteBefore >= 24_000_000n - 20n);
});

await test('Cancelling or editing an older order is an ordinary transaction, and discards its payout', async () => {
    const wallet = maker.publicKey.toBase58();
    const baseBefore = await tokenBalance(maker.publicKey, BASE);
    const a = await legacy(await placeOrder({ market: mBQ, side: 'sell', price: '50', size: '1' }));
    await signAndSubmit(await service.prepareCancel({ wallet, orderId: a.id })); // (checks it uses no nonce)
    assert.equal(store.get(a.id).status, 'cancelled');
    assert.equal(store.get(a.id).claimTx, undefined);
    assert.equal(await tokenBalance(maker.publicKey, BASE), baseBefore);
    const b = await legacy(await placeOrder({ market: mBQ, side: 'sell', price: '50', size: '1' }));
    const res = await signAndSubmit(await service.prepareEdit({ wallet, orderId: b.id, price: '51', size: '1' }));
    assert.equal(store.get(b.id).status, 'cancelled');
    assert.equal(store.get(b.id).claimTx, undefined);
    assert.equal(store.get(res.orderId).claimTx, undefined);
    await signAndSubmit(await service.prepareCancelAll({ wallet, market: mBQ }));
    assert.equal(await tokenBalance(maker.publicKey, BASE), baseBefore);
});

await test('Old payout accounts: rent refundable, except behind an open order; new orders need none', async () => {
    const wallet = maker.publicKey.toBase58();
    const open = await legacy(await placeOrder({ market: mBQ, side: 'sell', price: '50', size: '1' })); // rests
    const before = await service.payoutAccounts(wallet);
    log('payout accounts', before.accounts.length, 'in use', before.inUseCount, 'refundable', before.refundableSol, 'SOL');
    assert.ok(before.accounts.find(a => a.address === open.nonce)?.inUse, 'the open order\'s account is in use');
    assert.ok(before.refundableSol > 0, 'something to refund');
    const solBefore = await tokenBalance(maker.publicKey, NATIVE);
    const res = await signAndSubmit(await service.prepareClosePayout({ wallet }), { refund: true });
    assert.equal(res.refundedSol, before.refundableSol);
    assert.ok(await tokenBalance(maker.publicKey, NATIVE) - solBefore > BigInt(Math.round(before.refundableSol * 1e9)) - 100_000n, 'back in the wallet, minus a tx fee');
    await assert.rejects(service.prepareClosePayout({ wallet }), /backing open orders/);
    const quoteBefore = await tokenBalance(maker.publicKey, QUOTE);
    await swap(mBQ, { baseIn: false, inAtoms: 60_000_000n });
    await waitFor(() => store.get(open.id).status === 'claimed', 'the open order still pays out');
    assert.ok(await tokenBalance(maker.publicKey, QUOTE) - quoteBefore >= 50_000_000n - 10n);
    await signAndSubmit(await service.prepareClosePayout({ wallet }), { refund: true });
    assert.equal((await service.payoutAccounts(wallet)).accounts.length, 0, 'all closed');
    assert.equal((await service.prepareOrder({ wallet, market: mBQ, side: 'buy', price: '1', size: '1' })).step, 'sign', 'and nothing to set up again');
});

await test('Anyone can create a market for a token that has none, then trade it', async () => {
    const wallet = maker.publicKey.toBase58();
    const TOKEN = await spl.createMint(connection, taker, taker.publicKey, null, 9);
    await spl.mintTo(connection, taker, TOKEN, (await spl.getOrCreateAssociatedTokenAccount(connection, taker, TOKEN, maker.publicKey)).address, taker, 1_000n * 10n ** 9n);
    const prepared = await service.prepareCreateMarket({ wallet, baseMint: TOKEN.toBase58(), quoteMint: NATIVE.toBase58() });
    assert.equal(prepared.step, 'sign');
    log('create cost', prepared.summary.costSol, 'SOL');
    assert.ok(prepared.summary.costSol > 0 && prepared.summary.costSol < 0.05, 'cost is small rent');
    const res = await signAndSubmit(prepared);
    assert.equal(res.market, prepared.market);
    const again = await service.prepareCreateMarket({ wallet, baseMint: TOKEN.toBase58(), quoteMint: NATIVE.toBase58() });
    assert.deepEqual(again, { step: 'exists', market: res.market }, 'no duplicate market');
    const order = await placeOrder({ market: res.market, side: 'sell', price: '0.01', size: '100' });
    assert.equal(order.status, 'open', 'first order rests on the new market');
    await assert.rejects(service.prepareCreateMarket({ wallet, baseMint: maker.publicKey.toBase58(), quoteMint: NATIVE.toBase58() }), /not a token mint/);
});

await test('Orders priced >5% through the market need explicit consent', async () => {
    const guarded = new OrderService({ markets, store, keeperPubkey: keeper.publicKey, referencePrice: async () => 1 });
    const wallet = maker.publicKey.toBase58();
    await assert.rejects(guarded.prepareOrder({ wallet, market: mBQ, side: 'buy', price: '1.06', size: '1' }), e => e.code === 'PRICE_DEVIATION');
    await assert.rejects(guarded.prepareOrder({ wallet, market: mBQ, side: 'sell', price: '0.94', size: '1' }), e => e.code === 'PRICE_DEVIATION');
    // Within 5%, or on the safe side, or acknowledged: allowed.
    for (const params of [{ side: 'buy', price: '1.04' }, { side: 'buy', price: '0.5' }, { side: 'sell', price: '3' }, { side: 'buy', price: '1.5', acknowledgePriceRisk: true }]) {
        const prepared = await guarded.prepareOrder({ wallet, market: mBQ, size: '1', ...params });
        assert.equal(prepared.step, 'sign', JSON.stringify(params));
    }
});

await test('Edit a partly filled order: new price and size, surplus returned, old proceeds left to collect, new one fills', async () => {
    const wallet = maker.publicKey.toBase58();
    const order = await placeOrder({ market: mBQ, side: 'sell', price: '3', size: '10' });
    await swap(mBQ, { baseIn: false, inAtoms: 6_000_000n }); // buys 2 BASE at 3
    await sleep(2500);
    const baseBefore = await tokenBalance(maker.publicKey, BASE), quoteBefore = await tokenBalance(maker.publicKey, QUOTE);
    const prepared = await service.prepareEdit({ wallet, orderId: order.id, price: '4', size: '5' });
    const res = await signAndSubmit(prepared);
    const fresh = store.get(res.orderId), old = store.get(order.id);
    log('old', old.status, 'replacedBy', old.replacedBy?.slice(0, 8), '| new', fresh.status, fresh.price, fresh.baseAtoms);
    assert.equal(old.status, 'cancelled');
    assert.equal(old.replacedBy, fresh.id);
    assert.equal(fresh.status, 'open');
    const baseBack = await tokenBalance(maker.publicKey, BASE) - baseBefore;
    const quoteBack = await tokenBalance(maker.publicKey, QUOTE) - quoteBefore;
    log('returned: base', baseBack, 'quote', quoteBack);
    assert.equal(baseBack, 3_000_000n, '8 BASE were left; 5 stay on the book, 3 come back');
    assert.equal(quoteBack, 0n, 'what it sold is not collected by moving it');
    assert.equal(old.leftWaiting, true);
    // The new order fills like any other.
    const q2 = await tokenBalance(maker.publicKey, QUOTE);
    await swap(mBQ, { baseIn: false, inAtoms: 25_000_000n });
    await isFilled(fresh.id);
    await withdraw(mBQ);
    assert.ok(await tokenBalance(maker.publicKey, QUOTE) - q2 >= 26_000_000n - 10n, 'the old order\'s 2 x 3 and the edited one\'s 5 x 4');
    assert.equal(store.get(order.id).leftWaiting, undefined);
});

await test('Cancel all cancels every order on the market and returns the funds', async () => {
    const wallet = maker.publicKey.toBase58();
    const baseBefore = await tokenBalance(maker.publicKey, BASE);
    const a = await placeOrder({ market: mBQ, side: 'sell', price: '40', size: '1' });
    const b = await placeOrder({ market: mBQ, side: 'sell', price: '41', size: '2' });
    const res = await signAndSubmit(await service.prepareCancelAll({ wallet, market: mBQ }));
    log('cancelled', res.cancelled);
    assert.ok(res.cancelled >= 2);
    assert.equal(store.get(a.id).status, 'cancelled');
    assert.equal(store.get(b.id).status, 'cancelled');
    assert.equal(await tokenBalance(maker.publicKey, BASE), baseBefore, 'all 3 BASE back in the wallet');
    await assert.rejects(service.prepareCancelAll({ wallet, market: mBQ }), /No open orders/);
});

await test('Close account: cancels open orders on every market, returns their funds, refunds all rent', async () => {
    const wallet = maker.publicKey.toBase58();
    const a = await legacy(await placeOrder({ market: mBQ, side: 'sell', price: '70', size: '1' }));
    const b = await placeOrder({ market: mBS, side: 'sell', price: '70', size: '2' });
    const before = await service.payoutAccounts(wallet);
    log('open orders', before.openOrders, 'payout accounts', before.accounts.length, 'rent', before.totalSol, 'SOL');
    assert.ok(before.openOrders >= 2);
    const baseBefore = await tokenBalance(maker.publicKey, BASE);
    const solBefore = await tokenBalance(maker.publicKey, NATIVE);
    const prepared = await service.prepareCloseAccount({ wallet });
    log('one approval signs', prepared.transactions.length, 'transactions');
    const res = await signAndSubmit(prepared, { refund: true });
    log('cancelled', res.cancelled, 'refunded', res.refundedSol, 'SOL');
    assert.equal(res.cancelled, before.openOrders);
    assert.equal(store.get(a.id).status, 'cancelled');
    assert.equal(store.get(b.id).status, 'cancelled');
    assert.equal(store.forWallet(wallet).filter(o => o.status === 'open' || o.status === 'expired').length, 0, 'no open orders left');
    assert.ok(await tokenBalance(maker.publicKey, BASE) - baseBefore >= 3_000_000n, 'the orders\' BASE is back');
    assert.ok(await tokenBalance(maker.publicKey, NATIVE) - solBefore > BigInt(Math.round(before.totalSol * 1e9)) - 200_000n, 'rent back, minus fees');
    assert.equal((await service.payoutAccounts(wallet)).accounts.length, 0, 'all payout accounts closed');
    await assert.rejects(service.prepareCloseAccount({ wallet }), /nothing to close/);
});

await test('An expired order is marked expired and its funds come back with one withdraw', async () => {
    const wallet = maker.publicKey.toBase58();
    const baseBefore = await tokenBalance(maker.publicKey, BASE);
    const order = await placeOrder({ market: mBQ, side: 'sell', price: '60', size: '1', expiresInSeconds: 60 });
    assert.ok(order.lastValidSlot > 0 && order.expiresAt > Date.now());
    log('waiting for slot', order.lastValidSlot, '…');
    await waitFor(() => store.get(order.id).status === 'expired', 'keeper marks it expired', 120_000);
    assert.equal(await tokenBalance(maker.publicKey, BASE), baseBefore - 1_000_000n, 'funds still locked until withdrawn');
    await signAndSubmit(await service.prepareCancel({ wallet, orderId: order.id }));
    assert.equal(store.get(order.id).status, 'cancelled');
    assert.equal(await tokenBalance(maker.publicKey, BASE), baseBefore, 'the 1 BASE is back');
});

await test('Older order filled all but a small remainder → near-full payout, remainder cancellable later', async () => {
    const wallet = maker.publicKey.toBase58();
    const baseBefore = await tokenBalance(maker.publicKey, BASE);
    const quoteBefore = await tokenBalance(maker.publicKey, QUOTE);
    const order = await legacy(await placeOrder({ market: mBQ, side: 'buy', price: '1', size: '100' }), { dustBaseAtoms: 1_000_000n });
    await swap(mBQ, { baseIn: true, inAtoms: 99_500_000n }); // sells 99.5 BASE: 0.5 left resting
    const claimed = await waitFor(() => store.get(order.id).status === 'claimed' && store.get(order.id), 'near-full payout');
    assert.equal(claimed.remainderOnBook, true);
    assert.equal(await tokenBalance(maker.publicKey, BASE) - baseBefore, 99_000_000n, '99 BASE paid to the wallet');
    assert.equal(await seatBalance(mBQ, true), 500_000n, 'the other 0.5 BASE bought waits in the market');
    await signAndSubmit(await service.prepareCancel({ wallet, orderId: order.id }));
    const after = store.get(order.id);
    assert.equal(after.status, 'claimed');
    assert.equal(after.remainderOnBook, false);
    assert.equal(await tokenBalance(maker.publicKey, BASE) - baseBefore, 99_500_000n, 'all 99.5 BASE in the wallet');
    const quoteNet = await tokenBalance(maker.publicKey, QUOTE) - quoteBefore;
    assert.ok(quoteNet >= -99_500_000n && quoteNet <= -99_500_000n + 100n, `paid 99.5 QUOTE in all (net ${quoteNet})`);
});

await test('New order filled all but a sliver → the owner is told, and cancelling collects it', async () => {
    const wallet = maker.publicKey.toBase58();
    let told = null;
    keeperSvc.once('almostFilled', (o) => { told = o.id; });
    const baseBefore = await tokenBalance(maker.publicKey, BASE);
    const order = await placeOrder({ market: mBQ, side: 'buy', price: '1', size: '100' });
    await swap(mBQ, { baseIn: true, inAtoms: 99_999_958n });
    await waitFor(() => told === order.id, 'notification');
    assert.equal(store.get(order.id).status, 'open');
    await signAndSubmit(await service.prepareCancel({ wallet, orderId: order.id }));
    assert.equal(await tokenBalance(maker.publicKey, BASE) - baseBefore, 99_999_958n);
    assert.equal(store.get(order.id).filledAtoms, '99999958', 'so the history can show it as filled');
});

await test('History rebuilt from the chain matches every order the server recorded', async () => {
    const wallet = maker.publicKey.toBase58();
    const history = new ChainHistory();
    await history.scan(wallet);
    for (const m of new Set(store.forWallet(wallet).map(o => o.market))) await markets.refresh(m);
    const d = deriveHistory(history.state(wallet).items, { markets, wallet, fills: history.state(wallet).fills, decimals: () => 6, symbol: m => m.slice(0, 4) });
    const byKey = new Map(d.orders.map(o => [`${o.market}:${o.sequenceNumber}`, o]));
    const recorded = store.forWallet(wallet).filter(o => o.sequenceNumber && o.placeSignature);
    log('recorded orders', recorded.length, '| from the chain', d.orders.length, '| statuses', JSON.stringify(d.orders.reduce((c, o) => ({ ...c, [o.status]: (c[o.status] || 0) + 1 }), {})));
    for (const o of recorded) {
        const c = byKey.get(`${o.market}:${o.sequenceNumber}`);
        assert.ok(c, `order ${o.id.slice(0, 8)} (${o.side} ${o.price}) found on chain`);
        assert.equal(c.side, o.side);
        assert.ok(Math.abs(c.price / o.price - 1) < 1e-9, `price ${c.price} vs ${o.price}`);
        assert.ok(Math.abs(c.size - Number(o.baseAtoms) / 10 ** o.baseDecimals) < 1e-9, 'size');
        const expected = o.status === 'claimed' ? (o.remainderOnBook === false ? ['cancelled'] : o.remainderOnBook ? ['open'] : ['filled'])
            : o.status === 'cancelled' ? ['cancelled', 'filled'] // a cancel that found it already filled
                : o.status === 'closed' ? ['cancelled'] // cancelled through another app
                    : o.status === 'unclaimed' ? ['filled'] : [o.status];
        assert.ok(expected.includes(c.status), `order ${o.id.slice(0, 8)}: recorded ${o.status}, chain says ${c.status}`);
        if (c.status === 'filled') assert.equal(c.filled, c.size);
        const recordedFill = Number(o.filledAtoms || 0) / 10 ** o.baseDecimals;
        if (c.filled !== recordedFill) log(`  fill differs: ${o.side} ${o.price} x${c.size} (${o.market.slice(0, 4)} #${o.sequenceNumber}) recorded ${recordedFill} ${o.status}, chain ${c.filled} ${c.status}`);
    }
    // Payout accounts: what the wallet set up and didn't close is what the store holds.
    assert.deepEqual([...d.payoutAccounts].sort(), [...store.noncesFor(wallet)].sort(), 'payout accounts match');
});

/** Deposits − withdrawals ± fills, per token, against what SpotTerminal holds for the wallet now. */
async function reconcile(entries, label) {
    const wallet = maker.publicKey.toBase58();
    const net = new Map(), fillsPerMint = new Map();
    const add = (map, mint, v) => map.set(mint, (map.get(mint) || 0n) + v);
    for (const e of entries) {
        for (const m of e.moves) add(net, m.mint, m.dir === 'in' ? BigInt(m.atoms) : -BigInt(m.atoms));
        if (e.trade) {
            const t = e.trade, b = BigInt(t.baseAtoms), q = BigInt(t.quoteAtoms);
            add(net, t.baseMint, t.side === 'sell' ? -b : b);
            add(net, t.quoteMint, t.side === 'sell' ? q : -q);
            add(fillsPerMint, t.quoteMint, 1n);
        }
    }
    // What SpotTerminal holds for the wallet now: seat balances in every market it used (no open
    // orders remain at this point), plus the rent in its payout accounts.
    assert.equal(store.forWallet(wallet).filter(o => ['open', 'expired', 'claiming', 'unclaimed'].includes(o.status)).length, 0, 'no open orders left');
    const held = new Map();
    for (const address of new Set(store.forWallet(wallet).map(o => o.market))) {
        const m = await markets.refresh(address);
        if (!m.hasSeat(maker.publicKey)) continue;
        add(held, m.baseMint().toBase58(), BigInt(m.getWithdrawableBalanceAtoms(maker.publicKey, true).toString()));
        add(held, m.quoteMint().toBase58(), BigInt(m.getWithdrawableBalanceAtoms(maker.publicKey, false).toString()));
    }
    for (const n of store.noncesFor(wallet)) add(held, NATIVE.toBase58(), BigInt(await connection.getBalance(new PublicKey(n), 'confirmed')));
    for (const mint of new Set([...net.keys(), ...held.keys()])) {
        const diff = (net.get(mint) || 0n) - (held.get(mint) || 0n);
        const tolerance = fillsPerMint.get(mint) || 0n; // the program may round each match by an atom
        log(`${label} ${mint.slice(0, 6)}: entries ${net.get(mint) || 0n}, held ${held.get(mint) || 0n}, diff ${diff}`);
        assert.ok(diff >= -tolerance && diff <= tolerance, `${mint} reconciles within ${tolerance} atoms (diff ${diff})`);
    }
}

await test('Tax ledger reconciles with the chain: deposits − withdrawals ± fills = what SpotTerminal holds, per token', async () => {
    const wallet = maker.publicKey.toBase58();
    const entries = ledger.forWallet(wallet);
    const kinds = {};
    for (const e of entries) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
    log('ledger entries by kind:', JSON.stringify(kinds));
    for (const k of ['setup', 'place', 'fill', 'claim', 'cancel', 'edit', 'cancelAll', 'withdraw', 'closePayout', 'closeAccount']) assert.ok(kinds[k], `recorded ${k}`);
    await reconcile(entries, 'server ledger');
});

await test('Tax entries rebuilt from the chain alone reconcile the same way', async () => {
    const wallet = maker.publicKey.toBase58();
    const history = new ChainHistory();
    await history.scan(wallet);
    const entries = deriveTaxEntries(history.state(wallet).items, { wallet, markets, fills: history.state(wallet).fills });
    const kinds = {};
    for (const e of entries) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
    log('from the chain, by kind:', JSON.stringify(kinds));
    for (const k of ['setup', 'place', 'fill', 'claim', 'cancel', 'edit', 'closePayout']) assert.ok(kinds[k], `found ${k}`); // closing the account is cancels, then a closePayout
    assert.ok(entries.filter(e => e.moves.some(m => m.rent)).length >= 2, 'payout-account rent in and out');
    await reconcile(entries, 'chain');
});

await sleep(1000);
console.log(failures ? `\n${failures} test(s) FAILED` : '\nAll tests passed');
fs.rmSync(dataDir, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
