// Puts a wallet's recorded fills next to the market's own trades, so both lists show the same trade
// the same way. Our record of a fill is dated when we noticed it, a few seconds after the trade, and
// can cover several trades that landed between two looks; the market's list has each one, with its
// time on the chain (and its transaction) when known.
const NOTICED_WITHIN_MS = 70_000; // a market is looked at least once a minute
const CLOCK_SKEW_MS = 5_000;
const near = (a, b, share) => Math.abs(a - b) <= share * Math.max(a, b) + 1e-9;

/**
 * @param fills the wallet's fills in one market: [{ time, price, size, side }] (side: the wallet's)
 * @param trades that market's trades: [{ time, price, size, side, signature? }] (side: the taker's)
 * @returns the fills, each replaced by the trades it was where they add up to exactly it
 */
export function matchFills(fills, trades) {
    const left = [...trades].sort((a, b) => a.time - b.time);
    return [...fills].sort((a, b) => a.time - b.time).flatMap((f) => {
        const candidates = left.filter(t => t.side !== f.side && near(t.price, f.price, 1e-5)
            && t.time > f.time - NOTICED_WITHIN_MS && t.time <= f.time + CLOCK_SKEW_MS);
        // The latest run of consecutive trades that adds up to this fill.
        for (let end = candidates.length; end > 0; end--) {
            let sum = 0;
            for (let start = end - 1; start >= 0; start--) {
                sum += candidates[start].size;
                if (near(sum, f.size, 1e-6)) {
                    const run = candidates.slice(start, end);
                    for (const t of run) left.splice(left.indexOf(t), 1);
                    return run.map(t => ({ ...f, time: t.time, size: t.size, ...(t.signature ? { signature: t.signature } : {}) }));
                }
                if (sum > f.size) break;
            }
        }
        return [f]; // shared with someone else's order, or no longer in the market's list
    });
}
