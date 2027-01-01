// A subcontract is a share of its parent's demand. The two sets of
// physical strips must remain visible when linked orders are requested.
export function demandSummary(rows) {
    const orders = new Map();
    for (const r of rows) {
        const key = r.code || r.order;
        const o = orders.get(key) || { pieces : new Map(), header : 0, saved : 0 };
        if (r.parent) o.parent = r.parent;
        if (r.header > 0) o.header = Number(r.header);
        o.saved = Math.max(o.saved, Number(r.fullOrderQty) || 0);
        if (r.po) o.pieces.set(JSON.stringify([r.po,r.color]), Number(r.orderQty) || 0);
        if (r.erpOutput != null) o.output = Number(r.erpOutput);
        orders.set(key, o);
    }
    let qty = 0, linked = 0;
    for (const o of orders.values()) {
        if (o.parent && orders.has(o.parent)) { linked++; continue; }
        qty += o.header || Math.max(o.saved, [...o.pieces.values()].reduce((a,b) => a+b, 0));
    }
    return { count : orders.size, qty, linked, output : orders.size === 1 ? orders.values().next().value.output : undefined };
}

export function matchesOrder(match, code, row, twin, includeLinked) {
    if (!match) return true;
    return [code, row.mbmOrder, row.po, row.os?.code, ...(Array.isArray(row.poList) ? row.poList : [])]
        .some(v => v && match(v)) || !!(includeLinked && twin && match(twin));
}

export function carryBox(box, source, x, y, grabX, grabY) {
    if (!box || !source) return box;
    return { ...box, left : x - grabX, top : y - grabY, width : source.width, height : source.height };
}

// Off-board open demand cannot be labelled as work on a production line.
export function planBalance(rows) {
    let net = 0, hold = 0, off = 0;
    for (const r of rows) {
        const left = (Number(r.qty) || 0) - (Number(r.done) || 0);
        net += left;
        if (r.off) off += Math.max(0, left);
        else if (r.hold) hold += Math.max(0, left);
    }
    const remain = Math.max(0, net);
    const holdRemain = Math.min(remain, hold);
    const offRemain = Math.min(remain - holdRemain, off);
    return { remain, holdRemain, offRemain, onLineRemain : remain - holdRemain - offRemain };
}
