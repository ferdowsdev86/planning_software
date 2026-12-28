// ---------------------------------------------------------------------------
// PRODUCTION UPDATE OF AN ORDER, LINE BY LINE (planner, 2026-11-29, with
// FastReact's "Update Progress" window of 26SPJCP081 beside MbmPlan's strip
// dialog: "update this report accordingly — when I click a line, show the
// details: the date-wise production update").
//
// FastReact lists the order's Sew rows, one per line it is allocated to —
// Updated · Balance · Allocated Quantity · Group (floor) · Row (line). The
// same here, from the board:
//   · a line's row = every strip of the order standing on that line
//       Allocated = the strips' quantity, Updated = what is made of them (a
//       strip never more than its own quantity — the tooltip's rule),
//       Balance = the rest
//   · production saved for the order under a strip that is no longer on this
//     board (finished, or on another unit's board) is production all the
//     same: it adds to Updated AND Allocated of its line (Balance unchanged);
//     a line that has only such production is its own row, marked offBoard
//   · the Holding Row is a row too (allocated, not scheduled)
// A click on a line opens its dates: the strips' day plan and the production
// saved for each day, strip after strip.
//
// Pure — the board supplies the strips and the saved rows; node-tested.
// ---------------------------------------------------------------------------

const up = v => String(v ?? '').trim().toUpperCase();
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "db-123:po45:7" → "db-123" (the bar a saved production row belongs to) */
export const prodBaseRef = ref => String(ref ?? '').split(':po')[0];

/**
 * @param {object} o
 * @param {Array<{id, lineKey, line, floor, unit, hold?:boolean, qty:number, made:number}>} o.strips
 *        the order's strips on the board
 * @param {Array<{ref, line, floor, unit, qty:number}>} [o.prod]
 *        every production row saved for the order (any strip, any date)
 * @returns {{rows:Array, total:{allocated:number, updated:number, balance:number}}}
 */
export function orderLineRows({ strips = [], prod = [] } = {}) {
    const rows = new Map(), byName = new Map();
    const live = new Set();
    for (const st of strips || []) {
        const key = String(st.lineKey);
        let r = rows.get(key);
        if (!r) {
            r = { key, line : st.line || key, floor : st.floor || '—', unit : st.unit || '', hold : !!st.hold, offBoard : false,
                strips : [], allocated : 0, updated : 0, balance : 0, finished : 0 };
            rows.set(key, r);
            if (!r.hold) byName.set(`${up(r.unit)}|${up(r.line)}`, r);
        }
        const q = Math.max(0, Math.round(Number(st.qty) || 0));
        const m = Math.min(q, Math.max(0, Math.round(Number(st.made) || 0)));
        live.add(String(st.id));
        r.strips.push(String(st.id));
        r.allocated += q; r.updated += m; r.balance += q - m;
    }
    for (const p of prod || []) {
        const q = Number(p.qty) || 0;
        if (!(q > 0) || live.has(prodBaseRef(p.ref))) continue;
        const nk = `${up(p.unit)}|${up(p.line)}`;
        let r = byName.get(nk);
        if (!r) {
            r = { key : `off:${nk}`, line : p.line || '—', floor : p.floor || '—', unit : p.unit || '', hold : false, offBoard : true,
                strips : [], allocated : 0, updated : 0, balance : 0, finished : 0 };
            rows.set(r.key, r);
            byName.set(nk, r);
        }
        r.finished += q; r.allocated += q; r.updated += q;
    }
    const rank = r => (r.hold ? 1 : r.offBoard ? 2 : 0);
    const out = [...rows.values()].sort((a, b) => rank(a) - rank(b)
        || String(a.line).localeCompare(String(b.line), undefined, { numeric : true }));
    const total = { allocated : 0, updated : 0, balance : 0 };
    for (const r of out) {
        r.finished = Math.round(r.finished); r.allocated = Math.round(r.allocated); r.updated = Math.round(r.updated);
        total.allocated += r.allocated; total.updated += r.updated; total.balance += r.balance;
    }
    return { rows : out, total };
}

/**
 * The dates of ONE line: each strip's day plan and saved production, strip
 * after strip, plus the production of strips no longer on the board.
 * @param {object} o
 * @param {Array<{id, label?:string, plan:Object<string,{q:number, off?:boolean}>,
 *                actual:Object<string,{qty:number, erp?:boolean, manual?:boolean, lines?:string[]}>}>} o.strips
 *        in line order (earliest first)
 * @param {Array<{ymd:string, qty:number, label?:string}>} [o.finished]
 * @param {string} o.today  YYYY-MM-DD
 * @param {Array<string>} [o.recent]  the last working days before today
 *
 * THE DAYS A FIGURE CAN BE TYPED ON (planner, 2026-12-26: "after the
 * production update some strips do not get shorter, on CEIL and MBM above
 * all"). The window listed a strip's PLAN days only. A strip planned for
 * tomorrow or later while its line already sews it (production ahead of the
 * plan) had no row for yesterday — only "Future" rows — and the figure was
 * typed there: live rows dated 25/12 entered on 23/12, 27/12 entered on 25/12.
 * The board counts production up to yesterday (prodDayRules), so the strip
 * stayed as long as it was. Now: a day after today takes no figure, and a
 * line whose strips have no day before today gets the last working days
 * (`recent`) as rows to type on, under its first strip (a figure beyond that
 * strip goes on to the order's next strip on the line — prodSpill).
 * @param {Array<string>} [o.fill]   working days up to today — the ones after the line's first day that no strip lists become rows
 * @param {Array<string>} [o.extra]  dates added by hand (any date)
 * @param {string} [o.hostId]        the strip those rows belong to (the clicked one), when it is on this line
 * @returns {Array} rows (date order) with the running plan (cumPlan)
 */
export function lineDayRows({ strips = [], finished = [], today = '', recent = [], fill = [], extra = [], hostId = '' } = {}) {
    const rows = [];
    const daysOf = st => new Set([...Object.keys(st.plan || {}), ...Object.keys(st.actual || {})]);
    const onLine = (strips || []).filter(st => !st.hold && daysOf(st).size);
    // the strip the recent days go to: the line's first, when no strip of the line has a day before today
    const lead = today && onLine.length && !onLine.some(st => [...daysOf(st)].some(d => d < today)) ? onLine[0] : null;
    (strips || []).forEach((st, si) => {
        const plan = st.plan || {}, actual = st.actual || {};
        const days = daysOf(st);
        if (st === lead) {
            for (const d of new Set(recent || [])) {
                if (!d || d >= today) continue;
                rows.push({
                    key : `${st.id}|${d}`, d, si, stripId : String(st.id), strip : st.label || '', wd : wdOf(d),
                    off : false, planQ : 0, prodQty : '', saved : null, has : false,
                    status : 'Pending — before the plan', editable : true, lines : '', finished : false, early : true
                });
            }
        }
        for (const d of days) {
            const p = plan[d], a = actual[d];
            const has = !!a;
            rows.push({
                key : `${st.id}|${d}`, d, si, stripId : String(st.id), strip : st.label || '', wd : wdOf(d),
                off : !!p?.off && !has, planQ : Math.max(0, Number(p?.q) || 0),
                prodQty : has ? Number(a.qty) || 0 : '', saved : has ? Number(a.qty) || 0 : null, has,
                status : has ? (Number(a.qty) < 0 ? 'Correction' : a.erp && a.manual ? 'ERP + manual' : a.erp ? 'ERP' : 'Updated')
                    : (d > today ? 'Future' : d === today ? 'Today — pending' : 'Pending'),
                // ANY day takes a figure (planner, 2026-12-28: "the user gives the
                // update on any day — remove every barrier"): past, today, a day
                // ahead, a day the ERP fed (the typed figure replaces the ERP's)
                editable : true, lines : (a?.lines || []).join(', '), finished : false
            });
        }
    });
    // DAYS WITHOUT A PLAN (planner, 2026-12-28, GSL-251265: the strip's plan
    // ended 26/12 with 4,158 pcs left — no row for 27/12 or 28/12 to type
    // on). `fill` = the line's working days up to today, `extra` = dates the
    // planner added by hand: each one no strip of the line lists becomes a
    // row of its own, under the strip clicked (`hostId`), else the strip that
    // started last before that day, else the line's first.
    const all = strips || [];
    if (all.length) {
        const listed = new Set();
        for (const st of all) for (const d of daysOf(st)) listed.add(d);
        for (const r of rows) listed.add(r.d);
        const first = st => [...daysOf(st)].sort()[0] || '';
        const hostOf = d => all.find(st => String(st.id) === String(hostId))
            || onLine.filter(st => first(st) && first(st) <= d).pop() || onLine[0] || all[0];
        const add = (d, byHand) => {
            if (!/^\d{4}-\d\d-\d\d$/.test(String(d || '')) || listed.has(d)) return;
            const st = hostOf(d);
            if (!st || (st.hold && !byHand)) return;
            listed.add(d);
            rows.push({
                key : `${st.id}|${d}`, d, si : all.indexOf(st), stripId : String(st.id), strip : st.label || '', wd : wdOf(d),
                off : false, planQ : 0, prodQty : '', saved : null, has : false,
                status : byHand ? 'Added date' : (today && d === today ? 'Today — no plan' : 'Pending — no plan'),
                editable : true, lines : '', finished : false, noPlan : true
            });
        };
        const from = [...listed].sort()[0] || '';
        for (const d of fill || []) if (from && d >= from && (!today || d <= today)) add(d, false);
        for (const d of extra || []) add(d, true);
    }
    const fin = new Map();
    for (const f of finished || []) {
        const q = Number(f.qty) || 0;
        if (!f.ymd || !(q > 0)) continue;
        const e = fin.get(f.ymd) || { qty : 0, labels : new Set() };
        e.qty += q;
        if (f.label) e.labels.add(f.label);
        fin.set(f.ymd, e);
    }
    for (const [d, e] of fin) {
        // PRODUCTION OF A STRIP THAT LEFT THE BOARD IS ITS OWN PLAN (planner,
        // 2026-12-28, GSL-251265 on CEIL Line 18: Cum. actual read 18,158 beside
        // Cum. plan 5,397 and a Variance of −1,397 — the 14,158 pcs of the
        // finished strips ran in the actual column only, so the three columns
        // never agreed). A finished strip made what it was planned for: its
        // pieces are plan AND actual, the variance stays what the strips still
        // on the board make of it.
        rows.push({ key : `fin|${d}`, d, si : -1, stripId : null, strip : [...e.labels].join(', '), wd : wdOf(d),
            off : false, planQ : Math.round(e.qty), prodQty : Math.round(e.qty), saved : Math.round(e.qty), has : true,
            status : 'Strip off the board', editable : false, lines : '', finished : true });
    }
    rows.sort((a, b) => a.d.localeCompare(b.d) || a.si - b.si);
    // a day off shows once, and not at all beside a row that works that day
    const busy = new Set(rows.filter(r => !r.off).map(r => r.d)), seenOff = new Set();
    const out = rows.filter(r => {
        if (!r.off) return true;
        if (busy.has(r.d) || seenOff.has(r.d)) return false;
        seenOff.add(r.d);
        return true;
    });
    let cum = 0;
    for (const r of out) { cum += r.planQ; r.cumPlan = cum; }
    return out;
}

/**
 * Cum. actual and Variance of the rows as they stand (what is typed counts):
 * Variance = Cum. actual − Cum. plan on every row up to today. A day after
 * today that holds no figure has nothing due yet — no variance (it read
 * "−1,397 behind" on the last plan day of a strip that was on plan).
 * @param {Array} rows  lineDayRows() rows (prodQty may be edited)
 * @param {string} today YYYY-MM-DD
 * @returns {{rows:Array, plan:number, act:number, diff:number|null}} diff = the variance as of the last judged row
 */
export function lineDayView(rows = [], today = '') {
    let cum = 0, plan = 0, diff = null;
    const out = (rows || []).map(r => {
        const typed = r.prodQty !== '' && r.prodQty != null;
        cum += Number(r.prodQty) || 0;
        plan += Number(r.planQ) || 0;
        const due = !today || r.d <= today || typed;
        const d = due ? cum - (Number(r.cumPlan) || 0) : null;
        if (d != null) diff = d;
        return { ...r, cumAct : cum, diff : d };
    });
    return { rows : out, plan, act : cum, diff };
}

function wdOf(ymd) {
    const d = new Date(`${ymd}T00:00:00`);
    return Number.isNaN(d.getTime()) ? '' : WD[d.getDay()];
}
