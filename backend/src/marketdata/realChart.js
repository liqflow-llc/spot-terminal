// The "Real trades" chart: what a pair actually traded at, however the trade was routed. For now
// only the pairs in PAIRS below.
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
const LEG_MAX_AGE_S = 15 * 60;        // how old the quote token's last SOL trade may be
const PAGE = 1000;
const TICK_MS = 60_000;
const REFRESH_VIEWED_MS = 10 * 60_000;
const REFRESH_IDLE_MS = 3 * 3600_000; // often enough that one page covers the gap
const VIEWED_FOR_MS = 3600_000;
const LIVE_TTL_MS = 15_000;
const SAVE_MS = 60_000;
const BOOK_MS = 5_000;                // how often the pair's best Manifest prices are noted
const MAX_GAP_PAGES = 45;
const HISTORY_PAGES_PER_TICK = 5;

/**
 * GeckoTerminal rows ([time, open, high, low, close, volume]) -> [[time, high, low, close, volume]],
 * without dust. A bar's open is the previous bar's close, which may be a dust trade's price, so a
 * high or low that only equals the open isn't a trade of this minute.
 */
export function cleanMinutes(rows, minTokens) {
    const out = [];
    for (const row of rows) {
        const [t, o, h, l, c, v] = row.map(Number);
        if (!(c > 0) || !(v >= minTokens)) continue;
        out.push([t, h > o && h > c ? h : c, l < o && l < c ? l : c, c, v]);
    }
    return out;
}

/**
 * One series of what the pair traded at: Map(minute -> { high, low, close, volume }).
 * Trades are arrays of [time, high, low, close, volume], any order. `book` is [time, bid, ask]: the
 * worst best prices the pair's Manifest book had all through that minute (null: none all minute).
 */
export function combineMinutes({ direct = [], baseLeg = [], quoteLeg = [], book = [] }) {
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
        if (i < 0 || t - quotes[i][0] > LEG_MAX_AGE_S) continue;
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

export class RealChart {
    /**
     * @param summary async (market) => { baseMint, quoteMint, ... } | null
     * @param manifestMinutes (baseMint, quoteMint) => [[time, high, low, close, volume]] our own record of the pair's Manifest trades
     * @param book (baseMint, quoteMint, minTokens) => { bid, ask } the pair's best Manifest prices for at least that size, or nulls
     * @param jupiter (path) => Promise<json> a call to Jupiter's API
     */
    constructor({ summary, manifestMinutes = () => [], book = () => ({ bid: null, ask: null }), jupiter, fetchPage = geckoFetch, file = FILE }) {
        this.summary = summary;
        this.manifestMinutes = manifestMinutes;
        this.book = book;
        this.jupiter = jupiter;
        this.fetchPage = fetchPage;
        this.file = file;
        this.series = new Map(); // pool (or "manifest|<pair>") -> { rows: Map(time -> row), from, to }
        this.viewed = new Map(); // pair -> ms
        this.refreshed = new Map(); // pair -> ms
        this.live = new Map();   // pair -> { at, price: Promise }
        this.built = new Map();  // pair -> { version, minutes }
        this.version = 0;
        this.running = false;
        this.load();
    }

    static supports(baseMint, quoteMint) {
        return Boolean(PAIRS[`${baseMint}|${quoteMint}`]);
    }

    start() {
        const run = () => this.tick().catch(err => log.warn('real-chart', 'refresh_failed', { msg: err.message }));
        run();
        setInterval(run, TICK_MS).unref();
        setInterval(() => { for (const [key, pair] of Object.entries(PAIRS)) this.recordBook(key, pair); }, BOOK_MS).unref();
        // On its own clock: collecting can wait minutes for its turn, and a restart must not lose the book.
        setInterval(() => { if (this.version !== this.savedVersion) this.save(); }, SAVE_MS).unref();
    }

    async pairOf(market) {
        const s = await this.summary(market);
        const key = s && `${s.baseMint}|${s.quoteMint}`;
        return key && PAIRS[key] ? { key, pair: PAIRS[key], s } : null;
    }

    /** Candles for TradingView, or null if this pair has no such chart. */
    async bars(market, resolution, from, to, countBack = 0) {
        const found = await this.pairOf(market);
        if (!found) return null;
        const [, , seconds] = RESOLUTIONS[resolution] || [];
        if (!seconds) throw new Error('Unsupported resolution');
        this.viewed.set(found.key, Date.now());
        const upTo = toBars(this.minutes(found.key, found.pair), seconds).filter(b => b.time < to * 1000);
        const inRange = upTo.filter(b => b.time >= from * 1000);
        return countBack > inRange.length ? upTo.slice(-countBack) : inRange;
    }

    minutes(key, pair) {
        this.recordManifest(key);
        const hit = this.built.get(key);
        if (hit?.version === this.version) return hit.minutes;
        const rows = (id) => [...(this.series.get(id)?.rows.values() || [])];
        const minutes = combineMinutes({
            direct: [...pair.direct.flatMap(p => rows(p.pool)), ...rows(`manifest|${key}`)],
            baseLeg: rows(pair.baseLeg.pool),
            quoteLeg: rows(pair.quoteLeg.pool),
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
            for (const [key, pair] of Object.entries(PAIRS)) {
                const every = Date.now() - (this.viewed.get(key) || 0) < VIEWED_FOR_MS ? REFRESH_VIEWED_MS : REFRESH_IDLE_MS;
                const pools = [...pair.direct, pair.baseLeg, pair.quoteLeg];
                this.recordManifest(key);
                if (Date.now() - (this.refreshed.get(key) || 0) >= every) {
                    for (const p of pools) await this.refresh(p, pair.minTokens);
                    this.refreshed.set(key, Date.now());
                    this.save();
                }
                // Then some history, for whichever pool reaches back the least.
                for (let i = 0; i < HISTORY_PAGES_PER_TICK; i++) {
                    const next = pools.filter(p => this.needsHistory(p)).sort((a, b) => this.series.get(b.pool).from - this.series.get(a.pool).from)[0];
                    if (!next) break;
                    const s = this.series.get(next.pool);
                    const before = s.from;
                    await this.page(next, pair.minTokens, before);
                    if (s.from >= before) s.complete = true; // nothing older
                    this.save();
                }
            }
        } finally {
            this.running = false;
        }
    }

    needsHistory({ pool }) {
        const s = this.series.get(pool);
        return Boolean(s && !s.complete && s.from > Date.now() / 1000 - HISTORY_S);
    }

    /** The newest candles, and any that came between them and what we had. */
    async refresh(p, minTokens) {
        const had = this.series.get(p.pool)?.to || 0;
        let before = Math.floor(Date.now() / 1000) + 60;
        for (let i = 0; i < MAX_GAP_PAGES; i++) {
            const oldest = await this.page(p, minTokens, before);
            if (!had || !oldest || oldest <= had || oldest < Date.now() / 1000 - HISTORY_S) break;
            before = oldest;
        }
    }

    /** Fetch one page ending at `before`. Returns its oldest time, or null if there was nothing. */
    async page(p, minTokens, before) {
        const url = `${GT}/${p.pool}/ohlcv/minute?aggregate=1&before_timestamp=${before}&limit=${PAGE}&currency=token&token=${p.token}`;
        const json = await this.fetchPage(url, { priority: 'low' });
        const rows = json?.data?.attributes?.ohlcv_list || [];
        const s = this.seriesFor(p.pool);
        if (!rows.length) { s.complete = true; return null; }
        const times = rows.map(r => Number(r[0]));
        const oldest = Math.min(...times);
        s.from = Math.min(s.from, oldest);
        s.to = Math.max(s.to, ...times);
        // The current minute may have been saved half finished: what we fetch now replaces it.
        for (const t of times) s.rows.delete(t);
        this.version++;
        this.merge(p.pool, cleanMinutes(rows, minTokens));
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
        try {
            for (const [id, s] of Object.entries(JSON.parse(fs.readFileSync(this.file, 'utf8')))) {
                this.series.set(id, { rows: new Map(s.rows.map(r => [r[0], r])), from: s.from ?? Infinity, to: s.to, complete: s.complete });
            }
        } catch {
            // First run.
        }
    }

    save() {
        const cutoff = Date.now() / 1000 - HISTORY_S - 86400;
        const out = {};
        for (const [id, s] of this.series) {
            for (const t of s.rows.keys()) if (t < cutoff) s.rows.delete(t);
            out[id] = { from: s.from, to: s.to, complete: s.complete, rows: [...s.rows.values()] };
        }
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(out));
            fs.renameSync(`${this.file}.tmp`, this.file);
            this.savedVersion = this.version;
        } catch (err) {
            log.warn('real-chart', 'save_failed', { msg: err.message });
        }
    }
}
