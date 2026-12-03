// ---------------------------------------------------------------------------
// AN MBM ORDER'S PIECES HANDED TO ITS GSL (OS) ORDER STAND ON THE BOARD ONCE
// (planner, 2026-12-03, 26FAJCP050: ERP order 9,784, of it 6,552 given to
// GSL-251391 — the old MBM strips stayed beside the new GSL strips, 16,336 on
// the board; "the board must not hold more than the order, remove the
// unnecessary strips").
//
// An OS order takes the very PO rows of the MBM order (os_order_color.po_id).
// What the GSL strips carry of a PO is no longer the MBM row's to plan: the
// MBM row's quantity on the board is the rest, and the duplicate check cuts
// the old strips down to it.
//
// A PO with ERP sewing output is left alone — which strip sewed it cannot be
// told apart, the planner decides.
//
// Pure — the server supplies the rows; node-tested.
// ---------------------------------------------------------------------------

const num = v => Math.max(0, Number(v) || 0);

/**
 * @param {Array<{carried:number, rows:Array<{po:number, qty:number}>}>} bars
 *        the GSL strips on any board: the ERP pieces each carries and its PO rows
 * @returns {Map<number, number>} PO id → ERP pieces planned on GSL strips
 */
export function osPlannedByPo(bars) {
    const out = new Map();
    for (const b of bars || []) {
        const rows = (b?.rows || []).filter(r => num(r.po) > 0 && num(r.qty) > 0);
        const total = rows.reduce((a, r) => a + num(r.qty), 0);
        if (!total) continue;
        const carried = num(b.carried) || total;
        for (const r of rows) out.set(Number(r.po), (out.get(Number(r.po)) || 0) + carried * num(r.qty) / total);
    }
    return out;
}

/**
 * @param {Array<{id:number, po:number, qty:number, code:string, sewn?:number}>} mrRows
 *        EVERY MBM confirm row of the orders looked at
 * @param {Map<number, number>} planned  osPlannedByPo
 * @returns {{byRow:Map<number, number>, byOrder:Map<string, number>}}
 *        ERP pieces of a row / of an order code that GSL strips carry
 */
export function takeFromMrRows(mrRows, planned) {
    const byRow = new Map(), byOrder = new Map();
    const left = new Map(planned || []);
    for (const r of mrRows || []) {
        if (num(r.sewn) > 0) continue;
        const po = Number(r.po);
        const take = Math.round(Math.min(num(r.qty), left.get(po) || 0));
        if (!(take > 0)) continue;
        left.set(po, left.get(po) - take);
        byRow.set(Number(r.id), take);
        byOrder.set(String(r.code), (byOrder.get(String(r.code)) || 0) + take);
    }
    return { byRow, byOrder };
}
