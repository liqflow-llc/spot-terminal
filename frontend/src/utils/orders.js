// An order filled all but this share is done: nobody will take what's left (orderService.js has the same).
const DUST_LEFT = 0.001;

/** Still on the book, but only a sliver of it. Cancelling collects everything. */
export const isDustLeft = (o) => o.status === 'open' && o.remaining > 0 && o.remaining / o.size <= DUST_LEFT;

/** ...and once collected that way it's recorded as cancelled, but the trade happened: show it as filled. */
export const isFilledCancel = (o) => o.status === 'cancelled' && o.filled != null && o.size > 0 && 1 - o.filled / o.size <= DUST_LEFT;

/** Filled, and its proceeds are waiting to be collected. */
export const isWaiting = (o) => o.status === 'unclaimed' || isDustLeft(o);
