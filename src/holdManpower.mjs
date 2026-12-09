// ---------------------------------------------------------------------------
// MANPOWER OF THE HOLDING ROW (planner, 2026-12-09: "where Auto plan lands its
// strips on the Holding Row set manpower 400; where the user keeps strips
// 70").
// The Holding Row has two lanes (holding-row-spread): the UPPER lane holds
// what the system parks (Auto plan: late / no space / skipped, returned
// strips) and the LOWER, pale-yellow lane holds what the planner parked by
// hand. A strip standing on a Holding Row is sized on its lane's manpower —
// efficiency, hours and the strip's own factors stay those of the unit's line
// 1 (planner rule 2026-12-05).
// ---------------------------------------------------------------------------
export const HOLD_AUTO_MANPOWER   = 400;
export const HOLD_MANUAL_MANPOWER = 70;

/** the manpower a strip on a Holding Row is sized with, by its lane */
export const holdManpowerOf = raw => (raw?.holdManual ? HOLD_MANUAL_MANPOWER : HOLD_AUTO_MANPOWER);
