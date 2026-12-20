// Daily SAH (Day Plan Report tab — the factory's "Daily SAH" sheet):
//   line × day  planned SAH = Σ strips  pieces planned that day × SMV ÷ 60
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
