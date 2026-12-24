// ---------------------------------------------------------------------------
// NO ORDER STANDS ON THE BOARDS FOR MORE THAN THE ORDERS LIST'S ORDER QTY
// (planner, 2026-12-24, 27SPJCP024: the list shows Order Qty 6,754 while the
// MBM board held 13,913 and CEIL's Holding Row another 4,341 — "projection or
// confirm, whatever it is, an order can in no way hold more than the list's
// order quantity").
//
// What went wrong there, and on 41 other live orders that day:
//   · the ERP deleted the order's four POs and created them again under new
//     PO ids (27/11). The old rows stayed in planning_orders because strips
//     stood on them ("row kept, bar stays"), the new rows were planned as
//     well, and every figure that added the order's ROWS up — the duplicate
//     check's order quantity, the top-up — read 13,508 for an order of 6,754;
//   · the order top-up counted only strips that have an assignment row. A
//     strip the board saved on the Holding Row has none, so everything parked
//     there read as "not on a bar" and was added a second time as a top-up.
//
// The rule now: an order's quantity is what the ERP order header holds NOW
// (the list's Order Qty) — never the sum of mirrored rows. Rows whose PO left
// the ERP are dead: they carry nothing, and a strip that stands only on dead
// rows gives first. What stands on another unit's board counts against the
// order as well (dead strips there do not: they are the ones that go).
//
// Pure — the server supplies rows and strips; node-tested.
// ---------------------------------------------------------------------------

const num = v => Math.max(0, Number(v) || 0);
const PLAN = 1.03;

/** a strip is dead when it stands on rows and every one of them is dead */
export const stripDead = (rows, dead) => {
    const ids = [...new Set((rows || []).map(Number).filter(i => i > 0))];
    return ids.length > 0 && ids.every(i => dead.has(i));
};

/**
 * Per order: its ERP quantity and the plan pieces standing on OTHER boards.
 * @param {Array<{id, code, rows:Array<number>, qty:number, here:boolean, board:boolean}>} strips
 *        every live sewing strip of the orders — here = shown on this board,
 *        board = its row belongs to a unit that has a board, qty = plan pieces
 * @param {Map<string,number>} orderQty  order code → ERP order quantity now
 * @param {Set<number>} dead  ids of the rows whose PO left the ERP
 * @returns {Map<string|number,{orderQty:number, dead:boolean, elsewhere:number}>}
 *        by strip id, for the strips of this board whose order has a quantity
 */
export function orderCeilings({ strips = [], orderQty = new Map(), dead = new Set() } = {}) {
    const elsewhere = new Map();
    for (const s of strips) {
        if (s.here || !s.board || stripDead(s.rows, dead)) continue;
        elsewhere.set(s.code, (elsewhere.get(s.code) || 0) + num(s.qty));
    }
    const out = new Map();
    for (const s of strips) {
        if (!s.here) continue;
        const q = num(orderQty.get(s.code));
        if (!(q > 0)) continue;
        out.set(s.id, { orderQty : q, dead : stripDead(s.rows, dead), elsewhere : Math.round(elsewhere.get(s.code) || 0) });
    }
    return out;
}

/**
 * The order top-up's gap: plan pieces of the order that are on no strip and
 * were not sewn off the strips.
 * @param {number} rowsPlan  plan quantity of the order's LIVING confirm rows
 * @param {number|null} orderQty  ERP order quantity (null = not known)
 * @param {number} barQty  plan pieces on the order's live strips, Holding Row included
 * @param {number} offBoardSewn  output that happened off the strips
 */
export function topUpGap({ rowsPlan = 0, orderQty = null, barQty = 0, offBoardSewn = 0 } = {}) {
    const cap = num(orderQty) > 0 ? Math.round(num(orderQty) * PLAN) : Infinity;
    return Math.round(Math.min(num(rowsPlan), cap) - num(barQty) - num(offBoardSewn));
}
