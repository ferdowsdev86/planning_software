// Daily SAH (Day Plan Report tab — the factory's "Daily SAH" sheet):
//   line × day  planned SAH = the line's man hours of the day × the day's plan
//                efficiency = MP × the day's FULL plan hours × Eff % ÷ 100
//                (planner, 2026-12-26: "man hour full hour × eff" — not the
//                pieces × SMV ÷ 60 of the strips, which counted a strip's
//                left-over pieces lumped on one day and over-lapping strips,
//                so a 47-people line showed 540 / 1,396 SAH on an 11.5-h day).
//                MP = the MP column, hours = the Plan Hours tab's cell, Eff =
//                the Plan Efficiency tab's cell (plan-qty weighted over the
//                day's strips, learning-curve days at their ramp figure) — so
//                the three tabs agree cell by cell. A day with no plan on the
//                line (no efficiency) or an off day (no hours) carries nothing.
//   per floor ("Unit-1", "Unit-2") a Sub-Total row, then the grand total
//   Total SAH     = the row's SAH over the columns shown
//   AVG daily SAH = Total SAH ÷ WORKING days (an off day is not a day the
//                   line could earn SAH on — the sheet: 23,373.1 ÷ 29 = 806.0
//                   for a December with two off days)
// Pure: the report hands in its lines and columns, nothing is read or saved.

const num = v => Number(v) || 0;

/** SAH of a strip's day plan: { day: pieces } × SMV ÷ 60 → { day: SAH } */
export function sahOfDays(days, smv) {
    const out = {};
    const m = num(smv);
    for (const [k, q] of Object.entries(days || {})) {
        const v = num(q) * m / 60;
        if (v > 0) out[k] = v;
    }
    return out;
}

/** One line, one day: man power × the day's full plan hours × efficiency % */
export function sahOfLineDay(manpower, hours, effPct) {
    const v = num(manpower) * num(hours) * num(effPct) / 100;
    return v > 0 ? v : 0;
}

/**
 * A line's day SAH from the report's own figures.
 * @param {{ manpower : number, hours : Object<string, number>,
 *           effW : Object<string, number>, effQ : Object<string, number> }} p
 *   hours — { day : the line's full plan hours (0 / missing = off) }
 *   effW / effQ — the Plan Efficiency tab's sums: Σ qty × eff and Σ qty per
 *   day; the day's efficiency is their ratio, rounded as the tab prints it
 * @returns {Object<string, number>} { day : SAH } — only days with a figure
 */
export function lineDaySah({ manpower, hours = {}, effW = {}, effQ = {} } = {}) {
    const out = {};
    for (const [k, q] of Object.entries(effQ || {})) {
        if (!(num(q) > 0)) continue;
        const v = sahOfLineDay(manpower, hours?.[k], Math.round(num(effW?.[k]) / num(q)));
        if (v > 0) out[k] = v;
    }
    return out;
}

/**
 * @param {{ lines : Array<{floor, line, manpower, days : Object<string, number>, workDays? : number}>,
 *           keys : string[], workDays : number }} p
 *   lines    — in board order; days = { column key : SAH }; workDays = the
 *              line's own working days (a line off day), else the report's
 *   keys     — the column keys shown (off-day columns included)
 *   workDays — working days of the report's columns (sub-totals, grand total)
 * @returns {{ floors : Array<{floor, lines, sub}>, grand }} — each row carries
 *   days (shown columns only), total and avg; sub / grand also manpower
 */
export function dailySahMatrix({ lines = [], keys = [], workDays = 0 } = {}) {
    const wd = Math.max(0, num(workDays));
    const finish = (row, days) => {
        row.total = keys.reduce((a, k) => a + num(row.days[k]), 0);
        row.avg   = days > 0 ? row.total / days : 0;
        return row;
    };
    const floors = new Map();
    const grand = { manpower : 0, days : {} };
    for (const l of lines) {
        const key = l.floor || '—';
        if (!floors.has(key)) floors.set(key, { floor : key, lines : [], sub : { manpower : 0, days : {} } });
        const f = floors.get(key);
        const row = { floor : key, line : l.line || '—', manpower : num(l.manpower), days : {} };
        for (const k of keys) {
            const v = num(l.days?.[k]);
            if (!(v > 0)) continue;
            row.days[k]   = v;
            f.sub.days[k] = (f.sub.days[k] || 0) + v;
            grand.days[k] = (grand.days[k] || 0) + v;
        }
        f.sub.manpower += row.manpower;
        grand.manpower += row.manpower;
        f.lines.push(finish(row, l.workDays == null ? wd : Math.max(0, num(l.workDays))));
    }
    for (const f of floors.values()) finish(f.sub, wd);
    return { floors : [...floors.values()], grand : finish(grand, wd) };
}

/** A day cell: whole SAH, blank when nothing is planned ("784", "-") */
export const sahCell = v => num(v) > 0 ? Math.round(num(v)).toLocaleString('en-US') : '-';
/** Total / AVG cell: one decimal, as the sheet prints it ("23,373.1") */
export const sahTotal = v => num(v).toLocaleString('en-US', { minimumFractionDigits : 1, maximumFractionDigits : 1 });
