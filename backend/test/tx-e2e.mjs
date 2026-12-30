// Transaction failure modes: the things that go wrong between "prepare" and "landed" when a real
// person and a real wallet are in the loop. They're the hardest bugs to reproduce by hand, so each
// one is reproduced here on purpose:
//   - approving slower than a blockhash lives (~30 s on mainnet): a clear message, nothing
//     changes, and the signed transaction can never land later; the app then asks the wallet again
//   - a wallet that puts in a fresh blockhash after a slow review (Ledger's two-step signing)
//   - rejecting or abandoning a request, a wallet that changes the transaction, the wrong signer,
//     double submits
//   - the chain changing between prepare and approval (order filled before the cancel is signed)
//   - not enough SOL
// Every failure must reach the user as a clear message (a UserError), never "Something went wrong".
//
// Self-contained: starts its own validator with 50 ms slots (8 ticks/slot) so a blockhash expires
// in ~8 s instead of ~30 s.
//
//   cd backend && node test/tx-e2e.mjs [path-to-chrome]
// Needs: network access (clones the Manifest program from mainnet), a test build of the frontend
// for the UI part: (cd frontend && npm run build:test).
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import assert from 'assert/strict';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CHROME = process.argv[2] || '/usr/bin/google-chrome';
const RPC_PORT = 8999;
const RPC = `http://127.0.0.1:${RPC_PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-tx-'));
const dataDir = path.join(tmp, 'data');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log('  ', ...a);

// ---------- a fast local validator ----------
console.log('Starting a fast validator (50 ms slots)…');
const validator = spawn('solana-test-validator', [
    '--reset', '--ledger', path.join(tmp, 'ledger'), '--ticks-per-slot', '8',
    '--rpc-port', String(RPC_PORT), '--faucet-port', '9911', '--gossip-port', '9912', '--dynamic-port-range', '9920-9990',
    '--url', 'https://api.mainnet-beta.solana.com', '--clone-upgradeable-program', 'MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms',
], { stdio: 'ignore' });
let backend = null, browser = null;
const cleanup = () => {
    backend?.kill();
    validator.kill();
};
process.on('exit', cleanup);
for (let i = 0; ; i++) {
    try {
        const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' });
        if ((await r.json()).result === 'ok') break;
    } catch { /* starting */ }
    if (i > 120) throw new Error('validator did not start');
    await sleep(500);
}

process.env.RPC_URL = RPC;
process.env.WS_URL = `ws://127.0.0.1:${RPC_PORT + 1}`;
process.env.DATA_DIR = dataDir;
process.env.WATCH_POLL_MS = '1000';

const { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, TransactionMessage, VersionedTransaction, ComputeBudgetProgram, sendAndConfirmTransaction } = await import('@solana/web3.js');
const spl = await import('@solana/spl-token');
const { Market, createSwapInstruction } = await import('@bonasa-tech/manifest-sdk');
const { connection } = await import('../src/solana.js');
// web3.js reuses a blockhash for up to 30 s; on this validator one lives ~8 s. Always fetch fresh.
connection._blockhashWithExpiryBlockHeight = () => connection.getLatestBlockhash('confirmed');
const { ManifestMarkets } = await import('../src/venues/manifest/markets.js');
const { batchUpdateIx, vaultAddress } = await import('../src/venues/manifest/instructions.js');
const { OrderStore, orderTotals } = await import('../src/orders/orderStore.js');
const { OrderService, UserError } = await import('../src/orders/orderService.js');
const { Keeper, loadKeeperKeypair } = await import('../src/orders/keeper.js');
const { Ledger } = await import('../src/orders/ledger.js');
const { default: bs58 } = await import('bs58');
const { assertNoNonce, makeLegacy } = await import('./lib/legacyOrder.mjs');

async function airdrop(pk, sol) {
    await connection.confirmTransaction(await connection.requestAirdrop(pk, sol * LAMPORTS_PER_SOL), 'confirmed');
}
async function waitFor(fn, label, timeoutMs = 30_000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        const v = await fn();
        if (v) return v;
        await sleep(250);
    }
    throw new Error(`Timed out waiting for: ${label}`);
}

// ---------- chain setup ----------
console.log('Setting up wallets, tokens and a market…');
const maker = Keypair.generate(), taker = Keypair.generate(), poor = Keypair.generate();
const keeper = loadKeeperKeypair();
await Promise.all([airdrop(maker.publicKey, 50), airdrop(taker.publicKey, 50), airdrop(keeper.publicKey, 2)]);
await sendAndConfirmTransaction(connection, new Transaction().add(SystemProgram.transfer({ fromPubkey: taker.publicKey, toPubkey: poor.publicKey, lamports: 2_000_000 })), [taker]);
const BASE = await spl.createMint(connection, taker, taker.publicKey, null, 6);
const QUOTE = await spl.createMint(connection, taker, taker.publicKey, null, 6);
for (const owner of [maker, taker]) {
    for (const mint of [BASE, QUOTE]) {
        const ata = await spl.getOrCreateAssociatedTokenAccount(connection, taker, mint, owner.publicKey);
        await spl.mintTo(connection, taker, mint, ata.address, taker, 1_000_000n * 10n ** 6n);
    }
}
const createMarket = async (base, quote) => {
    const { ixs, signers } = await Market.setupIxs(connection, base, quote, taker.publicKey);
    await sendAndConfirmTransaction(connection, new Transaction().add(...ixs), [taker, ...signers]);
    return signers[0].publicKey.toBase58();
};
const mBQ = await createMarket(BASE, QUOTE);
const mBQ2 = await createMarket(BASE, QUOTE); // a second market, for Collect all

const markets = new ManifestMarkets();
await markets.scan();
const store = new OrderStore();
const ledger = new Ledger(path.join(dataDir, 'ledger.json'));
const service = new OrderService({ markets, store, keeperPubkey: keeper.publicKey, ledger });
const keeperSvc = new Keeper({ markets, store, keypair: keeper, ledger });
service.onPlaced = (id) => keeperSvc.track(id);
service.keeper = keeperSvc;
keeperSvc.start();
const wallet = maker.publicKey.toBase58();

// ---------- what a wallet does ----------
const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const rawSign = (message, keypair) => crypto.sign(null, message, crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, Buffer.from(keypair.secretKey.slice(0, 32))]), format: 'der', type: 'pkcs8' }));

function sign(prepared, signer = maker, { tamper = false } = {}) {
    const isVersioned = (i) => (prepared.versionFlags ? prepared.versionFlags[i] : prepared.versioned);
    return prepared.transactions.map((b64, i) => {
        if (isVersioned(i)) {
            const tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
            tx.sign([signer]);
            return Buffer.from(tx.serialize()).toString('base64');
        }
        const tx = Transaction.from(Buffer.from(b64, 'base64'));
        if (tamper) tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 12_345 })); // a "helpful" wallet
        if (signer === maker) {
            // Like a wallet: sign the message as it now stands, keep the other signatures as they are.
            tx.addSignature(maker.publicKey, rawSign(tx.serializeMessage(), maker));
        } else {
            // The wrong account's signature in the wallet's slot (another account in the same wallet).
            tx.addSignature(maker.publicKey, rawSign(tx.serializeMessage(), signer));
        }
        return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64');
    });
}
const submit = (prepared, signed = sign(prepared)) => service.submit({ id: prepared.id, signed });

/** The failure must be a clear message for the user (not "Something went wrong"). */
async function expectUserError(promise, pattern) {
    try {
        await promise;
    } catch (err) {
        assert.ok(err instanceof UserError, `expected a clear message, got an internal error: ${err.message}`);
        assert.match(err.message, pattern);
        log('user sees:', JSON.stringify(err.message));
        return err;
    }
    throw new Error(`expected a failure matching ${pattern}`);
}

/** Wait until a blockhash fetched now is dead: a transaction built on it could no longer land. */
async function outliveABlockhash() {
    const { blockhash } = await connection.getLatestBlockhash('confirmed');
    const started = Date.now();
    await waitFor(async () => !(await connection.isBlockhashValid(blockhash, { commitment: 'confirmed' })).value, 'blockhash expiry', 60_000);
    log(`a blockhash from the prepare time is now dead (${((Date.now() - started) / 1000).toFixed(1)}s)`);
}

/**
 * Approved only after its blockhash died: the user gets a clear "took too long" message, `state()`
 * is unchanged, and the signed transaction can never land later (nothing left to replay).
 */
async function expectExpired(prepared, state) {
    const signed = sign(prepared);
    await outliveABlockhash();
    const before = await state();
    const ledgerBefore = ledger.entries.length;
    const { code } = await expectUserError(submit(prepared, signed), /took too long to approve and expired/);
    assert.equal(code, 'EXPIRED', 'the app knows it can safely ask again');
    assert.equal(ledger.entries.length, ledgerBefore, 'nothing recorded for tax: nothing happened');
    await assert.rejects(connection.sendRawTransaction(Buffer.from(signed[0], 'base64')), 'the expired signed transaction is dead');
    assert.deepEqual(await state(), before, 'nothing changed');
}
const walletState = async () => ({
    // (A failed attempt is listed in the order history as "Failed"; it holds nothing.)
    orders: store.forWallet(wallet).filter(o => o.status !== 'failed').map(o => `${o.id}:${o.status}:${o.price}`),
    payoutAccounts: store.noncesFor(wallet).length,
    base: String(await baseBalance()),
});

async function placeOrder(params) {
    const prepared = await service.prepareOrder({ wallet, ...params });
    assertNoNonce(prepared);
    return store.get((await submit(prepared)).orderId);
}

async function takerBuys(market, quoteAtoms) {
    const m = await markets.refresh(market);
    const ix = createSwapInstruction({
        payer: taker.publicKey, market: new PublicKey(market),
        traderBase: spl.getAssociatedTokenAddressSync(m.baseMint(), taker.publicKey),
        traderQuote: spl.getAssociatedTokenAddressSync(m.quoteMint(), taker.publicKey),
        baseVault: vaultAddress(market, m.baseMint()), quoteVault: vaultAddress(market, m.quoteMint()),
        tokenProgramBase: spl.TOKEN_PROGRAM_ID,
    }, { params: { inAtoms: quoteAtoms.toString(), outAtoms: '0', isBaseIn: false, isExactIn: true } });
    await sendAndConfirmTransaction(connection, new Transaction().add(ix), [taker]);
}

const baseBalance = async (owner = maker.publicKey) => BigInt((await connection.getTokenAccountBalance(spl.getAssociatedTokenAddressSync(BASE, owner))).value.amount);

const withdraw = async () => submit(await service.prepareWithdraw({ wallet, market: mBQ }));
const legacy = (order) => makeLegacy({ connection, store, ledger, order, owner: maker, keeper });

let failures = 0;
async function test(name, fn) {
    console.log(`\n▶ ${name}`);
    try {
        await fn();
        console.log('  ✔ passed');
    } catch (err) {
        failures++;
        console.log('  ✘ FAILED:', err.stack || err.message);
    }
}

// ---------- slow approval: longer than a blockhash lives ----------

let open1;
await test('Order approved too slowly: clear message, no order; a fresh one works', async () => {
    const prepared = await service.prepareOrder({ wallet, market: mBQ, side: 'sell', price: '3', size: '5' });
    assert.equal(prepared.step, 'sign');
    await expectExpired(prepared, walletState);
    open1 = await placeOrder({ market: mBQ, side: 'sell', price: '3', size: '5' });
    assert.equal(open1.status, 'open');
});

await test('Edit approved too slowly: clear message, the order is untouched; a fresh edit works', async () => {
    await expectExpired(await service.prepareEdit({ wallet, orderId: open1.id, price: '3.5', size: '4' }), walletState);
    assert.equal(store.get(open1.id).status, 'open');
    const res = await submit(await service.prepareEdit({ wallet, orderId: open1.id, price: '3.5', size: '4' }));
    open1 = store.get(res.orderId);
    assert.equal(open1.price, 3.5);
});

await test('Cancel approved too slowly: clear message, the order stays open; a fresh cancel works', async () => {
    await expectExpired(await service.prepareCancel({ wallet, orderId: open1.id }), walletState);
    assert.equal(store.get(open1.id).status, 'open');
    await submit(await service.prepareCancel({ wallet, orderId: open1.id }));
    assert.equal(store.get(open1.id).status, 'cancelled');
});

await test('Cancel all approved too slowly: clear message, orders stay open; a fresh one works', async () => {
    const a = await placeOrder({ market: mBQ, side: 'sell', price: '40', size: '1' });
    const b = await placeOrder({ market: mBQ, side: 'sell', price: '41', size: '1' });
    await expectExpired(await service.prepareCancelAll({ wallet, market: mBQ }), walletState);
    await submit(await service.prepareCancelAll({ wallet, market: mBQ }));
    assert.equal(store.get(a.id).status, 'cancelled');
    assert.equal(store.get(b.id).status, 'cancelled');
});

await test('Create market approved too slowly: clear message, no market; a fresh one works', async () => {
    const TOKEN = await spl.createMint(connection, taker, taker.publicKey, null, 6);
    const prepared = await service.prepareCreateMarket({ wallet, baseMint: TOKEN.toBase58(), quoteMint: QUOTE.toBase58() });
    await expectExpired(prepared, async () => ({ ...(await walletState()), market: !!(await connection.getAccountInfo(new PublicKey(prepared.market))) }));
    const res = await submit(await service.prepareCreateMarket({ wallet, baseMint: TOKEN.toBase58(), quoteMint: QUOTE.toBase58() }));
    assert.ok(await connection.getAccountInfo(new PublicKey(res.market)), 'market exists');
});

// ---------- wallets doing unexpected things ----------

await test('A wallet that changes the transaction is refused, and the request can still be approved properly', async () => {
    const prepared = await service.prepareOrder({ wallet, market: mBQ, side: 'sell', price: '60', size: '1' });
    await expectUserError(submit(prepared, sign(prepared, maker, { tamper: true })), /does not match/);
    const res = await submit(prepared);
    assert.equal(store.get(res.orderId).status, 'open');
    await submit(await service.prepareCancel({ wallet, orderId: res.orderId }));
});

await test('A wallet that refreshes the blockhash after a slow review: accepted, but nothing else may change', async () => {
    const refresh = (prepared, blockhash, opts) => {
        const tx = Transaction.from(Buffer.from(prepared.transactions[0], 'base64'));
        tx.recentBlockhash = blockhash;
        return sign({ transactions: [tx.serialize({ requireAllSignatures: false }).toString('base64')] }, maker, opts);
    };
    const prepared = await service.prepareOrder({ wallet, market: mBQ, side: 'sell', price: '61', size: '1' });
    const old = Transaction.from(Buffer.from(prepared.transactions[0], 'base64')).recentBlockhash;
    await outliveABlockhash();
    const { blockhash } = await connection.getLatestBlockhash('confirmed');
    assert.notEqual(blockhash, old);
    await expectUserError(submit(prepared, refresh(prepared, blockhash, { tamper: true })), /does not match/);
    const res = await submit(prepared, refresh(prepared, blockhash));
    assert.equal(store.get(res.orderId).status, 'open');

    const cancel = await service.prepareCancel({ wallet, orderId: res.orderId });
    const madeUp = await expectUserError(submit(cancel, refresh(cancel, Keypair.generate().publicKey.toBase58())), /took too long/);
    assert.equal(madeUp.code, 'EXPIRED', 'a blockhash the network does not know is as good as an old one');
    assert.equal(store.get(res.orderId).status, 'open');
    await submit(await service.prepareCancel({ wallet, orderId: res.orderId }));

    // Swaps are versioned transactions: the same rule.
    const v0 = (lamports, hash) => new TransactionMessage({
        payerKey: maker.publicKey, recentBlockhash: hash, instructions: [SystemProgram.transfer({ fromPubkey: maker.publicKey, toPubkey: taker.publicKey, lamports })],
    }).compileToV0Message();
    const verify = (message) => {
        const tx = new VersionedTransaction(message);
        tx.sign([maker]);
        return service.verifySigned({ versioned: true, wallet, messages: [Buffer.from(v0(5, old).serialize())] }, [Buffer.from(tx.serialize()).toString('base64')]);
    };
    assert.equal(verify(v0(5, old)).length, 1);
    assert.equal(verify(v0(5, blockhash)).length, 1);
    assert.throws(() => verify(v0(6, blockhash)), /does not match/);
});

await test('Signed by a different wallet: refused', async () => {
    const prepared = await service.prepareOrder({ wallet, market: mBQ, side: 'sell', price: '60', size: '1' });
    await expectUserError(submit(prepared, sign(prepared, taker)), /missing the wallet signature|Invalid signature/);
    service.abandon({ id: prepared.id });
});

await test('The same approval submitted twice (double click, retry): one order, a clear second answer', async () => {
    const prepared = await service.prepareOrder({ wallet, market: mBQ, side: 'sell', price: '70', size: '1' });
    const signed = sign(prepared);
    const before = store.forWallet(wallet).length;
    const [first, second] = await Promise.allSettled([submit(prepared, signed), submit(prepared, signed)]);
    assert.equal([first, second].filter(r => r.status === 'fulfilled').length, 1, 'exactly one went through');
    const rejected = [first, second].find(r => r.status === 'rejected').reason;
    assert.ok(rejected instanceof UserError, `clear message, got: ${rejected.message}`);
    log('user sees:', JSON.stringify(rejected.message));
    assert.equal(store.forWallet(wallet).length, before + 1);
    const placed = (first.status === 'fulfilled' ? first : second).value;
    await submit(await service.prepareCancel({ wallet, orderId: placed.orderId }));
});

// ---------- the chain changes between prepare and approval ----------

await test('Order fills before its cancel is approved: clear message, order stays filled', async () => {
    const order = await placeOrder({ market: mBQ, side: 'sell', price: '2', size: '2' });
    const cancel = await service.prepareCancel({ wallet, orderId: order.id });
    await takerBuys(mBQ, 5_000_000n);
    await waitFor(() => store.get(order.id).status === 'unclaimed', 'keeper notices the fill');
    await expectUserError(submit(cancel), /can't go through anymore|changed/);
    assert.equal(store.get(order.id).status, 'unclaimed', 'not overwritten by the failed cancel');
    await withdraw();
    assert.equal(store.get(order.id).status, 'claimed');
});

await test('Order fills before its edit is approved: clear message, nothing changed', async () => {
    const order = await placeOrder({ market: mBQ, side: 'sell', price: '2', size: '2' });
    const edit = await service.prepareEdit({ wallet, orderId: order.id, price: '2.2', size: '2' });
    await takerBuys(mBQ, 5_000_000n);
    await waitFor(() => store.get(order.id).status === 'unclaimed', 'keeper notices the fill');
    await expectUserError(submit(edit), /unclaimed now|can't go through anymore|already filled/);
    assert.equal(store.get(order.id).status, 'unclaimed');
});

await test('The RPC lags right after an order is placed (no sequence number yet): the keeper looks it up and still notices the fill', async () => {
    const order = await placeOrder({ market: mBQ, side: 'sell', price: '2', size: '2' });
    const seq = order.sequenceNumber;
    assert.ok(seq, 'normally known straight away');
    store.update(order.id, { sequenceNumber: null }); // what a lagging RPC left us with
    await waitFor(() => store.get(order.id).sequenceNumber === seq, 'keeper backfills the sequence number');
    await takerBuys(mBQ, 5_000_000n);
    await waitFor(() => store.get(order.id).status === 'unclaimed', 'keeper notices the fill');
});

// ---------- money and capacity ----------

await test('Withdraw approved too slowly: clear message, the proceeds stay put; a fresh one works', async () => {
    await expectExpired(await service.prepareWithdraw({ wallet, market: mBQ }), walletState);
    await withdraw();
    assert.equal(store.unclaimed().length, 0, 'every filled order was collected');
});

await test('Not enough SOL to place an order: a clear message', async () => {
    const w = poor.publicKey.toBase58();
    await spl.mintTo(connection, taker, BASE, await spl.createAssociatedTokenAccountIdempotent(connection, taker, BASE, poor.publicKey, { commitment: 'confirmed' }), taker, 10n * 10n ** 6n);
    await expectUserError(service.prepareOrder({ wallet: w, market: mBQ, side: 'sell', price: '95', size: '1' }), /Not enough SOL/);
});

await test('Sent, but the network never picks it up: the user is told so, and nothing changed', async () => {
    const prepared = await service.prepareOrder({ wallet, market: mBQ, side: 'sell', price: '80', size: '1' });
    const before = await walletState();
    const real = connection.sendRawTransaction;
    let sends = 0;
    connection.sendRawTransaction = async (raw) => { sends++; return bs58.encode(Transaction.from(raw).signature); };
    try {
        await expectUserError(submit(prepared), /didn't pick up this transaction.*weren't charged/);
    } finally {
        connection.sendRawTransaction = real;
    }
    assert.ok(sends > 1, `kept sending it (${sends} times)`);
    assert.deepEqual(await walletState(), before);
});

await test('Dropped at first, then lands because it is sent again: one order', async () => {
    const prepared = await service.prepareOrder({ wallet, market: mBQ, side: 'sell', price: '81', size: '1' });
    const real = connection.sendRawTransaction;
    let sends = 0;
    connection.sendRawTransaction = async (raw, opts) => (++sends === 1 ? bs58.encode(Transaction.from(raw).signature) : real.call(connection, raw, opts));
    try {
        const res = await submit(prepared);
        assert.equal(store.get(res.orderId).status, 'open');
        await submit(await service.prepareCancel({ wallet, orderId: res.orderId }));
    } finally {
        connection.sendRawTransaction = real;
    }
});

await test('Landed, but reported as expired: treated as done, not as "nothing happened"', async () => {
    const prepared = await service.prepareOrder({ wallet, market: mBQ, side: 'sell', price: '82', size: '1' });
    const real = connection.confirmTransaction;
    connection.confirmTransaction = async (s, c) => { await real.call(connection, s, c); throw new Error(`Signature ${s.signature} has expired: block height exceeded.`); };
    let res;
    try { res = await submit(prepared); } finally { connection.confirmTransaction = real; }
    assert.equal(store.get(res.orderId).status, 'open');
    await submit(await service.prepareCancel({ wallet, orderId: res.orderId }));
});

const quoteBalance = async () => BigInt((await connection.getTokenAccountBalance(spl.getAssociatedTokenAddressSync(QUOTE, maker.publicKey))).value.amount);
await test('Collect all: a full fill, a partial fill and an expired order in two markets, one approval; amounts exactly as shown; a trading order stays', async () => {
    assert.equal(service.collectTargets(maker.publicKey).length, 0, 'nothing to collect yet');
    await expectUserError(service.prepareCollectAll({ wallet }), /nothing to collect/);
    const full = await placeOrder({ market: mBQ, side: 'sell', price: '2', size: '3' });
    const partial = await placeOrder({ market: mBQ2, side: 'sell', price: '2', size: '10' });
    const expiring = await placeOrder({ market: mBQ2, side: 'sell', price: '50', size: '7', expiresInSeconds: 60 });
    await takerBuys(mBQ, 6_000_000n);
    await takerBuys(mBQ2, 8_000_000n);
    await waitFor(() => store.get(full.id).status === 'unclaimed', 'the full fill is noticed');
    await waitFor(() => store.get(expiring.id).status === 'expired', 'the order expires', 150_000);
    await markets.refresh(mBQ2);
    assert.equal(service.collectTargets(maker.publicKey).length, 2);
    await expectExpired(await service.prepareCollectAll({ wallet }), walletState);
    const [b0, q0] = [await baseBalance(), await quoteBalance()];
    const prepared = await service.prepareCollectAll({ wallet });
    assert.equal(prepared.transactions.length, 2);
    const shown = Object.fromEntries(prepared.summary.markets.map(m => [m.market, [m.base.amount, m.quote.amount, m.orders.filter(o => o.status === 'expired').length]]));
    assert.deepEqual(shown, { [mBQ]: [0, 6, 0], [mBQ2]: [7, 8, 1] });
    const res = await submit(prepared);
    assert.equal(res.collected.length, 2);
    assert.equal(res.failed.length, 0);
    assert.equal(await baseBalance() - b0, 7_000_000n);
    assert.equal(await quoteBalance() - q0, 14_000_000n);
    assert.equal(store.get(full.id).status, 'claimed');
    assert.equal(store.get(expiring.id).status, 'cancelled');
    assert.equal(store.get(partial.id).status, 'open');
    assert.equal(service.collectTargets(maker.publicKey).length, 0);
});

await test('Collect all: one market fails, the other is still collected, and the failed one can be collected again', async () => {
    const a = await placeOrder({ market: mBQ, side: 'sell', price: '1.9', size: '1' });
    await takerBuys(mBQ, 1_900_000n);
    await takerBuys(mBQ2, 2_000_000n); // the partial order above
    await waitFor(() => store.get(a.id).status === 'unclaimed', 'fill noticed');
    await markets.refresh(mBQ2);
    const prepared = await service.prepareCollectAll({ wallet });
    assert.equal(prepared.transactions.length, 2);
    await withdraw(); // mBQ is collected some other way first: its transaction can't work any more
    const res = await submit(prepared);
    assert.deepEqual(res.collected.map(c => c.market), [mBQ2]);
    assert.deepEqual(res.failed.map(f => f.market), [mBQ]);
    log('user sees:', JSON.stringify(res.failed[0].error));
    assert.equal(service.collectTargets(maker.publicKey).length, 0);
    const [left] = store.forWallet(wallet).filter(o => o.market === mBQ2 && o.status === 'open');
    await submit(await service.prepareCancel({ wallet, orderId: left.id }));
});

await test('Collect all: only the chosen markets are collected, the others stay to collect later', async () => {
    const a = await placeOrder({ market: mBQ, side: 'sell', price: '1.9', size: '1' });
    const b = await placeOrder({ market: mBQ2, side: 'sell', price: '1.9', size: '2' });
    await takerBuys(mBQ, 1_900_000n);
    await takerBuys(mBQ2, 3_800_000n);
    await waitFor(() => [a, b].every(o => store.get(o.id).status === 'unclaimed'), 'both fills noticed');
    await expectUserError(service.prepareCollectAll({ wallet, markets: [] }), /nothing to collect/);
    await expectUserError(service.prepareCollectAll({ wallet, markets: mBQ }), /Invalid markets/);
    const q0 = await quoteBalance();
    const prepared = await service.prepareCollectAll({ wallet, markets: [mBQ2] });
    assert.equal(prepared.transactions.length, 1);
    assert.deepEqual(prepared.summary.markets.map(m => [m.market, m.quote.amount]), [[mBQ2, 3.8]]);
    await submit(prepared);
    assert.equal(await quoteBalance() - q0, 3_800_000n);
    assert.deepEqual([store.get(a.id).status, store.get(b.id).status], ['unclaimed', 'claimed']);
    assert.deepEqual(service.collectTargets(maker.publicKey).map(t => t.market), [mBQ]);
    await submit(await service.prepareCollectAll({ wallet }));
    assert.equal(await quoteBalance() - q0, 5_700_000n);
});

await test('Collect all: an order filled all but a sliver is closed and all of it arrives', async () => {
    const order = await placeOrder({ market: mBQ, side: 'sell', price: '1.8', size: '1000' });
    await takerBuys(mBQ, 1_799_100_000n); // 999.5 of 1000
    await markets.refresh(mBQ);
    assert.equal(store.get(order.id).status, 'open');
    const [b0, q0] = [await baseBalance(), await quoteBalance()];
    const prepared = await service.prepareCollectAll({ wallet });
    const [m] = prepared.summary.markets;
    assert.deepEqual([m.base.amount, m.quote.amount, m.orders.map(o => [o.status, o.size])], [0.5, 1799.1, [['open', 0.5]]]);
    await submit(prepared);
    assert.equal(await baseBalance() - b0, 500_000n);
    assert.equal(await quoteBalance() - q0, 1_799_100_000n);
    assert.equal(store.get(order.id).status, 'cancelled');
    assert.equal(service.collectTargets(maker.publicKey).length, 0);
});

await test('A fill is not offered to collect until the order is known to have filled, and is then recorded as filled', async () => {
    const order = await placeOrder({ market: mBQ, side: 'sell', price: '2', size: '2' });
    const tradesBefore = ledger.entries.filter(e => e.trade).length;
    keeperSvc.backfillSequence = async () => {}; // the RPC can't tell us the order's number yet
    store.update(order.id, { sequenceNumber: null });
    await takerBuys(mBQ, 4_000_000n);
    await markets.refresh(mBQ);
    assert.equal(service.collectTargets(maker.publicKey).length, 0, 'the money is there, but not offered');
    await expectUserError(service.prepareCollectAll({ wallet }), /nothing to collect/);
    await expectUserError(service.prepareWithdraw({ wallet, market: mBQ }), /still being confirmed/);
    delete keeperSvc.backfillSequence;
    await submit(await service.prepareWithdraw({ wallet, market: mBQ })); // looks it up by itself now
    const done = store.get(order.id);
    assert.deepEqual([done.status, done.filledAtoms, done.missingSince], ['claimed', '2000000', undefined]);
    assert.equal(ledger.entries.filter(e => e.trade).length, tradesBefore + 1, 'the sale is in the tax records');
});

await test('Moving a partly filled order moves nothing else: no funds in or out; what it sold is collected separately', async () => {
    const order = await placeOrder({ market: mBQ, side: 'sell', price: '2', size: '10' });
    await takerBuys(mBQ, 8_000_000n); // sells 4
    const [b0, q0] = [await baseBalance(), await quoteBalance()];
    const prepared = await service.prepareEdit({ wallet, orderId: order.id, price: '30', size: 'remaining' });
    assert.equal(prepared.summary.size, 6);
    const programs = Transaction.from(Buffer.from(prepared.transactions[0], 'base64')).instructions.map(ix => ix.programId.toBase58());
    const extras = ['ComputeBudget111111111111111111111111111111', 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'];
    assert.deepEqual(programs.filter(p => !extras.includes(p)), ['MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms'], 'only the swap of orders: no deposit, no withdrawal');
    const res = await submit(prepared);
    assert.equal(store.get(res.orderId).baseAtoms, '6000000');
    assert.equal(await baseBalance(), b0, 'no more tokens put up for sale');
    assert.equal(await quoteBalance(), q0, 'what it had sold is not touched');
    const [target] = service.collectTargets(maker.publicKey);
    assert.deepEqual([target.market, target.free], [mBQ, { base: 0n, quote: 8_000_000n }], 'but offered to collect');
    await withdraw();
    assert.equal(await quoteBalance() - q0, 8_000_000n);
    assert.equal(store.get(res.orderId).status, 'open', 'the moved order keeps trading');
    assert.deepEqual([store.get(order.id).collectedAtoms, store.get(order.id).leftWaiting], ['4000000', undefined]);
    assert.equal(service.collectTargets(maker.publicKey).length, 0);
    await submit(await service.prepareCancel({ wallet, orderId: res.orderId }));
    assert.equal(await baseBalance() - b0, 6_000_000n);
});

await test('An edited order is still the same order: amount, fills and time carry over, edit after edit', async () => {
    const first = await placeOrder({ market: mBQ, side: 'sell', price: '2', size: '10' });
    const move = async (id, change) => store.get((await submit(await service.prepareEdit({ wallet, orderId: id, ...change }))).orderId);
    const view = (o) => { const t = orderTotals(store, store.get(o.id)); return [t.size, t.filledBefore, t.filled, t.createdAt === first.createdAt]; };
    await takerBuys(mBQ, 8_000_000n); // 4 at 2
    const second = await move(first.id, { price: '2.5', size: 'remaining' });
    assert.deepEqual(view(second), [10, 4, undefined, true]);
    await takerBuys(mBQ, 5_000_000n); // 2 at 2.5
    // The amount typed is the whole order's: 12, of which 6 have sold.
    const stale = service.prepareEdit({ wallet, orderId: second.id, price: '30', total: '6' });
    await expectUserError(stale, /already sold 6.*larger amount/);
    const third = await move(second.id, { price: '30', total: '12' });
    assert.equal(third.baseAtoms, '6000000');
    assert.deepEqual(view(third), [12, 6, undefined, true]);
    assert.deepEqual(orderTotals(store, third).earlierFills, [{ price: 2.5, size: 2 }, { price: 2, size: 4 }]);
    // An edit that never lands leaves the order as it was.
    assert.deepEqual(orderTotals(store, { ...third, id: 'x', status: 'failed', replaces: third.id }).filledBefore, undefined);
    const q0 = await quoteBalance();
    await submit(await service.prepareCancel({ wallet, orderId: third.id }));
    assert.equal(await quoteBalance() - q0, 13_000_000n, 'cancelling collects all of its sales');
    assert.deepEqual(view(third), [12, 6, 6, true]);
});

await test('Money a moved order left waiting is never taken for the new one having filled', async () => {
    const order = await placeOrder({ market: mBQ, side: 'sell', price: '2', size: '8' });
    await takerBuys(mBQ, 8_000_000n); // sells 4 for 8 QUOTE, and the 4 left at 2 would bring exactly 8 more
    const { orderId } = await submit(await service.prepareEdit({ wallet, orderId: order.id, price: '2', size: 'remaining' }));
    // Cancelled through some other app, which leaves everything in the market.
    const ctx = await service.loadContext(maker.publicKey, mBQ);
    await sendAndConfirmTransaction(connection, new Transaction().add(batchUpdateIx({
        trader: maker.publicKey, market: mBQ, baseMint: ctx.baseMint, quoteMint: ctx.quoteMint,
        baseTokenProgram: ctx.baseTokenProgram, quoteTokenProgram: ctx.quoteTokenProgram, globals: ctx.globals, cancel: [store.get(orderId).sequenceNumber],
    })), [maker]);
    await markets.refresh(mBQ);
    keeperSvc.checkMarket(mBQ);
    assert.deepEqual([store.get(orderId).status, !!store.get(orderId).missingSince, store.get(orderId).filledAtoms], ['open', true, undefined], 'not filled');
    await withdraw();
    store.update(orderId, { status: 'closed' }); // (what the keeper does after five minutes)
});

await test('Cancel all: every market in one approval, or only the one asked for; lists the orders; fills are collected too', async () => {
    const place = (market, price) => placeOrder({ market, side: 'sell', price, size: '3' });
    const [a, b, c] = [await place(mBQ, '30'), await place(mBQ2, '31'), await place(mBQ2, '32')];
    const only = await service.prepareCancelAll({ wallet, market: mBQ2 });
    assert.deepEqual(only.summary.markets.map(m => [m.market, m.orders.map(o => o.id).sort()]), [[mBQ2, [b.id, c.id].sort()]]);
    service.abandon(only);
    await takerBuys(mBQ, 30_000_000n); // one of the 3 on the first market sells
    const [b0, q0] = [await baseBalance(), await quoteBalance()];
    const all = await service.prepareCancelAll({ wallet });
    assert.equal(all.transactions.length, 2);
    assert.deepEqual(all.summary.markets.flatMap(m => m.orders).map(o => [o.price, o.size]).sort(), [[30, 2], [31, 3], [32, 3]]);
    const res = await submit(all);
    assert.equal(res.cancelled, 3);
    assert.deepEqual([a, b, c].map(o => store.get(o.id).status), ['cancelled', 'cancelled', 'cancelled']);
    assert.equal(await baseBalance() - b0, 8_000_000n);
    assert.equal(await quoteBalance() - q0, 30_000_000n);
    await expectUserError(service.prepareCancelAll({ wallet }), /No open orders/);
});

let lastOrder;
await test('Close account approved too slowly: clear message, the order stays open, accounts kept', async () => {
    lastOrder = await legacy(await placeOrder({ market: mBQ, side: 'sell', price: '1.5', size: '1' }));
    await expectExpired(await service.prepareCloseAccount({ wallet }), walletState);
    assert.equal(store.get(lastOrder.id).status, 'open');
});

await test('An older order fills before Close account is approved: clear message, payout accounts kept; a fresh close works', async () => {
    const prepared = await service.prepareCloseAccount({ wallet });
    const accounts = store.noncesFor(wallet).length;
    await takerBuys(mBQ, 2_000_000n);
    await waitFor(() => store.get(lastOrder.id).status === 'claimed', 'keeper pays out');
    await expectUserError(submit(prepared), /can't go through anymore|changed/);
    assert.equal(store.noncesFor(wallet).length, accounts, 'no payout account closed');
    const res = await submit(await service.prepareCloseAccount({ wallet }));
    assert.ok(res.refundedSol > 0);
    assert.equal(store.noncesFor(wallet).length, 0);
});

// ---------- the same, through the real UI ----------

await test('UI: first order is one approval; too slow in the wallet → clear message; reject → "Cancelled", and the retry works', async () => {
    const dist = path.join(here, '../../frontend/dist-test');
    if (!fs.existsSync(path.join(dist, 'index.html'))) throw new Error('build the test frontend first: (cd frontend && npm run build:test)');
    const { default: puppeteer } = await import('puppeteer-core');
    const { installMockWallet } = await import('./lib/mockWallet.mjs');
    const user = Keypair.generate();
    const uiKeeper = Keypair.generate();
    await Promise.all([airdrop(user.publicKey, 10), airdrop(uiKeeper.publicKey, 2)]);
    const ata = await spl.createAssociatedTokenAccountIdempotent(connection, taker, BASE, user.publicKey, { commitment: 'confirmed' });
    await spl.mintTo(connection, taker, BASE, ata, taker, 1_000n * 10n ** 6n);
    const uiData = path.join(tmp, 'ui-data');
    fs.mkdirSync(uiData, { recursive: true });
    fs.writeFileSync(path.join(uiData, 'keeper.json'), JSON.stringify([...uiKeeper.secretKey]));
    const PORT = 3023;
    backend = spawn(process.execPath, [path.join(here, '../src/server.js')], {
        env: {
            ...process.env, DATA_DIR: uiData, PORT: String(PORT), KEEPER_KEYPAIR: path.join(uiData, 'keeper.json'),
            FRONTEND_DIST: dist,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let backendLog = '';
    backend.stdout.on('data', d => { backendLog += d; });
    backend.stderr.on('data', d => { backendLog += d; });
    await waitFor(() => backendLog.includes('[server] listening'), 'backend up', 60_000);
    const base = `http://127.0.0.1:${PORT}`;

    browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', userDataDir: path.join(tmp, 'chrome'), args: ['--no-first-run'] });
    let page;
    try {
        page = await browser.newPage();
        await page.setViewport({ width: 1600, height: 920 });
        await installMockWallet(page, user);
        const clickText = async (selector, text) => {
            await page.waitForFunction((sel, t) => [...document.querySelectorAll(sel)].some(el => el.textContent.trim().includes(t)), { timeout: 30000 }, selector, text);
            await page.evaluate((sel, t) => [...document.querySelectorAll(sel)].find(el => el.textContent.trim().includes(t)).click(), selector, text);
        };
        const setField = async (label, value) => {
            const handle = await page.evaluateHandle((l) => [...document.querySelectorAll('.of-field')].find(f => f.textContent.includes(l)).querySelector('input'), label);
            await handle.click({ clickCount: 3 });
            await handle.type(value);
        };
        // Only toasts that appear after clearToasts() count. (Toasts are React's to remove; the test
        // just remembers which ones it has already seen.)
        const toastSays = (text, timeout) => page.waitForFunction((t) => [...document.querySelectorAll('.toast')]
            .some(el => !window.__oldToasts?.has(el) && el.textContent.includes(t)), { timeout }, text);
        const clearToasts = () => page.evaluate(() => { window.__oldToasts = new Set(document.querySelectorAll('.toast')); });

        await page.goto(`${base}/trade/${mBQ}`, { waitUntil: 'domcontentloaded' });
        await clickText('button', 'Select Wallet');
        await clickText('.wallet-adapter-modal button', 'Mock Wallet');
        await page.waitForFunction(() => !document.querySelector('.topbar .wallet-adapter-button')?.textContent.includes('Select'), { timeout: 15000 });

        log('UI: a first order');
        await clickText('.of-side', 'Sell');
        await setField('Price', '90');
        await setField('Amount', '1');
        await sleep(300);
        await clickText('.of-submit', 'Sell');
        await toastSays('order placed', 90_000);
        assert.equal(await page.evaluate(() => window.__signCount), 1, 'one approval, no setup');

        log('UI: approving for longer than a blockhash lives (unlocking the wallet): asked once more, one order');
        await clearToasts();
        const openOrders = () => page.evaluate(() => document.querySelectorAll('.ap-table tbody tr').length);
        await page.waitForFunction(() => document.querySelectorAll('.ap-table tbody tr').length === 1, { timeout: 30_000 }); // the first order
        const ordersBefore = await openOrders();
        await page.evaluate(() => { window.__signCount = 0; window.__wallet.delaysMs = [12_000]; });
        await setField('Amount', '1');
        await clickText('.of-submit', 'Sell');
        await toastSays('Please approve once more', 60_000);
        await toastSays('order placed', 60_000);
        assert.equal(await page.evaluate(() => window.__signCount), 2, 'the wallet was asked twice');
        await page.waitForFunction((n) => document.querySelectorAll('.ap-table tbody tr').length > n, { timeout: 30_000 }, ordersBefore);
        assert.equal(await openOrders(), ordersBefore + 1, 'one order, not two');
        const text = await page.evaluate(() => [...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | '));
        assert.ok(!/took too long|Something went wrong/.test(text), text);

        log('UI: rejecting in the wallet');
        await clearToasts();
        await page.evaluate(() => { window.__wallet.delayMs = 0; window.__wallet.reject = true; });
        await setField('Amount', '1');
        await clickText('.of-submit', 'Sell');
        await toastSays('Cancelled in wallet', 30_000);
        await page.evaluate(() => { window.__wallet.reject = false; });

        log('UI: and right after, a normal order works');
        await clearToasts();
        const approvals = await page.evaluate(() => window.__signCount);
        await setField('Amount', '1');
        await clickText('.of-submit', 'Sell');
        await toastSays('order placed', 60_000);
        assert.equal(await page.evaluate(() => window.__signCount), approvals + 1, 'one approval');

        log('UI: Collect all is greyed out until an order fills, then lists what it collects');
        const collectBtn = () => page.evaluate(() => { const b = document.querySelector('.collect-all'); return [b.disabled, b.parentElement.title]; });
        assert.deepEqual(await collectBtn(), [true, "There's nothing to collect"]);
        await takerBuys(mBQ, 90_000_000n);
        const filledAt = Date.now();
        await page.waitForFunction(() => !document.querySelector('.collect-all').disabled, { timeout: 60_000 });
        log(`the button lit up ${((Date.now() - filledAt) / 1000).toFixed(1)}s after the fill`);
        assert.ok(Date.now() - filledAt < 8_000, 'noticed quickly');
        await clearToasts();
        const before = await page.evaluate(() => window.__signCount);
        await clickText('.collect-all', 'Collect all');
        await page.waitForFunction(() => document.querySelector('.settle-table')?.textContent.includes('90'), { timeout: 30_000 });
        assert.equal(await page.evaluate(() => window.__signCount), before, 'nothing signed before the list is shown and confirmed');
        await sleep(10_000); // reading it costs nothing
        await clickText('.modal button', 'Collect to wallet');
        await toastSays('Collected to wallet', 60_000);
        assert.equal(await page.evaluate(() => window.__signCount), before + 1, 'one approval');
        await page.waitForFunction(() => !document.querySelector('.modal') && document.querySelector('.collect-all').disabled, { timeout: 30_000 });

        log('UI: creating a market, approved too slowly every time: asked three times, then the dialog says so, and Try again opens the market');
        const FRESH = await spl.createMint(connection, taker, taker.publicKey, null, 6);
        await page.goto(`${base}/trade/${FRESH.toBase58()}-${QUOTE.toBase58()}`, { waitUntil: 'domcontentloaded' });
        await clickText('.no-market-notice button', 'Create');
        await page.waitForFunction(() => document.querySelector('.modal')?.textContent.includes('network rent'), { timeout: 30000 });
        await sleep(10_000); // reading the dialog for longer than a blockhash lives costs nothing
        await page.evaluate(() => { window.__wallet.delayMs = 12_000; });
        await clickText('.modal button', 'Create market');
        await page.waitForFunction(() => /took too long to approve/.test(document.querySelector('.modal .cm-error')?.textContent || ''), { timeout: 90000 });
        assert.equal(await page.evaluate(() => window.__signCount), 3, 'then it stops asking');
        await page.evaluate(() => { window.__wallet.delayMs = 0; });
        await clickText('.modal button', 'Try again');
        await page.waitForFunction(() => /^\/trade\/[^-]+$/.test(location.pathname) && !document.querySelector('.modal'), { timeout: 60000 });
        const made = await (await fetch(`${base}/api/markets/${page.url().split('/trade/')[1]}`)).json();
        assert.equal(made.base?.mint, FRESH.toBase58(), 'the new market is open');
    } catch (err) {
        // What the user was looking at, and what the server said.
        const toasts = await page?.evaluate(() => [...document.querySelectorAll('.toast')].map(t => t.textContent)).catch(() => []);
        log('toasts on screen:', JSON.stringify(toasts));
        const form = await page?.evaluate(() => ({
            button: document.querySelector('.of-submit')?.textContent, disabled: document.querySelector('.of-submit')?.disabled,
            approvals: window.__signCount, modal: document.querySelector('.modal')?.textContent?.slice(0, 200),
            amount: [...document.querySelectorAll('.of-field')].find(f => f.textContent.includes('Amount'))?.querySelector('input')?.value,
        })).catch(() => null);
        log('order form:', JSON.stringify(form));
        await page?.screenshot({ path: path.join(os.tmpdir(), 'spot-tx-failure.png') }).catch(() => {});
        log('screenshot:', path.join(os.tmpdir(), 'spot-tx-failure.png'));
        log('backend log (last 40 lines):\n' + backendLog.split('\n').slice(-40).join('\n'));
        throw err;
    } finally {
        await browser.close();
        browser = null;
    }
    const internal = backendLog.split('\n').filter(l => /\[api\] failed|Something went wrong|\[client\] crash/.test(l));
    assert.equal(internal.length, 0, `requests failed with an internal error:\n${internal.join('\n')}`);
});

console.log(failures ? `\n${failures} test(s) FAILED` : '\nAll transaction tests passed');
keeperSvc.stop?.();
cleanup();
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
