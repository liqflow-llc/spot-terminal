// Boxes on the chart for the wallet's open orders: [ Sell | 14.60K | ✕ ] on the order's line. Drag
// one to change the price, ✕ to cancel. A filled one says Sold / Bought, and ✕ collects it. TradingView's own order lines need its Trading Platform
// licence (ours is Advanced Charts), so these are our elements, placed inside the chart's pane
// (under its menus and dialogs) and kept at the order's price as the chart scrolls and zooms.
import { formatPrice, priceDecimals } from '../utils/format';

const LOG = 1; // PriceScaleMode.Log
const DRAG_START_PX = 3;
const BOX_HEIGHT = 22;

const CSS = `
.st-orders { position: absolute; inset: 0; overflow: hidden; pointer-events: none; z-index: 3; font: 600 11px/20px Inter, -apple-system, "Segoe UI", sans-serif; }
.st-order { position: absolute; top: 0; display: flex; height: ${BOX_HEIGHT}px; box-sizing: border-box; border: 1px solid var(--c); border-radius: 3px; background: var(--bg); color: var(--c); pointer-events: auto; white-space: nowrap; user-select: none; -webkit-user-select: none; touch-action: none; overflow: hidden; }
.st-order.movable { cursor: ns-resize; }
.st-order.movable:hover, .st-order.dragging { box-shadow: 0 0 0 1px var(--c); }
.st-order.dragging { z-index: 1; }
.st-order span { padding: 0 7px; }
.st-order .grip { padding: 0 0 0 6px; opacity: .65; letter-spacing: -1px; }
.st-order .qty { background: var(--c); color: #fff; font-variant-numeric: tabular-nums; }
.st-order button { width: 21px; padding: 0; border: 0; background: none; color: inherit; font: inherit; font-size: 12px; cursor: pointer; }
.st-order button:hover { background: var(--c); color: #fff; }
.st-order-target { position: absolute; left: 0; right: 0; top: 0; border-top: 1px solid var(--c); display: none; }
`;

/**
 * @param getChart () => the active chart, or null
 * @param getDocument () => the chart's document (its iframe's)
 * @param onMove (id, price) dropped at a new price
 * @param onCancel (id)
 */
export function createOrderBoxes({ getChart, getDocument, onMove, onCancel }) {
  let boxes = new Map(); // id -> { item, el, label, price, y }
  let root = null, target = null, frame = 0, drag = null, scale = null;

  function build(doc) {
    root = doc.createElement('div');
    root.className = 'st-orders';
    const style = doc.createElement('style');
    style.textContent = CSS;
    target = doc.createElement('div');
    target.className = 'st-order-target';
    root.append(style, target);
  }

  /** The pane with the candles, and how its prices map to pixels. */
  function measure() {
    const doc = getDocument(), panes = getChart()?.getPanes?.();
    if (!doc || !panes) return null;
    const i = panes.findIndex(p => p.hasMainSeries());
    const cell = doc.querySelectorAll('.chart-markup-table.pane')[i];
    const host = cell?.querySelector('.chart-gui-wrapper') || cell?.firstElementChild;
    const priceScale = panes[i]?.getMainSourcePriceScale();
    const range = priceScale?.getVisiblePriceRange();
    if (!host || !range || range.to === range.from) return null;
    const height = host.clientHeight, inverted = priceScale.isInverted();
    // (Upside down, the range comes as from > to.)
    const bottom = Math.min(range.from, range.to), top = Math.max(range.from, range.to);
    const log = priceScale.getMode() === LOG && bottom > 0;
    const f = log ? Math.log : (x) => x, g = log ? Math.exp : (x) => x;
    const lo = f(bottom), hi = f(top);
    return {
      host, height,
      toY: (price) => { const t = (f(price) - lo) / (hi - lo); return (inverted ? t : 1 - t) * height; },
      toPrice: (y) => { const t = y / height; return g(lo + (inverted ? t : 1 - t) * (hi - lo)); },
    };
  }

  function place() {
    frame = boxes.size ? requestAnimationFrame(place) : 0;
    try { scale = measure(); } catch { scale = null; }
    if (!scale) { if (root) root.style.display = 'none'; return; }
    if (!root || root.ownerDocument !== scale.host.ownerDocument) { root?.remove(); build(scale.host.ownerDocument); boxes.forEach(b => root.append(b.el)); }
    // The chart rebuilds its panes now and then (a new market, a new study): move along.
    if (root.parentNode !== scale.host) scale.host.append(root);
    root.style.display = '';
    const taken = []; // [y, right edge used]: boxes at nearly the same price sit side by side
    for (const b of boxes.values()) {
      const y = drag?.box === b ? drag.y : scale.toY(b.item.getPrice());
      const visible = Number.isFinite(y) && y >= 0 && y <= scale.height;
      b.el.style.display = visible ? '' : 'none';
      if (!visible) continue;
      let right = Math.round(scale.host.clientWidth * 0.08);
      if (drag?.box !== b) {
        for (const t of taken) if (Math.abs(t.y - y) < BOX_HEIGHT) right = Math.max(right, t.end + 4);
        taken.push({ y, end: right + b.el.offsetWidth });
        b.right = right;
      } else right = b.right ?? right;
      b.el.style.right = `${right}px`;
      b.el.style.transform = `translateY(${Math.round(y - BOX_HEIGHT / 2)}px)`;
    }
  }

  function endDrag(drop) {
    if (!drag) return;
    const { box, moved, price } = drag;
    drag = null;
    target.style.display = 'none';
    box.el.classList.remove('dragging');
    box.label.textContent = box.item.label;
    if (drop && moved && price > 0) onMove(box.item.id, price);
  }

  function makeBox(item) {
    const doc = getDocument();
    const el = doc.createElement('div');
    el.className = `st-order${item.movable ? ' movable' : ''}`;
    el.style.setProperty('--c', item.color);
    el.style.setProperty('--bg', item.background);
    if (item.movable) el.title = 'Drag to change the price';
    const part = (cls, text) => { const s = doc.createElement('span'); s.className = cls; s.textContent = text; el.append(s); return s; };
    if (item.movable) part('grip', '⋮⋮');
    const box = { item, el, label: part('side', item.label) };
    part('qty', item.quantity);
    // The chart mustn't pan, or start a selection, from a press on a box.
    for (const type of ['mousedown', 'touchstart', 'click', 'dblclick', 'contextmenu']) el.addEventListener(type, e => e.stopPropagation());
    if (item.cancelTitle) {
      const x = doc.createElement('button');
      x.type = 'button';
      x.textContent = '✕';
      x.title = item.cancelTitle;
      x.setAttribute('aria-label', item.cancelTitle);
      x.addEventListener('click', () => onCancel(item.id));
      el.append(x);
    }
    el.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      if (!item.movable || e.button !== 0 || e.target.closest('button') || !scale) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      const y = scale.toY(item.getPrice());
      drag = { box, y, from: y, startY: e.clientY, moved: false, price: null };
    });
    el.addEventListener('pointermove', (e) => {
      if (drag?.box !== box || !scale) return;
      e.stopPropagation();
      const by = e.clientY - drag.startY;
      if (!drag.moved && Math.abs(by) < DRAG_START_PX) return;
      drag.moved = true;
      drag.y = Math.min(scale.height, Math.max(0, drag.from + by));
      const price = scale.toPrice(drag.y);
      drag.price = Number(price.toFixed(priceDecimals(price)));
      el.classList.add('dragging');
      box.label.textContent = `${item.label} at ${formatPrice(drag.price)}`;
      target.style.setProperty('--c', item.color);
      target.style.transform = `translateY(${Math.round(drag.y)}px)`;
      target.style.display = 'block';
    });
    el.addEventListener('pointerup', (e) => { e.stopPropagation(); if (drag?.box === box) endDrag(true); });
    el.addEventListener('pointercancel', () => { if (drag?.box === box) endDrag(false); });
    return box;
  }

  return {
    /** items: [{ id, key, label, quantity, color, background, movable, cancelTitle, getPrice }] */
    set(items) {
      const next = new Map();
      for (const item of items) {
        const old = boxes.get(item.id);
        if (old && old.item.key === item.key) {
          Object.assign(old.item, item);
          next.set(item.id, old);
        } else {
          const box = makeBox(item);
          next.set(item.id, box);
          root?.append(box.el);
        }
      }
      for (const [id, b] of boxes) {
        if (next.get(id) === b) continue;
        if (drag?.box === b) endDrag(false);
        b.el.remove();
      }
      boxes = next;
      if (boxes.size && !frame) frame = requestAnimationFrame(place);
    },
    destroy() {
      cancelAnimationFrame(frame);
      frame = 0;
      drag = null;
      boxes = new Map();
      root?.remove();
      root = null;
    },
  };
}
