// Unit test for the keeper's judgement: when an order counts as filled, and, for orders placed with
// a pre-signed payout (before December 2026), when it sends which payout.
// The on-chain side is covered by test/localnet-e2e.mjs.
//   cd backend && node test/near-claim.test.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import assert from 'assert/strict';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-near-'));
process.env.RPC_URL = process.env.RPC_URL || 'http://127.0.0.1:8899';
const { Keypair } = await import('@solana/web3.js');
const { OrderStore } = await import('../src/orders/orderStore.js');
const { Keeper } = await import('../src/orders/keeper.js');
const { orderEconomics, encodePrice } = await import('../src/venues/manifest/instructions.js');

// ---------- payout amounts ----------
// A buy pays out base: everything but the allowance. A sell pays out quote for the base that sold.
const enc = encodePrice(2.5, 6, 6);
const fullSell = orderEconomics({ isBid: false, baseAtoms: 10_000_000n, mantissa: enc.mantissa, exponent: enc.exponent }).claimAtoms;
const nearSell = orderEconomics({ isBid: false, baseAtoms: 9_000_000n, mantissa: enc.mantissa, exponent: enc.exponent }).claimAtoms;
assert.equal(fullSell, 25_000_000n - 10n);
assert.equal(nearSell, 22_500_000n - 10n, 'sell 10, allowance 1: paid for 9');

// ---------- the keeper's choice ----------
const wallet = Keypair.generate().publicKey;
const MARKET = Keypair.generate().publicKey.toBase58();
let resting = [];      // [{ sequenceNumber, numBaseAtoms }]
let seatBase = 0n;
const market = {
    bids: () => resting.map(o => ({ sequenceNumber: BigInt(o.seq), numBaseAtoms: o.left })),
    asks: () => [],
    hasSeat: (pk) => pk.equals(wallet),
    getWithdrawableBalanceAtoms: (_pk, isBase) => (isBase ? seatBase : 0n),
};
const markets = { get: () => market, slot: 1000, on() {}, subscribe: () => () => {} };
const store = new OrderStore();
const keeper = new Keeper({ markets, store, keypair: Keypair.generate() });
const sent = [];
keeper.submitClaim = (order, opts = {}) => sent.push({ id: order.id, near: opts.remaining != null, remaining: opts.remaining });

const order = (id, extra = {}) => store.put({
    id, wallet: wallet.toBase58(), market: MARKET, status: 'open', isBid: true, proceedsIsBase: true, side: 'buy',
    baseAtoms: '100000000', claimAtoms: '100000000', mantissa: 1, exponent: 0, sequenceNumber: id.slice(-1), placeSlot: 1, nonce: `n-${id}`,
    claimTx: 'x', ...extra,
});
const check = () => { sent.length = 0; keeper.checkMarket(MARKET); return [...sent]; };
const NEAR = { nearClaimTx: 'y', dustBaseAtoms: '1000000', nearClaimAtoms: '99000000' };

order('order-1', NEAR);
resting = [{ seq: '1', left: 40_000_000n }]; seatBase = 60_000_000n;
assert.deepEqual(check(), [], '40% left: keep waiting');

resting = [{ seq: '1', left: 500_000n }]; seatBase = 99_500_000n;
assert.deepEqual(check(), [{ id: 'order-1', near: true, remaining: 500_000n }], '0.5 left (allowance 1): near-full payout');

resting = [{ seq: '1', left: 1_000_000n }]; seatBase = 98_000_000n;
assert.deepEqual(check(), [], 'exactly at the allowance, but the seat holds less than the near payout: wait');

resting = []; seatBase = 100_000_000n;
assert.deepEqual(check(), [{ id: 'order-1', near: false, remaining: undefined }], 'filled completely: the full payout');

store.update('order-1', { status: 'claimed' });
order('order-2'); // placed before near-full payouts existed
resting = [{ seq: '2', left: 42n }]; seatBase = 99_999_958n;
assert.deepEqual(check(), [], 'no near payout signed: wait (the app offers Collect)');

// ---------- orders without a payout ----------
store.update('order-2', { status: 'cancelled' });
const plain = (id, extra = {}) => order(id, { claimTx: undefined, claimAtoms: undefined, nonce: undefined, ...extra });
const status = (id) => { check(); return store.get(id).status; };
const events = [];
for (const e of ['filled', 'almostFilled']) keeper.on(e, (o) => events.push(`${e}:${o.id}`));

plain('plain-3');
resting = [{ seq: '3', left: 40_000_000n }]; seatBase = 60_000_000n;
assert.equal(status('plain-3'), 'open', '40% left');
resting = [{ seq: '3', left: 100n }]; seatBase = 99_999_900n;
assert.equal(status('plain-3'), 'open', 'a sliver left: still on the book');
check();
assert.deepEqual(events, ['almostFilled:plain-3'], 'told once');
resting = []; seatBase = 100_000_000n;
assert.equal(status('plain-3'), 'unclaimed', 'filled: waits for its owner');
assert.equal(store.get('plain-3').filledAtoms, '100000000');
assert.deepEqual(sent, [], 'nothing is ever sent for it');
assert.equal(events.at(-1), 'filled:plain-3');

plain('plain-4');
resting = []; seatBase = 100_000_000n; // all of it is plain-3's
assert.equal(status('plain-4'), 'open', 'another order\'s waiting proceeds are not its fill');
assert.ok(store.get('plain-4').missingSince);
seatBase = 200_000_000n;
assert.equal(status('plain-4'), 'unclaimed');

store.update('plain-3', { status: 'claimed' }); store.update('plain-4', { status: 'claimed' });
plain('plain-5', { collectedAtoms: '60000000', filledAtoms: '60000000' }); // 60% was withdrawn while it was open
resting = []; seatBase = 0n;
assert.equal(status('plain-5'), 'open', 'cancelled elsewhere after a partial withdrawal: not a fill');
seatBase = 40_000_000n;
assert.equal(status('plain-5'), 'unclaimed', 'the remaining 40% arrived: filled');

console.log('near-claim tests passed');
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
process.exit(0);
