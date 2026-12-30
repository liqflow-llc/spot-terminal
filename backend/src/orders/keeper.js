// Watches open orders: records their fills, and notices when they fill, expire or leave the book.
// A filled order's proceeds wait in the market until its owner withdraws them ('unclaimed').
//
// Orders placed before December 2026 came with a pre-signed payout; for those that are still open,
// it is submitted as soon as they have fully filled.
// The keeper only ever adds its fee-payer signature to a transaction the user already signed;
// that transaction withdraws to the user's own token account, so the keeper cannot redirect funds.
import fs from 'fs';
import { EventEmitter } from 'events';
import { Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { connection } from '../solana.js';
import { config } from '../config.js';
import { claimReservations, fullFillProceeds, waitingProceeds } from './orderStore.js';
import { placedSequenceNumber, takerFill } from './sequence.js';
import { recordFill } from './ledger.js';
import { errorDetail, log, short } from '../log.js';

const SWEEP_MS = 20_000;
const MAX_CLAIM_ATTEMPTS = 5;
// A remainder this small (1/1000 of the order) won't be taken by anyone: tell the owner to collect.
const DUST_DIVISOR = 1000n;

export function loadKeeperKeypair() {
    if (!fs.existsSync(config.keeperKeypairPath)) {
        const kp = Keypair.generate();
        fs.mkdirSync(config.dataDir, { recursive: true });
        fs.writeFileSync(config.keeperKeypairPath, JSON.stringify([...kp.secretKey]), { mode: 0o600 });
        log.info('keeper', 'generated_keypair', { feePayer: kp.publicKey.toBase58(), note: 'only used to pay out orders placed before pre-signed payouts were removed' });
        return kp;
    }
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(config.keeperKeypairPath, 'utf8'))));
}

/** Emits 'filled', 'almostFilled', 'claimed', 'expired', 'closed' and 'claim_failed' with the order (for notifications). */
export class Keeper extends EventEmitter {
    constructor({ markets, store, keypair, ledger = null }) {
        super();
        this.ledger = ledger; // fills and payouts, for tax exports (orders/ledger.js)
        this.markets = markets;
        this.store = store;
        this.keypair = keypair;
        this.releases = new Map(); // market -> release fn for its live subscription
        this.inFlight = new Set();
        this.backfilling = new Map(); // order id -> its sequence number lookup in progress
    }

    start() {
        this.markets.on('update', (market) => this.checkMarket(market));
        setInterval(() => this.sweep(), SWEEP_MS).unref();
        this.sweep();
        connection.getBalance(this.keypair.publicKey).then(lamports => {
            this.balanceSol = lamports / 1e9;
            log.info('keeper', 'started', { feePayer: this.keypair.publicKey.toBase58(), sol: this.balanceSol.toFixed(4) });
        }).catch(() => {});
    }

    track(orderId) {
        const order = this.store.get(orderId);
        if (order) this.watch(order.market);
        this.sweep();
    }

    watch(market) {
        if (!this.releases.has(market)) this.releases.set(market, this.markets.subscribe(market, { viewer: false }));
    }

    sweep() {
        const active = this.store.active();
        const marketsWithOrders = new Set(active.map(o => o.market));
        for (const m of marketsWithOrders) this.watch(m);
        for (const [m, release] of this.releases) {
            if (!marketsWithOrders.has(m)) {
                release();
                this.releases.delete(m);
            }
        }
        for (const m of marketsWithOrders) this.checkMarket(m);
        this.settleWithdrawnElsewhere();
    }

    /** Filled orders whose proceeds have left the market without us (withdrawn through another app). */
    settleWithdrawnElsewhere() {
        for (const order of this.store.leftWaiting?.() || []) {
            const market = this.markets.get(order.market);
            const wallet = new PublicKey(order.wallet);
            if (!market || (market.hasSeat(wallet) && BigInt(market.getWithdrawableBalanceAtoms(wallet, order.proceedsIsBase).toString()) > 0n)) continue;
            this.store.update(order.id, { leftWaiting: undefined });
        }
        for (const order of this.store.unclaimed()) {
            const market = this.markets.get(order.market);
            // Only judge on market data newer than the fill (every market is re-scanned each minute).
            if (!market || (this.markets.dataSlots?.get(order.market) ?? 0) <= (order.filledSlot ?? 0)) continue;
            const wallet = new PublicKey(order.wallet);
            if (market.hasSeat(wallet) && BigInt(market.getWithdrawableBalanceAtoms(wallet, order.proceedsIsBase).toString()) > 0n) continue;
            this.store.update(order.id, { status: 'claimed', claimedAt: Date.now() });
            log.info('keeper', 'collected_elsewhere', { order: order.id, wallet: short(order.wallet), market: short(order.market) });
        }
    }

    /** Find a placed order's missing sequence number (the RPC lagged when it was placed). */
    backfillSequence(order) {
        if (this.backfilling.has(order.id)) return this.backfilling.get(order.id);
        if (!order.placeSignature) return Promise.resolve();
        const lookup = placedSequenceNumber(order.placeSignature, { tries: 1 }).then((placed) => {
            if (!placed?.sequenceNumber) {
                log.warn('keeper', 'sequence_still_missing', { order: order.id, sig: order.placeSignature });
                return;
            }
            this.store.update(order.id, { sequenceNumber: placed.sequenceNumber, placeSlot: placed.slot });
            const taken = takerFill(placed, order);
            if (taken) recordFill({ ledger: this.ledger, store: this.store, order: this.store.get(order.id), filledAtoms: taken.baseAtoms, quoteAtoms: taken.quoteAtoms });
            log.info('keeper', 'sequence_backfilled', { order: order.id, sequenceNumber: placed.sequenceNumber });
            this.checkMarket(order.market); // it may have filled in the meantime
        }).catch(err => log.warn('keeper', 'backfill_failed', { order: order.id, msg: errorDetail(err) }))
            .finally(() => this.backfilling.delete(order.id));
        this.backfilling.set(order.id, lookup);
        return lookup;
    }

    /**
     * Bring a wallet's orders on a market up to date before its funds there are moved: once the
     * proceeds are gone, there's no telling a filled order from a cancelled one.
     */
    async settle(marketAddress, wallet) {
        const unknown = this.store.active().filter(o => o.market === marketAddress && o.wallet === wallet && o.status === 'open' && !o.sequenceNumber);
        await Promise.all(unknown.map(o => this.backfillSequence(o)));
        this.checkMarket(marketAddress);
    }

    checkMarket(marketAddress) {
        const market = this.markets.get(marketAddress);
        if (!market) return;
        const slot = this.markets.slot;
        const dataSlot = this.markets.dataSlots?.get(marketAddress) ?? slot;
        const resting = new Map([...market.bids(), ...market.asks()].map(o => [o.sequenceNumber.toString(), o]));
        for (const order of this.store.active()) {
            if (order.market !== marketAddress || order.status !== 'open') continue;
            // Don't judge an order against market data older than the order itself.
            if (order.placeSlot && dataSlot < order.placeSlot) continue;
            // Without a sequence number we can't tell whether the order is still resting, and the
            // seat may hold other funds, so never claim blind: look it up from the place transaction.
            if (!order.sequenceNumber) {
                this.backfillSequence(order);
                continue;
            }
            // Judged by slot, not by the book: an unchanged market account is never re-parsed, so the
            // cached book can still list an order after its expiry slot.
            const expired = order.lastValidSlot && slot > order.lastValidSlot;
            const onBook = resting.get(order.sequenceNumber);
            // Partial fills, as they're seen (the time is when we noticed: within one poll).
            if (onBook) {
                const filled = BigInt(order.baseAtoms) - BigInt(onBook.numBaseAtoms.toString());
                if (filled > BigInt(order.filledAtoms || '0')) recordFill({ ledger: this.ledger, store: this.store, order, filledAtoms: filled });
            }
            const left = onBook ? BigInt(onBook.numBaseAtoms.toString()) : 0n;
            if (onBook && order.missingSince) this.store.update(order.id, { missingSince: undefined });
            if (!order.claimTx && !expired && onBook) {
                if (left > 0n && left * DUST_DIVISOR <= BigInt(order.baseAtoms) && !order.almostFilledAt) {
                    this.store.update(order.id, { almostFilledAt: Date.now() });
                    this.emit('almostFilled', this.store.get(order.id));
                }
                continue;
            }
            // All but a remainder too small to wait for has filled: send the near-full payout.
            const nearlyFilled = !expired && onBook && order.nearClaimTx && left <= BigInt(order.dustBaseAtoms);
            if (!expired && onBook && !nearlyFilled) continue;

            const wallet = new PublicKey(order.wallet);
            const balance = market.hasSeat(wallet)
                ? BigInt(market.getWithdrawableBalanceAtoms(wallet, order.proceedsIsBase).toString())
                : 0n;
            // The seat may also hold the wallet's other orders' proceeds; those don't count as a
            // fill of this one (e.g. right after the user cancelled it).
            const reserved = claimReservations(this.store, order.wallet, marketAddress, market, order.id);
            const waiting = waitingProceeds(this.store, order.wallet, marketAddress, market, order.id);
            const free = balance - (order.proceedsIsBase ? reserved.base + waiting.base : reserved.quote + waiting.quote);
            if (!order.claimTx && free >= fullFillProceeds(order)) {
                this.markFilled(order);
            } else if (nearlyFilled) {
                if (free >= BigInt(order.nearClaimAtoms)) this.submitClaim(order, { remaining: left });
            } else if (order.claimTx && free >= BigInt(order.claimAtoms)) {
                this.submitClaim(order);
            } else if (expired) {
                // Manifest keeps an expired order's funds locked until its owner cancels it, which
                // needs their signature: the app shows a Withdraw button (and notifies them).
                this.store.update(order.id, { status: 'expired', expiredAt: Date.now(), note: 'Expired: withdraw to get the funds back.' });
                log.info('keeper', 'order_expired', { order: order.id, wallet: short(order.wallet), market: short(order.market) });
                this.emit('expired', this.store.get(order.id));
            } else if (!order.missingSince) {
                // Gone from the book without enough proceeds: cancelled elsewhere, expired, or
                // partially filled then removed. The user can withdraw from the app.
                this.store.update(order.id, { missingSince: Date.now() });
            } else if (Date.now() - order.missingSince > 5 * 60 * 1000) {
                this.store.update(order.id, { status: 'closed', note: 'Left the book without filling completely; withdraw any balance from the market.' });
                log.warn('keeper', 'order_closed_unfilled', { order: order.id, wallet: short(order.wallet), market: short(order.market) });
                this.emit('closed', this.store.get(order.id));
            }
        }
    }

    /** Filled completely: its proceeds wait in the market until the owner withdraws them. */
    markFilled(order) {
        recordFill({ ledger: this.ledger, store: this.store, order, filledAtoms: order.baseAtoms });
        this.store.update(order.id, { status: 'unclaimed', filledAt: Date.now(), filledSlot: this.markets.slot });
        log.info('keeper', 'filled', { order: order.id, wallet: short(order.wallet), market: short(order.market) });
        this.emit('filled', this.store.get(order.id));
    }

    /** @param remaining base atoms still resting: the near-full payout, leaving them on the book */
    async submitClaim(order, { remaining = null } = {}) {
        if (this.inFlight.has(order.id)) return;
        this.inFlight.add(order.id);
        const near = remaining != null;
        const atoms = near ? order.nearClaimAtoms : order.claimAtoms;
        // It left the book with its proceeds in the seat: fully filled (whether or not the payout lands).
        recordFill({ ledger: this.ledger, store: this.store, order, filledAtoms: near ? BigInt(order.baseAtoms) - remaining : order.baseAtoms });
        this.store.update(order.id, { status: 'claiming' });
        try {
            const tx = Transaction.from(Buffer.from(near ? order.nearClaimTx : order.claimTx, 'base64'));
            tx.partialSign(this.keypair);
            const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
            const res = await connection.confirmTransaction({
                signature,
                nonceAccountPubkey: new PublicKey(order.nonce),
                nonceValue: tx.recentBlockhash,
                minContextSlot: order.placeSlot || 0,
            }, 'confirmed');
            if (res.value.err) throw new Error(JSON.stringify(res.value.err));
            // Landed, so the nonce was unused: no cancel can have gone through first.
            // A near-full payout leaves the remainder resting (worth under DUST_USD): its fills wait
            // in the seat, and the Account page offers to cancel it and withdraw.
            this.store.update(order.id, {
                status: 'claimed', claimSignature: signature, claimedAt: Date.now(),
                ...(near ? { claimedAtoms: atoms, remainderOnBook: true } : {}),
            });
            this.ledger?.add({
                key: `claim:${signature}`, wallet: order.wallet, kind: 'claim', sig: signature, market: order.market, orderId: order.id,
                moves: [{ mint: order.proceedsMint, atoms, dir: 'out' }],
            });
            log.info('keeper', 'claimed', { order: order.id, wallet: short(order.wallet), market: short(order.market), sig: signature, ...(near ? { near: true, remaining: remaining.toString() } : {}) });
            this.emit('claimed', this.store.get(order.id));
        } catch (err) {
            const attempts = (order.claimAttempts || 0) + 1;
            log.error('keeper', 'claim_failed', { order: order.id, wallet: short(order.wallet), attempt: attempts, msg: errorDetail(err) });
            // The user cancelled meanwhile (which voids the claim): keep that outcome.
            if (this.store.get(order.id)?.status !== 'claiming') return;
            this.store.update(order.id, {
                status: attempts >= MAX_CLAIM_ATTEMPTS ? 'claim_failed' : 'open',
                claimAttempts: attempts,
                error: err.message.slice(0, 300),
            });
            if (attempts >= MAX_CLAIM_ATTEMPTS) this.emit('claim_failed', this.store.get(order.id));
        } finally {
            this.inFlight.delete(order.id);
        }
    }
}
