// The trades list: kept across a restart, and filled in from GeckoTerminal for the time before our
// own record begins, without showing a trade twice. Run: node test/trade-store.test.mjs
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-store-'));
process.env.DATA_DIR = dataDir;
process.env.RPC_URL = 'http://127.0.0.1:1'; // never used
const { TradeStore } = await import('../src/marketdata/tradeStore.js');

const [M, BASE, QUOTE] = ['market', 'base', 'quote'];
const markets = { summary: (m) => (m === M ? { address: M, baseMint: BASE, quoteMint: QUOTE } : null) };
const now = Date.now(), MIN = 60_000;
const row = (ago, from, to, buy, id) => ({ attributes: {
    block_timestamp: new Date(now - ago).toISOString(), tx_hash: id, from_token_amount: String(from), to_token_amount: String(to),
    from_token_address: buy ? QUOTE : BASE, to_token_address: buy ? BASE : QUOTE,
} });
let requests = 0, answer = null;
globalThis.fetch = async () => { requests++; return { ok: !!answer, status: answer ? 200 : 500, json: async () => ({ data: answer }) }; };

// Our own record begins 10 minutes ago.
const store = new TradeStore(markets, () => 0.5);
store.addTrade(M, { price: 0.93, size: 10, quote: 9.3, side: 'buy' }, now - 10 * MIN);
answer = [
    row(5 * MIN, 9.3, 10, true, 'later'),             // after our record began: we have it
    row(10 * MIN + 40_000, 9.3, 10, true, 'same'),    // the trade we noticed 40s later
    row(30 * MIN, 1.86, 2, true, 'bought'),
    row(60 * MIN, 4, 3.6, false, 'sold'),
    row(70 * MIN, 0.1, 0.11, true, 'dust'),
    { attributes: { ...row(80 * MIN, 5, 5, true, 'x').attributes, from_token_address: 'other' } },
];
let sent = null;
store.on('backfill', (m, older) => { sent = older; });
await Promise.all([store.backfill(M), store.backfill(M), store.backfill('unknown')]);
await store.backfill(M);
assert.equal(requests, 1, 'asked once');
const list = store.recentTrades(M);
assert.deepEqual(list.map(t => t.signature || 'own'), ['own', 'bought', 'sold']);
assert.deepEqual(sent.map(t => t.signature), ['bought', 'sold']);
assert.deepEqual([list[1].side, list[1].size, +list[1].price.toFixed(6)], ['buy', 2, 0.93]);
assert.deepEqual([list[2].side, list[2].size, +list[2].price.toFixed(6)], ['sell', 4, 0.9]);
assert.equal(store.stats(M).last, 0.93, 'the last price is still our own newest trade');
console.log('✔ earlier trades are added once, the right way round, without dust or doubles');

store.save();
const again = new TradeStore(markets, () => 0.5);
assert.deepEqual(again.recentTrades(M), list);
assert.equal(again.stats(M).last, 0.93);
console.log('✔ a restart keeps the list');

// Separate trade vs candle floors, ledger reconciliation (no duplicates for exact, multi-trade,
// or shared fills), and live own-fill recording.
{
    const m2 = 'kins';
    const mkts = {
        summary: (m) => (m === m2 ? { address: m2, baseMint: BASE, quoteMint: QUOTE, baseDecimals: 6, quoteDecimals: 6 } : null),
    };
    const s2 = new TradeStore(mkts, () => 0.01, () => 0.5);
    const t0 = now - 30 * MIN;
    // Existing trades: two trades summing to 10 at t0, plus a shared trade of 20 at t0 + 1m.
    s2.addTrade(m2, { price: 0.00038, size: 4_000, quote: 1.52, side: 'buy' }, t0);
    s2.addTrade(m2, { price: 0.00038, size: 6_000, quote: 2.28, side: 'buy' }, t0 + 1000);
    s2.addTrade(m2, { price: 0.00038, size: 20_000, quote: 7.6, side: 'buy' }, t0 + MIN);
    // A small ($0.42) fill shows in Market trades, does not add a candle or override last.
    s2.addTrade(m2, { price: 0.00010, size: 4_200, quote: 0.42, side: 'buy' }, t0 + 2 * MIN);
    assert.equal(s2.recentTrades(m2).length, 4);
    assert.equal(s2.stats(m2).last, 0.00038, 'sub-candle-floor trade does not override last');

    const fill = (at, price, size, extra = {}) => ({
        kind: 'fill', market: m2, at,
        trade: { side: 'sell', baseMint: BASE, quoteMint: QUOTE, baseAtoms: String(Math.round(size * 1e6)), quoteAtoms: String(Math.round(size * price * 1e6)), price, ...extra },
    });
    const added = s2.importLedgerFills([
        fill(t0 + 4000, 0.00038, 10_000),            // covered by the 4k + 6k trades
        fill(t0 + MIN + 2000, 0.00038, 12_000),      // covered by the 20k shared trade
        fill(t0 + 5 * MIN, 0.00035, 100_000),        // missing: must be imported ($35)
        fill(t0 + 6 * MIN, 0.00035, 1_200),          // missing small fill ($0.42 >= $0.01): imported to trades only
        fill(t0 + 7 * MIN, 0.00035, 10),             // sub-cent dust ($0.0035 < $0.01): skipped
    ]);
    assert.equal(added, 2);
    assert.equal(s2.recentTrades(m2).length, 6);
    assert.equal(s2.stats(m2).last, 0.00035);
    // Re-importing the same ledger entries adds nothing.
    assert.equal(s2.importLedgerFills([
        fill(t0 + 5 * MIN, 0.00035, 100_000),
        fill(t0 + 6 * MIN, 0.00035, 1_200),
    ]), 0);
    // Live own-fill fallback: adds when unseen, skips when already inferred.
    s2.recordOwnFill(fill(t0 + 5 * MIN + 1000, 0.00035, 100_000));
    assert.equal(s2.recentTrades(m2).length, 6);
    s2.recordOwnFill(fill(t0 + 10 * MIN, 0.00035, 50_000));
    assert.equal(s2.recentTrades(m2).length, 7);
    console.log('✔ ledger reconciliation imports missing fills without duplicating existing or shared ones');
}

fs.rmSync(dataDir, { recursive: true });
process.exit(0);
