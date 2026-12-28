// Save-time overlap rule (planner, 2026-12-28, 27SIND006: "a strip the user
// sets down over another order must push the strips behind it back — first
// priority; if that cannot be done it is not placed at all; and no overlap may
// be saved: check first, resolve first").
//
// Before, the server MOVED the incoming strip behind the strip it ran into and
// repeated that up to ten times: on a packed line every landing point overlaps
// the next strip, so a strip saved in January was stored in March / April
// (67 strips between 20/12 and 28/12). The server no longer moves anything:
// a strip whose NEW place overlaps a saved strip is refused, the whole Save is
// refused with the list, and the board pushes the strips behind back on the
// screen before the planner saves again.

// Two strips that share up to one minute are flush, not overlapping: saved
// dates are minute-exact (the board cuts the seconds off), so a computed end
// a few seconds past the next start reads as one minute here. The board's own
// checks (pushFollowers, findLineOverlaps) use the same minute.
export const OVERLAP_TOLERANCE_MS = 60 * 1000;

const ms = v => (v == null || v === '' ? NaN : v instanceof Date ? v.getTime() : new Date(v).getTime());

// Is this save PLACING the strip — a new strip, a strip brought back, another
// line, another start or end? A strip written where it already stands (notes,
// quantity, a re-saved length) is not placed, so an old overlap the planner
// has not touched never blocks the Save of something else on that strip.
export function positionChanged(ev, stored) {
    if (!stored) return true;
    if (String(stored.event_status || '') === 'cancelled') return true;
    if (String(stored.resource_id ?? '') !== String(ev.resourceId ?? '')) return true;
    const s0 = ms(stored.start_date), e0 = ms(stored.end_date), s1 = ms(ev.startDate), e1 = ms(ev.endDate);
    if (![s0, e0, s1, e1].every(Number.isFinite)) return true;
    return Math.abs(s1 - s0) >= OVERLAP_TOLERANCE_MS || Math.abs(e1 - e0) >= OVERLAP_TOLERANCE_MS;
}

// The saved strip the incoming one would overlap, or null. `rows` = the live
// strips stored on that line ({ id, start_date, end_date }). Strips of the
// same save (their stored dates are about to be rewritten) and strips the
// planner's board does not show are no obstacles. The earliest one is named.
export function overlapObstacle(ev, rows, { batchIds = new Set(), visibleIds = null, tolMs = OVERLAP_TOLERANCE_MS } = {}) {
    const s = ms(ev?.startDate), e = ms(ev?.endDate);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return null;
    let hit = null;
    for (const r of rows || []) {
        const id = String(r.id);
        if (id === String(ev.id ?? '') || batchIds.has(id)) continue;
        if (visibleIds && !visibleIds.has(id)) continue;
        const rs = ms(r.start_date), re = ms(r.end_date);
        if (!Number.isFinite(rs) || !Number.isFinite(re)) continue;
        if (Math.min(e, re) - Math.max(s, rs) <= tolMs) continue;
        if (!hit || rs < ms(hit.start_date)) hit = r;
    }
    return hit;
}

// The planner's message for a refused Save
export function overlapMessage(overlaps) {
    const n = overlaps.length;
    const show = overlaps.slice(0, 4).map(o => `${o.name || o.eventCode || o.eventId} ↔ ${o.obstacleName || o.obstacle}`).join('; ');
    return `Not saved — ${n} strip(s) would overlap a saved strip on the same line: ${show}${n > 4 ? ` … +${n - 4} more` : ''}. Nothing was written.`;
}
