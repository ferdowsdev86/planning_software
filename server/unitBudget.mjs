import { allocationIndex, allocationConflicts, orderKey } from '../src/unitAllocation.mjs';
import { barBoardUnit } from './barUnit.mjs';

// Run on the same transaction as scheduler-sync. One assignment per event
// in this read even when a legacy event has multiple assignment records.
export async function projectPlan(conn, project, savedCode) {
    const [rows] = await conn.query(
        `SELECT e.id, e.planned_quantity, o.order_code,
                IF(o.order_code IS NULL,e.event_code,NULL) AS event_code,
                IF(o.order_code IS NULL,e.event_name,NULL) AS event_name,
                IF(o.order_code IS NULL,e.notes,NULL) AS notes,
                JSON_EXTRACT(IF(JSON_VALID(e.notes),e.notes,'{}'),'$.unit') AS notes_unit,
                COALESCE(o.prod_unit,o.unit_id) AS row_unit,
                (SELECT r.unit_id FROM planning_assignments a JOIN planning_resources r ON r.id=a.resource_id
                  WHERE a.event_id=e.id ORDER BY a.resource_id LIMIT 1) AS line_unit,
                EXISTS(SELECT 1 FROM day_production_update_plan d WHERE d.event_id=e.id AND d.prod_qty>0) AS sewn
           FROM planning_events e LEFT JOIN planning_orders o ON o.id=e.planning_order_id
          WHERE e.project_id=? AND e.production_stage='sewing' AND e.event_status!='cancelled'`, [project]);
    const totals = new Map();
    for (const e of rows) {
        const proj = /^ev-proj:/i.test(e.event_code) ? e.event_code.slice(8).replace(/-\d{1,2}$/, '') : '';
        const code = orderKey(e.order_code || proj || savedCode(e));
        const unit = barBoardUnit({ rowUnit : e.row_unit, lineUnit : e.line_unit, notesUnit : e.notes_unit, sewn : !!Number(e.sewn) });
        if (!code || !unit) continue;
        const key = unit + '/' + code;
        totals.set(key, (totals.get(key) || 0) + Number(e.planned_quantity));
    }
    return totals;
}

export async function checkUnitBudget(conn, before, after, osDb, units) {
    const grows = [...after].filter(([k,q]) => q > (before.get(k) || 0)).map(([k]) => k.slice(k.indexOf('/')+1));
    if (!grows.length) return [];
    // Pull siblings too, including other GSL allocations on this same unit.
    const [rows] = await conn.query(
        `SELECT os_order_code,mr_order_code,os_unit_id,order_qty FROM \`${osDb}\`.os_orders
          WHERE status=1 AND (mr_order_code IN (?) OR mr_order_code IN
          (SELECT mr_order_code FROM \`${osDb}\`.os_orders WHERE status=1 AND os_order_code IN (?)))`,
        [grows,grows]);
    return allocationConflicts(allocationIndex(rows, units), before, after);
}
