// The "Real trades" chart: what a pair actually traded at, however the trade was routed. This is the
// minute-by-minute collector, for pairs that barely move (two staked SOLs, two stablecoins, two
// versions of one asset), where a single dust trade would set an hour's high: always for the pairs in
// PAIRS below, for others once somebody opens their chart. Every other pair's chart is put together
// from its busiest pools' candles when it's opened (realPools.js).
//
// The all-DEX chart divides two USD prices that Jupiter updates at different moments, so on a pair
// that barely moves (two liquid staking tokens) most of its swings never traded: SOL moved between
// the two updates. The pair's own pools are accurate but miss most of the flow, because someone
// buying JupSOL usually starts from SOL or USDC and passes through JitoSOL. So this chart combines,
// minute by minute:
//   - trades in the pair's own pools, and on its Manifest markets;
//   - the price implied by the two SOL legs: the base token's SOL pool divided by the quote token's.
//     Below it, SOL -> quote -> your order is the cheapest way to buy the base token.
// The implied price is worked out, not traded, so it stays inside the pair's Manifest book: while an
// order offers the base token at a price, nobody coming through SOL has to pay more than that. (A trade in
// another pool above that order did happen, and is shown.)
// No USD price is involved. Dust is dropped: a trade of a fraction of a cent rounds to a price
// nobody could trade size at, and produced every false spike seen in the implied price.
//
// Pool trades come from GeckoTerminal's 1-minute candles, collected in the background (its free API
// allows about 5 calls a minute) and kept in data/real-chart.json; the live bar moves with the
// middle of Jupiter's buy and sell quotes for a real size.
import fs from 'fs';
import path from 'path';
import { config } from '../config.js';
import { geckoFetch } from './gecko.js';
import { RESOLUTIONS } from './tradeStore.js';
import { log } from '../log.js';

const GT = 'https://api.geckoterminal.com/api/v2/networks/solana/pools';
const JUPSOL = 'jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v';
const JITOSOL = 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn';

// "<baseMint>|<quoteMint>" -> pools. Prices are read in `token`'s terms, volumes in `token`.
const PAIRS = {
    [`${JUPSOL}|${JITOSOL}`]: {
        direct: [
            { pool: '5cvcHrD2uh2CXhmZnMHsTVWJW1qtyikVaN3MCJNaCKMh', token: JUPSOL }, // Meteora DLMM
            { pool: 'D2G7dVp1tSsxKx9hs4PLvG5nECszWLg5A1YzahmFx8Pp', token: JUPSOL }, // Orca
        ],
        baseLeg: { pool: 'DtYKbQELgMZ3ihFUrCcCs9gy4djcUuhwgR7UpxVpP2Tg', token: JUPSOL },   // JupSOL/SOL, Orca
        quoteLeg: { pool: '7ecvmhGKVcK4SgxeGQJG6yVwVAhbQxLrBuaMoUmpRZ6i', token: JITOSOL }, // JitoSOL/SOL, Manifest
        minTokens: 0.8,   // a minute that traded less than this (about 1 SOL) is dust
        quoteTokens: 10,  // size of the quotes behind the live price
    },
};

const FILE = path.join(config.dataDir, 'real-chart.json');
const HISTORY_S = 30 * 86400;
const OPENED_HISTORY_S = 10 * 86400;  // of a pair collected because its chart was opened
const MAX_OPENED = 8;                 // such pairs, the last viewed
const OPENED_FOR_MS = 3 * 86400_000;  // and how long they're kept up to date after that
const LEG_MAX_AGE_S = 15 * 60;        // how old the quote token's last SOL trade may be
const PAGE = 1000;
const DUST_ATOMS = 5000;              // a trade of fewer atoms than this rounds to a price nobody could trade at
const TICK_MS = 60_000;
const REFRESH_VIEWED_MS = 10 * 60_000;
const REFRESH_IDLE_MS = 3 * 3600_000; // often enough that one page covers the gap
const VIEWED_FOR_MS = 3600_000;
const LIVE_TTL_MS = 15_000;
const SAVE_MS = 60_000;
const SAVE_ALL_MS = 5 * 60_000;
const BOOK_MS = 5_000;                // how often the pair's best Manifest prices are noted
const MAX_GAP_PAGES = 45;
const HISTORY_PAGES_PER_TICK = 5;

/**
 * Whether a price was set by a dust trade: 200 atoms for 199 is 1.005025..., a ratio of two small whole
 * numbers, which a trade of any size practically never is. `scale` turns the price into atoms per
 * atom. Round prices (0.93, 1.3184) are left alone: those are limit orders'.
 */
export function isDustPrice(price, scale = 1) {
    if (Math.abs(price * 1e5 - Math.round(price * 1e5)) < 1e-6) return false;
    const ratio = price * scale;
    // Continued fraction: if a small ratio is this close, it's one of the convergents.
    let x = ratio, [n0, d0, n1, d1] = [1, 0, Math.floor(x), 1];
    for (let i = 0; i < 20; i++) {
        if (n1 > 0 && Math.abs(n1 / d1 / ratio - 1) < 1e-14) return true;
        const rest = x - Math.floor(x);
        if (rest < 1e-13) return false;
        x = 1 / rest;
        const a = Math.floor(x);
        [n0, d0, n1, d1] = [n1, d1, a * n1 + n0, a * d1 + d0];
        if (Math.min(n1, d1) > DUST_ATOMS) return false;
    }
    return false;
}

/** A candle's [high, low, close] without prices dust trades set, or null if there's nothing else. */
export function withoutDust(high, low, close, scale) {
    const real = [close, high, low].filter(p => !isDustPrice(p, scale));
    return real.length ? [Math.max(...real), Math.min(...real), real[0]] : null;
}

/**
 * GeckoTerminal rows ([time, open, high, low, close, volume]) -> [[time, high, low, close, volume]],
 * without dust. Its volume is in what the token is priced in; ours is in the token. A bar's open is the previous bar's close, which may be a dust trade's price, so a
 * high or low that only equals the open isn't a trade of this minute.
 */
export function cleanMinutes(rows, minTokens, scale = 1) {
    const out = [];
    for (const row of rows) {
        const [t, o, h, l, c, paid] = row.map(Number);
        const v = paid / c;
        if (!(c > 0) || !(v >= minTokens)) continue;
        const real = withoutDust(h > o && h > c ? h : c, l < o && l < c ? l : c, c, scale);
        if (real) out.push([t, ...real, v]);
    }
    return out;
}

/**
 * One series of what the pair traded at: Map(minute -> { high, low, close, volume }).
 * Trades are arrays of [time, high, low, close, volume], any order. `book` is [time, bid, ask]: the
 * worst best prices the pair's Manifest book had all through that minute (null: none all minute).
 */
export function combineMinutes({ direct = [], baseLeg = [], quoteLeg = [], book = [], legMaxAge = LEG_MAX_AGE_S }) {
    const books = new Map(book.map(([t, bid, ask]) => [t, { bid, ask }]));
    const minutes = new Map();
    const add = (t, high, low, close, volume) => {
        const m = minutes.get(t);
        if (!m) { minutes.set(t, { high, low, close, volume }); return; }
        m.high = Math.max(m.high, high);
        m.low = Math.min(m.low, low);
        // Which came last within a minute isn't known: weigh by size.
        const total = m.volume + volume;
        if (total > 0) m.close = (m.close * m.volume + close * volume) / total;
        m.volume = total;
    };
    for (const [t, h, l, c, v] of direct) add(t, h, l, c, v);
    // The two legs' highs and lows needn't have happened together, so only closes are divided.
    const quotes = [...quoteLeg].sort((a, b) => a[0] - b[0]);
    let i = -1;
    for (const [t, , , c, v] of [...baseLeg].sort((a, b) => a[0] - b[0])) {
        while (i + 1 < quotes.length && quotes[i + 1][0] <= t) i++;
        if (i < 0 || t - quotes[i][0] > legMaxAge) continue;
        const price = insideBook(c / quotes[i][3], books.get(t));
        add(t, price, price, price, v);
    }
    return minutes;
}

/** No higher than the best ask, no lower than the best bid (either may be null). */
export function insideBook(price, { bid = null, ask = null } = {}) {
    if (ask !== null && price > ask) return ask;
    if (bid !== null && price < bid) return bid;
    return price;
}

/** Bars ({ time: ms, open, high, low, close, volume }) of `seconds`, oldest first. */
export function toBars(minutes, seconds) {
    const bars = new Map();
    for (const t of [...minutes.keys()].sort((a, b) => a - b)) {
        const m = minutes.get(t);
        const start = Math.floor(t / seconds) * seconds;
        const bar = bars.get(start);
        if (!bar) bars.set(start, { time: start * 1000, open: m.close, high: m.high, low: m.low, close: m.close, volume: m.volume });
        else {
            bar.high = Math.max(bar.high, m.high);
            bar.low = Math.min(bar.low, m.low);
            bar.close = m.close;
            bar.volume += m.volume;
        }
    }
    return [...bars.values()];
}

/** A pair's pools. One priced in the other token than PAIRS has it, or for another pair, is its own series. */
const poolsOf = (pair) => [...pair.direct, pair.baseLeg, pair.quoteLeg].filter(Boolean);
const idOf = (p) => p.id || p.pool;
const NOTES = /^(book|manifest)\|/;    // series that aren't a pool's candles

/** Before format 2, candles' volume was in what the token is priced in, and dust prices weren't taken out. (Both of a pair's tokens had 9 decimals.) */
function toFormat2([t, high, low, close, volume]) {
    const real = withoutDust(high, low, close, 1);
    return real && [t, ...real, volume / close];
}

export class RealChart {
    /**
     * @param summary async (market) => { baseMint, quoteMint, ... } | null
     * @param manifestMinutes (baseMint, quoteMint) => [[time, high, low, close, volume]] our own record of the pair's Manifest trades
     * @param book (baseMint, quoteMint, minTokens) => { bid, ask } the pair's best Manifest prices for at least that size, or nulls
     * @param jupiter (path) => Promise<json> a call to Jupiter's API
     * @param pools RealPools, the chart of the pairs not collected here
     * @param collect async (market summary) => what to collect for a pair that barely moves (as in PAIRS), or null
     * @param mid async (market) => the middle of Jupiter's buy and sell quotes, for those pairs
     */
    constructor({ summary, manifestMinutes = () => [], book = () => ({ bid: null, ask: null }), jupiter, pools = null, collect = async () => null, mid = async () => null, fetchPage = geckoFetch, file = FILE }) {
        this.summary = summary;
        this.manifestMinutes = manifestMinutes;
        this.book = book;
        this.jupiter = jupiter;
        this.pools = pools;
        this.collect = collect;
        this.mid = mid;
        this.opened = new Map(); // pair -> what to collect, for pairs not in PAIRS; the last viewed last
        this.opening = new Map(); // pair -> Promise of its first candles
        this.fetchPage = fetchPage;
        this.file = file;
        this.notesFile = file.replace(/\.json$/, '-notes.json');
        this.series = new Map(); // pool (or "manifest|<pair>") -> { rows: Map(time -> row), from, to }
        this.viewed = new Map(); // pair -> ms
        this.refreshed = new Map(); // pair -> ms
        this.live = new Map();   // pair -> { at, price: Promise }
        this.built = new Map();  // pair -> { version, minutes }
        this.version = 0;
        this.running = false;
        this.load();
    }

    start() {
        const run = () => this.tick().catch(err => log.warn('real-chart', 'refresh_failed', { msg: err.message }));
        run();
        setInterval(run, TICK_MS).unref();
        this.pools?.start(BOOK_MS);
        setInterval(() => { for (const [key, pair] of this.collected()) this.recordBook(key, pair); }, BOOK_MS).unref();
        // On its own clock: collecting can wait minutes for its turn, and a restart must not lose the book.
        setInterval(() => this.saveNotes(), SAVE_MS).unref();
    }

    async pairOf(market) {
        const s = await this.summary(market);
        if (!s) return null;
        const key = `${s.baseMint}|${s.quoteMint}`;
        const pair = PAIRS[key] || this.opened.get(key) || await this.open(key, s);
        return { key, pair, s }; // pair: null when it isn't collected here
    }

    collected() {
        return [...Object.entries(PAIRS), ...this.opened];
    }

    /** Start collecting a pair, if it's one that barely moves and has pools. */
    async open(key, s) {
        const pair = await this.collect(s);
        if (!pair || this.opened.has(key)) return this.opened.get(key) || null;
        this.opened.set(key, pair);
        while (this.opened.size > MAX_OPENED) this.opened.delete(this.opened.keys().next().value);
        return pair;
    }

    /** A pair's first candles, with a visitor waiting. The rest of its history follows in the background. */
    async firstCandles(key, pair) {
        const missing = poolsOf(pair).filter(p => !this.series.has(idOf(p)));
        if (!missing.length) return;
        if (!this.opening.has(key)) {
            this.opening.set(key, Promise.all(missing.map(p => this.page(p, pair.minTokens, Math.floor(Date.now() / 1000) + 60, 'high')))
                .finally(() => this.opening.delete(key)));
        }
        await this.opening.get(key);
    }

    /** Candles for TradingView, or null if there's no such market. */
    async bars(market, resolution, from, to, countBack = 0) {
        const found = await this.pairOf(market);
        if (!found) return null;
        const [, , seconds] = RESOLUTIONS[resolution] || [];
        if (!seconds) throw new Error('Unsupported resolution');
        if (!found.pair && !this.pools) return null;
        if (found.pair) {
            this.viewed.set(found.key, Date.now());
            if (this.opened.delete(found.key)) this.opened.set(found.key, found.pair); // last viewed, last
            await this.firstCandles(found.key, found.pair);
        }
        const upTo = found.pair
            ? toBars(this.minutes(found.key, found.pair), seconds).filter(b => b.time < to * 1000)
            : await this.pools.bars(found.s, resolution, from, to);
        const inRange = upTo.filter(b => b.time >= from * 1000);
        return countBack > inRange.length ? upTo.slice(-countBack) : inRange;
    }

    minutes(key, pair) {
        this.recordManifest(key);
        const hit = this.built.get(key);
        if (hit?.version === this.version) return hit.minutes;
        const rows = (id) => [...(this.series.get(id)?.rows.values() || [])];
        const legs = pair.baseLeg && pair.quoteLeg;
        const minutes = combineMinutes({
            direct: [...pair.direct.flatMap(p => rows(idOf(p))), ...rows(`manifest|${key}`)],
            baseLeg: legs ? rows(idOf(pair.baseLeg)) : [],
            quoteLeg: legs ? rows(idOf(pair.quoteLeg)) : [],
            legMaxAge: pair.legMaxAge,
            book: rows(`book|${key}`),
        });
        this.built.set(key, { version: this.version, minutes });
        return minutes;
    }

    /** Our record of the pair's Manifest trades goes back 3 days: keep a copy of what it had. */
    recordManifest(key) {
        const [baseMint, quoteMint] = key.split('|');
        this.merge(`manifest|${key}`, this.manifestMinutes(baseMint, quoteMint));
    }

    /**
     * Note the pair's best Manifest prices for this minute. An order counts only if it was there all
     * minute, so one that fills or is cancelled stops holding the price at once.
     */
    recordBook(key, pair, now = Date.now()) {
        const [baseMint, quoteMint] = key.split('|');
        const { bid, ask } = this.book(baseMint, quoteMint, pair.minTokens);
        const t = Math.floor(now / 60000) * 60;
        const id = `book|${key}`;
        const had = this.series.get(id)?.rows.get(t);
        this.merge(id, [had
            ? [t, had[1] === null || bid === null ? null : Math.min(had[1], bid), had[2] === null || ask === null ? null : Math.max(had[2], ask)]
            : [t, bid, ask]]);
    }

    /** The middle of what `quoteTokens` buys and what that sells for, any route. Null if unavailable. */
    async livePrice(market) {
        const found = await this.pairOf(market);
        if (!found) return null;
        const { key, pair, s } = found;
        if (!pair?.quoteTokens) {
            const price = await this.mid(market);
            return price > 0 ? insideBook(price, this.book(s.baseMint, s.quoteMint, pair?.minTokens || this.pools?.books.get(key)?.minBase || 0)) : null;
        }
        this.viewed.set(key, Date.now());
        const hit = this.live.get(key);
        if (hit && Date.now() - hit.at < LIVE_TTL_MS) return hit.price;
        const quote = (input, output, amount) => this.jupiter(`/swap/v1/quote?inputMint=${input}&outputMint=${output}&amount=${amount}&slippageBps=50`);
        const price = (async () => {
            try {
                const buy = await quote(s.quoteMint, s.baseMint, BigInt(Math.round(pair.quoteTokens * 10 ** s.quoteDecimals)));
                const sell = await quote(s.baseMint, s.quoteMint, buy.outAmount);
                const scale = 10 ** (s.baseDecimals - s.quoteDecimals);
                // Jupiter re-checks a small market only every half hour, so its quote can miss the
                // Manifest book for a while. The book's prices are there to take either way.
                const top = this.book(s.baseMint, s.quoteMint, pair.minTokens);
                const buyAt = insideBook((Number(buy.inAmount) / Number(buy.outAmount)) * scale, top);
                const sellAt = insideBook((Number(sell.outAmount) / Number(sell.inAmount)) * scale, top);
                const mid = Math.sqrt(buyAt * sellAt);
                return mid > 0 ? mid : null;
            } catch {
                return null;
            }
        })();
        this.live.set(key, { at: Date.now(), price });
        return price;
    }

    // ---------- collecting ----------

    async tick() {
        if (this.running) return;
        this.running = true;
        try {
            for (const [key, pair] of this.collected()) {
                // One pair's pool failing doesn't hold up the others.
                await this.collectPair(key, pair).catch(err => log.warn('real-chart', 'refresh_failed', { pair: key.slice(0, 6), msg: err.message }));
            }
            this.saveIfDue();
        } finally {
            this.running = false;
        }
    }

    async collectPair(key, pair) {
        const seen = Date.now() - (this.viewed.get(key) || 0);
        if (!PAIRS[key] && seen > OPENED_FOR_MS) return;
        const pools = poolsOf(pair);
        this.recordManifest(key);
        if (Date.now() - (this.refreshed.get(key) || 0) >= (seen < VIEWED_FOR_MS ? REFRESH_VIEWED_MS : REFRESH_IDLE_MS)) {
            for (const p of pools) await this.refresh(p, pair.minTokens);
            this.refreshed.set(key, Date.now());
        }
        // Then some history, for whichever pool reaches back the least.
        const reach = PAIRS[key] ? HISTORY_S : OPENED_HISTORY_S;
        for (let i = 0; i < HISTORY_PAGES_PER_TICK; i++) {
            const next = pools.map(p => ({ p, s: this.series.get(idOf(p)) }))
                .filter(({ s }) => s && !s.complete && s.from > Date.now() / 1000 - reach)
                .sort((a, b) => b.s.from - a.s.from)[0];
            if (!next) break;
            const before = next.s.from;
            await this.page(next.p, pair.minTokens, before);
            if (next.s.from >= before) next.s.complete = true; // nothing older
            this.saveIfDue();
        }
    }

    /** The newest candles, and any that came between them and what we had. */
    async refresh(p, minTokens) {
        const had = this.series.get(idOf(p))?.to || 0;
        let before = Math.floor(Date.now() / 1000) + 60;
        for (let i = 0; i < MAX_GAP_PAGES; i++) {
            const oldest = await this.page(p, minTokens, before);
            if (!had || !oldest || oldest <= had || oldest < Date.now() / 1000 - HISTORY_S) break;
            before = oldest;
        }
    }

    /** Fetch one page ending at `before`. Returns its oldest time, or null if there was nothing. */
    async page(p, minTokens, before, priority = 'low') {
        const url = `${GT}/${p.pool}/ohlcv/minute?aggregate=1&before_timestamp=${before}&limit=${PAGE}&currency=token&token=${p.token}`;
        const json = await this.fetchPage(url, { priority });
        const rows = json?.data?.attributes?.ohlcv_list || [];
        const s = this.seriesFor(idOf(p));
        if (!rows.length) { s.complete = true; return null; }
        const times = rows.map(r => Number(r[0]));
        const oldest = Math.min(...times);
        s.from = Math.min(s.from, oldest);
        s.to = Math.max(s.to, ...times);
        // The current minute may have been saved half finished: what we fetch now replaces it.
        for (const t of times) s.rows.delete(t);
        this.version++;
        this.unsaved = true;
        this.merge(idOf(p), cleanMinutes(rows, minTokens, p.scale));
        return oldest;
    }

    seriesFor(id) {
        if (!this.series.has(id)) this.series.set(id, { rows: new Map(), from: Infinity, to: 0 });
        return this.series.get(id);
    }

    merge(id, rows) {
        if (!rows.length) return;
        const s = this.seriesFor(id);
        for (const row of rows) {
            const old = s.rows.get(row[0]);
            if (old && old.every((v, i) => v === row[i])) continue;
            s.rows.set(row[0], row);
            this.version++;
        }
    }

    // ---------- persistence ----------

    load() {
        // The notes are the newer of the two for what they hold.
        for (const file of [this.file, this.notesFile]) {
            try {
                const { opened = [], format, ...saved } = JSON.parse(fs.readFileSync(file, 'utf8'));
                for (const [id, s] of Object.entries(saved)) {
                    if (!format && !NOTES.test(id)) s.rows = s.rows.map(toFormat2).filter(Boolean);
                    this.series.set(id, { rows: new Map(s.rows.map(r => [r[0], r])), from: s.from ?? Infinity, to: s.to, complete: s.complete });
                }
                for (const [key, { viewed, ...pair }] of opened) {
                    this.opened.set(key, pair);
                    this.viewed.set(key, viewed);
                }
            } catch {
                // First run.
            }
        }
    }

    saveIfDue() {
        if (this.unsaved && Date.now() - (this.savedAt || 0) >= SAVE_ALL_MS) this.save();
    }

    /** Everything. Candles can be fetched again, so this isn't done after each page. */
    save() {
        const cutoff = Date.now() / 1000 - HISTORY_S - 86400;
        const used = new Set(this.collected().flatMap(([key, pair]) => [`book|${key}`, `manifest|${key}`, ...poolsOf(pair).map(idOf)]));
        for (const [id, s] of this.series) {
            if (!used.has(id)) { this.series.delete(id); continue; }
            for (const t of s.rows.keys()) if (t < cutoff) s.rows.delete(t);
        }
        if (this.write(this.file, () => true)) { this.savedAt = Date.now(); this.unsaved = false; }
        this.saveNotes();
    }

    /** What only this server knows: the books, the Manifest trades and which pairs are collected. */
    saveNotes() {
        const opened = [...this.opened].map(([key, pair]) => [key, { ...pair, viewed: this.viewed.get(key) || 0 }]);
        this.write(this.notesFile, (id) => NOTES.test(id), { opened });
    }

    write(file, wanted, extra = {}) {
        const out = { format: 2, ...extra };
        for (const [id, s] of this.series) if (wanted(id)) out[id] = { from: s.from, to: s.to, complete: s.complete, rows: [...s.rows.values()] };
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(`${file}.tmp`, JSON.stringify(out));
            fs.renameSync(`${file}.tmp`, file);
            return true;
        } catch (err) {
            log.warn('real-chart', 'save_failed', { msg: err.message });
            return false;
        }
    }
}
