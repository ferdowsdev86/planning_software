// Clip before month grouping, so partial months and all totals share one basis.
export function reportSlice(days, from, to, cm, boardQty = null) {
    const visible = Object.fromEntries(Object.entries(days).filter(([k]) =>
        boardQty != null || (k >= from && k <= to)));
    const qty = boardQty ?? Object.values(visible).reduce((sum, v) => sum + v, 0);
    return { visible, qty, totalCm : Math.round(qty * cm * 100) / 100 };
}

export function workingDate(date, lines, lineOff, unitOff) {
    return lines.length ? lines.some(r => !lineOff(date, r.id)) : !unitOff(date);
}

// Only the leading edge is a new drop target. A drop on the body or
// trailing edge keeps the existing "after" rule.
export function insertEdge(bars, date, x, coordinate, locked) {
    let best = date, distance = 9;
    for (const bar of bars) {
        if (bar.startDate > date || bar.endDate <= date || locked(bar)) continue;
        const left = coordinate(bar.startDate), right = coordinate(bar.endDate);
        if (left == null || right == null) continue;
        const dx = Math.abs(x - left);
        if (dx < distance && dx < (right - left) / 2) {
            best = new Date(bar.startDate);
            distance = dx;
        }
    }
    return best;
}
