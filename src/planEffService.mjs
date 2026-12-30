// ---------------------------------------------------------------------------
// PLAN EFFICIENCY OF THE DAY PLAN REPORT = SAH ÷ MAN HOURS (planner,
// 2026-12-27: "SAH ÷ man hour"; his check of CEIL Line 01, 02/01/27: 1,561 pcs
// × SMV 23 = 35,903 min ÷ (64 people × 11 h × 60) = 85 %).
//   SAH       = plan pieces × SMV ÷ 60
//   man hours = man power × the line's plan hours of the day — counted ONLY on
//               the days the line has a plan, and once per line and day
//               however many strips share the day
// A day, a line, a floor, a buyer, the whole report: Σ SAH ÷ Σ man hours.
// A line that sews half a day, or a learning-curve day, therefore reads lower
// than its strips' own Plan Eff % — the man hours of the whole day are spent.
// A buyer / order gets its share of a line-day's man hours by the hours its
// pieces need there (pieces × SMV ÷ the strip's efficiency).
// Pure — the board supplies the pieces, SMV and hours; node-tested.
// ---------------------------------------------------------------------------
const num = v => Number(v) || 0;

/** SAH ÷ man hours as a whole % (0 when there are no man hours) */
export const effPct = (sah, manHours) => (num(manHours) > 0 ? Math.round(num(sah) / num(manHours) * 100) : 0);

/**
 * One line of the report.
 * @param {object} o
 * @param {number} o.manpower
 * @param {Object<string,number>} o.hours  ymd → the line's plan hours of the day (0 = off)
 * @param {Array<{days:Object<string,number>, smv:number, eff:number}>} o.rows
 *        the line's strips: ymd → pieces, the strip's SMV and its plan efficiency %
 * @param {(ymd:string)=>boolean} [o.inRange]  the days the report covers
 * @returns {{daySah:Object, dayMh:Object, sah:number, mh:number, rows:Array<{sah:number, mh:number}>}}
 */
export function lineEffDays({ manpower, hours = {}, rows = [], inRange = () => true } = {}) {
    const mp = num(manpower);
    const daySah = {}, dayMh = {}, dayLoad = {};
    const per = (rows || []).map(r => {
        const smv = num(r.smv), eff = num(r.eff) > 0 ? num(r.eff) : 100;
        const sah = {}, load = {};
        for (const [k, q] of Object.entries(r.days || {})) {
            if (!(num(q) > 0) || !inRange(k)) continue;
            sah[k]  = num(q) * smv / 60;
            load[k] = sah[k] / (eff / 100);
            daySah[k]  = (daySah[k] || 0) + sah[k];
            dayLoad[k] = (dayLoad[k] || 0) + load[k];
        }
        return { sah, load };
    });
    for (const k of Object.keys(daySah)) dayMh[k] = mp * Math.max(0, num(hours[k]));
    const out = per.map(p => {
        let sah = 0, mh = 0;
        for (const k of Object.keys(p.sah)) {
            sah += p.sah[k];
            mh  += dayLoad[k] > 0 ? dayMh[k] * p.load[k] / dayLoad[k] : 0;
        }
        return { sah, mh };
    });
    const sum = m => Object.values(m).reduce((a, v) => a + v, 0);
    return { daySah, dayMh, sah : sum(daySah), mh : sum(dayMh), rows : out };
}

/** Σ of a ymd-keyed map for a report column: the day itself, or its month ('YYYY-MM') */
export function colSum(map, colKey) {
    if (!map) return 0;
    if (String(colKey).length > 7) return num(map[colKey]);
    let t = 0;
    for (const [k, v] of Object.entries(map)) if (k.slice(0, 7) === colKey) t += num(v);
    return t;
}

/**
 * The report's strips summed by any key (buyer, product …) — one code path for
 * every "… WISE PLAN QTY" table, so their totals are the report's totals:
 *   qty  = plan pieces            sah = pieces × SMV ÷ 60 (whole SAH)
 *   eff  = the group's SAH ÷ its share of the man hours (effPct)
 *   load = that share of the man hours — Occupied % = load ÷ Capacity SAH
 * A strip without the key goes to one '—' row. Largest quantity first.
 * @param {Array<{planQty:number, smv:number, sahR:number, mhR:number}>} rows
 * @param {(row:object)=>string} keyOf
 */
export function planGroupRows(rows, keyOf) {
    const m = new Map();
    for (const r of rows || []) {
        const raw = String(keyOf(r) ?? '').trim();
        const k = raw && raw !== '_Default' ? raw : '—';
        if (!m.has(k)) m.set(k, { key : k, qty : 0, sah : 0, sahR : 0, load : 0 });
        const g = m.get(k);
        g.qty  += num(r.planQty);
        g.sah  += num(r.planQty) * num(r.smv) / 60;
        g.sahR += num(r.sahR);
        g.load += num(r.mhR);
    }
    return [...m.values()]
        .map(g => ({ key : g.key, qty : g.qty, sah : Math.round(g.sah), eff : effPct(g.sahR, g.load), load : g.load }))
        .sort((a, b) => b.qty - a.qty);
}

/** Occupied % (one decimal) = load man hours ÷ Capacity SAH; null when the capacity is not known */
export const occPct = (load, capSah) => (num(capSah) > 0 ? Math.round(num(load) / num(capSah) * 1000) / 10 : null);
