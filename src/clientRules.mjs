// --------------------------------------------------------------------------
// AN OLD FRONTEND NEVER SAVES A BOARD (planner, 2026-12-28, 26SUJCP024:
// "switch the old code off"). The rule "a strip shared out off its PO rows
// keeps its saved quantity" went to main at 11:28; at 12:51 a browser that
// still ran the bundle from before it opened the board, cut the M25 strip
// from 3,915 to its own PO's 2,534 and SAVED that — the order stood 550 pcs
// short on its lines and the 15-minute sync parked "rest" strips for it, again
// after every merge. A fix in the code does nothing while a tab opened before
// the deploy keeps saving with the old rules.
//
// Every Save carries the rules version of the bundle that sends it
// (CLIENT_RULES — a date, raised whenever a board rule changes what a Save
// writes). The API refuses a Save whose version is older than the one it
// requires: the planner reloads the page and saves with the current rules.
// A bundle from before this file sends no version at all — refused as well.
//
// MIN_CLIENT_RULES=0 in the API's environment switches the check off (an API
// restarted before the new frontend is deployed would otherwise refuse
// every Save).
// --------------------------------------------------------------------------

/** the rules version of THIS code (yyyymmdd of the last rule change) */
export const CLIENT_RULES = 20261229;      // 20261229: production taken back re-fits the strip, notes.planBase

/** may a Save sent with rules version `sent` be written by an API that requires `min`? */
export function saveAllowed(sent, min = CLIENT_RULES) {
    const need = Number(min) || 0;
    if (!(need > 0)) return true;
    return (Number(sent) || 0) >= need;
}

export const OLD_CLIENT_ERROR = 'This page runs an older version of the planning board — nothing was saved. Reload the page (Ctrl + Shift + R) and save again.';
