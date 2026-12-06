// ---------------------------------------------------------------------------
// AN ORDER IS NOT COMPLETE WHILE THE ERP STILL SHOWS IT UNSEWN (planner,
// 2026-12-02, GSL-251187 / 26SPNAU037: marked complete by the board on
// 29/11 17:52 with its last strip — the ERP then had about 10,300 of the
// 16,300 pcs sewn, and the order went on sewing for days: 14,581 on 02/12).
//
// The board completes an order when its last strip is finished. A strip is
// "finished" by the board's own count of what was made on it — and that
// count can be wrong for the order as a whole (output credited to the strip
// that belonged to pieces re-planned or removed earlier). The ERP's sewing
// output of the order's own PO rows is the check: when it reports output
// for the order and that output is short of the order by more than the
// tolerance, the order stays OPEN — the finished strip still leaves the
// board, the rest stays in the order list as quantity to plan, and nothing
// is lost. No ERP output at all (production reported by hand only) decides
// nothing: the board's count stands, as before.
// ---------------------------------------------------------------------------

// RULE (planner, 2026-12-06, 26UNBES002): the order is complete when the ERP
// has sewn its PLAN quantity — the order quantity + the 3 % plan allowance
// (the allowance is sewn too). Before, "within 3 % of the order" counted as
// sewn; now an order sewn to exactly its order quantity is still 3 % short.
export const PLAN_ALLOWANCE = 0.03;

/**
 * @param {Array<{id:any, qty:number, sewn:number}>} rows — the order's PO-row
 *        groups as the bars carry them (each group ONCE): its ERP quantity
 *        and the ERP's sewing output of it
 * @param {number} allowance — the plan allowance on the order quantity
 * @returns {{open:boolean, qty:number, planQty:number, sewn:number, short:number}}
 *   open = the ERP reports output and it is short of the PLAN quantity → do
 *          not complete the order; short = plan pieces still to sew
 */
export function orderErpOpen(rows, allowance = PLAN_ALLOWANCE) {
    const seen = new Set();
    let qty = 0, sewn = 0;
    for (const r of rows || []) {
        const k = String(r?.id ?? '');
        if (!k || seen.has(k)) continue;
        seen.add(k);
        const q = Number(r.qty) || 0;
        if (!(q > 0)) continue;
        qty  += q;
        sewn += Math.max(0, Number(r.sewn) || 0);
    }
    const planQty = qty > 0 ? qty + Math.round(qty * allowance) : 0;
    const short = Math.max(0, planQty - sewn);
    return { open : qty > 0 && sewn > 0 && short > 0.5, qty, planQty, sewn, short };
}
export const ORDER_COMPLETE_TOLERANCE = PLAN_ALLOWANCE;   // kept for callers of the old name
