// "My trades" and "Market trades" show the same trade at the same time. Run: node test/match-fills.test.mjs
import assert from 'assert/strict';
import { matchFills } from '../src/marketdata/matchFills.js';

const S = 1000, T = 1_800_000_000_000;
const buy = (at, size, signature, price = 0.93) => ({ time: T + at * S, price, size, side: 'buy', ...(signature ? { signature } : {}) });
const sold = (at, size, price = 0.93) => ({ time: T + at * S, price, size, side: 'sell' });
const show = (list) => list.map(t => [(t.time - T) / S, t.size, t.side, t.signature || null]);

assert.deepEqual(show(matchFills([sold(49, 0.705088823)], [buy(47, 0.705088823, 'a')])), [[47, 0.705088823, 'sell', 'a']]);
console.log('✔ one trade: its own time and transaction, still a sale of mine');
assert.deepEqual(show(matchFills([sold(30, 6)], [buy(20, 9, 'other'), buy(21, 1, 'a'), buy(25, 2, 'b'), buy(28, 3, 'c')])),
    [[21, 1, 'sell', 'a'], [25, 2, 'sell', 'b'], [28, 3, 'sell', 'c']]);
console.log('✔ several trades noticed together are listed one by one');
assert.deepEqual(show(matchFills([sold(12, 5), sold(22, 5)], [buy(10, 5, 'a'), buy(20, 5, 'b')])), [[10, 5, 'sell', 'a'], [20, 5, 'sell', 'b']]);
console.log('✔ equal trades are never used twice');
for (const trades of [
    [buy(28, 10, 'shared')],              // partly filled someone else's order
    [buy(28, 6, 'price', 0.95)],          // another price
    [{ ...buy(28, 6, 'side'), side: 'sell' }],
    [buy(-60, 6, 'long before')], [buy(40, 6, 'after')], [],
]) assert.deepEqual(show(matchFills([sold(30, 6)], trades)), [[30, 6, 'sell', null]]);
console.log('✔ anything that does not add up exactly keeps our own record');
