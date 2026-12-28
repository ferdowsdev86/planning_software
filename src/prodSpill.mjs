// ---------------------------------------------------------------------------
// PRODUCTION BEYOND A STRIP GOES TO THE ORDER'S NEXT STRIP ON THE LINE
// (planner, 2026-12-22, 2627G-S145 on CEIL Line 02: the order stood as two
// strips, 1,560 + 237; the day's 1,546 was typed on the 237-pc strip — that
// strip was finished and left, 1,323 pcs counted nowhere, and the 1,560-pc
// strip stayed at its full quantity: "production shows 1,500 updated but the
// strip shows the full qty").
//
// A day's figure is typed for the LINE's work on the order; the strip it was
// typed on holds only what it still has to make. What is more goes — on the
// same date — to the order's other strips on that line, earliest first, each
// up to what it has left. Only what no strip can hold stays on the strip it
// was typed on (over-production stays visible there).
// ---------------------------------------------------------------------------

const num = v => Number(v) || 0;
const sumDays = (days, skip) => Object.entries(days || {}).reduce((a, [d, q]) => a + (d === skip ? 0 : num(q)), 0);

/**
 * @param {object} o
 * @param {Array<{stripId:string, d:string, qty:number}>} o.entries  the figures typed (one per strip + date)
 * @param {Array<{id:string, qty:number, lineKey:string, start:number, hold?:boolean}>} o.strips
 *        the order's strips on the board (plan quantity, line, start)
 * @param {Object<string, Object<string, number>>} o.store  saved production { stripId : { ymd : qty } }
 * @returns {{ rows : Array<{stripId:string, d:string, qty:number, spilled?:boolean}>,
 *             moved : Array<{from:string, to:string, d:string, qty:number}> }}
 *          rows = what to save (the typed strips first, then the strips that took a surplus)
 */
export function spillSurplus({ entries = [], strips = [], store = {} } = {}) {
    const byId = new Map((strips || []).map(st => [String(st.id), st]));
    // working copy: the figures as they will stand after this save
    const work = {};
    for (const st of strips || []) work[String(st.id)] = { ...(store?.[String(st.id)] || {}) };
    const typedKey = new Set((entries || []).map(e => `${e.stripId}|${e.d}`));
    // (a minus figure is a correction — it takes pieces back, planBase.mjs)
    for (const e of entries || []) (work[String(e.stripId)] ||= {})[e.d] = num(e.qty);

    const out = new Map(), moved = [];
    const put = (stripId, d, qty, spilled) => out.set(`${stripId}|${d}`, { stripId, d, qty, ...(spilled ? { spilled : true } : {}) });
    for (const e of [...(entries || [])].sort((a, b) => String(a.d).localeCompare(String(b.d)))) {
        const id = String(e.stripId), a = byId.get(id);
        const typed = num(e.qty);
        put(id, e.d, typed, false);
        if (!a || a.hold || !(num(a.qty) > 0)) continue;
        const cap = Math.max(0, num(a.qty) - sumDays(work[id], e.d));
        let surplus = typed - cap;
        if (!(surplus > 0)) continue;
        const next = (strips || [])
            .filter(b => String(b.id) !== id && !b.hold && String(b.lineKey) === String(a.lineKey) && num(b.qty) > 0)
            .sort((x, y) => num(x.start) - num(y.start));
        for (const b of next) {
            if (!(surplus > 0)) break;
            const bid = String(b.id);
            if (typedKey.has(`${bid}|${e.d}`)) continue;      // the planner typed that strip's day himself
            const take = Math.min(surplus, Math.max(0, num(b.qty) - sumDays(work[bid])));
            if (!(take > 0)) continue;
            work[bid][e.d] = num(work[bid][e.d]) + take;
            surplus -= take;
            put(bid, e.d, work[bid][e.d], true);
            moved.push({ from : id, to : bid, d : e.d, qty : take });
        }
        work[id][e.d] = cap + surplus;
        put(id, e.d, cap + surplus, false);
    }
    return { rows : [...out.values()], moved };
}
