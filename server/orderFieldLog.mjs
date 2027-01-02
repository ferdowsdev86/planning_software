// --------------------------------------------------------------------------
// ORDER CHANGE LOG (planner, 2026-12-28, 27UNBES001: "this order changed its
// PCD but the note does not show it — I want to see the change log: PCD
// change, ex-factory change, SMV change, qty change").
//
// The ERP sync overwrote these four fields of a planning_orders row without
// a trace. Now the sync compares each row with what the ERP sends BEFORE it
// writes, and every difference becomes a row of planning_order_field_logs.
// The comparison follows the upsert itself: a blank PCD / a zero SMV from the
// ERP changes nothing there, so it is no change here either.
//
// Pure — the sync supplies the rows; node-tested.
// --------------------------------------------------------------------------

export const ORDER_LOG_FIELDS = ['pcd', 'shipment_date', 'smv', 'order_quantity'];
export const ORDER_LOG_LABEL = { pcd : 'PCD', shipment_date : 'Delivery / Ex-factory', smv : 'SMV', order_quantity : 'Order qty' };

const ymd = v => {
    const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(String(v ?? ''));
    return m && m[1] !== '0000' ? `${m[1]}-${m[2]}-${m[3]}` : null;
};

/**
 * @param {object} old  the planning_orders row as stored { pcd, shipment_date, smv, order_quantity }
 * @param {object} inc  the same fields as the ERP sends them now
 * @returns {Array<{field:string, from:string, to:string}>}
 */
export function orderFieldChanges(old, inc) {
    const out = [];
    if (!old || !inc) return out;
    const p0 = ymd(old.pcd), p1 = ymd(inc.pcd);
    if (p0 && p1 && p0 !== p1) out.push({ field : 'pcd', from : p0, to : p1 });
    const s0 = ymd(old.shipment_date), s1 = ymd(inc.shipment_date);
    if (s0 && s1 && s0 !== s1) out.push({ field : 'shipment_date', from : s0, to : s1 });
    const m0 = Number(old.smv) || 0, m1 = Number(inc.smv) || 0;
    if (m0 > 0 && m1 > 0 && Math.abs(m1 - m0) >= 0.0005) out.push({ field : 'smv', from : m0.toFixed(3), to : m1.toFixed(3) });
    const q0 = Math.round(Number(old.order_quantity) || 0), q1 = Math.round(Number(inc.order_quantity) || 0);
    if (q0 > 0 && q1 > 0 && q0 !== q1) out.push({ field : 'order_quantity', from : String(q0), to : String(q1) });
    return out;
}

/** a log row as the Notes window words it */
export function orderChangeText(c) {
    const f = String(c.field || '');
    const dm = v => { const d = ymd(v); return d ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(2, 4)}` : '—'; };
    const show = v => (f === 'pcd' || f === 'shipment_date') ? dm(v)
        : f === 'order_quantity' ? Number(v || 0).toLocaleString('en-US') : String(v ?? '—');
    const isPO = c.erp_po_id && !String(c.erp_po_id).startsWith('proj-');
    const label = isPO && f === 'order_quantity' ? 'PO row qty' : ORDER_LOG_LABEL[f] || f;
    return `${label} changed: ${show(c.old_value ?? c.from)} → ${show(c.new_value ?? c.to)}`;
}

// Confirmed strips reference colour rows. The order total and delivery date
// live on a different row (proj-*), including after conversion or re-keying.
export function stripChanges(logs, orders, parent, projection) {
    const codes = new Set(orders.map(o => o.order_code).filter(Boolean));
    if (projection) codes.add(projection);
    const ids = new Set(orders.map(o => Number(o.id)));
    return logs.filter(c => {
        const direct = ids.has(Number(c.order_row_id));
        if (!c.order_code) return direct;
        const header = String(c.erp_po_id || '').startsWith('proj-');
        // An OS strip may share its parent's header, never a sibling allocation's POs.
        if (!codes.has(c.order_code)) return header && c.order_code === parent;
        return header || direct || c.field !== 'smv';
    });
}

// Input is the PCD-only audit query, newest first. A sync can update the
// header and many POs together. Preserve separate revisions on later syncs.
export function pcdStripNotes(changes) {
    const notes = new Map();
    for (const c of changes) {
        const code = String(c.order_code || '').trim();
        const before = ymd(c.old_value), after = ymd(c.new_value);
        if (!code || !before || !after || before === after) continue;
        const key = JSON.stringify([code, before, after, c.changed_at]);
        const header = String(c.erp_po_id || '').startsWith('proj-');
        if (notes.has(key)) {
            if (header) notes.get(key).pcdHeader = true;
            continue;
        }
        notes.set(key, {
            id : 'pcd-' + c.id, po : 'ORD:' + code, orderCode : code,
            by : 'ERP', at : c.changed_at, system : true, pcdHeader : header,
            note : code + ' · ' + orderChangeText({ ...c, field : 'pcd' })
        });
    }
    return [...notes.values()];
}
