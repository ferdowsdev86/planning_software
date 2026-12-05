// ---------------------------------------------------------------------------
// THE PROJECTION COMES BACK (planner, 2026-12-05: confirm strips had already
// taken the place of orders whose group quantity is not complete — "bring the
// projection back"). The reverse of the replacement, in place: where the
// order's confirm strips stand on a line, projection strips stand again, with
// the same dates; what of the order is not on a line goes to the Holding Row.
// Nothing else moves, nothing is pushed.
//
// Pure — the board supplies the strips; node-tested.
// ---------------------------------------------------------------------------

// strips of one order on one line this close (and nothing between them) are
// one run — shown as one projection strip
const JOIN_GAP_MS = 24 * 3600 * 1000;

/**
 * @param {object} o
 * @param {Array<{key, line, hold:boolean, start:number, end:number, qty:number}>} o.strips
 *        the order's confirm strips on this board
 * @param {number} o.planQty  plan quantity of the WHOLE order
 * @param {number} o.projQty  already standing on projection strips
 * @param {(line, fromMs:number, toMs:number) => boolean} [o.between]
 *        another order's strip stands on the line inside this gap
 * @returns {{ blocks : Array<{line, start:number, end:number, qty:number, keys:Array}>, holdQty : number }}
 *          blocks + holdQty + projQty = planQty (never more than planQty)
 */
export function planRestore({ strips = [], planQty = 0, projQty = 0, between = () => false } = {}) {
    const room = Math.max(0, Math.round(planQty) - Math.round(projQty));
    const onLine = strips.filter(s => !s.hold)
        .sort((a, b) => (String(a.line).localeCompare(String(b.line))) || (a.start - b.start));
    const blocks = [];
    for (const s of onLine) {
        const last = blocks[blocks.length - 1];
        if (last && last.line === s.line && s.start - last.end <= JOIN_GAP_MS
            && !(s.start > last.end && between(s.line, last.end, s.start))) {
            last.end = Math.max(last.end, s.end);
            last.qty += Math.round(s.qty);
            last.keys.push(s.key);
        }
        else blocks.push({ line : s.line, start : s.start, end : s.end, qty : Math.round(s.qty), keys : [s.key] });
    }
    // the strips together hold more than the order: the latest give way
    let over = blocks.reduce((t, b) => t + b.qty, 0) - room;
    for (const b of [...blocks].sort((a, c) => c.start - a.start)) {
        if (!(over > 0)) break;
        const cut = Math.min(over, b.qty);
        b.qty -= cut;
        over -= cut;
    }
    const kept = blocks.filter(b => b.qty > 0);
    return { blocks : kept, holdQty : Math.max(0, room - kept.reduce((t, b) => t + b.qty, 0)) };
}

/** the first free projection piece codes of an order: ev-proj:CODE, -2, -3 … */
export function projectionCodes(order, used, count) {
    const out = [];
    for (let n = 1; out.length < count && n < 100; n++) {
        const code = n === 1 ? `ev-proj:${order}` : `ev-proj:${order}-${n}`;
        if (!used.has(code)) out.push(code);
    }
    return out;
}
