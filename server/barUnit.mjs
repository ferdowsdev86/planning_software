// ---------------------------------------------------------------------------
// WHICH BOARD A STRIP STANDS ON, AND THE STRIPS OF ORDERS THAT ARE PRODUCED ON
// NO BOARD (planner, 2026-12-05: 120 live strips whose order row said
// production unit 16 = GSL stood on no board — three of them on CEIL lines,
// over other strips — while the DB must hold no strip the board hides).
//
//   · A strip's board is its order row's production unit — when that IS a
//     board unit. A unit no board has (16) decides nothing: the line the strip
//     stands on does, else the unit saved with it, else AQL.
//   · An order whose strips sit on such a row and which is in no Orders list
//     leaves the board when it is opened (the planner's Save makes it
//     permanent; a strip with sewing output stays — the board checks that).
//   · The ERP sync never moves a strip onto a row of another board's unit, or
//     of a unit no board has.
//   · An order moved to another board unit takes its strips to that board; a
//     strip with sewing output stays with its line (unitMove.mjs).
//
// Pure — the server supplies the rows and lookups; node-tested.
// ---------------------------------------------------------------------------
import { MR_BOARD_UNITS } from './orderSources.mjs';

export const isBoardUnit = u => MR_BOARD_UNITS.includes(Number(u));

const firstBoardUnit = (...units) => {
    const u = units.find(isBoardUnit);
    return u === undefined ? null : Number(u);
};

/**
 * The board a strip is shown on.
 * @param {object} o
 * @param {number|null} o.rowUnit    production unit of its order row (or projection row)
 * @param {number|null} o.notesUnit  the unit the board saved with the strip
 * @param {number|null} o.lineUnit   unit of the line it stands on (null = Holding Row)
 * @param {boolean}     o.sewn       sewing output is on record for the strip
 */
export function barBoardUnit({ rowUnit = null, notesUnit = null, lineUnit = null, sewn = false } = {}) {
    // what was sewn on a line stays that line's, wherever the order went
    if (sewn && movedOffLine({ rowUnit, lineUnit })) return Number(lineUnit);
    if (rowUnit != null) {
        if (isBoardUnit(rowUnit)) return Number(rowUnit);
        return firstBoardUnit(lineUnit, notesUnit) ?? 3;
    }
    // no order row says anything: the saved unit, else the line's; a parked
    // strip nothing knows about predates the unit boards — it is AQL's
    if (Number(notesUnit) > 0) return Number(notesUnit);
    return lineUnit != null ? Number(lineUnit) : 3;
}

// the order is produced in one board unit, the strip stands on a line of another
export const movedOffLine = ({ rowUnit = null, lineUnit = null } = {}) =>
    isBoardUnit(rowUnit) && isBoardUnit(lineUnit) && Number(rowUnit) !== Number(lineUnit);

// The unit a strip may be re-anchored within: the line it stands on, else the
// row it is on now, else the unit saved with it (null = nothing says)
export const anchorUnit = ({ lineUnit = null, rowUnit = null, notesUnit = null } = {}) =>
    firstBoardUnit(lineUnit, rowUnit, notesUnit);

// may a strip of unit `home` be moved onto a row of unit `rowUnit`?
export const rowFitsStrip = (rowUnit, home) =>
    isBoardUnit(rowUnit) && (home == null || Number(rowUnit) === Number(home));

export const OFF_BOARD_REASON = 'order produced outside MBM / CEIL / AQL (GSL) — it is in no Orders list';

/**
 * The strips of orders that are produced on no board and listed nowhere.
 * @param {Array<{id:number, code:string, rowUnit:number|null}>} strips
 * @param {object} o
 * @param {Map<string,boolean>|null} o.erp  ERP order code → the order is an
 *        in-house order of a board unit (os_status 0, prod_unit 1 / 2 / 3);
 *        null = the lookup failed
 * @param {Set<string>|null} o.os  codes of the GSL (OS) orders of the board
 *        units; null = the lookup failed
 * @param {number} o.osTotal  active orders in the OS system (0 = the table is
 *        being re-loaded: nothing is judged then)
 * @returns {Set<number>}  ids of those strips
 */
export function offBoardStrips(strips, { erp = null, os = null, osTotal = 0 } = {}) {
    const out = new Set();
    // a failed or empty lookup proves nothing
    if (!(erp instanceof Map) || !erp.size || !(os instanceof Set) || !(Number(osTotal) > 0)) return out;
    for (const s of strips || []) {
        const code = String(s?.code || '').trim();
        if (!code || s.rowUnit == null || isBoardUnit(s.rowUnit)) continue;
        if (os.has(code)) continue;
        // an order the ERP does not know is the gone-order rule's to judge
        if (!erp.has(code) || erp.get(code)) continue;
        out.add(Number(s.id));
    }
    return out;
}
