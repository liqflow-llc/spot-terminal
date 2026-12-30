// Unit test for the real-trades chart: dust, stale opens, the price through SOL, bars, and
// collecting history without gaps or endless requests.
//   cd backend && node test/real-chart.test.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import assert from 'assert/strict';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-real-'));
process.env.RPC_URL = process.env.RPC_URL || 'http://127.0.0.1:8899';
const { RealChart, isDustPrice, insideBook, cleanMinutes, combineMinutes, toBars } = await import('../src/marketdata/realChart.js');
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} != ${b}`);

// ---------- dust and stale opens ----------
assert.deepEqual(cleanMinutes([[60, 1, 1, 0.9, 0.9, 0.001]], 0.8), [], 'dust is dropped');
// The open (0.92) is the last bar's dust price: neither it nor the low that equals it is a trade.
assert.deepEqual(cleanMinutes([[60, 0.92, 0.93, 0.92, 0.93, 5]], 0.8), [[60, 0.93, 0.93, 0.93, 5 / 0.93]]);
assert.deepEqual(cleanMinutes([[60, 0.93, 0.935, 0.91, 0.93, 5]], 0.8), [[60, 0.935, 0.91, 0.93, 5 / 0.93]], 'real wicks stay');

// ---------- the price through SOL ----------
const leg = (t, price, v = 10) => [t, price, price, price, v];
let m = combineMinutes({ baseLeg: [leg(600, 1.2276)], quoteLeg: [leg(540, 1.32), leg(660, 1.5)] });
near(m.get(600).close, 1.2276 / 1.32, 'uses the last quote-token trade before it, never a later one');
m = combineMinutes({ baseLeg: [leg(6000, 1.2276)], quoteLeg: [leg(540, 1.32)] });
assert.equal(m.size, 0, 'a quote-token price too old to compare gives no point');
// A direct trade above the implied price is the minute's high; the close leans to the bigger trade.
m = combineMinutes({ direct: [[600, 0.931, 0.931, 0.931, 30]], baseLeg: [leg(600, 1.2276, 10)], quoteLeg: [leg(600, 1.32)] });
near(m.get(600).high, 0.931, 'high');
near(m.get(600).low, 0.93, 'low');
near(m.get(600).close, 0.93075, 'close');
near(m.get(600).volume, 40, 'volume');

// ---------- the price through SOL stays inside the Manifest book ----------
const high = { baseLeg: [leg(600, 1.32 * 0.935)], quoteLeg: [leg(600, 1.32)] };
near(combineMinutes(high).get(600).high, 0.935, 'no order: the price as it is');
near(combineMinutes({ ...high, book: [[600, null, 0.931]] }).get(600).high, 0.931, 'never above an ask that was there all minute');
near(combineMinutes({ ...high, book: [[600, null, null]] }).get(600).high, 0.935, 'an ask that went away holds nothing');
near(combineMinutes({ ...high, book: [[600, 0.94, null]] }).get(600).low, 0.94, 'never below a bid');
near(combineMinutes({ ...high, direct: [[600, 0.933, 0.933, 0.933, 5]], book: [[600, null, 0.931]] }).get(600).high, 0.933, 'a trade in another pool did happen');
assert.equal(insideBook(0.93, { bid: null, ask: 0.931 }), 0.93);

// ---------- dust inside a busy minute ----------
for (const [n, d] of [[200, 199], [100, 99], [205, 207], [374, 373], [4999, 5003]]) assert.ok(isDustPrice(n / d), `${n}/${d}`);
assert.ok(isDustPrice(3 / 201 * 1000, 0.001), 'tokens with different decimals');
for (const p of [0.93018, 1.3184, 0.5, 1, 0.93014159265359, 1.31841866140316, 0.9991605837, 48785.9711232]) assert.ok(!isDustPrice(p), `${p}`);
assert.deepEqual(cleanMinutes([[60, 0.999169, 200 / 199, 0.99916012, 200 / 199, 53640], [120, 1, 100 / 99, 100 / 99, 100 / 99, 50]], 10),
    [[60, 0.99916012, 0.99916012, 0.99916012, 53640 * 199 / 200]], 'what real trades set is kept');

near(cleanMinutes([[60, 2.0000123, 2.0000123, 2.0000123, 2.0000123, 20.000123]], 1)[0][4], 10, 'volume in the token, not in what it is priced in');

// ---------- bars ----------
const bars = toBars(new Map([[3660, { high: 3, low: 2, close: 2.5, volume: 1 }], [3600, { high: 2, low: 1, close: 1.5, volume: 1 }], [7200, { high: 9, low: 9, close: 9, volume: 1 }]]), 3600);
assert.deepEqual(bars, [
    { time: 3600_000, open: 1.5, high: 3, low: 1, close: 2.5, volume: 2 },
    { time: 7200_000, open: 9, high: 9, low: 9, close: 9, volume: 1 },
]);

// ---------- collecting ----------
const BASE = 'jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v', QUOTE = 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn';
const now = Math.floor(Date.now() / 60000) * 60;
const start = now - 5 * 86400; // every pool began trading 5 days ago, once every 2 minutes
let calls = 0;
const fetchPage = async (url) => {
    calls++;
    const before = Number(/before_timestamp=(\d+)/.exec(url)[1]);
    const list = [];
    for (let t = Math.min(now, Math.floor((before - 1) / 120) * 120); t >= start && list.length < 1000; t -= 120) list.push([t, 1, 1, 1, 1, 5]);
    return { data: { attributes: { ohlcv_list: list } } };
};
const summary = async (id) => (id === 'other' ? { baseMint: QUOTE, quoteMint: BASE } : { baseMint: BASE, quoteMint: QUOTE, baseDecimals: 9, quoteDecimals: 9 });
const file = path.join(process.env.DATA_DIR, 'real.json');
const make = (extra = {}) => new RealChart({ summary, fetchPage, file, jupiter: async () => { throw new Error('down'); }, ...extra });
const chart = make();
for (let i = 0; i < 10; i++) await chart.tick();
const done = calls;
assert.ok(done <= 4 * 6, `history stops at the pools' beginning (${done} calls)`);
const daily = await chart.bars('m', '1D', start - 86400, now + 60);
assert.ok(daily.length >= 5, 'five days of history');
await chart.tick();
assert.equal(calls, done, 'nothing left to fetch until the next refresh');

// A restart after 3 days away: the gap is filled, not just its newest page.
const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
for (const s of Object.values(saved).filter(s => s.rows)) { s.to = now - 3 * 86400; s.rows = s.rows.filter(r => r[0] <= s.to); }
fs.writeFileSync(file, JSON.stringify(saved));
const again = make();
await again.tick();
const hourly = await again.bars('m', '60', now - 4 * 86400, now + 60);
assert.ok(hourly.length >= 95, `no hours missing (${hourly.length})`);

// Our own Manifest trades count as direct trades.
const own = make({ manifestMinutes: () => [[now, 1.01, 1.01, 1.01, 0.1]] });
near((await own.bars('m', '1', now, now + 60)).at(-1).high, 1.01, 'a Manifest fill sets the high');
const elsewhere = make({ pools: { books: new Map(), bars: async (market, resolution) => [{ time: 5000, resolution }] }, mid: async () => 1.2, book: () => ({ bid: null, ask: 1.1 }) });
assert.deepEqual(await elsewhere.bars('other', '60', 0, now), [{ time: 5000, resolution: '60' }], 'a pair not collected here comes from its pools');
assert.equal(await elsewhere.livePrice('other'), 1.1, 'and its live price is held at the ask too');
assert.equal(await own.livePrice('m'), null, 'no live price when Jupiter is down');
const quoting = make({ jupiter: async (p) => (p.includes(`inputMint=${QUOTE}`) ? { inAmount: '10000000000', outAmount: '10750000000' } : { inAmount: '10750000000', outAmount: '9998000000' }) });
near(await quoting.livePrice('m'), Math.sqrt((10 / 10.75) * (9.998 / 10.75)), 'the middle of buying and selling');

// Jupiter quoting past an ask on the book: the live price never passes it.
const past = make({ book: () => ({ bid: null, ask: 0.929 }), jupiter: async (p) => (p.includes(`inputMint=${QUOTE}`) ? { inAmount: '10000000000', outAmount: '10750000000' } : { inAmount: '10750000000', outAmount: '9998000000' }) });
near(await past.livePrice('m'), 0.929, 'live price held at the ask');

// An order there all minute holds the price; once it's gone, that minute isn't held.
let ask = 0.931;
const booked = make({ book: () => ({ bid: null, ask }) });
const [key, pair] = [`${BASE}|${QUOTE}`, { minTokens: 0.8 }];
const row = (t) => booked.series.get(`book|${key}`).rows.get(t);
booked.recordBook(key, pair, now * 1000);
ask = 0.932;
booked.recordBook(key, pair, now * 1000 + 5000);
assert.deepEqual(row(now), [now, null, 0.932], 'a moved order: the higher of its prices');
ask = null;
booked.recordBook(key, pair, now * 1000 + 10000);
ask = 0.931;
booked.recordBook(key, pair, now * 1000 + 15000);
assert.deepEqual(row(now), [now, null, null], 'gone for part of the minute');

// A pair collected once its chart is opened: first candles at once, dust dropped, kept after a restart.
const openFile = path.join(process.env.DATA_DIR, 'opened.json');
const asked = [];
const open = (extra = {}) => new RealChart({
    summary, file: openFile, jupiter: async () => { throw new Error('down'); }, mid: async () => 0.5,
    collect: async (s) => (s.baseMint === QUOTE ? { direct: [{ pool: 'P', token: QUOTE, id: `P|${QUOTE}` }], minTokens: 10 } : null),
    fetchPage: async (url, { priority }) => {
        asked.push(priority);
        const before = Number(/before_timestamp=(\d+)/.exec(url)[1]);
        return { data: { attributes: { ohlcv_list: [[now - 120, 1, 1, 1, 1, 50], [now - 60, 1, 9, 1, 9, 0.001]].filter(r => r[0] < before) } } };
    },
    ...extra,
});
const opened = open();
const [a1, a2] = await Promise.all([opened.bars('other', '1', now - 3600, now + 60), opened.bars('other', '5', now - 3600, now + 60)]);
assert.equal(Math.max(...a1.map(b => b.high)), 1, 'dust is dropped');
assert.ok(a2.length === 1 && asked.length === 1 && asked[0] === 'high', 'two requests share one fetch, ahead of background work');
await opened.tick();
assert.equal(await opened.livePrice('other'), 0.5);
opened.recordBook(`${QUOTE}|${BASE}`, { minTokens: 10 });
opened.saveNotes();
const reopened = open({ collect: async () => { throw new Error('already known'); } });
assert.equal((await reopened.bars('other', '1', now - 3600, now + 60)).length, 1, 'still there after a restart');
assert.ok(reopened.series.has(`book|${QUOTE}|${BASE}`), 'with its book');

// Candles saved before format 2 had their volume in the other token.
const oldFile = path.join(process.env.DATA_DIR, 'old.json');
fs.writeFileSync(oldFile, JSON.stringify({ P: { from: 1, to: 60, rows: [[60, 2, 2, 2, 20]] }, 'manifest|x': { from: null, to: 0, rows: [[60, 2, 2, 2, 20]] } }));
const migrated = new RealChart({ summary, file: oldFile });
assert.deepEqual([migrated.series.get('P').rows.get(60)[4], migrated.series.get('manifest|x').rows.get(60)[4]], [10, 20]);

console.log('real chart: ok');
process.exit(0);
