// Persistent record of orders placed through this app, their pre-signed claims, and the
// durable-nonce accounts we created for each wallet. A plain JSON file: small, and it must
// survive restarts because it holds the claims the keeper still has to submit.
import fs from 'fs';
import path from 'path';
import { config } from '../config.js';
import { quoteForBase } from '../venues/manifest/instructions.js';
import { log } from '../log.js';

const FILE = path.join(config.dataDir, 'orders.json');

// Order statuses: placing -> open -> unclaimed (filled; its proceeds wait in the market until the
// owner withdraws them) -> claimed (in the wallet). Also cancelled, expired, closed, failed,
// replacing. 'claiming' and 'claim_failed' only happen to orders placed when orders still came
// with a pre-signed automatic payout (`claimTx`, removed in December 2026).
export const ACTIVE_STATUSES = new Set(['open', 'claiming']);
// An expired order still holds its funds (and its payout account) until the owner withdraws it.
const NONCE_HOLDING = new Set([...ACTIVE_STATUSES, 'expired', 'replacing']);

export class OrderStore {
    constructor() {
        this.orders = new Map(); // id -> order
        this.nonces = new Map(); // nonce address -> { wallet, createdAt }
        this.load();
    }

    load() {
        try {
            const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
            for (const o of saved.orders || []) this.orders.set(o.id, o);
            for (const [k, v] of Object.entries(saved.nonces || {})) this.nonces.set(k, v);
            log.info('orders', 'store_loaded', { orders: this.orders.size, nonces: this.nonces.size });
        } catch {
            // First run.
        }
    }

    save() {
        fs.mkdirSync(config.dataDir, { recursive: true });
        const tmp = `${FILE}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ orders: [...this.orders.values()], nonces: Object.fromEntries(this.nonces) }, null, 1));
        fs.renameSync(tmp, FILE);
    }

    put(order) {
        order.updatedAt = Date.now();
        this.orders.set(order.id, order);
        this.save();
        this.onChange?.(order); // tells the wallet's open pages (server.js)
        return order;
    }

    update(id, patch) {
        const order = this.orders.get(id);
        if (!order) return null;
        return this.put(Object.assign(order, patch));
    }

    get(id) {
        return this.orders.get(id) || null;
    }

    forWallet(wallet) {
        return [...this.orders.values()].filter(o => o.wallet === wallet).sort((a, b) => b.createdAt - a.createdAt);
    }

    active() {
        return [...this.orders.values()].filter(o => ACTIVE_STATUSES.has(o.status));
    }

    /** Filled orders whose proceeds still wait in the market. */
    unclaimed() {
        return [...this.orders.values()].filter(o => o.status === 'unclaimed');
    }

    /** Orders replaced by an edit whose fills still wait in the market. */
    leftWaiting() {
        return [...this.orders.values()].filter(o => o.leftWaiting);
    }

    removeNonce(address) {
        this.nonces.delete(address);
        this.save();
    }

    noncesFor(wallet) {
        return [...this.nonces.entries()].filter(([, v]) => v.wallet === wallet).map(([k]) => k);
    }

    /** Nonce accounts currently backing a live claim. */
    noncesInUse(wallet) {
        return new Set(this.forWallet(wallet).filter(o => o.nonce && NONCE_HOLDING.has(o.status)).map(o => o.nonce));
    }
}

/** The orders this one replaced by being edited, newest first. (A failed edit replaced nothing.) */
export function earlierOrders(store, order) {
    const out = [];
    for (let o = order; o?.replaces && o.status !== 'failed';) {
        o = store.get(o.replaces);
        if (o) out.push(o);
    }
    return out;
}

/** What this order had filled before it was last edited, in base atoms. */
export const filledBeforeEdits = (store, order) => earlierOrders(store, order).reduce((sum, o) => sum + BigInt(o.filledAtoms || '0'), 0n);

/**
 * An order as its owner knows it. On the book every edit makes a new order; to them it's the same
 * one, so its size and fills include what it filled before being edited, and it keeps its first time.
 */
export function orderTotals(store, order) {
    const tokens = (atoms) => Number(atoms) / 10 ** order.baseDecimals;
    const earlier = earlierOrders(store, order);
    const before = filledBeforeEdits(store, order);
    const out = { size: tokens(BigInt(order.baseAtoms) + before), createdAt: earlier.at(-1)?.createdAt ?? order.createdAt };
    if (before > 0n) {
        out.filledBefore = tokens(before);
        out.earlierFills = earlier.filter(o => BigInt(o.filledAtoms || '0') > 0n).map(o => ({ price: o.price, size: tokens(o.filledAtoms) }));
    }
    // How much a finished order filled. While it rests, the live book says so.
    const filled = BigInt(order.filledAtoms || '0') + before;
    if (filled > 0n && order.status !== 'open' && order.status !== 'expired') out.filled = tokens(filled);
    return out;
}

/**
 * Proceeds already sitting in a market seat that this wallet's older orders' pre-signed payouts
 * count on (partial fills of resting orders, full fills awaiting their claim), in atoms.
 */
export function claimReservations(store, wallet, marketAddress, market, excludeOrderId) {
    const remaining = new Map([...market.bids(), ...market.asks()].map(o => [o.sequenceNumber.toString(), BigInt(o.numBaseAtoms.toString())]));
    const out = { base: 0n, quote: 0n };
    const excluded = excludeOrderId instanceof Set ? excludeOrderId : new Set([excludeOrderId]);
    for (const o of store.active()) {
        if (!o.claimTx || o.wallet !== wallet || o.market !== marketAddress || excluded.has(o.id)) continue;
        const total = BigInt(o.baseAtoms);
        const left = o.sequenceNumber && remaining.has(o.sequenceNumber) ? remaining.get(o.sequenceNumber) : 0n;
        const filled = total > left ? total - left : 0n;
        if (filled === 0n) continue;
        if (o.isBid) out.base += filled;
        else out.quote += left === 0n ? BigInt(o.claimAtoms) : quoteForBase(o.mantissa, o.exponent, filled, false);
    }
    return out;
}

/** What `atoms` base atoms of an order's fills are worth in the token it receives, in atoms. */
const proceedsFor = (order, atoms) => (order.isBid ? atoms : quoteForBase(order.mantissa, order.exponent, atoms, false));

/**
 * Proceeds in a market seat that belong to the wallet's orders without a pre-signed payout:
 * filled, and not collected by the owner yet, in atoms.
 */
export function waitingProceeds(store, wallet, marketAddress, market, excludeOrderId = null) {
    const left = new Map([...market.bids(), ...market.asks()].map(o => [o.sequenceNumber.toString(), BigInt(o.numBaseAtoms.toString())]));
    const out = { base: 0n, quote: 0n };
    for (const o of store.forWallet(wallet)) {
        if (o.claimTx || o.market !== marketAddress || o.id === excludeOrderId) continue;
        if (!['open', 'replacing', 'unclaimed'].includes(o.status) && !o.leftWaiting) continue;
        // Off the book but not judged yet: only count what was seen filling.
        const filled = o.status === 'unclaimed' ? BigInt(o.baseAtoms)
            : left.has(o.sequenceNumber) ? BigInt(o.baseAtoms) - left.get(o.sequenceNumber) : BigInt(o.filledAtoms || '0');
        const waiting = filled - BigInt(o.collectedAtoms || '0');
        if (waiting <= 0n) continue;
        if (o.isBid) out.base += waiting; else out.quote += proceedsFor(o, waiting);
    }
    return out;
}

/**
 * The least the seat must hold for an order that left the book to have filled (rather than been
 * cancelled somewhere else): its uncollected proceeds, less what rounding can take off each fill.
 */
export function fullFillProceeds(order) {
    const expected = proceedsFor(order, BigInt(order.baseAtoms) - BigInt(order.collectedAtoms || '0'));
    const slack = expected / 1000n + 10n;
    return expected > slack ? expected - slack : 1n;
}
