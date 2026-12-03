// ---------------------------------------------------------------------------
// FastReact's "Split this strip" window (planner, 2026-12-03): "Quantity to
// ( ) remain / ( ) remove · Maximum = N". Pure maths, node-tested.
//
// A strip, or a consolidated run of strips drawn as one, is read left to
// right as one quantity:
//   remain   pieces that stay where they are (the left part)
//   remove   pieces that are cut off and ride on the pointer (the right part)
// Pieces already sewn stay on the left — they can never be removed.
// ---------------------------------------------------------------------------

const num = v => Math.max(0, Math.round(Number(v) || 0));

/**
 * @param {Array<{qty:number, made?:number}>} members  left to right
 * @returns {{total:number, minRemain:number, maxRemain:number}}  maxRemain < minRemain = nothing can be split
 */
export function splitLimits(members) {
    let total = 0, minRemain = 1;
    for (const m of members || []) {
        const q = num(m?.qty), made = Math.min(q, num(m?.made));
        if (made > 0) minRemain = Math.max(minRemain, total + made);
        total += q;
    }
    return { total, minRemain, maxRemain : total - 1 };
}

/**
 * The typed figure → the pieces that remain.
 * @returns {{ok:true, remain:number, remove:number}|{ok:false, min:number, max:number}}
 *   min / max = what may be typed in the chosen mode
 */
export function splitAnswer({ mode = 'remain', value, total, minRemain = 1, maxRemain = total - 1 }) {
    const removing = mode === 'remove';
    const min = removing ? total - maxRemain : minRemain;
    const max = removing ? total - minRemain : maxRemain;
    const text = String(value ?? '').replace(/[,\s]/g, '');
    const v = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!(v >= min && v <= max)) return { ok : false, min, max };
    const remain = removing ? total - v : v;
    return { ok : true, remain, remove : total - remain };
}

/**
 * Where a run is cut so that `remain` pieces stay.
 * @param {number[]} qtys  the members' quantities, left to right
 * @returns {{index:number, q2:number}|{joint:number}|null}
 *   index/q2  split member `index`: its new piece takes q2
 *   joint     no split — the run is parted before member `joint`
 */
export function runCutAt(qtys, remain) {
    const r = num(remain);
    let offset = 0;
    for (let i = 0; i < (qtys || []).length; i++) {
        const q = num(qtys[i]);
        if (r === offset && i > 0) return { joint : i };
        if (r > offset && r < offset + q) return { index : i, q2 : offset + q - r };
        offset += q;
    }
    return null;
}
