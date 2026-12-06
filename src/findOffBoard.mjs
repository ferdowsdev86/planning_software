// ---------------------------------------------------------------------------
// FIND STRIPS: THE PART OF AN ORDER THAT IS NOT ON THE BOARD (planner,
// 2026-12-01, 26WOJCP003 — Plan Qty 7,575, the find listed two strips of
// 3,230 + 1,004 = 4,234: "where is the rest? What is not on the board must
// show in the search with the full quantity; where there is production, show
// the production; a bar that is on the board no more shows as complete").
//
// A confirm strip knows its PO rows: what they hold now (groupQty, ERP pcs)
// and the ERP's sewing output of them (groupSewn). The plan quantity of the
// rows minus what the group's strips on the board carry is the part that
// stands on the board no more — a finished strip that was taken off, the sewn
// part of an order planned for its remaining quantity. It is ONE extra row of
// the find: its quantity, the output no strip on the board counts, and its
// status.
//
// PO rows without any strip (the pool: rows sewn in full, rows not planned
// yet) are rows of the find too: the sewn part "complete", the rest
// "unplanned" — so an order always reads with its full quantity.
//
// Pure — the board supplies the figures; node-tested.
// ---------------------------------------------------------------------------

const num = v => Math.max(0, Number(v) || 0);

/**
 * The part of a confirm group (the PO rows a strip stands for) that no strip
 * on the board carries.
 * @param {object} o
 * @param {number} o.groupQty   the PO rows' quantity now (ERP pcs)
 * @param {number} [o.groupSewn] the ERP's sewing output of those rows
 * @param {Array<{qty:number, done:number}>} o.strips  EVERY strip of the group on the board
 * @param {(q:number)=>number} o.planQty  the plan-quantity rule (+3 %)
 * @param {number} [o.minQty]   a rest smaller than this is rounding of the split pieces
 * @returns {null|{qty:number, done:number, status:'complete'|'part'|'off', full:number, onBoard:number, sewn:number}}
 *   qty  = plan pieces not on the board
 *   done = sewing output the strips on the board do not count (the footer
 *          then adds up to the ERP's output of the group)
 *   status: 'complete' the output covers the part · 'part' some of it is
 *          sewn · 'off' nothing sewn of it (a piece that was lost, a
 *          quantity the plan lock keeps off the board)
 */
export function groupOffBoard({ groupQty, groupSewn = 0, strips = [], planQty, minQty = 5 } = {}) {
    const rows = Math.round(num(groupQty));
    if (!rows || typeof planQty !== 'function') return null;
    const full = planQty(rows);
    const onBoard = (strips || []).reduce((a, s) => a + num(s?.qty), 0);
    const off = Math.round(full - onBoard);
    if (off < minQty) return null;
    const sewn = num(groupSewn);
    const counted = (strips || []).reduce((a, s) => a + num(s?.done), 0);
    const done = Math.max(0, Math.round(sewn - counted));
    // RULE (planner, 2026-12-06): every sewn piece counts one against the PLAN
    // quantity — the +3 % allowance is sewn too. The part is complete only
    // when the output no strip counts reaches the part's plan quantity (or
    // the rows are sewn to their whole plan quantity); otherwise part / off.
    // (26UNBES002: 3,768 sewn of a 3,881-pc part = "Part sewn", 113 to go)
    const status = sewn >= full || (done > 0 && done >= off) ? 'complete' : done > 0 ? 'part' : 'off';
    return { qty : off, done, status, full, onBoard : Math.round(onBoard), sewn : Math.round(sewn) };
}

/**
 * A PO-row group that has NO strip on the board (a pool row): its sewn part
 * and what is still to plan.
 * @param {object} o
 * @param {number} o.orderQty    the rows' quantity (ERP pcs)
 * @param {number} [o.remaining] what is still to sew of it (ERP pcs; default: all)
 * @param {number} [o.sewn]      the ERP's sewing output of it
 * @param {(q:number)=>number} o.planQty
 * @returns {{complete:null|{qty:number, done:number}, unplanned:null|{qty:number}}}
 */
export function poolOffBoard({ orderQty, remaining, sewn = 0, planQty } = {}) {
    const q = Math.round(num(orderQty));
    if (!q || typeof planQty !== 'function') return { complete : null, unplanned : null };
    const rem = remaining == null || !Number.isFinite(Number(remaining)) ? q : Math.min(q, Math.round(num(remaining)));
    const full = planQty(q);
    const made = num(sewn) > 0 ? Math.round(num(sewn)) : q - rem;
    // a part that reads as "not remaining" with no output behind it is not sewn — it stays to plan
    if (!(made > 0)) return { complete : null, unplanned : { qty : full } };
    // sewn pieces count one against the plan quantity (2026-12-06): what is
    // still to plan = plan qty − sewn; the sewn part = the pieces sewn
    const cq = Math.min(full, made), restPlan = full - cq;
    return {
        complete  : cq > 0 ? { qty : cq, done : made } : null,
        unplanned : restPlan > 0 ? { qty : restPlan } : null
    };
}

/**
 * THE FIND NEVER LISTS MORE OF AN ORDER THAN THE ORDERS LIST SHOWS (planner,
 * 2026-12-05, 26SPJCP104: Order Qty 10,421, the two strips held all 10,734
 * plan pieces, yet the find added a 6,510 "Part sewn" row — rows of a deleted
 * GSL order that the strips still name). The parts off the board of ONE order
 * are cut to what its strips on the board leave of the list quantity. Sewing
 * output of a part that goes stays in the find (qty 0, status 'sewn'), so
 * "Completed" still adds up to the ERP.
 * @param {object} o
 * @param {Array<{qty:number, done?:number, status:string}>} o.parts  the order's parts off the board
 * @param {number|null} o.listPlanQty  plan pieces the list holds of the order (null = not known: no cut)
 * @param {number} o.onBoard           plan pieces of EVERY strip of the order on the board
 * @param {number} [o.minQty]          a rest smaller than this is rounding
 */
export function capToList({ parts = [], listPlanQty = null, onBoard = 0, minQty = 5 } = {}) {
    if (listPlanQty == null || !Number.isFinite(Number(listPlanQty))) return parts;
    let room = Math.max(0, Math.round(num(listPlanQty) - num(onBoard)));
    const out = [];
    for (const p of parts) {
        const take = Math.min(num(p.qty), room);
        if (take >= num(p.qty)) { out.push(p); room -= take; continue; }
        if (take >= minQty) { out.push({ ...p, qty : take }); room -= take; continue; }
        if (num(p.done) > 0) out.push({ ...p, qty : 0, status : 'sewn' });
    }
    return out;
}

/**
 * PRODUCTION NEVER SHOWS MORE THAN THE QUANTITY OF ITS ROW (planner,
 * 2026-12-06, 26SPJCP081: the "Complete, not on board" part held 28,057 pcs
 * and showed 29,186 made, while the strip on the line held 5,579 with 2,071
 * made). The output beyond a row's quantity goes to the other rows of the
 * same order that still have room — in the order given (strips first, the
 * parts off the board after); output nobody has room for stays on the row it
 * came from (the first one). The total never changes; rows without a
 * quantity (the "ERP sewn" line) neither give nor take.
 * @param {Array<{qty:number, done:number}>} parts  one order's rows, in receiving order
 * @returns {number[]} the new `done` of every part, same order
 */
export function spillDone(parts = []) {
    const done = parts.map(p => num(p.done));
    let pool = 0;
    const over = [];
    parts.forEach((p, i) => {
        const q = num(p.qty);
        if (q > 0 && done[i] > q) { pool += done[i] - q; done[i] = q; over.push(i); }
    });
    if (!over.length) return parts.map(p => num(p.done));
    parts.forEach((p, i) => {
        const room = num(p.qty) - done[i];
        if (pool > 0 && num(p.qty) > 0 && room > 0) { const t = Math.min(room, pool); done[i] += t; pool -= t; }
    });
    if (pool > 0) done[over[0]] += pool;
    return done;
}
