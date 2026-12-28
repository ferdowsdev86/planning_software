// ---------------------------------------------------------------------------
// THE PLAN OF A STRIP DOES NOT FOLLOW ITS PRODUCTION (planner, 2026-12-28,
// 26H1LEV940 on CEIL Line 20: a strip of 2,598 pcs planned 405 / 874 / 1,319;
// after 1,000 was typed on one day the Production update dialog listed
// 405 / 874 / 1,319 / 569 — a plan of 3,167 for 2,598 pieces: "the plan qty
// must not change, the difference shows in Updated and Balance").
//
// The dialog built the Plan qty column from two schedules at once — the plan
// the strip had before the entry and the schedule of what was left after it.
// The plan the strip stood on BEFORE production touched it is kept with the
// strip now (raw.planBase → notes.planBase): { at, qty, days }
//   days  ymd → planned pieces of that day (adds up to the strip's quantity)
//   qty   the strip's quantity it was taken for
//   at    where production last put the strip's start (ms)
// It is read only while the strip still holds that quantity and stands where
// production left it: a strip the planner moved, pushed or re-sized is
// planned anew and its plan is taken afresh.
//
// And a production figure may be a CORRECTION: a minus figure on a date takes
// pieces back ("-1000"); the strip's own total never goes below zero.
// ---------------------------------------------------------------------------

const num = v => Number(v) || 0;

/**
 * @param {Array<{ymd:string, q:number, off?:boolean}>} days  the strip's plan, day by day
 * @param {number} qty  the strip's quantity
 * @param {number} at   the strip's start (ms)
 * @returns {{at:number, qty:number, days:Object<string,number>}|null}
 */
export function planBaseFrom(days, qty, at) {
    const out = {};
    for (const d of days || []) {
        if (!d || d.off || !d.ymd || !(num(d.q) > 0)) continue;
        out[d.ymd] = num(out[d.ymd]) + num(d.q);
    }
    const base = { at : num(at), qty : num(qty), days : out };
    return planBaseValid(base, qty, at) ? base : null;
}

/** is this the plan of the strip as it stands (same quantity, start where production left it)? */
export function planBaseValid(base, qty, startMs) {
    if (!base || typeof base !== 'object' || !base.days || typeof base.days !== 'object') return false;
    const keys = Object.keys(base.days);
    if (!keys.length || !(num(qty) > 0)) return false;
    if (Math.abs(num(base.qty) - num(qty)) > 0.5) return false;
    const sum = keys.reduce((a, k) => a + num(base.days[k]), 0);
    if (Math.abs(sum - num(qty)) > Math.max(2, keys.length)) return false;      // day figures are whole pieces
    return Math.abs(num(base.at) - num(startMs)) <= 60000;
}

/**
 * The Plan qty per date of a strip with a kept plan: the kept figures, and a
 * row without a plan figure for every other day the strip is scheduled on now
 * (the rest pushed past the plan's last day) — the total stays the quantity.
 * @param {{days:Object<string,number>}} base
 * @param {Array<{ymd:string, off?:boolean}>} other  days of the present schedule
 * @returns {Object<string,{q:number, off:boolean}>}
 */
export function stablePlanMap(base, other = []) {
    const out = {};
    for (const [y, q] of Object.entries(base?.days || {})) out[y] = { q : num(q), off : false };
    for (const d of other || []) if (d?.ymd && !out[d.ymd]) out[d.ymd] = { q : 0, off : !!d.off };
    return out;
}

/**
 * Strips whose own production would add up to less than nothing.
 * @param {Array<{stripId:string, prodQty:*}>} rows  every day of the strips shown (typed or saved figure)
 * @param {Iterable<string>} touched  the strips a figure was typed for
 * @returns {Array<{stripId:string, total:number}>}
 */
export function belowZero(rows = [], touched = []) {
    const tot = new Map();
    for (const r of rows || []) {
        if (!r || !r.stripId || r.finished) continue;
        tot.set(String(r.stripId), num(tot.get(String(r.stripId))) + num(r.prodQty));
    }
    const out = [];
    for (const id of new Set([...touched].map(String))) if (num(tot.get(id)) < 0) out.push({ stripId : id, total : num(tot.get(id)) });
    return out;
}

/**
 * A STRIP WITHOUT A KEPT PLAN (cut by production before 2026-12-28, or moved
 * since): its Plan qty column was the plan figures saved with the days worked
 * PLUS the schedule of what is left — two plans added up (26H1LEV940 after a
 * reload: 874 + 1,319 saved with the entries, + 569 of the rest on 12/01 =
 * 2,762 for a strip of 2,598). The column adds up to the strip's quantity:
 * the days worked keep the figure they were planned with, the days after them
 * take what is left of the quantity, in date order; what no day holds goes to
 * the last working day.
 * @param {Object<string,{q:number, off:boolean}>} map  plan per date
 * @param {number} qty  the strip's quantity
 * @param {string[]} fixed  dates whose figure was saved with a production entry
 */
export function fitPlanToQty(map = {}, qty = 0, fixed = []) {
    const total = num(qty);
    if (!(total > 0)) return map;
    const out = {}, keep = new Set(fixed || []);
    const days = Object.keys(map).sort();
    let left = total;
    for (const y of days) if (keep.has(y)) { const q = Math.min(left, Math.max(0, num(map[y].q))); out[y] = { q, off : false }; left -= q; }
    let last = null;
    for (const y of days) {
        if (keep.has(y)) continue;
        const d = map[y];
        const q = d.off ? 0 : Math.min(left, Math.max(0, num(d.q)));
        out[y] = { q, off : !!d.off };
        left -= q;
        if (!d.off) last = y;
    }
    if (left > 0) {
        const y = last || days.filter(k => !out[k].off).pop();
        if (y) out[y] = { q : out[y].q + left, off : false };
    }
    return out;
}
