// Daily SAH (Day Plan Report tab — the factory's "Daily SAH" sheet):
//   line × day  planned SAH = the line's man hours of the day × the day's plan
//                efficiency = MP × the day's plan hours × Eff % ÷ 100
//                (planner, 2026-12-26: "man hour full hour × eff" — not the
//                pieces × SMV ÷ 60 of the strips, which counted a strip's
//                left-over pieces lumped on one day and over-lapping strips,
//                so a 47-people line showed 540 / 1,396 SAH on an 11.5-h day).
//                Worked out strip by strip from the BOARD's own plan of the
//                day (planner, 2026-12-26, "SAH not showing correctly": the
//                report had an efficiency of its own — a G-Star strip the
//                planner runs at 45 % read 18 %, 35 SAH on a 64-people line —
//                and a 1-hour strip earned a full day):
//                  strip × day = MP × the hours the strip sews that day (ramp
//                  hours at their stage) × the strip's board efficiency
//                A line busy the whole day on one strip = MP × Plan Hours ×
//                Plan Efficiency, cell by cell; a line that sews one hour
//                earns one hour — so the SAH agrees with the day's Plan Qty. A line's day never exceeds its full man
//                hours at its best strip's efficiency (over-lapping strips).
//                An off day or a day with no plan carries nothing.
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
 * One strip, one day (the board's simulation of the day).
 * @param {{ manpower, effPct, effHrs, dayEffHrs, q, cap }} p
 *   effPct    — the efficiency the board plans the strip with
 *   effHrs    — peak-equivalent hours of the part of the day the strip covers
 *               (a ramp hour counts at its stage: 11 h at 20 % = 2.2)
 *   dayEffHrs — the same for the line's WHOLE day (default: effHrs)
 *   q / cap   — pieces planned on the day / the pieces the covered hours make.
 *               The SAH follows the pieces the report shows for the day:
 *               a strip that ends before its window does earns only the hours
 *               it sews; pieces left over at the bar's end, which the plan
 *               puts on its last day (q > cap), earn their own hours too —
 *               but never more than the whole day has
 */
export function stripDaySah({ manpower, effPct, effHrs, dayEffHrs, q, cap } = {}) {
    const c = num(cap), made = num(q), h = num(effHrs);
    if (!(c > 0) || !(made > 0) || !(h > 0)) return 0;
    const day = Math.max(h, num(dayEffHrs));
    return sahOfLineDay(manpower, Math.min(h * made / c, day), effPct);
}

/**
 * A line's day SAH: the sum of its strips, held to the line's full man hours.
 * @param {{ manpower : number, hours : Object<string, number>,
 *           sah : Object<string, number>, effMax : Object<string, number> }} p
 *   hours  — { day : the line's full plan hours (0 / missing = off) }
 *   sah    — { day : Σ stripDaySah of the line's strips }
 *   effMax — { day : the highest board efficiency among those strips }
 * @returns {Object<string, number>} { day : SAH } — only days with a figure
 */
export function lineDaySah({ manpower, hours = {}, sah = {}, effMax = {} } = {}) {
    const out = {};
    for (const [k, raw] of Object.entries(sah || {})) {
        const ceil = sahOfLineDay(manpower, hours?.[k], effMax?.[k]);
        const v = Math.min(num(raw), ceil);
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
