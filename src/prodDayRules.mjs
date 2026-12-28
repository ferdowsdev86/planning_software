// ---------------------------------------------------------------------------
// THE RUNNING DAY IS NOT THE BOARD'S (planner, 2026-11-29: "the current day's
// production never updates the board — it is for the report; the default
// date is the day before today, and when the board shows that day off, the
// day before it; under no circumstances is the current date's production
// taken off the board").
//
// A day still being sewn has no final figure: the ERP books it bundle by
// bundle until the shift ends. The board — the strips' made / remaining
// quantity, the production cut, the curve lag, finished strips leaving —
// counts production up to YESTERDAY; today's figures live in the production
// table and its reports only, and reach the board when the day is over.
// ---------------------------------------------------------------------------

/** yyyy-mm-dd of a Date in local time */
export const ymdLocal = d => {
    const x = new Date(d);
    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

/**
 * The per-bar, per-date production store without the running day (and any
 * date after it): what the board may count.
 * @param {Object<string, Object<string, number>>} store — { barKey : { 'yyyy-mm-dd' : qty } }
 * @param {string} todayYmd
 * @param {Object<string, Object<string, number>>} [manual] — the figures the
 *        PLANNER typed, same shape. They count on ANY date (planner,
 *        2026-12-28: "whatever day the user gives the update on, it adds up
 *        and comes off the total — remove every barrier"): the running day
 *        and a day ahead too. Only what the ERP sync wrote for the running
 *        day (bundle by bundle, not final) still waits for the day to end.
 */
export function boardProduction(store, todayYmd, manual = {}) {
    const out = {};
    for (const [key, days] of Object.entries(store || {})) {
        let kept = null;
        for (const [ymd, qty] of Object.entries(days || {})) {
            if (!todayYmd || ymd < todayYmd) (kept ||= {})[ymd] = qty;
            else if (manual?.[key]?.[ymd] != null) (kept ||= {})[ymd] = manual[key][ymd];
        }
        if (kept) out[key] = kept;
    }
    return out;
}

/**
 * The last working day before `today` — the day the Daily production update
 * opens on: yesterday, or the day before it when the board shows yesterday
 * off (and so on back over a run of off days).
 * @param {Date} today
 * @param {(d:Date)=>boolean} isOff — the board's calendar
 * @param {number} maxBack — give up after this many days (a calendar that is
 *        off throughout): yesterday is returned
 */
export function lastWorkingDayBefore(today, isOff, maxBack = 31) {
    const d = new Date(today);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - 1);
    const first = new Date(d);
    for (let i = 0; i < maxBack; i++) {
        let off = false;
        try { off = !!isOff?.(d); } catch { off = false; }
        if (!off) return d;
        d.setDate(d.getDate() - 1);
    }
    return first;
}
