// ---------------------------------------------------------------------------
// TWO FACES OF ONE ORDER NEVER JOIN (planner, 2026-12-28, 27SPJCP006 BLACK on
// CEIL Line 18: order 44,061, board 53,886).
//
// An MBM order handed to OS stands on the board as its GSL order (notes.os);
// when the GSL order is deleted the MBM order comes back with strips of its
// own. For a while both strips are on the board — the SAME pieces under two
// order rows. Side by side they joined (same MBM order + colour + delivery)
// and the joined strip took the rows of both: 14,175 + the GSL rows' 9,825.
// The join's own ceiling ("never more than the order's rows") could not see
// it, because the GSL rows are rows too.
//
// So: a GSL strip joins only a strip of the same GSL order, an MBM strip only
// an MBM strip, and a strip that stands on rows of a deleted GSL order
// (osDead — it leaves the board on open) joins nothing.
//
// Pure — node-tested.
// ---------------------------------------------------------------------------

/** The GSL order a strip stands for ('' = the MBM order itself). */
export const faceOf = raw => String(raw?.os?.code || '').trim().toUpperCase();

/** May these two strips become one? */
export function joinFacesAllowed(a, b) {
    if (!a || !b) return false;
    if (a.osDead || b.osDead) return false;
    return faceOf(a) === faceOf(b);
}
