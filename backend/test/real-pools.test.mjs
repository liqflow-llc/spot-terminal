// The "Real trades" chart of markets without a collector: which pools, how they combine, the book.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'real-pools-'));
const { RealPools, pickSources, pickCollected, mergeBars, divideBars, cleanBars, SOL } = await import('../src/marketdata/realPools.js');
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const pool = (address, base, quote, volume, liquidity = 1000) => ({ address, base, quote, volume, liquidity });
const from = (pools) => async (mint) => pools.filter(p => p.base === mint || p.quote === mint);
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-9, `${m}: ${a} vs ${b}`);

// ---------- which pools ----------
const usdcPair = { baseMint: 'COIN', quoteMint: USDC };
assert.deepEqual(await pickSources(usdcPair, from([pool('sol', 'COIN', SOL, 9000), pool('usdc', 'COIN', USDC, 10), pool('odd', 'COIN', 'MEME', 99999)])),
    [{ pool: 'sol', currency: 'usd', direct: false }], 'a coin traded against SOL, quoted in USDC');
assert.deepEqual(await pickSources(usdcPair, from([pool('a', 'COIN', USDC, 50000), pool('b', USDC, 'COIN', 20000), pool('c', 'COIN', USDC, 19000), pool('sol', 'COIN', SOL, 9000)])),
    [{ pool: 'a', currency: 'token', direct: true }, { pool: 'b', currency: 'token', direct: true }], 'its own pools, when they trade more');
assert.deepEqual(await pickSources({ baseMint: 'LST1', quoteMint: 'LST2' }, from([pool('own', 'LST1', 'LST2', 5000), pool('l1', 'LST1', SOL, 90000), pool('l2', SOL, 'LST2', 80000)])),
    [{ pool: 'own', currency: 'token', direct: true }, { pool: 'l1', currency: 'token', direct: false, leg: 'l2', mid: SOL }], 'two coins that meet in SOL');
assert.deepEqual(await pickSources(usdcPair, from([pool('q', 'COIN', SOL, 5)])), [{ pool: 'q', currency: 'usd', direct: false }], 'a quiet pool beats none');
assert.deepEqual(await pickSources(usdcPair, from([])), [], 'no pools');

// ---------- pairs that barely move ----------
const lsts = from([pool('own', 'LST1', 'LST2', 5000), pool('l1', 'LST1', SOL, 90000), pool('l2', SOL, 'LST2', 80000)]);
const series = (p, token, scale = 1) => ({ pool: p, token, id: `${p}|${token}`, scale });
const nine = { baseDecimals: 9, quoteDecimals: 9 };
assert.deepEqual(await pickCollected({ baseMint: 'LST1', quoteMint: 'LST2', ...nine }, 'lst', lsts, 100),
    { direct: [series('own', 'LST1')], minTokens: 0.1, baseLeg: series('l1', 'LST1'), quoteLeg: series('l2', 'LST2') }, 'staked SOLs, also through SOL');
assert.deepEqual(await pickCollected({ baseMint: 'LST1', quoteMint: SOL, ...nine }, 'lst', lsts, 100), { direct: [series('l1', 'LST1')], minTokens: 0.1 }, 'one against SOL');
assert.deepEqual(await pickCollected({ baseMint: USDT, quoteMint: USDC, baseDecimals: 6, quoteDecimals: 6 }, 'same', from([pool('st', USDT, USDC, 5000), pool('x', USDT, SOL, 900000), pool('y', USDC, SOL, 900000)]), 1),
    { direct: [series('st', USDT)], minTokens: 10 }, 'stablecoins: never through SOL, which moves more than they do');
assert.deepEqual(await pickCollected({ baseMint: 'BTC1', quoteMint: 'BTC2', baseDecimals: 8, quoteDecimals: 8 }, 'same', from([pool('b1', 'BTC1', USDC, 5000), pool('b2', 'BTC2', USDC, 5000)]), 50000),
    { direct: [], minTokens: 0.0002, baseLeg: series('b1', 'BTC1', 0.01), quoteLeg: series('b2', 'BTC2', 0.01), legMaxAge: 0 }, 'no pool of their own: where they meet');

// ---------- combining ----------
const bar = (time, open, high, low, close, volume = 10) => ({ time: time * 1000, open, high, low, close, volume });
const merged = mergeBars([{ bars: [bar(0, 1, 1, 1, 1), bar(3600, 1, 2, 1, 1.5, 100)], full: false }, { bars: [bar(3600, 1.1, 1.6, 0.9, 1.4, 5), bar(7200, 1, 1, 1, 1)], full: true }]);
assert.deepEqual(merged, [bar(3600, 1, 2, 0.9, 1.5, 105), bar(7200, 1, 1, 1, 1)], 'widest range, busier pool\'s close, and nothing before a cut-off page');
const divided = divideBars([bar(0, 9, 9, 9, 2), bar(60, 9, 99, 1, 3), bar(120, 1, 1, 1, 1)], [bar(0, 1, 1, 1, 2), bar(60, 1, 50, 1, 2)]);
assert.deepEqual(divided, [bar(0, 1, 1, 1, 1), bar(60, 1, 1.5, 1, 1.5)], 'closes only');

assert.deepEqual(cleanBars([bar(0, 1, 200 / 199, 1, 200 / 199), bar(60, 200 / 199, 200 / 199, 0.99912345, 0.99912345)], 1),
    [bar(0, 1, 1, 1, 1), bar(60, 1, 1, 0.99912345, 0.99912345)], 'dust prices go, the next open with them');

// ---------- a chart ----------
const hour = Math.floor(Date.now() / 3600_000) * 3600;
let ask = 1.05, failing = null;
const make = (extra = {}) => new RealPools({
    poolsFor: from([pool('sol', 'COIN', SOL, 9000), pool('usdc', 'COIN', USDC, 2000)]),
    ohlcv: async (p, token, currency) => {
        if (p === failing) throw new Error('down');
        assert.equal(token, 'COIN');
        if (currency === 'usd') return [bar(hour - 7200, 1, 1.2, 1, 1.1, 1100), bar(hour - 3600, 1, 9, 1, 1, 0.0001), bar(hour, 1, 1.2, 1, 1.1, 1100)];
        return [bar(hour, 1, 1.08, 1, 1, 50)];
    },
    manifestMinutes: () => [[hour - 3600, 1.3, 1.3, 1.3, 7]],
    book: () => ({ bid: null, ask }), usdPrice: async () => 1, ...extra,
});
const s = { baseMint: 'COIN', quoteMint: USDC, baseDecimals: 6, quoteDecimals: 6 };
const chart = make();
const first = await chart.bars(s, '60', 0, hour + 3600);
assert.equal(first.length, 3);
near(first[0].volume, 1000, 'USD volume becomes tokens');
near(first[1].high, 1.3, 'a dust candle is dropped, a Manifest trade kept');
near(first[2].high, 1.2, 'the book was not noted yet');
// The ask was there the whole hour: the price through SOL can't pass it, a trade in the pair's own pool did.
for (let t = hour; t < hour + 3600; t += 300) chart.recordBooks(t * 1000);
near((await chart.bars(s, '60', 0, hour + 3600))[2].high, 1.08, 'held at the ask, but a real trade shows');
near((await chart.bars(s, '60', 0, hour + 3600))[0].high, 1.2, 'earlier hours are as they were');
chart.save();
near((await make().bars(s, '60', 0, hour + 3600))[2].high, 1.08, 'and after a restart');
// It was gone for a moment: nothing to hold the price.
ask = null; chart.recordBooks((hour + 1500) * 1000 + 5000); ask = 1.05;
near((await chart.bars(s, '60', 0, hour + 3600))[2].high, 1.2, 'an ask that went away holds nothing');
// First seen halfway through a row: unknown before that.
const late = make({ file: path.join(process.env.DATA_DIR, 'late.json') });
late.view(s, 1);
late.recordBooks((hour + 100) * 1000);
assert.deepEqual([...late.books.values()][0].rows.get(hour), [null, null]);
// A chart missing one of its pools would look complete.
failing = 'sol';
await assert.rejects(make().bars(s, '60', 0, hour + 3600), /down/);
await assert.rejects(make().bars(s, '7', 0, 1), /Unsupported/);
console.log('real pools: ok');
process.exit(0);
