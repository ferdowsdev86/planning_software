// --------------------------------------------------------------------------
// The colours a strip carries.
//
// A confirm strip stands on ONE PO row (its anchor), but a merged strip
// carries the PO rows of several colours (notes.idList). Find strips printed
// the anchor row's colour for the whole strip (planner, 2026-12-27,
// 27H1LEV034: a 4,903-pc strip of 7 POs in four colours read "00ADN-0015",
// a colour whose order qty is 1,808).
//
//   raw.rowQty  [{ id, qty, color, dead? }]  the strip's PO rows (server)
//   raw.color   the anchor row's colour
// Returns [{ color, qty }] — one entry per colour, in the rows' order, qty =
// the ORDER qty of the strip's PO rows of that colour (the strip's own
// quantity is one figure for all of them). Dead rows carry nothing. A strip
// without row colours keeps its anchor colour.
// --------------------------------------------------------------------------
export function stripColours(raw) {
    const own = String(raw?.color || '').trim();
    const by = new Map();
    for (const r of (Array.isArray(raw?.rowQty) ? raw.rowQty : [])) {
        const c = String(r?.color || '').trim();
        if (!c || r.dead) continue;
        by.set(c, (by.get(c) || 0) + (Number(r.qty) || 0));
    }
    if (!by.size) return own ? [{ color : own, qty : 0 }] : [];
    return [...by].map(([color, qty]) => ({ color, qty }));
}
