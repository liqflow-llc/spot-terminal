// Inferred fills from Manifest book snapshots: wide-spread books still record partial and top-of-book
// fills, while cancelled deep orders stay out. Run: node test/infer-fills.test.mjs
import assert from 'assert/strict';
import { inferFills } from '../src/venues/manifest/inferFills.js';

const snap = ({ bids = [], asks = [], quoteVolume = 0, quoteDecimals = 6 }) => ({
    bids: () => bids.map(([seq, tokenPrice, numBaseTokens]) => ({ sequenceNumber: BigInt(seq), tokenPrice, numBaseTokens })),
    asks: () => asks.map(([seq, tokenPrice, numBaseTokens]) => ({ sequenceNumber: BigInt(seq), tokenPrice, numBaseTokens })),
    bestBidPrice: () => (bids.length ? Math.max(...bids.map(b => b[1])) : null),
    bestAskPrice: () => (asks.length ? Math.min(...asks.map(a => a[1])) : null),
    quoteVolume: () => BigInt(Math.round(quoteVolume * 10 ** quoteDecimals)),
    quoteDecimals: () => quoteDecimals,
});

// Wide-spread book (like KINS/USDC: stale bid at 0.0000559, active ask at 0.00035):
// partial fill on the ask must be recorded even though 0.00035 is >50% above (bestBid+bestAsk)/2.
{
    const prev = snap({ bids: [[1, 0.0000559, 50_000]], asks: [[2, 0.00035, 1_000_000]], quoteVolume: 100 });
    const next = snap({ bids: [[1, 0.0000559, 50_000]], asks: [[2, 0.00035, 800_000]], quoteVolume: 170 });
    const fills = inferFills(prev, next);
    assert.equal(fills.length, 1);
    assert.deepEqual([fills[0].side, fills[0].price, fills[0].size], ['buy', 0.00035, 200_000]);
    console.log('✔ wide-spread partial fill is recorded');
}

// Wide-spread book: full fill of the best ask (vanished order at touch) is recorded.
{
    const prev = snap({ bids: [[1, 0.0000559, 50_000]], asks: [[2, 0.00035, 100_000]], quoteVolume: 100 });
    const next = snap({ bids: [[1, 0.0000559, 50_000]], asks: [], quoteVolume: 135 });
    const fills = inferFills(prev, next);
    assert.equal(fills.length, 1);
    assert.deepEqual([fills[0].side, fills[0].price, fills[0].size], ['buy', 0.00035, 100_000]);
    console.log('✔ wide-spread full fill at best ask is recorded');
}

// Deep vanished order (>50% behind its side's touch) is still rejected as a mis-attributed cancel
// even if all better orders on its side also vanished and an invisible trade increased volume.
{
    const prev = snap({ bids: [[1, 10, 5], [2, 1, 50]], asks: [[3, 11, 10]], quoteVolume: 0 });
    const next = snap({ bids: [], asks: [[3, 11, 10]], quoteVolume: 100 }); // 100 could fit both 50 (at 10) and 50 (at 1)
    const fills = inferFills(prev, next);
    assert.deepEqual(fills.map(f => f.price), [10], 'deep vanished bid at 1 is rejected');
    console.log('✔ deep vanished order behind touch is still rejected');
}

process.exit(0);
