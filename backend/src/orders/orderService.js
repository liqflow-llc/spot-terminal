// Builds, verifies and submits Manifest order transactions.
//
// Every transaction is an ordinary one: signed now, sent now, and void 150 blocks after it was
// prepared (about half a minute at 0.2 s a block).
//  - Placing an order: create token accounts, wrap SOL if needed, claim a seat, deposit exactly
//    what the order locks, place it, unwrap leftover SOL.
//  - Manifest credits fills to the trader's balance inside the market, and only the owner's
//    signature can move them. A filled order shows as "withdraw" until its owner collects it.
//    Withdrawing, cancelling and placing another order on that market all collect what's waiting.
//  - Orders used to come with a pre-signed durable-nonce payout, which wallets rightly warn about.
//    That's gone: nothing here signs or uses a nonce any more, except refunding the rent of the
//    nonce accounts wallets created back then. Orders placed with such a payout keep it until
//    they fill (keeper.js) or are cancelled or edited, which discards it: it can't be sent without
//    the keeper's own signature.
import crypto from 'crypto';
import bs58 from 'bs58';
import {
    AddressLookupTableAccount, ComputeBudgetProgram, Message, NONCE_ACCOUNT_LENGTH, NonceAccount, PublicKey,
    SystemProgram, Transaction, TransactionInstruction, TransactionMessage, VersionedMessage, VersionedTransaction,
} from '@solana/web3.js';
import { Market } from '@bonasa-tech/manifest-sdk';
import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { getGlobalAddress } from '@bonasa-tech/manifest-sdk';
import { connection } from '../solana.js';
import {
    MEMO_CU, OrderType, ataIx, batchUpdateIx, claimSeatIx, depositIx, encodePrice, isNativeMint, memoIx,
    orderEconomics, quoteForBase, unwrapSolIx, withdrawIx, wrapSolIxs,
} from '../venues/manifest/instructions.js';
import { errorDetail, log, short } from '../log.js';
import { claimReservations, filledBeforeEdits, waitingProceeds } from './orderStore.js';
import { placedSequenceNumber, takerFill } from './sequence.js';
import { SOL_MINT, recordFill } from './ledger.js';

const PLACE_CU = 400_000;
const CANCEL_CU = 300_000;
const PRIORITY_MICROLAMPORTS = 50_000;
// How long a request can wait in the wallet. Longer than a transaction lives: a wallet can put a
// fresh blockhash in once the user has approved (Ledger's two-step signing).
const PREPARE_TTL_MS = 10 * 60 * 1000;
const MIN_BLOCKS_LEFT = 15; // about 3 s: with less, a transaction may not make it into a block
const CREATE_MARKET_CU = 100_000;
const MAX_SLIPPAGE_BPS = 1000;
const CANCEL_ALL_MAX = 6;
const MARKETS_MAX = 10; // markets (one transaction each) per Collect all / Cancel all; the rest on another go
const CONFIRMING_MAX_MS = 5 * 60 * 1000; // how long an order's own transaction can leave its outcome unknown
const STILL_CONFIRMING = 'Your last order on this market is still being confirmed. Please try again in a few seconds.';
// An open order filled all but this share is "collected": what's left is too little for anyone to take.
export const DUST_LEFT = 0.001;
const SLOT_SECONDS_FALLBACK = 0.22; // if the RPC can't say (it was 0.4 until Solana sped up in 2026)
const SLOT_TIME_CACHE_MS = 10 * 60 * 1000;
const RESEND_MS = 2000;
const MAX_EXPIRY_SECONDS = 30 * 24 * 3600;
const QUOTE_CACHE_MS = 3000;
const SWAP_MAX_PRIORITY_LAMPORTS = 1_000_000; // cap on Jupiter's priority fee (0.001 SOL)
/** Buying this far above (or selling this far below) the market price needs explicit consent. */
export const PRICE_WARN_DEVIATION = 0.05;

/** How much worse than the reference price an order is on the side that loses money, or null. */
export function adverseDeviation(side, price, reference) {
    if (!(reference > 0) || !(price > 0)) return null;
    return side === 'buy' ? price / reference - 1 : 1 - price / reference;
}

const NOT_ENOUGH_SOL = 'Not enough SOL in your wallet to pay for this transaction (network fee and account rent). Nothing was sent.';

let slotTime = { at: 0, seconds: SLOT_SECONDS_FALLBACK };
/** How long a slot takes now, measured over the last hour: an order's expiry is set in slots. */
export async function slotSeconds() {
    if (Date.now() - slotTime.at < SLOT_TIME_CACHE_MS) return slotTime.seconds;
    try {
        const samples = await connection.getRecentPerformanceSamples(60);
        const slots = samples.reduce((t, s) => t + s.numSlots, 0), seconds = samples.reduce((t, s) => t + s.samplePeriodSecs, 0);
        if (slots > 0 && seconds > 0) slotTime = { at: Date.now(), seconds: seconds / slots };
    } catch (err) {
        log.warn('orders', 'slot_time_failed', { msg: errorDetail(err) });
    }
    return slotTime.seconds;
}

const NEVER_LANDED = "The network didn't pick up this transaction before it expired, so nothing changed and you weren't charged. Please try again.";

const TOO_SLOW = 'This took too long to approve and expired, so nothing was sent. Please try again.';

/** What a failed send means for the user; null if it isn't one we can explain. */
function explainSendError(err) {
    const msg = err?.message || '';
    if (/blockhash not found|block height exceeded|has expired/i.test(msg)) {
        return TOO_SLOW;
    }
    if (/insufficient (funds|lamports)|no record of a prior credit/i.test(msg)) {
        return NOT_ENOUGH_SOL;
    }
    // The pre-send simulation failed: the chain changed between prepare and approval.
    if (/simulation failed/i.test(msg)) {
        return "This can't go through anymore: something changed since it was prepared (for example the order filled, or a balance moved). Nothing was sent. Please try again.";
    }
    return null;
}

export class UserError extends Error {
    constructor(message) {
        super(message);
        this.status = 400;
    }
}

/** "12.345" -> atoms (BigInt), flooring extra precision. Avoids float rounding on sizes. */
export function toAtoms(amount, decimals) {
    const str = typeof amount === 'number' ? amount.toFixed(Math.min(20, decimals + 2)) : String(amount).trim();
    if (!/^\d*\.?\d*$/.test(str) || str === '' || str === '.') throw new UserError('Invalid amount');
    const [whole, frac = ''] = str.split('.');
    return BigInt(whole || '0') * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
}

// Every transaction we build starts with these: its compute budget and the SpotTerminal memo.
const priorityIxs = (units) => [
    ComputeBudgetProgram.setComputeUnitLimit({ units: units + MEMO_CU }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY_MICROLAMPORTS }),
    memoIx(),
];

function parseWallet(wallet) {
    try {
        return new PublicKey(wallet);
    } catch {
        throw new UserError('Invalid wallet address');
    }
}

/** The bits of a pending request worth seeing in a log line. */
function describePending(p) {
    if (p.kind === 'order') {
        const o = p.order;
        return { market: short(o.market), side: o.side, price: o.price, base: o.baseAtoms, replaces: p.replaces, expires: o.expiresAt ? new Date(o.expiresAt).toISOString() : undefined };
    }
    if (p.kind === 'swap') return { in: p.result?.inAmount, out: p.result?.outAmount, price: p.result?.price };
    if (p.kind === 'smart') return { now_in: p.swap?.result?.inAmount, now_out: p.swap?.result?.outAmount, now_price: p.swap?.result?.price, rest: p.order?.baseAtoms, limit: p.order?.price, market: short(p.market) };
    if (p.kind === 'cancel') return { order: p.orderId };
    if (p.kind === 'collectAll' || p.kind === 'cancelAll') return { markets: p.parts?.map(x => short(x.market)).join(','), orders: p.parts?.reduce((n, x) => n + x.count, 0) };
    if (p.kind === 'createMarket') return { market: short(p.market) };
    if (p.kind === 'closePayout') return { accounts: p.nonceAddresses?.length, sol: p.refundLamports / 1e9 };
    if (p.kind === 'closeAccount') return { cancels: p.cancels?.flat().length, accounts: p.nonceAddresses?.length, sol: p.refundLamports / 1e9 };
    return {};
}

/**
 * A Jupiter Swap API v2 /build response as an unsigned v0 transaction paid by the wallet.
 * Jupiter includes each lookup table's addresses, so no extra RPC calls are needed.
 */
export function buildJupiterTransaction(built, payer) {
    const toIx = (i) => new TransactionInstruction({
        programId: new PublicKey(i.programId),
        keys: i.accounts.map(a => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })),
        data: Buffer.from(i.data, 'base64'),
    });
    const instructions = [
        ...(built.computeBudgetInstructions || []),
        ...(built.setupInstructions || []),
        built.swapInstruction,
        built.cleanupInstruction,
        ...(built.otherInstructions || []),
        built.tipInstruction,
    ].filter(Boolean).map(toIx);
    // The SpotTerminal memo, with room for it in Jupiter's compute-unit limit.
    const SET_LIMIT = 2;
    const limit = instructions.find(ix => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === SET_LIMIT);
    if (limit) limit.data.writeUInt32LE(limit.data.readUInt32LE(1) + MEMO_CU, 1);
    instructions.push(memoIx());
    // Make sure it carries a priority fee (Jupiter's budget instructions may only set the CU limit).
    const SET_PRICE = 3;
    if (!instructions.some(ix => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === SET_PRICE)) {
        instructions.unshift(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY_MICROLAMPORTS }));
    }
    const lookupTables = Object.entries(built.addressesByLookupTableAddress || {}).map(([key, addresses]) => new AddressLookupTableAccount({
        key: new PublicKey(key),
        state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: addresses.map(a => new PublicKey(a)) },
    }));
    const blockhash = bs58.encode(Uint8Array.from(built.blockhashWithMetadata.blockhash));
    const message = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions }).compileToV0Message(lookupTables);
    return new VersionedTransaction(message);
}

/**
 * Lamports a Jupiter swap transaction costs: the 5000-lamport signature fee plus the priority fee
 * (compute-unit limit x price from its budget instructions; our default price if it sets none).
 */
function swapFeeLamports(built) {
    let units = 200_000, microLamports = null;
    for (const ix of built.computeBudgetInstructions || []) {
        const data = Buffer.from(ix.data, 'base64');
        if (data[0] === 2) units = data.readUInt32LE(1);               // SetComputeUnitLimit
        if (data[0] === 3) microLamports = Number(data.readBigUInt64LE(1)); // SetComputeUnitPrice
    }
    return 5000 + Math.ceil((units * (microLamports ?? PRIORITY_MICROLAMPORTS)) / 1e6);
}

/** 1234500n, 6 -> "1.2345" */
function atomsToDecimal(atoms, decimals) {
    const s = atoms.toString().padStart(decimals + 1, '0');
    const whole = s.slice(0, s.length - decimals), frac = s.slice(s.length - decimals).replace(/0+$/, '');
    return frac ? `${whole}.${frac}` : whole;
}

function fitsInPacket(tx) {
    try {
        return tx.serialize().length <= 1232;
    } catch {
        return false; // serialize throws when the transaction overruns the packet size
    }
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * Whether a signed message is the one we built. Only the blockhash may differ: it says how long the
 * transaction is valid, not what it does, and a wallet may refresh it after a slow review.
 */
function isPrepared(message, expected, blockhash, { deserialize }) {
    if (message.equals(expected)) return true;
    const refreshed = deserialize(expected);
    refreshed.recentBlockhash = blockhash;
    return message.equals(Buffer.from(refreshed.serialize()));
}

const blockhashOf = (tx) => (tx.message ? tx.message.recentBlockhash : tx.recentBlockhash);

/** A signed versioned transaction must carry the message we built, signed by the wallet. */
function verifyVersioned(b64, expectedMessage, walletPk) {
    let tx;
    try {
        tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
    } catch {
        throw new UserError('Malformed signed transaction');
    }
    const message = Buffer.from(tx.message.serialize());
    if (!isPrepared(message, expectedMessage, tx.message.recentBlockhash, VersionedMessage)) throw new UserError('Signed transaction does not match the prepared one');
    const signers = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures);
    const index = signers.findIndex(k => k.equals(walletPk));
    const signature = index >= 0 ? tx.signatures[index] : null;
    if (!signature || signature.every(b => b === 0)) throw new UserError('Transaction is missing the wallet signature');
    const key = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, walletPk.toBuffer()]), format: 'der', type: 'spki' });
    if (!crypto.verify(null, message, key, Buffer.from(signature))) throw new UserError('Invalid signature');
    return tx;
}

function parseMint(mint) {
    try {
        return new PublicKey(mint);
    } catch {
        throw new UserError('Invalid token address');
    }
}

export class OrderService {
    constructor({ markets, store, keeperPubkey, referencePrice = null, jupiter = null, usdPrices = null, ledger = null, resolveMarket = null, chainAccount = null, onBooks = null }) {
        // async (walletPk) => { nonces: [address], orders: [open order this server has no record
        // of], scan }: what the wallet's own transactions show (server.js, history/chainHistory.js).
        this.chainAccount = async (walletPk) => {
            if (!chainAccount) return { nonces: [], orders: [], scan: null };
            try {
                return await chainAccount(walletPk);
            } catch {
                return { nonces: [], orders: [], scan: null };
            }
        };
        // (walletPk) => { orders, seats }: those same open orders and the markets the wallet has a seat
        // in, from the books in memory. chainAccount reads the wallet's whole history: hundreds of calls.
        this.onBooks = onBooks || (() => ({ orders: [], seats: [] }));
        this.ledger = ledger; // what moved into / out of SpotTerminal, for tax exports (orders/ledger.js)
        this.markets = markets;
        // Swaps also work on a pair with no Manifest market ("<baseMint>-<quoteMint>").
        this.resolveMarket = resolveMarket || (async (address) => markets.summary(address));
        this.usdPrices = usdPrices; // async (mints) => { mint: usd } (to value transaction fees)
        this.jupiter = jupiter; // (pathAndQuery, { method, body }) => Promise<json>, rate limited
        this.referencePrice = referencePrice; // async (marketAddress) => price | null
        this.store = store;
        this.keeperPubkey = keeperPubkey;
        this.keeper = null; // decides which orders have filled (orders/keeper.js); set by the server
        this.pending = new Map(); // prepared-but-unsigned transactions, by id
        this.quoteCache = new Map(); // Jupiter quotes, briefly, so preview + order don't double-fetch
        setInterval(() => {
            const now = Date.now();
            for (const [id, p] of this.pending) if (now - p.createdAt > PREPARE_TTL_MS) this.pending.delete(id);
        }, 30_000).unref();
    }

    /** The user rejected the request in their wallet: free what it was holding right away. */
    abandon({ id }) {
        const p = typeof id === 'string' ? this.pending.get(id) : null;
        if (p) {
            log.info('orders', 'abandoned', { wallet: short(p.wallet), kind: p.kind });
            this.pending.delete(id);
        }
        return { ok: true };
    }

    // ---------- ledger (tax exports) ----------

    /** How much of an order has filled so far, from the book (null if we can't tell). */
    filledSoFar(order) {
        if (!order?.sequenceNumber) return null;
        const resting = this.markets.allOrders(order.market).find(o => o.sequenceNumber.toString() === order.sequenceNumber);
        return BigInt(order.baseAtoms) - (resting ? BigInt(resting.numBaseAtoms.toString()) : 0n);
    }

    /** Record a landed transaction's fills (first) and its moves between the wallet and SpotTerminal. */
    recordLanded({ kind, wallet, sig, moves = [], fills = [], market = null, orderId = null }) {
        for (const f of fills) {
            const order = this.store.get(f.orderId);
            if (order && f.filledAtoms != null) recordFill({ ledger: this.ledger, store: this.store, order, filledAtoms: f.filledAtoms });
        }
        this.ledger?.add({ key: `${kind}:${sig}`, wallet, kind, sig, market, orderId, moves });
    }

    /**
     * The fills that taking everything out of a market collects, per order: [{ id, atoms }] (base
     * atoms filled so far). Worked out when the transaction is built, since its amounts are fixed then.
     */
    collectable(wallet, market, exclude = new Set()) {
        const out = [];
        for (const o of this.store.forWallet(wallet)) {
            if (o.market !== market || o.claimTx || exclude.has(o.id)) continue;
            let atoms = null;
            if (o.status === 'unclaimed') atoms = BigInt(o.baseAtoms);
            else if (o.leftWaiting) atoms = BigInt(o.filledAtoms || '0');
            else if ((o.status === 'open' || o.status === 'expired') && o.sequenceNumber) {
                const resting = this.markets.allOrders(market).find(r => r.sequenceNumber.toString() === o.sequenceNumber);
                if (resting) atoms = BigInt(o.baseAtoms) - BigInt(resting.numBaseAtoms.toString());
            }
            if (atoms != null && atoms > BigInt(o.collectedAtoms || '0')) out.push({ id: o.id, atoms: atoms.toString() });
        }
        return out;
    }

    /** A transaction that took those fills out of the market has landed. */
    markCollected(collects, signature, extra = {}) {
        for (const { id, atoms } of collects || []) {
            const o = this.store.get(id);
            if (!o || BigInt(atoms) <= BigInt(o.collectedAtoms || '0')) continue;
            const done = (o.status === 'unclaimed' || o.status === 'claimed') && BigInt(atoms) >= BigInt(o.baseAtoms);
            this.store.update(id, { collectedAtoms: atoms, ...(o.leftWaiting ? { leftWaiting: undefined } : {}), ...(done ? { status: 'claimed', claimSignature: signature, claimedAt: Date.now(), ...extra } : {}) });
        }
    }

    /** Cancelled: whatever payout it was placed with is discarded with it. */
    markCancelled(orderId, fields) {
        this.store.update(orderId, { status: 'cancelled', ...fields, claimTx: undefined, nearClaimTx: undefined });
    }

    /**
     * Whether some order of the wallet on this market can't be told filled from resting yet: it's
     * being placed, its number on the book isn't known, or it left the book and the keeper hasn't
     * judged it. What waits in the market may be its proceeds, so it's not offered to collect:
     * taking them first would leave the order recorded as unfilled. The keeper is asked first, so
     * this and the order's status always come from the same check of the same data.
     */
    outcomeUnknown(wallet, address) {
        const unknown = () => {
            const open = this.store.forWallet(wallet).filter(o => o.market === address && !o.claimTx && (o.status === 'open' || o.status === 'placing'));
            if (!open.length) return false;
            const onBook = new Set(this.markets.allOrders(address).map(o => o.sequenceNumber.toString()));
            return open.some(o => (o.sequenceNumber
                ? !onBook.has(o.sequenceNumber) && !o.missingSince
                : Date.now() - o.createdAt < CONFIRMING_MAX_MS));
        };
        if (!unknown()) return false;
        this.keeper?.checkMarket(address);
        return unknown();
    }

    // ---------- context ----------

    async loadContext(walletPk, marketAddress) {
        const market = await this.markets.refresh(marketAddress);
        const baseMint = market.baseMint(), quoteMint = market.quoteMint();
        const infos = await connection.getMultipleAccountsInfo(
            [baseMint, quoteMint, getGlobalAddress(baseMint), getGlobalAddress(quoteMint), walletPk],
            'confirmed',
        );
        const [baseInfo, quoteInfo, baseGlobal, quoteGlobal, walletInfo] = infos;
        if (!baseInfo || !quoteInfo) throw new Error('Market mints not found');
        // Funds are about to move: first record what filled, on the very data they're read from.
        await this.keeper?.settle(marketAddress, walletPk.toBase58());

        return {
            market,
            marketAddress,
            baseMint: baseMint.toBase58(),
            quoteMint: quoteMint.toBase58(),
            baseDecimals: market.baseDecimals(),
            quoteDecimals: market.quoteDecimals(),
            baseTokenProgram: baseInfo.owner,
            quoteTokenProgram: quoteInfo.owner,
            globals: { base: !!baseGlobal, quote: !!quoteGlobal },
            lamports: walletInfo?.lamports ?? 0,
        };
    }

    /** Nonce accounts behind older orders' payouts, or in a refund the user is signing. */
    noncesSpokenFor(wallet) {
        const used = this.store.noncesInUse(wallet);
        for (const p of this.pending.values()) {
            if (p.wallet !== wallet) continue;
            if (p.kind === 'closePayout' || p.kind === 'closeAccount') p.nonceAddresses.forEach(a => used.add(a));
        }
        return used;
    }

    async tokenBalanceAtoms(walletPk, mint, tokenProgram, lamports) {
        if (isNativeMint(mint)) return BigInt(lamports);
        const ata = getAssociatedTokenAddressSync(new PublicKey(mint), walletPk, true, tokenProgram);
        try {
            const bal = await connection.getTokenAccountBalance(ata, 'confirmed');
            return BigInt(bal.value.amount);
        } catch {
            return 0n;
        }
    }

    // ---------- place ----------

    async prepareOrder({ wallet, market, side, price, size, postOnly = false, acknowledgePriceRisk = false, expiresInSeconds = null }) {
        const walletPk = parseWallet(wallet);
        if (side !== 'buy' && side !== 'sell') throw new UserError('side must be buy or sell');
        const tokenPrice = Number(price);
        if (!(tokenPrice > 0)) throw new UserError('Enter a price above zero');

        await this.checkPriceRisk(market, side, tokenPrice, acknowledgePriceRisk);

        const ctx = await this.loadContext(walletPk, market);

        const isBid = side === 'buy';
        const baseAtoms = toAtoms(size, ctx.baseDecimals);
        if (baseAtoms <= 0n) throw new UserError('Order size is too small');
        let encoded;
        try {
            encoded = encodePrice(tokenPrice, ctx.baseDecimals, ctx.quoteDecimals);
        } catch (err) {
            throw new UserError(err.message);
        }
        const econ = orderEconomics({ isBid, baseAtoms, mantissa: encoded.mantissa, exponent: encoded.exponent });
        const lockMint = econ.lockMint === 'base' ? ctx.baseMint : ctx.quoteMint;
        const lockProgram = econ.lockMint === 'base' ? ctx.baseTokenProgram : ctx.quoteTokenProgram;
        const proceedsMint = econ.proceedsMint === 'base' ? ctx.baseMint : ctx.quoteMint;
        const proceedsProgram = econ.proceedsMint === 'base' ? ctx.baseTokenProgram : ctx.quoteTokenProgram;

        // What already sits in the market (earlier fills, leftovers) goes towards this order first,
        // and the rest of it back to the wallet, so placing an order also collects what's waiting.
        const hasSeat = ctx.market.hasSeat(walletPk);
        const lockIsBase = econ.lockMint === 'base';
        const reserved = claimReservations(this.store, walletPk.toBase58(), market, ctx.market, null);
        const seatFree = (isBase) => {
            if (!hasSeat) return 0n;
            const free = BigInt(ctx.market.getWithdrawableBalanceAtoms(walletPk, isBase).toString()) - (isBase ? reserved.base : reserved.quote);
            return free > 0n ? free : 0n;
        };
        const freeLocked = seatFree(lockIsBase), waiting = seatFree(!lockIsBase);
        const depositAtoms = econ.lockAtoms > freeLocked ? econ.lockAtoms - freeLocked : 0n;
        const surplus = freeLocked > econ.lockAtoms ? freeLocked - econ.lockAtoms : 0n;
        const collects = this.collectable(walletPk.toBase58(), market);

        // Friendly balance check before asking for a signature.
        const walletBalance = await this.tokenBalanceAtoms(walletPk, lockMint, lockProgram, ctx.lamports);
        const solReserve = isNativeMint(lockMint) ? 10_000_000n : 0n; // keep ~0.01 SOL for fees/rent
        if (depositAtoms + solReserve > walletBalance) {
            throw new UserError(`Insufficient balance: this order needs ${formatAtoms(depositAtoms, econ.lockMint === 'base' ? ctx.baseDecimals : ctx.quoteDecimals)} more ${isNativeMint(lockMint) ? 'SOL (plus ~0.01 for fees)' : 'tokens'}.`);
        }

        // Optional expiry: Manifest drops the order after this slot.
        let lastValidSlot = 0, expiresAt = null;
        if (expiresInSeconds != null) {
            const secs = Number(expiresInSeconds);
            if (!(secs >= 60 && secs <= MAX_EXPIRY_SECONDS)) throw new UserError('Pick an expiry between 1 minute and 30 days');
            lastValidSlot = (await connection.getSlot('confirmed')) + Math.ceil(secs / await slotSeconds());
            expiresAt = Date.now() + secs * 1000;
        }

        // ----- place transaction (user pays) -----
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
        const place = new Transaction({ feePayer: walletPk, blockhash, lastValidBlockHeight });
        place.add(...priorityIxs(PLACE_CU));
        place.add(ataIx({ payer: walletPk, owner: walletPk, mint: ctx.baseMint, tokenProgram: ctx.baseTokenProgram }));
        place.add(ataIx({ payer: walletPk, owner: walletPk, mint: ctx.quoteMint, tokenProgram: ctx.quoteTokenProgram }));
        const wrapsSol = isNativeMint(lockMint) && depositAtoms > 0n;
        if (wrapsSol) place.add(...wrapSolIxs({ owner: walletPk, lamports: depositAtoms }));
        if (!hasSeat) place.add(claimSeatIx({ trader: walletPk, market }));
        if (depositAtoms > 0n) {
            place.add(depositIx({ trader: walletPk, market, mint: lockMint, tokenProgram: lockProgram, amountAtoms: depositAtoms }));
        }
        place.add(batchUpdateIx({
            trader: walletPk, market,
            baseMint: ctx.baseMint, quoteMint: ctx.quoteMint,
            baseTokenProgram: ctx.baseTokenProgram, quoteTokenProgram: ctx.quoteTokenProgram,
            globals: ctx.globals,
            place: [{ baseAtoms, mantissa: encoded.mantissa, exponent: encoded.exponent, isBid, orderType: postOnly ? OrderType.PostOnly : OrderType.Limit, lastValidSlot }],
        }));
        if (surplus > 0n) place.add(withdrawIx({ trader: walletPk, market, mint: lockMint, tokenProgram: lockProgram, amountAtoms: surplus }));
        if (waiting > 0n) place.add(withdrawIx({ trader: walletPk, market, mint: proceedsMint, tokenProgram: proceedsProgram, amountAtoms: waiting }));
        if (isNativeMint(ctx.baseMint) || isNativeMint(ctx.quoteMint)) place.add(unwrapSolIx({ owner: walletPk }));

        await this.simulateOrThrow(place);

        const id = crypto.randomUUID();
        const order = {
            id,
            wallet: walletPk.toBase58(),
            venue: 'manifest',
            market,
            baseMint: ctx.baseMint,
            quoteMint: ctx.quoteMint,
            baseDecimals: ctx.baseDecimals,
            quoteDecimals: ctx.quoteDecimals,
            side,
            isBid,
            price: encoded.effectiveTokenPrice,
            baseAtoms: baseAtoms.toString(),
            mantissa: encoded.mantissa,
            exponent: encoded.exponent,
            postOnly: !!postOnly,
            lockMint,
            lockAtoms: econ.lockAtoms.toString(),
            proceedsMint,
            proceedsIsBase: econ.proceedsMint === 'base',
            lastValidSlot: lastValidSlot || null,
            expiresAt,
        };
        this.pending.set(id, {
            kind: 'order', wallet: order.wallet, createdAt: Date.now(), order,
            messages: [place.serializeMessage()],
            blockhash, lastValidBlockHeight, collects,
            moves: [
                { mint: lockMint, atoms: depositAtoms, dir: 'in' },
                { mint: lockMint, atoms: surplus, dir: 'out' },
                { mint: proceedsMint, atoms: waiting, dir: 'out' },
            ],
        });
        return {
            step: 'sign',
            id,
            transactions: [place.serialize({ requireAllSignatures: false }).toString('base64')],
            summary: {
                title: `${isBid ? 'Buy' : 'Sell'} order`,
                detail: 'Places the order. Once it fills, withdraw what it bought or sold from the Open orders tab.',
                price: encoded.effectiveTokenPrice,
                size: Number(baseAtoms) / 10 ** ctx.baseDecimals,
                depositAtoms: depositAtoms.toString(),
            },
        };
    }

    /**
     * A bid far above the market (or an ask far below) is filled at the user's own price, by the
     * book or by arbitrageurs, so it needs an explicit OK (the order form warns first).
     */
    async checkPriceRisk(market, side, tokenPrice, acknowledged) {
        if (!this.referencePrice || acknowledged) return;
        const reference = await this.referencePrice(market).catch(() => null);
        const off = adverseDeviation(side, tokenPrice, reference);
        if (off != null && off > PRICE_WARN_DEVIATION) {
            const err = new UserError(`This ${side} price is ${(off * 100).toFixed(1)}% ${side === 'buy' ? 'above' : 'below'} the market price (${reference.toPrecision(6)}). Confirm the price warning to place it anyway.`);
            err.code = 'PRICE_DEVIATION';
            throw err;
        }
    }

    async simulateOrThrow(tx) {
        const v = tx instanceof VersionedTransaction ? tx : new VersionedTransaction(tx.compileMessage());
        const sim = await connection.simulateTransaction(v, { sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' });
        if (sim.value.err) {
            const logs = sim.value.logs || [];
            const hint = logs.filter(l => /Error|error|insufficient|failed/.test(l)).slice(-3).join(' | ');
            log.warn('orders', 'simulation_failed', { err: sim.value.err, hint });
            if (/insufficient lamports/i.test(hint) || /InsufficientFundsFor(Rent|Fee)/.test(JSON.stringify(sim.value.err))) throw new UserError(NOT_ENOUGH_SOL);
            throw new UserError(`The order would fail on-chain: ${hint || JSON.stringify(sim.value.err)}`);
        }
        return sim.value;
    }

    // ---------- submit ----------

    /** Check that the client returned exactly what we built, correctly signed by the wallet. */
    verifySigned(pending, signedB64) {
        if (!Array.isArray(signedB64) || signedB64.length !== pending.messages.length) {
            throw new UserError('Unexpected number of signed transactions');
        }
        const walletPk = new PublicKey(pending.wallet);
        if (pending.versioned) return signedB64.map((b64, i) => verifyVersioned(b64, pending.messages[i], walletPk));
        // A Jupiter swap (versioned) signed together with our order (legacy).
        if (pending.versionFlags) {
            return signedB64.map((b64, i) => (pending.versionFlags[i]
                ? verifyVersioned(b64, pending.messages[i], walletPk)
                : this.verifyLegacy(b64, pending.messages[i], walletPk)));
        }
        return signedB64.map((b64, i) => this.verifyLegacy(b64, pending.messages[i], walletPk));
    }

    verifyLegacy(b64, expected, walletPk) {
        let tx;
        try {
            tx = Transaction.from(Buffer.from(b64, 'base64'));
        } catch {
            throw new UserError('Malformed signed transaction');
        }
        if (!isPrepared(tx.serializeMessage(), expected, tx.recentBlockhash, { deserialize: Message.from })) throw new UserError('Signed transaction does not match the prepared one');
        const sig = tx.signatures.find(x => x.publicKey.equals(walletPk));
        if (!sig?.signature) throw new UserError('Transaction is missing the wallet signature');
        if (!tx.verifySignatures(false)) throw new UserError('Invalid signature');
        return tx;
    }

    /**
     * Before anything is sent: is there time left for every one of these to land? If not, the code
     * lets the app prepare a fresh request and ask the wallet again (services/signing.js), which is
     * safe exactly because none of these were sent.
     * @returns blockhash -> last block height it's valid at
     */
    async lifetimes(pending, txs) {
        const lastValid = new Map([pending, pending.swap].filter(p => p?.blockhash).map(p => [p.blockhash, p.lastValidBlockHeight]));
        const used = [...new Set(txs.map(blockhashOf))];
        const refreshed = used.filter(h => !lastValid.has(h));
        const [height, latest, ...alive] = await Promise.all([
            connection.getBlockHeight('confirmed'),
            refreshed.length ? connection.getLatestBlockhash('confirmed') : null,
            ...refreshed.map(h => connection.isBlockhashValid(h, { commitment: 'processed' }).then(r => r.value)),
        ]);
        // One the wallet put in itself: it can't outlive the newest there is.
        refreshed.forEach((h, i) => lastValid.set(h, alive[i] ? latest.lastValidBlockHeight : 0));
        if (used.some(h => lastValid.get(h) - height < MIN_BLOCKS_LEFT)) throw Object.assign(new UserError(TOO_SLOW), { code: 'EXPIRED' });
        return lastValid;
    }

    async send(tx, { lastValid }) {
        const blockhash = blockhashOf(tx), lastValidBlockHeight = lastValid.get(blockhash);
        let signature, res, resend;
        try {
            const raw = tx.serialize();
            signature = await connection.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
            // Transactions get dropped on the way to a block, and this one only has seconds left:
            // keep sending it until it lands. It's the same transaction, so it can only land once.
            resend = setInterval(() => connection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {}), RESEND_MS);
            res = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, 'confirmed');
        } catch (err) {
            // It was sent, but expired before we saw it land. Ask the chain which it was: saying
            // "nothing happened" about one that landed would have the user do it twice.
            if (signature) {
                const status = await this.landed(signature);
                if (status && !status.err) return signature;
                if (status?.err) throw new UserError(`Transaction failed: ${JSON.stringify(status.err)}`);
                if (/block height exceeded|has expired/i.test(err.message)) throw Object.assign(new UserError(NEVER_LANDED), { cause: err });
                throw err;
            }
            // E.g. a transaction is only valid for 150 blocks after it was prepared, and approving
            // it in the wallet took longer than that. Nothing happened on chain.
            const explained = explainSendError(err);
            if (explained) throw Object.assign(new UserError(explained), { cause: err });
            throw err;
        } finally {
            clearInterval(resend);
        }
        if (res.value.err) throw new UserError(`Transaction failed: ${JSON.stringify(res.value.err)}`);
        return signature;
    }

    /** A sent transaction's status once it's in a block (null: it isn't). */
    async landed(signature) {
        for (let i = 0; i < 3; i++) {
            const res = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true }).catch(() => null);
            const status = res?.value?.[0];
            if (status && (status.err || status.confirmationStatus !== 'processed')) return status;
            await new Promise(r => setTimeout(r, 700));
        }
        return null;
    }

    /** Send signed transactions; logs one line per outcome so problems show up in the logs. */
    async submit(body) {
        const pending = this.pending.get(body?.id);
        const started = Date.now();
        try {
            const result = await this.submitInner(body);
            // Our own transaction just changed the market: re-read it now so the book and the
            // wallet's order list are right on the next refresh, not one poll later.
            const market = pending?.order?.market || pending?.market;
            if (market) await this.markets.refresh(market).catch(() => {});
            if (pending) {
                log.info('orders', `${pending.kind}_ok`, {
                    wallet: short(pending.wallet), ...describePending(pending), order: result.orderId, sig: result.signature, ms: Date.now() - started,
                });
            }
            return result;
        } catch (err) {
            if (pending) {
                const fields = {
                    wallet: short(pending.wallet), ...describePending(pending), msg: errorDetail(err), ms: Date.now() - started,
                    ageS: pending.createdAt ? Math.round((started - pending.createdAt) / 1000) : undefined, // prepare -> signed
                };
                if (err instanceof UserError) log.warn('orders', `${pending.kind}_failed`, fields);
                else log.error('orders', `${pending.kind}_failed`, fields);
            }
            throw err;
        }
    }

    async submitInner({ id, signed }) {
        const pending = this.pending.get(id);
        if (!pending) throw new UserError('This request has expired or was already sent, so nothing more was sent. Please refresh and try again if needed.');
        const txs = this.verifySigned(pending, signed);
        this.pending.delete(id);
        pending.lastValid = await this.lifetimes(pending, txs);

        if (pending.kind === 'swap') {
            const signature = await this.send(txs[0], pending);
            return { ok: true, signature, ...pending.result };
        }

        if (pending.kind === 'createMarket') {
            const signature = await this.send(txs[0], pending);
            await this.markets.refresh(pending.market);
            return { ok: true, signature, market: pending.market };
        }

        if (pending.kind === 'closePayout') {
            const busy = this.store.noncesInUse(pending.wallet);
            if (pending.nonceAddresses.some(a => busy.has(a))) throw new UserError('An order started using these payout accounts, please try the refund again.');
            const signature = await this.send(txs[0], pending);
            pending.nonceAddresses.forEach(a => this.store.removeNonce(a));
            this.recordLanded({ kind: 'closePayout', wallet: pending.wallet, sig: signature, moves: [{ mint: SOL_MINT, atoms: pending.refundLamports, dir: 'out' }] });
            return { ok: true, signature, refundedSol: pending.refundLamports / 1e9 };
        }

        if (pending.kind === 'closeAccount') {
            const closeTx = pending.nonceAddresses.length ? txs[txs.length - 1] : null;
            let signature = null, cancelled = 0;
            // Cancels first, in order; a failure stops here, before any payout account is closed.
            for (let i = 0; i < pending.cancels.length; i++) {
                this.refuseIfPayingOut(pending.cancels[i]);
                signature = await this.send(txs[i], pending);
                this.recordLanded({ kind: 'cancelAll', wallet: pending.wallet, sig: signature, ...pending.cancelLedger[i] });
                for (const orderId of pending.cancels[i]) this.markCancelled(orderId, { cancelSignature: signature });
                this.markCollected(pending.cancelCollects[i], signature);
                cancelled += pending.cancelCounts?.[i] ?? pending.cancels[i].length;
            }
            if (closeTx) {
                const busy = this.store.noncesInUse(pending.wallet);
                if (pending.nonceAddresses.some(a => busy.has(a))) {
                    throw new UserError(`A new order started using your payout accounts, so they weren't closed${cancelled ? ` (your other ${cancelled} order${cancelled === 1 ? ' was' : 's were'} cancelled)` : ''}. Please try again.`);
                }
                signature = await this.send(closeTx, pending);
                pending.nonceAddresses.forEach(a => this.store.removeNonce(a));
                this.recordLanded({ kind: 'closeAccount', wallet: pending.wallet, sig: signature, moves: [{ mint: SOL_MINT, atoms: pending.refundLamports, dir: 'out' }] });
            }
            return { ok: true, signature, cancelled, refundedSol: pending.refundLamports / 1e9 };
        }

        if (pending.kind === 'collectAll' || pending.kind === 'cancelAll') {
            // Independent transactions, one per market: send them together, and one that fails
            // doesn't stop the others.
            const results = await Promise.all(pending.parts.map(async (part, i) => {
                const { market, batch } = part;
                try {
                    this.refuseIfPayingOut(batch.map(o => o.id));
                    const signature = await this.send(txs[i], pending);
                    this.recordLanded({ kind: batch.length ? 'cancelAll' : 'withdraw', wallet: pending.wallet, sig: signature, moves: part.moves, fills: part.fills, market });
                    for (const o of batch) {
                        if (o.remainder) this.store.update(o.id, { remainderOnBook: false, remainderCancelSignature: signature });
                        else this.markCancelled(o.id, { cancelSignature: signature });
                    }
                    this.markCollected(part.collects, signature);
                    await this.markets.refresh(market).catch(() => {});
                    return { market, signature };
                } catch (err) {
                    log.warn('orders', `${pending.kind}_market_failed`, { wallet: short(pending.wallet), market: short(market), msg: errorDetail(err) });
                    return { market, err };
                }
            }));
            const landed = results.filter(r => r.signature);
            if (!landed.length) throw results[0].err;
            return {
                ok: true, signature: landed[0].signature, collected: landed,
                cancelled: pending.parts.filter(p => landed.some(l => l.market === p.market)).reduce((n, p) => n + p.count, 0),
                failed: results.filter(r => r.err).map(({ market, err }) => ({ market, error: err instanceof UserError ? err.message : 'Something went wrong, please try again.' })),
            };
        }

        if (pending.kind === 'cancel' || pending.kind === 'withdraw') {
            if (pending.orderId) this.refuseIfPayingOut([pending.orderId]);
            const signature = await this.send(txs[0], pending);
            this.recordLanded({ kind: pending.kind, wallet: pending.wallet, sig: signature, moves: pending.moves, fills: pending.fills, market: pending.market, orderId: pending.orderId });
            if (pending.remainder) this.store.update(pending.orderId, { remainderOnBook: false, remainderCancelSignature: signature });
            else if (pending.orderId) this.markCancelled(pending.orderId, { cancelSignature: signature });
            this.markCollected(pending.collects, signature);
            return { ok: true, signature };
        }

        if (pending.kind === 'smart') {
            // The instant part first: if Jupiter's swap fails (the price moved), nothing else is sent.
            const [swapTx, ...orderTxs] = txs;
            let swapSignature;
            try {
                swapSignature = await this.send(swapTx, pending);
            } catch (err) {
                throw new UserError(`The instant fill didn't go through (${err.message.slice(0, 100)}), so nothing was placed. Please try again.`);
            }
            const filledNow = { swapSignature, swap: pending.swap.result };
            if (!pending.order) return { ok: true, signature: swapSignature, ...filledNow };
            try {
                const placed = await this.submitOrderTxs(pending, orderTxs);
                return { ...placed, ...filledNow, restingSize: Number(pending.order.baseAtoms) / 10 ** pending.order.baseDecimals };
            } catch (err) {
                // The instant part already happened: report it, and that the rest wasn't placed.
                log.warn('orders', 'smart_rest_failed', { wallet: short(pending.wallet), msg: errorDetail(err) });
                return { ok: true, signature: swapSignature, ...filledNow, restFailed: err.message };
            }
        }

        return this.submitOrderTxs(pending, txs);
    }

    /** An older order being paid out this very moment: a cancel would only race with its payout. */
    refuseIfPayingOut(orderIds) {
        if (orderIds.some(id => this.store.get(id)?.status === 'claiming')) {
            throw new UserError('This order just filled and is being paid out to your wallet, so there is nothing to cancel.');
        }
    }

    /** Send an order's place transaction. */
    async submitOrderTxs(pending, txs) {
        const [place] = txs;
        // An edit replaces an order: keep the keeper off the old one while the swap lands.
        const replaced = pending.replaces ? this.store.get(pending.replaces) : null;
        if (replaced) {
            if (replaced.status !== 'open') throw new UserError(`The original order is ${replaced.status} now; nothing was changed.`);
            this.store.update(replaced.id, { status: 'replacing' });
        }
        // Recorded before sending, so a crash can't lose track of it.
        const order = this.store.put({ ...pending.order, status: 'placing', createdAt: Date.now() });
        let signature;
        try {
            signature = await this.send(place, pending);
        } catch (err) {
            this.store.update(order.id, { status: 'failed', error: err.message });
            if (replaced) this.store.update(replaced.id, { status: 'open' });
            throw err;
        }
        if (replaced) this.markCancelled(replaced.id, { replacedBy: order.id, cancelSignature: signature, leftWaiting: pending.leavesWaiting || undefined });
        this.markCollected(pending.collects, signature, { collectedInto: order.id });
        this.recordLanded({ kind: replaced ? 'edit' : 'place', wallet: pending.wallet, sig: signature, moves: pending.moves, fills: pending.fills, market: order.market, orderId: order.id });

        // The place transaction holds exactly one batch update placing one order. If the RPC can't
        // produce it yet, the keeper fills the sequence number in later (until then it can't tell whether it filled).
        const placed = await placedSequenceNumber(signature);
        const sequenceNumber = placed?.sequenceNumber ?? null;
        if (!sequenceNumber) log.warn('orders', 'no_sequence_number_yet', { order: order.id, sig: signature, note: 'keeper will look it up' });
        this.store.update(order.id, {
            status: 'open',
            placeSignature: signature,
            placeSlot: placed?.slot ?? null,
            sequenceNumber,
        });
        // Matched resting orders on arrival: that part filled at their prices, not this order's.
        const taken = takerFill(placed, order);
        if (taken) recordFill({ ledger: this.ledger, store: this.store, order: this.store.get(order.id), filledAtoms: taken.baseAtoms, quoteAtoms: taken.quoteAtoms });
        this.onPlaced?.(order.id);
        return { ok: true, signature, orderId: order.id, sequenceNumber };
    }

    // ---------- limit orders that take Jupiter's better price first ----------

    /**
     * A limit order whose price Jupiter can beat right now: take what Jupiter can fill at an
     * average at or better than the limit (guaranteed by the swap's minimum output), then rest the
     * remainder on Manifest at the limit. One approval signs the swap and the order.
     * Falls back to a plain limit order when Jupiter can't help.
     */
    async prepareSmartLimit(params) {
        const { wallet, market, side, price, size, acknowledgePriceRisk = false, expiresInSeconds = null } = params;
        const walletPk = parseWallet(wallet);
        const limit = Number(price);
        if (!(limit > 0)) throw new UserError('Enter a price above zero');
        if (!this.jupiter) return this.prepareOrder(params);
        const s = this.markets.summary(market);
        if (!s) throw new UserError('Unknown market');
        await this.checkPriceRisk(market, side, limit, acknowledgePriceRisk);

        // Only worth the Jupiter calls when the limit is through the market price.
        const reference = this.referencePrice ? await this.referencePrice(market).catch(() => null) : null;
        const crosses = reference && (side === 'buy' ? limit >= reference * 0.999 : limit <= reference * 1.001);
        if (!crosses) return this.prepareOrder({ ...params, acknowledgePriceRisk: true });

        const sizeAtoms = toAtoms(size, s.baseDecimals);
        // The swap transaction's network + priority fee counts against Jupiter's price, valued in the
        // quote token: a bid only goes to Jupiter if it still beats the limit after that fee.
        const prices = this.usdPrices ? await this.usdPrices([NATIVE_MINT.toBase58(), s.quoteMint]).catch(() => ({})) : {};
        const solInQuote = isNativeMint(s.quoteMint) ? 1 : (prices[NATIVE_MINT.toBase58()] > 0 && prices[s.quoteMint] > 0 ? prices[NATIVE_MINT.toBase58()] / prices[s.quoteMint] : null);
        if (solInQuote == null) return this.prepareOrder({ ...params, acknowledgePriceRisk: true }); // can't value the fee: don't risk it
        const take = await this.findJupiterTake({ side, limit, sizeAtoms, s, taker: walletPk.toBase58(), solInQuote }).catch((err) => {
            log.warn('orders', 'smart_take_failed', { market: short(market), msg: err.message });
            return null;
        });
        if (!take) return this.prepareOrder({ ...params, acknowledgePriceRisk: true });

        // Enough in the wallet for both parts?
        const isBuy = side === 'buy';
        const remainder = sizeAtoms > take.baseAtoms ? sizeAtoms - take.baseAtoms : 0n;
        const restAtoms = remainder * 200n > sizeAtoms ? remainder : 0n; // skip a dust remainder (<0.5%)
        const spendMint = isBuy ? s.quoteMint : s.baseMint;
        const spendProgram = (await connection.getAccountInfo(new PublicKey(spendMint), 'confirmed'))?.owner;
        const lamports = await connection.getBalance(walletPk, 'confirmed');
        const have = await this.tokenBalanceAtoms(walletPk, spendMint, spendProgram, lamports);
        const restLock = isBuy ? BigInt(Math.ceil(Number(restAtoms) * limit * 10 ** (s.quoteDecimals - s.baseDecimals))) : restAtoms;
        const reserve = isNativeMint(spendMint) ? 20_000_000n : 0n;
        if (take.inAtoms + restLock + reserve > have) throw new UserError('Insufficient balance for this order.');

        const swapPart = await this.buildTakeSwap(walletPk, s, side, take);
        if (!swapPart) return this.prepareOrder({ ...params, acknowledgePriceRisk: true });
        const swapResult = swapPart.result;

        let orderPrepared = null, orderPending = null;
        if (restAtoms > 0n) {
            orderPrepared = await this.prepareOrder({
                wallet, market, side, price, size: atomsToDecimal(restAtoms, s.baseDecimals), acknowledgePriceRisk: true, expiresInSeconds,
            });
            orderPending = this.pending.get(orderPrepared.id);
            this.pending.delete(orderPrepared.id);
        }

        const id = crypto.randomUUID();
        this.pending.set(id, {
            kind: 'smart', wallet: walletPk.toBase58(), market, createdAt: Date.now(),
            messages: [swapPart.message, ...(orderPending?.messages || [])],
            versionFlags: [true, ...(orderPending?.messages || []).map(() => false)],
            swap: { blockhash: swapPart.blockhash, lastValidBlockHeight: swapPart.lastValidBlockHeight, result: swapResult },
            order: orderPending?.order || null,
            blockhash: orderPending?.blockhash, lastValidBlockHeight: orderPending?.lastValidBlockHeight,
            collects: orderPending?.collects || [],
            moves: orderPending?.moves || [],
        });
        return {
            step: 'sign',
            id,
            versionFlags: [true, ...(orderPrepared?.transactions || []).map(() => false)],
            transactions: [swapPart.b64, ...(orderPrepared?.transactions || [])],
            summary: {
                title: 'Limit order',
                now: swapResult,
                restSize: Number(restAtoms) / 10 ** s.baseDecimals,
                limit,
                networkFee: take.feeQuote,
                venues: [...new Set((take.quote.routePlan || []).map(r => r.swapInfo?.label).filter(Boolean))],
            },
        };
    }

    /** The signed-ready swap for a Jupiter take (simulated), or null if it doesn't fit in a transaction. */
    async buildTakeSwap(walletPk, s, side, take) {
        const isBuy = side === 'buy';
        const swapTx = buildJupiterTransaction(take.quote, walletPk);
        if (!fitsInPacket(swapTx)) return null;
        await this.simulateOrThrow(swapTx);
        const result = {
            inAmount: Number(take.inAtoms) / 10 ** (isBuy ? s.quoteDecimals : s.baseDecimals),
            outAmount: Number(take.outAtoms) / 10 ** (isBuy ? s.baseDecimals : s.quoteDecimals),
        };
        result.price = isBuy ? result.inAmount / result.outAmount : result.outAmount / result.inAmount;
        // Including the transaction fee, as the limit check does.
        result.allInPrice = isBuy
            ? (result.inAmount + take.feeQuote) / result.outAmount
            : (result.outAmount - take.feeQuote) / result.inAmount;
        return {
            message: Buffer.from(swapTx.message.serialize()),
            b64: Buffer.from(swapTx.serialize()).toString('base64'),
            blockhash: swapTx.message.recentBlockhash,
            lastValidBlockHeight: take.quote.blockhashWithMetadata.lastValidBlockHeight,
            result,
        };
    }

    /**
     * How much of a limit order Jupiter can fill right now at an average at or better than the
     * limit, as a ready-to-build quote whose minimum output enforces that average. Null if none.
     */
    async findJupiterTake({ side, limit, sizeAtoms, s, taker, solInQuote }) {
        const isBuy = side === 'buy';
        const inMint = isBuy ? s.quoteMint : s.baseMint, outMint = isBuy ? s.baseMint : s.quoteMint;
        const scale = 10 ** (s.quoteDecimals - s.baseDecimals); // quote atoms per base atom at price 1
        const build = (amount, slippageBps = 50) => this.jupiter(
            `/swap/v2/build?inputMint=${inMint}&outputMint=${outMint}&amount=${amount}&slippageBps=${slippageBps}&taker=${taker}&maxAccounts=40`);
        // Jupiter's quoted output is already net of every venue's trading fee (and Jupiter adds
        // none); what's left to count is this transaction's network + priority fee, in quote atoms.
        const feeQuoteAtoms = (q) => (swapFeeLamports(q) / 1e9) * solInQuote * 10 ** s.quoteDecimals;
        // The fewest output atoms that keep the all-in average at or better than the limit.
        const limitMinOut = (inAtoms, q) => (isBuy
            ? Math.ceil((inAtoms + feeQuoteAtoms(q)) / (limit * scale)) // (spent + fee) / got <= limit
            : Math.ceil(inAtoms * limit * scale + feeQuoteAtoms(q)));  // (got - fee) / sold >= limit
        const S = Number(sizeAtoms);
        const tryIn = async (inAtoms) => {
            const q = await build(Math.floor(inAtoms));
            const out = Number(q.outAmount);
            return { inAtoms: Math.floor(inAtoms), out, q, ok: out >= limitMinOut(inAtoms, q) };
        };

        let best = null;
        if (!isBuy) {
            // Sell: spend base; try all of it, else bisect.
            const full = await tryIn(S);
            if (full.ok) best = full;
            else {
                let lo = 0, hi = S;
                for (let i = 0; i < 3; i++) {
                    const mid = (lo + hi) / 2;
                    const r = await tryIn(mid);
                    if (r.ok) { best = r; lo = mid; } else hi = mid;
                }
            }
        } else {
            // Buy: spend quote. Size the spend to come out at about S base, then check the average.
            const budget = Math.ceil(S * limit * scale);
            const probe = await tryIn(budget);
            if (probe.out >= S) {
                const r = await tryIn(budget * (S / probe.out) * 1.0005);
                if (r.ok) best = r;
            }
            if (!best) {
                let lo = 0, hi = probe.out >= S ? budget * (S / probe.out) : budget;
                for (let i = 0; i < 3; i++) {
                    const mid = (lo + hi) / 2;
                    const r = await tryIn(mid);
                    if (r.ok) { best = r; lo = mid; } else hi = mid;
                }
            }
        }
        const baseOf = (r) => (isBuy ? r.out : r.inAtoms);
        if (!best || baseOf(best) < S * 0.01) return null;

        // Final build with a slippage that guarantees the all-in limit average (or 0.5%, if tighter).
        const minOut = limitMinOut(best.inAtoms, best.q);
        const slippageBps = Math.max(1, Math.min(50, Math.floor((1 - minOut / best.out) * 10_000)));
        const quote = await build(best.inAtoms, slippageBps);
        if (Number(quote.otherAmountThreshold) < limitMinOut(best.inAtoms, quote)) return null; // price moved against us meanwhile
        return {
            quote,
            feeQuote: feeQuoteAtoms(quote) / 10 ** s.quoteDecimals,
            inAtoms: BigInt(best.inAtoms),
            outAtoms: BigInt(quote.outAmount),
            baseAtoms: BigInt(isBuy ? quote.outAmount : best.inAtoms),
        };
    }

    // ---------- market orders (Jupiter) ----------

    /**
     * Price a market order through Jupiter, which routes across every Solana venue (Manifest,
     * Archer, AMMs) for the best price. Buys spend `amount` quote tokens; sells sell `amount`
     * base tokens.
     */
    async quoteSwap({ market, side, amount, slippageBps = 50, wallet = null, maxAccounts = null }) {
        if (!this.jupiter) throw new UserError('Market orders are unavailable');
        if (side !== 'buy' && side !== 'sell') throw new UserError('side must be buy or sell');
        const s = await this.resolveMarket(market);
        if (!s) throw new UserError('Unknown market');
        const slippage = Math.round(Number(slippageBps));
        if (!(slippage >= 1 && slippage <= MAX_SLIPPAGE_BPS)) throw new UserError(`Slippage must be between 0.01% and ${MAX_SLIPPAGE_BPS / 100}%`);
        const isBuy = side === 'buy';
        const [inMint, outMint, inDecimals, outDecimals] = isBuy
            ? [s.quoteMint, s.baseMint, s.quoteDecimals, s.baseDecimals]
            : [s.baseMint, s.quoteMint, s.baseDecimals, s.quoteDecimals];
        const inAtoms = toAtoms(amount, inDecimals);
        if (inAtoms <= 0n) throw new UserError('Enter an amount');

        // Swap API v2 /build quotes and returns the instructions in one call. It needs a taker;
        // without a wallet (just previewing) the keeper's address stands in: same route and amounts.
        const taker = wallet ? parseWallet(wallet).toBase58() : this.keeperPubkey.toBase58();
        const key = `${inMint}|${outMint}|${inAtoms}|${slippage}|${taker}|${maxAccounts}`;
        const cached = this.quoteCache.get(key);
        let quote = cached && Date.now() - cached.at < QUOTE_CACHE_MS ? cached.quote : null;
        if (!quote) {
            try {
                quote = await this.jupiter(`/swap/v2/build?inputMint=${inMint}&outputMint=${outMint}&amount=${inAtoms}&slippageBps=${slippage}&taker=${taker}${maxAccounts ? `&maxAccounts=${maxAccounts}` : ''}`);
            } catch (err) {
                if (err.status === 400 || err.status === 404) throw new UserError('No route found for this trade on any Solana venue.');
                throw err;
            }
            this.quoteCache.set(key, { at: Date.now(), quote });
            for (const [k, v] of this.quoteCache) if (Date.now() - v.at > QUOTE_CACHE_MS) this.quoteCache.delete(k);
        }

        const inUi = Number(quote.inAmount) / 10 ** inDecimals;
        const outUi = Number(quote.outAmount) / 10 ** outDecimals;
        const minOutUi = Number(quote.otherAmountThreshold) / 10 ** outDecimals;
        const baseUi = isBuy ? outUi : inUi, quoteUi = isBuy ? inUi : outUi;
        const price = baseUi > 0 ? quoteUi / baseUi : null;
        // Worst price the slippage limit allows, in quote per base.
        const worstPrice = isBuy ? (minOutUi > 0 ? inUi / minOutUi : null) : (inUi > 0 ? minOutUi / inUi : null);
        const reference = this.referencePrice ? await this.referencePrice(market).catch(() => null) : null;
        const venues = [...new Set((quote.routePlan || []).map(r => r.swapInfo?.label).filter(Boolean))];
        return {
            quote,
            summary: {
                side, inAmount: inUi, outAmount: outUi, minOut: minOutUi, price, worstPrice,
                // Jupiter says "1" (100%) when it can't value a token: that means unknown, not 100%.
                priceImpact: Number(quote.priceImpactPct) >= 0.999 ? null : (Number(quote.priceImpactPct) || 0),
                reference, deviation: adverseDeviation(side, worstPrice, reference),
                venues, slippageBps: slippage,
            },
        };
    }

    async prepareSwap({ wallet, market, side, amount, slippageBps, acknowledgePriceRisk = false }) {
        const walletPk = parseWallet(wallet);
        // Long multi-hop routes can come out bigger than a transaction allows; then ask again for a
        // route that touches fewer accounts (usually a hair worse price, shown before signing).
        let quote, summary, tx;
        for (const maxAccounts of [null, 40, 28]) {
            ({ quote, summary } = await this.quoteSwap({ market, side, amount, slippageBps, wallet: walletPk.toBase58(), maxAccounts }));
            tx = buildJupiterTransaction(quote, walletPk);
            if (fitsInPacket(tx)) break;
            log.info('orders', 'swap_route_too_big', { maxAccounts, hops: quote.routePlan?.length });
            tx = null;
        }
        if (!tx) throw new UserError('Could not fit this trade in one transaction. Try a smaller amount.');
        // Judge the WORST price the order allows (slippage included), not the hoped-for one.
        const off = Math.max(summary.deviation ?? -1, summary.priceImpact ?? -1);
        if (!acknowledgePriceRisk && off > PRICE_WARN_DEVIATION) {
            const err = new UserError(`This market order could fill up to ${(off * 100).toFixed(1)}% worse than the market price. Confirm the price warning to place it anyway.`);
            err.code = 'PRICE_DEVIATION';
            throw err;
        }
        await this.simulateOrThrow(tx);
        const id = crypto.randomUUID();
        this.pending.set(id, {
            kind: 'swap', versioned: true, wallet: walletPk.toBase58(), createdAt: Date.now(),
            messages: [Buffer.from(tx.message.serialize())],
            blockhash: tx.message.recentBlockhash, lastValidBlockHeight: quote.blockhashWithMetadata.lastValidBlockHeight,
            result: { inAmount: summary.inAmount, outAmount: summary.outAmount, price: summary.price },
        });
        return {
            step: 'sign',
            id,
            versioned: true,
            transactions: [Buffer.from(tx.serialize()).toString('base64')],
            summary: { title: `Market ${side}`, ...summary },
        };
    }

    // ---------- new markets ----------

    /**
     * Create a Manifest market for base/quote, paid for by the wallet. Manifest markets are
     * permissionless; the market account's keypair is generated here and signs before the wallet.
     */
    async prepareCreateMarket({ wallet, baseMint, quoteMint }) {
        const walletPk = parseWallet(wallet);
        const base = parseMint(baseMint), quote = parseMint(quoteMint);
        if (base.equals(quote)) throw new UserError('Pick two different tokens');
        const existing = this.markets.marketsForPair(base.toBase58(), quote.toBase58()).find(m => m.baseMint === base.toBase58());
        if (existing) return { step: 'exists', market: existing.address };

        const [baseInfo, quoteInfo, walletInfo] = await connection.getMultipleAccountsInfo([base, quote, walletPk], 'confirmed');
        for (const info of [baseInfo, quoteInfo]) {
            if (!info || !(info.owner.equals(TOKEN_PROGRAM_ID) || info.owner.equals(TOKEN_2022_PROGRAM_ID))) {
                throw new UserError('That address is not a token mint');
            }
        }
        const { ixs, signers } = await Market.setupIxs(connection, base, quote, walletPk);
        const marketKeypair = signers[0];
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
        const tx = new Transaction({ feePayer: walletPk, blockhash, lastValidBlockHeight });
        tx.add(...priorityIxs(CREATE_MARKET_CU), ...ixs);
        tx.partialSign(marketKeypair);

        // Exact cost (rent for the market and its two vaults, plus fees) from the simulation.
        const sim = await connection.simulateTransaction(new VersionedTransaction(tx.compileMessage()), {
            sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed',
            accounts: { encoding: 'base64', addresses: [walletPk.toBase58()] },
        });
        if (sim.value.err) {
            const hint = (sim.value.logs || []).filter(l => /Error|error|insufficient|failed/.test(l)).slice(-3).join(' | ');
            log.warn('orders', 'create_market_simulation_failed', { err: sim.value.err, hint });
            throw new UserError(!walletInfo || walletInfo.lamports < 10_000_000
                ? 'Not enough SOL in your wallet to create a market.'
                : `Creating the market would fail on-chain: ${hint || JSON.stringify(sim.value.err)}`);
        }
        const costLamports = (walletInfo?.lamports ?? 0) - (sim.value.accounts?.[0]?.lamports ?? walletInfo?.lamports ?? 0);

        const id = crypto.randomUUID();
        const market = marketKeypair.publicKey.toBase58();
        this.pending.set(id, {
            kind: 'createMarket', wallet: walletPk.toBase58(), createdAt: Date.now(),
            messages: [tx.serializeMessage()], blockhash, lastValidBlockHeight, market,
        });
        return {
            step: 'sign',
            id,
            market,
            transactions: [tx.serialize({ requireAllSignatures: false }).toString('base64')],
            summary: { title: 'Create market', detail: 'Creates a new Manifest market.', costSol: costLamports / 1e9 },
        };
    }

    // ---------- payout accounts (nonce accounts from before; only refunded now) ----------

    /** A wallet's payout accounts and how much of their deposit can be refunded right now. */
    async payoutAccounts(wallet) {
        const walletPk = parseWallet(wallet);
        const ours = this.store.noncesFor(walletPk.toBase58());
        // What the chain shows beyond this server's records: payout accounts the wallet set up and
        // orders it placed through another SpotTerminal server (or before this one lost its data).
        const chain = await this.chainAccount(walletPk);
        const known = new Set(ours);
        const addrs = [...new Set([...ours, ...chain.nonces])];
        const infos = addrs.length ? await connection.getMultipleAccountsInfo(addrs.map(a => new PublicKey(a)), 'confirmed') : [];
        const inUse = this.noncesSpokenFor(walletPk.toBase58());
        const accounts = [];
        addrs.forEach((address, i) => {
            const info = infos[i];
            if (!info || !info.owner.equals(SystemProgram.programId) || info.data.length !== NONCE_ACCOUNT_LENGTH) return;
            if (!NonceAccount.fromAccountData(info.data).authorizedPubkey.equals(walletPk)) return;
            accounts.push({ address, lamports: info.lamports, inUse: inUse.has(address), onChain: !known.has(address) });
        });
        // Accounts found only on-chain may back an order another server pays out: never "free" here.
        const free = accounts.filter(a => !a.inUse && !a.onChain);
        return {
            accounts,
            totalSol: accounts.reduce((s, a) => s + a.lamports, 0) / 1e9,
            openOrders: this.store.forWallet(walletPk.toBase58()).filter(o => o.status === 'open' || o.status === 'expired').length + chain.orders.length,
            scan: chain.scan,
            refundableSol: free.reduce((s, a) => s + a.lamports, 0) / 1e9,
            lockedSol: accounts.filter(a => a.inUse || a.onChain).reduce((s, a) => s + a.lamports, 0) / 1e9,
            inUseCount: accounts.length - free.length,
        };
    }

    /**
     * Close every payout account not backing an open order, returning its deposit to the wallet.
     * Accounts backing open orders stay: closing one would void that order's automatic payout.
     */
    async prepareClosePayout({ wallet }) {
        const walletPk = parseWallet(wallet);
        const { accounts, inUseCount } = await this.payoutAccounts(wallet);
        const closable = accounts.filter(a => !a.inUse && !a.onChain);
        if (!closable.length) {
            throw new UserError(inUseCount
                ? 'Your payout accounts are backing open orders. Cancel or wait for those orders to fill, then try again.'
                : 'You have no payout accounts to refund.');
        }
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
        const tx = new Transaction({ feePayer: walletPk, blockhash, lastValidBlockHeight });
        tx.add(...priorityIxs(5_000 + closable.length * 2_000));
        // Withdrawing a nonce account's whole balance closes it.
        for (const a of closable) {
            tx.add(SystemProgram.nonceWithdraw({
                noncePubkey: new PublicKey(a.address), authorizedPubkey: walletPk, toPubkey: walletPk, lamports: a.lamports,
            }));
        }
        await this.simulateOrThrow(tx);
        const refundLamports = closable.reduce((s, a) => s + a.lamports, 0);
        const id = crypto.randomUUID();
        this.pending.set(id, {
            kind: 'closePayout', wallet: walletPk.toBase58(), createdAt: Date.now(),
            messages: [tx.serializeMessage()], blockhash, lastValidBlockHeight,
            nonceAddresses: closable.map(a => a.address), refundLamports,
        });
        return {
            step: 'sign',
            id,
            transactions: [tx.serialize({ requireAllSignatures: false }).toString('base64')],
            summary: { title: 'Refund deposit', detail: `Returns ${(refundLamports / 1e9).toFixed(5)} SOL to your wallet.` },
        };
    }

    // ---------- cancel / withdraw ----------

    async prepareCancel({ wallet, orderId }) {
        const walletPk = parseWallet(wallet);
        if (String(orderId).startsWith('chain:')) return this.prepareCancelChainOrder(walletPk, String(orderId));
        const order = this.store.get(orderId);
        if (!order || order.wallet !== walletPk.toBase58()) throw new UserError('Order not found');
        // A remainder an older order left resting after its near-full payout.
        const remainder = order.status === 'claimed' && order.remainderOnBook;
        if (order.status !== 'open' && order.status !== 'expired' && !remainder) throw new UserError(`Order is ${order.status}`);
        const ctx = await this.loadContext(walletPk, order.market);
        if (order.status === 'unclaimed') throw new UserError('This order just filled completely, so there is nothing to cancel. Collect it instead.');
        // Expired orders are hidden by the SDK but still hold funds until cancelled.
        const onBook = order.sequenceNumber && this.markets.allOrders(order.market)
            .some(o => o.sequenceNumber.toString() === order.sequenceNumber);

        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
        const tx = new Transaction({ feePayer: walletPk, blockhash, lastValidBlockHeight });
        tx.add(...priorityIxs(CANCEL_CU));
        if (onBook) {
            tx.add(batchUpdateIx({
                trader: walletPk, market: order.market, baseMint: ctx.baseMint, quoteMint: ctx.quoteMint,
                baseTokenProgram: ctx.baseTokenProgram, quoteTokenProgram: ctx.quoteTokenProgram,
                globals: ctx.globals, cancel: [order.sequenceNumber],
            }));
        }
        const collects = this.collectable(walletPk.toBase58(), order.market, new Set([order.id]));
        const withdrawn = await this.appendWithdrawAll(tx, walletPk, ctx, { excludeOrderId: order.id });
        const id = crypto.randomUUID();
        this.pending.set(id, {
            kind: 'cancel', orderId, remainder, market: order.market, wallet: walletPk.toBase58(), createdAt: Date.now(), messages: [tx.serializeMessage()], blockhash, lastValidBlockHeight,
            moves: withdrawMoves(ctx, withdrawn), fills: [{ orderId, filledAtoms: this.filledSoFar(order) }], collects,
        });
        return { step: 'sign', id, transactions: [tx.serialize({ requireAllSignatures: false }).toString('base64')], summary: { title: 'Cancel order', detail: 'Cancels the order and returns its funds to your wallet.' } };
    }

    /**
     * Cancel a resting order this server has no record of ("chain:<market>:<sequence number>", as
     * /api/account lists them) and withdraw everything free in that market. Not in the tax ledger,
     * whose deposits this order never went through.
     */
    async prepareCancelChainOrder(walletPk, orderId) {
        const [, market, sequenceNumber] = orderId.split(':');
        if (!market || !/^\d+$/.test(sequenceNumber || '')) throw new UserError('Order not found');
        const ctx = await this.loadContext(walletPk, market);
        const resting = this.markets.allOrders(market).find(o => o.sequenceNumber.toString() === sequenceNumber);
        if (!resting) throw new UserError('This order is no longer on the book.');
        if (!resting.trader.equals(walletPk)) throw new UserError('Order not found');
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
        const tx = new Transaction({ feePayer: walletPk, blockhash, lastValidBlockHeight });
        tx.add(...priorityIxs(CANCEL_CU));
        tx.add(batchUpdateIx({
            trader: walletPk, market, baseMint: ctx.baseMint, quoteMint: ctx.quoteMint,
            baseTokenProgram: ctx.baseTokenProgram, quoteTokenProgram: ctx.quoteTokenProgram,
            globals: ctx.globals, cancel: [sequenceNumber],
        }));
        const collects = this.collectable(walletPk.toBase58(), market);
        await this.appendWithdrawAll(tx, walletPk, ctx);
        const id = crypto.randomUUID();
        this.pending.set(id, {
            kind: 'cancel', orderId: null, collects, market, wallet: walletPk.toBase58(), createdAt: Date.now(), messages: [tx.serializeMessage()], blockhash, lastValidBlockHeight,
            moves: [], fills: [],
        });
        return { step: 'sign', id, transactions: [tx.serialize({ requireAllSignatures: false }).toString('base64')], summary: { title: 'Cancel order', detail: 'Cancels the order and returns its funds to your wallet.' } };
    }

    /**
     * Change an open order's price and/or size in ONE transaction: cancel it and place the new one.
     * Funds only move by the difference: a bigger order takes more, a smaller one gives some back.
     * What the old order already sold or bought stays in the market until its owner collects it.
     * `total`: the order's whole amount, counting what it has filled already (also before earlier
     * edits), as exchanges do. Or `size`: what the new order rests with, 'remaining' for whatever is
     * unfilled at this moment.
     */
    async prepareEdit({ wallet, orderId, price, size, total, acknowledgePriceRisk = false }) {
        const walletPk = parseWallet(wallet);
        const old = this.store.get(orderId);
        if (!old || old.wallet !== walletPk.toBase58()) throw new UserError('Order not found');
        if (old.status !== 'open') throw new UserError(`Order is ${old.status}`);
        const tokenPrice = Number(price);
        if (!(tokenPrice > 0)) throw new UserError('Enter a price above zero');
        await this.checkPriceRisk(old.market, old.side, tokenPrice, acknowledgePriceRisk);

        const ctx = await this.loadContext(walletPk, old.market);
        const resting = this.markets.allOrders(old.market).find(o => o.sequenceNumber.toString() === old.sequenceNumber);
        if (!resting) throw new UserError('This order has already filled or left the book.');
        if (old.lastValidSlot && this.markets.slot > old.lastValidSlot) throw new UserError('This order has expired; withdraw it instead.');

        const isBid = old.isBid;
        const remaining = BigInt(resting.numBaseAtoms.toString());
        const filledTotal = filledBeforeEdits(this.store, old) + BigInt(old.baseAtoms) - remaining;
        const baseAtoms = total != null ? toAtoms(total, ctx.baseDecimals) - filledTotal
            : size === 'remaining' ? remaining : toAtoms(size, ctx.baseDecimals);
        if (total != null && baseAtoms <= 0n && filledTotal > 0n) {
            throw new UserError(`This order has already ${isBid ? 'bought' : 'sold'} ${formatAtoms(filledTotal, ctx.baseDecimals)}. Enter a larger amount, or cancel the order to stop it here.`);
        }
        if (baseAtoms <= 0n) throw new UserError('Order size is too small');
        let encoded;
        try {
            encoded = encodePrice(tokenPrice, ctx.baseDecimals, ctx.quoteDecimals);
        } catch (err) {
            throw new UserError(err.message);
        }
        const econ = orderEconomics({ isBid, baseAtoms, mantissa: encoded.mantissa, exponent: encoded.exponent });
        const lockIsBase = econ.lockMint === 'base';
        const lockMint = lockIsBase ? ctx.baseMint : ctx.quoteMint;
        const lockProgram = lockIsBase ? ctx.baseTokenProgram : ctx.quoteTokenProgram;
        const proceedsMint = lockIsBase ? ctx.quoteMint : ctx.baseMint;

        // What the cancel releases, and whether the old order has fills nobody collected yet.
        const oldLock = isBid ? quoteForBase(old.mantissa, old.exponent, remaining, true) : remaining;
        const filled = BigInt(old.baseAtoms) - remaining;
        const uncollected = filled - BigInt(old.collectedAtoms || '0'); // the rest was withdrawn already
        // Free funds already in the seat, minus what belongs to the wallet's other orders.
        const seat = ctx.market.hasSeat(walletPk);
        const inSeat = (isBase) => (seat ? BigInt(ctx.market.getWithdrawableBalanceAtoms(walletPk, isBase).toString()) : 0n);
        const freeLock = inSeat(lockIsBase);
        const reserved = claimReservations(this.store, walletPk.toBase58(), old.market, ctx.market, old.id);
        const waiting = waitingProceeds(this.store, walletPk.toBase58(), old.market, ctx.market, old.id);
        const reservedLock = lockIsBase ? reserved.base + waiting.base : reserved.quote + waiting.quote;
        const available = (freeLock > reservedLock ? freeLock - reservedLock : 0n) + oldLock;
        const depositAtoms = econ.lockAtoms > available ? econ.lockAtoms - available : 0n;
        const surplus = oldLock > econ.lockAtoms ? oldLock - econ.lockAtoms : 0n;

        if (depositAtoms > 0n) {
            const walletBalance = await this.tokenBalanceAtoms(walletPk, lockMint, lockProgram, ctx.lamports);
            const solReserve = isNativeMint(lockMint) ? 10_000_000n : 0n;
            if (depositAtoms + solReserve > walletBalance) {
                throw new UserError(`Insufficient balance: the bigger order needs ${formatAtoms(depositAtoms, lockIsBase ? ctx.baseDecimals : ctx.quoteDecimals)} more ${isNativeMint(lockMint) ? 'SOL (plus ~0.01 for fees)' : 'tokens'}.`);
            }
        }

        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
        const tx = new Transaction({ feePayer: walletPk, blockhash, lastValidBlockHeight });
        tx.add(...priorityIxs(PLACE_CU));
        const movesFunds = depositAtoms > 0n || surplus > 0n;
        if (movesFunds) tx.add(ataIx({ payer: walletPk, owner: walletPk, mint: lockMint, tokenProgram: lockProgram }));
        if (isNativeMint(lockMint) && depositAtoms > 0n) tx.add(...wrapSolIxs({ owner: walletPk, lamports: depositAtoms }));
        if (depositAtoms > 0n) tx.add(depositIx({ trader: walletPk, market: old.market, mint: lockMint, tokenProgram: lockProgram, amountAtoms: depositAtoms }));
        tx.add(batchUpdateIx({
            trader: walletPk, market: old.market,
            baseMint: ctx.baseMint, quoteMint: ctx.quoteMint,
            baseTokenProgram: ctx.baseTokenProgram, quoteTokenProgram: ctx.quoteTokenProgram,
            globals: ctx.globals,
            cancel: [old.sequenceNumber],
            place: [{ baseAtoms, mantissa: encoded.mantissa, exponent: encoded.exponent, isBid, orderType: old.postOnly ? OrderType.PostOnly : OrderType.Limit, lastValidSlot: old.lastValidSlot || 0 }],
        }));
        if (surplus > 0n) tx.add(withdrawIx({ trader: walletPk, market: old.market, mint: lockMint, tokenProgram: lockProgram, amountAtoms: surplus }));
        if (movesFunds && isNativeMint(lockMint)) tx.add(unwrapSolIx({ owner: walletPk }));
        await this.simulateOrThrow(tx);

        const id = crypto.randomUUID();
        const order = {
            ...Object.fromEntries(Object.entries(old).filter(([k]) => ['wallet', 'venue', 'market', 'baseMint', 'quoteMint', 'baseDecimals', 'quoteDecimals', 'side', 'isBid', 'postOnly', 'lastValidSlot', 'expiresAt'].includes(k))),
            id,
            price: encoded.effectiveTokenPrice,
            baseAtoms: baseAtoms.toString(),
            mantissa: encoded.mantissa,
            exponent: encoded.exponent,
            lockMint,
            lockAtoms: econ.lockAtoms.toString(),
            proceedsMint,
            proceedsIsBase: !lockIsBase,
            replaces: old.id,
        };
        this.pending.set(id, {
            kind: 'order', wallet: order.wallet, createdAt: Date.now(), order, replaces: old.id,
            messages: [tx.serializeMessage()],
            blockhash, lastValidBlockHeight,
            moves: [
                { mint: lockMint, atoms: depositAtoms, dir: 'in' },
                { mint: lockMint, atoms: surplus, dir: 'out' },
            ],
            fills: [{ orderId: old.id, filledAtoms: filled }],
            leavesWaiting: uncollected > 0n,
        });
        return {
            step: 'sign',
            id,
            transactions: [tx.serialize({ requireAllSignatures: false }).toString('base64')],
            summary: { title: 'Edit order', detail: 'Replaces the order in one approval.', size: Number(baseAtoms) / 10 ** ctx.baseDecimals, total: Number(baseAtoms + filledTotal) / 10 ** ctx.baseDecimals },
        };
    }

    /**
     * One transaction cancelling `batch` (orders on one market, at most CANCEL_ALL_MAX) and
     * withdrawing everything the wallet has free there.
     */
    async buildCancelTx(walletPk, market, wanted, { blockhash, lastValidBlockHeight }, chainSeqs = []) {
        const ctx = await this.loadContext(walletPk, market);
        const batch = wanted.filter(o => o.status !== 'unclaimed'); // just found to have filled: only collected
        const onBook = new Set(this.markets.allOrders(market).map(o => o.sequenceNumber.toString()));
        const tx = new Transaction({ feePayer: walletPk, blockhash, lastValidBlockHeight });
        tx.add(...priorityIxs(CANCEL_CU + 25_000 * batch.length));
        const seqs = [...batch.map(o => o.sequenceNumber).filter(seq => seq && onBook.has(seq)), ...chainSeqs.filter(seq => onBook.has(seq))];
        if (seqs.length) {
            tx.add(batchUpdateIx({
                trader: walletPk, market, baseMint: ctx.baseMint, quoteMint: ctx.quoteMint,
                baseTokenProgram: ctx.baseTokenProgram, quoteTokenProgram: ctx.quoteTokenProgram,
                globals: ctx.globals, cancel: seqs,
            }));
        }
        const ids = new Set(batch.map(o => o.id));
        const collects = this.collectable(walletPk.toBase58(), market, ids);
        const withdrawn = await this.appendWithdrawAll(tx, walletPk, ctx, { excludeOrderId: ids });
        // A market only holding orders this server never recorded: their deposits aren't in its
        // ledger, so neither is the withdrawal (the tax export takes it from the chain).
        const moves = batch.length || !chainSeqs.length ? withdrawMoves(ctx, withdrawn) : [];
        return { tx, ctx, batch, withdrawn, moves, collects, fills: batch.map(o => ({ orderId: o.id, filledAtoms: this.filledSoFar(o) })) };
    }

    /**
     * Close the wallet's account here in one approval: cancel every open order (any market),
     * return their funds, then close all payout accounts and refund their SOL rent. The payout
     * accounts are only closed if every cancel went through.
     */
    async prepareCloseAccount({ wallet }) {
        const walletPk = parseWallet(wallet);
        const w = walletPk.toBase58();
        const mine = this.store.forWallet(w);
        if (mine.some(o => ['placing', 'claiming', 'replacing'].includes(o.status))) {
            throw new UserError('An order is being placed or paid out right now. Please try again in a moment.');
        }
        const open = mine.filter(o => o.status === 'open' || o.status === 'expired');
        // Orders the chain shows that this server has no record of are cancelled too: closing the
        // payout accounts voids their payouts, wherever those are held.
        const chainOpen = (await this.chainAccount(walletPk)).orders;
        const byMarket = new Map(); // market -> { ours: [order], chain: [sequence number] }
        const entry = (m) => byMarket.get(m) || byMarket.set(m, { ours: [], chain: [] }).get(m);
        for (const o of open) entry(o.market).ours.push(o);
        for (const o of chainOpen) entry(o.market).chain.push(o.sequenceNumber);
        for (const { ours, chain } of byMarket.values()) {
            const n = ours.length + chain.length;
            if (n > CANCEL_ALL_MAX) {
                throw new UserError(`You have ${n} open orders on one market. Use Cancel all on that market first, then close your account.`);
            }
        }
        const total = open.length + chainOpen.length;
        const { accounts } = await this.payoutAccounts(w);
        if (!accounts.length && !total) throw new UserError('There is nothing to close.');

        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
        const cancels = [];
        for (const [market, { ours, chain }] of byMarket) {
            cancels.push({
                ...(await this.buildCancelTx(walletPk, market, ours, { blockhash, lastValidBlockHeight }, chain)),
                orderIds: ours.map(o => o.id), count: ours.length + chain.length, market,
            });
        }
        const txs = cancels.map(c => c.tx);
        let refundLamports = 0;
        if (accounts.length) {
            const close = new Transaction({ feePayer: walletPk, blockhash, lastValidBlockHeight });
            close.add(...priorityIxs(5_000 + accounts.length * 2_000));
            // Withdrawing a nonce account's whole balance closes it.
            for (const a of accounts) {
                close.add(SystemProgram.nonceWithdraw({ noncePubkey: new PublicKey(a.address), authorizedPubkey: walletPk, toPubkey: walletPk, lamports: a.lamports }));
            }
            await this.simulateOrThrow(close);
            refundLamports = accounts.reduce((sum, a) => sum + a.lamports, 0);
            txs.push(close);
        }
        const id = crypto.randomUUID();
        this.pending.set(id, {
            kind: 'closeAccount', wallet: w, createdAt: Date.now(),
            messages: txs.map(t => t.serializeMessage()), blockhash, lastValidBlockHeight,
            cancels: cancels.map(c => c.orderIds), cancelCounts: cancels.map(c => c.count), nonceAddresses: accounts.map(a => a.address), refundLamports,
            cancelLedger: cancels.map(c => ({ moves: c.moves, fills: c.fills, market: c.market })),
            cancelCollects: cancels.map(c => c.collects),
        });
        return {
            step: 'sign', id,
            transactions: txs.map(t => t.serialize({ requireAllSignatures: false }).toString('base64')),
            summary: {
                title: 'Close account',
                detail: `${total ? `Cancels ${total} open order${total === 1 ? '' : 's'} and returns their funds. ` : ''}Refunds ${(refundLamports / 1e9).toFixed(5)} SOL rent.`,
                cancelled: total, refundSol: refundLamports / 1e9,
            },
        };
    }

    /**
     * Every market where the wallet has something to collect: fill proceeds and leftovers it can
     * withdraw now, and orders that are over but still hold funds (expired, or filled all but a
     * sliver). Orders still trading are never touched. `seats` / `orders`: the markets the wallet
     * has a seat in and its orders this server has no record of (see onBooks in server.js).
     */
    collectTargets(walletPk, { seats = [], orders: chainOrders = [] } = {}) {
        const wallet = walletPk.toBase58();
        const mine = this.store.forWallet(wallet)
            .filter(o => ['open', 'expired', 'unclaimed'].includes(o.status) || (o.status === 'claimed' && o.remainderOnBook));
        const expiredElsewhere = chainOrders.filter(o => o.status === 'expired');
        const targets = [];
        for (const address of new Set([...seats, ...mine.map(o => o.market), ...expiredElsewhere.map(o => o.market)])) {
            const market = this.markets.get(address);
            if (!market?.hasSeat(walletPk) || this.outcomeUnknown(wallet, address)) continue;
            const left = new Map(this.markets.allOrders(address).map(o => [o.sequenceNumber.toString(), BigInt(o.numBaseAtoms.toString())]));
            const batch = [];
            for (const o of mine) {
                if (o.market !== address || o.status === 'unclaimed') continue;
                const resting = left.get(o.sequenceNumber);
                const dust = o.status === 'open' && !o.nearClaimTx && resting > 0n && Number(resting) / Number(o.baseAtoms) <= DUST_LEFT;
                if (o.status === 'expired' || dust || (o.status === 'claimed' && resting > 0n)) batch.push(o);
            }
            const chain = expiredElsewhere.filter(o => o.market === address && left.has(o.sequenceNumber));
            const reserved = claimReservations(this.store, wallet, address, market, new Set(batch.map(o => o.id)));
            const freeOf = (isBase, held) => { const have = BigInt(market.getWithdrawableBalanceAtoms(walletPk, isBase).toString()); return have > held ? have - held : 0n; };
            const free = { base: freeOf(true, reserved.base), quote: freeOf(false, reserved.quote) };
            if (free.base > 0n || free.quote > 0n || chain.length || batch.some(o => left.has(o.sequenceNumber))) targets.push({ market: address, batch, chain, free });
        }
        return targets;
    }

    /** Collect everything collectTargets() finds, or only what's in `markets`, in one approval. */
    async prepareCollectAll({ wallet, markets = null }) {
        const walletPk = parseWallet(wallet);
        if (markets != null && !Array.isArray(markets)) throw new UserError('Invalid markets');
        const targets = this.collectTargets(walletPk, this.onBooks(walletPk)).filter(t => !markets || markets.includes(t.market));
        return this.prepareMarkets(walletPk, targets, { kind: 'collectAll', title: 'Collect all', nothing: 'There is nothing to collect right now.' });
    }

    /**
     * Cancel the wallet's open and expired orders, on one market or (without `market`) on every
     * one, and withdraw everything it has there, in one approval.
     */
    async prepareCancelAll({ wallet, market = null }) {
        const walletPk = parseWallet(wallet);
        const byMarket = new Map();
        const target = (m) => byMarket.get(m) || byMarket.set(m, { market: m, batch: [], chain: [] }).get(m);
        for (const o of this.store.forWallet(walletPk.toBase58())) {
            if ((o.status === 'open' || o.status === 'expired') && (!market || o.market === market)) target(o.market).batch.push(o);
        }
        for (const o of this.onBooks(walletPk).orders) if (!market || o.market === market) target(o.market).chain.push(o);
        return this.prepareMarkets(walletPk, [...byMarket.values()], { kind: 'cancelAll', title: 'Cancel all', nothing: market ? 'No open orders on this market' : 'No open orders' });
    }

    /**
     * One transaction per market in `targets` ({ market, batch: [order], chain: [order this server
     * has no record of] }), cancelling those orders and withdrawing everything free there. The
     * summary lists exactly what the transactions do, for the user to check before signing.
     */
    async prepareMarkets(walletPk, targets, { kind, title, nothing }) {
        const blockhash = targets.length ? await connection.getLatestBlockhash('confirmed') : null;
        let firstError = null;
        const later = { markets: Math.max(0, targets.length - MARKETS_MAX), orders: 0 }; // not covered this time
        const count = (t) => t.batch.length + t.chain.length;
        for (const t of targets.slice(MARKETS_MAX)) later.orders += count(t);
        const built = await Promise.all(targets.slice(0, MARKETS_MAX).map(async (t) => {
            const batch = t.batch.slice(0, CANCEL_ALL_MAX); // transaction size limit
            const chain = t.chain.slice(0, CANCEL_ALL_MAX - batch.length);
            const cut = count(t) - batch.length - chain.length;
            try {
                const part = await this.buildCancelTx(walletPk, t.market, batch, blockhash, chain.map(o => o.sequenceNumber));
                if (part.tx.instructions.length <= 2) return null; // only the fee settings: settled in the meantime
                if (cut) { later.markets += 1; later.orders += cut; }
                const left = new Map(this.markets.allOrders(t.market).map(o => [o.sequenceNumber.toString(), Number(o.numBaseAtoms.toString())]));
                const orders = [...part.batch, ...chain].map(o => ({
                    id: o.id, side: o.side, price: Number(o.price), status: o.status,
                    size: (left.get(o.sequenceNumber) ?? 0) / 10 ** part.ctx.baseDecimals, // what's still unfilled
                }));
                return { ...part, market: t.market, orders };
            } catch (err) {
                log.warn('orders', `${kind}_market_skipped`, { wallet: short(walletPk.toBase58()), market: short(t.market), msg: errorDetail(err) });
                firstError ??= err;
                later.markets += 1;
                later.orders += count(t);
                return null;
            }
        }));
        const parts = built.filter(Boolean);
        if (!parts.length) throw firstError || new UserError(nothing);
        const id = crypto.randomUUID();
        this.pending.set(id, {
            kind, wallet: walletPk.toBase58(), createdAt: Date.now(), ...blockhash,
            messages: parts.map(p => p.tx.serializeMessage()),
            parts: parts.map(p => ({
                market: p.market, moves: p.moves, fills: p.fills, collects: p.collects, count: p.orders.length,
                batch: p.batch.map(o => ({ id: o.id, remainder: o.status === 'claimed' })),
            })),
        });
        return {
            step: 'sign', id,
            transactions: parts.map(p => p.tx.serialize({ requireAllSignatures: false }).toString('base64')),
            summary: {
                title, later,
                markets: parts.map(({ market, ctx, withdrawn, orders }) => ({
                    market, orders,
                    base: { mint: ctx.baseMint, amount: Number(withdrawn?.base ?? 0n) / 10 ** ctx.baseDecimals },
                    quote: { mint: ctx.quoteMint, amount: Number(withdrawn?.quote ?? 0n) / 10 ** ctx.quoteDecimals },
                })),
            },
        };
    }

    /** Withdraw everything this wallet has sitting in a market (partial fills, leftovers). */
    async prepareWithdraw({ wallet, market }) {
        const walletPk = parseWallet(wallet);
        const ctx = await this.loadContext(walletPk, market);
        if (this.outcomeUnknown(walletPk.toBase58(), market)) throw new UserError(STILL_CONFIRMING);
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
        const tx = new Transaction({ feePayer: walletPk, blockhash, lastValidBlockHeight });
        tx.add(...priorityIxs(CANCEL_CU));
        const collects = this.collectable(walletPk.toBase58(), market);
        const withdrawn = await this.appendWithdrawAll(tx, walletPk, ctx);
        if (!withdrawn) throw new UserError('Nothing to withdraw on this market');
        const id = crypto.randomUUID();
        this.pending.set(id, { kind: 'withdraw', market, wallet: walletPk.toBase58(), createdAt: Date.now(), messages: [tx.serializeMessage()], blockhash, lastValidBlockHeight, moves: withdrawMoves(ctx, withdrawn), collects });
        return { step: 'sign', id, transactions: [tx.serialize({ requireAllSignatures: false }).toString('base64')], summary: { title: 'Withdraw to wallet', detail: 'Moves your filled proceeds and leftovers back to your wallet.' } };
    }

    /**
     * Append withdrawals of every free balance the wallet will have after the instructions already
     * in `tx` run. Simulates `tx` first so cancelled orders' released funds are included exactly.
     */
    async appendWithdrawAll(tx, walletPk, ctx, { excludeOrderId = null } = {}) {
        let market = ctx.market;
        if (tx.instructions.length > 2) {
            const v = new VersionedTransaction(tx.compileMessage());
            const sim = await connection.simulateTransaction(v, {
                sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed',
                accounts: { encoding: 'base64', addresses: [ctx.marketAddress] },
            });
            if (sim.value.err) throw new UserError(`Cancel would fail on-chain: ${JSON.stringify(sim.value.err)}`);
            const acct = sim.value.accounts?.[0];
            if (acct) {
                market = Market.loadFromBuffer({ address: new PublicKey(ctx.marketAddress), buffer: Buffer.from(acct.data[0], 'base64'), slot: sim.context.slot });
            }
        }
        if (!market.hasSeat(walletPk)) return null;
        // Leave behind what older open orders' pre-signed payouts will need, or they'd come up short.
        const reserved = claimReservations(this.store, walletPk.toBase58(), ctx.marketAddress, market, excludeOrderId);
        const sub = (a, b) => (a > b ? a - b : 0n);
        const base = sub(BigInt(market.getWithdrawableBalanceAtoms(walletPk, true).toString()), reserved.base);
        const quote = sub(BigInt(market.getWithdrawableBalanceAtoms(walletPk, false).toString()), reserved.quote);
        if (base === 0n && quote === 0n) return null;
        tx.add(ataIx({ payer: walletPk, owner: walletPk, mint: ctx.baseMint, tokenProgram: ctx.baseTokenProgram }));
        tx.add(ataIx({ payer: walletPk, owner: walletPk, mint: ctx.quoteMint, tokenProgram: ctx.quoteTokenProgram }));
        if (base > 0n) tx.add(withdrawIx({ trader: walletPk, market: ctx.marketAddress, mint: ctx.baseMint, tokenProgram: ctx.baseTokenProgram, amountAtoms: base }));
        if (quote > 0n) tx.add(withdrawIx({ trader: walletPk, market: ctx.marketAddress, mint: ctx.quoteMint, tokenProgram: ctx.quoteTokenProgram, amountAtoms: quote }));
        if (isNativeMint(ctx.baseMint) || isNativeMint(ctx.quoteMint)) tx.add(unwrapSolIx({ owner: walletPk }));
        return { base, quote };
    }
}

/** A withdraw-all's amounts as ledger moves out of SpotTerminal. */
function withdrawMoves(ctx, withdrawn) {
    if (!withdrawn) return [];
    return [{ mint: ctx.baseMint, atoms: withdrawn.base, dir: 'out' }, { mint: ctx.quoteMint, atoms: withdrawn.quote, dir: 'out' }];
}

function formatAtoms(atoms, decimals) {
    return (Number(atoms) / 10 ** decimals).toLocaleString('en-US', { maximumFractionDigits: Math.min(decimals, 9) });
}
