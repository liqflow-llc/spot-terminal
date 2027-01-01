// All-DEX chart: Jupiter empty scrollback does not fall through to GeckoTerminal, and OHLCV
// requests past GeckoTerminal's ~180-day public window short-circuit to [].
// Run: node test/amm-chart.test.mjs
import assert from 'assert/strict';

const calls = [];
const now = Math.floor(Date.now() / 1000);
const day = 86400;
globalThis.fetch = async (url) => {
    calls.push(url);
    if (url.startsWith('https://datapi.jup.ag/v2/charts/')) {
        const toMs = Number(new URL(url).searchParams.get('to'));
        // Token only exists for the last 225 days.
        const oldest = (now - 225 * day) * 1000;
        const candles = toMs <= oldest ? [] : [{ time: Math.floor(now / day) * day - day, open: 0.001, high: 0.0012, low: 0.0009, close: 0.0011, volume: 100 }];
        return { ok: true, status: 200, json: async () => ({ candles }) };
    }
    throw new Error(`unexpected external fetch: ${url}`);
};

const { AmmChart } = await import('../src/marketdata/ammChart.js');
const chart = new AmmChart({
    summary: async (m) => (m === 'KINS' ? { address: 'KINS', baseMint: 'base', quoteMint: 'quote' } : null),
});

// First page returns Jupiter candles.
const page1 = await chart.bars('KINS', '1D', now - 300 * day, now, 300);
assert.equal(page1.source.via, 'jupiter');
assert.equal(page1.bars.length, 1);

// Paging back before token launch returns [] on Jupiter without calling DexScreener or GeckoTerminal.
const page2 = await chart.bars('KINS', '1D', now - 500 * day, now - 230 * day, 300);
assert.equal(page2.source.via, 'jupiter');
assert.deepEqual(page2.bars, []);
assert.equal(calls.filter(u => !u.startsWith('https://datapi.jup.ag/')).length, 0, 'never fell through to DexScreener/GeckoTerminal');

// GeckoTerminal OHLCV past 186 days short-circuits to [] without making any network call.
const oldBars = await chart.ohlcv('somePool', 'base', 'usd', '1D', now - 200 * day);
assert.deepEqual(oldBars, []);
assert.equal(calls.filter(u => u.includes('geckoterminal')).length, 0, 'no GeckoTerminal call beyond 186d');

console.log('amm chart: ok');
process.exit(0);
