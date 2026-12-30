// The "Real trades" chart for every market that isn't collected minute by minute (realChart.js does that
// for pairs that barely move, and says what the chart is for). GeckoTerminal's few calls a minute can't cover every market in the
// background, so the candles are fetched when somebody opens the chart, for the pools that matter:
//   - the pair's own pools, in the quote token, so no USD price is involved;
//   - the base token's busiest other pool when it trades more than those do (most coins trade against
//     SOL, whatever a market here is quoted in). Quoted in a USD stablecoin, that's the pool's own
//     USD price, taken at each trade. Otherwise it's divided by the quote token's price in the same
//     coin, closes only: two candles' highs needn't have happened together;
//   - the pair's Manifest trades.
// A price worked out through another coin stays inside the pair's Manifest bid and ask, as far as
// the book was noted: from the first time somebody opened the pair's chart.
import fs from 'fs';
import path from 'path';
import { config } from '../config.js';
import { insideBook, withoutDust } from './realChart.js';
import { RESOLUTIONS } from './tradeStore.js';
import { log } from '../log.js';

export const SOL = 'So11111111111111111111111111111111111111112';
const STABLES = new Set([
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
]);
const FILE = path.join(config.dataDir, 'real-books.json');
const MIN_POOL_USD = 1000;     // 24h volume of a pool worth a call
const SECOND_POOL_SHARE = 0.25; // a second pool is worth one if it trades this much of the first
const FULL_PAGE = 1000;
const DUST_USD = 1;            // a candle that traded less in all is dust
const MINUTE_DUST_USD = 10;    // and a minute, of a pair that barely moves
const LAST_WAIT_S = 300;       // the newest page is asked for on these boundaries, so requests share it
const BOOK_ROW_S = 300;
const BOOK_KEEP_S = 7 * 86400;
const MAX_BOOKS = 50;          // pairs whose book is noted, the last viewed
const SAVE_MS = 60_000;

const DECIMALS = { [SOL]: 9, EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 6, Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 6 };
const other = (pool, mint) => (pool.base === mint ? pool.quote : pool.quote === mint ? pool.base : null);
const byVolume = (a, b) => b.volume - a.volume;
const deepest = (pools) => pools.filter(p => p.liquidity > 0).sort((a, b) => b.liquidity - a.liquidity)[0];

/**
 * Which pools a pair's chart is made of: [{ pool, currency, direct, leg? }]. `poolsFor` (mint) =>
 * [{ address, base, quote, volume, liquidity }].
 */
export async function pickSources({ baseMint, quoteMint }, poolsFor) {
    const all = await poolsFor(baseMint);
    const own = all.filter(p => other(p, baseMint) === quoteMint).sort(byVolume);
    const stable = STABLES.has(quoteMint);
    // Through SOL or a stablecoin: another coin's own price would only add its errors.
    const rest = all.filter(p => { const m = other(p, baseMint); return m && m !== quoteMint && (m === SOL || STABLES.has(m)); }).sort(byVolume);
    const active = own.filter(p => p.volume >= MIN_POOL_USD);
    const direct = active.slice(0, 2).filter((p, i) => i === 0 || p.volume >= active[0].volume * SECOND_POOL_SHARE);
    const sources = direct.map(p => ({ pool: p.address, currency: 'token', direct: true }));

    const via = async (p) => {
        if (!p) return null;
        if (stable) return { pool: p.address, currency: 'usd', direct: false };
        const mid = other(p, baseMint);
        const leg = (await poolsFor(quoteMint)).filter(q => other(q, quoteMint) === mid && q.volume >= MIN_POOL_USD).sort(byVolume)[0];
        return leg ? { pool: p.address, currency: 'token', direct: false, leg: leg.address, mid } : null;
    };
    const directVolume = direct.reduce((sum, p) => sum + p.volume, 0);
    const busiest = rest[0]?.volume >= MIN_POOL_USD && rest[0].volume > directVolume ? await via(rest[0]) : null;
    if (busiest) sources.push(busiest);
    if (sources.length) return sources;
    // Nothing active: better a quiet chart than none.
    const quiet = deepest(own);
    if (quiet) return [{ pool: quiet.address, currency: 'token', direct: true }];
    const quietVia = await via(deepest(rest));
    return quietVia ? [quietVia] : [];
}

/**
 * What to collect minute by minute for a pair that barely moves (realChart.js), or null if it has no
 * such pools. `kind` is 'lst' (staked SOLs, or one against SOL) or 'same' (two versions of one asset).
 */
export async function pickCollected({ baseMint, quoteMint, baseDecimals, quoteDecimals }, kind, poolsFor, baseUsd) {
    if (!(baseUsd > 0)) return null;
    // DexScreener lists a token's 30 top pools: a pair's own may only be on the smaller token's list.
    const all = new Map([...await poolsFor(baseMint), ...await poolsFor(quoteMint)].map(p => [p.address, p]));
    const between = (a, b) => [...all.values()].filter(p => other(p, a) === b).sort(byVolume);
    const decimals = { ...DECIMALS, [baseMint]: baseDecimals, [quoteMint]: quoteDecimals };
    const series = (p, token) => ({ pool: p.address, token, id: `${p.address}|${token}`, scale: 10 ** (decimals[other(p, token)] - decimals[token]) });
    const own = between(baseMint, quoteMint);
    const active = own.filter(p => p.volume >= MIN_POOL_USD);
    const direct = (active.length ? active : own.slice(0, 1)).slice(0, 2).map(p => series(p, baseMint));
    const pair = { direct, minTokens: MINUTE_DUST_USD / baseUsd };
    const legs = (mid) => {
        const [b, q] = [between(baseMint, mid)[0], between(quoteMint, mid)[0]];
        return b?.volume >= MIN_POOL_USD && q?.volume >= MIN_POOL_USD ? { baseLeg: series(b, baseMint), quoteLeg: series(q, quoteMint) } : null;
    };
    // Two staked SOLs hardly move against SOL, so trades minutes apart still give a price.
    if (kind === 'lst') return { ...pair, ...(quoteMint === SOL || baseMint === SOL ? null : legs(SOL)) };
    // Others move against whatever they meet in: only if there's nothing else, and in the same minute.
    if (active.length) return pair;
    const through = [...STABLES, SOL].filter(m => m !== baseMint && m !== quoteMint).map(legs).find(Boolean);
    return through ? { ...pair, ...through, legMaxAge: 0 } : pair;
}

/**
 * One series from several: `parts` are [{ bars, full }], bars being { time: ms, open, high, low, close,
 * volume } oldest first. A part that filled its page may have more before it, so the result starts
 * where every such part does: the chart asks for what came before separately.
 */
export function mergeBars(parts) {
    const from = Math.max(0, ...parts.filter(p => p.full && p.bars.length).map(p => p.bars[0].time));
    const at = new Map();
    for (const { bars } of parts) {
        for (const b of bars) {
            if (b.time < from) continue;
            const m = at.get(b.time);
            if (!m) { at.set(b.time, { ...b, top: b.volume }); continue; }
            m.high = Math.max(m.high, b.high);
            m.low = Math.min(m.low, b.low);
            // Which pool traded first or last isn't known: open and close are the busier one's.
            if (b.volume > m.top) { m.open = b.open; m.close = b.close; m.top = b.volume; }
            m.volume += b.volume;
        }
    }
    return [...at.values()].sort((a, b) => a.time - b.time).map(({ top, ...b }) => b);
}

/** Bars of base in coin X divided by quote in coin X. Closes only, so a bar runs from the last close to this one. */
export function divideBars(base, quote) {
    const closes = new Map(quote.map(b => [b.time, b.close]));
    let last = null;
    const out = [];
    for (const b of base) {
        const q = closes.get(b.time);
        if (!(q > 0)) continue;
        const close = b.close / q;
        const open = last ?? close;
        out.push({ time: b.time, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: b.volume });
        last = close;
    }
    return out;
}

/** Bars without the prices dust trades set. A bar opens at the one before's close. */
export function cleanBars(bars, scale) {
    const out = [];
    for (const b of bars) {
        const real = withoutDust(b.high, b.low, b.close, scale);
        if (!real) continue;
        const [high, low, close] = real;
        const open = withoutDust(b.open, b.open, b.open, scale) ? b.open : out.at(-1)?.close ?? close;
        out.push({ ...b, open, high: Math.max(high, open), low: Math.min(low, open), close });
    }
    return out;
}

export class RealPools {
    /**
     * @param poolsFor (mint) => pools (AmmChart.poolsFor)
     * @param ohlcv (pool, token, currency, resolution, before) => bars (AmmChart.ohlcv, cached)
     * @param manifestMinutes, book: as for RealChart
     * @param usdPrice (mint) => Promise<number|null>
     */
    constructor({ poolsFor, ohlcv, manifestMinutes = () => [], book = () => ({ bid: null, ask: null }), usdPrice = async () => null, file = FILE }) {
        Object.assign(this, { poolsFor, ohlcv, manifestMinutes, book, usdPrice, file });
        this.books = new Map(); // "<base>|<quote>" -> { viewed, minBase, rows: Map(start -> [bid, ask]) }
        this.changed = false;
        this.load();
    }

    start(everyMs) {
        setInterval(() => this.recordBooks(), everyMs).unref();
        setInterval(() => this.save(), SAVE_MS).unref();
    }

    /** Candles priced in the quote token, oldest first. */
    async bars(s, resolution, from, to) {
        const [, , seconds] = RESOLUTIONS[resolution] || [];
        if (!seconds) throw new Error('Unsupported resolution');
        const usd = await this.usdPrice(s.baseMint).catch(() => null);
        const minBase = usd > 0 ? DUST_USD / usd : 0;
        this.view(s, minBase);
        const now = Date.now() / 1000;
        // TradingView pages back from its oldest bar; near the present, share one page between requests.
        const before = to > now - LAST_WAIT_S ? Math.ceil((now + 1) / LAST_WAIT_S) * LAST_WAIT_S : to;
        const sources = await pickSources(s, (mint) => this.poolsFor(mint));
        const results = await Promise.allSettled(sources.map(src => this.sourceBars(s, src, resolution, before, minBase, seconds)));
        // A chart missing a pool would look complete: say it failed. The next try has the others cached.
        const failed = results.find(r => r.status === 'rejected');
        if (failed) throw failed.reason;
        const parts = results.map(r => r.value);
        parts.push({ bars: this.manifestBars(s, seconds), full: false });
        return mergeBars(parts).filter(b => b.time < to * 1000);
    }

    async sourceBars(s, src, resolution, before, minBase, seconds) {
        const raw = await this.ohlcv(src.pool, s.baseMint, src.currency, resolution, before);
        const full = raw.length >= FULL_PAGE;
        // GeckoTerminal counts volume in what the token is priced in: make it the token's.
        let bars = raw.filter(b => b.close > 0).map(b => ({ ...b, volume: b.volume / b.close })).filter(b => b.volume >= minBase);
        const against = src.leg ? DECIMALS[src.mid] : s.quoteDecimals;
        if (src.currency === 'token') bars = cleanBars(bars, 10 ** (against - s.baseDecimals));
        if (src.leg) {
            const leg = await this.ohlcv(src.leg, s.quoteMint, 'token', resolution, before);
            bars = divideBars(bars, cleanBars(leg, 10 ** (against - s.quoteDecimals)));
        }
        if (!src.direct) bars = this.insideBooks(s, bars, seconds);
        return { bars, full };
    }

    manifestBars(s, seconds) {
        const at = new Map();
        for (const [t, high, low, close, volume] of [...this.manifestMinutes(s.baseMint, s.quoteMint)].sort((a, b) => a[0] - b[0])) {
            const time = Math.floor(t / seconds) * seconds * 1000;
            const b = at.get(time);
            if (!b) at.set(time, { time, open: close, high, low, close, volume });
            else Object.assign(b, { high: Math.max(b.high, high), low: Math.min(b.low, low), close, volume: b.volume + volume });
        }
        return [...at.values()];
    }

    // ---------- the pair's Manifest book ----------

    view(s, minBase) {
        const key = `${s.baseMint}|${s.quoteMint}`;
        const b = this.books.get(key) || { rows: new Map() };
        this.books.delete(key); // to the end: the last viewed are kept
        this.books.set(key, Object.assign(b, { viewed: Date.now(), minBase }));
        while (this.books.size > MAX_BOOKS) this.books.delete(this.books.keys().next().value);
    }

    /** Note each pair's best prices: a row keeps the worst they were, null if there was a time without. */
    recordBooks(now = Date.now()) {
        const start = Math.floor(now / 1000 / BOOK_ROW_S) * BOOK_ROW_S;
        for (const [key, b] of this.books) {
            const { bid, ask } = this.book(...key.split('|'), b.minBase);
            const had = b.rows.get(start);
            b.rows.set(start, had
                ? [had[0] === null || bid === null ? null : Math.min(had[0], bid), had[1] === null || ask === null ? null : Math.max(had[1], ask)]
                // Unknown before we looked: a row begun late (first view, restart) holds nothing back.
                : now / 1000 - start < 15 ? [bid, ask] : [null, null]);
            this.changed = true;
        }
    }

    /** `bars` held inside the book, where it was noted for the whole of a bar (so far, for the current one). */
    insideBooks(s, bars, seconds) {
        const rows = this.books.get(`${s.baseMint}|${s.quoteMint}`)?.rows;
        if (!rows?.size) return bars;
        const latest = Math.max(...rows.keys());
        return bars.map((b) => {
            const start = b.time / 1000;
            let bid = Infinity, ask = -Infinity;
            for (let t = Math.floor(start / BOOK_ROW_S) * BOOK_ROW_S; t < start + seconds && t <= latest; t += BOOK_ROW_S) {
                const row = rows.get(t);
                bid = row?.[0] == null ? null : bid === null ? null : Math.min(bid, row[0]);
                ask = row?.[1] == null ? null : ask === null ? null : Math.max(ask, row[1]);
                if (bid === null && ask === null) return b;
            }
            if (bid === Infinity) return b; // newer than any row
            const hold = (p) => insideBook(p, { bid, ask });
            return { ...b, open: hold(b.open), high: hold(b.high), low: hold(b.low), close: hold(b.close) };
        });
    }

    load() {
        try {
            for (const [key, b] of Object.entries(JSON.parse(fs.readFileSync(this.file, 'utf8')))) {
                this.books.set(key, { viewed: b.viewed, minBase: b.minBase, rows: new Map(b.rows.map(([t, bid, ask]) => [t, [bid, ask]])) });
            }
        } catch {
            // First run.
        }
    }

    save() {
        if (!this.changed) return;
        const cutoff = Date.now() / 1000 - BOOK_KEEP_S;
        const out = {};
        for (const [key, b] of this.books) {
            for (const t of b.rows.keys()) if (t < cutoff) b.rows.delete(t);
            out[key] = { viewed: b.viewed, minBase: b.minBase, rows: [...b.rows].map(([t, [bid, ask]]) => [t, bid, ask]) };
        }
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(out));
            fs.renameSync(`${this.file}.tmp`, this.file);
            this.changed = false;
        } catch (err) {
            log.warn('real-chart', 'books_save_failed', { msg: err.message });
        }
    }
}
