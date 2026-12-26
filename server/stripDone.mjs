// ---------------------------------------------------------------------------
// A FINISHED STRIP'S QUANTITY NEVER COMES BACK (planner, 2026-12-26: "when an
// order is marked complete on the board, sometimes it does not leave — it
// must be removed even when its production is not updated in full").
//
// A strip leaves the board FINISHED in two ways: the planner ticks "Mark
// strip complete", or the production entered on it reaches its plan quantity.
// Until now its DB row was cancelled exactly like a strip the planner
// unplanned: its PO rows went back to 'unplanned', and whatever the ERP had
// not sewn of them was put on the board again —
//   · by the board itself (it plans every pool row without a strip when it
//     opens): 27H1LEV037, 3,780 pcs with 1,045 entered, completed 10:50, back
//     on the Holding Row at 11:01 with 110 pcs;
//   · by the 15-minute sync (stranded rows → "…-SEW-REST", order gap →
//     "…-SEW-TOPUP"): 26SPJCP100's completed strips returned with their very
//     quantity one sync later, were completed again, and returned again.
//
// The rule now: the save says the strip is finished (removed[].complete), the
// cancelled row keeps that (notes.stripDone), and the PO rows the strip alone
// stood for are COMPLETED — the status the pool, the parking, the top-up and
// the ERP sync leave alone. A row another live strip still carries stays that
// strip's; there the finished strip keeps counting for its plan quantity
// (top-up, group totals). "Re-open" in the Orders list takes it all back.
//
// Pure — the server supplies the row sets; node-tested.
// ---------------------------------------------------------------------------

export const STRIP_DONE_KEY = 'stripDone';
export const STRIP_DONE_REASON = 'strip marked complete';

/** SQL test: the event row (alias) is a strip that left the board finished */
export const STRIP_DONE_SQL = (alias = 'e') => `(${alias}.notes LIKE '%"${STRIP_DONE_KEY}":%')`;

/** the cancelled row's notes with the finished mark (who, when, plan pieces) */
export function stripDoneNotes(notes, { by = null, at = null, qty = 0 } = {}) {
    const n = notes && typeof notes === 'object' && !Array.isArray(notes) ? { ...notes } : {};
    n[STRIP_DONE_KEY] = { by : by || null, at : at || null, qty : Math.max(0, Math.round(Number(qty) || 0)) };
    return n;
}

/**
 * The PO rows of a finished strip, after it was cancelled.
 * @param {Array<number>} ids  the rows the strip stood for (anchor + PO group)
 * @param {Set<number>} onLine rows a live strip on a line still carries
 * @param {Set<number>} held   rows a live strip of any kind is anchored on (Holding Row too)
 * @returns {{complete:Array<number>, release:Array<number>, kept:Array<number>}}
 *   complete = nothing stands for the row any more → it is done;
 *   release  = only a parked strip stands on it → 'unplanned' as a parked strip's row always is;
 *   kept     = a strip on a line carries it → untouched
 */
export function finishedStripRows(ids, { onLine = new Set(), held = new Set() } = {}) {
    const complete = [], release = [], kept = [];
    for (const i of [...new Set((ids || []).map(Number).filter(v => v > 0))]) {
        if (onLine.has(i)) kept.push(i);
        else if (held.has(i)) release.push(i);
        else complete.push(i);
    }
    return { complete, release, kept };
}

/**
 * Orders list: a confirm group (order + colour + delivery date) whose PO rows
 * are ALL completed and on no strip is a completed row of the list — not
 * "unplanned" quantity nobody can plan.
 * @param {Array<{raw_status:string, event_id:any}>} rows the group's PO rows
 */
export function groupRowsDone(rows) {
    return Array.isArray(rows) && rows.length > 0 && rows.every(m => m && m.raw_status === 'completed' && !m.event_id);
}
