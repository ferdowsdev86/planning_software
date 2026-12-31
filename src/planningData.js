// ---------------------------------------------------------------------------
// MBM ERP Production Planning - demo dataset & calculations
// Implements document sections 3 (screens), 5 (calculations), 12 (risk)
// ---------------------------------------------------------------------------

export const WORK_MIN_PER_DAY = 600; // 10 working hours
export const WORK_SNAP_MIN = 15;

// Working days = (Quantity × SMV) ÷ (Manpower × Daily minutes × Efficiency)
// Fractional — leftover pcs only occupy that many minutes, not a full day.
export function formulaWorkingDays(qty, smv, manpower, efficiencyPct, dailyMinutes = WORK_MIN_PER_DAY) {
    const reqMin = Math.max(0, Number(qty) || 0) * Math.max(0.1, Number(smv) || 0);
    const mins   = Number(dailyMinutes) > 0 ? Number(dailyMinutes) : WORK_MIN_PER_DAY;
    const avail  = Math.max(1,
        (Number(manpower) || 0) * mins * (Math.max(0.01, Number(efficiencyPct) || 0) / 100)
    );
    const days = reqMin / avail;
    return Math.max(WORK_SNAP_MIN / mins, days);
}

export function snapWorkMinutes(clockMin, dailyMinutes = WORK_MIN_PER_DAY) {
    const mins = Number(dailyMinutes) > 0 ? Number(dailyMinutes) : WORK_MIN_PER_DAY;
    const raw  = Math.max(WORK_SNAP_MIN, Number(clockMin) || 0);
    return Math.ceil(raw / WORK_SNAP_MIN) * WORK_SNAP_MIN;
}

export function applyFormulaToRaw(raw, manpower, efficiencyPct, dailyMinutes = WORK_MIN_PER_DAY) {
    if (!raw) return WORK_SNAP_MIN / WORK_MIN_PER_DAY;
    const qty  = Number(raw.qty ?? raw.orderQty) || 0;
    const smv  = Math.max(0.1, Number(raw.smv) || 0);
    const mins = Number(dailyMinutes) > 0 ? Number(dailyMinutes) : WORK_MIN_PER_DAY;
    raw.smv     = smv;
    raw.reqMin  = Math.round(qty * smv);
    const clock = snapWorkMinutes(formulaWorkingDays(qty, smv, manpower, efficiencyPct, mins) * mins, mins);
    raw.workMin = clock;
    raw.dur     = clock / mins;
    return raw.dur;
}

const AUG = n => new Date(2026, 7, n);
export const PLAN_START = AUG(1);
export const PLAN_END   = AUG(31);

// Timeline window: previous month + 6 months ahead (FastReact-style day scroll)
export const VIEW_START = new Date(2026, 6, 1);  // 1 Jul 2026
export const VIEW_END   = new Date(2027, 1, 1);  // 1 Feb 2027

// Capacity utilisation window (first two weeks of the plan)
const UTIL_FROM = AUG(1);
const UTIL_TO   = AUG(15);

// ---------------------------------------------------------------------------
// Working calendar (FastReact-style, configurable via the Calendars dialog)
// days keyed by JS getDay(): 0=Sunday .. 6=Saturday; hours '00:00' = off day
// ---------------------------------------------------------------------------
export const calendarState = {
    id   : 1,            // planning_calendars.id of the open board's unit
    name : 'Sew_MBM',
    days : {
        1 : { start : '08:00', hours : '10:00', ot : '02:00' },
        2 : { start : '08:00', hours : '10:00', ot : '02:00' },
        3 : { start : '08:00', hours : '10:00', ot : '02:00' },
        4 : { start : '08:00', hours : '10:00', ot : '02:00' },
        5 : { start : '08:00', hours : '00:00', ot : '02:00' },
        6 : { start : '08:00', hours : '10:00', ot : '02:00' },
        0 : { start : '08:00', hours : '10:00', ot : '02:00' }
    },
    offDays : new Set([5]),
    // Date-specific working-hour overrides (Change working hours dialog):
    // 'YYYY-MM-DD' -> hours as a number (0 = that date becomes an off day,
    // 11.5 = 11:30). Overrides beat the weekly pattern for that date only.
    overrides : {},
    // Per-LINE overrides (Change working hours → Selected lines): resource
    // DB id -> { 'YYYY-MM-DD' : hours }. A line's own figure beats the unit
    // override, which beats the weekly pattern. 0 = that line is off that day.
    lineOverrides : {}
};

// The hours a specific line was given for that date, undefined when none.
// A HOLDING ROW has no figure of its own: it follows the unit's LINES on that
// date — the most hours any line was given (planner, 2026-11-24, MBM Friday
// 04/12: every line set to 10 h under "Selected lines", the unit calendar
// still 0 → a parked bar's day plan showed 0 pcs on a day the factory works).
// No line figure → the unit calendar, as before.
export function lineOverrideOf(date, lineId) {
    if (!lineId) return undefined;
    if (String(lineId).startsWith('hold')) {
        // A Holding Row works when its unit's lines work: the MOST hours any
        // line has that date. A line WITHOUT a changed figure works the unit
        // calendar's hours — it counts with those (planner, 2026-12-09,
        // 26SPJCP137 parked on CEIL for 70 days: CEIL Line 14 / 45 stand at
        // HOURS=0 for weeks, the other lines have no changed hours; taking the
        // most hours among the CHANGED figures only read 0 — the Holding Row
        // was "off" every day and a 2,055-pc strip stretched over 12 days).
        const ymd = ymdOf(date);
        const lines = Object.values(LINE_BY_ID).filter(l => l && l.dbId);
        let best, anyOv = false, anyPlain = false;
        if (lines.length) {
            for (const l of lines) {
                const v = calendarState.lineOverrides?.[l.dbId]?.[ymd];
                if (v == null || v === '') { anyPlain = true; continue; }
                anyOv = true;
                const h = Number(v) || 0;
                if (best === undefined || h > best) best = h;
            }
        }
        else {
            for (const m of Object.values(calendarState.lineOverrides || {})) {
                const v = m?.[ymd];
                if (v == null || v === '') continue;
                anyOv = true;
                const h = Number(v) || 0;
                if (best === undefined || h > best) best = h;
            }
        }
        if (!anyOv) return undefined;                      // no line changed: the unit calendar decides
        if (anyPlain) {
            const uo = calendarState.overrides?.[ymd];
            const unitH = uo != null && uo !== '' ? (Number(uo) || 0) : hmToHours(calendarState.days?.[date.getDay()]?.hours || '10:00');
            best = Math.max(best, unitH);
        }
        return best;
    }
    const dbId = LINE_BY_ID[lineId]?.dbId;
    if (!dbId) return undefined;
    const v = calendarState.lineOverrides[dbId]?.[ymdOf(date)];
    return v != null && v !== '' ? (Number(v) || 0) : undefined;
}

// "Product delivery" colour mode: one colour per calendar month of the
// delivery (ship) date — every bar due in the same month shares it, the next
// month is clearly another colour. 12 hues, so a year of months never repeats.
const DELIVERY_PALETTE = [
    { bg : '#1e88e5', fg : '#fff' }, { bg : '#43a047', fg : '#fff' }, { bg : '#8e24aa', fg : '#fff' },
    { bg : '#f4511e', fg : '#fff' }, { bg : '#00897b', fg : '#fff' }, { bg : '#c0ca33', fg : '#222' },
    { bg : '#d81b60', fg : '#fff' }, { bg : '#5e35b1', fg : '#fff' }, { bg : '#fb8c00', fg : '#222' },
    { bg : '#039be5', fg : '#fff' }, { bg : '#6d4c41', fg : '#fff' }, { bg : '#546e7a', fg : '#fff' }
];
export function deliveryMonthColor(date) {
    const d = date instanceof Date ? date : (date ? new Date(date) : null);
    if (!d || Number.isNaN(d.getTime())) return null;
    const c = DELIVERY_PALETTE[d.getMonth()];
    return { ...c, month : d.getMonth(), year : d.getFullYear(), label : d.toLocaleDateString('en-GB', { month : 'short', year : '2-digit' }) };
}

export const hmToHours = s => {
    const [h, m] = String(s || '0').split(':').map(Number);
    return (h || 0) + (m || 0) / 60;
};

export const hoursToHm = h => {
    const mins = Math.max(0, Math.round(Number(h || 0) * 60));
    return `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')}`;
};

export const ymdOf = d =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Effective working hours of a specific DATE: the override when one exists,
// otherwise the weekly pattern
export function dayHoursOf(date) {
    const ov = calendarState.overrides[ymdOf(date)];
    if (ov != null && ov !== '') return Number(ov) || 0;
    return hmToHours(calendarState.days[date.getDay()]?.hours || '0');
}

// Effective day config: an overridden date keeps its weekday start time but
// takes the override hours (overtime folds into the override)
export function dayCfgOf(date) {
    const cfg = calendarState.days[date.getDay()] || {};
    const ov = calendarState.overrides[ymdOf(date)];
    if (ov == null || ov === '') return cfg;
    return { ...cfg, hours : hoursToHm(ov), ot : '00:00' };
}

export const isOffDay = d => dayHoursOf(d) <= 0;

// Ratio of a DATE's effective hours to the line's own base hours. When the
// Change-working-hours dialog overrides a date, that override takes PRIORITY
// over the line's normal hours — the day's available minutes and piece
// capacity scale by this factor (1 on untouched dates).
export function dayCapacityFactor(date, lineBaseHours, lineId = null) {
    const lo = lineOverrideOf(date, lineId);
    const ov = lo !== undefined ? lo : calendarState.overrides[ymdOf(date)];
    if (ov == null || ov === '') return 1;
    const base = Number(lineBaseHours) > 0
        ? Number(lineBaseHours)
        : hmToHours(calendarState.days[date.getDay()]?.hours || '10:00');
    return base > 0 ? (Number(ov) || 0) / base : 1;
}

// Legacy alias - all internal date maths follows the configured calendar
export const isFriday = isOffDay;

export function addWorkDays(start, days) {
    const d = new Date(start);
    let added = 0, guard = 0;
    while (added < days && ++guard < 1000) {
        d.setDate(d.getDate() + 1);
        if (!isOffDay(d)) added++;
    }
    return d;
}

// Elapsed calendar days between two dates, fractional (the engine treats
// day-durations as 24h blocks, so bars store this while raw.dur keeps
// working days; fractional because days end at work-end, e.g. 20:00)
export const elapsedDays = (start, end) => Math.max(1 / 1440, (end - start) / 86400000);

// First working hour of a day per the configured calendar (e.g. 08:00)
export function startOfWorkDay(date) {
    const d   = new Date(date);
    const cfg = calendarState.days[d.getDay()];
    const [h, m] = String(cfg?.start || '08:00').split(':').map(Number);
    d.setHours(h || 8, m || 0, 0, 0);
    return d;
}

// Next day with working hours > 0 (start days snap forward, FastReact rule)
export function nextWorkingDay(date) {
    const d = new Date(date);
    let guard = 0;
    while (isOffDay(d) && ++guard < 14) {
        d.setDate(d.getDate() + 1);
    }
    return d;
}

// Per-LINE off day (Change working hours → Selected lines): the line's own
// figure for the date decides — 0 = that line is off even on a unit working
// day, > 0 = it works even on a unit off day; no figure = the unit calendar
export function isLineOffDay(date, lineId) {
    const lo = lineOverrideOf(date, lineId);
    if (lo !== undefined) return lo <= 0;
    return isOffDay(date);
}
export function nextLineWorkingDay(date, lineId) {
    const d = new Date(date);
    let guard = 0;
    while (isLineOffDay(d, lineId) && ++guard < 60) d.setDate(d.getDate() + 1);
    return d;
}
// Where a bar may START on a line: inside the work window, never on a day
// the unit or that line has off
export function clampIntoLineWorkWindow(date, lineId) {
    const t = clampIntoWorkWindow(date);
    if (!lineId || !isLineOffDay(t, lineId)) return t;
    return startOfWorkDay(nextLineWorkingDay(t, lineId));
}

// ---------------------------------------------------------------------------
// THE DAY'S WORK WINDOW (planner, 2026-12-30, 27SPJCP023 on CEIL Line 13: the
// strip stood in the last hour of the 29th and that day's plan read 0 —
// "whatever hours a day is planned for, ALL of them are production hours,
// learning curve included; fewer hours = less capacity, more = more").
// A date's window = the calendar's start + the hours the UNIT works that date
// (weekly pattern, or the date's changed hours). Production is made inside
// it and nowhere else — and nothing may START outside it either. Two things
// broke that: the start clamp went on to start + hours + OVERTIME (an 11-hour
// CEIL day let a strip start until 21:00, two hours in which the model makes
// nothing), and the axis reached the longest day anywhere in the calendar
// (a line's 13-hour dates of October kept those two dead hours on the board
// for every day). Now the overtime figure opens no time: both ends are this
// one moment, and the axis ends with the longest window still in the plan
// (axisHours). A line's own longer / shorter day is inside the same window:
// it makes more / less per hour (dayCapacityFactor).
// ---------------------------------------------------------------------------
// WHERE A DROPPED STRIP MAY START (planner, 2026-12-30: "a strip put near the
// end of a day jumps to the next day, mostly inside the last hour — I must be
// able to place it with 10 or 5 minutes of the day left, and the plan has to
// show what that bit of the day makes"). The board's day column is as wide as
// the LONGEST working day anywhere on the board (8–21 when one date has 13
// hours), so on a shorter day the end of the column lies after that day's
// working window: a drop there was sent to the next working day (a date with
// changed hours), or stood after the day's end with no output that day (the
// overtime slot of a normal day). A drop on a working day now ALWAYS stays in
// that day: past the day's end it takes the day's last slot — DAY_TAIL_MIN
// minutes before the end — and the schedule prices exactly those minutes
// (simulateStrip: part-day window, learning-curve stage by the hour).
// Off days (unit or line) still go to the next working day's first hour.
export const DAY_TAIL_MIN = 5;
export function clampDropIntoDay(date, lineId = null) {
    const t = new Date(date);
    if (Number.isNaN(t.getTime())) return t;
    if (isOffDay(t) || (lineId && isLineOffDay(t, lineId))) {
        return lineId ? clampIntoLineWorkWindow(t, lineId) : clampIntoWorkWindow(t);
    }
    const ws = startOfWorkDay(t);
    if (t < ws) return ws;
    const last = new Date(Math.max(ws.getTime(), workEndOfDay(t).getTime() - DAY_TAIL_MIN * 60000));
    return t > last ? last : t;
}

export function workEndOfDay(date) {
    const d   = new Date(date);
    const cfg = dayCfgOf(d);
    const mins = Math.round((hmToHours(cfg.start || '08:00') +
                             hmToHours(cfg.hours || '10:00')) * 60);
    d.setHours(Math.floor(mins / 60), mins % 60, 0, 0);
    return d;
}
// (kept as its own name for the callers that mean "the last moment of the day")
export function endOfWorkDay(date) {
    return workEndOfDay(date);
}

// The hours of the day the board's axis shows: the calendar's first hour →
// the end of the LONGEST window of the unit from `from` on (weekly pattern and
// the unit's changed-hours dates; dates before `from` are history and a line's
// own hours never lengthen the window). → { fromHour, toHour } | null
export function axisHours(from = null) {
    const cfgs = Object.values(calendarState.days).filter(c => hmToHours(c?.hours) > 0);
    if (!cfgs.length) return null;
    const startH = Math.min(...cfgs.map(c => hmToHours(c.start || '08:00')));
    let hours = Math.max(...cfgs.map(c => hmToHours(c.hours)));
    const lo = from ? ymdOf(new Date(from)) : '';
    for (const [ymd, v] of Object.entries(calendarState.overrides || {})) {
        if (ymd >= lo && Number(v) > hours) hours = Number(v);
    }
    return { fromHour : Math.floor(startH), toHour : Math.ceil(startH + hours - 1e-9) };
}

export function startOfNextWorkDay(date) {
    const n = new Date(date);
    n.setDate(n.getDate() + 1);
    n.setHours(0, 0, 0, 0);
    return startOfWorkDay(nextWorkingDay(n));
}

export function clampIntoWorkWindow(date) {
    const t = new Date(date);
    if (isOffDay(t)) return startOfWorkDay(nextWorkingDay(t));
    const ws = startOfWorkDay(t);
    const we = endOfWorkDay(t);
    if (t < ws) return ws;
    if (t >= we) return startOfNextWorkDay(t);
    return t;
}

// Working (clock) minutes between two instants per the calendar — the
// inverse of addWorkingMinutes, so a SAVED span converts back into the
// duration units the board moves bars with
export function workingMinutesBetween(a, b) {
    const end = new Date(b);
    let t = clampIntoWorkWindow(new Date(a));
    let mins = 0, guard = 0;
    while (t < end && guard++ < 4000) {
        const dayEnd = workEndOfDay(t);
        const seg = (Math.min(dayEnd.getTime(), end.getTime()) - t.getTime()) / 60000;
        if (seg > 0) mins += seg;
        t = startOfNextWorkDay(t);
    }
    return mins;
}

// Plan quantity rule: every order (projection or confirm) is planned for
// 3% more than the ERP quantity — plan_qty = qty + ROUND(qty * 0.03).
// This is the ONE place the rule lives; every raw's `qty` is the plan qty
// (used by the duration formula, SOP sizing, day chips, capacity), while
// `orderQty` / `baseQty` keep the ERP figure for display.
export const PLAN_EXTRA = 0.03;
export function planQtyOf(q) {
    const n = Number(q) || 0;
    return n > 0 ? n + Math.round(n * PLAN_EXTRA) : 0;
}

// RULE (planner, 2026-12-06, 26UNBES002: "the plan qty 3,881 carries the 3 % —
// sewing has to reach the same quantity; complete was judged on the order
// qty, judge it on the plan qty"): what is still to SEW of a PO row is its
// plan quantity minus the pieces sewn — every sewn piece counts one against
// the plan quantity, the +3 % allowance is sewn too. A row sewn to exactly
// its order quantity still has 3 % to plan; it is complete at its plan qty.
// remaining = pieces still to sew by the ERP's count (order − sewn); sewn =
// the ERP's output (preferred when known)
export function planLeftOf(orderQty, { remaining = null, sewn = null } = {}) {
    const q = Math.max(0, Number(orderQty) || 0);
    if (!(q > 0)) return 0;
    let made = 0;
    if (Number(sewn) > 0) made = Number(sewn);
    else if (remaining != null && Number.isFinite(Number(remaining))) made = Math.max(0, q - Math.max(0, Number(remaining)));
    return Math.max(0, planQtyOf(q) - Math.round(made));
}

// Duration units (WORK_MIN_PER_DAY-based, what endOfWork consumes) worth N
// whole working days of the calendar day the bar starts on — a 5-day SOP run
// is 5 calendar working days whether the day is 10 or 12 hours long
export function workDayUnits(start, days) {
    const t = clampIntoWorkWindow(new Date(start));
    const dayMin = Math.max(60, (workEndOfDay(t).getTime() - startOfWorkDay(t).getTime()) / 60000);
    return Math.max(1 / 60, (Number(days) || 0) * dayMin / WORK_MIN_PER_DAY);
}

export function addWorkingMinutes(start, clockMinutes) {
    let remaining = Math.max(1, Number(clockMinutes) || 0);
    let t = clampIntoWorkWindow(start);
    let guard = 0;
    while (remaining > 0 && guard++ < 4000) {
        const avail = Math.max(0, (workEndOfDay(t) - t) / 60000);
        if (avail <= 0) {
            t = startOfNextWorkDay(t);
            continue;
        }
        if (remaining <= avail) return new Date(t.getTime() + remaining * 60000);
        remaining -= avail;
        t = startOfNextWorkDay(t);
    }
    return t;
}

// Bar end from exact working days (fractional last day = leftover minutes)
export function endOfWork(start, dur) {
    return addWorkingMinutes(start, Math.max(1, Number(dur) * WORK_MIN_PER_DAY));
}

// Next bar starts at this end if the shift still has time; otherwise next day
export function nextStartAfter(end) {
    return clampIntoWorkWindow(end);
}

export function workDaysBetween(a, b) {
    let n = 0;
    const d = new Date(a);
    while (d < b) {
        if (!isFriday(d)) n++;
        d.setDate(d.getDate() + 1);
    }
    return n;
}

export const fmtQty  = n => Number(n).toLocaleString('en-US');

/** Production end is after the delivery / shipment date (calendar day). */
export function isLateVsDelivery(end, ship) {
    if (!end || !ship) return false;
    const e = new Date(end);
    const s = new Date(ship);
    if (Number.isNaN(e.getTime()) || Number.isNaN(s.getTime())) return false;
    e.setHours(0, 0, 0, 0);
    s.setHours(0, 0, 0, 0);
    return e > s;
}
// Sewing window of an order (Auto Plan spec 2026-11-14, calendar days):
//   earliest sewing start = PCD + 8          — a hard floor, never earlier
//   target sewing end     = delivery − 7     — later is a LATE plan (yellow)
export const SEW_START_AFTER_PCD_DAYS = 8;
export const SEW_END_BEFORE_DELIVERY_DAYS = 7;
const calDay = (d, add) => {
    if (!d) return null;
    const x = new Date(d);
    if (Number.isNaN(x.getTime())) return null;
    x.setHours(0, 0, 0, 0);
    x.setDate(x.getDate() + add);
    return x;
};
/** first calendar day sewing may start (00:00) */
export const earliestSewStart = pcd => calDay(pcd, SEW_START_AFTER_PCD_DAYS);
/** last calendar day sewing should end (00:00 of that day) */
export const sewTargetDay = ship => calDay(ship, -SEW_END_BEFORE_DELIVERY_DAYS);
/** the planned sewing end is after the target sewing end (calendar day) */
export function isLateVsTarget(end, ship) {
    const t = sewTargetDay(ship);
    if (!end || !t) return false;
    const e = new Date(end);
    if (Number.isNaN(e.getTime())) return false;
    e.setHours(0, 0, 0, 0);
    return e > t;
}
// DELIVERY DELAY — the blue strip (planner, 2026-12-29): sewing has to close
// a number of WORKING days before the delivery date, the time wash /
// finishing / packing need after the line:
//   an order with a wash      → 7 working days
//   an order without a wash   → 4 working days
// A strip that ends later than that is a delay (blue) although it still ends
// before the delivery date. Working days follow the board calendar (the
// weekly off day and the dates set to 0 hours are not counted).
export const FINISH_LEAD_WASH_DAYS    = 7;
export const FINISH_LEAD_NONWASH_DAYS = 4;
export const finishLeadDays = wash => (wash === false ? FINISH_LEAD_NONWASH_DAYS : FINISH_LEAD_WASH_DAYS);
/** `days` working days BEFORE the date (00:00) — the date itself is not counted */
export function backWorkDays(date, days) {
    const d = calDay(date, 0);
    if (!d) return null;
    let left = Math.max(0, Math.round(Number(days) || 0)), guard = 0;
    while (left > 0 && ++guard < 400) {
        d.setDate(d.getDate() - 1);
        if (!isOffDay(d)) left--;
    }
    return d;
}
/** whether the order has a wash: the ERP style (wash types / a wash booking —
 *  the Orders list's Wash column), true / false; null = the ERP did not say */
export function orderWashOf(raw) {
    if (!raw) return null;
    for (const code of [raw.mbmOrder, raw.os?.mbm, raw.os?.code]) {
        const w = erpOrderInfo[String(code || '').trim()]?.wash;
        if (w === true || w === false) return w;
    }
    if (raw.wash === true || raw.wash === false) return raw.wash;
    return null;
}
/** the last day sewing may close (00:00 of that day): delivery − the finish
 *  lead in working days. An order the ERP says nothing about counts as wash
 *  (the longer lead — a delay is never hidden). */
export const sewCloseDay = (ship, wash) => backWorkDays(ship, finishLeadDays(wash));
/** the strip ends after the last day sewing may close → delivery delay */
export function isDeliveryDelay(end, ship, wash) {
    const t = sewCloseDay(ship, wash);
    if (!end || !t) return false;
    const e = new Date(end);
    if (Number.isNaN(e.getTime())) return false;
    e.setHours(0, 0, 0, 0);
    return e > t;
}
/** a projection order's strip — said by the strip itself (its type, its
 *  'proj:' row id or its 'ev-proj' event code), never guessed */
export const isProjectionRaw = raw => !!raw && !isSwappedConfirmRaw(raw) && (raw.orderType === 'projection'
    || String(raw.id || '').startsWith('proj:') || String(raw.eventCode || '').startsWith('ev-proj'));
/** AN ORDER WITH A PO IS A CONFIRM ORDER (planner, 2026-12-29, 2727G-S013 /
 *  2727G-S019: "the PO is there, even when its POs stand in different places
 *  — put it under the confirm order rule and change the colour; no PO → it
 *  is projected"). A strip a confirm order took over in place keeps its
 *  'ev-proj:' code and loads as a projection; so does a projection whose
 *  order got PO rows that stand elsewhere (other strips, the Holding Row,
 *  the pool). Both wear the confirm colour:
 *    · its saved row stands for a PO row (swapAnchor + that row's PO number), or
 *    · the order has confirm PO rows by now (linkedPoCount, server
 *      attachProjectionTotals).
 *  A confirm quantity that differs from the order quantity keeps its own
 *  mark (the orange outline) — the colour only says "PO or no PO". */
export const isSwappedConfirmRaw = raw => !!raw
    && ((raw.swapAnchor != null && !!String(raw.po || '').trim()) || Number(raw.linkedPoCount) > 0);
/** THE STRIP'S PO IS GONE FROM THE ERP (planner, 2026-12-29, 26H1LEV785 on
 *  CEIL Line 40: PO 2100270062 cancelled in the ERP, the strip kept its
 *  confirm grey — "its status says the PO is not there, it has to be red").
 *  The sync flags such a strip (server boardHygiene reason, notes.erpFlag);
 *  no PO → it is shown as a projection: red. Display only. */
export const isPoGoneRaw = raw => !!raw && /^PO \/ colour no longer in ERP/.test(String(raw.erpFlag || ''));
export const fmtDate = d => {
    if (!d) return '';
    const x = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(x.getTime())) return '';
    // Board date format (2026-10-07): DD/MM/YY — display only, stored values untouched
    return fmtDdMmYySlash(x);
};
export function fmtDdMmYySlash(d) {
    if (!d) return '';
    const x = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(x.getTime())) return '';
    return `${String(x.getDate()).padStart(2, '0')}/${String(x.getMonth() + 1).padStart(2, '0')}/${String(x.getFullYear()).slice(-2)}`;
}

const MON_RR = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
                'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

export function fmtDateDdMonRr(d) {
    // DD/MM/YY (board-wide date format); the old DD-MON-RR name is kept for its callers
    return fmtDdMmYySlash(d);
}
export const fmtDateDdMonRrLegacy = d => {
    if (!d) return '';
    const x = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(x.getTime())) return '';
    return `${String(x.getDate()).padStart(2, '0')}-${MON_RR[x.getMonth()]}-${String(x.getFullYear()).slice(-2)}`;
};

// ---------------------------------------------------------------------------
// Sewing lines (document 3.1 left panel: unit, floor, capacity, manpower,
// machines, efficiency). Available minutes = manpower x working minutes x eff
// ---------------------------------------------------------------------------
export const LINES = [
    { id : 'l1', name : 'Line 01', unit : 'AQL', floor : 'F1', manpower : 60, machines : 62, eff : 55 },
    { id : 'l2', name : 'Line 02', unit : 'AQL', floor : 'F1', manpower : 55, machines : 58, eff : 50 },
    { id : 'l3', name : 'Line 03', unit : 'AQL', floor : 'F1', manpower : 60, machines : 64, eff : 60 },
    { id : 'l4', name : 'Line 04', unit : 'AQL', floor : 'F1', manpower : 48, machines : 50, eff : 45 },
    { id : 'l5', name : 'Line 05', unit : 'AQL', floor : 'F2', manpower : 70, machines : 72, eff : 58 },
    { id : 'l6', name : 'Line 06', unit : 'AQL', floor : 'F2', manpower : 52, machines : 55, eff : 52 },
    { id : 'l7', name : 'Line 07', unit : 'AQL', floor : 'F2', manpower : 65, machines : 68, eff : 55 },
    { id : 'l8', name : 'Line 08', unit : 'AQL', floor : 'F2', manpower : 45, machines : 47, eff : 48 }
];

for (const l of LINES) {
    l.availMin = Math.round(l.manpower * WORK_MIN_PER_DAY * l.eff / 100);
}

export const TOTAL_AVAIL_MIN = LINES.reduce((a, l) => a + l.availMin, 0);
export const LINE_BY_ID = Object.fromEntries(LINES.map(l => [l.id, l]));

// Other production stages (document 3.5 multi-stage planning)
export const STAGE_RESOURCES = [
    { id : 'cut1',  name : 'Cutting Table 1', unit : 'AQL', floor : 'F0', stageRow : true },
    { id : 'wash1', name : 'Wash Line 1',     unit : 'AQL', floor : 'F0', stageRow : true },
    { id : 'fin1',  name : 'Finishing 1',     unit : 'AQL', floor : 'F3', stageRow : true },
    { id : 'pack1', name : 'Packing 1',       unit : 'AQL', floor : 'F3', stageRow : true }
];

// ---------------------------------------------------------------------------
// Risk score (document 12) - simplified frontend version with reasons
// ---------------------------------------------------------------------------
export function calcRisk({ start, end, ship, matReady, lineUtil, status }) {
    if (status === 'completed') {
        return { score : 0, level : 'completed', label : 'Done ✓', reasons : ['Order completed'] };
    }
    let score = 0;
    const reasons = [];
    if (ship && end) {
        const gap = Math.round((ship - end) / 86400000);
        if (gap < 0) {
            score += 35;
            reasons.push(`Forecast finish is ${-gap} day(s) after the shipment date`);
        }
        else if (gap <= 1) {
            score += 28;
            reasons.push('Forecast completion is only one day before shipment');
        }
        else if (gap <= 3) {
            score += 16;
            reasons.push('Forecast completion is close to the shipment date');
        }
    }
    if (matReady && start && start < matReady) {
        score += 20;
        reasons.push(`Material-ready date (${fmtDate(matReady)}) is after the planned start`);
    }
    if (lineUtil > 110) {
        score += 18;
        reasons.push(`Assigned sewing line is loaded at ${lineUtil}%`);
    }
    else if (lineUtil > 100) {
        score += 10;
        reasons.push(`Assigned sewing line is loaded at ${lineUtil}%`);
    }
    if (!reasons.length) reasons.push('On schedule');

    const level =
        status === 'draft' && score <= 20 ? 'draft'
      : score <= 20 ? 'low'
      : score <= 40 ? 'moderate'
      : score <= 60 ? 'high'
      : 'critical';

    const label = { draft : 'Draft', low : 'On track', moderate : 'Watch', high : 'High ⚠', critical : 'Critical ⚠' }[level];
    return { score, level, label, reasons };
}

// ---------------------------------------------------------------------------
// Planned production orders (document 5: duration from quantity x SMV)
// ---------------------------------------------------------------------------
let oid = 0;

export const addCalDays = (d, n) => {
    const x = new Date(d);
    x.setDate(x.getDate() + n);
    return x;
};

function hashKey(key) {
    let h = 0;
    for (const c of String(key || '')) h = ((h << 5) - h) + c.charCodeAt(0);
    return Math.abs(h);
}

// Stable per-PO SMV in 18..35 so bar lengths do not jump on refresh
export function randSmv(key) {
    return 18 + (hashKey(key) % 18);
}

export const ORDER_COLORS = ['Red', 'Blue', 'Yellow', 'Black'];

export function orderColor(po) {
    return ORDER_COLORS[hashKey(String(po) + ':color') % ORDER_COLORS.length];
}

export function mbmOrderNo(po, orderCode) {
    const code = String(orderCode || '').trim();
    if (code) return code;
    const digits = String(po || '').replace(/\D/g, '') || '0';
    return `MBM-${digits}`;
}

export function orderTypeOf(po, explicit) {
    if (explicit === 'projection' || explicit === 'confirm') return explicit;
    if (po && typeof po === 'object') {
        if (po.orderType === 'projection' || po.orderType === 'confirm') return po.orderType;
        po = po.po;
    }
    return hashKey(String(po) + ':type') % 2 === 0 ? 'projection' : 'confirm';
}

// Same buyer + style + MBM order: the projection and its later confirm.
// Unicode dashes are normalised — ERP strings arrive raw while synced
// planning_orders strings are sanitised, so 'WSCE‐2702' must equal 'WSCE-2702'
export function orderFamilyKey(o) {
    if (!o) return '';
    const norm = s => String(s || '').trim().toLowerCase().replace(/[‐-―−]/g, '-');
    const mbm = norm(o.mbmOrder || o.order_code);
    const style = norm(o.style || o.style_no);
    const buyer = norm(o.buyer || o.buyer_name);
    if (mbm && mbm !== 'mbm-0') return `${buyer}|${style}|${mbm}`;
    return `${buyer}|${style}|${norm(o.po || o.po_number)}`;
}

export function poDeliveryOf(ship) {
    return ship ? new Date(ship) : null;
}

// The delivery a strip WRITES is the delivery it has (planner, 2026-12-31,
// 2627G-S132: order and every PO due 24/01/27, the strip read 31/01/27 while
// its tooltip said 24/01/27). The demo data of the first version showed an
// "order delivery" a week after the PO's; the ERP has one date, and the
// colour, the late check and the tooltip always used it.
export function orderDeliveryOf(ship) {
    return poDeliveryOf(ship);
}

// Plan-board bar + tooltip line
// compact: Buyer:projection | Buyer:confirm
// full projection: Buyer : Style : order : order_delivery
// full confirm:    Buyer : Style : PO : color : po_delivery
export function barDisplayLine(raw, compact = false) {
    if (!raw) return '';
    // an OS order (GSL-…) reads as its MBM order + ERP style + the MAIN
    // order's buyer (barOrderNo / barStyleOf / barBuyerOf)
    const mbm   = barOrderNo(raw);
    const style = barStyleOf(raw);
    const buyer = barBuyerOf(raw) || '—';
    if (compact) return `${buyer}:${mbm}`;
    const type = orderTypeOf(raw.po, raw.orderType);
    if (type === 'projection') {
        return `${buyer} : ${style || '—'} : ${mbm} : ${fmtDateDdMonRr(orderDeliveryOf(raw.ship))}`;
    }
    const colorStr = raw.color || orderColor(raw.po);
    const poStr = raw.poCount > 1 ? `[${raw.poCount} POs]` : (raw.po || '—');
    return `${buyer} : ${style || '—'} : ${mbm} : ${poStr} : ${colorStr} : ${fmtDateDdMonRr(poDeliveryOf(raw.ship))}`;
}

// Uniform delivery-date format for the "Style" display mode: DD-MMM-YYYY
const MON_MMM = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function fmtDateDdMmmYyyy(d) {
    if (!d) return 'N/A';
    const x = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(x.getTime())) return 'N/A';
    return `${String(x.getDate()).padStart(2, '0')}-${MON_MMM[x.getMonth()]}-${x.getFullYear()}`;
}

// "Style" display mode bar line: `Style : Color : Delivery` (DD-MMM-YYYY).
// Missing pieces show N/A (never undefined/null/blank). Grouped bars show
// every colour comma-separated and the EARLIEST PO delivery in the group.
// Style falls back to the order code so the bar is still identifiable.
// "Product" colour mode: the bar reads product type first — Pant, 5 Pocket,
// Jacket… — then the usual buyer : style : order line
export function barProductLine(raw, compact = false) {
    if (!raw) return 'N/A';
    const type = String(raw.productType || productTypeFor(raw.po, raw.productType) || '').trim() || 'N/A';
    if (compact) return type;
    const mbm = barOrderNo(raw);
    return `${type} : ${barBuyerOf(raw) || '—'} : ${barStyleOf(raw) || '—'} : ${mbm} : ${fmtQty(raw.qty)} pcs : ${fmtDateDdMonRr(orderDeliveryOf(raw.ship))}`;
}

// ERP labels the server sends with the board / the unplanned list:
// erpOrderInfo[orderCode] = { gmt : 'Chino', ptype : 'Pant' },
// buyerShortNames['NAUTICA'] = 'NCA'
export const erpOrderInfo = {};
export const buyerShortNames = {};
export function mergeErpInfo(data) {
    if (!data) return;
    if (data.erpByOrder) for (const [k, v] of Object.entries(data.erpByOrder)) if (v) erpOrderInfo[k] = { ...(erpOrderInfo[k] || {}), ...v };
    if (data.buyerShort) Object.assign(buyerShortNames, data.buyerShort);
}
export function buyerShortOf(name) {
    const n = String(name || '').trim();
    return (n && buyerShortNames[n.toUpperCase()]) || n;
}
// an OS order (GSL-…): the MBM order it is a part of and that order's
// original buyer, as the server read them (erpByOrder) — {} when none
export function orderTwinOf(code) {
    const i = erpOrderInfo[String(code || '').trim()];
    if (!i?.twin) return {};
    return { twin : String(i.twin), twinBuyer : i.twinBuyer ? String(i.twinBuyer).trim() : '',
        twinStyle : i.twinStyle ? String(i.twinStyle).trim() : '' };
}

// RULE (planner, 2026-11-17): an OS order (GSL-…) wears ONE face on the board
// whatever row it is anchored to right now — the bar reads the MBM order
// number and the ERP style, the tooltip shows the GSL side (OS code, OS
// style GSLB-…, OS buyer, qty, delivery). The identity is SNAPSHOTTED into
// the bar's notes at save time (notes.os) so a mirror row that disappears
// (the OS confirm rows are re-keyed by the ERP sync) never degrades the bar
// to "MBM-0 / (ERP row missing)".
// osInfoOf: the OS side of a bar — its saved snapshot, else what the server
// read for its code (an OS code, or an MBM code with OS orders behind it)
export function osInfoOf(raw) {
    if (!raw) return null;
    if (raw.os && raw.os.code) return raw.os;
    const code = mbmOrderNo(raw.po, raw.mbmOrder);
    const i = erpOrderInfo[code];
    if (!i) return null;
    if (i.os && i.os.code) {
        return { ...i.os, mbm : i.twin || '', mbmBuyer : i.twinBuyer || '', erpStyle : i.twinStyle || '' };
    }
    // an MBM order (the twin) — the OS order of this board's unit, else the only one
    const list = Array.isArray(i.osOrders) ? i.osOrders : [];
    if (!list.length) return null;
    const hit = list.length === 1 ? list[0]
        : list.find(o => raw.unitId != null && Number(o.unit) === Number(raw.unitId));
    if (!hit) return null;
    return { ...hit, mbm : code, mbmBuyer : String(raw.buyer || ''), erpStyle : String(raw.style || '') };
}
// what Save writes into notes.os (dates as yyyy-mm-dd, nothing derived)
export function osSnapshotOf(raw) {
    const o = osInfoOf(raw);
    if (!o || !o.code) return null;
    const ymd = d => {
        if (!d) return undefined;
        const x = d instanceof Date ? d : new Date(d);
        if (Number.isNaN(x.getTime())) return undefined;
        return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
    };
    const s = v => (v == null || v === '' ? undefined : String(v));
    return {
        code : String(o.code), mbm : s(o.mbm), mbmBuyer : s(o.mbmBuyer), erpStyle : s(o.erpStyle),
        style : s(o.style), buyer : s(o.buyer), ptype : s(o.ptype),
        qty : Number(o.qty) > 0 ? Number(o.qty) : undefined, odd : ymd(o.odd), pcd : ymd(raw.pcd) || ymd(o.pcd),
        unit : Number(o.unit) > 0 ? Number(o.unit) : undefined,
        // the colour / PO this bar stood for and its PO delivery — the sync
        // re-links a bar whose mirror row was re-keyed to the row of the same
        // colour; the bar keeps its own dates while the row is away
        po : s(raw.po), color : s(raw.color), ship : ymd(raw.ship)
    };
}
// the order number the BAR reads: the MBM order for an OS order, else its code
export function barOrderNo(raw) {
    if (!raw) return '';
    const code = mbmOrderNo(raw.po, raw.mbmOrder);
    if (raw.os && raw.os.mbm) return String(raw.os.mbm);
    return orderTwinOf(code).twin || code;
}
// the buyer the BAR reads (planner, 2026-11-18: "GSL orders — show the MAIN
// order's buyer on the board"): for an OS order the buyer of the MBM order it
// is a part of (JCP for GSL-251153 / 26SPJCP088), from the saved snapshot or
// the server's twin labels; the OS buyer (GREAT SYNERGY LTD.) stays in the
// tooltip's OS card. Any other bar: its own buyer.
export function barBuyerOf(raw) {
    if (!raw) return '';
    if (raw.os && raw.os.mbmBuyer) return String(raw.os.mbmBuyer).trim();
    const tw = orderTwinOf(mbmOrderNo(raw.po, raw.mbmOrder));
    return (tw.twin && tw.twinBuyer) || String(raw.buyer || '').trim();
}
// the style the BAR reads: the ERP style behind an OS style name, else the style
export function barStyleOf(raw) {
    if (!raw) return '';
    if (raw.os && raw.os.erpStyle) return String(raw.os.erpStyle);
    const tw = orderTwinOf(mbmOrderNo(raw.po, raw.mbmOrder));
    return tw.twinStyle || String(raw.style || '').trim();
}
export function garmentTypeOf(raw) {
    if (!raw) return '';
    const code = mbmOrderNo(raw.po, raw.mbmOrder);
    return String(erpOrderInfo[code]?.gmt || '').trim();
}

export function barStyleLine(raw, compact = false) {
    if (!raw) return 'N/A : N/A : N/A';
    const style = barStyleOf(raw)
        || barOrderNo(raw)
        || 'N/A';
    const type = orderTypeOf(raw.po, raw.orderType);
    const colorSet = [];
    const pushColor = c => {
        const v = String(c ?? '').trim();
        if (v && v !== '—' && !colorSet.includes(v)) colorSet.push(v);
    };
    if (Array.isArray(raw.colors)) raw.colors.forEach(pushColor);
    pushColor(raw.color);
    if (!colorSet.length && type === 'confirm') pushColor(orderColor(raw.po));
    const colors = colorSet.length ? colorSet.join(', ') : 'N/A';
    if (compact) return `${style} : ${colors}`;
    // Earliest shipment across a consolidated group, else the bar's own ship
    let ship = raw.ship ? new Date(raw.ship) : null;
    if (ship && Number.isNaN(ship.getTime())) ship = null;
    if (Array.isArray(raw.poDetails)) {
        for (const p of raw.poDetails) {
            const s = p?.ship ? new Date(p.ship) : null;
            if (s && !Number.isNaN(s.getTime()) && (!ship || s < ship)) ship = s;
        }
    }
    const delivery = type === 'projection' ? orderDeliveryOf(ship) : poDeliveryOf(ship);
    return `${style} : ${colors} : ${fmtDateDdMmmYyyy(delivery)}`;
}

const PRODUCT_TYPE_BY_PO = {
    'PO-20115' : 'Basic Shirt',
    'PO-33445' : 'Blouse',
    'PO-61001' : '5 Pkt Shorts',
    'PO-10321' : '5 Pocket',
    'PO-10390' : '5 Pocket Long',
    'PO-44120' : '5 Pocket Long',
    'PO-347936': '5 Pkt Pant',
    'PO-88110' : 'Basic Shirt',
    'PO-91002' : '5 Pocket Short',
    'PO-55021' : 'Bottom',
    'PO-20200' : 'Basic Shirt',
    'PO-10555' : '5 Pocket',
    'PO-20300' : 'Basic Shirt',
    'PO-70012' : 'Basic Shirt',
    'PO-88200' : 'Basic Shirt',
    'PO-33500' : 'Blouse',
    'PO-55100' : 'Bottom'
};

const PRODUCT_TYPE_FALLBACK = [
    '5 Pocket', 'Basic Shirt', '5 Pkt Pant', 'Blouse',
    '5 Pkt Shorts', 'Bottom', '5 Pocket Long', '5 Pocket Short'
];

export function productTypeFor(po, existing = '') {
    if (existing) return existing;
    if (PRODUCT_TYPE_BY_PO[po]) return PRODUCT_TYPE_BY_PO[po];
    let h = 0;
    for (const c of String(po || '')) h = ((h << 5) - h) + c.charCodeAt(0);
    return PRODUCT_TYPE_FALLBACK[Math.abs(h) % PRODUCT_TYPE_FALLBACK.length];
}

// Pick the profile product type the same way the bar tooltip does:
// use preferred name only when that type has efficiency > 0, otherwise
// hash the PO among types that actually have a value in the profile.
export function resolveProfileType(po, profileValues, preferred) {
    const values = profileValues || {};
    const typed = Object.entries(values)
        .filter(([name, eff]) => name !== '_Default' && Number(eff) > 0)
        .map(([name]) => name);
    if (preferred) {
        const want = String(preferred).trim().toLowerCase();
        const exact = typed.find(t => t.toLowerCase() === want);
        if (exact) return exact;
        const fuzzy = typed.find(t => want.includes(t.toLowerCase()) || t.toLowerCase().includes(want));
        if (fuzzy) return fuzzy;
    }
    // No efficiency entered for this product on the line: the bar keeps its
    // ERP product name and runs on the line's default efficiency. (Picking an
    // arbitrary typed product by PO hash showed a pant as "Basic Shirt" and
    // sized the bar with that product's efficiency.)
    if (preferred) return String(preferred).trim();
    if (typed.length) return '_Default';
    return productTypeFor(po);
}

// Planning rule: line efficiency is the floor. If the product (profile)
// efficiency is lower than or equal to the line's own efficiency, the line
// efficiency applies; only a HIGHER product efficiency overrides it.
// The product type is matched against profile keys the same way the tooltip
// does (exact, then case-insensitive, then fuzzy) so an ERP category like
// "Pant" finds a profile row named "5 Pkt Pant".
// Buyer rule (all boards, 2026-10-05): G-Star orders are planned at 40%
// efficiency by default — before any line / product profile figure. A
// strip's own plan efficiency (set by the planner) still overrides it.
export const BUYER_DEFAULT_EFF = [{ match : /g[\s-]?star/i, eff : 40 }];
export function buyerDefaultEff(buyer) {
    const b = String(buyer || '');
    const hit = BUYER_DEFAULT_EFF.find(x => x.match.test(b));
    return hit ? hit.eff : null;
}

export function resolveProfileEfficiency(profileValues, productType, fallback) {
    const lineEff = Number(fallback) || 0;
    let tv = Number(profileValues?.[productType]);
    if (!(tv > 0) && productType && profileValues) {
        const want = String(productType).trim().toLowerCase();
        const typed = Object.keys(profileValues)
            .filter(k => k !== '_Default' && Number(profileValues[k]) > 0);
        const hit = typed.find(k => k.toLowerCase() === want)
            || typed.find(k => want.includes(k.toLowerCase()) || k.toLowerCase().includes(want));
        if (hit) tv = Number(profileValues[hit]);
    }
    const dv = Number(profileValues?._Default);
    // The profile's product-type efficiency is authoritative — it may be
    // BELOW the line default (a 50% jacket on a 60% line); only when the
    // profile has no figure for the type do _Default / line efficiency apply
    if (tv > 0) return tv;
    if (dv > 0) return dv;
    return lineEff || 0;
}

function mkOrder(o) {
    const line   = LINE_BY_ID[o.line];
    const smv    = randSmv(o.po);
    const pcd    = addCalDays(o.ship, -30);
    const reqMin = Math.round(o.qty * smv);
    const dur    = formulaWorkingDays(o.qty, smv, line.manpower, line.eff);
    const start  = startOfWorkDay(AUG(o.startDay));
    const end    = endOfWork(start, dur);
    return {
        id        : `o${++oid}`,
        resourceId : o.line,
        startDate : start,
        endDate   : end,
        duration  : elapsedDays(start, end),
        durationUnit : 'day',
        manuallyScheduled : true,
        name      : `${o.buyer} | ${o.po}`,
        percentDone : o.progress,
        draggable : o.status !== 'completed',
        resizable : o.status !== 'completed',
        raw       : { ...o, smv, pcd, reqMin, dur, start, end, orderQty : o.qty }
    };
}

const ORDER_DEFS = [
    { line : 'l1', startDay : 1,  buyer : 'H&M',     style : 'STY-2210', po : 'PO-20115',  qty : 8000,  productType : 'Basic Shirt',    ship : AUG(20), matReady : AUG(1),  progress : 30,  status : 'planned' },
    { line : 'l2', startDay : 1,  buyer : 'C&A',     style : 'STY-1108', po : 'PO-33445',  qty : 6000,  productType : 'Blouse',         ship : new Date(2026, 8, 1), matReady : AUG(1), progress : 80, status : 'planned' },
    { line : 'l2', startDay : 9,  buyer : 'MANGO',   style : 'STY-5501', po : 'PO-61001',  qty : 7000,  productType : '5 Pkt Shorts',   ship : AUG(25), matReady : AUG(5),  progress : 0,   status : 'draft' },
    { line : 'l3', startDay : 3,  buyer : 'ZARA',    style : 'STY-4410', po : 'PO-10321',  qty : 12000, productType : '5 Pocket',       ship : AUG(18), matReady : AUG(2),  progress : 62,  status : 'confirmed', chain : true },
    { line : 'l4', startDay : 1,  buyer : 'ZARA',    style : 'STY-4415', po : 'PO-10390',  qty : 5000,  productType : '5 Pocket Long',  ship : new Date(2026, 8, 5), matReady : AUG(1), progress : 100, status : 'completed' },
    { line : 'l4', startDay : 12, buyer : 'NEXT',    style : 'STY-3302', po : 'PO-44120',  qty : 4000,  productType : '5 Pocket Long',  ship : AUG(30), matReady : AUG(6),  progress : 0,   status : 'draft' },
    { line : 'l5', startDay : 1,  buyer : 'JCP',     style : '26FAJCP013', po : 'PO-347936', qty : 20480, productType : '5 Pkt Pant',   ship : AUG(25), matReady : AUG(1), progress : 10, status : 'planned' },
    { line : 'l6', startDay : 4,  buyer : 'UNIQLO',  style : 'STY-7702', po : 'PO-88110',  qty : 9000,  productType : 'Basic Shirt',    ship : AUG(14), matReady : AUG(3),  progress : 5,   status : 'planned' },
    { line : 'l6', startDay : 13, buyer : 'BERSHKA', style : 'STY-6604', po : 'PO-91002',  qty : 4000,  productType : '5 Pocket Short', ship : AUG(20), matReady : AUG(4),  progress : 0,   status : 'planned' },
    { line : 'l7', startDay : 3,  buyer : 'WALMART', style : 'STY-8801', po : 'PO-55021',  qty : 25000, productType : 'Bottom',         ship : AUG(22), matReady : AUG(2),  progress : 15,  status : 'planned' },
    { line : 'l8', startDay : 1,  buyer : 'H&M',     style : 'STY-2299', po : 'PO-20200',  qty : 15000, productType : 'Basic Shirt',    ship : AUG(28), matReady : AUG(1),  progress : 8,   status : 'planned' }
];

export const ORDERS = ORDER_DEFS.map(mkOrder);

// ---------------------------------------------------------------------------
// Line utilisation over the window (document 3.3 capacity view)
// ---------------------------------------------------------------------------
export function computeLineUtil(events) {
    const windowDays = workDaysBetween(UTIL_FROM, UTIL_TO);
    const util = {};
    for (const l of LINES) util[l.id] = 0;
    for (const ev of events) {
        const raw = ev.raw ?? ev.data?.raw;
        const rid = ev.resourceId ?? ev.data?.resourceId;
        if (!raw || !util.hasOwnProperty(rid)) continue;
        const start = ev.startDate instanceof Date ? ev.startDate : raw.start;
        const end   = ev.endDate instanceof Date && ev.endDate > start ? ev.endDate : raw.end;
        const oStart = start < UTIL_FROM ? UTIL_FROM : start;
        const oEnd   = end > UTIL_TO ? UTIL_TO : end;
        if (oEnd <= oStart) continue;
        const overlap  = workDaysBetween(oStart, oEnd);
        const dailyReq = raw.reqMin / Math.max(1, raw.dur);
        util[rid] += overlap * dailyReq;
    }
    for (const l of LINES) {
        util[l.id] = Math.round(util[l.id] / (l.availMin * windowDays) * 100);
    }
    return util;
}

// Attach risk meta to planned orders (second pass, needs utilisation)
const initialUtil = computeLineUtil(ORDERS);

for (const ev of ORDERS) {
    const r = ev.raw;
    r.risk = calcRisk({
        start    : r.start,
        end      : r.end,
        ship     : r.ship,
        matReady : r.matReady,
        lineUtil : initialUtil[ev.resourceId],
        status   : r.status
    });
}

// ---------------------------------------------------------------------------
// Multi-stage chain for PO-10321 (document 3.5) - FS dependencies
// ---------------------------------------------------------------------------
const zara = ORDERS.find(e => e.raw.po === 'PO-10321');

const mkStage = (id, resourceId, name, duration, opts = {}) => ({
    id,
    resourceId,
    name,
    duration,
    durationUnit : 'day',
    percentDone  : opts.progress ?? 0,
    raw : {
        buyer : 'ZARA', style : 'STY-4410', po : 'PO-10321',
        productType : '5 Pocket',
        qty : 12000, smv : zara.raw.smv, reqMin : 0, dur : duration,
        pcd : zara.raw.pcd, ship : AUG(18), matReady : AUG(2), progress : opts.progress ?? 0,
        status : 'planned', stage : name.replace('ZARA ', ''),
        risk : { score : 0, level : 'low', label : 'Stage', reasons : ['Linked stage of PO-10321'] }
    },
    ...opts.config
});

export const STAGE_EVENTS = [
    mkStage('st-cut',  'cut1',  'ZARA Cutting',   2, { progress : 100, config : { startDate : startOfWorkDay(AUG(1)), manuallyScheduled : true } }),
    mkStage('st-wash', 'wash1', 'ZARA Wash',      1),
    mkStage('st-fin',  'fin1',  'ZARA Finishing', 1),
    mkStage('st-pack', 'pack1', 'ZARA Packing',   1)
];

export const DEPENDENCIES = [
    { id : 'd1', fromEvent : 'st-cut',  toEvent : zara.id,   type : 2 },
    { id : 'd2', fromEvent : zara.id,   toEvent : 'st-wash', type : 2 },
    { id : 'd3', fromEvent : 'st-wash', toEvent : 'st-fin',  type : 2 },
    { id : 'd4', fromEvent : 'st-fin',  toEvent : 'st-pack', type : 2 }
];

// ---------------------------------------------------------------------------
// Unplanned order panel data (document 3.2)
// ---------------------------------------------------------------------------
export const UNPLANNED_INIT = [
    { id : 'u1', buyer : 'ZARA',    style : 'STY-4501', po : 'PO-10555', qty : 10000, productType : '5 Pocket',    matReady : AUG(5),  ship : AUG(28), priority : 1, suitable : ['l3', 'l5', 'l7'] },
    { id : 'u2', buyer : 'H&M',     style : 'STY-2350', po : 'PO-20300', qty : 12000, productType : 'Basic Shirt', matReady : AUG(3),  ship : new Date(2026, 8, 2),  priority : 2, suitable : ['l1', 'l2', 'l6'] },
    { id : 'u3', buyer : 'GAP',     style : 'STY-9910', po : 'PO-70012', qty : 6000,  productType : 'Basic Shirt', matReady : AUG(8),  ship : new Date(2026, 8, 6),  priority : 3, suitable : ['l2', 'l4', 'l8'] },
    { id : 'u4', buyer : 'UNIQLO',  style : 'STY-7750', po : 'PO-88200', qty : 18000, productType : 'Basic Shirt', matReady : AUG(4),  ship : new Date(2026, 8, 8),  priority : 2, suitable : ['l5', 'l7'] },
    { id : 'u5', buyer : 'C&A',     style : 'STY-1150', po : 'PO-33500', qty : 5000,  productType : 'Blouse',      matReady : AUG(10), ship : new Date(2026, 8, 10), priority : 3, suitable : ['l4', 'l6', 'l8'] },
    { id : 'u6', buyer : 'WALMART', style : 'STY-8850', po : 'PO-55100', qty : 22000, productType : 'Bottom',      matReady : AUG(6),  ship : new Date(2026, 8, 4),  priority : 1, suitable : ['l5', 'l7'] }
].map(o => ({ ...o, smv : randSmv(o.po), pcd : addCalDays(o.ship, -30), orderQty : o.qty }));

// ---------------------------------------------------------------------------
// Day-wise manpower band: one figure per working day under each line's bars
// (bottom 25% of the row, FastReact style)
// ---------------------------------------------------------------------------
// Per-day manpower figure in every day cell of every line: removed from the
// board (planner request, 2026-10-07) — the line's manpower is read in the
// line panel (red figure) and in the tooltips. Nothing else lives in these
// ranges, so an empty resourceTimeRange set is the whole change.
export function buildManpowerRanges(/* lines, from, to */) {
    return [];
}

// Highlighted 8 AM day-start separator lines (one per working day)
export function buildDayStartLines() {
    const lines = [];
    let i = 0;
    const d = new Date(VIEW_START);
    while (d < VIEW_END) {
        if (!isOffDay(d)) {
            lines.push({
                id        : `ds-${++i}`,
                startDate : startOfWorkDay(d),
                cls       : 'mb-daystart'
            });
        }
        d.setDate(d.getDate() + 1);
    }
    return lines;
}

// Off-day columns for the whole plan window (teal crosshatch on the board)
// `to`: the board's axis end when it runs past the default window — the
// marks must cover every day the board can show (planner, 2026-11-22: Fridays
// after Feb 2027 had no 0-hour colour)
export function buildOffDayRanges(to = VIEW_END) {
    const ranges = [];
    let i = 0;
    const d = new Date(VIEW_START);
    const end = to > VIEW_END ? new Date(to) : VIEW_END;
    while (d < end) {
        const end = new Date(d);
        end.setDate(end.getDate() + 1);
        if (isOffDay(d)) {
            ranges.push({
                id        : `off-${++i}`,
                startDate : new Date(d),
                endDate   : end,
                cls       : 'mb-off'
            });
        }
        // a date whose hours differ from the weekly default is no longer a
        // whole-column crosshatch: every line's row shows its own hours colour
        d.setDate(d.getDate() + 1);
    }
    return ranges;
}
