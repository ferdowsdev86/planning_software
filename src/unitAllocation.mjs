// One allowance per production unit and parent order, including the
// subcontract's bars. Quantities here are pieces, not capacity hours.
export const planLimit = qty => Math.floor((Number(qty) * 103 + 50) / 100);
export const orderKey = code => String(code ?? '').trim().toUpperCase();

export function allocationIndex(rows, units) {
    const parents = new Map(), children = new Map();
    for (const r of rows) {
        const unit = Number(units[r.os_unit_id]);
        const parent = orderKey(r.mr_order_code), child = orderKey(r.os_order_code);
        const qty = Number(r.order_qty);
        if (!unit || !parent || !child || !(qty > 0) || children.has(child)) continue;
        const key = unit + '/' + parent;
        const group = parents.get(key) || { unit, parent, qty : 0, codes : [parent] };
        group.qty += qty;
        if (parent !== child) group.codes.push(child);
        parents.set(key, group);
        children.set(child, { group, qty });
    }
    return { parents, children };
}

export function allocationConflicts(index, before, after) {
    const problems = [];
    for (const group of index.parents.values()) {
        const { unit, parent, qty, codes } = group;
        const sum = (totals, keys) => keys.reduce((n,c) => n + (totals.get(unit + '/' + c) || 0), 0);
        const check = (keys, code, allocated) => {
            const plan = sum(after, keys), previous = sum(before, keys), limit = planLimit(allocated);
            // Allow unrelated edits and repairs of pre-existing excess.
            if (plan > limit && plan > previous) problems.push({ unit, code, allocated, limit, plan, excess : plan - limit });
        };
        check(codes, parent, qty);
        for (const child of codes.slice(1)) check([child], child, index.children.get(child).qty);
    }
    return problems;
}

// Work out a reversible proposal. Prefer unstarted holding strips to
// production lines. Never cut a protected strip or consume a tolerance.
export function allocationPreview(bars, allocated) {
    if (!Number.isSafeInteger(allocated) || allocated <= 0) throw Error('Missing unit allocation');
    const limit = planLimit(allocated);
    let onLines = 0, holding = 0;
    for (const b of bars) {
        if (!Number.isSafeInteger(b.qty) || b.qty < 0) throw Error('Invalid strip quantity');
        if (b.hold) holding += b.qty;
        else onLines += b.qty;
    }
    const excess = Math.max(0, onLines + holding - limit);
    let left = excess;
    const changes = [];
    for (const b of bars.filter(b => !b.fixed && !b.made).sort((a,b) =>
        Number(b.hold)-Number(a.hold) || b.start-a.start || String(a.key).localeCompare(String(b.key)))) {
        if (!left) break;
        const cut = Math.min(left, b.qty);
        if (cut) changes.push({ key : b.key, qty : b.qty - cut });
        left -= cut;
    }
    return { allocated, limit, onLines, holding, excess, left, changes };
}
