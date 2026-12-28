// A PARKED GROUP STRIP CARRIES ITS MEMBER ROWS (2026-12-26, 27SUNAU012).
//
// A PO-group strip stands for every row in its notes.idList, also while it
// waits on the Holding Row. The order-status reconcile read coverage only
// from strips ON A LINE (coveredRowIds — right for the row STATUS: a parked
// strip's rows are 'unplanned'), and "is a strip already there?" only from
// the ANCHOR row (anchoredRowIds). So the 12 member rows of the parked
// 9,405-pc strip of 27SUNAU012 — unplanned, no strip anchored on them, the
// order's other colour on Line 08 — counted as stranded and each got an
// "EV-C<row>-SEW-REST" strip: the same 8,995 pcs on the Holding Row twice.
//
// The rule, the same one coveredRowIds applies to strips on a line: the
// strips of ONE group (same idList), on a line or parked, hold the group's
// member rows while they still add up — strips + the rows' sewn output ≥ the
// rows' quantity. A group whose sibling strips were cancelled does not add
// up and its rows stay stranded (26SPNAU027: 12,072 pcs planned nowhere).
//
// bars  : live strips [{ planned_quantity, notes }] (notes: JSON text or object)
// qtyOf : Map(row id → order quantity), sewnOf : Map(row id → pcs sewn)
// → Set of row ids a standing group carries
export function idListOf(notes) {
    let n = notes;
    if (typeof n === 'string') { try { n = JSON.parse(n || '{}'); } catch { n = null; } }
    const l = n && !Array.isArray(n) && Array.isArray(n.idList) ? n.idList : [];
    return [...new Set(l.map(Number).filter(v => v > 0))];
}

export function groupHeldRows(bars, { qtyOf = new Map(), sewnOf = new Map() } = {}) {
    const groups = new Map();   // sorted idList → { ids, barQty }
    for (const b of bars || []) {
        const ids = idListOf(b.notes);
        if (!ids.length) continue;
        const key = [...ids].sort((x, y) => x - y).join(',');
        const g = groups.get(key) || groups.set(key, { ids, barQty : 0 }).get(key);
        g.barQty += Number(b.planned_quantity) || 0;
    }
    const out = new Set();
    for (const g of groups.values()) {
        const rowsQty = g.ids.reduce((t, i) => t + (Number(qtyOf.get(i)) || 0), 0);
        const sewn    = g.ids.reduce((t, i) => t + (Number(sewnOf.get(i)) || 0), 0);
        if (g.barQty + sewn + 0.5 >= rowsQty) for (const i of g.ids) out.add(i);
    }
    return out;
}

// AN ORDER WHOSE STRIPS ALREADY CARRY ITS PLAN QUANTITY HAS NO STRANDED ROW
// (planner, 2026-12-28, 26SUJCP022). The planner shared an 11,010-pc order
// out over two lines as 5,671 + 5,669 (11,340 = the order + 3 %). The group
// strip of three rows (7,544 pcs) held 5,671 and the strip on the fourth row
// (3,466 pcs) held 5,669 — row by row the group read 2,038 short, its rows
// were released as 'unplanned' and a "rest" strip of 2,099 was parked for
// them: 13,681 on the board for 11,340, again after every delete. Row-wise
// coverage says where a quantity is planned, never whether it is: that is
// the ORDER's arithmetic — live strips (every row, lines and Holding Row)
// against the plan quantity of its open confirm rows.
//
// planOf : Map(order code → plan pcs of its open confirm rows)
// barOf  : Map(order code → plan pcs on its live sewing strips)
// → Set of order codes that need no rest strip
export const carryTol = plan => Math.max(10, Math.round((Number(plan) || 0) * 0.015));
export function ordersCarriedInFull(planOf = new Map(), barOf = new Map()) {
    const out = new Set();
    for (const [code, plan] of planOf) {
        const p = Number(plan) || 0, b = Number(barOf.get(code)) || 0;
        if (p > 0 && b + carryTol(p) >= p) out.add(code);
    }
    return out;
}
