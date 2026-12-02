// ---------------------------------------------------------------------------
// The rows a production REPORT is built on (planner, 2026-12-02, 26SPNAU037:
// "total production is done but the report does not show the full
// production").
//
// The production table holds only the days a sync pulled, so a report built
// on it alone is as complete as the syncing was. The reports read the ERP's
// own sewing output (GET /production-history — every day, every line) and
// add from the table only what the ERP does NOT hold: a figure typed by hand
// for a PO (or, without a PO, an order) on a day the ERP books nothing for it.
// A day the ERP does report is the ERP's — the table's rows of that PO and
// day (the same output, keyed to a bar) are left out, never counted twice.
// ---------------------------------------------------------------------------

const dayOf = d => (typeof d === 'string' ? d.slice(0, 10) : new Date(d).toLocaleDateString('en-CA'));
const norm  = v => String(v ?? '').trim().toUpperCase();

/**
 * @param {Array} erpRows — rows read from the ERP (production table shape)
 * @param {Array} tableRows — rows of day_production_update_plan
 * @param {{priorBefore?:string}} opt — a period report: the ERP side carries
 *        ONE row per PO × line for everything made before this date, so a
 *        table row dated before it is left out when the ERP knows its PO
 * @returns {{rows:Array, fromErp:number, fromTable:number, dropped:number}}
 */
export function mergeReportRows(erpRows, tableRows, { priorBefore = null } = {}) {
    const erp = Array.isArray(erpRows) ? erpRows : [];
    const tab = Array.isArray(tableRows) ? tableRows : [];
    const byPo = new Set(), byOrder = new Set(), poKnown = new Set();
    for (const r of erp) {
        const d = dayOf(r.save_date);
        if (norm(r.po_number)) {
            byPo.add(`${norm(r.po_number)}|${norm(r.color)}|${d}`), byPo.add(`${norm(r.po_number)}||${d}`);
            poKnown.add(`${norm(r.po_number)}|${norm(r.color)}`), poKnown.add(`${norm(r.po_number)}|`);
        }
        if (norm(r.order_no)) byOrder.add(`${norm(r.order_no)}|${d}`);
    }
    const kept = [];
    let dropped = 0;
    for (const r of tab) {
        const d = dayOf(r.save_date);
        const po = norm(r.po_number);
        // before the period: the ERP's one "made before" row of this PO stands for it
        if (priorBefore && d < priorBefore && po && po !== '—' && (poKnown.has(`${po}|${norm(r.color)}`) || (!norm(r.color) && poKnown.has(`${po}|`)))) { dropped++; continue; }
        // the ERP reports this PO (this colour of it) on this day → its figure stands
        const covered = po && po !== '—'
            ? (byPo.has(`${po}|${norm(r.color)}|${d}`) || (!norm(r.color) && byPo.has(`${po}||${d}`)))
            : (norm(r.order_no) && byOrder.has(`${norm(r.order_no)}|${d}`));
        if (covered) dropped++;
        else kept.push(r);
    }
    return { rows : [...erp, ...kept], fromErp : erp.length, fromTable : kept.length, dropped };
}
