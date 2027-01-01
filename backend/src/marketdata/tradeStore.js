// Recent trades and 1-minute candles per market, built from the live fill feed.
// Older chart history, and trades from before our own record begins, are backfilled from
// GeckoTerminal (which indexes Manifest markets). Both records are saved, so a restart keeps them.
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { config } from '../config.js';
import { GT_MAX_AGE_S, geckoFetch } from './gecko.js';
import { log, short } from '../log.js';

const MAX_TRADES = 300;
const KEEP_MINUTES = 3 * 24 * 60;
const SAVE_EVERY_MS = 5 * 60 * 1000;
const FILE = path.join(config.dataDir, 'candles-1m.json');
const TRADES_FILE = path.join(config.dataDir, 'trades.json');
const BACKFILL_BELOW = 50; // trades of our own; with more, there's nothing worth asking for
const BACKFILL_RETRY_MS = 5 * 60 * 1000;
// We notice a fill up to a minute after it happened (the scan interval), so a backfilled trade this
// close before our first own one may be the same trade.
const SAME_TRADE_MS = 65_000;
const LEDGER_WINDOW_MS = 70_000; // matches matchFills.js: a fill is noticed up to a minute after it landed
const LEDGER_SKEW_MS = 5_000;
const near = (a, b, share) => Math.abs(a - b) <= share * Math.max(a, b) + 1e-9;
const GT_API = 'https://api.geckoterminal.com/api/v2/networks/solana/pools';
const GT_CACHE_MS = 5 * 60 * 1000;
const GECKO_WAIT_MS = 20_000;

// TradingView resolution -> [GeckoTerminal timeframe, aggregate, seconds]
export const RESOLUTIONS = {
    1: ['minute', 1, 60], 5: ['minute', 5, 300], 15: ['minute', 15, 900],
    60: ['hour', 1, 3600], 240: ['hour', 4, 14400], '1D': ['day', 1, 86400],
};
export const SUPPORTED_RESOLUTIONS = Object.keys(RESOLUTIONS);

export class TradeStore extends EventEmitter {
    /**
     * @param minQuote (market) => smallest trade, in quote tokens, worth listing in Market trades
     * @param minCandleQuote (market) => smallest trade worth putting into candles / 24h stats
     */
    constructor(markets, minQuote = () => 0, minCandleQuote = minQuote) {
        super();
        this.markets = markets; // ManifestMarkets, for decimals
        this.minQuote = minQuote;
        this.minCandleQuote = minCandleQuote;
        this.trades = new Map();  // market -> newest-first trades
        this.candles = new Map(); // market -> Map(minuteStartSec -> [o, h, l, c, vBase])
        this.savedLast = new Map(); // market -> last price before this server started
        this.backfilledAt = new Map(); // market -> when GeckoTerminal's trades were asked for (Infinity: have them)
        this.gtCache = new Map();
        this.gtInflight = new Map();
        this.load();
        setInterval(() => this.save(), SAVE_EVERY_MS).unref();
    }

    /** A trade inferred from market snapshots: { price, size, quote, side } (taker side). */
    addTrade(market, { price, size, quote, side }, time = Date.now()) {
        if (!this.markets.summary(market) || !(price > 0) || !(size > 0)) return;
        if (quote < this.minQuote(market)) return;
        const trade = { time, price, size, side };

        let list = this.trades.get(market);
        if (!list) this.trades.set(market, (list = []));
        list.unshift(trade);
        if (list.length > MAX_TRADES) list.length = MAX_TRADES;

        // Dust fills (under minCandleQuote) still show in Market trades, but stay out of candles
        // and 24h high/low so tiny fills hitting stale orders never draw wicks on the chart.
        if (quote >= this.minCandleQuote(market)) this.addCandle(market, time, price, size);
        this.emit('trade', market, trade);
    }

    addCandle(market, time, price, size) {
        const minute = Math.floor(time / 60000) * 60;
        let series = this.candles.get(market);
        if (!series) this.candles.set(market, (series = new Map()));
        const c = series.get(minute);
        if (c) {
            c[1] = Math.max(c[1], price);
            c[2] = Math.min(c[2], price);
            c[3] = price;
            c[4] += size;
        } else {
            series.set(minute, [price, price, price, price, size]);
        }
    }

    /** Convert a ledger fill entry for `s` to a taker-oriented trade, or null if not applicable. */
    ledgerFillToTrade(entry, s) {
        const t = entry?.trade;
        if (!t || entry.external || entry.kind !== 'fill') return null;
        if (t.baseMint !== s.baseMint || t.quoteMint !== s.quoteMint) return null;
        const size = Number(t.baseAtoms) / 10 ** s.baseDecimals;
        const quote = Number(t.quoteAtoms) / 10 ** s.quoteDecimals;
        const price = Number(t.price);
        if (!(price > 0) || !(size > 0) || !(quote > 0)) return null;
        // Resting fills record the maker's side; Market trades show the taker's side.
        const side = t.taker ? t.side : (t.side === 'buy' ? 'sell' : 'buy');
        return { time: entry.at, price, size, quote, side };
    }

    /**
     * Reconcile fills recorded in our order ledger that aren't already in Market trades (e.g.
     * fills that happened when a wide-spread book wasn't inferred, or orders placed and filled
     * completely between two snapshots). Deduplicates against existing single, multi-trade, and
     * shared fills without double-counting.
     */
    importLedgerFills(entries) {
        const byMarket = new Map();
        for (const e of entries || []) {
            if (!e?.market || !e.trade || e.external || e.kind !== 'fill') continue;
            if (!byMarket.has(e.market)) byMarket.set(e.market, []);
            byMarket.get(e.market).push(e);
        }
        const candleCutoff = Date.now() - KEEP_MINUTES * 60 * 1000;
        let totalAdded = 0;
        for (const [market, rows] of byMarket) {
            const s = this.markets.summary(market);
            if (!s) continue;
            const minQ = this.minQuote(market);
            const minCandle = this.minCandleQuote(market);
            const list = this.trades.get(market) || [];
            const oldestKept = list.length >= MAX_TRADES ? list.at(-1).time : -Infinity;
            // Mutable pool of existing trades' uncovered sizes so equal fills aren't matched twice.
            const pool = list.map(t => ({ ...t, rem: t.size }));
            const added = [];
            for (const entry of [...rows].sort((a, b) => a.at - b.at)) {
                const f = this.ledgerFillToTrade(entry, s);
                if (!f || f.quote < minQ || f.time < oldestKept) continue;
                const cands = pool.filter(t => t.side === f.side && near(t.price, f.price, 1e-5)
                    && t.time > f.time - LEDGER_WINDOW_MS && t.time <= f.time + LEDGER_SKEW_MS && t.rem > 0);
                const covered = cands.reduce((sum, t) => sum + t.rem, 0);
                if (covered >= f.size * (1 - 1e-6)) {
                    let need = f.size;
                    for (const t of cands.sort((a, b) => b.time - a.time)) {
                        const take = Math.min(t.rem, need);
                        t.rem -= take;
                        need -= take;
                        if (need <= 1e-9) break;
                    }
                    continue;
                }
                const trade = { time: f.time, price: f.price, size: f.size, side: f.side };
                added.push(trade);
                if (f.quote >= minCandle && f.time >= candleCutoff) this.addCandle(market, f.time, f.price, f.size);
            }
            if (!added.length) continue;
            this.trades.set(market, [...list, ...added].sort((a, b) => b.time - a.time).slice(0, MAX_TRADES));
            totalAdded += added.length;
        }
        if (totalAdded) {
            log.info('trades', 'ledger_fills_imported', { trades: totalAdded });
            this.save();
        }
        return totalAdded;
    }

    /**
     * Record a live fill of a SpotTerminal resting order if `inferFills` didn't already see it
     * (e.g. an order placed and filled completely between two snapshots).
     */
    recordOwnFill(entry) {
        if (!entry?.market || !entry.trade || entry.trade.taker) return;
        const s = this.markets.summary(entry.market);
        if (!s) return;
        const f = this.ledgerFillToTrade(entry, s);
        if (!f || f.quote < this.minQuote(entry.market)) return;
        const list = this.trades.get(entry.market) || [];
        const covered = list
            .filter(t => t.side === f.side && near(t.price, f.price, 1e-5)
                && t.time > f.time - LEDGER_WINDOW_MS && t.time <= f.time + LEDGER_SKEW_MS)
            .reduce((sum, t) => sum + t.size, 0);
        if (covered >= f.size * (1 - 1e-6)) return;
        this.addTrade(entry.market, f, f.time);
    }

    recentTrades(market, limit = 50) {
        return (this.trades.get(market) || []).slice(0, limit);
    }

    /**
     * Add the trades of the last 24 hours that happened before our own record of this market begins,
     * from GeckoTerminal. Emits 'backfill' with them. Once per market.
     */
    async backfill(market) {
        const s = this.markets.summary(market);
        const own = this.trades.get(market)?.length || 0;
        if (!s || own >= BACKFILL_BELOW || Date.now() - (this.backfilledAt.get(market) ?? 0) < BACKFILL_RETRY_MS) return;
        this.backfilledAt.set(market, Date.now());
        let rows;
        try {
            rows = (await geckoFetch(`${GT_API}/${market}/trades`, { priority: own ? 'low' : 'high' }))?.data || [];
        } catch (err) {
            log.warn('gecko', 'trades_failed', { market: short(market), msg: err.message });
            return;
        }
        this.backfilledAt.set(market, Infinity);
        const list = this.trades.get(market) || [];
        const before = list.length ? list.at(-1).time - SAME_TRADE_MS : Infinity;
        const older = [];
        for (const { attributes: a } of rows) {
            const time = Date.parse(a.block_timestamp), from = Number(a.from_token_amount), to = Number(a.to_token_amount);
            // What the taker paid with says which way the trade went, whichever token GeckoTerminal calls the base.
            const buy = a.from_token_address === s.quoteMint && a.to_token_address === s.baseMint;
            if (!buy && !(a.from_token_address === s.baseMint && a.to_token_address === s.quoteMint)) continue;
            const [size, quote] = buy ? [to, from] : [from, to];
            if (!(time < before) || !(size > 0) || !(quote > 0) || quote < this.minQuote(market)) continue;
            older.push({ time, price: quote / size, size, side: buy ? 'buy' : 'sell', signature: a.tx_hash });
        }
        if (!older.length) return;
        older.sort((a, b) => b.time - a.time);
        this.trades.set(market, [...list, ...older].slice(0, MAX_TRADES));
        this.emit('backfill', market, older);
    }

    /** Last trade price and 24h stats from our own data (null fields when we have none). */
    stats(market) {
        const series = this.candles.get(market);
        const minCandle = this.minCandleQuote(market);
        const list = this.trades.get(market);
        const last = list?.find(t => t.price * t.size >= minCandle)?.price ?? list?.[0]?.price ?? this.savedLast.get(market) ?? null;
        if (!series) return { last, open24h: null, high24h: null, low24h: null, volume24hBase: null, coverageHours: 0 };
        const since = Date.now() / 1000 - 86400;
        let open = null, high = -Infinity, low = Infinity, vol = 0, firstTs = Infinity;
        for (const [ts, [o, h, l, , v]] of series) {
            if (ts < since) continue;
            if (ts < firstTs) { firstTs = ts; open = o; }
            high = Math.max(high, h);
            low = Math.min(low, l);
            vol += v;
        }
        return {
            last,
            // How much of the last 24h our own candles cover.
            coverageHours: firstTs === Infinity ? 0 : (Date.now() / 1000 - firstTs) / 3600,
            open24h: open,
            high24h: high === -Infinity ? null : high,
            low24h: low === Infinity ? null : low,
            volume24hBase: vol,
        };
    }

    // ---------- candles for the chart ----------

    /** Bars ({ time: ms, open, high, low, close, volume }) for [from, to) seconds, oldest first. */
    async bars(market, resolution, from, to, { countBack = 0, priority = 'high', waitMs = GECKO_WAIT_MS } = {}) {
        const spec = RESOLUTIONS[resolution];
        if (!spec) throw new Error(`Unsupported resolution ${resolution}`);
        const [, , seconds] = spec;
        const own = this.ownBars(market, seconds, countBack ? 0 : from, to);
        const ownStart = own.length ? own[0].time / 1000 : Infinity;
        // Use GeckoTerminal only for the period before our own data begins.
        let history = [];
        if (from < ownStart || (countBack > own.length && ownStart > 0)) {
            const before = Math.min(to, ownStart);
            const fetching = this.geckoBars(market, resolution, before, priority);
            fetching.catch(err => log.warn('gecko', 'ohlcv_failed', { market: short(market), msg: err.message }));
            const bars = Number.isFinite(waitMs)
                ? await Promise.race([fetching.catch(() => []), new Promise(r => setTimeout(r, waitMs, null))])
                : await fetching.catch(() => []);
            if (bars) history = bars.filter(b => b.time / 1000 < before);
        }
        const upTo = [...history, ...own].filter(b => b.time / 1000 < to);
        const inRange = upTo.filter(b => b.time / 1000 >= from);
        return countBack > inRange.length ? upTo.slice(-countBack) : inRange;
    }

    ownBars(market, seconds, from, to) {
        const series = this.candles.get(market);
        if (!series) return [];
        const buckets = new Map();
        for (const [ts, [o, h, l, c, v]] of [...series].sort((a, b) => a[0] - b[0])) {
            if (ts < from || ts >= to) continue;
            const b = Math.floor(ts / seconds) * seconds;
            const bar = buckets.get(b);
            if (bar) {
                bar.high = Math.max(bar.high, h);
                bar.low = Math.min(bar.low, l);
                bar.close = c;
                bar.volume += v;
            } else {
                buckets.set(b, { time: b * 1000, open: o, high: h, low: l, close: c, volume: v });
            }
        }
        return [...buckets.values()];
    }

    async geckoBars(market, resolution, before, priority = 'high') {
        const [timeframe, aggregate] = RESOLUTIONS[resolution];
        const s = this.markets.summary(market);
        if (!s || before < Date.now() / 1000 - GT_MAX_AGE_S) return [];
        const clamped = Math.min(before, Math.floor(Date.now() / 1000) + 60);
        // Cache by market+resolution and a coarse "before" bucket so scrolling back reuses pages.
        const bucket = Math.floor(clamped / 3600);
        const key = `${market}|${resolution}|${bucket}`;
        const hit = this.gtCache.get(key);
        if (hit && Date.now() - hit.at < GT_CACHE_MS) return hit.bars;
        const inflight = this.gtInflight.get(key);
        if (inflight) return inflight;

        const url = `${GT_API}/${market}/ohlcv/${timeframe}?aggregate=${aggregate}&before_timestamp=${Math.floor(clamped)}&limit=1000&currency=token&token=${s.baseMint}`;
        const job = geckoFetch(url, { priority }).then((json) => {
            const bars = (json?.data?.attributes?.ohlcv_list || [])
                .map(([t, o, h, l, c, v]) => ({ time: t * 1000, open: +o, high: +h, low: +l, close: +c, volume: +v }))
                .sort((a, b) => a.time - b.time);
            this.gtCache.set(key, { at: Date.now(), bars });
            if (this.gtCache.size > 2000) this.gtCache.delete(this.gtCache.keys().next().value);
            return bars;
        }).finally(() => this.gtInflight.delete(key));
        this.gtInflight.set(key, job);
        return job;
    }

    // ---------- persistence ----------

    load() {
        try {
            const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
            let dropped = 0;
            for (const [market, rows] of Object.entries(saved)) {
                const clean = sanitizeCandles(rows);
                dropped += rows.length - clean.length;
                this.candles.set(market, new Map(clean));
                if (clean.length) this.savedLast.set(market, clean.at(-1)[1][3]);
            }
            if (dropped) log.warn('trades', 'dropped_outlier_candles', { candles: dropped });
            log.info('trades', 'candles_loaded', { markets: this.candles.size });
        } catch {
            // First run.
        }
        try {
            for (const [market, rows] of Object.entries(JSON.parse(fs.readFileSync(TRADES_FILE, 'utf8')))) {
                this.trades.set(market, rows.map(([time, price, size, buy, signature]) => ({ time, price, size, side: buy ? 'buy' : 'sell', ...(signature ? { signature } : {}) })));
            }
        } catch {
            // First run.
        }
    }

    save() {
        const cutoff = Date.now() / 1000 - KEEP_MINUTES * 60;
        const out = {};
        for (const [market, series] of this.candles) {
            for (const ts of series.keys()) if (ts < cutoff) series.delete(ts);
            if (series.size) out[market] = [...series];
            else this.candles.delete(market);
        }
        const trades = {};
        for (const [market, list] of this.trades) {
            trades[market] = list.map(t => [t.time, t.price, t.size, t.side === 'buy' ? 1 : 0, ...(t.signature ? [t.signature] : [])]);
        }
        try {
            fs.mkdirSync(config.dataDir, { recursive: true });
            for (const [file, data] of [[FILE, out], [TRADES_FILE, trades]]) {
                fs.writeFileSync(`${file}.tmp`, JSON.stringify(data));
                fs.renameSync(`${file}.tmp`, file);
            }
        } catch (err) {
            log.warn('trades', 'save_failed', { msg: err.message });
        }
    }
}

/**
 * Drop 1m candles wildly off the market's typical price (e.g. a mis-inferred trade against a
 * dust order). Real moves of 20x within the 3 days we keep are not something to chart from
 * single minutes anyway.
 */
const OUTLIER_FACTOR = 20;
function sanitizeCandles(rows) {
    const closes = rows.map(([, c]) => c[3]).filter(v => v > 0).sort((a, b) => a - b);
    if (closes.length < 5) return rows;
    const median = closes[Math.floor(closes.length / 2)];
    return rows.filter(([, [, high, low]]) => low >= median / OUTLIER_FACTOR && high <= median * OUTLIER_FACTOR);
}
