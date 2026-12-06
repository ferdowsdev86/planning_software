// ---------------------------------------------------------------------------
// THE PRODUCTION REPORTS SHOW ONLY WHAT THE ORDERS LIST HOLDS (planner,
// 2026-12-06, 26SPJCP081: the list and the board hold GSL-251164 — 32,656 pcs
// — while the report read the ERP order: 18 POs, 39,600 pcs, 31,522 made;
// "the daily production update shows only the orders in the Orders list and
// what is planned on the board, and their output").
//
// An MBM order handed to OS is listed through its GSL orders: the PO / colour
// rows those hold (os_order_color.po_id) with the GSL's own quantity. The ERP
// books the output to the MBM order's POs — so a PO the GSL orders do not hold
// is out of the report, and a PO they hold only in part reports that part as
// its quantity. An order with no GSL rows here is left as the ERP has it.
//
// Pure — the server supplies the GSL rows; node-tested.
// ---------------------------------------------------------------------------

/**
 * @param {Array<{po_id:number, order_code:string, qty:number, po_qty:number}>} erpRows  ERP output rows (any shape that keeps these)
 * @param {Map<string, Map<number, number>>} held  MBM order code → (ERP po_id → quantity the GSL orders hold of it)
 * @returns the rows kept, each with po_qty cut to what the list holds of its PO
 */
export function scopeToList(erpRows, held = new Map()) {
    if (!held.size) return erpRows;
    const out = [];
    for (const r of erpRows) {
        const h = held.get(String(r.order_code || '').trim());
        if (!h || !h.size) { out.push(r); continue; }
        const q = h.get(Number(r.po_id));
        if (!(q > 0)) continue;
        const po = Number(r.po_qty) || 0;
        out.push({ ...r, po_qty : po > 0 ? Math.min(po, q) : q });
    }
    return out;
}
