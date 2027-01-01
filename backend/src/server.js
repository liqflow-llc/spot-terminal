import fs from 'fs';
import path from 'path';
import express from 'express';
import { NONCE_ACCOUNT_LENGTH, NonceAccount, PublicKey, SystemProgram } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { config } from './config.js';
import { connection } from './solana.js';
import { TokenRegistry } from './tokens/tokenRegistry.js';
import { tokenWarnings } from './tokens/tokenRisk.js';
import { ManifestMarkets } from './venues/manifest/markets.js';
import { ArcherVenue } from './venues/archer/archer.js';
import { TradeStore, SUPPORTED_RESOLUTIONS } from './marketdata/tradeStore.js';
import { OrderStore, claimReservations, orderTotals } from './orders/orderStore.js';
import { OrderService, UserError, DUST_LEFT } from './orders/orderService.js';
import { Keeper, loadKeeperKeypair } from './orders/keeper.js';
import { Ledger } from './orders/ledger.js';
import { TAX_APPS, buildRows, exportCsv } from './tax/exports.js';
import { aggregateBook, ordersAt } from './marketdata/aggregate.js';
import { GeckoStats } from './marketdata/geckoStats.js';
import { AmmChart } from './marketdata/ammChart.js';
import { RealChart } from './marketdata/realChart.js';
import { matchFills } from './marketdata/matchFills.js';
import { RealPools, pickCollected } from './marketdata/realPools.js';
import { errorDetail, log, short, takeProblemCounts } from './log.js';
import { takeRpcStats } from './rpcStats.js';
import { startLogRotation } from './logRotate.js';
import { Notifier } from './notify.js';
import { ChainHistory, deriveHistory, deriveTaxEntries } from './history/chainHistory.js';
import { getIpfsIcon } from './tokens/ipfsIcons.js';

const registry = new TokenRegistry({ heliusRpc: config.rpcUrl, jupApiKey: config.jupApiKey });
registry.startBackgroundRefresh();

const markets = new ManifestMarkets();
const archer = new ArcherVenue();
// Every open market stream listens to these; the default warning at 10 listeners would misfire.
markets.setMaxListeners(0);
archer.setMaxListeners(0);
const MIN_TRADE_USD = 0.01;
const MIN_CANDLE_USD = 0.5;
const quoteFloor = (usd) => (market) => {
    const quoteUsd = registry.cachedPrice(markets.summary(market)?.quoteMint);
    return quoteUsd ? usd / quoteUsd : 0;
};
const trades = new TradeStore(markets, quoteFloor(MIN_TRADE_USD), quoteFloor(MIN_CANDLE_USD));
trades.setMaxListeners(0);
// A restart (a deploy) keeps the trades of the minutes since the last save.
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { trades.save(); process.exit(0); });
const orderStore = new OrderStore();
const keeperKeypair = loadKeeperKeypair();
// A pair with no Manifest market yet ("<baseMint>-<quoteMint>"): traded through Jupiter only, with
// the all-DEX chart, until someone creates its market.
const PAIR_RE = /^([1-9A-HJ-NP-Za-km-z]{32,44})-([1-9A-HJ-NP-Za-km-z]{32,44})$/;
const isPairId = (id) => PAIR_RE.test(String(id || ''));
/** A summary-shaped stand-in for a pair with no market, or null if either token can't be resolved. */
async function pairSummary(id) {
    const m = String(id || '').match(PAIR_RE);
    if (!m || m[1] === m[2]) return null;
    const [, baseMint, quoteMint] = m;
    try {
        new PublicKey(baseMint);
        new PublicKey(quoteMint);
    } catch {
        return null;
    }
    await registry.ensure([baseMint, quoteMint]);
    for (const mint of [baseMint, quoteMint]) if (!registry.hasDecimals(mint)) await registry.resolve([mint]);
    if (!registry.hasDecimals(baseMint) || !registry.hasDecimals(quoteMint)) return null;
    return {
        address: id, venue: null, noMarket: true, baseMint, quoteMint,
        baseDecimals: registry.get(baseMint).decimals, quoteDecimals: registry.get(quoteMint).decimals,
        bestBid: null, bestAsk: null, bidCount: 0, askCount: 0,
    };
}
/** A Manifest market by address, or a no-market pair by "<baseMint>-<quoteMint>". */
async function resolveMarket(id) {
    return markets.summary(id) || pairSummary(id);
}

/**
 * Market price for a pair from Jupiter's USD prices (deep, cross-venue). Jupiter leaves thin tokens
 * unpriced (SKIRM, most new tokens) even when it can route them; then the midpoint of a small buy
 * and a small sell through Jupiter stands in. Null if neither works.
 */
async function referencePrice(address) {
    const s = await resolveMarket(address);
    if (!s) return null;
    const prices = await registry.getPrices([s.baseMint, s.quoteMint]);
    const base = prices[s.baseMint], quote = prices[s.quoteMint];
    if (base > 0 && quote > 0) return base / quote;
    return quote > 0 ? swapMidPrice(s, quote) : null;
}

const SWAP_MID_USD = 5; // small enough to barely move a thin pool, big enough to clear its rounding
const SWAP_MID_TTL_MS = 60_000;
const swapMids = new Map(); // `${base}|${quote}` -> { at, price: Promise }
/**
 * Quote per base from a ~$5 buy and a sell of what it bought, both through Jupiter. Cached, and
 * shared while in flight: the page, the chart and the order form all ask at once.
 */
function swapMidPrice(s, quoteUsd) {
    const key = `${s.baseMint}|${s.quoteMint}`;
    const hit = swapMids.get(key);
    if (hit && Date.now() - hit.at < SWAP_MID_TTL_MS) return hit.price;
    const price = fetchSwapMid(s, quoteUsd);
    swapMids.set(key, { at: Date.now(), price });
    if (swapMids.size > 500) swapMids.delete(swapMids.keys().next().value);
    return price;
}
async function fetchSwapMid(s, quoteUsd) {
    let price = null;
    try {
        const taker = keeperKeypair.publicKey.toBase58();
        const build = (inMint, outMint, amount) => registry.jupFetch(`/swap/v2/build?inputMint=${inMint}&outputMint=${outMint}&amount=${amount}&slippageBps=50&taker=${taker}`);
        const quoteIn = BigInt(Math.max(1, Math.round((SWAP_MID_USD / quoteUsd) * 10 ** s.quoteDecimals)));
        const buy = await build(s.quoteMint, s.baseMint, quoteIn);
        const sell = await build(s.baseMint, s.quoteMint, buy.outAmount);
        const scale = 10 ** (s.baseDecimals - s.quoteDecimals);
        const buyPrice = (Number(buy.inAmount) / Number(buy.outAmount)) * scale;
        const sellPrice = (Number(sell.outAmount) / Number(sell.inAmount)) * scale;
        if (buyPrice > 0 && sellPrice > 0) price = Math.sqrt(buyPrice * sellPrice);
    } catch {
        // No route (or Jupiter is down): no price, as before.
    }
    return price;
}

const ammChart = new AmmChart({ summary: resolveMarket });
/** The best Manifest bid and ask for a pair, across its markets, with at least `minTokens` offered up to that price. */
function pairBookTop(baseMint, quoteMint, minTokens) {
    const bids = [], asks = [];
    for (const m of markets.marketsForPair(baseMint, quoteMint)) {
        const levels = markets.levels(m.address);
        if (!levels) continue;
        const flip = ([price, size]) => [1 / price, price * size];
        bids.push(...(m.baseMint === baseMint ? levels.bids : levels.asks.map(flip)));
        asks.push(...(m.baseMint === baseMint ? levels.asks : levels.bids.map(flip)));
    }
    const top = (side) => {
        let size = 0;
        for (const [price, amount] of side) if ((size += amount) >= minTokens) return price;
        return null;
    };
    return { bid: top(bids.sort((a, b) => b[0] - a[0])), ask: top(asks.sort((a, b) => a[0] - b[0])) };
}
/** Our own record of a pair's Manifest trades: [[minute, high, low, close, volume]]. */
const manifestMinutes = (baseMint, quoteMint) => markets.marketsForPair(baseMint, quoteMint)
    .filter(m => m.baseMint === baseMint)
    .flatMap(m => [...(trades.candles.get(m.address) || [])].map(([t, [, h, l, c, v]]) => [t, h, l, c, v]));
/** Pairs that move by hundredths of a percent: 'lst' (staked SOLs, or one against SOL), 'same' (two versions of one asset), or null. */
function barelyMoves(s) {
    const [base, quote] = [registry.display(s.baseMint), registry.display(s.quoteMint)];
    const staked = (t, mint) => t.kind === 'lst' || mint === SOL_MINT_ADDRESS;
    if (staked(base, s.baseMint) && staked(quote, s.quoteMint)) return 'lst';
    const same = base.usdPrice > 0 && quote.usdPrice > 0 && Math.abs(base.usdPrice / quote.usdPrice - 1) < 0.03;
    return same && (base.kind === 'stable') === (quote.kind === 'stable') ? 'same' : null;
}
const usdPrice = async (mint) => (await registry.getPrices([mint]))[mint] ?? null;
const realChart = new RealChart({
    summary: resolveMarket,
    manifestMinutes,
    book: pairBookTop,
    jupiter: (path) => registry.jupFetch(path),
    pools: new RealPools({
        poolsFor: (mint) => ammChart.poolsFor(mint),
        ohlcv: (...args) => ammChart.ohlcv(...args),
        manifestMinutes, book: pairBookTop, usdPrice,
    }),
    collect: async (s) => {
        const kind = barelyMoves(s);
        if (!kind) return null;
        const pair = await pickCollected(s, kind, (mint) => ammChart.poolsFor(mint), await usdPrice(s.baseMint));
        return pair && (pair.direct.length || pair.baseLeg) ? pair : null;
    },
    mid: async (market) => {
        const s = await resolveMarket(market);
        const quoteUsd = s && await usdPrice(s.quoteMint);
        return quoteUsd > 0 ? swapMidPrice(s, quoteUsd) : null;
    },
});
realChart.start();
const ledger = new Ledger(); // what moved into / out of SpotTerminal, for the tax exports
ledger.onAdd = (entry) => trades.recordOwnFill(entry);
const orders = new OrderService({
    markets, store: orderStore, keeperPubkey: keeperKeypair.publicKey, referencePrice, ledger, resolveMarket,
    jupiter: (path, init) => registry.jupFetch(path, init),
    usdPrices: (mints) => registry.getPrices(mints),
    chainAccount: (walletPk) => chainAccount(walletPk),
    onBooks: (walletPk) => onBooks(walletPk),
});
const keeper = new Keeper({ markets, store: orderStore, keypair: keeperKeypair, ledger });
orders.onPlaced = (id) => keeper.track(id);
orders.keeper = keeper;

// Pages open on a wallet hear about its orders the moment something changes (a fill, an expiry),
// instead of on their next refresh.
const walletPages = new Map(); // wallet -> Set of functions to call
orderStore.onChange = (o) => walletPages.get(o.wallet)?.forEach(fn => fn());

// ---------- push notifications for order events ----------
const notifier = new Notifier();
const orderWords = (o) => {
    const base = registry.display(o.baseMint).symbol, quote = registry.display(o.quoteMint).symbol;
    const size = Number(o.baseAtoms) / 10 ** o.baseDecimals;
    return { base, quote, size: size.toLocaleString('en-US', { maximumFractionDigits: 6 }), price: Number(o.price).toPrecision(6).replace(/\.?0+$/, '') };
};
keeper.on('claimed', (o) => {
    if (!o) return;
    const w = orderWords(o);
    const got = Number(o.claimAtoms) / 10 ** (o.proceedsIsBase ? o.baseDecimals : o.quoteDecimals);
    notifier.send(o.wallet, {
        title: `${o.side === 'buy' ? 'Buy' : 'Sell'} order filled`,
        body: `${o.side === 'buy' ? 'Bought' : 'Sold'} ${w.size} ${w.base} at ${w.price} ${w.quote}. ${got.toLocaleString('en-US', { maximumFractionDigits: 6 })} ${o.proceedsIsBase ? w.base : w.quote} sent to your wallet.`,
        url: `/trade/${o.market}`, tag: o.id,
    }).catch(() => {});
});
keeper.on('filled', (o) => {
    if (!o) return;
    const w = orderWords(o);
    notifier.send(o.wallet, {
        title: `${o.side === 'buy' ? 'Buy' : 'Sell'} order filled`,
        body: `${o.side === 'buy' ? 'Bought' : 'Sold'} ${w.size} ${w.base} at ${w.price} ${w.quote}. Tap Withdraw to move it to your wallet.`,
        url: `/trade/${o.market}`, tag: o.id,
    }).catch(() => {});
});
keeper.on('almostFilled', (o) => {
    if (!o) return;
    const w = orderWords(o);
    notifier.send(o.wallet, {
        title: `${o.side === 'buy' ? 'Buy' : 'Sell'} order filled`,
        body: `Your ${o.side} of ${w.size} ${w.base} at ${w.price} ${w.quote} filled, except a remainder too small for anyone to take. Tap Collect to move it to your wallet.`,
        url: `/trade/${o.market}`, tag: o.id,
    }).catch(() => {});
});
keeper.on('expired', (o) => {
    if (!o) return;
    const w = orderWords(o);
    notifier.send(o.wallet, {
        title: 'Order expired',
        body: `Your ${o.side} of ${w.size} ${w.base} at ${w.price} ${w.quote} expired. Tap Withdraw to get the funds back.`,
        url: `/trade/${o.market}`, tag: o.id,
    }).catch(() => {});
});
for (const event of ['claim_failed', 'closed']) {
    keeper.on(event, (o) => {
        if (!o) return;
        const w = orderWords(o);
        notifier.send(o.wallet, {
            title: 'Your order needs attention',
            body: `Your ${o.side} of ${w.size} ${w.base} at ${w.price} left the book without filling completely. Withdraw what's in the market from the Balances tab.`,
            url: `/trade/${o.market}`, tag: o.id,
        }).catch(() => {});
    });
}

markets.on('fills', (address, fills) => {
    const time = Date.now();
    for (const fill of fills) trades.addTrade(address, fill, time);
});

await markets.startScanning();
trades.importLedgerFills(ledger.entries);
// Token metadata for everything listed on Manifest (cached on disk after the first run).
registry.ensure([...new Set(markets.allSummaries().flatMap(s => [s.baseMint, s.quoteMint]))])
    .catch(err => log.warn('tokens', 'resolve_failed', { msg: err.message }));
keeper.start();
startLogRotation(path.join(config.root, 'logs'));
archer.start();
const gecko = new GeckoStats(markets);
gecko.start();

// ---------------------------------------------------------------------------

// 24h high/low for markets being viewed, from GeckoTerminal hourly bars plus our own fills,
// until our own candles cover a full day. Refreshed in the background; never blocks a request.
const hiLoCache = new Map(); // market -> { high, low, at }
function hiLo(address, st) {
    if (st.coverageHours >= 23) return { high: st.high24h, low: st.low24h };
    const hit = hiLoCache.get(address);
    // Refresh every 5 minutes; retry sooner if the last attempt produced nothing.
    const maxAge = hit?.high != null ? 5 * 60 * 1000 : 30 * 1000;
    if (!hit || Date.now() - hit.at > maxAge) {
        hiLoCache.set(address, { ...(hit || {}), at: Date.now() });
        const now = Math.floor(Date.now() / 1000);
        // Low priority so background 24h high/low refreshes never delay a visitor's chart.
        trades.bars(address, '60', now - 86400, now + 3600, { priority: 'low', waitMs: Infinity }).then(bars => {
            if (!bars.length) return;
            hiLoCache.set(address, {
                high: Math.max(...bars.map(b => b.high)),
                low: Math.min(...bars.map(b => b.low)),
                at: Date.now(),
            });
        }).catch(() => {});
    }
    const cached = hiLoCache.get(address);
    return {
        high: cached?.high != null ? Math.max(cached.high, st.high24h ?? -Infinity) : st.high24h,
        low: cached?.low != null ? Math.min(cached.low, st.low24h ?? Infinity) : st.low24h,
    };
}

/**
 * What kind of market: 'stable' (a stablecoin priced in anything, or a pegged pair of the same
 * asset such as cbBTC/WBTC or PAXG/XAUt0), 'stock' (a tokenized stock), 'lst' (a liquid staking
 * token, or SOL priced in one), or 'token' (everything else: the default list).
 */
function marketCategory(base, quote, baseMint) {
    if (base.kind === 'stable') return 'stable';
    if (base.kind === 'stock') return 'stock';
    if (base.kind === 'lst' || (quote.kind === 'lst' && baseMint === SOL_MINT_ADDRESS)) return 'lst';
    // Same asset on both sides (not a $1 token against a stablecoin, which is an ordinary market).
    if (quote.kind !== 'stable' && base.usdPrice > 0 && quote.usdPrice > 0 && Math.abs(base.usdPrice / quote.usdPrice - 1) < 0.03) return 'stable';
    return 'token';
}
const SOL_MINT_ADDRESS = 'So11111111111111111111111111111111111111112';
const MARKET_CATEGORIES = new Set(['token', 'stable', 'stock', 'lst']);

function marketView(s, { withHiLo = false } = {}) {
    const base = registry.display(s.baseMint);
    const quote = registry.display(s.quoteMint);
    const st = trades.stats(s.address);
    // No trade yet: the mid, but only of a tight book. Across a wide spread (a 0.24 bid under a
    // 0.41 ask) it's a price nobody traded at, and the page would open on an empty Manifest chart.
    const mid = s.bestBid && s.bestAsk && s.bestAsk / s.bestBid <= 1.1 ? (s.bestBid + s.bestAsk) / 2 : null;
    const last = st.last ?? mid;
    // Our own counters are exact once they span a day; until then use GeckoTerminal's 24h figures.
    const ownFullDay = (s.volumeWindowHours ?? 0) >= 23;
    const gt = gecko.get(s.address);
    let volume24hQuote = s.volume24hAtoms != null ? s.volume24hAtoms / 10 ** s.quoteDecimals : null;
    let volume24hUsd = volume24hQuote != null && quote.usdPrice ? volume24hQuote * quote.usdPrice : null;
    if (!ownFullDay && gt?.volume24hUsd != null) {
        volume24hUsd = gt.volume24hUsd;
        volume24hQuote = quote.usdPrice ? gt.volume24hUsd / quote.usdPrice : null;
    }
    const ownChange = st.open24h && last && st.coverageHours >= 23 ? last / st.open24h - 1 : null;
    return {
        address: s.address,
        venue: s.venue,
        symbol: `${base.symbol}/${quote.symbol}`,
        category: marketCategory(base, quote, s.baseMint),
        base: { mint: s.baseMint, symbol: base.symbol, name: base.name, icon: base.icon, decimals: s.baseDecimals, verified: base.verified, usdPrice: base.usdPrice, mcap: base.mcap },
        quote: { mint: s.quoteMint, symbol: quote.symbol, name: quote.name, icon: quote.icon, decimals: s.quoteDecimals, verified: quote.verified, usdPrice: quote.usdPrice },
        bestBid: s.bestBid,
        bestAsk: s.bestAsk,
        last,
        change24h: ownChange ?? gt?.change24h ?? (st.open24h && last ? last / st.open24h - 1 : null),
        ...(withHiLo ? (({ high, low }) => ({ high24h: high, low24h: low }))(hiLo(s.address, st)) : { high24h: st.high24h, low24h: st.low24h }),
        volume24hQuote,
        volume24hUsd,
        volumeWindowHours: ownFullDay || gt?.volume24hUsd == null ? (s.volumeWindowHours ?? null) : 24,
        orders: s.bidCount + s.askCount,
    };
}

/** Aggregated book with sub-cent dust levels removed. */
const MAX_ARCHER_PAIR_MARKETS = 3;
const archerPairMarkets = (s) => archer.marketsForPair(s.baseMint, s.quoteMint).slice(0, MAX_ARCHER_PAIR_MARKETS);

/** Archer trades for this pair, in the primary market's orientation, dust filtered. */
function archerTradesFor(s, list, archerMarket) {
    const inverted = archerMarket.baseMint !== s.baseMint;
    const quoteUsd = registry.cachedPrice(s.quoteMint);
    const minQuote = quoteUsd ? MIN_TRADE_USD / quoteUsd : 0;
    return list.map(t => (inverted
        ? { ...t, price: 1 / t.price, size: t.quote, quote: t.size, side: t.side === 'buy' ? 'sell' : 'buy' }
        : t)).filter(t => t.price * t.size >= minQuote);
}

function bookFor(s, depth) {
    const quoteUsd = registry.cachedPrice(s.quoteMint);
    const extra = archerPairMarkets(s).map(m => ({ venue: 'archer', market: m.address, baseMint: m.baseMint, levels: archer.levels(m.address) }));
    return aggregateBook(markets, s, depth, quoteUsd ? 0.01 / quoteUsd : 0, extra);
}

function requireMarket(req, res) {
    const s = markets.summary(req.params.address);
    if (!s) {
        res.status(404).json({ error: 'Market not found' });
        return null;
    }
    return s;
}
/** requireMarket for the routes that also serve a no-market pair (price, chart, token warnings). */
async function requireMarketOrPair(req, res) {
    const s = await resolveMarket(req.params.address);
    if (!s) res.status(404).json({ error: 'Market not found' });
    return s;
}

/** A no-market pair as the frontend sees a market: Jupiter's price, no book, no stats of its own. */
function pairView(s, reference = null) {
    const base = registry.display(s.baseMint);
    const quote = registry.display(s.quoteMint);
    const last = reference ?? (base.usdPrice > 0 && quote.usdPrice > 0 ? base.usdPrice / quote.usdPrice : null);
    return {
        address: s.address,
        venue: null,
        noMarket: true,
        symbol: `${base.symbol}/${quote.symbol}`,
        category: marketCategory(base, quote, s.baseMint),
        base: { mint: s.baseMint, symbol: base.symbol, name: base.name, icon: base.icon, decimals: s.baseDecimals, verified: base.verified, usdPrice: base.usdPrice },
        quote: { mint: s.quoteMint, symbol: quote.symbol, name: quote.name, icon: quote.icon, decimals: s.quoteDecimals, verified: quote.verified, usdPrice: quote.usdPrice },
        bestBid: null, bestAsk: null, last,
        change24h: null, high24h: null, low24h: null, volume24hQuote: null, volume24hUsd: null, volumeWindowHours: null,
        orders: 0,
    };
}

const app = express();
// One address for search engines and links: www.spotterminal.com -> spotterminal.com.
app.use((req, res, next) => {
    const host = req.get('host') || '';
    if (host.startsWith('www.')) return res.redirect(301, `https://${host.slice(4)}${req.originalUrl}`);
    next();
});
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

// ---------- per-IP limits (each of these costs RPC credits) ----------
// Behind nginx (direct origin), nginx strips CF-* headers and sets X-Real-IP / X-Forwarded-For to $remote_addr.
const clientIp = (req) => {
    const xReal = req.headers['x-real-ip'];
    if (typeof xReal === 'string' && xReal.trim()) return xReal.trim();
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
    return String(req.socket.remoteAddress || 'unknown');
};
const buckets = new Map(); // `${name}|${ip}` -> { count, resetAt }
// Forget expired counters, so IPs aren't kept in memory past their window (the Privacy Policy says so).
setInterval(() => {
    const now = Date.now();
    for (const [key, b] of buckets) if (now >= b.resetAt) buckets.delete(key);
}, 60_000).unref();
function rateLimit(name, max, windowMs) {
    return (req, res, next) => {
        const key = `${name}|${clientIp(req)}`;
        const now = Date.now();
        let b = buckets.get(key);
        if (!b || now >= b.resetAt) buckets.set(key, (b = { count: 0, resetAt: now + windowMs }));
        if (++b.count > max) {
            res.set('Retry-After', String(Math.ceil((b.resetAt - now) / 1000)));
            return res.status(429).json({ error: 'Too many requests, slow down a little.' });
        }
        next();
    };
}
setInterval(() => {
    const now = Date.now();
    for (const [k, b] of buckets) if (now >= b.resetAt) buckets.delete(k);
}, 60_000).unref();
const streamsPerIp = new Map();
const MAX_STREAMS_PER_IP = 8;

app.use('/api', (req, res, next) => {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    next();
});

app.get('/api/config', (req, res) => {
    res.json({ keeper: keeperKeypair.publicKey.toBase58(), resolutions: SUPPORTED_RESOLUTIONS });
});

// Manifest is permissionless, so a pair often has several markets (market makers and bots open
// their own). The list shows one row per pair: the busiest market (where the trade page opens and
// orders rest; its book merges the others), with the pair's combined volume and order count.
// `pairMarkets` lists them all (for favourites). "Last" is a real trade price, else the mid of the
// pair's best bid and ask when they're within 10% (a lone market's mid across a wide spread, e.g.
// a bid of 0.004 under an ask of 0.025, isn't a price anyone traded at).
function groupPairs(list) {
    const groups = new Map();
    for (const m of list) {
        const key = `${m.base.mint}|${m.quote.mint}`;
        const g = groups.get(key);
        if (!g) groups.set(key, { ...m, pairMarkets: [m.address], marketCount: 1, members: [m] });
        else {
            g.pairMarkets.push(m.address);
            g.marketCount++;
            g.members.push(m);
            g.orders += m.orders;
            if (m.volume24hUsd != null) g.volume24hUsd = (g.volume24hUsd ?? 0) + m.volume24hUsd;
        }
    }
    return [...groups.values()].map(({ members, ...g }) => {
        const traded = members.map(m => trades.stats(m.address).last).find(v => v != null);
        const bid = Math.max(...members.map(m => m.bestBid ?? -Infinity));
        const ask = Math.min(...members.map(m => m.bestAsk ?? Infinity));
        const mid = bid > 0 && ask < Infinity && ask / bid <= 1.1 ? (bid + ask) / 2 : null;
        return { ...g, last: traded ?? mid };
    });
}

// A market is listed while it has orders, and for a day after it traded: one whose only order just
// filled would otherwise vanish from the list.
const LISTED_VOLUME_USD = 1;
const inUse = (view) => view.orders > 0 || view.volume24hUsd >= LISTED_VOLUME_USD;
const isActive = (s) => s.bidCount + s.askCount > 0
    || ((s.volume24hAtoms > 0 || gecko.get(s.address)?.volume24hUsd > 0) && inUse(marketView(s)));

app.get('/api/markets', (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const limit = Math.min(500, Number(req.query.limit) || 200);
    const exactHit = (s) => q && (s.baseMint === req.query.q || s.quoteMint === req.query.q || s.address === req.query.q);
    // ?addresses=a,b,c: exactly those markets (favourites), whatever their activity.
    if (req.query.addresses) {
        const wanted = String(req.query.addresses).split(',').slice(0, 100);
        res.set('Cache-Control', 'no-cache');
        return res.json({ markets: wanted.map(a => markets.summary(a)).filter(Boolean).map(marketView) });
    }
    // A search also finds markets with no orders yet, so nobody is sent to create a market that
    // exists: those of a verified token whose symbol or name matches ("WIFE", "jupiter"), and any
    // market searched by its exact mint or address. (Unverified look-alikes only show with orders.)
    const searchedEmpty = (s) => {
        if (!q) return false;
        if (exactHit(s)) return true;
        const t = registry.get(s.baseMint);
        if (!t?.verified) return false;
        // Typed as a pair ("JupSOL/JitoSOL").
        if (q.includes('/') && `${t.symbol}/${registry.display(s.quoteMint).symbol}`.toLowerCase().includes(q)) return true;
        return (t.symbol || '').toLowerCase().includes(q) || (t.name || '').toLowerCase().includes(q);
    };
    let list = markets.allSummaries().filter(s => isActive(s) || searchedEmpty(s)).map(marketView);
    if (q) {
        list = list.filter(m => m.symbol.toLowerCase().includes(q) || (m.base.name || '').toLowerCase().includes(q)
            || m.base.mint === req.query.q || m.quote.mint === req.query.q || m.address === req.query.q);
    }
    // ?quote=<mint>: only pairs quoted in that token (the SOL / USDC filter).
    if (req.query.quote) list = list.filter(m => m.quote.mint === req.query.quote);
    // ?category=token|stable|stock|lst: the default list leaves out stablecoin, stock and LST pairs,
    // which would otherwise fill the top; they have their own chips. A search looks across all of them.
    if (!q && MARKET_CATEGORIES.has(req.query.category)) list = list.filter(m => m.category === req.query.category);
    // Exact token matches first (so "JUP" finds JUP before JupSOL), then verified pairs with
    // real 24h activity.
    const exact = (m) => Number(!!q && (m.base.symbol.toLowerCase() === q || m.base.mint === req.query.q));
    const rank = (a, b) =>
        (exact(b) - exact(a)) ||
        (Number(inUse(b)) - Number(inUse(a))) ||
        (Number(b.base.verified && b.quote.verified) - Number(a.base.verified && a.quote.verified)) ||
        ((b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0)) || (b.orders - a.orders);
    list.sort(rank);
    // A search for one market's address shows that market itself. Pairs rank by their combined
    // volume (each led by its busiest market, which the sort above put first).
    if (!list.some(m => m.address === req.query.q)) list = groupPairs(list).sort(rank);
    res.set('Cache-Control', 'public, max-age=5');
    res.json({ markets: list.slice(0, limit), total: list.length });
});

const pairLimit = rateLimit('pair', 60, 60_000); // a new pair may cost token lookups
app.get('/api/markets/:address', (req, res, next) => (markets.summary(req.params.address) ? next() : pairLimit(req, res, next)), async (req, res) => {
    if (markets.summary(req.params.address)) return res.json(marketView(markets.summary(req.params.address), { withHiLo: true }));
    const s = await requireMarketOrPair(req, res);
    if (!s) return;
    // The pair got a Manifest market since the link was made: that market (the page switches to it).
    const existing = markets.marketsForPair(s.baseMint, s.quoteMint).find(m => m.baseMint === s.baseMint);
    if (existing) return res.json(marketView(existing, { withHiLo: true }));
    const reference = await referencePrice(s.address).catch(() => null);
    res.set('Cache-Control', 'no-cache');
    res.json(pairView(s, reference));
});

app.get('/api/markets/:address/book', (req, res) => {
    const s = requireMarket(req, res);
    if (!s) return;
    res.set('Cache-Control', 'no-cache');
    res.json(bookFor(s, Number(req.query.depth) || 60));
});

app.get('/api/markets/:address/reference', rateLimit('reference', 60, 60_000), async (req, res) => {
    if (!await requireMarketOrPair(req, res)) return;
    try {
        res.set('Cache-Control', 'no-cache');
        res.json({ price: await referencePrice(req.params.address), source: 'Jupiter', at: Date.now() });
    } catch {
        res.json({ price: null, source: 'Jupiter', at: Date.now() });
    }
});

// Token safety warnings for the order form (unverified tokens only; see tokens/tokenRisk.js).
app.get('/api/markets/:address/risk', rateLimit('risk', 30, 60_000), async (req, res) => {
    const s = await requireMarketOrPair(req, res);
    if (!s) return;
    try {
        const v = s.noMarket ? pairView(s) : marketView(s);
        const [base, quote] = await Promise.all([
            tokenWarnings(registry, s.baseMint, v.base.symbol),
            tokenWarnings(registry, s.quoteMint, v.quote.symbol),
        ]);
        res.set('Cache-Control', 'public, max-age=60');
        res.json({ base, quote });
    } catch (err) {
        log.warn('api', 'risk_failed', { market: short(s.address), msg: err.message });
        res.json({ base: [], quote: [], error: 'Could not check the tokens' });
    }
});

const TRADES_WAIT_MS = 2500;
app.get('/api/markets/:address/trades', async (req, res) => {
    const s = requireMarket(req, res);
    if (!s) return;
    const limit = Math.min(200, Number(req.query.limit) || 60);
    // Trades from before our own record, only for a market that traded today (each costs a request
    // of a small shared budget). If it's slow, the page gets them on its stream.
    if (s.volume24hAtoms > 0 || gecko.get(s.address)?.volume24hUsd > 0) {
        const filling = trades.backfill(s.address);
        if (!trades.recentTrades(s.address, 1).length) await Promise.race([filling, new Promise(r => setTimeout(r, TRADES_WAIT_MS))]);
    }
    // Archer's recent trades for the pair, when someone is watching it (the stream is subscribed).
    const archerTrades = archerPairMarkets(s).flatMap(m => archerTradesFor(s, archer.recentTrades(m.address), m));
    const merged = [...trades.recentTrades(req.params.address, limit), ...archerTrades].sort((a, b) => b.time - a.time).slice(0, limit);
    res.json({ trades: merged });
});

// The all-Solana chart (most active pool anywhere, via GeckoTerminal): marketdata/ammChart.js.
app.get('/api/markets/:address/amm-source', rateLimit('candles', 60, 60_000), async (req, res) => {
    if (!await requireMarketOrPair(req, res)) return;
    try {
        res.json({ source: await ammChart.chartSource(req.params.address) });
    } catch (err) {
        log.warn('amm-chart', 'source_failed', { market: short(req.params.address), msg: err.message });
        res.status(502).json({ error: 'Market data provider unavailable, try again shortly.' });
    }
});
app.get('/api/markets/:address/amm-candles', rateLimit('candles', 60, 60_000), async (req, res) => {
    if (!await requireMarketOrPair(req, res)) return;
    const { resolution, from, to } = req.query;
    const countBack = Math.min(1000, Math.max(0, Number(req.query.countBack) || 0));
    try {
        res.json(await ammChart.bars(req.params.address, resolution, Number(from), Number(to), countBack));
    } catch (err) {
        log.warn('amm-chart', 'candles_failed', { market: short(req.params.address), msg: err.message });
        res.status(502).json({ error: 'Market data provider unavailable, try again shortly.' });
    }
});

// The "Real trades" chart (marketdata/realChart.js, realPools.js): direct trades plus the price through SOL.
app.get('/api/markets/:address/real-candles', rateLimit('candles', 60, 60_000), async (req, res) => {
    if (!await requireMarketOrPair(req, res)) return;
    const { resolution, from, to } = req.query;
    const countBack = Math.min(1000, Math.max(0, Number(req.query.countBack) || 0));
    try {
        const bars = await realChart.bars(req.params.address, resolution, Number(from), Number(to), countBack);
        if (!bars) return res.status(404).json({ error: 'Market not found' });
        res.json({ bars });
    } catch (err) {
        log.warn('real-chart', 'candles_failed', { market: short(req.params.address), msg: err.message });
        res.status(502).json({ error: 'Market data provider unavailable, try again shortly.' });
    }
});
app.get('/api/markets/:address/real-price', rateLimit('reference', 60, 60_000), async (req, res) => {
    if (!await requireMarketOrPair(req, res)) return;
    res.set('Cache-Control', 'no-cache');
    res.json({ price: await realChart.livePrice(req.params.address).catch(() => null), at: Date.now() });
});

// The Manifest orders behind one order-book row (price range [lo, hi]), with their traders'
// wallets: the order book's "message this trader" links (W2W Chat). All of it is public on chain.
app.get('/api/markets/:address/orders-at', rateLimit('orders-at', 60, 60_000), (req, res) => {
    const s = requireMarket(req, res);
    if (!s) return;
    const side = req.query.side === 'bid' ? 'bid' : req.query.side === 'ask' ? 'ask' : null;
    const lo = Number(req.query.lo), hi = Number(req.query.hi);
    if (!side || !(lo > 0) || !(hi >= lo)) return res.status(400).json({ error: 'side, lo and hi are required' });
    res.set('Cache-Control', 'no-cache');
    res.json({ orders: ordersAt(markets, s, side, lo, hi) });
});

app.get('/api/markets/:address/candles', rateLimit('candles', 60, 60_000), async (req, res) => {
    if (!requireMarket(req, res)) return;
    const { resolution, from, to } = req.query;
    const countBack = Math.min(1000, Math.max(0, Number(req.query.countBack) || 0));
    try {
        res.json({ bars: await trades.bars(req.params.address, resolution, Number(from), Number(to), { countBack }) });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Live stream for one market: book snapshots (throttled), trades, ticker.
app.get('/api/stream', (req, res) => {
    const address = String(req.query.market || '');
    const s = markets.summary(address);
    if (!s) return res.status(404).end();
    const ip = clientIp(req);
    if ((streamsPerIp.get(ip) || 0) >= MAX_STREAMS_PER_IP) return res.status(429).end();
    streamsPerIp.set(ip, (streamsPerIp.get(ip) || 0) + 1);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    const release = markets.subscribe(address);
    const pairMarkets = markets.marketsForPair(s.baseMint, s.quoteMint).slice(0, 5).map(m => m.address).filter(a => a !== address);
    const releasePair = pairMarkets.map(a => markets.subscribe(a));
    const archerMarkets = archerPairMarkets(s).map(m => m.address);
    const releaseArcher = archerMarkets.map(a => archer.subscribe(a));
    let bookTimer = null;
    const pushBook = () => {
        bookTimer = null;
        send('book', bookFor(markets.summary(address), 60));
    };
    const onUpdate = (a) => {
        if ((a === address || pairMarkets.includes(a) || archerMarkets.includes(a)) && !bookTimer) bookTimer = setTimeout(pushBook, 200);
    };
    const onTrade = (m, trade) => {
        if (m === address) send('trade', trade);
    };
    markets.on('update', onUpdate);
    archer.on('update', onUpdate);
    const onArcherTrades = (a, list, isSnapshot) => {
        const m = archer.markets.get(a);
        if (!m || !archerMarkets.includes(a)) return;
        const converted = archerTradesFor(s, list, m);
        if (isSnapshot) send('trades', converted); else for (const t of converted) send('trade', t);
    };
    archer.on('trades', onArcherTrades);
    trades.on('trade', onTrade);
    const onBackfill = (m, older) => { if (m === address) send('trades', older.slice(0, 80)); };
    trades.on('backfill', onBackfill);
    pushBook();
    const ticker = setInterval(() => send('ticker', marketView(markets.summary(address), { withHiLo: true })), 5000);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);

    req.on('close', () => {
        const left = (streamsPerIp.get(ip) || 1) - 1;
        if (left > 0) streamsPerIp.set(ip, left); else streamsPerIp.delete(ip);
        markets.off('update', onUpdate);
        archer.off('update', onUpdate);
        archer.off('trades', onArcherTrades);
        trades.off('trade', onTrade);
        trades.off('backfill', onBackfill);
        clearTimeout(bookTimer);
        clearInterval(ticker);
        clearInterval(ping);
        release();
        releasePair.forEach(r => r());
        releaseArcher.forEach(r => r());
    });
});

const accountStreamsPerIp = new Map();
app.get('/api/account/stream', (req, res) => {
    let wallet;
    try {
        wallet = new PublicKey(String(req.query.wallet)).toBase58();
    } catch {
        return res.status(400).end();
    }
    const ip = clientIp(req);
    if ((accountStreamsPerIp.get(ip) || 0) >= MAX_STREAMS_PER_IP) return res.status(429).end();
    accountStreamsPerIp.set(ip, (accountStreamsPerIp.get(ip) || 0) + 1);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': ok\n\n');
    // One change is several saves in a row: tell the page once.
    let timer = null;
    const changed = () => { timer ??= setTimeout(() => { timer = null; res.write('event: orders\ndata: {}\n\n'); }, 300); };
    if (!walletPages.has(wallet)) walletPages.set(wallet, new Set());
    walletPages.get(wallet).add(changed);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
        const left = (accountStreamsPerIp.get(ip) || 1) - 1;
        if (left > 0) accountStreamsPerIp.set(ip, left); else accountStreamsPerIp.delete(ip);
        clearTimeout(timer);
        clearInterval(ping);
        const pages = walletPages.get(wallet);
        pages?.delete(changed);
        if (!pages?.size) walletPages.delete(wallet);
    });
});

// Account view for one wallet on one market: wallet balances, balances held in the market, orders.
app.get('/api/account', rateLimit('account', 40, 60_000), async (req, res) => {
    let walletPk;
    try {
        walletPk = new PublicKey(String(req.query.wallet));
    } catch {
        return res.status(400).json({ error: 'Invalid wallet' });
    }
    const wallet = walletPk.toBase58();
    const address = String(req.query.market || '');
    const s = markets.summary(address) || (isPairId(address) ? await pairSummary(address) : null);
    judgeFills(wallet);
    const out = { orders: orderStore.forWallet(wallet).slice(0, 100).map(publicOrder), wallet: null, inMarket: null };
    // An order being replaced by an edit right now: the new one stands for it already.
    for (const o of out.orders) {
        const old = o.replaces && o.status !== 'failed' && out.orders.find(r => r.id === o.replaces);
        if (old) old.replacedBy ||= o.id;
    }
    out.orders.sort((a, b) => b.createdAt - a.createdAt);
    if (s) {
        const market = markets.get(address);
        const walletBalances = await walletTokenBalances(walletPk, [s.baseMint, s.quoteMint], { [s.baseMint]: s.baseDecimals, [s.quoteMint]: s.quoteDecimals });
        out.wallet = { base: walletBalances[s.baseMint] ?? 0, quote: walletBalances[s.quoteMint] ?? 0 };
        if (market?.hasSeat(walletPk)) {
            out.inMarket = {
                base: Number(market.getWithdrawableBalanceAtoms(walletPk, true)) / 10 ** s.baseDecimals,
                quote: Number(market.getWithdrawableBalanceAtoms(walletPk, false)) / 10 ** s.quoteDecimals,
            };
        }
    }
    // Mark which open orders are still resting, with how much is left, in every market (the
    // order list shows them all, whichever market is open). The keeper watches every market with
    // an open order, so their books are loaded.
    const restingIn = new Map(); // market -> Map(sequenceNumber -> base tokens left)
    for (const o of out.orders) {
        if (!o.sequenceNumber || !(o.status === 'open' || o.status === 'expired')) continue;
        const m = markets.get(o.market);
        if (!m) continue;
        if (!restingIn.has(o.market)) {
            restingIn.set(o.market, new Map([...m.bids(), ...m.asks()].map(r => [r.sequenceNumber.toString(), Number(r.numBaseTokens)])));
        }
        const resting = restingIn.get(o.market);
        // An order newer than our copy of the market isn't in it yet: unknown, not "filled".
        const dataSlot = markets.dataSlots.get(o.market) ?? 0;
        if (resting.has(o.sequenceNumber)) o.remaining = resting.get(o.sequenceNumber);
        else if (!(o.placeSlot && o.placeSlot > dataSlot)) o.remaining = 0;
    }
    const chainOrders = chainOnlyOrders(walletPk, out.orders);
    out.orders.push(...chainOrders);
    // In how many markets Collect all would find something (0: nothing to collect).
    const targets = orders.collectTargets(walletPk, { seats: seatMarkets(walletPk), orders: chainOrders });
    out.collectable = targets.length;
    // What can be collected without touching any order, by market: [{ symbol, amount }].
    out.waiting = {};
    for (const { market, free } of targets) {
        const m = markets.summary(market);
        const tokens = [[free.base, m.baseMint, m.baseDecimals], [free.quote, m.quoteMint, m.quoteDecimals]].filter(([atoms]) => atoms > 0n)
            .map(([atoms, mint, decimals]) => ({ symbol: registry.display(mint).symbol, amount: Number(atoms) / 10 ** decimals }));
        if (tokens.length) out.waiting[market] = tokens;
    }
    res.set('Cache-Control', 'no-cache');
    res.json(out);
});

// Record any fill our copy of the markets already shows, so an answer never offers to collect money
// from an order it still lists as open.
function judgeFills(wallet) {
    const open = orderStore.forWallet(wallet).filter(o => o.status === 'open');
    for (const address of new Set(open.map(o => o.market))) orders.outcomeUnknown(wallet, address);
}

// The chain is the record of what's open: every Manifest market lists each resting order with
// its trader. Orders of this wallet that this server has no record of (placed through another
// SpotTerminal, another app, or with this server's data lost) are listed from there, marked
// `source: 'chain'`: they can be cancelled here.
const SEAT_CACHE_MS = 60_000;
const seatCache = new Map(); // wallet -> { at, markets: [address] }
function seatMarkets(walletPk) {
    const wallet = walletPk.toBase58();
    const hit = seatCache.get(wallet);
    if (hit && Date.now() - hit.at < SEAT_CACHE_MS) return hit.markets;
    const list = [];
    for (const [address, market] of markets.markets) if (market.hasSeat(walletPk)) list.push(address);
    seatCache.set(wallet, { at: Date.now(), markets: list });
    if (seatCache.size > 2000) seatCache.delete(seatCache.keys().next().value);
    return list;
}

function chainOnlyOrders(walletPk, known) {
    const wallet = walletPk.toBase58();
    const knownKeys = new Set(known.filter(o => o.sequenceNumber).map(o => `${o.market}:${o.sequenceNumber}`));
    const out = [];
    for (const address of seatMarkets(walletPk)) {
        const s = markets.summary(address);
        if (!s) continue;
        const { bids, asks } = markets.allOrdersBySide(address);
        for (const [side, list] of [['buy', bids], ['sell', asks]]) {
            for (const r of list) {
                if (!r.trader.equals(walletPk)) continue;
                const seq = r.sequenceNumber.toString();
                if (knownKeys.has(`${address}:${seq}`)) continue;
                const lastValidSlot = Number(r.lastValidSlot) || 0;
                const left = Number(r.numBaseTokens);
                out.push({
                    id: `chain:${address}:${seq}`,
                    source: 'chain',
                    wallet,
                    market: address,
                    symbol: `${registry.display(s.baseMint).symbol}/${registry.display(s.quoteMint).symbol}`,
                    baseMint: s.baseMint,
                    quoteMint: s.quoteMint,
                    side,
                    isBid: side === 'buy',
                    price: r.tokenPrice,
                    size: left,
                    remaining: left,
                    sequenceNumber: seq,
                    status: lastValidSlot && lastValidSlot < markets.slot ? 'expired' : 'open',
                    createdAt: null,
                });
            }
        }
    }
    return out;
}

// The wallet's history from its own transactions on-chain (history/chainHistory.js): Manifest orders
// placed through any app and Jupiter swaps, and the payout accounts it set up. The first request
// starts a background scan (the last HISTORY_DAYS days); poll until `scan.done`.
const chainHistory = new ChainHistory();
const payoutCheck = new Map(); // wallet -> { at, key, accounts }
async function livePayoutAccounts(walletPk, addresses) {
    const wallet = walletPk.toBase58();
    const key = addresses.join(',');
    const hit = payoutCheck.get(wallet);
    if (hit && hit.key === key && Date.now() - hit.at < 60_000) return hit.accounts;
    const infos = addresses.length ? await connection.getMultipleAccountsInfo(addresses.map(a => new PublicKey(a)), 'confirmed') : [];
    const known = new Set(orderStore.noncesFor(wallet));
    const accounts = [];
    addresses.forEach((address, i) => {
        const info = infos[i];
        if (!info || !info.owner.equals(SystemProgram.programId) || info.data.length !== NONCE_ACCOUNT_LENGTH) return;
        if (!NonceAccount.fromAccountData(info.data).authorizedPubkey.equals(walletPk)) return;
        accounts.push({ address, lamports: info.lamports, knownHere: known.has(address) });
    });
    payoutCheck.set(wallet, { at: Date.now(), key, accounts });
    if (payoutCheck.size > 2000) payoutCheck.delete(payoutCheck.keys().next().value);
    return accounts;
}

// What the books in memory say about a wallet: no RPC calls.
function onBooks(walletPk) {
    return { orders: chainOnlyOrders(walletPk, orderStore.forWallet(walletPk.toBase58())), seats: seatMarkets(walletPk) };
}

// Payout accounts and open orders of a wallet that only the chain knows about, for the Account
// page's close button (orders/orderService.js). The payout accounts come from the history scan,
// so they can show up a little after the first visit (`scan.done`).
async function chainAccount(walletPk) {
    const wallet = walletPk.toBase58();
    const h = chainHistory.get(wallet);
    const d = deriveHistory(h.items, { markets, wallet, fills: h.fills, decimals: m => registry.display(m).decimals, symbol: m => registry.display(m).symbol });
    return {
        nonces: d.payoutAccounts,
        orders: chainOnlyOrders(walletPk, orderStore.forWallet(wallet)),
        scan: { scanning: h.scanning, done: h.done },
    };
}

app.get('/api/history', rateLimit('account', 40, 60_000), async (req, res) => {
    let walletPk;
    try {
        walletPk = new PublicKey(String(req.query.wallet));
    } catch {
        return res.status(400).json({ error: 'Invalid wallet' });
    }
    try {
        const h = chainHistory.get(walletPk.toBase58());
        await registry.ensure(h.items.flatMap(i => (i.swap ? [i.swap.inMint, i.swap.outMint] : [])));
        const display = (m) => registry.display(m);
        const d = deriveHistory(h.items, { markets, wallet: walletPk.toBase58(), fills: h.fills, decimals: m => display(m).decimals, symbol: m => display(m).symbol });
        res.set('Cache-Control', 'no-cache');
        res.json({
            orders: d.orders,
            trades: d.trades,
            payoutAccounts: await livePayoutAccounts(walletPk, d.payoutAccounts).catch(() => []),
            scan: { scanning: h.scanning, done: h.done, scanned: h.scanned, sinceDays: h.sinceDays },
        });
    } catch (err) {
        log.warn('api', 'history_failed', { wallet: short(walletPk.toBase58()), msg: errorDetail(err) });
        res.status(502).json({ error: 'Could not read the history.' });
    }
});

/**
 * The wallet's own trades of one pair, newest first, in the pair's orientation: every fill of its
 * orders here, plus what the chain shows (orders placed through other apps, one row each, market
 * orders on Manifest, and Jupiter swaps).
 */
function walletTrades(wallet, s) {
    const h = chainHistory.get(wallet);
    const d = deriveHistory(h.items, { markets, wallet, fills: h.fills, decimals: m => registry.display(m).decimals, symbol: () => '' });
    const recorded = new Set(orderStore.forWallet(wallet).filter(o => o.sequenceNumber).map(o => `${o.market}:${o.sequenceNumber}`));
    const decimals = { [s.baseMint]: s.baseDecimals, [s.quoteMint]: s.quoteDecimals };
    const fills = new Map(); // market (null: read from the chain) -> fills
    for (const { at, market = null, trade: t } of taxEntries(wallet).entries) {
        if (!t || !(t.baseMint in decimals)) continue;
        if (!fills.has(market)) fills.set(market, []);
        fills.get(market).push({ ...t, time: at, size: Number(t.baseAtoms) / 10 ** decimals[t.baseMint] });
    }
    const all = [
        ...[...fills].flatMap(([market, list]) => (market ? matchFills(list, trades.recentTrades(market, Infinity)) : list)),
        ...d.orders.filter(o => o.app !== 'SpotTerminal' && o.filled > 0 && !recorded.has(`${o.market}:${o.sequenceNumber}`))
            .map(o => ({ ...o, time: o.closedAt ?? o.createdAt, size: o.filled, signature: null })),
        ...d.trades.map((t) => {
            const { baseMint, quoteMint } = t.baseMint ? t : markets.summary(t.market);
            return { ...t, baseMint, quoteMint, time: t.createdAt };
        }),
    ];
    const out = [];
    for (const t of all) {
        const { time, price, size, side } = t;
        if (!(price > 0) || !(size > 0)) continue;
        const extra = { ...(t.signature ? { signature: t.signature } : {}), ...(t.venue === 'jupiter' ? { via: 'jupiter' } : {}) };
        if (t.baseMint === s.baseMint && t.quoteMint === s.quoteMint) out.push({ time, price, size, side, ...extra });
        else if (t.baseMint === s.quoteMint && t.quoteMint === s.baseMint) out.push({ time, price: 1 / price, size: size * price, side: side === 'buy' ? 'sell' : 'buy', ...extra });
    }
    return { trades: out.sort((a, b) => b.time - a.time), done: h.done };
}
app.get('/api/account/trades', rateLimit('account', 40, 60_000), async (req, res) => {
    let wallet;
    try {
        wallet = new PublicKey(String(req.query.wallet)).toBase58();
    } catch {
        return res.status(400).json({ error: 'Invalid wallet' });
    }
    try {
        const s = await resolveMarket(String(req.query.market || ''));
        if (!s) return res.status(404).json({ error: 'Market not found' });
        const { trades: mine, done } = walletTrades(wallet, s);
        res.set('Cache-Control', 'no-cache');
        res.json({ trades: mine.slice(0, 300), done });
    } catch (err) {
        log.warn('api', 'wallet_trades_failed', { wallet: short(wallet), msg: errorDetail(err) });
        res.status(502).json({ error: 'Could not read your trades.' });
    }
});

function publicOrder(o) {
    const { claimTx, nearClaimTx, ...rest } = o;
    const symbol = `${registry.display(o.baseMint).symbol}/${registry.display(o.quoteMint).symbol}`;
    return { ...rest, symbol, ...orderTotals(orderStore, o) };
}

const NATIVE = 'So11111111111111111111111111111111111111112';
/**
 * Wallet balances of these mints, from the wallet's associated token accounts (under both token
 * programs) and its SOL, in ONE getMultipleAccounts call (1 RPC credit). Tokens held in other,
 * non-associated accounts aren't counted; the app only ever uses associated accounts.
 */
async function walletTokenBalances(walletPk, mints, decimals) {
    const out = {};
    const atas = mints.flatMap(mint => [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].map(program => ({
        mint, address: getAssociatedTokenAddressSync(new PublicKey(mint), walletPk, true, program),
    })));
    const infos = await connection.getMultipleAccountsInfo([walletPk, ...atas.map(a => a.address)], 'confirmed');
    atas.forEach(({ mint }, i) => {
        const data = infos[i + 1]?.data;
        if (!data || data.length < 72) return;
        out[mint] = (out[mint] || 0) + Number(data.readBigUInt64LE(64)) / 10 ** decimals[mint];
    });
    // Native SOL counts as SOL (wSOL is unwrapped automatically).
    if (mints.includes(NATIVE)) out[NATIVE] = (out[NATIVE] || 0) + (infos[0]?.lamports ?? 0) / 1e9;
    return out;
}

// Tokens the wallet holds (or has in open sell orders) that have a Manifest market, worth at
// least HOLDING_MIN_USD, with their pairs grouped as in /api/markets, so the market picker can
// list them first: each token's busiest pairs, and any the wallet has used here, even if empty now.
const HOLDING_MIN_USD = 10;
const HOLDING_PAIRS = 3;
const holdingsCache = new Map(); // wallet -> { at, body }
app.get('/api/wallet/holdings', rateLimit('account', 40, 60_000), async (req, res) => {
    let walletPk;
    try {
        walletPk = new PublicKey(String(req.query.wallet));
    } catch {
        return res.status(400).json({ error: 'Invalid wallet' });
    }
    const wallet = walletPk.toBase58();
    res.set('Cache-Control', 'no-cache');
    const hit = holdingsCache.get(wallet);
    if (hit && Date.now() - hit.at < 30_000) return res.json(hit.body);
    try {
        const amounts = new Map();
        const lists = await Promise.all([TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].map(programId => connection.getParsedTokenAccountsByOwner(walletPk, { programId }, 'confirmed')));
        for (const { account } of lists.flatMap(l => l.value)) {
            const info = account.data.parsed?.info;
            const ui = Number(info?.tokenAmount?.uiAmount);
            if (ui > 0) amounts.set(info.mint, (amounts.get(info.mint) || 0) + ui);
        }
        amounts.set(NATIVE, (amounts.get(NATIVE) || 0) + (await connection.getBalance(walletPk, 'confirmed')) / 1e9);
        // Tokens locked in the wallet's open sell orders here are still its own.
        for (const o of orderStore.forWallet(wallet)) {
            if (!o.isBid && (o.status === 'open' || o.status === 'expired')) {
                const left = Number(BigInt(o.baseAtoms) - BigInt(o.filledAtoms || '0')) / 10 ** o.baseDecimals;
                if (left > 0) amounts.set(o.baseMint, (amounts.get(o.baseMint) || 0) + left);
            }
        }
        const used = new Set([...seatMarkets(walletPk), ...orderStore.forWallet(wallet).map(o => o.market)]);
        // Only tokens that are the base of a listed market can be shown.
        const active = markets.allSummaries().filter(s => amounts.has(s.baseMint) && (used.has(s.address) || isActive(s)));
        const held = [...new Set(active.map(s => s.baseMint))];
        const prices = held.length ? await registry.getPrices(held) : {};
        const holdings = held
            .map(mint => ({ mint, amount: amounts.get(mint), usd: prices[mint] > 0 ? amounts.get(mint) * prices[mint] : null }))
            .filter(h => h.usd >= HOLDING_MIN_USD)
            .sort((a, b) => b.usd - a.usd);
        const byMint = new Map(holdings.map(h => [h.mint, h]));
        const pairs = groupPairs(active.filter(s => byMint.has(s.baseMint)).map(marketView)
            .sort((a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0)));
        const marketsOut = holdings.flatMap(h => pairs.filter(p => p.base.mint === h.mint)
            .filter((p, i) => i < HOLDING_PAIRS || p.pairMarkets.some(a => used.has(a)))
            .map(p => ({ ...p, held: { amount: h.amount, usd: h.usd } })));
        const body = { holdings, markets: marketsOut };
        holdingsCache.set(wallet, { at: Date.now(), body });
        if (holdingsCache.size > 1000) holdingsCache.delete(holdingsCache.keys().next().value);
        res.json(body);
    } catch (err) {
        log.warn('api', 'holdings_failed', { wallet: short(wallet), msg: errorDetail(err) });
        res.status(502).json({ error: 'Could not read the wallet.' });
    }
});

// ---------- orders ----------

const handle = (fn) => async (req, res) => {
    try {
        res.json(await fn(req.body || {}));
    } catch (err) {
        if (err instanceof UserError) log.info('api', 'refused', { path: req.path, wallet: short(req.body?.wallet), code: err.code, msg: err.message });
        else log.error('api', 'failed', { path: req.path, wallet: short(req.body?.wallet), msg: errorDetail(err), stack: err.stack?.split('\n')[1]?.trim() });
        res.status(err.status || 500).json(err instanceof UserError ? { error: err.message, code: err.code } : { error: 'Something went wrong, please try again.' });
    }
};

const writeLimit = rateLimit('write', 30, 60_000);
// takeViaJupiter: fill what Jupiter can beat the limit by first, rest the remainder here.
app.post('/api/orders/prepare', writeLimit, handle(body => (body.takeViaJupiter && !body.postOnly ? orders.prepareSmartLimit(body) : orders.prepareOrder(body))));
app.post('/api/orders/cancel', writeLimit, handle(body => orders.prepareCancel(body)));
app.post('/api/orders/edit', writeLimit, handle(body => orders.prepareEdit(body)));
app.post('/api/orders/cancel-all', writeLimit, handle(async body => withSymbols(await orders.prepareCancelAll(body))));
app.post('/api/orders/withdraw', writeLimit, handle(body => orders.prepareWithdraw(body)));
app.post('/api/orders/collect-all', writeLimit, handle(async body => withSymbols(await orders.prepareCollectAll(body))));
function withSymbols(prepared) {
    for (const m of prepared.summary.markets) {
        for (const side of [m.base, m.quote]) side.symbol = registry.display(side.mint).symbol;
        m.symbol = `${m.base.symbol}/${m.quote.symbol}`;
    }
    return prepared;
}
app.post('/api/markets/create', writeLimit, handle(body => orders.prepareCreateMarket(body)));
app.get('/api/push/key', (req, res) => res.json({ publicKey: notifier.publicKey }));
app.post('/api/push/subscribe', writeLimit, handle(async ({ wallet, subscription }) => {
    try {
        notifier.subscribe(new PublicKey(String(wallet)).toBase58(), subscription);
    } catch {
        throw new UserError('Invalid wallet or subscription');
    }
    return { ok: true };
}));
app.post('/api/push/unsubscribe', writeLimit, handle(async ({ endpoint }) => {
    notifier.unsubscribe(String(endpoint || ''));
    return { ok: true };
}));
app.post('/api/push/status', rateLimit('account', 40, 60_000), handle(async ({ wallet, endpoint }) => ({ subscribed: notifier.isSubscribed(String(wallet), String(endpoint)) })));
const quoteLimit = rateLimit('quote', 40, 60_000);
app.post('/api/swap/quote', quoteLimit, handle(async body => (await orders.quoteSwap(body)).summary));
app.post('/api/swap/prepare', writeLimit, handle(body => orders.prepareSwap(body)));
app.post('/api/payout-accounts/close', writeLimit, handle(body => orders.prepareCloseAccount(body)));
app.post('/api/tx/abandon', writeLimit, handle(body => orders.abandon(body)));
app.post('/api/tx/submit', writeLimit, handle(body => orders.submit(body)));
// A token by mint, with its markets against the quotes we offer for new markets.
const NEW_MARKET_QUOTES = [
    { symbol: 'SOL', mint: 'So11111111111111111111111111111111111111112' },
    { symbol: 'USDC', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
];

/**
 * Verified tokens (Jupiter's list) matching a symbol or name, with how many active Manifest
 * markets each has, so the market picker can offer "create a market" for ones with none.
 */
app.get('/api/tokens/search', rateLimit('token-search', 60, 60_000), (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    if (q.length < 2) return res.json({ tokens: [] });
    const active = new Map(); // mint -> markets with orders
    const any = new Map();    // mint -> markets, with orders or not
    for (const s of markets.allSummaries()) {
        for (const m of [s.baseMint, s.quoteMint]) {
            any.set(m, (any.get(m) || 0) + 1);
            if (s.bidCount + s.askCount > 0) active.set(m, (active.get(m) || 0) + 1);
        }
    }
    const rank = (t) => {
        const sym = (t.symbol || '').toLowerCase(), name = (t.name || '').toLowerCase();
        if (sym === q) return 0;
        if (sym.startsWith(q)) return 1;
        if (name.includes(q)) return 2;
        return null;
    };
    const hits = [];
    for (const t of registry.tokens.values()) {
        if (!t.verified) continue;
        const r = rank(t);
        if (r !== null) hits.push({ t, r });
    }
    hits.sort((a, b) => (a.r - b.r) || ((b.t.liquidity ?? 0) - (a.t.liquidity ?? 0)));
    res.set('Cache-Control', 'public, max-age=30');
    res.json({
        tokens: hits.slice(0, 8).map(({ t }) => ({ ...registry.display(t.mint), activeMarkets: active.get(t.mint) || 0, markets: any.get(t.mint) || 0 })),
    });
});
app.get('/api/tokens/:mint', rateLimit('tokens', 30, 60_000), async (req, res) => {
    const mint = req.params.mint;
    try {
        new PublicKey(mint);
    } catch {
        return res.status(400).json({ error: 'Invalid token address' });
    }
    await registry.ensure([mint]);
    // Asked for directly (e.g. a token minted minutes ago): look again even if a lookup failed recently.
    if (!registry.hasDecimals(mint)) await registry.resolve([mint]);
    if (!registry.hasDecimals(mint)) return res.status(404).json({ error: 'Token not found' });
    res.set('Cache-Control', 'no-cache');
    res.json({
        token: registry.display(mint),
        // Manifest markets with this token on either side, against anything (empty ones too).
        marketCount: markets.allSummaries().filter(s => s.baseMint === mint || s.quoteMint === mint).length,
        quotes: NEW_MARKET_QUOTES.filter(q => q.mint !== mint).map(q => ({
            ...q,
            market: markets.marketsForPair(mint, q.mint).find(s => s.baseMint === mint)?.address || null,
        })),
    });
});

// ---------- tax exports: one CSV per tax app (tax/exports.js) ----------
const taxWallet = (req, res) => {
    const wallet = String(req.query.wallet || '');
    try {
        new PublicKey(wallet);
        return wallet;
    } catch {
        res.status(400).json({ error: 'Invalid wallet address' });
        return null;
    }
};
// The wallet's SpotTerminal activity for the tax export: what this server recorded (exact fill
// times), plus what the chain shows SpotTerminal did that it has no record of (placed through
// another SpotTerminal server, or with this one's data lost): history/chainHistory.js.
function taxEntries(wallet) {
    const recorded = ledger.forWallet(wallet).filter(e => !e.external);
    const sigs = new Set(recorded.map(e => e.sig).filter(Boolean));
    const recordedOrders = new Set(recorded.filter(e => e.trade && e.orderId).map((e) => {
        const o = orderStore.get(e.orderId);
        return o?.sequenceNumber ? `${o.market}:${o.sequenceNumber}` : null;
    }).filter(Boolean));
    const h = chainHistory.get(wallet);
    const fromChain = deriveTaxEntries(h.items, { wallet, markets, fills: h.fills })
        .filter(e => (e.trade ? !recordedOrders.has(e.orderId) : !sigs.has(e.sig)));
    return { entries: [...recorded, ...fromChain].sort((a, b) => a.at - b.at), scan: { scanning: h.scanning, done: h.done, scanned: h.scanned, sinceDays: h.sinceDays } };
}

app.get('/api/tax/summary', rateLimit('tax', 30, 60_000), (req, res) => {
    const wallet = taxWallet(req, res);
    if (!wallet) return;
    const { entries, scan } = taxEntries(wallet);
    res.set('Cache-Control', 'no-cache');
    res.json({ apps: TAX_APPS, entries: entries.length, years: [...new Set(entries.map(e => new Date(e.at).getUTCFullYear()))].sort((a, b) => b - a), scan });
});
app.get('/api/tax/export', rateLimit('tax', 30, 60_000), (req, res) => {
    const wallet = taxWallet(req, res);
    if (!wallet) return;
    const taxApp = String(req.query.app || '');
    if (!TAX_APPS.includes(taxApp)) return res.status(400).json({ error: 'Unknown tax app' });
    const year = req.query.year ? Number(req.query.year) : null;
    if (year != null && !(Number.isInteger(year) && year >= 2020 && year <= 2100)) return res.status(400).json({ error: 'Invalid year' });
    try {
        const rows = buildRows(taxEntries(wallet).entries, (mint) => registry.display(mint), { year });
        log.info('tax', 'export', { wallet: short(wallet), app: taxApp, year: year || 'all', rows: rows.length });
        res.set('Content-Type', 'text/csv; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="spotterminal-${taxApp}-${year || 'all-time'}.csv"`);
        res.set('Cache-Control', 'no-store');
        res.send(exportCsv(taxApp, rows));
    } catch (err) {
        log.error('tax', 'export_failed', { wallet: short(wallet), app: taxApp, msg: errorDetail(err) });
        res.status(500).json({ error: 'Could not build the export.' });
    }
});

// Everything the wallet has sitting in Manifest markets (fill proceeds and leftovers wait in the
// trader's seat until withdrawn), for the Account page. `free` is what a withdraw can take now:
// the rest is held for older orders' pre-signed payouts. `collectOrderId`: an order to cancel to
// collect everything: an open one filled all but a sliver, or the remainder an older order left
// resting after its near-full payout.
app.get('/api/account/funds', rateLimit('account', 40, 60_000), (req, res) => {
    let walletPk;
    try {
        walletPk = new PublicKey(String(req.query.wallet));
    } catch {
        return res.status(400).json({ error: 'Invalid wallet' });
    }
    const wallet = walletPk.toBase58();
    judgeFills(wallet);
    const mine = orderStore.forWallet(wallet);
    const open = mine.filter(o => o.status === 'open' || o.status === 'expired');
    const remainders = mine.filter(o => o.status === 'claimed' && o.remainderOnBook);
    const out = [];
    for (const [address, market] of markets.markets) {
        if (!market.hasSeat(walletPk)) continue;
        const s = markets.summary(address);
        if (!s) continue;
        const baseAtoms = BigInt(market.getWithdrawableBalanceAtoms(walletPk, true).toString());
        const quoteAtoms = BigInt(market.getWithdrawableBalanceAtoms(walletPk, false).toString());
        const resting = new Map([...market.bids(), ...market.asks()].map(o => [o.sequenceNumber.toString(), BigInt(o.numBaseAtoms.toString())]));
        const remainder = remainders.find(o => o.market === address && resting.has(o.sequenceNumber));
        if (baseAtoms === 0n && quoteAtoms === 0n && !remainder) continue;
        const reserved = claimReservations(orderStore, wallet, address, market, null);
        const sub = (a, b) => (a > b ? a - b : 0n);
        const collect = remainder || open.find((o) => {
            if (o.market !== address || o.status !== 'open' || !o.sequenceNumber || o.nearClaimTx) return false;
            const left = resting.get(o.sequenceNumber);
            return left > 0n && Number(left) / Number(o.baseAtoms) <= DUST_LEFT;
        });
        const base = registry.display(s.baseMint), quote = registry.display(s.quoteMint);
        const amount = (atoms, decimals) => Number(atoms) / 10 ** decimals;
        out.push({
            market: address,
            symbol: `${base.symbol}/${quote.symbol}`,
            base: { symbol: base.symbol, amount: amount(baseAtoms, s.baseDecimals), free: amount(sub(baseAtoms, reserved.base), s.baseDecimals) },
            quote: { symbol: quote.symbol, amount: amount(quoteAtoms, s.quoteDecimals), free: amount(sub(quoteAtoms, reserved.quote), s.quoteDecimals) },
            openOrders: open.filter(o => o.market === address).length,
            collectOrderId: collect?.id || null,
            // Still resting after its near-full payout, in base tokens.
            remainder: remainder ? Number(resting.get(remainder.sequenceNumber)) / 10 ** s.baseDecimals : null,
        });
    }
    res.set('Cache-Control', 'no-cache');
    const collectable = orders.collectTargets(walletPk, onBooks(walletPk)).length;
    res.json({ markets: out, collectable });
});

app.get('/api/payout-accounts', rateLimit('account', 40, 60_000), async (req, res) => {
    try {
        res.set('Cache-Control', 'no-cache');
        res.json(await orders.payoutAccounts(String(req.query.wallet || '')));
    } catch (err) {
        res.status(err.status || 500).json({ error: err instanceof UserError ? err.message : 'Failed to load payout accounts.' });
    }
});


// Production: serve the built frontend (vite dev server proxies /api instead during development).
// ---------- health line (every 15 minutes) ----------
// One line to read when checking on the site: data freshness, load, RPC credit use, the payout
// wallet's SOL, and how many warnings/errors each area logged since the last line.
const HEALTH_MS = 15 * 60 * 1000;
let keeperUnfundedNoted = false;
const logHealth = async () => {
    try {
        let viewers = 0, watchers = 0;
        for (const sub of markets.subscriptions.values()) { viewers += sub.viewers; watchers += sub.watchers; }
        const lamports = await connection.getBalance(keeperKeypair.publicKey).catch(() => null);
        const rpc = takeRpcStats();
        log.info('health', 'status', {
            markets: markets.markets.size,
            active: markets.allSummaries().filter(s => s.bidCount + s.askCount > 0).length,
            scanAgeS: Math.round((Date.now() - markets.lastScan) / 1000),
            streams: [...streamsPerIp.values()].reduce((a, b) => a + b, 0),
            viewedMarkets: viewers, payoutWatched: watchers,
            archer: archer.connected ? `up(${archer.subs.size})` : 'down',
            openOrders: orderStore.active().length,
            keeperSol: lamports == null ? '?' : (lamports / 1e9).toFixed(4),
            rpcCalls: rpc.calls, credits15m: rpc.credits, creditsPerDay: Math.round(rpc.credits * 96), topRpc: rpc.top,
            rssMb: Math.round(process.memoryUsage().rss / 1e6),
            problems: takeProblemCounts(),
        });
        // An unfunded keeper is a choice (a local install, say): payouts are then collected by hand.
        // Running low after being funded is what needs attention.
        if (lamports === 0) {
            if (!keeperUnfundedNoted) log.info('keeper', 'unfunded', { feePayer: keeperKeypair.publicKey.toBase58(), note: 'only needed to pay out orders placed before pre-signed payouts were removed' });
            keeperUnfundedNoted = true;
        } else if (lamports != null && lamports < 0.05e9) {
            log.error('keeper', 'LOW_BALANCE', { sol: (lamports / 1e9).toFixed(4), feePayer: keeperKeypair.publicKey.toBase58() });
        }
    } catch (err) {
        log.warn('health', 'failed', { msg: err.message });
    }
};
setTimeout(logHealth, 60_000).unref(); // one soon after a restart, then every 15 minutes
setInterval(logHealth, HEALTH_MS).unref();

// ---------- errors from people's browsers ----------
// The order form reports failures that never reach the server (wallet errors, crashes), so
// they show up in these logs too.
app.post('/api/client-log', rateLimit('client-log', 20, 60_000), (req, res) => {
    const b = req.body || {};
    const clip = (v, n) => (v == null ? undefined : String(v).slice(0, n));
    log.warn('client', clip(b.kind, 40) || 'error', {
        msg: clip(b.message, 300), wallet: short(clip(b.wallet, 44)), market: short(clip(b.market, 44)),
        where: clip(b.where, 80), ua: clip(req.headers['user-agent'], 80),
    });
    res.status(204).end();
});

// Token icons stored on IPFS, fetched once from a working gateway and cached (tokens/ipfsIcons.js).
app.get(/^\/api\/ipfs\/(.+)$/, rateLimit('icons', 600, 60_000), async (req, res) => {
    const icon = await getIpfsIcon(req.params[0]).catch(() => null);
    if (!icon) return res.status(404).set('Cache-Control', 'public, max-age=600').end();
    res.set({
        'Content-Type': icon.type,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
        // Third-party files on our origin: an SVG opened directly must not run scripts here.
        'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
    });
    res.sendFile(icon.file);
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

const DEFAULT_DESCRIPTION = 'Trade Solana tokens on on-chain order books with zero trading fees. Limit orders cost no fees; market orders get the best price across Solana.';
const PAGE_TITLES = { '/account': 'Account', '/terms': 'Terms of Service', '/privacy': 'Privacy Policy' };
const PAGE_DESCRIPTIONS = {
    '/account': 'Withdraw filled orders to your Solana wallet, and manage notifications, order history and tax exports on SpotTerminal.',
    '/terms': 'Terms of Service for SpotTerminal, covering non-custodial Solana order book trading on Manifest, withdrawing filled orders, fees, and limitation of liability.',
    '/privacy': 'Privacy Policy for SpotTerminal. No accounts, no email addresses, no cookies, and no advertising or cross-site tracking.',
};
// Pages search engines shouldn't list: personal (account) or a redirect (old orderbook links).
const NOINDEX = new Set(['/account', '/orderbook']);
const siteOrigin = (req) => config.publicUrl || `https://${req.get('host')}`;

/** A real page (200) or not (404, so search engines don't list made-up URLs as pages). */
function pageExists(req) {
    if (req.path === '/' || PAGE_TITLES[req.path] || NOINDEX.has(req.path)) return true;
    const m = req.path.match(/^\/trade\/([1-9A-HJ-NP-Za-km-z]{32,44}(?:-[1-9A-HJ-NP-Za-km-z]{32,44})?)$/);
    return !!(m && (markets.summary(m[1]) || (isPairId(m[1]) && registry.hasDecimals(m[1].split('-')[0]))));
}

app.get('/robots.txt', (req, res) => {
    res.type('text/plain').set('Cache-Control', 'public, max-age=3600').send([
        'User-agent: *',
        'Allow: /',
        'Disallow: /api/',
        'Disallow: /cdn-cgi/',
        '',
        `Sitemap: ${siteOrigin(req)}/sitemap.xml`,
        '',
    ].join('\n'));
});

// Stable ranking for selecting the single canonical market of a (baseMint, quoteMint) pair:
// active books ahead of empty ones, meaningful 24h USD volume (>= $1), lifetime on-chain
// quote volume (monotonically non-decreasing), open order count, then deterministic address.
function compareCanonicalEntries(a, b) {
    const activeDiff = Number(b.v.orders > 0) - Number(a.v.orders > 0);
    if (activeDiff) return activeDiff;
    const aVol = (a.v.volume24hUsd ?? 0) >= 1 ? a.v.volume24hUsd : 0;
    const bVol = (b.v.volume24hUsd ?? 0) >= 1 ? b.v.volume24hUsd : 0;
    if (bVol !== aVol) return bVol - aVol;
    const lifeDiff = (b.s.quoteVolumeAtoms ?? 0) - (a.s.quoteVolumeAtoms ?? 0);
    if (lifeDiff) return lifeDiff;
    if (b.v.orders !== a.v.orders) return b.v.orders - a.v.orders;
    return a.s.address.localeCompare(b.s.address);
}

// Single canonical Manifest market address for a (baseMint, quoteMint) pair. Secondary
// permissionless markets for the same token pair canonicalize here instead of competing.
function canonicalMarketAddress(summary) {
    const siblings = markets.allSummaries()
        .filter(o => o.baseMint === summary.baseMint && o.quoteMint === summary.quoteMint);
    if (siblings.length <= 1) return summary.address;
    const best = siblings
        .map(s => ({ s, v: marketView(s) }))
        .sort(compareCanonicalEntries)[0];
    return best ? best.s.address : summary.address;
}

// The markets worth finding: both tokens verified, deduplicated to one canonical market per
// (baseMint, quoteMint) pair, with real trading activity or a two-sided order book. Shared by
// the sitemap and the crawlable links in each page's server-rendered body.
function findableMarkets(limit) {
    const byPair = new Map();
    for (const s of markets.allSummaries()) {
        if (s.bidCount + s.askCount <= 0) continue;
        const v = marketView(s);
        if (!v.base.verified || !v.quote.verified) continue;
        const key = `${s.baseMint}|${s.quoteMint}`;
        const entry = { s, v };
        const prev = byPair.get(key);
        if (!prev || compareCanonicalEntries(entry, prev) < 0) byPair.set(key, entry);
    }
    return [...byPair.values()]
        .filter(({ v }) => (v.volume24hUsd ?? 0) > 0 || (v.bestBid != null && v.bestAsk != null))
        .sort(compareCanonicalEntries)
        .slice(0, limit)
        .map(({ v }) => v);
}

// The findable markets that traded in the last 24 hours (at least LISTED_VOLUME_USD).
function sitemapMarkets(views) {
    return views.filter(v => (v.volume24hUsd ?? 0) >= LISTED_VOLUME_USD);
}

// The day the /terms and /privacy text (rendered below) last changed: update it with them.
const LEGAL_LASTMOD = '2026-12-30';

// The home page, the legal pages, and the canonical markets worth finding.
app.get('/sitemap.xml', (req, res) => {
    const origin = siteOrigin(req);
    const today = new Date().toISOString().slice(0, 10);
    // Only markets that traded in the last 24h. Listing every pair with a resting
    // book (up to 500) put ~350 idle, near-identical pages in the sitemap; Bing
    // indexed 136 of 503, about the number that had traded (Dec 30 2026). An idle
    // market keeps its page and its links, it just is not offered as a page to index.
    const tradable = sitemapMarkets(findableMarkets(500));
    const url = (loc, priority, freq, lastmod) => `  <url><loc>${escapeHtml(origin + loc)}</loc><lastmod>${lastmod}</lastmod><changefreq>${freq}</changefreq><priority>${priority}</priority></url>`;
    // <lastmod> only where it is true: a market that traded today changed today;
    // the legal pages change when this file does.
    const body = [
        url('/', '1.0', 'daily', today),
        ...tradable.map((v, i) => url(`/trade/${v.address}`, i < 50 ? '0.8' : '0.5', 'hourly', today)),
        url('/terms', '0.2', 'yearly', LEGAL_LASTMOD),
        url('/privacy', '0.2', 'yearly', LEGAL_LASTMOD),
    ];
    res.type('application/xml').set('Cache-Control', 'public, max-age=3600')
        .send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body.join('\n')}\n</urlset>\n`);
});
const escapeHtml = (v) => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function pageMeta(req, { found = true } = {}) {
    const brand = config.brand;
    if (!found) {
        return {
            title: `Page not found · ${brand}`,
            description: `The page you requested could not be found on ${brand}.`,
        };
    }
    const m = req.path.match(/^\/trade\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
    const s = m && markets.summary(m[1]);
    if (s) {
        const v = marketView(s);
        const price = v.last ? `${formatNumber(v.last)} ${v.quote.symbol}` : null;
        const change = v.change24h != null ? `${v.change24h >= 0 ? '+' : ''}${(v.change24h * 100).toFixed(2)}% 24h` : null;
        return {
            title: `${v.symbol}${price ? ` ${price}` : ''} · ${brand}`,
            description: `Trade ${v.base.name || v.base.symbol} (${v.symbol}) on Solana order books${price ? `: ${[price, change].filter(Boolean).join(', ')}` : ''}. Zero trading fees, straight from your own wallet.`,
        };
    }
    const pair = req.path.match(/^\/trade\/(.+)$/)?.[1];
    if (isPairId(pair)) {
        const [base, quote] = pair.split('-').map(mint => registry.display(mint));
        return {
            title: `${base.symbol}/${quote.symbol} · ${brand}`,
            description: `Buy and sell ${base.name || base.symbol} (${base.symbol}/${quote.symbol}) on Solana at the best price across every DEX, or open its zero-fee order book.`,
        };
    }
    const page = PAGE_TITLES[req.path];
    return {
        title: page ? `${page} · ${brand}` : `${brand} · Solana order books`,
        description: PAGE_DESCRIPTIONS[req.path] || DEFAULT_DESCRIPTION,
    };
}

function formatNumber(n) {
    return n >= 1 ? n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 2 : 4 }) : n.toPrecision(4);
}

// Visible server-rendered content for #root. On /trade/:address, React hydrates from the
// embedded __SPOT_INITIAL__ payload and renders the same visible MarketAbout article below
// the trading workspace so Googlebot sees distinct, non-hidden per-token content before and
// after JavaScript execution.
//
// The empty trading page comes first, with the classes and so the size of the real one
// (TradePage.jsx): the article is then already where the app puts it. Without it, the text started at
// the top and was pushed a screen down as the app loaded, and a refresh lost the scroll position.
const PAGE_SHELL = '<div class="trade-workspace page-shell" aria-hidden="true"><div class="topbar"></div><div class="market-header"></div><div class="mobile-tabs"></div>'
    + '<div class="trade-grid show-chart">' + ['book', 'chart', 'form', 'trades', 'account'].map(a => `<div class="panel area-${a}"></div>`).join('') + '</div></div>';
const withShell = (article) => `<div class="app trade-page">${PAGE_SHELL}${article}</div>`;
const usdCompact = (n) => n == null ? null
    : n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M`
    : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n.toFixed(0)}`;
const marketLinks = (list, heading) => list.length ? `<nav class="market-about-nav" aria-label="${escapeHtml(heading)}"><h2>${escapeHtml(heading)}</h2><ul>${
    list.map(v => `<li><a href="/trade/${escapeHtml(v.address)}">${escapeHtml(v.symbol)}${v.base.name ? ` (${escapeHtml(v.base.name)})` : ''}</a></li>`).join('')
}</ul></nav>` : '';

function seoPayload(req) {
    const m = req.path.match(/^\/trade\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
    const s = m && markets.summary(m[1]);
    if (s) {
        const v = marketView(s, { withHiLo: true });
        const name = v.base.name || v.base.symbol;
        const quoteName = v.quote.name || v.quote.symbol;
        const facts = [
            v.last != null && `Last price ${formatNumber(v.last)} ${v.quote.symbol}`,
            v.change24h != null && `${v.change24h >= 0 ? '+' : ''}${(v.change24h * 100).toFixed(2)}% over 24 hours`,
            v.volume24hUsd != null && `${usdCompact(v.volume24hUsd)} traded in the last 24 hours`,
            v.bestBid != null && v.bestAsk != null && `best bid ${formatNumber(v.bestBid)}, best ask ${formatNumber(v.bestAsk)}`,
            v.orders != null && `${v.orders} open limit ${v.orders === 1 ? 'order' : 'orders'} on book`,
        ].filter(Boolean);
        const related = findableMarkets(30).filter(o => o.address !== v.address).slice(0, 24);
        const body = `<article class="market-about" aria-label="About ${escapeHtml(v.symbol)}"><div class="market-about-inner">`
            + `<div class="market-about-main">`
            + `<h1>${escapeHtml(name)} (${escapeHtml(v.symbol)}) order book on Solana</h1>`
            + (facts.length ? `<p class="market-about-summary">${escapeHtml(facts.join('; '))}.</p>` : '')
            + `<p class="market-about-desc">Trade ${escapeHtml(name)} (${escapeHtml(v.base.symbol)}) against ${escapeHtml(quoteName)} (${escapeHtml(v.quote.symbol)}) on a Solana on-chain order book with zero trading fees. Limit orders on ${escapeHtml(config.brand)} run on Manifest; when one fills, you withdraw it to your wallet.</p>`
            + `<dl class="market-about-facts">`
            + `<div><dt>Base token</dt><dd>${escapeHtml(name)} (${escapeHtml(v.base.symbol)})</dd></div>`
            + `<div><dt>Token mint</dt><dd class="mono"><a href="https://solscan.io/token/${escapeHtml(v.base.mint)}" target="_blank" rel="noreferrer">${escapeHtml(v.base.mint)}</a></dd></div>`
            + `<div><dt>Quote token</dt><dd>${escapeHtml(quoteName)} (${escapeHtml(v.quote.symbol)})</dd></div>`
            + `<div><dt>Market account</dt><dd class="mono">${escapeHtml(v.address)}</dd></div>`
            + `<div><dt>Venue</dt><dd>Manifest on-chain order book</dd></div>`
            + `<div><dt>Trading fee</dt><dd>0% (Solana network fees only)</dd></div>`
            + `</dl></div>`
            + marketLinks(related, 'Other active markets')
            + `<footer class="market-about-footer"><a href="/">All Solana order books</a><a href="/terms">Terms of Service</a><a href="/privacy">Privacy Policy</a></footer>`
            + `</div></article>`;
        const initial = {
            market: v,
            related: related.map(r => ({
                address: r.address,
                symbol: r.symbol,
                baseName: r.base.name || r.base.symbol,
            })),
        };
        return { body: withShell(body), initial };
    }
    if (req.path === '/') {
        const top = findableMarkets(60);
        const body = `<article class="ssr-article"><h1>${escapeHtml(config.brand)}: Solana order books</h1>`
            + `<p>${escapeHtml(DEFAULT_DESCRIPTION)}</p>`
            + marketLinks(top, 'Most active markets')
            + `<footer class="market-about-footer"><a href="/terms">Terms of Service</a><a href="/privacy">Privacy Policy</a></footer></article>`;
        const initial = {
            home: {
                markets: top.map(r => ({
                    address: r.address,
                    symbol: r.symbol,
                    baseName: r.base.name || r.base.symbol,
                })),
            },
        };
        return { body: withShell(body), initial };
    }
    if (req.path === '/terms') {
        const brand = escapeHtml(config.brand);
        const body = `<article class="ssr-article">`
            + `<h1>Terms of Service</h1>`
            + `<p>${brand} is operated by LiqFlow LLC, a Florida limited liability company. These Terms govern your use of ${brand} and its API.</p>`
            + `<h2>Non-custodial order book interface</h2>`
            + `<p>${brand} shows public on-chain order books and prepares transactions for your own Solana wallet to sign. Orders are placed on Manifest, an independent on-chain order book program on Solana. ${brand} never takes custody of your funds, is not an exchange or broker, and provides no financial, trading, legal, or tax advice.</p>`
            + `<h2>Filled orders and fees</h2>`
            + `<p>When a limit order fills, its proceeds wait in your balance on Manifest until you withdraw them to your wallet; only your own signature can move them. ${brand} charges zero trading fees; you pay Solana network fees and rent.</p>`
            + `<h2>Risks, warranties, and liability</h2>`
            + `<p>Digital asset trading carries substantial risk of loss and tokens are not vetted. The Service is provided as is with no warranty, liability is limited to US$100 to the fullest extent permitted by law, and these Terms are governed by the laws of Florida, USA. Contact: <a href="mailto:support@liqflow.app">support@liqflow.app</a>.</p>`
            + `<p>Other sites under LiqFlow LLC: <a href="https://liqflow.app">LiqFlow</a>, <a href="https://freebankmoney.com">Free Bank Money</a>, <a href="https://w2w.chat">W2W Chat</a>, and <a href="https://skirmish.cc">Skirmish</a>.</p>`
            + `<p><a href="/privacy">Privacy Policy</a> · <a href="/">All Solana order books</a></p>`
            + `</article>`;
        return { body, initial: null };
    }
    if (req.path === '/privacy') {
        const brand = escapeHtml(config.brand);
        const body = `<article class="ssr-article">`
            + `<h1>Privacy Policy</h1>`
            + `<p>${brand} is operated by LiqFlow LLC, a Florida limited liability company. There are no accounts, no email addresses, and no cookies. Nothing is sold or shared for advertising.</p>`
            + `<h2>What is collected</h2>`
            + `<p>When you connect a wallet, your public Solana wallet address is used to show balances and orders and to prepare transactions for you to sign. When you place, cancel, or settle an order, the server stores the order details, the transactions involved, and the fill history used for your tax reports. For orders placed before 29 December 2026 it also keeps their signed payout transaction and payout account references. Optional push notifications store your browser push endpoint until you turn notifications off. Standard web server access logs are kept for 14 days, and cookieless aggregate visit counts are collected via Cloudflare Web Analytics and Plausible Analytics.</p>`
            + `<h2>Your rights and security</h2>`
            + `<p>Private keys and seed phrases never reach ${brand}. Browser localStorage is used only for wallet reconnection, starred markets, theme, quote filter, and chart preferences. For privacy requests or deletion of off-chain wallet records once open orders are closed, email <a href="mailto:support@liqflow.app">support@liqflow.app</a>.</p>`
            + `<p><a href="/terms">Terms of Service</a> · <a href="/">All Solana order books</a></p>`
            + `</article>`;
        return { body, initial: null };
    }
    return { body: '', initial: null };
}

function isNoindexPath(req, found) {
    return !found || NOINDEX.has(req.path) || isPairId(req.path.slice('/trade/'.length));
}

function renderIndex(html, req, { found = true } = {}) {
    const { title, description } = pageMeta(req, { found });
    const origin = siteOrigin(req);
    const m = found ? req.path.match(/^\/trade\/([1-9A-HJ-NP-Za-km-z]{32,44})$/) : null;
    const s = m && markets.summary(m[1]);
    const canonicalPath = s ? `/trade/${canonicalMarketAddress(s)}` : req.path;
    const url = `${origin}${canonicalPath}`;
    const image = `${origin}/og.png?v=2`; // new number for a new picture: sites keep the old one by its address
    const noindex = isNoindexPath(req, found);
    const tags = [
        `<meta name="description" content="${escapeHtml(description)}" />`,
        ...(found ? [`<link rel="canonical" href="${escapeHtml(url)}" />`] : []),
        `<meta property="og:type" content="website" />`,
        `<meta property="og:site_name" content="${escapeHtml(config.brand)}" />`,
        `<meta property="og:title" content="${escapeHtml(title)}" />`,
        `<meta property="og:description" content="${escapeHtml(description)}" />`,
        ...(found ? [`<meta property="og:url" content="${escapeHtml(url)}" />`] : []),
        `<meta property="og:image" content="${escapeHtml(image)}" />`,
        `<meta property="og:image:width" content="1200" />`,
        `<meta property="og:image:height" content="630" />`,
        `<meta name="twitter:card" content="summary_large_image" />`,
        `<meta name="twitter:title" content="${escapeHtml(title)}" />`,
        `<meta name="twitter:description" content="${escapeHtml(description)}" />`,
        `<meta name="twitter:image" content="${escapeHtml(image)}" />`,
        ...(noindex ? ['<meta name="robots" content="noindex" />'] : []),
        // What the site is, for search results (schema.org).
        ...(found && req.path === '/' ? [`<script type="application/ld+json">${JSON.stringify({
            '@context': 'https://schema.org',
            '@type': 'WebApplication',
            name: config.brand,
            url: origin,
            description: DEFAULT_DESCRIPTION,
            applicationCategory: 'FinanceApplication',
            operatingSystem: 'Web',
            offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
            publisher: { '@type': 'Organization', name: 'LiqFlow LLC', email: 'support@liqflow.app' },
        }).replace(/</g, '\\u003c')}</script>`] : []),
    ].join('\n    ');
    const seo = found
        ? seoPayload(req)
        : {
            body: `<article class="ssr-article"><h1>Page not found</h1><p>This page does not exist on ${escapeHtml(config.brand)}.</p><p><a href="/">All Solana order books</a></p></article>`,
            initial: null,
        };
    const initialScript = seo.initial
        ? `\n    <script id="__SPOT_INITIAL__" type="application/json">${JSON.stringify(seo.initial).replace(/</g, '\\u003c')}</script>`
        : '';
    return html
        .replace(/<title>[^<]*<\/title>/, () => `<title>${escapeHtml(title)}</title>`)
        .replace(/<meta name="description"[^>]*>/, () => tags)
        .replace('<div id="root"></div>', () => `<div id="root">${seo.body}</div>${initialScript}`);
}

// Tests point FRONTEND_DIST at a separate build so they never overwrite what production serves.
const dist = process.env.FRONTEND_DIST || path.join(config.root, 'frontend', 'dist');
if (fs.existsSync(dist)) {
    // Re-read index.html whenever it changes: it names the current hashed asset files, and a
    // stale copy would point the page at scripts that no longer exist.
    const indexPath = path.join(dist, 'index.html');
    let indexCache = { mtimeMs: 0, html: '' };
    const indexHtml = () => {
        const { mtimeMs } = fs.statSync(indexPath);
        if (mtimeMs !== indexCache.mtimeMs) indexCache = { mtimeMs, html: fs.readFileSync(indexPath, 'utf8') };
        return indexCache.html;
    };
    app.use(express.static(dist, { maxAge: '1h', index: false }));
    // Link previews (X, Telegram, Discord...) don't run JavaScript, so each page's title,
    // description and preview tags are filled in here; market links show the pair and price.
    app.get(/^\/(?!api\/).*/, (req, res) => {
        const found = pageExists(req);
        res.set('Cache-Control', 'no-cache');
        if (isNoindexPath(req, found)) {
            res.set('X-Robots-Tag', 'noindex');
        }
        // An unknown URL still gets the app (which shows the default market), but as a 404.
        res.status(found ? 200 : 404).type('html').send(renderIndex(indexHtml(), req, { found }));
    });
}

app.listen(config.port, config.host, () => {
    log.info('server', 'listening', { url: `http://${config.host}:${config.port}`, rpc: config.rpcUrl.replace(/api-key=[^&]+/, 'api-key=…') });
});
