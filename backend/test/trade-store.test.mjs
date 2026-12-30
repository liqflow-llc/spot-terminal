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

fs.rmSync(dataDir, { recursive: true });
process.exit(0);
