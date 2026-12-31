// An order filled all but this share is done: nobody will take what's left (orderService.js has the same).
const DUST_LEFT = 0.001;

/** `size` counts what an order filled before it was edited; this is only what it was last placed with. */
export const placedSize = (o) => o.size - (o.filledBefore || 0);

/** What's left on the book. */
export const leftOf = (o) => o.remaining ?? placedSize(o);

/** How much has filled, counting before any edit. Null when that isn't known. */
export const filledOf = (o) => {
  if (o.status === 'claimed') return o.size;
  if (o.filled != null) return o.filled;
  return o.remaining != null || o.filledBefore ? Math.max(0, o.size - leftOf(o)) : null;
};

/** Still on the book, but only a sliver of it. Cancelling collects everything. */
export const isDustLeft = (o) => o.status === 'open' && o.remaining > 0 && o.remaining / placedSize(o) <= DUST_LEFT;

/** ...and once collected that way it's recorded as cancelled, but the trade happened: show it as filled. */
export const isFilledCancel = (o) => o.status === 'cancelled' && o.filled != null && o.size > 0 && 1 - o.filled / o.size <= DUST_LEFT;

/** Filled, and its proceeds are waiting to be collected. */
export const isWaiting = (o) => o.status === 'unclaimed' || isDustLeft(o);
