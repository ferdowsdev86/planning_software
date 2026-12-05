// ---------------------------------------------------------------------------
// AN ORDER THAT IS NOT IN THE ORDERS LIST DOES NOT STAND ON THE BOARD
// (planner, 2026-12-05, 2627G-S135: the ERP holds the order with quantity 0 —
// it is in no Orders list — yet its strip still stood on CEIL Line 21: "an
// order like this is removed from the board").
//
// Which ORDER is gone (its strips leave the board when the board is opened;
// Save makes it permanent):
//   · 'dropped' — the ERP still knows the order code, but it is no production
//     order any more: order quantity 0, or a sample / sample courier / 2nd
//     quality order (erpOrderOk — the Orders list's own test);
//   · 'unknown' — the order code is neither in the ERP nor in the OS system
//     (a deleted GSL order, an order entered again under a new number).
// NOT gone: an order whose PO or colour left the ERP while the order itself
// is still there (the planner decides — the strip stays flagged), an order
// the OS system still holds under either of its codes, and anything a failed
// or empty lookup cannot prove. A strip with sewing output stays as well (the
// board checks that — the planner closes it).
//
// Pure — the server supplies the lookups; node-tested.
// ---------------------------------------------------------------------------

/**
 * @param {Iterable<string>} codes — order codes of the live strips
 * @param {object} o
 * @param {Map<string,boolean>|null} o.erp  ERP order code → still a production
 *        order (qty > 0, not a sample type); null = the lookup failed
 * @param {Set<string>|null} o.os  codes the OS system holds (os_order_code and
 *        mr_order_code of its active orders); null = the lookup failed
 * @param {number} o.osTotal  active orders in the OS system (0 = the table is
 *        being re-loaded: nothing is "unknown" then)
 * @returns {Map<string,'dropped'|'unknown'>}
 */
export function goneOrders(codes, { erp = null, os = null, osTotal = 0 } = {}) {
    const out = new Map();
    // an ERP lookup that failed or found NONE of the board's orders proves nothing
    if (!(erp instanceof Map) || !erp.size) return out;
    const osOk = os instanceof Set && Number(osTotal) > 0;
    for (const raw of codes || []) {
        const c = String(raw || '').trim();
        if (!c || out.has(c)) continue;
        if (os instanceof Set && os.has(c)) continue;          // the OS system holds it
        if (erp.has(c)) { if (!erp.get(c) && os instanceof Set) out.set(c, 'dropped'); continue; }
        if (osOk) out.set(c, 'unknown');
    }
    return out;
}

export const GONE_REASON = {
    dropped : 'order dropped in ERP (qty 0) or sample / 2nd quality',
    unknown : 'order no longer in ERP / OS (deleted or entered under a new number)'
};
