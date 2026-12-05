// ---------------------------------------------------------------------------
// THE ORDER MOVED TO ANOTHER UNIT IN THE ERP WHILE ITS STRIP STOOD ON A LINE
// (planner, 2026-12-05, 27SUNAU021: planned on CEIL Line 21, then produced in
// AQL — the AQL board showed the four strips on its Holding Row while the DB
// still held them on the CEIL line, and the CEIL planner, who could not see
// them, planned other orders over them).
//
//   · A strip with no sewing output is moved to the Holding Row in the DB:
//     the line assignment goes, dates and quantity stay, the change log keeps
//     the old line. The ERP sync, a Save and a backup restore all do this.
//   · A strip with sewing output stays on its line and is shown on the
//     line's board (barUnit.mjs barBoardUnit `sewn`).
//   · A lookup that fails proves nothing: the strip is left where it is.
//
// The queries run on the connection the caller passes; the ERP output lookup
// is supplied by the server (sewingOutputForRows). Node-tested.
// ---------------------------------------------------------------------------
import { movedOffLine } from './barUnit.mjs';
import { boardToday } from './sewingOutput.mjs';

export const UNIT_SHORT = { 1 : 'MBM', 2 : 'CEIL', 3 : 'AQL' };

// a strip's saved notes as an object — null for legacy free text
const notesOf = text => {
    try {
        const n = JSON.parse(text || '{}') || {};
        return typeof n === 'object' && !Array.isArray(n) ? n : null;
    }
    catch { return null; }
};

/**
 * Has anything been sewn on this strip, as far as the board's records say?
 * (the ERP's own output is looked up separately, for strips that have started)
 */
export const hasRecordedOutput = ({ recorded = 0, percent_done : percent = 0, notes = null, event_status : status = null } = {}) =>
    status === 'completed' || Number(recorded) > 0 || Number(percent) > 0 || Number(notesOf(notes)?.madeBase) > 0;

// the planning rows a strip stands for: its anchor and its PO group
export const stripRowIds = ({ planning_order_id : anchor, notes }) => {
    const list = notesOf(notes)?.idList;
    return [...new Set([anchor, ...(Array.isArray(list) ? list : [])].map(Number).filter(i => i > 0))];
};

/**
 * The notes of a strip put on the Holding Row because its order moved.
 * null = the notes are legacy free text and are not rewritten.
 */
export function parkedNotes(text, { unit, line }) {
    const n = notesOf(text);
    if (!n) return null;
    delete n.erpFlag;
    delete n.holdFloor;      // a floor of the old unit
    delete n.holdManual;     // the upper (automatic) lane
    return JSON.stringify({ ...n, parked : true, unit : Number(unit),
        holdReason : `Order moved to ${UNIT_SHORT[unit] || `unit ${unit}`} in the ERP — was on ${line}` });
}

// strips on a line whose order row names another unit — and every projection
// strip without an order link (its unit is looked up by code below: one join
// for both took 18 s over the 370 projection strips on lines)
const ON_LINE_SQL = `
    SELECT e.id, e.project_id, e.event_code, e.notes, e.planning_order_id, e.percent_done, e.event_status,
           e.start_date, e.end_date, e.planned_quantity, a.resource_id,
           r.resource_name AS line, r.unit_id AS line_unit,
           COALESCE(o.prod_unit, o.unit_id) AS row_unit, o.order_code
      FROM planning_events e
      JOIN planning_assignments a ON a.event_id = e.id
      JOIN planning_resources r ON r.id = a.resource_id AND r.resource_type = 'sewing_line' AND r.resource_code NOT LIKE 'HOLD-%'
      LEFT JOIN planning_orders o ON o.id = e.planning_order_id
     WHERE e.event_status <> 'cancelled'
       AND (e.production_stage IS NULL OR e.production_stage = 'sewing')
       AND (COALESCE(o.prod_unit, o.unit_id) <> r.unit_id
            OR (e.planning_order_id IS NULL AND e.event_code LIKE 'ev-proj:%'))`;

const projCodeOf = s => (!s.planning_order_id && String(s.event_code || '').startsWith('ev-proj:')
    ? String(s.event_code).slice(8).replace(/-\d{1,2}$/, '') : null);

// a projection strip takes the unit of its order's row, the projection row
// first — as scheduler-data picks it
async function withProjectionUnits(q, rows) {
    const codes = [...new Set(rows.map(projCodeOf).filter(Boolean))];
    if (!codes.length) return rows;
    const [found] = await q.query(
        `SELECT order_code, COALESCE(prod_unit, unit_id) AS pu FROM planning_orders
          WHERE order_code IN (?) ORDER BY (erp_po_id LIKE 'proj-%') DESC, id`, [codes]);
    const byCode = new Map();
    for (const f of found) if (!byCode.has(f.order_code)) byCode.set(f.order_code, f.pu);
    return rows.map(r => {
        const code = projCodeOf(r);
        return code ? { ...r, order_code : code, row_unit : byCode.get(code) ?? null } : r;
    });
}

// A line's unit hosts its own orders. Only where that clearly holds is a
// strip of another unit's order a leftover — a deployment whose lines are
// stored under a legacy unit is left alone (same test as the board hygiene).
const HOSTS_SQL = `
    SELECT r.unit_id AS line_unit,
           SUM(COALESCE(o.prod_unit, o.unit_id) = r.unit_id) AS own,
           SUM(COALESCE(o.prod_unit, o.unit_id) <> r.unit_id) AS other
      FROM planning_events e
      JOIN planning_assignments a ON a.event_id = e.id
      JOIN planning_resources r ON r.id = a.resource_id
      JOIN planning_orders o ON o.id = e.planning_order_id
     WHERE e.event_status != 'cancelled'
     GROUP BY r.unit_id`;

/**
 * Strips standing on a line of a unit their order is no longer produced in,
 * each with `hasOutput`.
 * @param q        connection / pool
 * @param ids      only these events (null = every live strip)
 * @param erpSewn  async (strips, q) → Set of the ids whose rows show ERP
 *                 sewing output; asked only for strips that have started
 */
export async function findMovedStrips(q, { ids = null, erpSewn, today = boardToday() } = {}) {
    const list = ids ? [...new Set(ids.map(Number).filter(Boolean))] : null;
    if (list && !list.length) return [];
    const [rows] = await q.query(ON_LINE_SQL + (list ? ' AND e.id IN (?)' : ''), list ? [list] : []);
    let moved = (await withProjectionUnits(q, rows)).filter(r => movedOffLine({ rowUnit : r.row_unit, lineUnit : r.line_unit }));
    if (!moved.length) return [];
    const [hosts] = await q.query(HOSTS_SQL);
    const hosting = new Set(hosts.filter(h => Number(h.own) > Number(h.other)).map(h => Number(h.line_unit)));
    moved = [...new Map(moved.filter(r => hosting.has(Number(r.line_unit))).map(r => [Number(r.id), r])).values()];
    if (!moved.length) return [];
    const [made] = await q.query(
        'SELECT event_id, SUM(prod_qty) AS qty FROM day_production_update_plan WHERE event_id IN (?) GROUP BY event_id',
        [moved.map(r => Number(r.id))]);
    const madeOf = new Map(made.map(m => [Number(m.event_id), Number(m.qty) || 0]));
    moved = moved.map(r => ({ ...r, recorded : madeOf.get(Number(r.id)) || 0 }));

    // not started yet = nothing of it can be sewn; started = ask the ERP
    const ask = moved.filter(r => !hasRecordedOutput(r) && String(r.start_date).slice(0, 10) <= today);
    let sewn = new Set();
    if (ask.length) {
        try { sewn = await erpSewn(ask, q); }
        catch (e) {
            console.warn(`[unit-move] ERP output lookup failed — ${ask.length} started strip(s) left on their line: ${e.message}`);
            sewn = new Set(ask.map(r => Number(r.id)));
        }
    }
    return moved.map(r => ({ ...r, id : Number(r.id), hasOutput : hasRecordedOutput(r) || sewn.has(Number(r.id)) }));
}

/**
 * Put the moved strips that have no output on the Holding Row.
 * @param release  async (q, rowIds) — returns the planning rows no strip on a
 *                 line stands for any more to the pool
 * @returns the strips parked: [{ id, order, line, unit }]
 */
export async function parkMovedStrips(q, { ids = null, erpSewn, release, tag = 'sync', today } = {}) {
    const parked = [];
    for (const s of await findMovedStrips(q, { ids, erpSewn, today })) {
        if (s.hasOutput) continue;
        // only off the line it was judged on: a Save that moved it meanwhile wins
        const [del] = await q.query('DELETE FROM planning_assignments WHERE event_id = ? AND resource_id = ?', [s.id, s.resource_id]);
        if (!del.affectedRows) continue;
        const unit = Number(s.row_unit);
        await q.query(
            `UPDATE planning_events SET notes = COALESCE(?, notes), manually_scheduled = 0, event_status = 'draft', updated_at = NOW() WHERE id = ?`,
            [parkedNotes(s.notes, { unit, line : s.line }), s.id]);
        await q.query(
            `INSERT INTO planning_change_logs (project_id, event_id, action_type, old_data, reason, changed_by, changed_at)
             VALUES (?, ?, 'update', ?, ?, 1, NOW())`,
            [s.project_id, s.id,
                JSON.stringify({ line : s.line, resource_id : s.resource_id, start_date : s.start_date, end_date : s.end_date, planned_quantity : s.planned_quantity }),
                `moved to the Holding Row (${tag}): order moved to ${UNIT_SHORT[unit]} in the ERP, was on ${s.line}`]);
        await release(q, stripRowIds(s));
        parked.push({ id : s.id, order : s.order_code || s.event_code, line : s.line, unit : UNIT_SHORT[unit] });
    }
    if (parked.length) {
        console.log(`[unit-move] ${tag}: ${parked.length} strip(s) put on the Holding Row — `
            + parked.map(p => `${p.id} ${p.order} off ${p.line} (now ${p.unit})`).join('; '));
    }
    return parked;
}

/**
 * parkMovedStrips, all or nothing: a half-parked strip (line gone, notes and
 * pool untouched) must never be committed. A pool gets its own transaction; a
 * connection is taken to be inside the caller's, and gets a savepoint.
 */
export async function parkMovedStripsAtomic(q, options) {
    const own = typeof q.getConnection === 'function';
    const conn = own ? await q.getConnection() : q;
    try {
        await conn.query(own ? 'START TRANSACTION' : 'SAVEPOINT unit_move');
        const parked = await parkMovedStrips(conn, options);
        await conn.query(own ? 'COMMIT' : 'RELEASE SAVEPOINT unit_move');
        return parked;
    }
    catch (e) {
        try { await conn.query(own ? 'ROLLBACK' : 'ROLLBACK TO SAVEPOINT unit_move'); }
        catch { /* connection gone: nothing was committed */ }
        throw e;
    }
    finally { if (own) conn.release(); }
}
