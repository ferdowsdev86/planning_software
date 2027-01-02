// One parent per board, one detail per delivery date. Split strips contribute
// pieces, never a second copy of the order header or GSL allocation.
export function monthlyOrders(pieces) {
    const groups = new Map();
    for (const p of pieces) {
        if (!p.code || !p.ship || !(p.base > 0)) continue;
        const g = groups.get(p.code) || { dates : new Map(), allocation : 0, header : 0 };
        groups.set(p.code, g);
        g.allocation = Math.max(g.allocation, Number(p.allocation) || 0);
        g.header = Math.max(g.header, Number(p.header) || 0);
        const row = g.dates.get(p.ship) || {
            month : p.ship.slice(0,7), ship : p.ship, code : p.code, buyer : p.buyer,
            qty : 0, plan : 0, late : 0, lines : new Set(), targets : new Set()
        };
        g.dates.set(p.ship, row);
        row.qty += p.base;
        if (p.line) {
            row.plan += p.plan;
            row.late += p.late;
            row.lines.add(p.line);
            row.targets.add(p.target);
        }
    }
    const out = [];
    for (const g of groups.values()) {
        const rows = [...g.dates.values()].sort((a,b) => a.ship.localeCompare(b.ship));
        const total = rows.reduce((n,r) => n + r.qty, 0);
        // Split an order-level allocation by the base pieces of each delivery.
        // Cumulative rounding keeps the split exactly equal to the unit total.
        const order = g.allocation || g.header || total;
        let base = 0, used = 0;
        for (const r of rows) {
            base += r.qty;
            const assigned = Math.round(order * base / total);
            out.push({ ...r, qty : assigned - used, lines : [...r.lines].sort().join(', '),
                target : [...r.targets].sort().join(', ') });
            used = assigned;
        }
    }
    return out.sort((a,b) => a.month.localeCompare(b.month) || b.late - a.late || a.code.localeCompare(b.code));
}

export function lateTotals(rows) {
    let qty = 0, plan = 0, late = 0;
    const orders = new Set(), delayed = new Set();
    for (const r of rows) {
        orders.add(r.code);
        if (r.late > 0) delayed.add(r.code);
        qty += r.qty;
        plan += r.plan;
        late += r.late;
    }
    return { orders : orders.size, delayed : delayed.size, qty, plan, late,
        pct : qty ? 100 * late / qty : null, orderPct : orders.size ? 100 * delayed.size / orders.size : null };
}

export function monthlySummary(rows) {
    const months = new Map();
    for (const r of rows) {
        if (!months.has(r.month)) months.set(r.month, []);
        months.get(r.month).push(r);
    }
    return [...months].map(([month, details]) => ({month, ...lateTotals(details), details}));
}

// Production already entered is not a future late target.
export function latePieces(days, cutoff) {
    return days.reduce((n,d) => d.date > cutoff ? n + (Number(d.q) || 0) : n, 0);
}
