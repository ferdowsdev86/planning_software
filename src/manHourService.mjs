// ---------------------------------------------------------------------------
// DAY MAN HOUR (planner, 2026-12-20: the factory's "Daily OT Man hour" sheet
// as a tab of the Day Plan Report).
// A line's OT man hours of a day = manpower × the hours it works BEYOND the
// normal day: a 96-people line on a 13-hour day with an 8-hour normal day =
// 96 × 5 = 480; on a 10-hour day 192; on a day of 8 hours or less 0. An off
// day (no hours) carries nothing and does not count as a working day.
// Per line: the day (or month) columns, the Total and the AVG daily figure
// (total ÷ the line's working days in the range — a 0-OT working day counts,
// as on the sheet: 12,096 ÷ 29 = 417). Lines are grouped by floor / unit with
// a sub-total row each and a grand total; a group's working days are the days
// any of its lines works.
// Normal hours 0 → the figures are the TOTAL man hours of the day.
// ---------------------------------------------------------------------------
export const NORMAL_DAY_HOURS = 8;

const r1 = v => Math.round(v * 10) / 10;

/** OT man hours of one line on one day; null on an off day */
export function otManHours(manpower, hours, normal = NORMAL_DAY_HOURS) {
    const h = Number(hours) || 0;
    if (!(h > 0)) return null;
    return r1((Number(manpower) || 0) * Math.max(0, h - (Number(normal) || 0)));
}

/**
 * lines  : [{ floor, line, manpower, hours : { 'YYYY-MM-DD' : hours (0 / null = off) } }]
 * colOf  : ymd → column key (the day itself, or its month)
 * returns { groups : [{ floor, rows, sub }], grand } — a row / sub / grand is
 * { manpower, cols : { key : man hours | null }, total, workDays, avg }
 */
export function buildManHourMatrix(lines, { normal = NORMAL_DAY_HOURS, colOf = k => k } = {}) {
    const sumInto = (acc, ymd, v) => {
        const k = colOf(ymd);
        acc.cols[k] = r1((acc.cols[k] || 0) + v);
        acc.total = r1(acc.total + v);
        acc._days.add(ymd);
    };
    const blank = extra => ({ ...extra, manpower : 0, cols : {}, total : 0, _days : new Set() });
    const close = a => {
        const { _days, ...x } = a;
        x.workDays = _days.size;
        x.avg = _days.size ? Math.round(a.total / _days.size) : 0;
        return x;
    };
    const groups = new Map();
    const grand = blank({});
    for (const l of lines || []) {
        const key = l.floor || '—';
        if (!groups.has(key)) groups.set(key, { floor : key, rows : [], sub : blank({}) });
        const g = groups.get(key);
        const row = blank({ floor : key, line : l.line });
        row.manpower = Number(l.manpower) || 0;
        g.sub.manpower += row.manpower;
        grand.manpower += row.manpower;
        for (const [ymd, h] of Object.entries(l.hours || {})) {
            const v = otManHours(row.manpower, h, normal);
            if (v == null) continue;
            sumInto(row, ymd, v);
            sumInto(g.sub, ymd, v);
            sumInto(grand, ymd, v);
        }
        g.rows.push(close(row));
    }
    return { groups : [...groups.values()].map(g => ({ floor : g.floor, rows : g.rows, sub : close(g.sub) })), grand : close(grand) };
}
