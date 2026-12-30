// Recent trades and 1-minute candles per market, built from the live fill feed.
// Older chart history, and trades from before our own record begins, are backfilled from
// GeckoTerminal (which indexes Manifest markets). Both records are saved, so a restart keeps them.
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { config } from '../config.js';
import { geckoFetch } from './gecko.js';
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
const GT_API = 'https://api.geckoterminal.com/api/v2/networks/solana/pools';
const GT_CACHE_MS = 5 * 60 * 1000;
const GECKO_WAIT_MS = 3000;

// TradingView resolution -> [GeckoTerminal timeframe, aggregate, seconds]
export const RESOLUTIONS = {
    1: ['minute', 1, 60], 5: ['minute', 5, 300], 15: ['minute', 15, 900],
    60: ['hour', 1, 3600], 240: ['hour', 4, 14400], '1D': ['day', 1, 86400],
};
export const SUPPORTED_RESOLUTIONS = Object.keys(RESOLUTIONS);

export class TradeStore extends EventEmitter {
    /** @param minQuote (market) => smallest trade, in quote tokens, worth recording */
    constructor(markets, minQuote = () => 0) {
        super();
        this.markets = markets; // ManifestMarkets, for decimals
        this.minQuote = minQuote;
        this.trades = new Map();  // market -> newest-first trades
        this.candles = new Map(); // market -> Map(minuteStartSec -> [o, h, l, c, vBase])
        this.savedLast = new Map(); // market -> last price before this server started
        this.backfilledAt = new Map(); // market -> when GeckoTerminal's trades were asked for (Infinity: have them)
        this.gtCache = new Map();
        this.load();
        setInterval(() => this.save(), SAVE_EVERY_MS).unref();
    }

    /** A trade inferred from market snapshots: { price, size, quote, side } (taker side). */
    addTrade(market, { price, size, quote, side }, time = Date.now()) {
        if (!this.markets.summary(market) || !(price > 0) || !(size > 0)) return;
        // Dust fills (fractions of a cent hitting stale orders far from the market) would put
        // absurd wicks on the chart and the 24h high/low.
        if (quote < this.minQuote(market)) return;
        const fill = { market, time };
        const trade = { time, price, size, side };

        let list = this.trades.get(fill.market);
        if (!list) this.trades.set(fill.market, (list = []));
        list.unshift(trade);
        if (list.length > MAX_TRADES) list.length = MAX_TRADES;

        const minute = Math.floor(fill.time / 60000) * 60;
        let series = this.candles.get(fill.market);
        if (!series) this.candles.set(fill.market, (series = new Map()));
        const c = series.get(minute);
        if (c) {
            c[1] = Math.max(c[1], price);
            c[2] = Math.min(c[2], price);
            c[3] = price;
            c[4] += size;
        } else {
            series.set(minute, [price, price, price, price, size]);
        }
        this.emit('trade', fill.market, trade);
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
        const last = this.trades.get(market)?.[0]?.price ?? this.savedLast.get(market) ?? null;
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
    async bars(market, resolution, from, to) {
        const spec = RESOLUTIONS[resolution];
        if (!spec) throw new Error(`Unsupported resolution ${resolution}`);
        const [, , seconds] = spec;
        const own = this.ownBars(market, seconds, from, to);
        const ownStart = own.length ? own[0].time / 1000 : Infinity;
        // Use GeckoTerminal only for the period before our own data begins.
        let history = [];
        if (from < ownStart) {
            // GeckoTerminal is queued and rate limited (~5 calls a minute), so don't hold
            // the chart hostage: answer with our own bars if it's slow. The fetch carries on and is
            // cached, so the next load of this chart gets the history.
            const fetching = this.geckoBars(market, resolution, Math.min(to, ownStart));
            fetching.catch(err => log.warn('gecko', 'ohlcv_failed', { market: short(market), msg: err.message }));
            const bars = await Promise.race([fetching.catch(() => []), new Promise(r => setTimeout(r, GECKO_WAIT_MS, null))]);
            if (bars) history = bars.filter(b => b.time / 1000 >= from && b.time / 1000 < Math.min(to, ownStart));
        }
        return [...history, ...own];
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

    async geckoBars(market, resolution, before) {
        const [timeframe, aggregate] = RESOLUTIONS[resolution];
        const s = this.markets.summary(market);
        if (!s) return [];
        // Cache by market+resolution and a coarse "before" bucket so scrolling back reuses pages.
        const bucket = Math.floor(before / 3600);
        const key = `${market}|${resolution}|${bucket}`;
        const hit = this.gtCache.get(key);
        if (hit && Date.now() - hit.at < GT_CACHE_MS) return hit.bars;

        const url = `${GT_API}/${market}/ohlcv/${timeframe}?aggregate=${aggregate}&before_timestamp=${Math.floor(before)}&limit=1000&currency=token&token=${s.baseMint}`;
        const json = await geckoFetch(url);
        const bars = (json?.data?.attributes?.ohlcv_list || [])
            .map(([t, o, h, l, c, v]) => ({ time: t * 1000, open: +o, high: +h, low: +l, close: +c, volume: +v }))
            .sort((a, b) => a.time - b.time);
        this.gtCache.set(key, { at: Date.now(), bars });
        return bars;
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
