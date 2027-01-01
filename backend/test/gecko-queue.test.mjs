// The shared GeckoTerminal queue: charts go first, but background requests always get a turn.
import assert from 'node:assert/strict';
import { mock } from 'node:test';

mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
const ran = [];
globalThis.fetch = async (url) => { ran.push({ url, at: Date.now() }); return { ok: true, status: 200, json: async () => ({}) }; };
const { geckoFetch } = await import('../src/marketdata/gecko.js');
const start = Date.now();
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };
const pass = async (seconds, each = () => {}) => { for (let i = 0; i < seconds; i++) { each(i); mock.timers.tick(1000); await settle(); } };
const at = (name) => ran.filter(r => r.url === name).map(r => (r.at - start) / 1000);

// A chart, then a background request: it waits for a quiet minute.
geckoFetch('chart');
geckoFetch('history', { priority: 'low' });
await pass(50);
assert.deepEqual(at('history'), [], 'waits while a chart was just loaded');
await pass(15);
assert.equal(at('history').length, 1, 'runs after a quiet minute');

// A chart every 20 seconds, for good: background requests still run, a few minutes apart at most.
for (let i = 0; i < 5; i++) geckoFetch(`page${i}`, { priority: 'low' });
await pass(720, (i) => { if (i % 20 === 0) geckoFetch('chart'); });
const pages = ran.filter(r => r.url.startsWith('page'));
assert.equal(pages.length, 5, `all background requests ran (${pages.length})`);
for (let i = 1; i < pages.length; i++) assert.ok(pages[i].at - pages[i - 1].at >= 110_000, 'charts keep most of the budget');
assert.ok(at('chart').length >= 35, 'the charts all ran');

// Never closer together than the free limit allows.
for (let i = 1; i < ran.length; i++) assert.ok(ran[i].at - ran[i - 1].at >= 12_000, 'one call per 12s');

// HTTP 401 (public API >180-day OHLCV limit) resolves null rather than failing the chart.
globalThis.fetch = async (url) => { ran.push({ url, at: Date.now() }); return { ok: false, status: 401, json: async () => ({}) }; };
const p401 = geckoFetch('too-old');
await pass(15);
assert.equal(await p401, null, '401 resolves null');
console.log('gecko queue: ok');
process.exit(0);
