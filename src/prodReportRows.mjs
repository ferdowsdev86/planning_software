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

// ---------------------------------------------------------------------------
// REMAINING = PLAN QTY − MADE SO FAR, per PO / colour (planner, 2026-12-02:
// "add Plan Qty beside Order Qty; plan qty − made so far = remaining qty").
// A PO sewn on several lines is still ONE PO: its "made so far" is its output
// on every line, and what remains is counted once — the report's line rows
// printed order qty − that line's own output (7207493A 4TN, 2,800 pcs: Line 04
// "remaining 1,062", Line 06 "remaining 1,741", while 2,797 were made in all).
// ---------------------------------------------------------------------------

/** the PO / colour a report row belongs to */
export const poKeyOf = it => [it.order, it.style, it.po, it.color].map(norm).join('|');

/**
 * @param {Array<{order, style, po, color, orderQty:number, made:number}>} items
 *        — every line row of the report (made = that line's output so far)
 * @param {(q:number)=>number} planOf — the plan-quantity rule (order qty + 3 %)
 * @returns {Map<string, {orderQty, planQty, made, rest, over}>} per PO / colour
 *   over = pieces made BEYOND the plan qty of that PO. They are in "made" but
 *   are no remainder of another PO, so for an order:
 *       plan qty = made − over + remaining
 *   (26SPNAU037: 16,789 = 14,581 − 21 + 2,229 — 7207930A 4TN made 3,214 of 3,193)
 */
export function poTotals(items, planOf) {
    const out = new Map();
    for (const it of items || []) {
        const k = poKeyOf(it);
        let t = out.get(k);
        if (!t) { t = { orderQty : 0, planQty : 0, made : 0, rest : 0, over : 0 }; out.set(k, t); }
        t.orderQty = Math.max(t.orderQty, Number(it.orderQty) || 0);     // the PO's quantity, whichever line states it
        t.made    += Number(it.made) || 0;                               // every line
    }
    for (const t of out.values()) {
        t.planQty = Math.max(0, Number(planOf ? planOf(t.orderQty) : t.orderQty) || 0);
        t.moved   = 0;                                                   // made beyond plan, handed to a short PO of the lot
        t.got     = 0;                                                   // made on another PO of the lot, counted here
    }
    // A PO cannot have made more than its plan qty (planner, 2026-12-09,
    // 26SPJCP110 BLUE TILDA STRIPE: PO …994 plan 124 "made 138, 14 over" while
    // PO …993 still had 29 to go): the ERP books a bundle to the PO it was cut
    // under, so the pieces beyond a PO's plan qty are counted on the POs of
    // the SAME lot (order + style + colour) that are still short — in PO
    // order. Only what no PO of the lot can take stays "over plan".
    const lots = new Map();
    for (const [k, t] of out) {
        const [order, style, , color] = k.split('|');
        const lk = [order, style, color].join('|');
        if (!lots.has(lk)) lots.set(lk, []);
        lots.get(lk).push([k, t]);
    }
    for (const list of lots.values()) {
        list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        let excess = list.reduce((a, [, t]) => a + Math.max(0, t.made - t.planQty), 0);
        if (!(excess > 0)) continue;
        for (const [, t] of list) if (t.made > t.planQty) { t.moved = t.made - t.planQty; t.made = t.planQty; }
        for (const [, t] of list) {
            if (!(excess > 0)) break;
            const take = Math.min(excess, Math.max(0, t.planQty - t.made));
            if (take > 0) { t.made += take; t.got += take; excess -= take; }
        }
        if (excess > 0) {                                                // the whole lot is over-sewn: the rest stays over plan, on the PO that made it
            for (const [, t] of list) { if (!(excess > 0)) break; if (t.moved > 0) { const back = Math.min(excess, t.moved); t.made += back; t.moved -= back; excess -= back; } }
        }
    }
    for (const t of out.values()) {
        t.rest = Math.max(0, t.planQty - t.made);
        t.over = Math.max(0, t.made - t.planQty);
    }
    return out;
}
