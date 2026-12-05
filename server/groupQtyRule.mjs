// ---------------------------------------------------------------------------
// THE CONFIRM ORDER TAKES THE PROJECTION'S PLACE ONLY WHEN THE GROUP QUANTITY
// IS COMPLETE (planner, 2026-12-05: "project order and confirm order qty not
// equal → the confirm order will not replace the projected order on the board;
// the order list shows a flag: group qty not complete").
//
//   · Group quantity = the confirm quantity of the whole order (ERP PO
//     quantities; a GSL order: its PO–colour quantities) against the order
//     quantity the projection stands for. Exactly equal = complete; less or
//     more = not complete. No confirm quantity at all = nothing to judge.
//   · Not complete: the projection stays the planning row, and the order's
//     confirm rows are HELD — they are not offered for planning, so nothing
//     (Auto plan, the new-order pass, a drag from the list) can put them in
//     the projection's place.
//   · Confirm strips that ALREADY took the projection's place give it back
//     (planner, 2026-12-05: "bring the projection back"): the board turns
//     them into projection strips on open (src/projectionRestore.mjs).
//   · Not an order that is being sewn, or whose strips stand on more than one
//     unit's board: its confirm strips stay, and its further PO rows are
//     planned as before — held, they would have nowhere to stand.
//
// Pure — the server supplies the quantities and the strips; node-tested.
// ---------------------------------------------------------------------------

/** 'complete' | 'short' | 'over' | null (nothing to compare) */
export function groupQtyState(orderQty, confirmedQty) {
    const o = Number(orderQty) || 0, c = Number(confirmedQty) || 0;
    if (!(o > 0) || !(c > 0)) return null;
    return c === o ? 'complete' : c < o ? 'short' : 'over';
}

/**
 * @param {Array<{order_code, order_qty, confirmed}>} rows
 * @returns {Map<string,{orderQty:number, confirmedQty:number, state:'short'|'over'}>}
 *          the orders whose group quantity is not complete
 */
export function incompleteGroups(rows) {
    const out = new Map();
    for (const r of rows || []) {
        const code  = String(r?.order_code || '').trim();
        const state = groupQtyState(r?.order_qty, r?.confirmed);
        if (!code || !state || state === 'complete') continue;
        out.set(code, { orderQty : Number(r.order_qty), confirmedQty : Number(r.confirmed), state });
    }
    return out;
}

/**
 * Which incomplete orders keep their confirm rows off the board.
 * @param {Map} incomplete — incompleteGroups()
 * @param {Set<string>} projStrips — order codes with a live projection strip
 * @param {Set<string>} keep — order codes whose confirm strips must stay (sewing
 *        output, or strips on more than one unit's board)
 * @returns {Set<string>}
 */
export function heldOrders(incomplete, { projStrips = new Set(), keep = new Set() } = {}) {
    const out = new Set();
    for (const code of incomplete?.keys() || []) {
        if (projStrips.has(code) || !keep.has(code)) out.add(code);
    }
    return out;
}

/** held orders whose confirm strips become projection strips again */
export function restoreOrders(held, { confirmStrips = new Set(), keep = new Set() } = {}) {
    return new Set([...(held || [])].filter(code => confirmStrips.has(code) && !keep.has(code)));
}
