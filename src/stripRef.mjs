// --------------------------------------------------------------------------
// The id a strip has on screen vs its row in the DB.
//
// A strip loaded from the DB is `db-<planning_events.id>`. A strip made in
// this session has a session id until the plan is saved: `ev-…` (planned from
// the list) or `<parent>-sp<n>` (a split piece — `db-4137-sp1` when the
// parent was a saved strip).
//
// Production rows (day_production_update_plan) are keyed by the strip's id
// (event_ref). Planner, 2026-12-21, 26H1LEV1034: a strip was split, production
// was entered on the new piece BEFORE the plan was saved — the rows were
// written under `db-4137-sp1`, the piece was saved as strip 75639, and after a
// reload no strip owned those rows (the strip never got shorter, the reports
// still counted them). And a piece kept its `…-sp1` id after the Save too (only
// `ev-…` ids were renamed), so production entered after the Save, before a
// reload, went the same way.
//
// Rules:
//   * the Save gives every session strip its DB id (`db-<id>`);
//   * production is not saved for a strip that is on screen with a session
//     id — the plan is saved first.
// --------------------------------------------------------------------------

// a strip id that is not (yet) the id of a DB row
export const isSessionStripId = id => {
    const s = String(id ?? '');
    return !s.startsWith('db-') || s.includes('-sp');
};

// the id a strip carries once the Save answered with its DB row
export const savedStripId = (id, eventId) =>
    (isSessionStripId(id) && Number(eventId) > 0 ? `db-${Number(eventId)}` : String(id));

// production entries → those that can be saved and those whose strip is on
// screen but not saved yet. `onBoard(id)` = the strip is on the open board
// (a row of the production table that has no strip on screen — an old row
// under a lost id — stays editable, so it can be corrected).
export function splitUnsavedEntries(entries = [], idOf = e => e.evId, onBoard = () => false) {
    const ok = [], held = [];
    for (const e of entries) (isSessionStripId(idOf(e)) && onBoard(idOf(e)) ? held : ok).push(e);
    return { ok, held };
}
