// ---------------------------------------------------------------------------
// MBM ERP Production Planning API (document section 6, minimal subset)
// Serves scheduler-data / scheduler-sync / unplanned-orders from MySQL
// ---------------------------------------------------------------------------
import { storeMaterial } from './storeMaterial.mjs';
import 'dotenv/config';
import { mountHighLevel } from './highLevel.mjs';
import crypto from 'node:crypto';
import express from 'express';
import compression from 'compression';
import cors from 'cors';
import mysql from 'mysql2/promise';
import { groupAndSplit, deliveryStatus, firstGroupDelivery } from './groupingService.mjs';
import { reconcileSewingOutput, sewKeyOfRow, sewingOutputSql, boardToday } from './sewingOutput.mjs';
import { sewingActualsSql, normalizeActualRows } from './sewingActuals.mjs';
import { buildBarHistory } from './barHistory.mjs';
import { orderFieldChanges, stripChanges, pcdStripNotes } from './orderFieldLog.mjs';
import { resolveEffectivePcd, projectedEligibility } from './pcdService.mjs';
import { simulateAllocation, pickCurve } from './planAllocation.mjs';
import { buildCalendar, simulateBar, prevRunKey } from './prodDayBars.mjs';
import { goneOrders, GONE_REASON } from './goneOrderRule.mjs';
import { incompleteGroups, heldOrders, restoreOrders } from './groupQtyRule.mjs';
import { barBoardUnit, anchorUnit, rowFitsStrip, offBoardStrips, isBoardUnit, movedOffLine, OFF_BOARD_REASON } from './barUnit.mjs';
import { findMovedStrips, parkMovedStrips, parkMovedStripsAtomic, stripRowIds, hasRecordedOutput } from './unitMove.mjs';
import { lockBeat } from './boardLockRule.mjs';
import { MR_BOARD_UNITS, mrSourceOkSql, mrSourceOkRow, LIST_ORDER_TYPES, listTypeOk, listTypeOkSql, listTypePoolSql, sqlNotIn, pickSourceWinners, osPoColorQtySql, osColorKeySql } from './orderSources.mjs';
import { osPlannedByPo, takeFromMrRows } from './osTwin.mjs';
import { listCeilingOf, isGslCode } from './listCeiling.mjs';
import { scopeToList } from './osListScope.mjs';
import { orderCeilings, topUpGap } from './orderCeiling.mjs';
import { STRIP_DONE_KEY, STRIP_DONE_REASON, STRIP_DONE_SQL, stripDoneNotes, finishedStripRows, groupRowsDone } from './stripDone.mjs';
import { idListOf, groupHeldRows, ordersCarriedInFull } from './parkedGroupCover.mjs';
import { allocationIndex, orderKey } from '../src/unitAllocation.mjs';
import { projectPlan, checkUnitBudget } from './unitBudget.mjs';
import { CLIENT_RULES, saveAllowed, OLD_CLIENT_ERROR } from '../src/clientRules.mjs';
import { positionChanged, overlapObstacle, overlapMessage } from './overlapRule.mjs';

const {
    DB_HOST = '10.135.50.27',
    DB_PORT = '3336',
    DB_USER = 'dbadmin',
    DB_PASS = '',
    DB_NAME = 'fastreact',
    PORT    = 4000
} = process.env;

// the oldest frontend rules version whose Saves are written (0 = no check)
const MIN_CLIENT_RULES = process.env.MIN_CLIENT_RULES != null && process.env.MIN_CLIENT_RULES !== '' ? Number(process.env.MIN_CLIENT_RULES) || 0 : CLIENT_RULES;

const pool = mysql.createPool({
    host            : DB_HOST,
    port            : Number(DB_PORT),
    user            : DB_USER,
    password        : DB_PASS,
    database        : DB_NAME,
    ssl             : false,
    waitForConnections : true,
    // Several planners load 400-bar boards while the 15-min ERP sync holds
    // connections — 5 was exhausted and made /health (and saves) queue
    connectionLimit : 20,
    dateStrings     : true,
    enableKeepAlive : true,
    keepAliveInitialDelay : 10000,
    // a DB that cannot be reached (VPN / LAN down) answers in seconds, not
    // after the OS's long TCP timeout — the breaker below takes over
    connectTimeout  : 6000
});
// Every connection of THIS API announces itself to the DB guard (see
// installDbGuard): the triggers let a bar be cancelled / a row be deleted only
// on a session that set @mbm_api. A legacy API instance, a stray script or a
// DB client without it is refused by the database itself.
pool.on('connection', conn => { try { conn.query('SET @mbm_api = 1'); } catch { /* guard off */ } });

// --------------------------------------------------------------------------
// DB GUARD (planner rule, 2026-11-18): "a bar saved on the board is removed
// or hidden by nobody but the planner (unplan) or production (complete) — any
// old or new sync that does it must be stopped." A second API instance with
// old code (outside AWS) kept cancelling CEIL's GSL / SMS bars 7-8 minutes
// after every Save and deleting the OS confirm rows it did not know. The DB
// now refuses, for any session without @mbm_api: cancelling a planning
// event, deleting a planning event / assignment, deleting a planning_orders
// row. Installed at start-up (idempotent); MBM_DB_GUARD=0 skips it.
// --------------------------------------------------------------------------
const DB_GUARD = process.env.MBM_DB_GUARD !== '0';
const DB_GUARD_SQL = [
    `CREATE OR REPLACE TRIGGER mbm_guard_event_cancel BEFORE UPDATE ON planning_events FOR EACH ROW
     BEGIN
       IF NEW.event_status = 'cancelled' AND (OLD.event_status IS NULL OR OLD.event_status <> 'cancelled') AND @mbm_api IS NULL THEN
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'MbmPlan guard: a saved bar is cancelled only through the MbmPlan API (SET @mbm_api = 1 for admin work)';
       END IF;
     END`,
    `CREATE OR REPLACE TRIGGER mbm_guard_event_delete BEFORE DELETE ON planning_events FOR EACH ROW
     BEGIN
       IF @mbm_api IS NULL THEN
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'MbmPlan guard: planning events are deleted only through the MbmPlan API (SET @mbm_api = 1 for admin work)';
       END IF;
     END`,
    `CREATE OR REPLACE TRIGGER mbm_guard_assign_delete BEFORE DELETE ON planning_assignments FOR EACH ROW
     BEGIN
       IF @mbm_api IS NULL THEN
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'MbmPlan guard: planning assignments are deleted only through the MbmPlan API (SET @mbm_api = 1 for admin work)';
       END IF;
     END`,
    `CREATE OR REPLACE TRIGGER mbm_guard_order_delete BEFORE DELETE ON planning_orders FOR EACH ROW
     BEGIN
       IF @mbm_api IS NULL THEN
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'MbmPlan guard: planning order rows (ERP mirror, os-c rows included) are never deleted by another process (SET @mbm_api = 1 for admin work)';
       END IF;
     END`,
    // 2026-12-20 (planner: "stop every automatic production update — a strip
    // gets shorter only when production is updated by hand"): an API instance
    // with code older than the guard still ran the 18:00 / 23:30 production
    // sync on the live table (AQL rows, last 19/12 23:36). Production rows are
    // written, changed and removed only by a session of THIS API — the
    // planner's Daily production update, the strip dialog, "Sync ERP now".
    ...['INSERT', 'UPDATE', 'DELETE'].map(op =>
    `CREATE OR REPLACE TRIGGER mbm_guard_prod_${op.toLowerCase()} BEFORE ${op} ON day_production_update_plan FOR EACH ROW
     BEGIN
       IF @mbm_api IS NULL THEN
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'MbmPlan guard: production rows are written only through the MbmPlan API - no automatic production sync (SET @mbm_api = 1 for admin work)';
       END IF;
     END`)
];
async function installDbGuard() {
    if (!DB_GUARD) { console.log('[db-guard] off (MBM_DB_GUARD=0)'); return false; }
    try {
        for (const sql of DB_GUARD_SQL) await pool.query(sql);
        const [rows] = await pool.query(
            `SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME LIKE 'mbm_guard_%'`);
        console.log(`[db-guard] ${rows.length} trigger(s) in place on ${DB_NAME}: cancels / deletes of plan rows and every write of production rows are refused for sessions without @mbm_api`);
        return true;
    }
    catch (e) {
        console.error(`[db-guard] could not install the triggers (${e.message}) — a DBA with the TRIGGER / SUPER privilege can run them by hand:\n${DB_GUARD_SQL.join(';\n')}`);
        return false;
    }
}

// --------------------------------------------------------------------------
// DB-unreachable breaker for the per-hover endpoints (bar tooltip ERP detail,
// PO summary, strip notes): once a connection attempt fails with a network
// error, those endpoints answer 503 at once for DB_DOWN_MS instead of each
// hover waiting on its own timeout and flooding the log with 500s.
// --------------------------------------------------------------------------
const DB_NET_ERRORS = new Set(['ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'PROTOCOL_CONNECTION_LOST', 'ECONNRESET']);
const DB_DOWN_MS = 30000;
let dbDownUntil = 0;
const dbOffline = () => Date.now() < dbDownUntil;
function dbFail(res, e) {
    if (DB_NET_ERRORS.has(e?.code)) {
        if (!dbOffline()) console.warn(`[db] unreachable (${e.code}) — per-hover endpoints answer 503 for ${DB_DOWN_MS / 1000}s`);
        dbDownUntil = Date.now() + DB_DOWN_MS;
        return res.status(503).json({ success : false, offline : true, error : `database unreachable (${e.code})` });
    }
    return res.status(500).json({ success : false, error : e.message });
}
const dbOfflineReply = res => res.status(503).json({ success : false, offline : true, error : 'database unreachable' });

const app = express();
app.use(cors());
// gzip every JSON answer above 1 KB: a 5 MB board load travels as ~0.5 MB
app.use(compression({ threshold : 1024 }));
// text/plain included: sendBeacon() payloads (board-lock release / session
// end on tab close) must be CORS-simple — a JSON content-type would need a
// preflight, which beacons cannot do, and the release would silently fail
app.use(express.json({ limit : '20mb', type : ['application/json', 'text/plain'] }));   // a High Level scenario save (thousands of bars with their day spreads) passes 2 MB

const BASE = '/api/v1/planning';

// ERP hr_unit_id -> display name (extend as more units are onboarded)
const UNIT_NAMES = {
    1 : 'MBM',
    2 : 'CEIL',
    3 : 'AQL',
    4 : 'Cutting',
    5 : 'Finishing'
};
const unitLabel = id => UNIT_NAMES[Number(id)] || (id ? `Unit ${id}` : '—');

// Simple in-memory revision counter per project (document: revision conflict check)
const revisions = new Map();
const bumpRev = id => {
    const r = (revisions.get(id) || 1) + 1;
    revisions.set(id, r);
    return r;
};

// Liveness only — never waits on the DB pool (a queued SELECT 1 behind a
// busy sync used to make the app think the DB was down and refuse to save)
app.get(`${BASE}/health`, (req, res) => {
    res.json({ success : true, db : `${DB_HOST}/${DB_NAME}`, uptime : Math.round(process.uptime()), busy : syncRunning });
});

// The process must survive a dropped DB connection / a stray rejected
// promise (pm2 would restart it, but every request in flight — a Save —
// would fail meanwhile)
process.on('unhandledRejection', e => console.error('[unhandledRejection]', e?.message || e));
process.on('uncaughtException',  e => console.error('[uncaughtException]',  e?.message || e));

// --------------------------------------------------------------------------
// Scheduler load API (document 6)
// --------------------------------------------------------------------------
// Board events with their order / projection row (scheduler-data)
const EVENT_SQL_HEAD = `
            SELECT e.id, e.planning_order_id, e.event_code, e.event_name, e.production_stage, e.start_date, e.end_date,
                    e.duration, e.duration_unit, e.planned_quantity, e.percent_done,
                    e.manually_scheduled, e.event_status, e.notes,
                    COALESCE(o.buyer_name, p.buyer_name) AS buyer_name, COALESCE(o.style_no, p.style_no) AS style_no,
                    o.po_number, COALESCE(o.order_code, p.order_code) AS order_code,
                    COALESCE(o.order_quantity, CASE WHEN p.erp_po_id LIKE 'proj-%' THEN p.order_quantity END) AS order_quantity,
                    COALESCE(o.smv, p.smv) AS smv,
                    COALESCE(o.product_category, p.product_category) AS product_category, COALESCE(o.pcd, p.pcd) AS pcd,
                    COALESCE(o.shipment_date, p.shipment_date) AS shipment_date, o.material_ready_date, o.priority,
                    COALESCE(o.unit_id, p.unit_id) AS order_unit_id, COALESCE(o.color, p.color) AS color,
                    COALESCE(o.prod_unit, o.unit_id) AS order_prod_unit, COALESCE(p.prod_unit, p.unit_id) AS proj_prod_unit,
                    /* the whole order (every confirm PO / colour) behind a colour piece */
                    (SELECT SUM(x.order_quantity) FROM planning_orders x
                      WHERE x.order_code = COALESCE(o.order_code, p.order_code)
                        AND (x.erp_po_id IS NULL OR x.erp_po_id NOT LIKE 'proj-%')) AS order_total_qty,
                    /* production that already existed when this bar was last
                       saved: a saved start is the production-CUT start, so
                       that quantity must not be cut off again on load (used
                       when the bar's notes carry no explicit madeBase) */
                    (SELECT COALESCE(SUM(d.prod_qty), 0) FROM day_production_update_plan d
                      WHERE d.event_id = e.id AND d.created_at <= e.updated_at) AS made_at_save
             FROM planning_events e
             LEFT JOIN planning_orders o ON o.id = e.planning_order_id
             /* saved projection bars (ev-proj:<code>[-n]) carry no order link —
                SMV / qty / product / ship date come from the projection row, or
                from a confirm PO row of the same order when ERP never synced a
                projection row (order qty only from a projection row) */
             LEFT JOIN planning_orders p ON e.planning_order_id IS NULL
                  AND e.event_code LIKE 'ev-proj:%'
                  AND p.id = (SELECT x.id FROM planning_orders x
                              WHERE x.order_code = REGEXP_REPLACE(SUBSTRING(e.event_code, 9), '-[0-9]{1,2}$', '')
                              ORDER BY (x.erp_po_id LIKE 'proj-%') DESC, x.id LIMIT 1)`;

// The order code a bar carries in ITSELF when its order row is gone: the OS
// identity snapshot its Save wrote (notes.os.code), else the "Buyer | CODE"
// it was named with — the ERP labels (twin / style) still resolve for it
function savedOrderCodeOf(e) {
    let n = null;
    try { n = JSON.parse(e.notes || '{}') || {}; } catch { n = null; }
    if (n && n.os && n.os.code) return String(n.os.code);
    const nm = String(e.event_name || '');
    if (nm.includes('|')) {
        const tail = nm.split('|').pop().trim().split(/\s+/)[0];
        if (/^[A-Za-z0-9]+-\d{3,}$/.test(tail) || /^\d{2}[A-Z0-9]{4,}$/.test(tail)) return tail;
    }
    return null;
}

// ERP style masters per order code — garment type (Chino, 5 Pocket, Shorts
// Cargo…) and product type (Pant, Shorts…): the board's Item mode labels its
// bars with the garment type. One grouped query for the codes on the board.
async function erpOrderInfo(codes) {
    const list = [...new Set((codes || []).map(c => String(c || '').trim()).filter(Boolean))];
    const out = {};
    if (!list.length) return out;
    try {
        const ph = list.map(() => '?').join(',');
        // + the order's CM (mr_order_bom_other_costing.cm, one row per order;
        //   text in the ERP — ".95", "1.5000") and whether the style has a
        //   wash (mr_stl_wash_type rows, or a wash booking on the order) —
        //   the Orders list's CM / Wash columns (planner, 2026-11-22)
        const [rows] = await pool.query(
            `SELECT oe.order_code, MAX(gt.gmt_name) AS gmt, MAX(pt.prd_type_name) AS ptype,
                    MAX(c.cm) AS cm,
                    MAX(CASE WHEN w.n > 0 OR oe.wash_booking > 0 THEN 1 ELSE 0 END) AS wash,
                    MAX(se.se_name) AS season
               FROM \`${ERP_DB}\`.mr_order_entry oe
               JOIN \`${ERP_DB}\`.mr_style s ON s.stl_id = oe.mr_style_stl_id
               LEFT JOIN \`${ERP_DB}\`.mr_season se ON se.se_id = oe.mr_season_se_id
               LEFT JOIN \`${ERP_DB}\`.mr_garment_type gt ON gt.gmt_id = s.gmt_id
               LEFT JOIN \`${ERP_DB}\`.mr_product_type pt ON pt.prd_type_id = s.prd_type_id
               LEFT JOIN (SELECT mr_order_entry_order_id AS oid, MAX(cm) AS cm
                            FROM \`${ERP_DB}\`.mr_order_bom_other_costing GROUP BY mr_order_entry_order_id) c ON c.oid = oe.order_id
               LEFT JOIN (SELECT mr_style_stl_id AS sid, COUNT(*) AS n
                            FROM \`${ERP_DB}\`.mr_stl_wash_type GROUP BY mr_style_stl_id) w ON w.sid = s.stl_id
              WHERE oe.order_code IN (${ph})
              GROUP BY oe.order_code`, list);
        const cmNum = v => { const n = parseFloat(String(v ?? '').replace(/[^0-9.]/g, '')); return Number.isFinite(n) && n > 0 ? n : null; };
        for (const r of rows) out[r.order_code] = { gmt : r.gmt || null, ptype : r.ptype || null, cm : cmNum(r.cm), wash : r.wash == null ? null : Number(r.wash) === 1,
            // the order's season (mr_season.se_name: "H127", "Spring") — the Day Plan report's Season column
            season : String(r.season || '').trim() || null };
        // an OS order (GSL-…): the MBM order it is a part of and that order's
        // ORIGINAL buyer — the list, the tooltip and Find show both numbers
        // and both buyers ("GSL-251176 / 26SPJCP098", "GREAT SYNERGY / JCP")
        // …the ERP style behind the OS style name (GSLB-44-635 → 398448) and
        // the OS side itself (style, buyer, qty, delivery, PCD, unit): the
        // board shows every GSL bar as "MBM order + ERP style" and the tooltip
        // the GSL side; the bar's Save snapshots it (notes.os). An MBM code
        // in the list gets its OS orders too (osOrders) — a bar anchored to
        // the twin's own row still shows the GSL card.
        const [os] = await pool.query(
            `SELECT o.os_order_code, o.mr_order_code, b.b_name AS mr_buyer,
                    MAX(gt.gmt_name) AS gmt, MAX(pt.prd_type_name) AS ptype,
                    MAX(COALESCE(NULLIF(s.stl_no, ''), o.mr_style)) AS twin_style,
                    MAX(o.style) AS os_style, MAX(ob.b_name) AS os_buyer, MAX(o.order_qty) AS os_qty,
                    MAX(o.odd) AS os_odd, MAX(CASE WHEN o.pcd >= '2020-01-01' THEN o.pcd END) AS os_pcd,
                    MAX(o.product_type) AS os_ptype, MAX(o.os_unit_id) AS os_unit,
                    MAX(CASE WHEN o.approved_cm > 0 THEN o.approved_cm ELSE o.cm END) AS os_cm,
                    MAX(CASE WHEN w.n > 0 OR oe.wash_booking > 0 THEN 1 WHEN oe.order_id IS NULL THEN NULL ELSE 0 END) AS os_wash,
                    MAX(se.se_name) AS season
               FROM \`${OS_DB}\`.os_orders o
               LEFT JOIN \`${ERP_DB}\`.mr_order_entry oe ON oe.order_id = o.mr_order_id AND oe.order_code = o.mr_order_code
               LEFT JOIN \`${ERP_DB}\`.mr_buyer b ON b.b_id = oe.mr_buyer_b_id
               LEFT JOIN \`${ERP_DB}\`.mr_season se ON se.se_id = oe.mr_season_se_id
               LEFT JOIN \`${ERP_DB}\`.mr_buyer ob ON ob.b_id = o.buyer_id
               LEFT JOIN \`${ERP_DB}\`.mr_style s ON s.stl_id = oe.mr_style_stl_id
               LEFT JOIN \`${ERP_DB}\`.mr_garment_type gt ON gt.gmt_id = s.gmt_id
               LEFT JOIN \`${ERP_DB}\`.mr_product_type pt ON pt.prd_type_id = s.prd_type_id
               LEFT JOIN (SELECT mr_style_stl_id AS sid, COUNT(*) AS n
                            FROM \`${ERP_DB}\`.mr_stl_wash_type GROUP BY mr_style_stl_id) w ON w.sid = s.stl_id
              WHERE o.os_order_code IN (${ph}) OR o.mr_order_code IN (${ph})
              GROUP BY o.os_order_code, o.mr_order_code, b.b_name`, [...list, ...list]);
        const want = new Set(list);
        // DATE columns arrive as local-midnight Dates — format locally (an ISO
        // string would step back a day, the DB clock runs Dhaka time)
        const ymd = d => {
            if (!d) return null;
            const x = new Date(d);
            if (Number.isNaN(x.getTime())) return null;
            return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
        };
        for (const r of os) {
            const osSide = { code : r.os_order_code, unit : OS_UNIT_MAP[r.os_unit] ?? r.os_unit, style : r.os_style || null,
                buyer : r.os_buyer || null, qty : Number(r.os_qty) || 0, odd : ymd(r.os_odd), pcd : ymd(r.os_pcd), ptype : r.os_ptype || null };
            if (want.has(r.os_order_code)) {
                const cur = out[r.os_order_code] || {};
                // an OS order's CM is the OS side's own (approved first); its wash
                // comes from the MBM twin's style
                const osCm = Number(r.os_cm) > 0 ? Number(r.os_cm) : (cur.cm ?? null);
                out[r.os_order_code] = { gmt : cur.gmt || r.gmt || null, ptype : cur.ptype || r.ptype || null,
                    cm : osCm, wash : r.os_wash == null ? (cur.wash ?? null) : Number(r.os_wash) === 1,
                    // a GSL order wears its MBM order's season
                    season : cur.season || String(r.season || '').trim() || null,
                    twin : r.mr_order_code && r.mr_order_code !== r.os_order_code ? r.mr_order_code : null,
                    twinBuyer : r.mr_buyer || null, twinStyle : r.twin_style || null, os : osSide };
            }
            if (r.mr_order_code && r.mr_order_code !== r.os_order_code && want.has(r.mr_order_code)) {
                const cur = out[r.mr_order_code] || (out[r.mr_order_code] = { gmt : r.gmt || null, ptype : r.ptype || null });
                (cur.osOrders || (cur.osOrders = [])).push(osSide);
            }
        }
    }
    catch { /* ERP unreachable — the bar labels fall back to the planning data */ }
    return out;
}

// ERP buyer short names (mr_buyer.b_shortname: LEVI STRAUSS & CO → LEVIS,
// Nautica → NCA) — the Buyer colour mode writes them on the bars
let buyerShortCache = { at : 0, map : {} };
async function buyerShortNames() {
    if (Date.now() - buyerShortCache.at < 10 * 60 * 1000) return buyerShortCache.map;
    try {
        const [rows] = await pool.query(`SELECT b_name, b_shortname FROM \`${ERP_DB}\`.mr_buyer`);
        const map = {};
        for (const r of rows) {
            const n = String(r.b_name || '').trim(), s = String(r.b_shortname || '').trim();
            if (n && s) map[n.toUpperCase()] = s;
        }
        buyerShortCache = { at : Date.now(), map };
    }
    catch { /* keep the last map */ }
    return buyerShortCache.map;
}

// bars placed during a session (from the Orders list) ask for their ERP labels
app.get(`${BASE}/erp-order-info`, async (req, res) => {
    const codes = String(req.query.codes || '').split(',').slice(0, 1000);
    const [erpByOrder, buyerShort] = await Promise.all([erpOrderInfo(codes), buyerShortNames()]);
    res.json({ success : true, erpByOrder, buyerShort });
});

// Actual sewing output of planning rows (sewingOutput.mjs): the ERP's
// daily_productions (sewing, status out) aggregated per PO identity, then
// reconciled with the rows — Map(row id → { sewn, remaining, issue }).
// rows: [{ id, erp_po_id, order_quantity, prod_unit, unit_id, shipment_date }]
async function sewingOutputForRows(rows, q = pool) {
    const chunks = (list, n = 1500) => { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; };
    const keys  = rows.map(sewKeyOfRow);
    const ocIds = [...new Set(keys.filter(k => k.ocId).map(k => k.ocId))];
    const osColor = new Map();
    for (const part of chunks(ocIds)) {
        const [oc] = await q.query(`SELECT id, po_id, clr_id FROM \`${OS_DB}\`.os_order_color WHERE id IN (${part.map(() => '?').join(',')})`, part);
        for (const r of oc) osColor.set(Number(r.id), r);
    }
    const poIds = [...new Set([...keys.map(k => k.poId), ...[...osColor.values()].map(o => Number(o.po_id))].filter(v => Number(v) > 0))];
    const poMaster = new Map(), output = [];
    const PO_SQL = `SELECT po_id, clr_id, mr_order_entry_order_id AS order_id FROM \`${ERP_DB}\`.mr_purchase_order`;
    for (const part of chunks(poIds)) {
        const [pos] = await q.query(`${PO_SQL} WHERE po_id IN (${part.map(() => '?').join(',')})`, part);
        for (const r of pos) poMaster.set(Number(r.po_id), r);
    }
    // The whole LOT, whatever subset of rows the caller holds: the ERP books a
    // colour's output to whichever of its POs the bundle was cut under, so
    // what one PO has beyond its quantity belongs to the colour's other POs
    // (reconcileSewingOutput). A bar's group, the pool of one unit or a
    // tooltip sees only some of those rows — the other POs of the same ERP
    // orders and their planning rows are read here, so every caller gets the
    // same figure for a row (26H1LEV743 colour 0018: PO 1000668294 sits in
    // the pool with 222 pcs booked on 210 — its 12 belong to the bar's PO).
    const orderIds = [...new Set([...poMaster.values()].map(p => Number(p.order_id)).filter(v => v > 0))];
    for (const part of chunks(orderIds)) {
        const [pos] = await q.query(`${PO_SQL} WHERE mr_order_entry_order_id IN (${part.map(() => '?').join(',')})`, part);
        for (const r of pos) poMaster.set(Number(r.po_id), r);
    }
    const allPo = [...poMaster.keys()];
    const have  = new Set(rows.map(r => Number(r.id)));
    const lotRows = [];
    for (const part of chunks(allPo.map(String))) {
        const [sib] = await q.query(
            `SELECT id, erp_po_id, order_quantity, prod_unit, unit_id, shipment_date FROM planning_orders
              WHERE erp_po_id IN (${part.map(() => '?').join(',')}) AND planning_status != 'cancelled'`, part);
        for (const r of sib) { if (!have.has(Number(r.id))) { have.add(Number(r.id)); lotRows.push(r); } }
    }
    // up to YESTERDAY: the running day's output is never taken off the board
    // (sewingOutput.mjs — the production table and its reports hold today)
    const today = boardToday();
    for (const part of chunks(allPo)) {
        const [outRows] = await q.query(sewingOutputSql(ERP_DB, part.length, true), [...part, today]);
        output.push(...outRows);
    }
    return reconcileSewingOutput([...rows, ...lotRows], poMaster, osColor, output);
}

// The MBM rows' pieces that the GSL (OS) order's strips carry, on any board
// (osTwin.mjs): { byRow, byOrder } in ERP pieces; rows with sewing output are
// left alone
async function osTakenOfMrRows(rows) {
    const none = { byRow : new Map(), byOrder : new Map() };
    const codes = [...new Set(rows.filter(r => /^\d+$/.test(String(r.erp_po_id || ''))).map(r => String(r.order_code || '')).filter(Boolean))];
    if (!codes.length) return none;
    const [all] = await pool.query(`SELECT id, order_quantity, erp_po_id, po_number, prod_unit, unit_id, shipment_date, order_code FROM planning_orders
                                     WHERE order_code IN (?) AND erp_po_id REGEXP '^[0-9]+$' AND planning_status != 'cancelled'`, [codes]);
    if (!all.length) return none;
    const poIds = [...new Set(all.map(r => Number(r.erp_po_id)))];
    const [colours] = await pool.query(`SELECT id, po_id FROM \`${OS_DB}\`.os_order_color WHERE po_id IN (?)`, [poIds]);
    if (!colours.length) return none;
    const poOfColour = new Map(colours.map(c => [`os-c-${c.id}`, Number(c.po_id)]));
    const [osRows] = await pool.query(`SELECT id, erp_po_id, order_quantity FROM planning_orders WHERE erp_po_id IN (?)`, [[...poOfColour.keys()]]);
    if (!osRows.length) return none;
    const osRow = new Map(osRows.map(r => [Number(r.id), { po : poOfColour.get(String(r.erp_po_id)), qty : Number(r.order_quantity) || 0 }]));
    const [events] = await pool.query(`SELECT e.planning_order_id, e.notes FROM planning_events e
                                         JOIN planning_orders o ON o.id = e.planning_order_id
                                        WHERE o.erp_po_id LIKE 'os-c-%' AND e.production_stage = 'sewing' AND e.event_status <> 'cancelled'`);
    const bars = events.map(e => {
        let n = {};
        try { n = JSON.parse(e.notes || '{}') || {}; } catch { /* no notes */ }
        const ids = Array.isArray(n.idList) && n.idList.length ? n.idList : [e.planning_order_id];
        return { carried : Number(n.baseQty) || Number(n.orderQty) || 0, rows : [...new Set(ids.map(Number))].map(i => osRow.get(i)).filter(Boolean) };
    });
    const planned = osPlannedByPo(bars);
    const hit = all.filter(r => planned.has(Number(r.erp_po_id)));
    if (!hit.length) return none;
    const sew = await sewingOutputForRows(hit);
    return takeFromMrRows(hit.map(r => ({ id : Number(r.id), po : Number(r.erp_po_id), qty : Number(r.order_quantity) || 0, code : String(r.order_code),
        sewn : Number(sew.get(Number(r.id))?.sewn) || 0 })), planned);
}

// What the Orders list holds of every bar's order (listCeiling.mjs): sets
// e.list_qty / e.list_gsl, and e.os_dead on a bar that still holds rows of a
// GSL order gone from the OS system (such bars give first)
// boardUnit: the board's production unit — only the GSL orders OF THIS UNIT
// count as what its Orders list holds (planner, 2026-12-09, 26SPJCP128 on
// CEIL: the list showed 6,044 — GSL-251407, CUTTING EDGE — while the board
// held 9,339: a second GSL order of the same MBM order, GSL-251409 (3,023,
// Denim Processing Plant — a unit without a board), raised the ceiling and
// kept a 3,114-pc MBM strip on CEIL that stands for pieces this unit never
// sews; "whichever module the order is in, ERP or GSL, a board shows only its
// own production unit")
async function attachListCeiling(events, boardUnit = null) {
    const noteOf = e => { try { return JSON.parse(e.notes || '{}') || {}; } catch { return {}; } };
    const codeOf = e => String(e.order_code || (String(e.event_code || '').startsWith('ev-proj:') ? String(e.event_code).slice(8).replace(/-\d{1,2}$/, '') : '')).trim();
    const codes = [...new Set(events.map(codeOf).filter(Boolean))];
    if (!codes.length) return;
    const idsOf = e => { const n = noteOf(e); return [...new Set([e.planning_order_id, ...(Array.isArray(n.idList) ? n.idList : [])].map(Number).filter(i => i > 0))]; };
    const allIds = [...new Set(events.flatMap(idsOf))];
    const [osAll] = await pool.query(`SELECT os_order_code, mr_order_code, order_qty, os_unit_id FROM \`${OS_DB}\`.os_orders
                                        WHERE status = 1 AND (os_order_code IN (?) OR mr_order_code IN (?) OR mr_order_code IN
                                          (SELECT mr_order_code FROM \`${OS_DB}\`.os_orders WHERE status=1 AND os_order_code IN (?)))`, [codes, codes, codes]);
    // an empty OS table (a re-load in progress) must not read as "all deleted"
    const [[any]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${OS_DB}\`.os_orders WHERE status = 1`);
    if (!Number(any.n)) return;
    const allocations = allocationIndex(osAll, OS_UNIT_MAP);
    const unitOfOs = o => OS_UNIT_MAP[Number(o.os_unit_id)] ?? null;
    const osList = boardUnit ? osAll.filter(o => unitOfOs(o) === Number(boardUnit)) : osAll;
    // MBM orders whose active GSL orders are ALL of another unit: this board's list holds none of them
    const elsewhere = new Set();
    if (boardUnit) {
        const here = new Set(osList.map(o => String(o.mr_order_code || '')));
        for (const o of osAll) { const m = String(o.mr_order_code || ''); if (m && !here.has(m)) elsewhere.add(m); }
    }
    const osOrders = new Map(osList.map(o => [String(o.os_order_code), { mr : String(o.mr_order_code || ''), qty : Number(o.order_qty) || 0 }]));
    const [mrList] = await pool.query(`SELECT order_code, MAX(os_status) AS os_status FROM \`${ERP_DB}\`.mr_order_entry WHERE order_code IN (?) GROUP BY order_code`, [codes]);
    const mrStatus = new Map(mrList.map(m => [String(m.order_code), Number(m.os_status) || 0]));
    // rows of deleted GSL orders the bars still hold
    const [osRows] = allIds.length
        ? await pool.query(`SELECT id, order_code FROM planning_orders WHERE id IN (?) AND erp_po_id LIKE 'os-c-%'`, [allIds])
        : [[]];
    const rowCodes = [...new Set(osRows.map(r => String(r.order_code)).filter(isGslCode))];
    const [aliveList] = rowCodes.length
        ? await pool.query(`SELECT os_order_code FROM \`${OS_DB}\`.os_orders WHERE status = 1 AND os_order_code IN (?)`, [rowCodes])
        : [[]];
    const alive = new Set(aliveList.map(o => String(o.os_order_code)));
    const deadRows = new Set(osRows.filter(r => isGslCode(r.order_code) && !alive.has(String(r.order_code))).map(r => Number(r.id)));
    const returnedCodes = [...new Set(events.filter(e => !isGslCode(codeOf(e)) && idsOf(e).some(i => deadRows.has(i))).map(codeOf).filter(Boolean))];
    const [mrQty] = returnedCodes.length
        ? await pool.query(`SELECT order_code, SUM(order_quantity) AS qty FROM planning_orders
                             WHERE order_code IN (?) AND erp_po_id REGEXP '^[0-9]+$' AND planning_status != 'cancelled' GROUP BY order_code`, [returnedCodes])
        : [[]];
    const returned = new Map(mrQty.map(r => [String(r.order_code), Number(r.qty) || 0]));
    // ERP pieces standing on the strips of the MBM orders' GSL orders, any board
    const twinCodes = [...new Set([...osOrders].filter(([, o]) => codes.includes(o.mr)).map(([g]) => g))];
    const carried = new Map();
    if (twinCodes.length) {
        const [bars] = await pool.query(`SELECT o.order_code, e.notes, e.planned_quantity FROM planning_events e
                                           JOIN planning_orders o ON o.id = e.planning_order_id
                                          WHERE o.order_code IN (?) AND e.production_stage = 'sewing' AND e.event_status <> 'cancelled'`, [twinCodes]);
        for (const b of bars) {
            const n = noteOf(b);
            const q = Number(n.baseQty) || Number(n.orderQty) || (Number(b.planned_quantity) || 0) / 1.03;
            carried.set(String(b.order_code), (carried.get(String(b.order_code)) || 0) + q);
        }
    }
    const memo = new Map();
    for (const e of events) {
        const code = codeOf(e);
        if (!code) continue;
        if (!memo.has(code)) memo.set(code, listCeilingOf(code, { osOrders, mrStatus, carried, returned, elsewhere }));
        const cap = memo.get(code);
        const key = orderKey(code);
        const allocation = allocations.parents.get(Number(boardUnit) + '/' + key) || allocations.children.get(key)?.group;
        if (allocation && allocation.unit === Number(boardUnit)) {
            e.unit_allocation = allocation;
        }
        if (cap) { e.list_qty = Math.round(cap.qty); e.list_gsl = Math.round(cap.gsl); }
        if (idsOf(e).some(i => deadRows.has(i))) e.os_dead = true;
    }
}

// The ERP order quantity behind every bar (orderCeiling.mjs): e.order_qty_now
// (the Orders list's Order Qty), e.rows_dead on a bar that stands only on rows
// whose PO left the ERP, e.order_else = plan pieces of the order on living
// strips of the other boards, and `dead` on the dead rows of e.group_row_qty.
// A row is dead the way the hygiene reads it: cancelled, or no longer
// refreshed by the sync (synced_at an hour behind the newest).
async function attachOrderCeiling(staying, events) {
    const noteOf = e => { try { return JSON.parse(e.notes || '{}') || {}; } catch { return {}; } };
    const codeOf = e => String(e.order_code || (String(e.event_code || '').startsWith('ev-proj:') ? String(e.event_code).slice(8).replace(/-\d{1,2}$/, '') : '')).trim();
    const rowsOf = e => { const n = noteOf(e); return [...new Set([e.planning_order_id, ...(Array.isArray(n.idList) ? n.idList : [])].map(Number).filter(i => i > 0))]; };
    const codes = [...new Set(staying.map(codeOf).filter(c => c && !isGslCode(c)))];
    if (!codes.length) return;
    const [hdr] = await pool.query(`SELECT order_code, MAX(order_qty) AS q FROM \`${ERP_DB}\`.mr_order_entry WHERE order_code IN (?) GROUP BY order_code`, [codes]);
    const orderQty = new Map(hdr.filter(h => Number(h.q) > 0).map(h => [String(h.order_code), Number(h.q)]));
    if (!orderQty.size) return;
    const [all] = await pool.query(
        `SELECT e.id, e.planning_order_id, e.notes, e.planned_quantity, o.order_code, COALESCE(o.prod_unit, o.unit_id) AS pu
           FROM planning_events e JOIN planning_orders o ON o.id = e.planning_order_id
          WHERE o.order_code IN (?) AND e.production_stage = 'sewing' AND e.event_status NOT IN ('cancelled', 'completed')`, [[...orderQty.keys()]]);
    const hereIds = new Set(staying.map(e => Number(e.id)));
    const mineIds = new Set(events.map(e => Number(e.id)));
    const strips = all.map(e => ({ id : Number(e.id), code : String(e.order_code), rows : rowsOf(e), qty : Number(e.planned_quantity) || 0,
        here : hereIds.has(Number(e.id)), board : !mineIds.has(Number(e.id)) && isBoardUnit(e.pu) }));
    const known = new Set(strips.map(s => s.id));
    for (const e of staying) {
        if (!known.has(Number(e.id))) strips.push({ id : Number(e.id), code : codeOf(e), rows : rowsOf(e), qty : Number(e.planned_quantity) || 0, here : true, board : true });
    }
    const rowIds = [...new Set(strips.flatMap(s => s.rows))];
    const [deadRows] = rowIds.length
        ? await pool.query(
            `SELECT id FROM planning_orders
              WHERE id IN (?) AND erp_po_id REGEXP '^[0-9]+$'
                AND (planning_status = 'cancelled'
                     OR (synced_at IS NOT NULL AND synced_at < (SELECT MAX(x.synced_at) FROM planning_orders x) - INTERVAL 1 HOUR))`, [rowIds])
        : [[]];
    const dead = new Set(deadRows.map(r => Number(r.id)));
    // ERP postings are an independent order-level control total. Do not
    // add them to board entries or spread them across overlapping PO lists.
    const posted = new Map();
    try {
        const [totals] = await pool.query(
            `SELECT h.order_code, COALESCE(SUM(d.prod_qty),0) AS sewn
               FROM \`${ERP_DB}\`.mr_order_entry h
               LEFT JOIN \`${ERP_DB}\`.daily_productions d ON d.order_id=h.order_id
                AND d.mr_operation_type_id=2 AND d.status='out' AND d.prod_date < ?
              WHERE h.order_code IN (?) GROUP BY h.order_code`, [boardToday(), codes]);
        for (const row of totals) posted.set(row.order_code, Number(row.sewn));
    } catch (err) { console.warn('[board] ERP output total unavailable', err.code); }
    const caps = orderCeilings({ strips, orderQty, dead });
    for (const e of staying) {
        const c = caps.get(Number(e.id));
        if (!c) continue;
        e.order_qty_now = c.orderQty;
        e.erp_output = posted.get(codeOf(e));
        e.order_else    = c.elsewhere;
        if (c.dead) e.rows_dead = true;
        if (Array.isArray(e.group_row_qty) && dead.size) e.group_row_qty = e.group_row_qty.map(r => (dead.has(Number(r.id)) ? { ...r, dead : 1 } : r));
    }
}

// A confirm bar stands for PO rows (its anchor row, or the rows of its colour
// group in notes.idList); several bars — the pieces of a split order — share
// one anchor. Every bar gets the quantity those rows hold NOW (group_qty, ERP
// qty) and the plan quantity of pieces that left the board with production on
// record (group_done: finished strips). The board uses them when it re-plans:
// the pieces must add up to the rows' quantity — a piece that was lost on the
// way (cancelled without any production) is planned again, a finished strip
// is not.
async function attachGroupTotals(events) {
    const noteOf = e => { try { return JSON.parse(e.notes || '{}') || {}; } catch { return {}; } };
    const byAnchor = new Map();   // anchor planning_orders.id → Set of the row ids its bars stand for
    for (const e of events) {
        const a = Number(e.planning_order_id);
        if (!a) continue;
        if (!byAnchor.has(a)) byAnchor.set(a, new Set([a]));
        const n = noteOf(e);
        if (Array.isArray(n.idList)) for (const i of n.idList) { if (Number(i) > 0) byAnchor.get(a).add(Number(i)); }
    }
    if (!byAnchor.size) return;
    const all = [...new Set([...byAnchor.values()].flatMap(x => [...x]))];
    const ph = all.map(() => '?').join(',');
    const [[rows], [gone]] = await Promise.all([
        pool.query(`SELECT id, order_quantity, erp_po_id, po_number, prod_unit, unit_id, shipment_date, order_code, color FROM planning_orders
                     WHERE id IN (${ph}) AND (erp_po_id IS NULL OR erp_po_id NOT LIKE 'proj-%')
                       AND planning_status != 'cancelled'`, all),
        /* …and a strip the planner marked complete counts whatever was entered on it */
        pool.query(`SELECT e.planning_order_id, MAX(e.planned_quantity) AS planned_quantity, COALESCE(SUM(d.prod_qty), 0) AS made
                      FROM planning_events e
                      LEFT JOIN day_production_update_plan d ON d.event_id = e.id
                     WHERE e.event_status = 'cancelled' AND e.planning_order_id IN (${ph})
                     GROUP BY e.id, e.planning_order_id
                    HAVING COALESCE(SUM(d.prod_qty), 0) > 0 OR MAX(${STRIP_DONE_SQL('e')}) = 1`, all)
    ]);
    const qtyOf = new Map(rows.map(r => [Number(r.id), Number(r.order_quantity) || 0]));
    const doneOf = new Map();
    for (const g of gone) {
        const k = Number(g.planning_order_id);
        doneOf.set(k, (doneOf.get(k) || 0) + Math.max(Number(g.planned_quantity) || 0, Number(g.made) || 0));
    }
    // actual sewing output of those rows (ERP daily_productions) — what is
    // still to sew is the rows' quantity minus it; a PO whose output cannot
    // be reconciled is named (group_issue) and takes no new allocation
    let sew = new Map();
    try { sew = await sewingOutputForRows(rows); }
    catch (e) { console.warn(`[scheduler-data] sewing output skipped: ${e.message}`); }
    const poNoOf = new Map(rows.map(r => [Number(r.id), r.po_number]));
    const shipOf = new Map(rows.map(r => [Number(r.id), r.shipment_date]));
    const codeOf = new Map(rows.map(r => [Number(r.id), String(r.order_code || '')]));
    // the row's colour goes with it: a merged strip carries several colours
    // and Find names them all (27H1LEV034, 2026-12-27)
    const colorOf = new Map(rows.map(r => [Number(r.id), String(r.color || '').trim()]));
    // pieces of an MBM row that its GSL order's strips carry are not the MBM
    // strips' to hold (osTwin.mjs) — the row stands for the rest here
    let taken = { byRow : new Map(), byOrder : new Map() };
    try { taken = await osTakenOfMrRows(rows); }
    catch (e) { console.warn(`[scheduler-data] GSL twin pieces skipped: ${e.message}`); }
    const osOf = i => taken.byRow.get(i) || 0;
    for (const e of events) {
        const ids = byAnchor.get(Number(e.planning_order_id));
        if (!ids) continue;
        let q = 0, d = 0, sewn = 0, days = 0;
        const issues = [];
        const ships = [];
        for (const i of ids) {
            const mine = Math.max(0, (qtyOf.get(i) || 0) - osOf(i));
            q += mine; d += doneOf.get(i) || 0;
            const so = sew.get(i);
            if (so) { sewn += so.sewn; days = Math.max(days, so.days || 0); if (so.issue) issues.push(`PO ${poNoOf.get(i) || i}: ${so.issue}`); }
            if (shipOf.get(i) && !(osOf(i) > 0 && !mine)) ships.push({ id : i, po : poNoOf.get(i) || null, ship : shipOf.get(i), qty : mine, sewn : so ? Number(so.sewn) || 0 : null, remaining : so ? Math.min(mine, Number(so.remaining)) : null });
        }
        // THE BAR'S DELIVERY IS THE FIRST DELIVERY OF ITS PO ROWS (planner,
        // 2026-11-19, 2620BES060: POs due 21/12 … 10/02 in one bar; the bar
        // stood on the row of a 13/01 PO, so it showed 13/01 and Auto plan
        // re-planned it for 13/01 − 7). The pool gives a colour group its
        // EARLIEST delivery (MIN(shipment_date)); the bar on the board took
        // the date of its anchor row instead — whichever row had the lowest
        // id when it was planned. Rows already sewn in full no longer count;
        // a group with nothing left to sew keeps the date it has.
        const first = firstGroupDelivery(ships);
        if (first) e.group_first_ship = first;
        // PO rows with SEVERAL delivery dates go with the bar one by one: Auto
        // plan plans such a bar again as its confirm order rows (order +
        // colour + delivery date), each for its own delivery
        if (new Set(ships.map(x => +new Date(x.ship))).size > 1) e.group_rows = ships;
        // …and every row's own quantity: the duplicate check on the board
        // (one PO row on two bars) shares a bar's quantity out by its rows
        e.group_row_qty = [...ids].filter(i => qtyOf.has(i)).map(i => ({ id : i, qty : qtyOf.get(i), ...(colorOf.get(i) ? { color : colorOf.get(i) } : {}), ...(osOf(i) > 0 ? { os : osOf(i) } : {}) }));
        e.os_taken_order = Math.max(0, ...[...ids].map(i => taken.byOrder.get(codeOf.get(i)) || 0)) || undefined;
        e.group_qty   = q;
        e.group_done  = d;
        e.group_sewn  = sewn;
        e.group_sewn_days = days;   // working days the group has sewn on (ERP)
        e.group_issue = issues.length ? issues.slice(0, 3).join('; ') + (issues.length > 3 ? ` (+${issues.length - 3} more)` : '') : null;
    }
}

// A projection bar (ev-proj:<order>) has no PO row — but its order may have
// confirm PO rows by now (synced after the projection was planned, planned
// and finished elsewhere, or still in the pool). Their count, quantity and
// actual sewing output (ERP daily_productions) go with the bar: confirm rows
// = the projection is replaced; sewn in full = the order is done and the
// projection bar is obsolete (26H1LEV893: 8,750 sewn in October, the
// projection was still planned for 19/11 → 30/11).
async function attachProjectionTotals(events) {
    const codeOf = e => String(e.event_code || '').slice(8).replace(/-\d{1,2}$/, '');
    const isProj = e => !e.planning_order_id && String(e.event_code || '').startsWith('ev-proj:');
    const codes = [...new Set(events.filter(isProj).map(codeOf).filter(Boolean))];
    if (!codes.length) return;
    const [rows] = await pool.query(
        `SELECT id, order_code, order_quantity, erp_po_id, prod_unit, unit_id, shipment_date FROM planning_orders
          WHERE order_code IN (${codes.map(() => '?').join(',')})
            AND (erp_po_id IS NULL OR erp_po_id NOT LIKE 'proj-%') AND planning_status != 'cancelled'`, codes);
    if (!rows.length) return;
    let sew = new Map();
    try { sew = await sewingOutputForRows(rows); }
    catch (e) { console.warn(`[scheduler-data] projection sewing output skipped: ${e.message}`); }
    const byCode = new Map();
    for (const r of rows) {
        const g = byCode.get(r.order_code) || { rows : 0, qty : 0, sewn : 0 };
        g.rows++; g.qty += Number(r.order_quantity) || 0; g.sewn += sew.get(Number(r.id))?.sewn || 0;
        byCode.set(r.order_code, g);
    }
    for (const e of events) {
        if (!isProj(e)) continue;
        const g = byCode.get(codeOf(e));
        if (!g) continue;
        e.proj_confirm_rows = g.rows;
        e.proj_confirm_qty  = g.qty;
        e.proj_sewn         = g.sewn;
    }
}

// Bar history (tooltip → Notes tab): what happened to a bar, oldest first —
// its PO rows as they came from the ERP, every saved change (planning_change_logs),
// the production entered on it, the planners' notes and today's sewing output.
// Read only; several ids = the bars of a consolidated order.
app.get(`${BASE}/bar-history`, async (req, res) => {
    try {
        const ids = [...new Set(String(req.query.ids || '').split(',').map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 12);
        if (!ids.length) return res.json({ success : true, bars : [] });
        const ph = ids.map(() => '?').join(',');
        const [[events], [logs], [resources]] = await Promise.all([
            pool.query(`SELECT id, event_code, planning_order_id, notes, created_at, event_status FROM planning_events WHERE id IN (${ph})`, ids),
            pool.query(`SELECT event_id, action_type, old_data, new_data, reason, changed_at FROM planning_change_logs WHERE event_id IN (${ph}) ORDER BY id`, ids),
            pool.query('SELECT id, resource_name FROM planning_resources')
        ]);
        const lineName = id => resources.find(r => Number(r.id) === Number(id))?.resource_name || null;
        // the PO rows of every bar: its anchor row + the rows of its colour group
        const rowIdsOf = e => {
            let n = {};
            try { n = JSON.parse(e.notes || '{}') || {}; } catch { /* no notes */ }
            return [...new Set([e.planning_order_id, ...(Array.isArray(n.idList) ? n.idList : [])].map(Number).filter(v => v > 0))];
        };
        const allRowIds = [...new Set(events.flatMap(rowIdsOf))];
        const ORDER_COLS = 'id, erp_po_id, po_number, order_code, buyer_name, style_no, product_category, color, order_quantity, smv, pcd, shipment_date, created_at, prod_unit, unit_id';
        const [orderRows] = allRowIds.length
            ? await pool.query(`SELECT ${ORDER_COLS} FROM planning_orders WHERE id IN (${allRowIds.map(() => '?').join(',')})`, allRowIds)
            : [[]];
        // a projection bar (ev-proj:<order>) has no PO row: its projection row
        const projCodes = [...new Set(events.filter(e => !e.planning_order_id && String(e.event_code || '').startsWith('ev-proj:'))
            .map(e => String(e.event_code).slice(8).replace(/-\d{1,2}$/, '')))];
        const [projRows] = projCodes.length
            ? await pool.query(`SELECT ${ORDER_COLS} FROM planning_orders WHERE erp_po_id LIKE 'proj-%' AND order_code IN (${projCodes.map(() => '?').join(',')})`, projCodes)
            : [[]];
        const pos = [...new Set(orderRows.map(o => o.po_number).filter(Boolean))];
        const [noteRows] = await pool.query(
            `SELECT po, order_code, event_id, note, created_by, created_at FROM planning_strip_notes
              WHERE deleted_at IS NULL AND (event_id IN (${ph})${pos.length ? ` OR po IN (${pos.map(() => '?').join(',')})` : ''})
              ORDER BY id`, [...ids, ...pos]);
        const parentOf = e => {
            try { return JSON.parse(e.notes || '{}')?.os?.mbm || null; }
            catch { return null; }
        };
        const logRowIds = [...new Set([...orderRows, ...projRows].map(o => Number(o.id)).filter(v => v > 0))];
        const codes = [...new Set([...orderRows.map(o => o.order_code), ...projCodes, ...events.map(parentOf)].filter(Boolean))];
        const where = [], args = [];
        if (logRowIds.length) { where.push('order_row_id IN (?)'); args.push(logRowIds); }
        if (codes.length) { where.push('order_code IN (?)'); args.push(codes); }
        // Report lookup failures to Notes instead of showing a false empty history.
        const [fieldLogs] = where.length ? await pool.query(
            `SELECT id, order_code, erp_po_id, order_row_id, po_number, field, old_value, new_value, changed_at
               FROM planning_order_field_logs WHERE ${where.join(' OR ')} ORDER BY id`, args) : [[]];
        const bars = events.map(e => {
            const rowIds = new Set(rowIdsOf(e));
            let orders = orderRows.filter(o => rowIds.has(Number(o.id)));
            const projection = !e.planning_order_id && String(e.event_code || '').startsWith('ev-proj:')
                ? e.event_code.slice(8).replace(/-\d{1,2}$/, '') : null;
            if (!orders.length && projection) orders = projRows.filter(o => o.order_code === projection);
            const myPos = new Set(orders.map(o => o.po_number).filter(Boolean));
            return {
                id : e.id, code : e.event_code, status : e.event_status,
                po : [...myPos].slice(0, 3).join(', ') || null,
                rows : buildBarHistory({
                    event : e, orders, lineName,
                    logs : logs.filter(l => Number(l.event_id) === Number(e.id)),
                    notes : noteRows.filter(n => Number(n.event_id) === Number(e.id) || (n.po && myPos.has(n.po))),
                    changes : stripChanges(fieldLogs, orders, parentOf(e), projection)
                })
            };
        });
        res.json({ success : true, bars });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

app.get(`${BASE}/projects/:id/scheduler-data`, async (req, res) => {
    try {
        const projectId = Number(req.params.id);
        const unitId    = req.query.unit_id ? Number(req.query.unit_id) : null;

        const [[project]] = await pool.query(
            `SELECT id, project_name, plan_status, version_no, plan_from, plan_to, unit_id
             FROM planning_projects WHERE id = ?`,
            [projectId]
        );
        if (!project) return res.status(404).json({ success : false, error : 'Project not found' });

        const effUnit = unitId || project.unit_id || null;

        // What-if view: the board as it was in a What-if copy — bars from the
        // snapshot (dates / qty / status / notes of that day), nothing from the
        // live plan rows, nothing written. The copy's owner or a Planning
        // Manager may look at it.
        let whatIf = null;
        if (req.query.whatif) {
            const user = await whatIfUser(req.query.by);
            const [[wrow]] = await pool.query('SELECT * FROM planning_whatif_dbs WHERE id = ? AND deleted_at IS NULL', [Number(req.query.whatif)]);
            if (!user || !wrow || !whatIfSees(user, wrow)) return res.status(403).json({ success : false, error : 'What-if database not available' });
            const [[snap]] = await pool.query('SELECT data FROM planning_board_snapshots WHERE id = ?', [wrow.snapshot_id]);
            let bars = [], frozen = null;
            try { bars = JSON.parse(snap?.data || '[]'); } catch { bars = []; }
            // frozen copy (What-ifs taken since 2026-10-19): the bars' order
            // rows, production and ERP labels as they were that day — copies
            // taken before carry no frozen data and read the live rows
            try { frozen = wrow.frozen ? JSON.parse(wrow.frozen) : null; } catch { frozen = null; }
            if (frozen && !Array.isArray(frozen.events)) frozen = null;
            // an editable copy: its bars are the frozen events as they are NOW
            // (moved / resized / cancelled / added inside the copy), on the
            // line the copy remembers (the snapshot's line until it moved)
            if (frozen) {
                const snapLine = new Map((Array.isArray(bars) ? bars : []).map(b => [Number(b.id), b.lineId]));
                const assign = frozen.assign || {};
                bars = frozen.events.filter(e => e.event_status !== 'cancelled').map(e => ({
                    id : e.id, lineId : assign[e.id] !== undefined ? assign[e.id] : (snapLine.get(Number(e.id)) ?? null),
                    start : e.start_date, end : e.end_date, qty : e.planned_quantity, status : e.event_status
                }));
            }
            whatIf = { row : wrow, bars : Array.isArray(bars) ? bars : [], frozen };
        }
        const whatIfIds = whatIf ? whatIf.bars.map(b => Number(b.id)).filter(Boolean) : [];

        let resourceSql = `
            SELECT id, resource_code, resource_name, resource_type, unit_id, floor_id,
                   default_efficiency, manpower, machine_count, capacity_minutes_per_day,
                   working_hours_per_day, sort_order
             FROM planning_resources WHERE active = TRUE`;
        const resourceParams = [];
        if (effUnit) {
            resourceSql += ' AND unit_id = ?';
            resourceParams.push(effUnit);
        }
        resourceSql += ' ORDER BY sort_order';
        // The DB sits behind a WAN hop from this API: every query costs a
        // round trip, so the independent ones go out together
        const [[resources0], [events0], [assignments], [dependencies], [calendars], [allRes], holdRes] = await Promise.all([
            pool.query(resourceSql, resourceParams),
            whatIf
                ? (whatIf.frozen
                    ? Promise.resolve([whatIf.frozen.events])
                    : (whatIfIds.length
                        ? pool.query(EVENT_SQL_HEAD + ` WHERE e.id IN (${whatIfIds.map(() => '?').join(',')})`, whatIfIds)
                        : Promise.resolve([[]])))
                : pool.query(EVENT_SQL_HEAD + `
             WHERE e.project_id = ? AND e.event_status != 'cancelled'`, [projectId]),
            whatIf
                ? Promise.resolve([whatIf.bars.filter(b => b.id && b.lineId).map((b, i) => ({ id : -(i + 1), event_id : Number(b.id), resource_id : Number(b.lineId) }))])
                : pool.query(
                    `SELECT a.id, a.event_id, a.resource_id
                     FROM planning_assignments a
                     JOIN planning_events e ON e.id = a.event_id
                     WHERE e.project_id = ?`, [projectId]),
            pool.query(
                'SELECT id, from_event_id, to_event_id, dependency_type, lag, lag_unit FROM planning_dependencies WHERE project_id = ? AND active = TRUE',
                [projectId]),
            pool.query(
                `SELECT c.id, c.unit_id, c.calendar_code, c.calendar_name, i.interval_type, i.recurrent_rule,
                        i.weekday_no, i.start_time, i.end_time, i.interval_name
                 FROM planning_calendars c
                 LEFT JOIN planning_calendar_intervals i ON i.calendar_id = c.id
                 WHERE c.active = TRUE
                 ORDER BY (c.unit_id = ?) DESC, c.id`, [effUnit || 0]),
            effUnit ? pool.query('SELECT id, unit_id FROM planning_resources') : Promise.resolve([[]]),
            pool.query(
                `SELECT id, manpower, default_efficiency AS eff, working_hours_per_day AS hours, machine_count AS machines
                 FROM planning_resources WHERE resource_code = ? LIMIT 1`, [`HOLD-${effUnit || 3}`]).catch(() => [[]])
        ]);
        let resources = resources0;
        let events = events0;
        if (whatIf) {
            // the bar as it was that day: the snapshot's saved row wins over
            // whatever the live row says now
            const byId = new Map(whatIf.bars.map(b => [Number(b.id), b]));
            events = events.map(e => {
                const b = byId.get(Number(e.id));
                if (!b) return e;
                const r = b.row || {};
                return {
                    ...e,
                    start_date         : r.start_date || b.start || e.start_date,
                    end_date           : r.end_date || b.end || e.end_date,
                    duration           : r.duration ?? e.duration,
                    duration_unit      : r.duration_unit ?? e.duration_unit,
                    planned_quantity   : r.planned_quantity ?? b.qty ?? e.planned_quantity,
                    percent_done       : r.percent_done ?? e.percent_done,
                    manually_scheduled : r.manually_scheduled ?? e.manually_scheduled,
                    event_status       : r.event_status || b.status || 'planned',
                    notes              : r.notes ?? e.notes
                };
            }).filter(e => e.event_status !== 'cancelled');
        }
        // AQL board (unit 3) often shares lines stored under a legacy unit_id
        if (!resources.length && effUnit) {
            [resources] = await pool.query(
                `SELECT id, resource_code, resource_name, resource_type, unit_id, floor_id,
                        default_efficiency, manpower, machine_count, capacity_minutes_per_day,
                        working_hours_per_day, sort_order
                 FROM planning_resources WHERE active = TRUE ORDER BY sort_order`
            );
        }


        // RULE (planner, 2026-11-17): the board shows EVERY live bar of the
        // unit — nothing is hidden by a classification (order marked complete,
        // dropped in ERP, unknown code, delivery before the cut-off). Such a
        // bar carries the sync's flag in its notes (erpFlag, see
        // flagHiddenEvents) and the planner removes or re-plans it; a load
        // that hid bars made the screen differ from the DB and the next Save
        // cancelled what the planner could not see.
        // Split strips append a 1-2 digit counter (…-2, …-3); a legacy piece
        // code with a 3+-digit counter still names its order.
        const evOrderCode = e => e.order_code
            || (String(e.event_code || '').startsWith('ev-proj:')
                ? String(e.event_code).slice(8).replace(/-\d{1,2}$/, '').replace(/^([A-Za-z]+-\d{6})-\d{3,}$/, '$1') : null)
            || savedOrderCodeOf(e);
        if (effUnit) {
            const evResource = new Map();
            for (const a of assignments) {
                if (!evResource.has(a.event_id)) evResource.set(a.event_id, a.resource_id);
            }
            const resUnit = new Map(allRes.map(r => [r.id, r.unit_id]));
            // A bar belongs to ONE unit's board (barUnit.mjs): its order's
            // production unit, else its projection row's — when that is a
            // board unit; a unit no board has (16 = GSL) leaves the line it
            // sits on, else the unit saved in its notes, to decide, so no
            // live bar is left without a board. One board's data never shows
            // on another board.
            const rowUnitOf = e => e.order_prod_unit ?? e.proj_prod_unit ?? null;
            const lineUnitOf = e => evResource.has(e.id) ? resUnit.get(evResource.get(e.id)) ?? null : null;
            // strips with output whose order went to another unit stay with their line
            const sewnOnLine = whatIf ? new Set() : await sewnMovedStrips(events
                .filter(e => movedOffLine({ rowUnit : rowUnitOf(e), lineUnit : lineUnitOf(e) })).map(e => e.id));
            const live = events;
            events = events.filter(e => {
                let n = {};
                try { n = JSON.parse(e.notes || '{}') || {}; } catch { /* no notes */ }
                return barBoardUnit({
                    rowUnit   : rowUnitOf(e),
                    notesUnit : n.unit,
                    lineUnit  : lineUnitOf(e),
                    sewn      : sewnOnLine.has(Number(e.id))
                }) === Number(effUnit);
            });
            if (sewnOnLine.size) markOtherBoardPieces(events, live, sewnOnLine);
        }

        // strips of orders produced on no board and listed nowhere: the board
        // takes them off when it is opened (planner, 2026-12-05). They are
        // leaving, so they take no part in the quantity figures below
        if (!whatIf) {
            try {
                const off = await offBoardIds(events
                    .filter(e => !e.production_stage || e.production_stage === 'sewing')
                    .map(e => ({ id : e.id, code : evOrderCode(e), rowUnit : e.order_prod_unit ?? e.proj_prod_unit ?? null })));
                for (const e of events) if (off.has(Number(e.id))) e.off_board = OFF_BOARD_REASON;
            }
            catch (e) { console.warn(`[scheduler-data] off-board check skipped: ${e.message}`); }
        }

        // the PO-row quantity behind every confirm bar (see attachGroupTotals);
        // a What-if copy shows that day's plan as it was
        if (!whatIf) {
            const staying = events.filter(e => !e.off_board);
            try { await attachGroupTotals(staying); }
            catch (e) { console.warn(`[scheduler-data] group totals skipped: ${e.message}`); }
            try { await attachProjectionTotals(staying); }
            catch (e) { console.warn(`[scheduler-data] projection totals skipped: ${e.message}`); }
            try { await attachListCeiling(staying, effUnit); }
            catch (e) { console.warn(`[scheduler-data] list ceiling skipped: ${e.message}`); }
            try { await attachOrderCeiling(staying, events); }
            catch (e) { console.warn(`[scheduler-data] order ceiling skipped: ${e.message}`); }
        }

        // ERP labels for the bars on this board (Item / Buyer colour modes)
        const [erpByOrder, buyerShort] = whatIf?.frozen
            ? [whatIf.frozen.erpByOrder || {}, whatIf.frozen.buyerShort || {}]
            : await Promise.all([erpOrderInfo(events.map(evOrderCode)), buyerShortNames()]);

        // One factory calendar per production unit: the unit's own calendar,
        // else the first active one (its working hours never mix with another unit's)
        const calIds = [...new Set(calendars.map(r => r.id))];
        const calId  = calendars.find(r => Number(r.unit_id) === Number(effUnit))?.id ?? calIds[0] ?? null;
        const unitCalendar = calendars.filter(r => r.id === calId);

        // Holding Row capacity (Setup → Line eff & hours): a hidden
        // planning_resources row 'HOLD-<unit>' (active = 0, never a line)
        const holding = holdRes?.[0]?.[0] || null;

        res.json({
            success  : true,
            holding,
            project  : {
                id      : project.id,
                name    : project.project_name,
                status  : project.plan_status,
                version : project.version_no,
                revision : revisions.get(projectId) || 1,
                unitId  : effUnit,
                unitName : unitLabel(effUnit)
            },
            resources    : { rows : resources },
            events       : { rows : events },
            assignments  : { rows : assignments },
            dependencies : { rows : dependencies },
            calendars    : { rows : unitCalendar },
            erpByOrder, buyerShort,
            whatIf : whatIf ? { id : whatIf.row.id, name : whatIf.row.name, createdAt : snapFmt(whatIf.row.created_at), createdBy : whatIf.row.created_by, expiresAfter : ymdStr(whatIf.row.expires_after), frozen : !!whatIf.frozen } : null,
            // the copy's production figures of that day (the client takes them instead of the live table)
            production : whatIf?.frozen ? (whatIf.frozen.production || []) : undefined
        });
    }
    catch (e) {
        res.status(500).json({ success : false, error : e.message });
    }
});

// --------------------------------------------------------------------------
// Unplanned order panel (document 3.2 / 6)
// --------------------------------------------------------------------------
// Group quantity (groupQtyRule.mjs): the orders whose confirm quantity does
// not equal the order quantity, and those of them whose confirm rows are held
// off the board. A failed lookup holds nothing and flags nothing.
// --------------------------------------------------------------------------
async function groupQtyInfo() {
    try {
        const [mr] = await pool.query(
            `SELECT oe.order_code, MAX(oe.order_qty) AS order_qty, SUM(po.po_qty) AS confirmed
               FROM \`${ERP_DB}\`.mr_order_entry oe
               JOIN \`${ERP_DB}\`.mr_purchase_order po ON po.mr_order_entry_order_id = oe.order_id AND po.po_qty > 0
              WHERE oe.order_status NOT IN ('Closed','Inactive') AND oe.order_qty > 0
                AND ${erpListOk('oe')} AND ${mrSourceOkSql('oe')}
              GROUP BY oe.order_code
             /* only an order whose projection the list offers (all-orders'
                own window): otherwise held rows would have nothing to stand for them */
             HAVING COALESCE(MIN(po.po_ex_fty), MIN(oe.order_delivery_date)) >= ?`, [ERP_CUTOFF]);
        const [os] = await pool.query(
            `SELECT o.os_order_code AS order_code, MAX(o.order_qty) AS order_qty, SUM(q.qty) AS confirmed
               FROM \`${OS_DB}\`.os_orders o
               JOIN (${osPoColorQtySql(OS_DB)}) q ON q.os_order_id = o.id AND q.qty > 0
              WHERE o.order_status NOT IN ('Closed','Inactive') AND o.order_qty > 0 AND o.odd >= ?
              GROUP BY o.os_order_code`, [ERP_CUTOFF]);
        const incomplete = incompleteGroups([...mr, ...os]);
        if (!incomplete.size) return { incomplete, held : new Set(), restore : new Set() };
        // what stands on the boards for them: projection strips / confirm strips
        // (a strip swapped in place keeps its 'ev-proj:' code — its anchor, a
        // PO row, makes it a confirm strip)
        const [strips] = await pool.query(
            `SELECT e.id, e.event_code, e.planning_order_id, e.notes, e.percent_done, e.event_status,
                    o.order_code, o.erp_po_id, r.unit_id AS line_unit,
                    (SELECT SUM(d.prod_qty) FROM day_production_update_plan d WHERE d.event_id = e.id) AS recorded
               FROM planning_events e
               LEFT JOIN planning_orders o ON o.id = e.planning_order_id
               LEFT JOIN planning_assignments a ON a.event_id = e.id
               LEFT JOIN planning_resources r ON r.id = a.resource_id AND r.resource_code NOT LIKE 'HOLD-%'
              WHERE e.event_status <> 'cancelled' AND (e.production_stage IS NULL OR e.production_stage = 'sewing')`);
        const projStrips = new Set(), confirmStrips = new Set(), keep = new Set(), units = new Map();
        for (const s of strips) {
            const ec = String(s.event_code || '');
            const proj = ec.startsWith('ev-proj:') && (!s.planning_order_id || String(s.erp_po_id || '').startsWith('proj-'));
            const code = s.order_code || (ec.startsWith('ev-proj:') ? ec.slice(8).replace(/-\d{1,2}$/, '') : null);
            if (!code || !incomplete.has(code)) continue;
            if (proj) { projStrips.add(code); continue; }
            confirmStrips.add(code);
            if (hasRecordedOutput(s)) keep.add(code);
            let unit = s.line_unit;
            if (unit == null) { try { unit = JSON.parse(s.notes || '{}')?.unit; } catch { /* legacy notes */ } }
            if (Number(unit) > 0) (units.get(code) || units.set(code, new Set()).get(code)).add(Number(unit));
        }
        for (const [code, set] of units) if (set.size > 1) keep.add(code);
        // …and what the ERP shows as sewn of them; a lookup that fails proves
        // nothing, so those strips stay as they are
        const ask = [...confirmStrips].filter(c => !keep.has(c));
        if (ask.length) {
            try {
                const [rows] = await pool.query(
                    `SELECT id, order_code, order_quantity, erp_po_id, prod_unit, unit_id, shipment_date FROM planning_orders
                      WHERE order_code IN (?) AND (erp_po_id IS NULL OR erp_po_id NOT LIKE 'proj-%')`, [ask]);
                const sew = await sewingOutputForRows(rows);
                for (const r of rows) if (Number(sew.get(Number(r.id))?.sewn) > 0) keep.add(r.order_code);
            }
            catch (e) {
                console.warn(`[group-qty] sewing output lookup failed — confirm strips left as they are: ${e.message}`);
                for (const c of ask) keep.add(c);
            }
        }
        const held = heldOrders(incomplete, { projStrips, keep });
        return { incomplete, held, restore : restoreOrders(held, { confirmStrips, keep }) };
    }
    catch (e) {
        console.warn(`[group-qty] lookup skipped: ${e.message}`);
        return { incomplete : new Map(), held : new Set(), restore : new Set() };
    }
}

// the flag a list / pool row carries for an order whose group is not complete
const groupFlag = (info, code) => {
    const g = info.incomplete.get(String(code || '').trim());
    return g ? { order_qty : g.orderQty, confirmed_qty : g.confirmedQty, state : g.state,
        restore : info.restore.has(String(code || '').trim()) || undefined } : null;
};

// --------------------------------------------------------------------------
// Build the consolidated unplanned-orders query.
// Confirm orders (have order_code + color) are grouped by order_code+color so that
// multiple POs of the same color appear as ONE bar. po_list / id_list carry the detail.
function unplannedQuery(unitId, limit, offset, loserCodes = []) {
    // A PO belongs to a board by its PRODUCTION unit (mr_order_entry.prod_unit)
    // — the order-entry unit_id is only a fallback for rows synced before the
    // prod_unit column existed. (e.g. 25SUBOR438: entered under unit 1 but
    // produced in AQL/prod_unit 3.)
    // One source per business order (orderSources.mjs): a row of an
    // mr_order_entry order that no longer qualifies (os_status ≠ 0 or outside
    // MBM / CEIL / AQL) and every row of an order kept from its OTHER source
    // stay out of the pool, whether or not the sync has retired them yet.
    const codes = [...new Set(loserCodes.map(c => String(c || '')).filter(Boolean))];
    // …and the pool offers NOTHING the board hygiene would retire: a row of an
    // order that is no production order in ERP (qty 0, sample, 2nd quality —
    // erpOrderOk, the hygiene's own test) stays out. Before, 26H1LEV1079
    // (order_type 7) and 448 CEIL sample rows were planned at 02:37 and
    // retired by the sync at 02:48 — the lines were left empty.
    const sf   = `AND ${planningRowSourceOkSql('planning_orders')}
              AND NOT EXISTS (SELECT 1 FROM \`${ERP_DB}\`.mr_order_entry noe
                               WHERE noe.order_code = planning_orders.order_code AND NOT (${erpOrderOk('noe')}))`
        // …nor an order of a type the Orders list does not show (orderSources.mjs)
        + `
              AND ${listTypePoolSql({ code : 'planning_orders.order_code', erpDb : ERP_DB, osDb : OS_DB })}`
        // …nor a row of an order that is in NEITHER the ERP nor the OS system
        // any more (goneOrderRule.mjs 'unknown': a deleted GSL order — the
        // sync keeps its rows, never deletes). The board takes such an order's
        // strips off; offered here, its rows were planned again at once
        // (sandbox 2026-12-05: GSL-251330 back on the Holding Row after Save).
        // An empty OS table (a re-load in progress) proves nothing.
        + `
              AND (planning_orders.order_code IS NULL OR planning_orders.order_code = ''
                   OR EXISTS (SELECT 1 FROM \`${ERP_DB}\`.mr_order_entry koe WHERE koe.order_code = planning_orders.order_code)
                   OR EXISTS (SELECT 1 FROM \`${OS_DB}\`.os_orders kos WHERE kos.status = 1
                               AND (kos.os_order_code = planning_orders.order_code OR kos.mr_order_code = planning_orders.order_code))
                   OR NOT EXISTS (SELECT 1 FROM \`${OS_DB}\`.os_orders kz WHERE kz.status = 1))`
        // …nor a row of an order the ERP holds as TBA or in a unit that is no
        // board's while the OS system does not hold it (goneOrderRule.mjs
        // 'unlisted' — the hygiene's own test). Offered here, the board planned
        // it on one open and took its strips off on the next, for ever
        // (planner, 2026-12-24: "after Save, a reload shows unsaved changes").
        + `
              AND NOT (EXISTS (SELECT 1 FROM \`${ERP_DB}\`.mr_order_entry uoe WHERE uoe.order_code = planning_orders.order_code
                                AND (COALESCE(uoe.is_tba, 0) = 1 OR NOT (COALESCE(uoe.prod_unit, 0) IN (${MR_BOARD_UNITS.join(',')}))))
                       AND NOT EXISTS (SELECT 1 FROM \`${OS_DB}\`.os_orders uos WHERE uos.status = 1
                                        AND (uos.os_order_code = planning_orders.order_code OR uos.mr_order_code = planning_orders.order_code)))`
        // …nor a GSL row whose order the OS system holds in ANOTHER unit than
        // the row's (a unit without a board, or another board's): this board's
        // list holds nothing of it (listCeiling.mjs — ceiling 0), so its strip
        // was parked on one open and removed as a duplicate on the next
        // (sandbox GSL-251029, os unit 37, row still under AQL — 2026-12-24)
        + `
              AND NOT (planning_orders.erp_po_id LIKE 'os-c-%'
                       AND EXISTS (SELECT 1 FROM \`${OS_DB}\`.os_orders gos WHERE gos.status = 1 AND gos.os_order_code = planning_orders.order_code)
                       AND NOT EXISTS (SELECT 1 FROM \`${OS_DB}\`.os_orders gos2 WHERE gos2.status = 1 AND gos2.os_order_code = planning_orders.order_code
                                        AND (CASE gos2.os_unit_id ${Object.entries(OS_UNIT_MAP).map(([o, u]) => `WHEN ${Number(o)} THEN ${Number(u)}`).join(' ')} ELSE 0 END)
                                            = COALESCE(planning_orders.prod_unit, planning_orders.unit_id)))`
        + (codes.length ? ` AND (order_code IS NULL OR order_code NOT IN (${codes.map(c => pool.escape(c)).join(',')}))` : '');
    const uf   = (unitId ? 'AND COALESCE(prod_unit, unit_id) = ?' : '') + `\n              ${sf}`;
    const base = unitId ? [unitId] : [];
    const cut  = ERP_CUTOFF;

    const sql = `
        SELECT * FROM (
            /* ---- GROUPED: confirm orders (order_code + color both set) ---- */
            SELECT
                MIN(id)                                            AS id,
                buyer_name, style_no, order_code, color,
                MIN(po_number)                                     AS po_number,
                CAST(SUM(order_quantity)   AS DECIMAL(14,2))       AS order_quantity,
                CAST(SUM(remaining_quantity) AS DECIMAL(14,2))     AS remaining_quantity,
                MAX(smv)                                           AS smv,
                product_category, MIN(pcd) AS pcd,
                MIN(shipment_date)                                 AS shipment_date,
                MIN(material_ready_date)                           AS material_ready_date,
                unit_id, priority, suitable_lines,
                MAX(COALESCE(prod_unit, unit_id))                  AS prod_unit,
                JSON_ARRAYAGG(po_number ORDER BY shipment_date)    AS po_list,
                JSON_ARRAYAGG(id        ORDER BY shipment_date)    AS id_list,
                COUNT(*)                                           AS po_count,
                JSON_ARRAYAGG(JSON_OBJECT(
                    'po',        po_number,
                    'qty',       CAST(order_quantity AS DECIMAL(14,2)),
                    'remaining', CAST(remaining_quantity AS DECIMAL(14,2)),
                    'id',        id,
                    'ship',      shipment_date,
                    'erp',       erp_po_id,
                    'pu',        COALESCE(prod_unit, unit_id)
                ) ORDER BY shipment_date)                          AS po_details
            FROM planning_orders
            WHERE planning_status = 'unplanned'
              AND (erp_po_id IS NULL OR erp_po_id NOT LIKE 'proj-%')
              AND order_code IS NOT NULL AND order_code != ''
              AND color      IS NOT NULL AND color      != ''
              AND (shipment_date IS NULL OR shipment_date >= '${cut}')
              ${uf}
            GROUP BY order_code, color, buyer_name, style_no, unit_id, priority, product_category

            UNION ALL

            /* ---- UNGROUPED: orders without order_code or color ---- */
            SELECT
                id, buyer_name, style_no, order_code, color,
                po_number, order_quantity, remaining_quantity, smv,
                product_category, pcd, shipment_date, material_ready_date,
                unit_id, priority, suitable_lines,
                COALESCE(prod_unit, unit_id) AS prod_unit,
                JSON_ARRAY(po_number) AS po_list,
                JSON_ARRAY(id)        AS id_list,
                1                    AS po_count,
                JSON_ARRAY(JSON_OBJECT(
                    'po',        po_number,
                    'qty',       CAST(order_quantity AS DECIMAL(14,2)),
                    'remaining', CAST(remaining_quantity AS DECIMAL(14,2)),
                    'id',        id,
                    'ship',      shipment_date,
                    'erp',       erp_po_id,
                    'pu',        COALESCE(prod_unit, unit_id)
                ))                   AS po_details
            FROM planning_orders
            WHERE planning_status = 'unplanned'
              AND (erp_po_id IS NULL OR erp_po_id NOT LIKE 'proj-%')
              AND (order_code IS NULL OR order_code = '' OR color IS NULL OR color = '')
              AND (shipment_date IS NULL OR shipment_date >= '${cut}')
              ${uf}
        ) combined
        ORDER BY priority, shipment_date
        LIMIT ? OFFSET ?`;

    const countSql = `
        SELECT (
            SELECT COUNT(*) FROM (
                SELECT 1 FROM planning_orders
                WHERE planning_status = 'unplanned'
              AND (erp_po_id IS NULL OR erp_po_id NOT LIKE 'proj-%')
                  AND order_code IS NOT NULL AND order_code != ''
                  AND color IS NOT NULL AND color != ''
                  AND (shipment_date IS NULL OR shipment_date >= '${cut}')
                  ${uf}
                GROUP BY order_code, color, unit_id
            ) g
        ) +
        (
            SELECT COUNT(*) FROM planning_orders
            WHERE planning_status = 'unplanned'
              AND (erp_po_id IS NULL OR erp_po_id NOT LIKE 'proj-%')
              AND (order_code IS NULL OR order_code = '' OR color IS NULL OR color = '')
              AND (shipment_date IS NULL OR shipment_date >= '${cut}')
              ${uf}
        ) AS total`;

    // `uf` appears twice in sql (grouped + ungrouped), so unitId must be passed twice
    return { sql, countSql, params : [...base, ...base, limit, offset], countParams : [...base, ...base] };
}

app.get(`${BASE}/unplanned-orders`, async (req, res) => {
    try {
        const limit  = Math.min(Number(req.query.limit)  || 9999, 9999);
        const offset = Number(req.query.offset) || 0;
        const unitId = req.query.unit_id ? Number(req.query.unit_id) : null;

        let loserCodes = [];
        try { const l = await sourceLosers(); loserCodes = [...l.mrCodes, ...l.osCodes]; }
        catch (e) { console.warn(`[order-sources] winner lookup skipped: ${e.message}`); }
        const { sql, countSql, params, countParams } = unplannedQuery(unitId, limit, offset, loserCodes);
        const [[{ total }]] = await pool.query(countSql, countParams);
        const [rows]        = await pool.query(sql, params);

        // an order marked complete is out of the plan — a PO row of it that
        // the ERP sync brought AFTER the mark (its status still 'unplanned') is
        // not to plan either: Auto plan parked 26SSOVS131 / 26SUBOR377 on the
        // Holding Row from such rows and the board hid the bars on reload
        const doneCodes = await completedOrderCodes();
        // …and the confirm rows of an order whose group quantity is not
        // complete stay out: its projection is the planning row (groupQtyRule)
        const { held } = await groupQtyInfo();
        const enriched = rows.filter(r => !(r.order_code && (doneCodes.has(r.order_code) || held.has(r.order_code)))).map(r => {
            const poRaw  = typeof r.po_list === 'string' ? JSON.parse(r.po_list) : (r.po_list || []);
            const idRaw  = typeof r.id_list === 'string' ? JSON.parse(r.id_list) : (r.id_list || []);
            const detRaw = typeof r.po_details === 'string' ? JSON.parse(r.po_details) : (r.po_details || []);
            // Deduplicate: planning_orders has one row per size/split so same PO appears N times
            const poList = [...new Set(poRaw.map(String))];
            const idList = [...new Set(idRaw.map(Number))];
            return { ...r, po_list : poList, id_list : idList, po_count : poList.length, po_details : detRaw, unit_name : unitLabel(r.unit_id) };
        });
        // Remaining sewing quantity: PO qty − actual sewing output (ERP
        // daily_productions), per PO row, deducted once per PO identity. The
        // pool row's remaining_quantity is what is still to sew; a row whose
        // output cannot be reconciled carries sew_issue (no new allocation).
        try {
            const flat = [];
            for (const g of enriched) for (const d of g.po_details) {
                if (d && d.id != null) flat.push({ id : Number(d.id), erp_po_id : d.erp, order_quantity : Number(d.qty) || 0, prod_unit : d.pu, shipment_date : d.ship });
            }
            const sew = await sewingOutputForRows(flat);
            for (const g of enriched) {
                let sewn = 0, rem = 0, days = 0, any = false;
                const issues = [];
                for (const d of g.po_details) {
                    const so = d && d.id != null ? sew.get(Number(d.id)) : null;
                    if (!so) { rem += Number(d?.remaining ?? d?.qty) || 0; continue; }
                    any = true;
                    d.sewn = so.sewn; d.remaining = so.remaining;
                    sewn += so.sewn; rem += so.remaining; days = Math.max(days, so.days || 0);
                    if (so.issue) issues.push(`PO ${d.po || d.id}: ${so.issue}`);
                }
                if (!any) continue;
                g.sewn_quantity      = sewn;
                g.sewn_days          = days;   // working days already sewn on (learning curve continues after them)
                g.remaining_quantity = rem;
                g.sew_issue          = issues.length ? issues.slice(0, 3).join('; ') + (issues.length > 3 ? ` (+${issues.length - 3} more)` : '') : null;
            }
        }
        catch (e) { console.warn(`[unplanned-orders] sewing output skipped: ${e.message}`); }
        const erpByOrder = await erpOrderInfo(enriched.map(r => r.order_code));
        res.json({ success : true, rows : enriched, total, limit, offset, unitId, erpByOrder });
    }
    catch (e) {
        res.status(500).json({ success : false, error : e.message });
    }
});

// --------------------------------------------------------------------------
// Scheduler sync API (document 6): transactional save + change logs
// Payload: { requestId, revision, events: { added, updated, removed } }
// --------------------------------------------------------------------------
async function upsertEventAssignment(conn, eventId, ev) {
    if (!ev.onHold) {
        await conn.query(
            `UPDATE planning_events SET notes = ?, updated_at = NOW() WHERE id = ?`,
            [ev.notes ?? null, eventId]
        );
    }
    if (ev.onHold) {
        await conn.query('DELETE FROM planning_assignments WHERE event_id = ?', [eventId]);
        // Keep the bar's own notes (PO group idList / poList, plan-qty flag,
        // base qty …) — writing only {parked:true} turned a parked colour
        // group into a single-PO bar with that one PO's quantity
        let notes = { parked : true };
        try {
            const n = typeof ev.notes === 'string' ? JSON.parse(ev.notes) : ev.notes;
            if (n && typeof n === 'object') notes = { ...n, parked : true };
        }
        catch { /* malformed notes — plain parked flag */ }
        await conn.query(
            `UPDATE planning_events SET notes = ?, updated_at = NOW() WHERE id = ?`,
            [JSON.stringify(notes), eventId]
        );
        if (ev.orderId) {
            await conn.query(
                "UPDATE planning_orders SET planning_status = 'unplanned', updated_at = NOW() WHERE id = ?",
                [ev.orderId]
            );
        }
        return;
    }
    if (!ev.resourceId) return;
    const [assignRows] = await conn.query(
        'SELECT id FROM planning_assignments WHERE event_id = ? LIMIT 1',
        [eventId]
    );
    if (assignRows[0]) {
        await conn.query(
            'UPDATE planning_assignments SET resource_id = ?, assigned_quantity = COALESCE(?, assigned_quantity), updated_at = NOW() WHERE event_id = ?',
            [ev.resourceId, ev.plannedQuantity ?? null, eventId]
        );
    }
    else {
        await conn.query(
            'INSERT INTO planning_assignments (event_id, resource_id, units, assigned_quantity, created_at) VALUES (?, ?, 100, ?, NOW())',
            [eventId, ev.resourceId, ev.plannedQuantity ?? 0]
        );
    }
    // Mark the primary order row as planned
    if (ev.orderId) {
        await conn.query(
            "UPDATE planning_orders SET planning_status = 'fully_planned', updated_at = NOW() WHERE id = ?",
            [ev.orderId]
        );
    }
    // For consolidated bars: mark all PO rows in the group as planned —
    // never a member row that was CLOSED by "Mark strip complete" (planner,
    // 2026-12-28, 26SUJCP024: PO 300138556002 was marked complete at 13:40;
    // ten minutes later a Save of the order's line strip, whose idList still
    // names that PO, set the row 'fully_planned' again, the reconcile read it
    // as planned nowhere and its 307-pc strip was back on the Holding Row).
    // Re-open in the Orders list is what brings a closed row back.
    if (Array.isArray(ev.idList) && ev.idList.length > 1) {
        const ids = ev.idList.map(Number).filter(Boolean);
        if (ids.length) {
            await conn.query(
                `UPDATE planning_orders SET planning_status = 'fully_planned', updated_at = NOW()
                  WHERE id IN (${ids.map(() => '?').join(',')}) AND (planning_status != 'completed' OR id = ?)`,
                [...ids, Number(ev.orderId) || 0]
            );
        }
    }
}

async function findExistingEvent(conn, projectId, ev) {
    const code = ev.eventCode ?? null;
    const orderId = ev.orderId ?? null;
    if (code) {
        const [rows] = await conn.query(
            `SELECT id FROM planning_events
             WHERE project_id = ? AND event_status != 'cancelled' AND event_code = ?
             LIMIT 1`,
            [projectId, code]
        );
        if (rows[0]?.id) return rows[0].id;
    }
    return null;
}

// A strip planned again from the pool revives the CANCELLED row that still
// holds its event_code (ON DUPLICATE KEY below). The pool row's quantity is the
// order's REMAINING quantity — the ERP's sewing output is already taken off it
// — so the production rows the old row collected must not count on the new
// strip again (planner, 2026-12-06, 26UNBES002: the order's 3,768 sewn pcs were
// taken off the 2,299-pc rest, and the revived strip still carried 1,095 of
// them as "made" — 1,095 pcs counted sewn twice, the board 1,095 short). Those
// rows become ERP-only rows under the ERP's line (key erp-<po>:po<po>:<line>,
// "sewn, not on board") — the day's totals stay, the strip starts clean — and
// the revived row gets a fresh created_at, so the production sync treats it as
// a strip that exists from today (output of earlier dates never lands on it).
async function detachProductionOfRevived(conn, eventId) {
    const [rows] = await conn.query(
        `SELECT id, event_ref, unit, floor, line, operation_type, style, order_no, po_number, color, order_qty, prod_qty, save_date
           FROM day_production_update_plan WHERE event_ref = ? OR event_ref LIKE ?`,
        [`db-${eventId}`, `db-${eventId}:%`]);
    let moved = 0;
    for (const r of rows) {
        const m = /^db-\d+:po(\d+)(?::(.+))?$/.exec(String(r.event_ref));
        const newRef = m ? `erp-${m[1]}:po${m[1]}:${m[2] || 'none'}` : `erp-ev${eventId}:po0:none`;
        await conn.query(
            `INSERT INTO day_production_update_plan
                (event_id, event_ref, unit, floor, line, operation_type, style, order_no, po_number, color, order_qty, day_plan_qty, prod_qty, save_date, created_at, updated_at)
             VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NOW(), NOW())
             ON DUPLICATE KEY UPDATE prod_qty = prod_qty + VALUES(prod_qty), updated_at = NOW()`,
            [newRef, r.unit, r.floor, r.line, r.operation_type || 'Sewing', r.style, r.order_no, r.po_number, r.color,
             Number(r.order_qty) || 0, Number(r.prod_qty) || 0, r.save_date]);
        await conn.query('DELETE FROM day_production_update_plan WHERE id = ?', [r.id]);
        moved++;
    }
    if (moved) {
        const q = rows.reduce((t, r) => t + (Number(r.prod_qty) || 0), 0);
        console.log(`[scheduler-sync] event ${eventId} revived for a re-planned strip: ${moved} production row(s), ${q} pcs, moved to ERP-only rows (sewn, not on board)`);
    }
    return moved;
}

async function upsertPlanningEvent(conn, projectId, ev) {
    const eventCode = ev.eventCode ?? `EV-${Date.now()}`;
    // the row this code may revive (see detachProductionOfRevived)
    const [[prior]] = await conn.query(
        'SELECT id, event_status FROM planning_events WHERE project_id = ? AND event_code = ? LIMIT 1', [projectId, eventCode]);
    const [result] = await conn.query(
        `INSERT INTO planning_events
            (project_id, planning_order_id, event_code, event_name, event_type, production_stage,
             start_date, end_date, duration, duration_unit, planned_quantity, percent_done,
             manually_scheduled, event_status, created_by, created_at)
         VALUES (?, ?, ?, ?, 'production', 'sewing', ?, ?, ?, 'day', ?, 0, TRUE, ?, 1, NOW())
         ON DUPLICATE KEY UPDATE
            id = LAST_INSERT_ID(id),
            planning_order_id = IF(VALUES(planning_order_id) IS NULL AND VALUES(event_code) LIKE 'ev-proj:%'
                                   AND event_status = 'cancelled', NULL, COALESCE(VALUES(planning_order_id), planning_order_id)),
            start_date = COALESCE(VALUES(start_date), start_date),
            end_date = COALESCE(VALUES(end_date), end_date),
            duration = COALESCE(VALUES(duration), duration),
            event_status = COALESCE(VALUES(event_status), event_status),
            percent_done = COALESCE(VALUES(percent_done), percent_done),
            event_name = COALESCE(VALUES(event_name), event_name),
            planned_quantity = COALESCE(VALUES(planned_quantity), planned_quantity),
            updated_at = NOW()`,
        [projectId, ev.orderId ?? null, eventCode, ev.name ?? 'New event',
         ev.startDate, ev.endDate, ev.duration ?? null, ev.plannedQuantity ?? 0,
         ev.status ?? 'draft']
    );
    const eventId = result.insertId || await findExistingEvent(conn, projectId, { ...ev, eventCode });
    const action = result.affectedRows === 1 ? 'add' : 'update';
    if (prior && prior.event_status === 'cancelled' && Number(prior.id) === Number(eventId)) {
        await conn.query('UPDATE planning_events SET created_at = NOW() WHERE id = ?', [eventId]);
        try { await detachProductionOfRevived(conn, eventId); }
        catch (e) { console.warn(`[scheduler-sync] event ${eventId}: production rows of the revived strip not detached: ${e.message}`); }
    }
    return { eventId, action, eventCode };
}

// Backend overlap validation (planner, 2026-12-28, 27SIND006 — see
// overlapRule.mjs): a strip this Save PLACES (new, another line, another start
// or end) on top of a strip already saved on that line is REFUSED — the server
// moves nothing. Before, the incoming strip was shifted behind the strip it
// ran into, up to ten times in a row: on a packed line that stored a January
// strip in March / April. Strips of the same batch are no obstacles (their
// stored dates are about to be rewritten), nor are strips the saving planner's
// board does not show (`visibleIds`). Returns the conflict, or null.
async function overlapConflict(conn, projectId, ev, batchIds, visibleIds, storedById) {
    if (!ev || ev.onHold || !ev.resourceId || !ev.startDate || !ev.endDate) return null;
    const start = new Date(ev.startDate), end = new Date(ev.endDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
    if (ev.id != null && !positionChanged(ev, storedById.get(String(ev.id)))) return null;
    const [rows] = await conn.query(
        `SELECT e.id, e.event_name, e.start_date, e.end_date FROM planning_events e
         JOIN planning_assignments a ON a.event_id = e.id
         WHERE a.resource_id = ? AND e.project_id = ?
           AND e.event_status != 'cancelled'
           AND e.start_date < ? AND e.end_date > ?
         ORDER BY e.start_date LIMIT 200`,
        [ev.resourceId, projectId, end, start]
    );
    const hit = overlapObstacle(ev, rows, { batchIds, visibleIds });
    if (!hit) return null;
    return {
        eventId : ev.id ?? null, eventCode : ev.eventCode ?? null, name : ev.name || storedById.get(String(ev.id ?? ''))?.event_name || null,
        start : ev.startDate, end : ev.endDate, resourceId : ev.resourceId,
        obstacle : hit.id, obstacleName : hit.event_name, obstacleStart : hit.start_date, obstacleEnd : hit.end_date
    };
}

async function lockProjectPlan(conn, projectId) {
    const [projects] = await conn.query('SELECT id FROM planning_projects WHERE id=? FOR UPDATE', [projectId]);
    if (!projects.length) throw new Error('Unknown planning project');
    return projectPlan(conn, projectId, savedOrderCodeOf);
}
async function validateProjectPlan(conn, projectId, before) {
    const after = await projectPlan(conn, projectId, savedOrderCodeOf);
    const conflicts = await checkUnitBudget(conn, before, after, OS_DB, OS_UNIT_MAP);
    if (!conflicts.length) return;
    const x = conflicts[0];
    const error = new Error(`${x.code} · unit ${x.unit}: plan ${x.plan} exceeds allocation ${x.allocated} + 3% (${x.limit}) by ${x.excess}. Check linked orders and Holding Row. Nothing saved.`);
    error.allocation = conflicts;
    throw error;
}

app.post(`${BASE}/projects/:id/scheduler-sync`, async (req, res) => {
    // a browser tab still running a frontend from before the last rule change
    // never saves a board (clientRules.mjs)
    if (!saveAllowed(req.body?.rules, MIN_CLIENT_RULES)) {
        console.warn(`[scheduler-sync] save refused — old frontend (rules ${req.body?.rules ?? 'none'}, required ${MIN_CLIENT_RULES}) by ${String(req.body?.by || '?').slice(0, 60)}`);
        return res.status(409).json({ success : false, oldClient : true, error : OLD_CLIENT_ERROR });
    }
    const projectId = Number(req.params.id);
    const { events = {}, requestId = null, allowConfirmPlanning = false } = req.body || {};
    const visibleIds = Array.isArray(req.body?.visibleIds) ? new Set(req.body.visibleIds.map(String)) : null;
    // 10-day plan lock (Auto Plan): the bars the run had to preserve. This
    // save never rewrites or cancels them — whatever the client sends for
    // them is dropped, so their line, dates and quantity stay as saved.
    // who saves (the planner's user name) — kept with every change-log row of
    // this save, so the bar history (tooltip → Notes) can name the user
    const savedBy = String(req.body?.by || '').trim().slice(0, 60) || null;
    const logData = ev => JSON.stringify(savedBy ? { ...ev, _by : savedBy } : ev);
    const planLock = new Set((Array.isArray(req.body?.planLock) ? req.body.planLock : []).map(String));
    let lockedSkipped = 0;
    const lockedSkippedIds = [];
    if (planLock.size) {
        const keep = e => { if (planLock.has(String(e.id ?? ''))) { lockedSkipped++; lockedSkippedIds.push(String(e.id)); return false; } return true; };
        if (Array.isArray(events.updated)) events.updated = events.updated.filter(keep);
        if (Array.isArray(events.removed)) events.removed = events.removed.filter(keep);
        if (lockedSkipped) console.warn(`[scheduler-sync] 10-day plan lock: ${lockedSkipped} change(s) to locked bar(s) ignored — ids ${lockedSkippedIds.join(', ')}`);
    }

    // Initial projection-planning stage: NEW board blocks for Confirm Orders
    // (rows carrying a planning_orders orderId) are rejected at backend level.
    // The approved replacement workflow updates existing events, which stays allowed;
    // an authorized confirm-planning workflow must send allowConfirmPlanning:true.
    if (!allowConfirmPlanning) {
        const confirmAdds = (events.added || []).filter(ev => ev.orderId != null);
        if (confirmAdds.length) {
            return res.status(403).json({
                success : false,
                error   : 'Confirm Order - not included in the initial projection plan. New confirm blocks are rejected; pass allowConfirmPlanning:true from an authorized workflow.',
                rejected : confirmAdds.map(ev => ({ orderId : ev.orderId, eventCode : ev.eventCode ?? null }))
            });
        }
    }

    const conn = await pool.getConnection();
    let mapped = [];
    let unitParked = [];
    // Lock collisions with the ERP auto-sync (deadlock / lock wait timeout)
    // are transient — retry the whole transaction instead of failing the save
    const RETRYABLE = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);
    for (let attempt = 1; attempt <= 3; attempt++) {
    try {
        mapped = [];
        await conn.beginTransaction();

        // Serialize the before/after check across simultaneous board saves.
        const previousPlan = await lockProjectPlan(conn, projectId);

        // Ids in this batch: their DB rows are stale (about to be rewritten),
        // so they never count as overlap obstacles for each other
        const batchIds = new Set([
            ...(events.updated || []).map(e => String(e.id ?? '')),
            ...(events.removed || []).map(e => String(e.id ?? ''))
        ]);
        // where the batch's strips stand in the DB now — one lookup (a strip
        // saved where it already stands is not checked for overlap)
        const storedById = new Map();
        {
            const ids = [...new Set((events.updated || []).map(e => e.id).filter(v => v != null))];
            for (let i = 0; i < ids.length; i += 500) {
                const part = ids.slice(i, i + 500);
                const [rows] = await conn.query(
                    `SELECT e.id, e.event_name, e.start_date, e.end_date, e.event_status,
                            (SELECT a.resource_id FROM planning_assignments a WHERE a.event_id = e.id LIMIT 1) AS resource_id
                     FROM planning_events e WHERE e.id IN (${part.map(() => '?').join(',')})`, part);
                for (const r of rows) storedById.set(String(r.id), r);
            }
        }
        const overlaps = [];
        for (const ev of [...(events.updated || []), ...(events.added || [])]) {
            const hit = await overlapConflict(conn, projectId, ev, batchIds, visibleIds, storedById);
            if (hit) overlaps.push(hit);
        }
        if (overlaps.length) {
            await conn.rollback();
            conn.release();
            console.warn(`[scheduler-sync] save refused — ${overlaps.length} strip(s) would overlap a saved strip: `
                + overlaps.map(o => `${o.eventId ?? o.eventCode} ↔ ${o.obstacle}`).join('; '));
            return res.status(409).json({ success : false, code : 'OVERLAP', error : overlapMessage(overlaps), overlaps });
        }
        // (kept in the answer for older boards: the server shifts nothing any more)
        const adjusted = [];

        // event_code is UNIQUE. A bar renamed on the board (a split piece, a
        // re-keyed strip) to a code ANOTHER row still holds — mostly a
        // cancelled row of an earlier plan — made the whole Save fail with
        // "Duplicate entry 'EV-…-SEW-2' for key 'event_code'" and the screen's
        // changes were lost (planner, 2026-11-24, 58 changes). The rename is
        // then skipped: the row keeps its own code, everything else of the bar
        // is saved. One lookup for the whole batch (the DB is a WAN hop away).
        const codeOwner = new Map();
        {
            const want = [...new Set((events.updated || []).map(e => e.eventCode).filter(Boolean).map(String))];
            for (let i = 0; i < want.length; i += 500) {
                const part = want.slice(i, i + 500);
                const [rows] = await conn.query(
                    `SELECT id, event_code FROM planning_events WHERE event_code IN (${part.map(() => '?').join(',')})`, part);
                for (const r of rows) codeOwner.set(String(r.event_code), Number(r.id));
            }
        }
        for (const ev of events.updated || []) {
            const holder  = ev.eventCode ? codeOwner.get(String(ev.eventCode)) : undefined;
            const keepOwn = holder !== undefined && holder !== Number(ev.id);
            if (keepOwn) console.warn(`[scheduler-sync] event ${ev.id}: code ${ev.eventCode} is held by event ${holder} — the bar keeps its own code`);
            const newCode = keepOwn ? null : (ev.eventCode ?? null);
            if (newCode) codeOwner.set(String(newCode), Number(ev.id));
            const [oldRows] = await conn.query(
                'SELECT start_date, end_date, duration FROM planning_events WHERE id = ?',
                [ev.id]
            );
            const [upd] = await conn.query(
                `UPDATE planning_events
                 SET start_date = COALESCE(?, start_date),
                     end_date   = COALESCE(?, end_date),
                     duration   = COALESCE(?, duration),
                     planned_quantity = COALESCE(?, planned_quantity),
                     event_status = COALESCE(?, event_status),
                     percent_done = COALESCE(?, percent_done),
                     notes = COALESCE(?, notes),
                     manually_scheduled = IF(? IS NOT NULL, ?, manually_scheduled),
                     planning_order_id = COALESCE(?, planning_order_id),
                     event_code = COALESCE(?, event_code),
                     updated_at = NOW()
                 WHERE id = ?`,
                [ev.startDate ?? null, ev.endDate ?? null, ev.duration ?? null,
                 ev.plannedQuantity ?? null, ev.status ?? null, ev.percentDone ?? null,
                 ev.notes ?? null,
                 ev.manuallyScheduled != null ? (ev.manuallyScheduled ? 1 : 0) : null,
                 ev.manuallyScheduled != null ? (ev.manuallyScheduled ? 1 : 0) : null,
                 ev.orderId ?? null,
                 newCode,
                 ev.id]
            );
            let eventId = ev.id;
            let action = 'update';
            if (!upd.affectedRows && ev.eventCode) {
                const upserted = await upsertPlanningEvent(conn, projectId, ev);
                eventId = upserted.eventId;
                action = upserted.action;
            }
            await upsertEventAssignment(conn, eventId, ev);
            mapped.push({
                orderId   : ev.orderId ?? null,
                eventId,
                eventCode : ev.eventCode ?? null
            });
            await conn.query(
                `INSERT INTO planning_change_logs (project_id, event_id, action_type, old_data, new_data, changed_by, changed_at, ip_address)
                 VALUES (?, ?, ?, ?, ?, 1, NOW(), ?)`,
                [projectId, eventId, action, JSON.stringify(oldRows[0] || {}), logData(ev), req.ip]
            );
        }

        for (const ev of events.added || []) {
            const { eventId, action, eventCode } = await upsertPlanningEvent(conn, projectId, ev);
            await upsertEventAssignment(conn, eventId, ev);
            mapped.push({
                orderId   : ev.orderId ?? null,
                eventId,
                eventCode
            });
            await conn.query(
                `INSERT INTO planning_change_logs (project_id, event_id, action_type, new_data, changed_by, changed_at, ip_address)
                 VALUES (?, ?, ?, ?, 1, NOW(), ?)`,
                [projectId, eventId, action, logData(ev), req.ip]
            );
        }

        // A row re-used by an ADD of this same batch (same event_code: the
        // planner blanked the board and re-planned the order — the upsert
        // above reactivated the old row with the new dates) must not be
        // cancelled again by the REMOVE of the old bar: skipping it keeps the
        // re-planned bar live (before: 472 of 586 re-planned bars vanished)
        const addedCodes = new Set((events.added || []).map(e => String(e.eventCode || '')).filter(Boolean));
        const reusedIds = new Set(mapped.filter(m => m.eventId != null && addedCodes.has(String(m.eventCode || ''))).map(m => Number(m.eventId)));
        for (const ev of events.removed || []) {
            if (reusedIds.has(Number(ev.id))) continue;
            const [[gone]] = await conn.query('SELECT planning_order_id, notes, event_code, planned_quantity FROM planning_events WHERE id = ?', [ev.id]);
            if (gone && addedCodes.has(String(gone.event_code || ''))) continue;
            let ng = {};
            try { ng = JSON.parse(gone?.notes || '{}') || {}; } catch { /* no group */ }
            // a strip that left the board FINISHED (Mark strip complete, or its
            // production reached the plan quantity) — not one the planner unplanned
            const done = !!ev.complete && !!gone;
            if (done) {
                await conn.query("UPDATE planning_events SET event_status = 'cancelled', notes = ?, updated_at = NOW() WHERE id = ?",
                    [JSON.stringify(stripDoneNotes(ng, { by : savedBy, at : new Date().toISOString(), qty : gone.planned_quantity })), ev.id]);
            }
            else await conn.query("UPDATE planning_events SET event_status = 'cancelled', updated_at = NOW() WHERE id = ?", [ev.id]);
            if (gone) {
                const rowIds = [gone.planning_order_id, ...(Array.isArray(ng.idList) ? ng.idList : [])];
                if (done) await completeStripRows(conn, rowIds);
                else await releaseOrderRows(conn, rowIds);
            }
            await conn.query(
                `INSERT INTO planning_change_logs (project_id, event_id, action_type, new_data, reason, changed_by, changed_at, ip_address)
                 VALUES (?, ?, 'remove', ?, ?, 1, NOW(), ?)`,
                [projectId, ev.id, savedBy ? JSON.stringify({ _by : savedBy }) : null, done ? STRIP_DONE_REASON : null, req.ip]
            );
        }

        // a strip written onto a line of a unit its order has left (a board
        // opened before the ERP moved it) is saved on the Holding Row instead
        unitParked = await parkMovedStrips(conn, { ids : mapped.map(m => m.eventId), erpSewn : erpSewnStrips, release : releaseOrderRows, tag : 'save' });

        await validateProjectPlan(conn, projectId, previousPlan);
        await conn.commit();
        conn.release();
        return res.json({ success : true, requestId, revision : bumpRev(projectId), mapped, adjusted, lockedSkipped, lockedSkippedIds, unitParked });
    }
    catch (e) {
        try {
            await conn.rollback();
        }
        catch { /* connection already gone - nothing to roll back on */ }
        if (RETRYABLE.has(e.code) && attempt < 3) {
            console.warn(`[scheduler-sync] ${e.code} — retrying save (attempt ${attempt + 1}/3)`);
            await new Promise(r => setTimeout(r, 1500 * attempt));
            continue;
        }
        conn.release();
        return res.status(e.allocation ? 409 : 500).json({ success : false, error : e.message, allocation : e.allocation });
    }
    }
});

// --------------------------------------------------------------------------
// Calendar configuration (document 4.7 / 4.8): one row per weekday
// Payload: { name, days : { 0..6 : { start:'08:00', hours:'10:00', ot:'02:00' } } }
// --------------------------------------------------------------------------
// Date-specific working-hour overrides (Change working hours dialog) —
// shared by every planner and every machine. Stored in
// planning_calendar_intervals without a schema change: interval_type
// 'overtime', recurrent_rule 'DATE_OVERRIDE', start_date = the date,
// interval_name 'HOURS=<h>' (0 = that date is off).
const CAL_OVERRIDE = 'DATE_OVERRIDE';
// Every active factory calendar (one per production unit) with its weekly
// rows — the Change working hours dialog lets a planner pick the unit
app.get(`${BASE}/calendars`, async (req, res) => {
    try {
        const [rows] = await pool.query(
            `SELECT c.id, c.unit_id, c.calendar_code, c.calendar_name, i.interval_type, i.recurrent_rule,
                    i.weekday_no, i.start_time, i.end_time, i.interval_name
               FROM planning_calendars c
               LEFT JOIN planning_calendar_intervals i ON i.calendar_id = c.id
              WHERE c.active = TRUE AND (i.recurrent_rule IS NULL OR i.recurrent_rule <> 'DATE_OVERRIDE')
              ORDER BY c.id`);
        const byId = new Map();
        for (const r of rows) {
            if (!byId.has(r.id)) byId.set(r.id, { id : r.id, unitId : r.unit_id, unitName : unitLabel(r.unit_id), name : r.calendar_name, rows : [] });
            byId.get(r.id).rows.push(r);
        }
        res.json({ success : true, calendars : [...byId.values()] });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

app.get(`${BASE}/calendars/:id/overrides`, async (req, res) => {
    try {
        // resource_id NULL = the whole unit calendar; set = that one sewing
        // line only (Change working hours → Selected lines)
        const [rows] = await pool.query(
            `SELECT resource_id AS r, DATE_FORMAT(start_date, '%Y-%m-%d') AS d, interval_name AS n
             FROM planning_calendar_intervals WHERE calendar_id = ? AND recurrent_rule = ?`,
            [Number(req.params.id), CAL_OVERRIDE]);
        const overrides = {}, lineOverrides = {};
        for (const r of rows) {
            const h = Number(String(r.n || '').replace(/^HOURS=/, ''));
            if (!r.d || !Number.isFinite(h)) continue;
            if (r.r) (lineOverrides[r.r] ||= {})[r.d] = h;
            else overrides[r.d] = h;
        }
        res.json({ success : true, overrides, lineOverrides });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});
app.put(`${BASE}/calendars/:id/overrides`, async (req, res) => {
    const calId = Number(req.params.id);
    const ov  = req.body?.overrides || {};
    // { resourceId : { date : hours } } — omitted = the line rows stay as they are
    const lov = req.body?.lineOverrides && typeof req.body.lineOverrides === 'object' ? req.body.lineOverrides : null;
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        await conn.query(
            `DELETE FROM planning_calendar_intervals WHERE calendar_id = ? AND recurrent_rule = ?${lov ? '' : ' AND resource_id IS NULL'}`,
            [calId, CAL_OVERRIDE]);
        // One multi-row INSERT per 500 rows — a row-by-row insert of a
        // calendar's ~1,200 override dates took 60–70 s against the remote DB,
        // so Change working hours looked stuck (planner, 2026-11-22:
        // "cannot update, not smooth")
        const rows = [];
        const add = (rid, d, h) => {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(Number(h)) || Number(h) < 0 || Number(h) > 24) return;
            rows.push([calId, rid, 'overtime', `HOURS=${Number(h)}`, CAL_OVERRIDE, `${d} 00:00:00`, `${d} 23:59:59`]);
        };
        for (const [d, h] of Object.entries(ov)) add(null, d, h);
        if (lov) {
            for (const [rid, map] of Object.entries(lov)) {
                if (!(Number(rid) > 0) || !map || typeof map !== 'object') continue;
                for (const [d, h] of Object.entries(map)) add(Number(rid), d, h);
            }
        }
        for (let i = 0; i < rows.length; i += 500) {
            const chunk = rows.slice(i, i + 500);
            await conn.query(
                `INSERT INTO planning_calendar_intervals
                    (calendar_id, resource_id, interval_type, interval_name, recurrent_rule, start_date, end_date, created_at, updated_at)
                 VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, NOW(), NOW())').join(',')}`,
                chunk.flat());
        }
        const n = rows.length;
        await conn.commit();
        res.json({ success : true, saved : n });
    }
    catch (e) {
        try { await conn.rollback(); } catch { /* gone */ }
        res.status(500).json({ success : false, error : e.message });
    }
    finally { conn.release(); }
});

app.put(`${BASE}/calendars/:id`, async (req, res) => {
    const calId = Number(req.params.id);
    const { days = {}, name = null } = req.body || {};
    const toMin = t => {
        const [h, m] = String(t || '0').split(':').map(Number);
        return (h || 0) * 60 + (m || 0);
    };
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        // weekly pattern only — the date overrides (DATE_OVERRIDE rows) stay
        await conn.query("DELETE FROM planning_calendar_intervals WHERE calendar_id = ? AND (recurrent_rule IS NULL OR recurrent_rule <> 'DATE_OVERRIDE')", [calId]);
        let workingDays = 0, maxHours = 0;
        for (const [d, c] of Object.entries(days)) {
            const hrs = toMin(c.hours) / 60;
            if (hrs > 0) {
                workingDays++;
                maxHours = Math.max(maxHours, hrs);
            }
            const endMin = (toMin(c.start) + toMin(c.hours)) % 1440;
            const fmt = mm => `${String(Math.floor(mm / 60)).padStart(2, '0')}:${String(mm % 60).padStart(2, '0')}:00`;
            await conn.query(
                `INSERT INTO planning_calendar_intervals
                    (calendar_id, interval_type, interval_name, weekday_no, start_time, end_time, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, NOW())`,
                [calId, hrs > 0 ? 'working' : 'non_working', `OT=${c.ot || '00:00'}`,
                 Number(d), fmt(toMin(c.start)), fmt(endMin)]
            );
        }
        await conn.query(
            'UPDATE planning_calendars SET calendar_name = COALESCE(?, calendar_name), hours_per_day = ?, days_per_week = ?, updated_at = NOW() WHERE id = ?',
            [name, maxHours, workingDays, calId]
        );
        await conn.commit();
        res.json({ success : true, workingDays, maxHours });
    }
    catch (e) {
        try {
            await conn.rollback();
        }
        catch { /* connection already gone */ }
        res.status(500).json({ success : false, error : e.message });
    }
    finally {
        conn.release();
    }
});

// --------------------------------------------------------------------------
// Daily production update (day_production_update_plan): line-wise actual
// output per strip per day. Upsert on (event_ref, save_date).
// --------------------------------------------------------------------------
app.get(`${BASE}/production-updates`, async (req, res) => {
    try {
        // a What-if copy on screen: its frozen production rows, never the live table
        if (req.query.whatif) {
            const user = await whatIfUser(req.query.by);
            const [[wrow]] = await pool.query('SELECT id, created_by, frozen FROM planning_whatif_dbs WHERE id = ? AND deleted_at IS NULL', [Number(req.query.whatif)]);
            if (!user || !wrow || !whatIfSees(user, wrow)) return res.status(403).json({ success : false, error : 'What-if database not available' });
            let frozen = null;
            try { frozen = wrow.frozen ? JSON.parse(wrow.frozen) : null; } catch { frozen = null; }
            if (frozen) return res.json({ success : true, rows : frozen.production || [], whatIf : wrow.id, frozen : true });
            // a copy taken before freezing existed: live rows (as before)
        }
        const [rows] = await pool.query(
            `SELECT id, event_id, event_ref, unit, floor, line, operation_type,
                    style, order_no, po_number, color, order_qty, day_plan_qty,
                    prod_qty, save_date
             FROM day_production_update_plan
             ORDER BY save_date, line`
        );
        res.json({ success : true, rows });
    }
    catch (e) {
        res.status(500).json({ success : false, error : e.message });
    }
});

// Daily production update — the bars running on a date on the lines of the
// given units, read from the SAVED plan (for the boards the dialog's user may
// write but has not open). Same hygiene as the board: cancelled / completed
// bars, retired orders and bars that belong to another unit than the line's
// board are left out. dayPlanQty is the production model's ESTIMATE for the
// date (the open board shows its own exact figure).
app.get(`${BASE}/production-day-bars`, async (req, res) => {
    try {
        const date = String(req.query.date || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ success : false, error : 'date=YYYY-MM-DD required' });
        const units = String(req.query.units || '').split(',').map(Number).filter(u => u > 0);
        if (!units.length) return res.json({ success : true, rows : [] });
        const ph = units.map(() => '?').join(',');
        const dayStart = `${date} 00:00:00`, dayEnd = `${date} 23:59:59`;
        const [[lineRows], [calRows], [ovRows], [profRows], [lcRows], [evRows], [madeRows], completed] = await Promise.all([
            pool.query(
                `SELECT id, resource_name AS name, unit_id, floor_id, manpower, default_efficiency AS eff, working_hours_per_day AS hours
                   FROM planning_resources
                  WHERE active = TRUE AND resource_type = 'sewing_line' AND unit_id IN (${ph}) AND resource_code NOT LIKE 'HOLD-%'
                  ORDER BY unit_id, sort_order, id`, units),
            pool.query(
                `SELECT c.unit_id, i.interval_type, i.weekday_no, i.start_time, i.end_time
                   FROM planning_calendars c JOIN planning_calendar_intervals i ON i.calendar_id = c.id
                  WHERE c.active = TRUE AND i.weekday_no IS NOT NULL
                    AND (i.recurrent_rule IS NULL OR i.recurrent_rule <> ?)`, [CAL_OVERRIDE]),
            pool.query(
                `SELECT c.unit_id, i.resource_id, DATE_FORMAT(i.start_date, '%Y-%m-%d') AS d, i.interval_name AS n
                   FROM planning_calendar_intervals i JOIN planning_calendars c ON c.id = i.calendar_id
                  WHERE i.recurrent_rule = ? AND i.start_date BETWEEN DATE_SUB(?, INTERVAL 120 DAY) AND DATE_ADD(?, INTERVAL 30 DAY)`, [CAL_OVERRIDE, date, date]),
            pool.query('SELECT line, product_type, efficiency_pct FROM efficiency_profile'),
            pool.query('SELECT curve_name, period_days, unit_id, day_number, efficiency_pct FROM learning_curve ORDER BY curve_name, day_number'),
            // bars on those lines around the date: the ones running on the date
            // are the rows, the earlier ones decide the Build up ramp
            pool.query(
                `SELECT e.id, e.event_code, e.event_name, e.start_date, e.end_date, e.planned_quantity, e.event_status, e.notes,
                        pa.resource_id,
                        COALESCE(o.buyer_name, p.buyer_name) AS buyer_name, COALESCE(o.style_no, p.style_no) AS style_no,
                        o.po_number, COALESCE(o.order_code, p.order_code) AS order_code, COALESCE(o.color, p.color) AS color,
                        COALESCE(o.smv, p.smv) AS smv, COALESCE(o.product_category, p.product_category) AS product_category,
                        COALESCE(o.prod_unit, o.unit_id) AS order_prod_unit, COALESCE(p.prod_unit, p.unit_id) AS proj_prod_unit
                   FROM planning_events e
                   JOIN planning_assignments pa ON pa.event_id = e.id AND pa.is_primary = 1
                   JOIN planning_resources pr ON pr.id = pa.resource_id AND pr.resource_type = 'sewing_line' AND pr.unit_id IN (${ph})
                   LEFT JOIN planning_orders o ON o.id = e.planning_order_id
                   LEFT JOIN planning_orders p ON e.planning_order_id IS NULL AND e.event_code LIKE 'ev-proj:%'
                        AND p.id = (SELECT x.id FROM planning_orders x
                                     WHERE x.order_code = REGEXP_REPLACE(SUBSTRING(e.event_code, 9), '-[0-9]{1,2}$', '')
                                     ORDER BY (x.erp_po_id LIKE 'proj-%') DESC, x.id LIMIT 1)
                  WHERE e.event_status NOT IN ('cancelled', 'completed')
                    AND e.start_date <= ? AND e.end_date >= DATE_SUB(?, INTERVAL 45 DAY)`, [...units, dayEnd, dayStart]),
            // production already made per bar (ERP-synced and hand-entered rows, every unit)
            pool.query(
                `SELECT SUBSTRING_INDEX(event_ref, ':po', 1) AS ref, SUM(prod_qty) AS made
                   FROM day_production_update_plan
                  WHERE event_ref LIKE 'db-%'
                  GROUP BY SUBSTRING_INDEX(event_ref, ':po', 1)`),
            completedOrderCodes()
        ]);
        const lineById = new Map(lineRows.map(l => [Number(l.id), l]));
        const made = new Map(madeRows.map(r => [String(r.ref), Number(r.made) || 0]));
        const profiles = {};
        for (const r of profRows) (profiles[r.line] ||= {})[r.product_type] = Number(r.efficiency_pct) || 0;
        const ctxByUnit = {};
        for (const u of units) ctxByUnit[u] = { cal : buildCalendar(calRows, ovRows, u), profiles, curve : pickCurve(lcRows, u) };
        const projCode = ec => (String(ec || '').startsWith('ev-proj:') ? String(ec).slice(8).replace(/-\d{1,2}$/, '') : null);
        // the bar's board — the same rule as scheduler-data (barUnit.mjs)
        const rowUnitOf = e => e.order_prod_unit ?? e.proj_prod_unit ?? null;
        const lineUnitOf = e => lineById.get(Number(e.resource_id))?.unit_id ?? null;
        const sewnOnLine = await sewnMovedStrips(evRows
            .filter(e => movedOffLine({ rowUnit : rowUnitOf(e), lineUnit : lineUnitOf(e) })).map(e => e.id));
        const unitOf = (e, n) => {
            return barBoardUnit({ rowUnit : rowUnitOf(e), notesUnit : n.unit, lineUnit : lineUnitOf(e),
                sewn : sewnOnLine.has(Number(e.id)) });
        };
        const bars = [];
        for (const e of evRows) {
            const L = lineById.get(Number(e.resource_id));
            if (!L) continue;
            const code = e.order_code || projCode(e.event_code);
            if (code && completed.has(code)) continue;
            let notes = {};
            try { notes = JSON.parse(e.notes || '{}') || {}; } catch { /* legacy notes */ }
            if (unitOf(e, notes) !== Number(L.unit_id)) continue;          // shown on another unit's board, not this line's
            bars.push({ e, L, code, stripEff : notes.stripEff, productType : e.product_category, style : e.style_no, start : e.start_date, end : e.end_date, id : e.id });
        }
        const byLine = new Map();
        for (const b of bars) (byLine.get(b.L.id) || byLine.set(b.L.id, []).get(b.L.id)).push(b);
        const d0 = new Date(`${date}T00:00:00`), d1 = new Date(`${date}T23:59:59`);
        const rows = [];
        for (const b of bars) {
            const s = new Date(b.start), en = new Date(b.end);
            if (!(s <= d1 && en >= d0)) continue;                    // not running on the date
            const e = b.e, L = b.L;
            const ref = `db-${e.id}`;
            const buyer = e.buyer_name || (projCode(e.event_code) && String(e.event_name || '').includes('|') ? String(e.event_name).split('|')[0].trim() : '') || '';
            const qty = Number(e.planned_quantity) || 0;
            const sim = simulateBar(ctxByUnit[Number(L.unit_id)], { id : L.id, name : L.name, manpower : L.manpower, eff : L.eff, hours : L.hours },
                { start : b.start, end : b.end, stripEff : b.stripEff, qty, made : made.get(ref) || 0, smv : e.smv, productType : b.productType, buyer, style : b.style,
                    prevKey : prevRunKey(byLine.get(L.id), b.start, e.id) }, date);
            rows.push({
                eventId : e.id, eventRef : ref,
                unitId : Number(L.unit_id), unit : unitLabel(L.unit_id),
                floor : L.floor_id != null ? `F${L.floor_id}` : '—', line : L.name, lineDbId : L.id,
                buyer, style : e.style_no || '', order : b.code || '', po : e.po_number || '', color : e.color || '',
                orderQty : qty, made : made.get(ref) || 0, dayPlanQty : sim.days.get(date) || 0,
                start : e.start_date, end : e.end_date, status : e.event_status, ramp : sim.ramp
            });
        }
        rows.sort((a, b) => a.unitId - b.unitId || String(a.line).localeCompare(String(b.line)) || String(a.po).localeCompare(String(b.po)));
        res.json({ success : true, date, units, rows });
    }
    catch (e) {
        res.status(500).json({ success : false, error : e.message });
    }
});

app.post(`${BASE}/production-updates`, async (req, res) => {
    const rows = req.body?.rows || [];
    if (!rows.length) return res.json({ success : true, saved : 0 });
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        for (const r of rows) {
            // the planner's figure for a bar / an ERP-only order on a date
            // REPLACES what the ERP sync wrote for it that day (its per-PO
            // rows, the rows booked on other lines) — the dialog shows one
            // figure per bar and the saved table must read the same; the next
            // ERP sync of that date writes the ERP's figures back
            const ref = String(r.eventRef || '');
            if (ref && !/:po\d+/.test(ref) && r.saveDate) {
                await conn.query(
                    `DELETE FROM day_production_update_plan WHERE save_date = ? AND event_ref LIKE CONCAT(?, ':po%')`,
                    [r.saveDate, ref]);
            }
            await conn.query(
                `INSERT INTO day_production_update_plan
                    (event_id, event_ref, unit, floor, line, operation_type, style,
                     order_no, po_number, color, order_qty, day_plan_qty, prod_qty,
                     save_date, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
                 ON DUPLICATE KEY UPDATE
                    prod_qty = VALUES(prod_qty),
                    day_plan_qty = VALUES(day_plan_qty),
                    order_qty = VALUES(order_qty),
                    line = VALUES(line),
                    floor = VALUES(floor),
                    updated_at = NOW()`,
                [r.eventId ?? null, String(r.eventRef), r.unit ?? null, r.floor ?? null,
                 r.line ?? null, r.operationType ?? 'Sewing', r.style ?? null,
                 r.orderNo ?? null, r.po ?? null, r.color ?? null,
                 Number(r.orderQty) || 0, Number(r.dayPlanQty) || 0,
                 Number(r.prodQty) || 0, r.saveDate]
            );
        }
        await conn.commit();
        res.json({ success : true, saved : rows.length });
    }
    catch (e) {
        try {
            await conn.rollback();
        }
        catch { /* connection already gone */ }
        res.status(500).json({ success : false, error : e.message });
    }
    finally {
        conn.release();
    }
});

// --------------------------------------------------------------------------
// efficiency_profile: line + product type -> efficiency % (and avg SMV of
// planned strips of that product on the line). Upsert on (line, product_type).
// --------------------------------------------------------------------------
// Persist line efficiency and daily working hours to planning_resources so
// they survive reloads — profile _Default IS the line efficiency.
// capacity_minutes_per_day is recomputed as manpower × hours × 60 × eff%.
// Holding Row capacity: upsert the hidden 'HOLD-<unit>' resource row
app.post(`${BASE}/resources/holding`, async (req, res) => {
    const b = req.body || {};
    const unit = Number(b.unitId) || 3;
    const mp = Number(b.manpower), eff = Number(b.eff), hrs = Number(b.hours);
    if (!(mp >= 0 && mp <= 5000) || !(eff > 0 && eff <= 200) || !(hrs > 0 && hrs <= 24)) {
        return res.status(400).json({ success : false, error : 'manpower 0–5000, efficiency 1–200, hours 1–24' });
    }
    const cap = Math.round(mp * hrs * 60 * eff / 100 * 100) / 100;
    try {
        const code = `HOLD-${unit}`;
        const [[row]] = await pool.query('SELECT id FROM planning_resources WHERE resource_code = ? LIMIT 1', [code]);
        if (row) {
            await pool.query(
                `UPDATE planning_resources SET manpower = ?, default_efficiency = ?, working_hours_per_day = ?,
                        capacity_minutes_per_day = ?, updated_at = NOW() WHERE id = ?`, [mp, eff, hrs, cap, row.id]);
        }
        else {
            await pool.query(
                `INSERT INTO planning_resources
                    (resource_code, resource_name, resource_type, unit_id, default_efficiency, manpower, machine_count,
                     capacity_minutes_per_day, working_hours_per_day, active, sort_order, created_at, updated_at)
                 VALUES (?, 'Holding Row', 'sewing_line', ?, ?, ?, 0, ?, ?, 0, 0, NOW(), NOW())`,
                [code, unit, eff, mp, cap, hrs]);
        }
        res.json({ success : true, manpower : mp, eff, hours : hrs, availMin : cap });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

app.post(`${BASE}/resources/efficiency`, async (req, res) => {
    const updates = Array.isArray(req.body?.updates) ? req.body.updates : [];
    const valid = updates.filter(u =>
        Number.isFinite(Number(u.resourceId)) && Number(u.eff) > 0 && Number(u.eff) <= 200
        && (u.hours == null || (Number(u.hours) > 0 && Number(u.hours) <= 24))
        && (u.manpower == null || (Number(u.manpower) > 0 && Number(u.manpower) <= 1000)));
    if (!valid.length) return res.json({ success : true, saved : 0 });
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        for (const u of valid) {
            await conn.query(
                `UPDATE planning_resources SET
                     default_efficiency    = ?,
                     manpower              = COALESCE(?, manpower),
                     working_hours_per_day = COALESCE(?, working_hours_per_day),
                     capacity_minutes_per_day = ROUND(
                         COALESCE(?, manpower) * COALESCE(?, working_hours_per_day, 10) * 60 * ? / 100, 2),
                     updated_at = NOW()
                 WHERE id = ? AND resource_type = 'sewing_line'`,
                [Number(u.eff),
                 u.manpower != null ? Number(u.manpower) : null,
                 u.hours != null ? Number(u.hours) : null,
                 u.manpower != null ? Number(u.manpower) : null,
                 u.hours != null ? Number(u.hours) : null,
                 Number(u.eff),
                 Number(u.resourceId)]
            );
        }
        await conn.commit();
        res.json({ success : true, saved : valid.length });
    }
    catch (e) {
        await conn.rollback();
        res.status(500).json({ success : false, error : e.message });
    }
    finally { conn.release(); }
});

// Every unit's sewing lines (Setup dialogs list all units, not only the open board)
// ?all=1 → the switched-off lines too (active = 0; never the hidden HOLD-<unit>
// rows) — the Lines tab lists them greyed with their on/off switch
app.get(`${BASE}/lines`, async (req, res) => {
    const all = String(req.query.all || '') === '1';
    try {
        const [rows] = await pool.query(
            `SELECT id, resource_code, resource_name, unit_id, floor_id, manpower, machine_count,
                    default_efficiency, working_hours_per_day, sort_order, active
               FROM planning_resources WHERE resource_type = 'sewing_line'
                AND ${all ? "resource_code NOT LIKE 'HOLD-%'" : 'active = 1'}
              ORDER BY unit_id, sort_order, id`);
        res.json({ success : true, rows : rows.map(r => ({ ...r, active : Number(r.active) !== 0, unit_name : unitLabel(r.unit_id) })) });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

// Switch a sewing line on / off (planning_resources.active). An inactive
// line is not loaded by any board (scheduler-data reads active = TRUE), so a
// line is switched off only while it holds no bar that still has work in
// front of it — the planner moves those first. Permission: Planning Manager,
// or the 'perm:lines' token (Settings → users & permissions).
app.post(`${BASE}/resources/active`, async (req, res) => {
    const b = req.body || {};
    const id = Number(b.resourceId);
    const on = !!b.active;
    const by = String(b.by || '').trim();
    if (!(id > 0)) return res.status(400).json({ success : false, error : 'resourceId required' });
    try {
        if (!(await userHasPermToken(by, 'perm:lines'))) {
            return res.status(403).json({ success : false, error : 'No permission to switch lines on / off (Settings → users & permissions → Lines on/off)' });
        }
        const [[line]] = await pool.query(
            `SELECT id, resource_code, resource_name, unit_id, active FROM planning_resources
              WHERE id = ? AND resource_type = 'sewing_line' AND resource_code NOT LIKE 'HOLD-%'`, [id]);
        if (!line) return res.status(404).json({ success : false, error : 'Line not found' });
        if (!on) {
            const [[k]] = await pool.query(
                `SELECT COUNT(*) AS n FROM planning_events e
                   JOIN planning_assignments a ON a.event_id = e.id
                  WHERE a.resource_id = ? AND e.event_status NOT IN ('completed', 'cancelled') AND e.end_date >= CURDATE()`, [id]);
            if (Number(k?.n) > 0) {
                return res.status(409).json({ success : false, bars : Number(k.n),
                    error : `${line.resource_name} still holds ${k.n} planned bar(s) (today or later) — move them to another line and Save first, then switch the line off` });
            }
        }
        await pool.query('UPDATE planning_resources SET active = ?, updated_at = NOW() WHERE id = ?', [on ? 1 : 0, id]);
        console.log(`[lines] ${line.resource_name} (${line.resource_code}, unit ${line.unit_id}) switched ${on ? 'ON' : 'OFF'} by ${by}`);
        res.json({ success : true, id, active : on, unitId : line.unit_id, name : line.resource_name });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

app.get(`${BASE}/efficiency-profiles`, async (req, res) => {
    try {
        const [rows] = await pool.query(
            `SELECT id, line, profile_name, product_type, efficiency_pct, smv
             FROM efficiency_profile ORDER BY line, product_type`
        );
        res.json({ success : true, rows });
    }
    catch (e) {
        res.status(500).json({ success : false, error : e.message });
    }
});

app.post(`${BASE}/efficiency-profiles`, async (req, res) => {
    const rows = req.body?.rows || [];
    if (!rows.length) return res.json({ success : true, saved : 0 });
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        for (const r of rows) {
            await conn.query(
                `INSERT INTO efficiency_profile
                    (line, profile_name, product_type, efficiency_pct, smv,
                     created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, NOW(), NOW())
                 ON DUPLICATE KEY UPDATE
                    profile_name = VALUES(profile_name),
                    efficiency_pct = VALUES(efficiency_pct),
                    smv = VALUES(smv),
                    updated_at = NOW()`,
                [String(r.line), r.profileName ?? null, String(r.productType),
                 Number(r.efficiency) || 0, r.smv == null ? null : Number(r.smv)]
            );
        }
        await conn.commit();
        res.json({ success : true, saved : rows.length });
    }
    catch (e) {
        try {
            await conn.rollback();
        }
        catch { /* connection already gone */ }
        res.status(500).json({ success : false, error : e.message });
    }
    finally {
        conn.release();
    }
});

// --------------------------------------------------------------------------
// learning_curve: build up curves - one row per curve day with efficiency %.
// The whole set is replaced on save (curves can be renamed / deleted).
// --------------------------------------------------------------------------
// learning_curve.is_default: the curve a unit's board applies on a product /
// style change (one per unit, one shared) — chosen in Build up curves →
// ★ Default; added to the table on first use
let lcDefaultColumnReady = false;
async function ensureLearningCurveDefaultColumn() {
    if (lcDefaultColumnReady) return;
    await pool.query('ALTER TABLE learning_curve ADD COLUMN IF NOT EXISTS is_default TINYINT(1) NOT NULL DEFAULT 0');
    lcDefaultColumnReady = true;
}
app.get(`${BASE}/learning-curves`, async (req, res) => {
    try {
        await ensureLearningCurveDefaultColumn();
        const [rows] = await pool.query(
            `SELECT id, curve_name, period_days, unit_id, day_number, efficiency_pct, is_default
             FROM learning_curve ORDER BY curve_name, day_number`
        );
        res.json({ success : true, rows });
    }
    catch (e) {
        res.status(500).json({ success : false, error : e.message });
    }
});

app.post(`${BASE}/learning-curves`, async (req, res) => {
    const rows = req.body?.rows || [];
    const conn = await pool.getConnection();
    try {
        await ensureLearningCurveDefaultColumn();
        await conn.beginTransaction();
        await conn.query('DELETE FROM learning_curve');
        for (const r of rows) {
            await conn.query(
                `INSERT INTO learning_curve
                    (curve_name, period_days, unit_id, day_number, efficiency_pct, is_default,
                     created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, NOW(), NOW())`,
                [String(r.curveName), Number(r.periodDays) || 1,
                 // unit_id NULL = the curve serves every unit's board
                 Number(r.unitId) > 0 ? Number(r.unitId) : null,
                 Number(r.dayNumber) || 1, Number(r.efficiency) || 0, r.isDefault ? 1 : 0]
            );
        }
        await conn.commit();
        res.json({ success : true, saved : rows.length });
    }
    catch (e) {
        try {
            await conn.rollback();
        }
        catch { /* connection already gone */ }
        res.status(500).json({ success : false, error : e.message });
    }
    finally {
        conn.release();
    }
});

// --------------------------------------------------------------------------
// ERP order sync: pull from cuttingedgedb (mr_purchase_order + mr_order_entry
//   + mr_buyer + mr_style + mr_product_type + mr_material_color)
// Filter: order_delivery_date >= ERP_CUTOFF
// GET  /sync-erp-orders?since=YYYY-MM-DD  (preview, no write)
// POST /sync-erp-orders                   (upsert into planning_orders)
// --------------------------------------------------------------------------
const ERP_DB     = 'cuttingedgedb';
// Sub-contract "OS" orders: rows from mbm_os.os_orders (matched to
// mr_order_entry via mr_order_id + mr_order_code) showing the OS order
// code / style / qty (the unit's own share). os_orders.os_unit_id refers to
// mbm_os.os_units — NOT hr_unit: os_units 20 = ABSOLUTE QUALITYWEAR LTD
// (AQL, fty AQL-3) = planning production unit 3, so its OS orders belong on
// the AQL board and display AQL (never hr_unit 20 = MCON). Same for
// os_units 19 = MBM (prod unit 1) and 48 = CEIL (prod unit 2) — the
// "Outside Orders" rule of the ERP running-month report (2026-11-08).
const OS_DB       = 'mbm_os';
const OS_UNIT_MAP = { 19 : 1, 48 : 2, 20 : 3 };  // os_units.id → planning prod unit (hr)
const OS_UNIT_IDS = Object.keys(OS_UNIT_MAP).map(Number);
const osUnitsForProdUnit = pu => OS_UNIT_IDS.filter(id => OS_UNIT_MAP[id] === Number(pu));
// SEWING SMV OF AN ORDER (planner, 2026-12-29): the ERP keeps one production
// SMV per unit in mr_style.unit_wise_production_smv — JSON {"mbm","ceil","aql"}.
// The order takes the figure of the unit that PRODUCES it; a unit without a
// figure (0 / no JSON) takes the style's PRODUCTION SMV, and only then the
// style SMV (planner, 2026-12-30: style 00AFB, production SMV 30.06 entered
// for MBM only — its CEIL orders read the style SMV 37).
const UNIT_SMV_KEY = { 1 : 'mbm', 2 : 'ceil', 3 : 'aql' };
// (ROUND: the two style columns are FLOAT — 30.06 would read 30.0599994659…)
const smvSql = (unitExpr, pairs, s = 's') => `ROUND(COALESCE(NULLIF(CASE ${unitExpr} ${pairs.map(([u, k]) => `WHEN ${Number(u)} THEN JSON_VALUE(${s}.unit_wise_production_smv, '$.${k}')`).join(' ')} END + 0, 0), NULLIF(${s}.production_smv, 0), NULLIF(${s}.stl_smv, 0), 0), 4)`;
// mr_order_entry order (alias oe) / os_orders order (alias o, its OS unit mapped to the planning unit)
const MR_SMV_SQL = smvSql('COALESCE(oe.prod_unit, oe.unit_id)', Object.entries(UNIT_SMV_KEY));
const OS_SMV_SQL = smvSql('o.os_unit_id', Object.entries(OS_UNIT_MAP).filter(([, u]) => UNIT_SMV_KEY[u]).map(([o, u]) => [o, UNIT_SMV_KEY[u]]));
// Delivery cut-off: orders (projection AND confirm, every unit) whose
// delivery is BEFORE this date are out of the plan — not in the Orders
// list, not in the unplanned pool, not synced, and their bars leave every
// board (retired by board hygiene). 2026-10-09 = "08/10/26 and before
// hidden" (user, 2026-10-17). Override with ERP_CUTOFF=YYYY-MM-DD.
// a DATE column as YYYY-MM-DD, whether the driver hands back a Date or a string
const ymdStr = d => d instanceof Date
    ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    : String(d || '').slice(0, 10);
const ERP_CUTOFF = /^\d{4}-\d{2}-\d{2}$/.test(process.env.ERP_CUTOFF || '') ? process.env.ERP_CUTOFF : '2026-10-09';
// Orders that are not production orders stay out of the plan (list, sync,
// boards): order qty 0 = dropped / cancelled in ERP; mr_order_entry.order_type
// 2 sample, 6 sample courier, 7 2nd quality (1 bulk, 3 combine, 5 SMS,
// 4 chemical, 8 liability, 9 excess, 10 replenishment, 11 development, 99 dummy).
// This is what makes a saved bar stale, NOT what is offered for planning: SMS
// and other types left the Orders list and the pool on 2026-12-05, but their
// bars are NOT retired here (2026-11-17: 448 CEIL SMS bars planned by Auto
// plan vanished 11 min later)
const ERP_SKIP_TYPES = [2, 6, 7];
const erpOrderOk = (alias = 'oe') => {
    const a = alias ? `${alias}.` : '';
    return `${a}order_qty > 0 AND COALESCE(${a}order_type, 1) NOT IN (${ERP_SKIP_TYPES.join(',')})`;
};
// The ORDERS LIST (/all-orders): order qty > 0, order_type bulk or
// replenishment (planner, 2026-12-05 — orderSources.mjs; before: bulk,
// combine, SMS), not TBA (is_tba = 0) and a planning production unit
// (1 MBM, 2 CEIL, 3 AQL). The unplanned pool and the projection feed follow
// the same types. The sync and the board hygiene keep erpOrderOk above, so no
// live bar is retired by this rule (strips of other types, GSL / unit-16 and
// TBA orders stay on the boards).
const ERP_LIST_UNITS = [1, 2, 3];
const erpListOk = (alias = 'oe') => {
    const a = alias ? `${alias}.` : '';
    return `${a}order_qty > 0 AND COALESCE(${a}order_type, 1) IN (${LIST_ORDER_TYPES.join(',')})`
        + ` AND COALESCE(${a}is_tba, 0) = 0 AND ${a}prod_unit IN (${ERP_LIST_UNITS.join(',')})`;
};
// same rule for a confirm group, judged from the pre-fetched mr_order_entry
// row (an order unknown to ERP — e.g. an OS order — is not judged here)
const erpListOkRow = o => Number(o.order_qty) > 0
    && listTypeOk(o.order_type)
    && Number(o.is_tba ?? 0) === 0
    && ERP_LIST_UNITS.includes(Number(o.prod_unit))
    && mrSourceOkRow(o);

// --------------------------------------------------------------------------
// ONE SOURCE PER BUSINESS ORDER (planner spec 2026-11-14, orderSources.mjs).
// mr_order_entry orders count only with os_status = 0 and a planning unit
// (mrSourceOkSql); os_orders orders only for os_units 19 / 48 / 20. An order
// eligible in BOTH (os_orders.mr_order_id + mr_order_code = mr_order_entry
// order_id + order_code) is kept from one source: sourceLosers() names the
// records of the losing source, and every order query excludes them.
// Cached for a minute — every list / board request needs it.
// --------------------------------------------------------------------------
const ERP_PO_LIVE = (a = 'po') => `${a}.po_qty > 0 AND (${a}.status IS NULL OR ${a}.status != 3) AND (${a}.po_status IS NULL OR ${a}.po_status != 3)`;
let sourceLoserCache = { at : 0, value : null };
async function sourceLosers(q = pool, { fresh = false } = {}) {
    if (!fresh && sourceLoserCache.value && Date.now() - sourceLoserCache.at < 60000) return sourceLoserCache.value;
    const ph = OS_UNIT_IDS.map(() => '?').join(',');
    const [pairs] = await q.query(`
        SELECT oe.order_id AS mrOrderId, oe.order_code AS mrOrderCode,
               o.id AS osOrderId, o.os_order_code AS osOrderCode,
               EXISTS (SELECT 1 FROM \`${ERP_DB}\`.mr_purchase_order po
                        WHERE po.mr_order_entry_order_id = oe.order_id AND ${ERP_PO_LIVE('po')}) AS mrHasConfirm,
               (EXISTS (SELECT 1 FROM \`${OS_DB}\`.os_order_color_size x WHERE x.os_order_id = o.id AND x.qty > 0)
                OR EXISTS (SELECT 1 FROM \`${OS_DB}\`.os_order_color c WHERE c.os_order_id = o.id AND c.status = 1 AND c.clr_qty > 0)) AS osHasConfirm
          FROM \`${OS_DB}\`.os_orders o
          JOIN \`${OS_DB}\`.os_units u ON u.id = o.os_unit_id
          JOIN \`${ERP_DB}\`.mr_order_entry oe
            ON oe.order_id = o.mr_order_id AND oe.order_code = o.mr_order_code
         WHERE o.os_unit_id IN (${ph})
           AND o.order_status NOT IN ('Closed','Inactive') AND o.order_qty > 0 AND o.odd >= ?
           AND oe.order_status NOT IN ('Closed','Inactive')
           AND ${erpOrderOk('oe')} AND ${mrSourceOkSql('oe')}`,
        [...OS_UNIT_IDS, ERP_CUTOFF]);
    const w = pickSourceWinners(pairs);
    const value = {
        mrIds   : [...w.mrLosers],
        osIds   : [...w.osLosers],
        mrCodes : new Set(w.decisions.filter(d => d.winner === 'os').map(d => d.mrOrderCode).filter(Boolean)),
        osCodes : new Set(w.decisions.filter(d => d.winner === 'mr').flatMap(d => d.osOrders.map(x => x.code)).filter(Boolean)),
        decisions : w.decisions
    };
    if (w.decisions.length) {
        console.log(`[order-sources] ${w.decisions.length} order(s) eligible in both sources — `
            + w.decisions.map(d => `${d.mrOrderCode} ↔ ${d.osOrders.map(x => x.code).join('+')} → ${d.winner} (${d.rule})`).join('; '));
    }
    sourceLoserCache = { at : Date.now(), value };
    return value;
}
// Rows already in planning_orders whose SOURCE no longer qualifies (their
// order was handed to the OS system, or is produced outside the three
// planning units) are hidden from every order list at once. Their rows and
// the bars planned on them are RETIRED by the sync only when
// ORDER_SOURCE_RETIRE=1 is set — that deletes plan data, so it is the
// planner's decision (GET /order-sources/audit lists what would go).
const ORDER_SOURCE_RETIRE = process.env.ORDER_SOURCE_RETIRE === '1';
// planning_orders rows of an ineligible mr_order_entry order, as a WHERE
// fragment for a planning_orders alias (confirm rows carry the ERP po_id,
// projection rows 'proj-<order_id>'; OS rows are keyed 'os-c-…' / 'proj-os-…')
const planningRowSourceOkSql = (p = 'planning_orders') => `
    NOT EXISTS (SELECT 1 FROM \`${ERP_DB}\`.mr_purchase_order xpo
                  JOIN \`${ERP_DB}\`.mr_order_entry xoe ON xoe.order_id = xpo.mr_order_entry_order_id
                 WHERE ${p}.erp_po_id REGEXP '^[0-9]+$'
                   AND xpo.po_id = CAST(${p}.erp_po_id AS UNSIGNED)
                   AND NOT (${mrSourceOkSql('xoe')}))`;

// Source B confirm rows: the POs of the SELECTED mr_order_entry orders only
// (os_status = 0, planning unit, not lost to its os_orders twin)
const ERP_QUERY = (cutoff, mrLoserIds = []) => [`
    SELECT
        po.po_id                                          AS src_id,
        po.po_no                                          AS po_number,
        oe.order_code                                     AS order_code,
        b.b_name                                          AS buyer_name,
        s.stl_no                                          AS style_no,
        po.po_qty                                         AS order_quantity,
        po.po_qty                                         AS remaining_quantity,
        ${MR_SMV_SQL} AS smv,
        pt.prd_type_name                                  AS product_category,
        COALESCE(po.po_ex_fty, oe.order_delivery_date)   AS shipment_date,
        CASE WHEN oe.pcd >= '2020-01-01' THEN oe.pcd ELSE NULL END AS pcd,
        NULL                                              AS material_ready_date,
        mc.clr_name                                       AS color,
        oe.unit_id                                        AS unit_id,
        oe.prod_unit                                      AS prod_unit,
        2                                                 AS priority
    FROM \`${ERP_DB}\`.mr_purchase_order   po
    JOIN \`${ERP_DB}\`.mr_order_entry      oe ON oe.order_id  = po.mr_order_entry_order_id
    JOIN \`${ERP_DB}\`.mr_buyer            b  ON b.b_id       = oe.mr_buyer_b_id
    JOIN \`${ERP_DB}\`.mr_style            s  ON s.stl_id     = oe.mr_style_stl_id
    LEFT JOIN \`${ERP_DB}\`.mr_product_type  pt ON pt.prd_type_id = s.prd_type_id
    LEFT JOIN \`${ERP_DB}\`.mr_material_color mc ON mc.clr_id  = po.clr_id
    WHERE COALESCE(po.po_ex_fty, oe.order_delivery_date) >= ?
      AND po.po_qty > 0
      AND (po.status IS NULL OR po.status != 3)
      AND (po.po_status IS NULL OR po.po_status != 3)
      AND oe.order_status NOT IN ('Closed','Inactive')
      AND ${erpOrderOk('oe')}
      AND ${mrSourceOkSql('oe')}${sqlNotIn('oe.order_id', mrLoserIds)}
    ORDER BY COALESCE(po.po_ex_fty, oe.order_delivery_date)
`, [cutoff]];

// Order details: style info + fabric booking for tooltip
// One PO NUMBER can sit on several orders / styles (G-STAR reuses PO
// numbers across styles): the row whose order code is the bar's wins, else
// the first — a bare LIMIT 1 showed another style's data in the tooltip
const pickStyleRow = (rows, orderCode) => {
    const want = String(orderCode || '').trim().toUpperCase();
    return (want && rows.find(r => String(r.order_code || '').trim().toUpperCase() === want)) || rows[0] || null;
};
// An OS order's code (GSL-…) never matches the ERP rows' order_code, so the
// bare fallback showed ANOTHER order's style that shares the PO number
// (GSL-251176, PO 300137243037: three JCP orders share it — the first row,
// 26SPJCP099 / style 401023, won; the os_orders row says the order stands
// for 26SPJCP098 / style 400636). Map the OS codes to their mr order first.
async function osOrderMrMap(codes, q = pool) {
    const want = [...new Set(codes.map(c => String(c || '').trim()).filter(Boolean))];
    if (!want.length) return new Map();
    try {
        const [rows] = await q.query(
            `SELECT os_order_code, mr_order_code, mr_order_id FROM \`${OS_DB}\`.os_orders WHERE os_order_code IN (${want.map(() => '?').join(',')})`, want);
        return new Map(rows.map(r => [String(r.os_order_code).trim().toUpperCase(),
            { code : String(r.mr_order_code || '').trim().toUpperCase(), id : Number(r.mr_order_id) || 0 }]));
    }
    catch { return new Map(); }
}
const hasOrderRow = (rows, want) => !!want && rows.some(r => String(r.order_code || '').trim().toUpperCase() === want);
const pickStyleRowMapped = (rows, orderCode, osMap) => {
    const want = String(orderCode || '').trim().toUpperCase();
    const direct = want && rows.find(r => String(r.order_code || '').trim().toUpperCase() === want);
    if (direct) return direct;
    const os = osMap?.get(want);
    if (os) {
        const byId = os.id && rows.find(r => Number(r.entry_id) === os.id);
        if (byId) return byId;
        const byCode = os.code && rows.find(r => String(r.order_code || '').trim().toUpperCase() === os.code);
        if (byCode) return byCode;
    }
    return rows[0] || null;
};
app.get(`${BASE}/store-material`, async (req, res) => {
    const code = String(req.query.order || '').trim().toUpperCase();
    if (!code || code.length > 128) return res.status(400).json({ success: false });
    if (dbOffline()) return dbOfflineReply(res);
    try {
        const parent = code.startsWith('GSL-') ? (await osOrderMrMap([code])).get(code)?.code : null;
        const rows = await storeMaterial(pool, parent || code);
        res.set('Cache-Control', 'no-store').json({ success: true, rows });
    } catch (err) {
        console.warn('[store-material]', err.code || err.message);
        res.status(503).json({ success: false, error: 'Store unavailable' });
    }
});

app.get(`${BASE}/order-details`, async (req, res) => {
    const po = req.query.po;
    if (!po) return res.status(400).json({ success : false, error : 'Missing po' });
    if (dbOffline()) return dbOfflineReply(res);
    try {
        const [rows] = await pool.query(`${STYLE_SQL('po.po_no = ?')} LIMIT 25`, [String(po)]);
        const wantOrd = String(req.query.order || '').trim().toUpperCase();
        const osMap = rows.length && wantOrd && !hasOrderRow(rows, wantOrd) ? await osOrderMrMap([wantOrd]) : new Map();
        const style = pickStyleRowMapped(rows, req.query.order, osMap);

        if (!style) return res.json({ success : false, error : 'Not found' });

        const [bookings] = await pool.query(`
            SELECT
                bm.mr_booking_id    AS booking_no,
                bm.delivery_date    AS booking_eta,
                bm.tracking_status,
                bm.is_store_sent,
                bm.store_sent_at    AS store_receive_date,
                bm.status           AS booking_status
            FROM \`${ERP_DB}\`.mr_booking         bk
            JOIN \`${ERP_DB}\`.mr_booking_masters  bm ON bm.id = bk.mr_order_bom_costing_booking_id
            WHERE bk.order_id = ?
            ORDER BY bm.delivery_date ASC
            LIMIT 8
        `, [style.entry_id]);

        res.json({ success : true, data : { style, bookings } });
    }
    catch (e) {
        dbFail(res, e);
    }
});

// Return qty + delivery + colour for a bar's POs (tooltip PO breakdown).
// Prefer exact planning_orders row ids — one PO NUMBER can span several
// colours, so a number-based lookup can return the wrong colour's quantity.
// --------------------------------------------------------------------------
// Tooltip data in one go (board open): every bar's ERP detail (style +
// bookings) and PO summary rows come back from three queries instead of two
// requests per hover. A 10-minute in-memory cache serves repeats.
// --------------------------------------------------------------------------
const TIP_CACHE_MS = 10 * 60 * 1000;
const tipCache = new Map();           // key → { at, value }
const tipGet = k => { const c = tipCache.get(k); return c && Date.now() - c.at < TIP_CACHE_MS ? c.value : undefined; };
const tipPut = (k, v) => { if (tipCache.size > 5000) tipCache.clear(); tipCache.set(k, { at : Date.now(), value : v }); };

const STYLE_SQL = where => `
    SELECT
        po.po_id, po.po_no, po.po_qty,
        oe.order_code, oe.order_status,
        s.stl_no, s.stl_product_name, s.stl_description, s.stl_type,
        s.stl_img_link, s.techpack, s.wash_recipe_status,
        s.gender, s.stl_garment_description,
        pt.prd_type_name AS erp_product_type,     /* mr_style.prd_type_id → mr_product_type (tooltip "Type") */
        gt.gmt_name      AS erp_garment_type,     /* mr_style.gmt_id → mr_garment_type (tooltip "Product") */
        oe.order_id AS entry_id,
        COALESCE(po.po_ex_fty, oe.order_delivery_date) AS shipment_date
    FROM \`${ERP_DB}\`.mr_purchase_order   po
    JOIN \`${ERP_DB}\`.mr_order_entry       oe ON oe.order_id = po.mr_order_entry_order_id
    JOIN \`${ERP_DB}\`.mr_style             s  ON s.stl_id    = oe.mr_style_stl_id
    LEFT JOIN \`${ERP_DB}\`.mr_product_type pt ON pt.prd_type_id = s.prd_type_id
    LEFT JOIN \`${ERP_DB}\`.mr_garment_type gt ON gt.gmt_id = s.gmt_id
    WHERE ${where}`;
const BOOKING_SQL = where => `
    SELECT bk.order_id,
           bm.mr_booking_id    AS booking_no,
           bm.delivery_date    AS booking_eta,
           bm.tracking_status,
           bm.is_store_sent,
           bm.store_sent_at    AS store_receive_date,
           bm.status           AS booking_status
    FROM \`${ERP_DB}\`.mr_booking         bk
    JOIN \`${ERP_DB}\`.mr_booking_masters  bm ON bm.id = bk.mr_order_bom_costing_booking_id
    WHERE ${where}
    ORDER BY bm.delivery_date ASC`;

app.post(`${BASE}/tooltip-bulk`, async (req, res) => {
    if (dbOffline()) return dbOfflineReply(res);
    // each item: "po" or "po|ORDER CODE" — the order code picks the right
    // style when the PO number sits on several orders
    const keys   = [...new Set((Array.isArray(req.body?.pos) ? req.body.pos : []).map(p => String(p || '').trim()).filter(Boolean))].slice(0, 500);
    const parse  = k => { const i = k.indexOf('|'); return i < 0 ? { po : k, order : '' } : { po : k.slice(0, i), order : k.slice(i + 1) }; };
    const groups = (Array.isArray(req.body?.groups) ? req.body.groups : [])
        .map(g => ({ key : String(g?.key || ''), ids : (Array.isArray(g?.ids) ? g.ids : []).map(Number).filter(n => Number.isFinite(n) && n > 0).slice(0, 50) }))
        .filter(g => g.key && g.ids.length).slice(0, 500);
    const details = {}, rowsByKey = {};
    try {
        const needKeys = keys.filter(k => { const c = tipGet(`d:${k}`); if (c !== undefined) { details[k] = c; return false; } return true; });
        if (needKeys.length) {
            const needPos = [...new Set(needKeys.map(k => parse(k).po).filter(Boolean))];
            const ph = needPos.map(() => '?').join(',');
            const [styles] = await pool.query(STYLE_SQL(`po.po_no IN (${ph})`), needPos);
            const byPo = new Map();                       // po → every row of that PO number
            for (const s of styles) { const k = String(s.po_no); if (!byPo.has(k)) byPo.set(k, []); byPo.get(k).push(s); }
            const pick = new Map();                       // key → the row for that PO + order
            const unmatched = [];
            for (const k of needKeys) {
                const { po, order } = parse(k);
                const want = String(order || '').trim().toUpperCase();
                const rows = byPo.get(po) || [];
                if (want && rows.length && !hasOrderRow(rows, want)) unmatched.push(want);
            }
            const osMap = unmatched.length ? await osOrderMrMap(unmatched) : new Map();
            for (const k of needKeys) { const { po, order } = parse(k); pick.set(k, pickStyleRowMapped(byPo.get(po) || [], order, osMap)); }
            const entryIds = [...new Set([...pick.values()].filter(Boolean).map(s => s.entry_id).filter(Boolean))];
            const bookingsByEntry = new Map();
            if (entryIds.length) {
                const [bk] = await pool.query(BOOKING_SQL(`bk.order_id IN (${entryIds.map(() => '?').join(',')})`), entryIds);
                for (const b of bk) {
                    const list = bookingsByEntry.get(b.order_id) || [];
                    if (list.length < 8) list.push(b);
                    bookingsByEntry.set(b.order_id, list);
                }
            }
            for (const k of needKeys) {
                const style = pick.get(k) || null;
                const value = style ? { style, bookings : bookingsByEntry.get(style.entry_id) || [] } : null;
                details[k] = value;
                tipPut(`d:${k}`, value);
            }
        }
        const needGroups = groups.filter(g => { const c = tipGet(`g:${g.key}`); if (c !== undefined) { rowsByKey[g.key] = c; return false; } return true; });
        if (needGroups.length) {
            const allIds = [...new Set(needGroups.flatMap(g => g.ids))];
            const [rows] = await pool.query(
                `SELECT id, po_number, color, order_quantity, shipment_date FROM planning_orders WHERE id IN (${allIds.map(() => '?').join(',')})`, allIds);
            const byId = new Map(rows.map(r => [Number(r.id), r]));
            for (const g of needGroups) {
                const list = g.ids.map(i => byId.get(i)).filter(Boolean);
                rowsByKey[g.key] = list;
                tipPut(`g:${g.key}`, list);
            }
        }
        res.json({ success : true, details, groups : rowsByKey });
    }
    catch (e) { dbFail(res, e); }
});

app.get(`${BASE}/pos-summary`, async (req, res) => {
    if (dbOffline()) return dbOfflineReply(res);
    const rawIds = req.query.ids;
    if (rawIds) {
        const ids = String(rawIds).split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n > 0).slice(0, 50);
        if (!ids.length) return res.json({ success : true, rows : [] });
        try {
            const ph = ids.map(() => '?').join(',');
            const [rows] = await pool.query(
                `SELECT id, po_number, color, order_quantity, shipment_date
                 FROM planning_orders
                 WHERE id IN (${ph})
                 ORDER BY FIELD(id, ${ph})`,
                [...ids, ...ids]
            );
            return res.json({ success : true, rows });
        }
        catch (e) {
            return dbFail(res, e);
        }
    }
    const raw = req.query.pos;
    if (!raw) return res.json({ success : true, rows : [] });
    const pos = String(raw).split(',').map(s => s.trim()).filter(Boolean).slice(0, 50);
    if (!pos.length) return res.json({ success : true, rows : [] });
    try {
        const placeholders = pos.map(() => '?').join(',');
        const [rows] = await pool.query(
            `SELECT po_number, MIN(color) AS color, order_quantity, shipment_date
             FROM planning_orders
             WHERE po_number IN (${placeholders})
             GROUP BY po_number
             ORDER BY FIELD(po_number, ${placeholders})`,
            [...pos, ...pos]
        );
        res.json({ success : true, rows });
    } catch (e) {
        dbFail(res, e);
    }
});

// --------------------------------------------------------------------------
// Mark orders complete: the order disappears from the board (its events are
// cancelled by the client sync) and is flagged completed everywhere.
// --------------------------------------------------------------------------
app.post(`${BASE}/orders/complete`, async (req, res) => {
    const codes = (Array.isArray(req.body?.orderCodes) ? req.body.orderCodes : [])
        .map(c => String(c || '').trim()).filter(Boolean).slice(0, 500);
    if (!codes.length) return res.json({ success : true, completed : 0 });
    // The 15-minute ERP sync updates planning_orders concurrently — a lock
    // collision must retry, not bounce a 500 back to the user (same policy
    // as scheduler-sync)
    const RETRYABLE = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);
    for (let attempt = 1; attempt <= 3; attempt++) {
        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            for (const code of codes) {
                await conn.query(
                    'INSERT IGNORE INTO planning_completed_orders (order_code) VALUES (?)', [code]);
            }
            await conn.query(
                `UPDATE planning_orders SET planning_status = 'completed', updated_at = NOW()
                 WHERE order_code IN (${codes.map(() => '?').join(',')})`, codes);
            // …and its bars leave the plan with it (not only the screen)
            await retireHiddenEvents(conn, 'order complete', { only : ['order marked complete'] });
            await conn.commit();
            conn.release();
            return res.json({ success : true, completed : codes.length });
        }
        catch (e) {
            try { await conn.rollback(); } catch { /* already gone */ }
            conn.release();
            if (RETRYABLE.has(e.code) && attempt < 3) {
                console.warn(`[complete] ${e.code} — retry ${attempt}/3`);
                await new Promise(r => setTimeout(r, 400 * attempt));
                continue;
            }
            return dbFail(res, e);
        }
    }
});

// Re-open completed orders: back to the projection / confirm stage as
// UNPLANNED (the planner then plans them again). Only users with the
// "reopen" permission may call this (checked in the app; the server just
// records who did it).
app.post(`${BASE}/orders/reopen`, async (req, res) => {
    const codes = (Array.isArray(req.body?.orderCodes) ? req.body.orderCodes : [])
        .map(c => String(c || '').trim()).filter(Boolean).slice(0, 500);
    if (!codes.length) return res.json({ success : true, reopened : 0 });
    const RETRYABLE = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);
    for (let attempt = 1; attempt <= 3; attempt++) {
        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            const ph = codes.map(() => '?').join(',');
            await conn.query(`DELETE FROM planning_completed_orders WHERE order_code IN (${ph})`, codes);
            // …and its finished strips no longer stand for their quantity: the
            // re-opened rows are to plan in full again (completeStripRows)
            await conn.query(
                `UPDATE planning_events e JOIN planning_orders po ON po.id = e.planning_order_id
                    SET e.notes = REPLACE(e.notes, '"${STRIP_DONE_KEY}"', '"${STRIP_DONE_KEY}Reopened"')
                  WHERE po.order_code IN (${ph}) AND e.event_status = 'cancelled' AND ${STRIP_DONE_SQL('e')}`, codes);
            await conn.query(
                `UPDATE planning_orders SET planning_status = 'unplanned', updated_at = NOW()
                 WHERE order_code IN (${ph}) AND planning_status = 'completed'`, codes);
            await conn.commit();
            conn.release();
            console.log(`[reopen] ${codes.length} order(s) re-opened by ${req.body?.by || '?'}: ${codes.join(', ')}`);
            return res.json({ success : true, reopened : codes.length });
        }
        catch (e) {
            try { await conn.rollback(); } catch { /* already gone */ }
            conn.release();
            if (RETRYABLE.has(e.code) && attempt < 3) { await new Promise(r => setTimeout(r, 400 * attempt)); continue; }
            return dbFail(res, e);
        }
    }
});

async function completedOrderCodes() {
    const [rows] = await pool.query('SELECT order_code FROM planning_completed_orders');
    return new Set(rows.map(r => r.order_code));
}

// The strips of orders produced on no board and in no Orders list
// (barUnit.mjs offBoardStrips). Only strips whose order row names a unit
// without a board are looked up at all.
async function offBoardIds(strips, q = pool) {
    const cand = strips.filter(s => s.code && s.rowUnit != null && !isBoardUnit(s.rowUnit));
    if (!cand.length) return new Set();
    const codes = [...new Set(cand.map(s => String(s.code)))];
    const [erp] = await q.query(
        `SELECT order_code, MAX(${mrSourceOkSql('')}) AS listed FROM \`${ERP_DB}\`.mr_order_entry WHERE order_code IN (?) GROUP BY order_code`, [codes]);
    const [os] = await q.query(
        `SELECT os_order_code FROM \`${OS_DB}\`.os_orders WHERE status = 1 AND os_unit_id IN (?) AND os_order_code IN (?)`, [OS_UNIT_IDS, codes]);
    const [[any]] = await q.query(`SELECT COUNT(*) AS n FROM \`${OS_DB}\`.os_orders WHERE status = 1`);
    return offBoardStrips(cand, {
        erp     : new Map(erp.map(r => [String(r.order_code), !!Number(r.listed)])),
        os      : new Set(os.map(r => String(r.os_order_code))),
        osTotal : Number(any.n) || 0
    });
}

// ERP sewing output behind strips (unitMove.mjs): the ids of those whose PO
// rows — a projection strip: its order's confirm rows — show any
async function erpSewnStrips(strips, q = pool) {
    const ids = [...new Set(strips.flatMap(stripRowIds))];
    const codes = [...new Set(strips.filter(s => !s.planning_order_id && s.order_code).map(s => String(s.order_code)))];
    const [rows] = await q.query(
        `SELECT id, order_code, order_quantity, erp_po_id, prod_unit, unit_id, shipment_date FROM planning_orders
          WHERE (id IN (?) OR (order_code IN (?) AND erp_po_id REGEXP '^[0-9]+$'))
            AND (erp_po_id IS NULL OR erp_po_id NOT LIKE 'proj-%')`, [ids.length ? ids : [0], codes.length ? codes : ['']]);
    if (!rows.length) return new Set();
    const sew = await sewingOutputForRows(rows, q);
    const sewn = new Set(rows.filter(r => Number(sew.get(Number(r.id))?.sewn) > 0).map(r => Number(r.id)));
    const sewnCodes = new Set(rows.filter(r => sewn.has(Number(r.id))).map(r => String(r.order_code)));
    return new Set(strips.filter(s => s.planning_order_id
        ? stripRowIds(s).some(i => sewn.has(i))
        : sewnCodes.has(String(s.order_code))).map(s => Number(s.id)));
}

// the strips among `ids` that stay on their old unit's line (they have output)
async function sewnMovedStrips(ids) {
    if (!ids.length) return new Set();
    try {
        const moved = await findMovedStrips(pool, { ids, erpSewn : erpSewnStrips });
        return new Set(moved.filter(s => s.hasOutput).map(s => s.id));
    }
    catch (e) {
        console.warn(`[unit-move] check skipped: ${e.message}`);
        return new Set();
    }
}

// An order split over two boards that way: each strip carries the quantity of
// its order row standing on the OTHER board, so neither board plans it again
function markOtherBoardPieces(events, live, sewnOnLine) {
    const here = new Set(events.map(e => e.id));
    const split = new Set(live.filter(e => sewnOnLine.has(Number(e.id))).map(e => Number(e.planning_order_id)).filter(Boolean));
    for (const e of events) {
        const a = Number(e.planning_order_id);
        if (!split.has(a)) continue;
        e.group_other_board = live.filter(o => !here.has(o.id) && Number(o.planning_order_id) === a)
            .reduce((t, o) => t + (Number(o.planned_quantity) || 0), 0) || undefined;
    }
}

// the unit saved with a strip (notes.unit), or null
function savedUnitOf(e) {
    try { return Number(JSON.parse(e.notes || '{}')?.unit) || null; }
    catch { return null; }
}

// --------------------------------------------------------------------------
// RULE: the DB keeps no live bar that the board does not show.
// The board hides a bar when its order was marked complete, is unknown to
// ERP, lost its order row, or now belongs to another production unit than the
// line it sits on. Hidden-but-live bars kept occupying their line: overlap
// checks, backups and the next reload worked on bars nobody could see or move.
// findHiddenEvents lists them (read only); retireHiddenEvents cancels them —
// soft (event_status), with a change-log row — and returns their PO rows to
// the unplanned pool.
// --------------------------------------------------------------------------
async function findHiddenEvents(conn) {
    const [rows] = await conn.query(`
        SELECT e.id, e.project_id, e.event_code, e.event_name, e.planning_order_id, e.notes,
               e.start_date, e.end_date, e.planned_quantity,
               o.id AS o_id, o.order_code, COALESCE(o.prod_unit, o.unit_id) AS order_unit,
               o.shipment_date, p.shipment_date AS proj_shipment_date,
               o.planning_status AS o_status,
               /* a mirror row the last ERP sync did not refresh: its PO / colour
                  left the ERP — the row is kept (never deleted), the bar stays */
               (o.synced_at IS NOT NULL AND o.synced_at < (SELECT MAX(x.synced_at) FROM planning_orders x) - INTERVAL 1 HOUR) AS o_stale,
               r.unit_id AS line_unit, r.resource_name
        FROM planning_events e
        LEFT JOIN planning_orders o ON o.id = e.planning_order_id
        LEFT JOIN planning_orders p ON e.planning_order_id IS NULL
             AND e.event_code LIKE 'ev-proj:%'
             AND p.erp_po_id LIKE 'proj-%'
             AND p.order_code = REGEXP_REPLACE(SUBSTRING(e.event_code, 9), '-[0-9]{1,2}$', '')
        LEFT JOIN planning_assignments a ON a.event_id = e.id
        LEFT JOIN planning_resources r ON r.id = a.resource_id
        WHERE e.event_status != 'cancelled'
          AND (e.production_stage IS NULL OR e.production_stage = 'sewing')`);
    const events = [...new Map(rows.map(r => [r.id, r])).values()];
    // piece suffix = 1-2 digits; a legacy piece code whose counter ran from
    // the order number's own tail ('ev-proj:GSL-251168-251169', client bug
    // fixed 2026-11-17) still names its order — never "unknown to ERP"
    const codeOf = e => e.order_code
        || (String(e.event_code || '').startsWith('ev-proj:')
            ? String(e.event_code).slice(8).replace(/-\d{1,2}$/, '').replace(/^([A-Za-z]+-\d{6})-\d{3,}$/, '$1') : null);

    const [comp] = await conn.query('SELECT order_code FROM planning_completed_orders');
    const completed = new Set(comp.map(r => r.order_code));

    // Projection bars without an order link: known to ERP / OS by order code.
    // An ERP lookup that fails or finds nothing proves nothing — skip the check.
    const projCodes = [...new Set(events.filter(e => e.planning_order_id == null).map(codeOf).filter(Boolean))];
    const allCodes  = [...new Set(events.map(codeOf).filter(Boolean))];
    let known = null;
    // orders that stopped being production orders in ERP (qty 0 = dropped,
    // sample, SMS, sample courier, 2nd quality) — their bars go, confirm or projection
    const notProd = new Set();
    // ORDER_SOURCE_RETIRE=1: orders whose source no longer qualifies (handed
    // to the OS system, produced outside MBM / CEIL / AQL, or lost to their
    // twin in the other source) — their bars go as well
    const notSource = new Set();
    // order code → 'dropped' | 'unknown' | 'type' | 'unlisted': the ORDER is in no Orders list
    let gone = new Map();
    if (allCodes.length) {
        try {
            const ph = allCodes.map(() => '?').join(',');
            const [erp] = await conn.query(
                `SELECT order_code, MAX(${erpOrderOk('')}) AS ok, MAX(${mrSourceOkSql('')}) AS src_ok, MAX(${listTypeOkSql('')}) AS type_ok, MAX(COALESCE(is_tba, 0) = 1 OR NOT (COALESCE(prod_unit, 0) IN (${MR_BOARD_UNITS.join(',')}))) AS unlisted FROM \`${ERP_DB}\`.mr_order_entry WHERE order_code IN (${ph}) GROUP BY order_code`, allCodes);
            for (const r of erp) {
                if (!Number(r.ok)) notProd.add(r.order_code);
                else if (ORDER_SOURCE_RETIRE && !Number(r.src_ok)) notSource.add(r.order_code);
            }
            if (ORDER_SOURCE_RETIRE) {
                const losers = await sourceLosers(conn);
                for (const c of [...losers.mrCodes, ...losers.osCodes]) notSource.add(c);
            }
            const erpSet = new Set(erp.map(r => r.order_code));
            // …and the orders that are in NO Orders list any more (goneOrderRule.mjs):
            // dropped in the ERP, or in neither the ERP nor the OS system —
            // their strips leave the board when it is opened (planner, 2026-12-05)
            try {
                const [osHit] = await conn.query(
                    `SELECT os_order_code, mr_order_code FROM \`${OS_DB}\`.os_orders
                      WHERE status = 1 AND (os_order_code IN (${ph}) OR mr_order_code IN (${ph}))`, [...allCodes, ...allCodes]);
                const [[osAny]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${OS_DB}\`.os_orders WHERE status = 1`);
                const osSet = new Set(osHit.flatMap(r => [r.os_order_code, r.mr_order_code]).filter(Boolean).map(String));
                // a GSL order has the type of its MBM order (orderSources.mjs)
                const [osType] = await conn.query(
                    `SELECT o.os_order_code AS order_code, MAX(${listTypeOkSql('m')}) AS type_ok FROM \`${OS_DB}\`.os_orders o
                       JOIN \`${ERP_DB}\`.mr_order_entry m ON m.order_id = o.mr_order_id AND m.order_code = o.mr_order_code
                      WHERE o.status = 1 AND o.os_order_code IN (${ph}) GROUP BY o.os_order_code`, allCodes);
                gone = goneOrders(allCodes, { erp : new Map(erp.map(r => [String(r.order_code), !!Number(r.ok)])), os : osSet, osTotal : Number(osAny.n) || 0,
                    types : new Map([...osType, ...erp].map(r => [String(r.order_code), !!Number(r.type_ok)])),
                    unlisted : new Map(erp.map(r => [String(r.order_code), !!Number(r.unlisted)])) });
            }
            catch (e) { console.warn(`[board-hygiene] gone-order lookup skipped: ${e.message}`); }
            if (projCodes.length) {
                const ph2 = projCodes.map(() => '?').join(',');
                const [os] = await conn.query(
                    `SELECT os_order_code FROM \`${OS_DB}\`.os_orders WHERE os_order_code IN (${ph2})`, projCodes);
                const set = new Set([...projCodes.filter(c => erpSet.has(c)), ...os.map(r => r.os_order_code)]);
                if (set.size) known = set;
            }
        }
        catch (e) { console.warn(`[board-hygiene] ERP lookup skipped: ${e.message}`); }
    }

    // A line's unit hosts its own orders. Only where that clearly holds is a
    // bar of ANOTHER unit's order a leftover (the order was moved in ERP) —
    // a deployment whose lines are stored under a legacy unit is left alone.
    const own = new Map(), foreign = new Map();
    for (const e of events) {
        if (e.o_id == null || e.line_unit == null || e.order_unit == null) continue;
        const m = Number(e.order_unit) === Number(e.line_unit) ? own : foreign;
        m.set(e.line_unit, (m.get(e.line_unit) || 0) + 1);
    }
    const unitRuleOn = u => (own.get(u) || 0) > (foreign.get(u) || 0);

    // orders produced on no board and listed nowhere (barUnit.mjs). A
    // projection strip without an order link takes its row's unit the way
    // scheduler-data picks it (projection row first)
    let offBoard = new Set();
    try {
        const projUnit = new Map();
        if (projCodes.length) {
            const [pr] = await conn.query(
                `SELECT order_code, COALESCE(prod_unit, unit_id) AS pu FROM planning_orders
                  WHERE order_code IN (?) ORDER BY (erp_po_id LIKE 'proj-%') DESC, id`, [projCodes]);
            for (const r of pr) if (!projUnit.has(r.order_code)) projUnit.set(r.order_code, r.pu);
        }
        offBoard = await offBoardIds(events.map(e => ({ id : e.id, code : codeOf(e),
            rowUnit : e.o_id != null ? e.order_unit : (e.planning_order_id == null ? projUnit.get(codeOf(e)) ?? null : null) })), conn);
    }
    catch (e) { console.warn(`[board-hygiene] off-board lookup skipped: ${e.message}`); }

    const hidden = [];
    for (const e of events) {
        const code = codeOf(e);
        let reason = null;
        const ship = e.shipment_date || e.proj_shipment_date;
        if (!(Number(e.planned_quantity) > 0)) reason = 'zero quantity';
        else if (code && completed.has(code)) reason = 'order marked complete';
        else if (ship && ymdStr(ship) < ERP_CUTOFF) reason = `delivery ${ymdStr(ship)} before the cut-off ${ERP_CUTOFF}`;
        else if (code && notProd.has(code)) reason = 'order dropped in ERP (qty 0) or sample / 2nd quality';
        else if (code && notSource.has(code)) reason = 'order source no longer qualifies (handed to OS, outside MBM / CEIL / AQL, or kept from its other source)';
        else if (e.planning_order_id != null && e.o_id == null) reason = 'order row no longer exists';
        else if (e.o_id != null && code && gone.get(code) === 'unknown') reason = GONE_REASON.unknown;
        else if (e.o_id != null && (e.o_status === 'cancelled' || Number(e.o_stale))) reason = 'PO / colour no longer in ERP — row kept, bar stays until you remove it';
        else if (e.planning_order_id == null && code && known && !known.has(code)) reason = 'order unknown to ERP';
        else if (e.o_id != null && e.line_unit != null && e.order_unit != null
            && Number(e.order_unit) !== Number(e.line_unit) && unitRuleOn(e.line_unit)) {
            reason = `order moved to production unit ${e.order_unit} (line belongs to unit ${e.line_unit})`;
        }
        // the ORDER itself is gone from every Orders list (not merely a PO or
        // a colour of it): the board takes its strips off when it is opened
        const goneWhy = (code && gone.get(code)) || null;
        if (!reason && goneWhy) reason = GONE_REASON[goneWhy];
        // …and why a strip of an order produced on no board is flagged (it
        // names the cause, not the stale row the sync no longer refreshes)
        const off = offBoard.has(Number(e.id));
        if (off && (!reason || /^(PO \/ colour no longer|order moved to production unit)/.test(reason))) reason = OFF_BOARD_REASON;
        if (reason) hidden.push({ ...e, order_code : code, reason, gone : goneWhy, offBoard : off });
    }
    return hidden;
}

// The planning_orders rows a live bar ON A LINE stands for: its anchor
// (planning_order_id) and every member of its PO group (notes.idList) — read
// EXACTLY. A parked bar (Holding Row: no line assignment) holds no row: its
// anchor is 'unplanned' (the pool row the parked bar stands in for) and so
// must its members be. Before, the match was `notes LIKE '%<id>%'`: row 5614
// stayed "planned" because another order's bar listed 15614321 — the row's
// 5,380 pcs (26SSOVS178 MILITARY GREEN) left the pool and no run ever
// planned or parked them again.
// ids: limit the read to these rows (small sets), else every live bar
async function coveredRowIds(conn, ids = null) {
    const list = ids ? [...new Set(ids.map(Number).filter(Boolean))] : null;
    if (list && !list.length) return new Set();
    const where = list
        ? ` AND (e.planning_order_id IN (${list.map(() => '?').join(',')}) OR ${list.map(() => "e.notes LIKE CONCAT('%', ?, '%')").join(' OR ')})`
        : '';
    const [rows] = await conn.query(
        `SELECT e.planning_order_id, e.planned_quantity, e.notes
           FROM planning_events e
           JOIN planning_assignments a ON a.event_id = e.id
           JOIN planning_resources r ON r.id = a.resource_id AND r.resource_code NOT LIKE 'HOLD-%'
          WHERE e.event_status != 'cancelled'${where}`,
        list ? [...list, ...list.map(String)] : []);
    // A bar always covers the row it is ANCHORED on. Its notes.idList (the
    // PO group the bar once stood for) covers the OTHER rows only while the
    // group still adds up: live bars of the group + the group's sewn output
    // ≥ the rows' quantity. Before this check, one 3,378-pc strip whose
    // sibling strips had been cancelled kept claiming the whole 15,000-pc
    // group (26SPNAU027): three rows read fully_planned with no bar and no
    // pool row — 12,072 pcs planned nowhere that no Auto plan could see.
    const anchor = new Set();
    const groups = new Map();   // sorted idList → { ids, barQty }
    for (const e of rows) {
        const a = Number(e.planning_order_id);
        if (a > 0) anchor.add(a);
        let n = {};
        try { n = JSON.parse(e.notes || '{}') || {}; } catch { /* no group */ }
        const idl = Array.isArray(n.idList) ? n.idList.map(Number).filter(v => v > 0) : [];
        if (!idl.length) continue;
        const key = [...idl].sort((x, y) => x - y).join(',');
        const g = groups.get(key) || groups.set(key, { ids : idl, barQty : 0 }).get(key);
        g.barQty += Number(e.planned_quantity) || 0;
    }
    const out = new Set(anchor);
    const pend = [...groups.values()]
        .map(g => ({ ...g, extra : g.ids.filter(i => !anchor.has(i)) }))
        .filter(g => g.extra.length);
    if (pend.length) {
        const allIds = [...new Set(pend.flatMap(g => g.ids))];
        const ph = allIds.map(() => '?').join(',');
        const [qr] = await conn.query(
            `SELECT id, order_quantity, erp_po_id, po_number, prod_unit, unit_id, shipment_date
               FROM planning_orders WHERE id IN (${ph})`, allIds);
        const qtyOf = new Map(qr.map(r => [Number(r.id), Number(r.order_quantity) || 0]));
        let sew = new Map();
        try { sew = await sewingOutputForRows(qr, conn); }
        catch (e) { console.warn(`[order-status] sewing output skipped in coverage: ${e.message}`); }
        for (const g of pend) {
            const rowsQty = g.ids.reduce((t, i) => t + (qtyOf.get(i) || 0), 0);
            const sewn = g.ids.reduce((t, i) => t + (sew.get(i)?.sewn || 0), 0);
            // bars carry the +3 % plan quantity, so a fully standing group
            // always passes; a group whose strips were cancelled does not
            if (g.barQty + sewn + 0.5 >= rowsQty) for (const i of g.extra) out.add(i);
        }
    }
    return out;
}

// PO rows of cancelled bars go back to the unplanned pool — unless another
// live bar on a line still carries them (as its anchor or inside its PO group)
async function releaseOrderRows(conn, ids) {
    const list = [...new Set(ids.map(Number).filter(Boolean))];
    if (!list.length) return;
    const covered = await coveredRowIds(conn, list);
    const free = list.filter(i => !covered.has(i));
    if (!free.length) return;
    await conn.query(
        `UPDATE planning_orders po
            SET po.planning_status = 'unplanned', po.updated_at = NOW()
          WHERE po.id IN (${free.map(() => '?').join(',')})
            AND po.planning_status IN ('fully_planned', 'partially_planned')`,
        free);
}

// A FINISHED STRIP'S QUANTITY NEVER COMES BACK (planner, 2026-12-26: "a strip
// marked complete must leave the board even when its production is not
// updated in full — it does not"). Live that day: 27H1LEV037's strip (3,780
// pcs, 1,045 entered) was completed at 10:50 and stood on the Holding Row
// again at 11:01 with 110 pcs; 26SPJCP100's completed strips came back as
// …-SEW-REST strips with the very same quantity at the next 15-minute sync.
// The cancel released the strip's PO rows to 'unplanned' like any unplanned
// strip, so everything that puts "quantity planned nowhere" on the board —
// the pool (the board plans new pool rows by itself), the stranded-row
// parking, the order top-up — brought it back for what the ERP had not sewn.
// Now the rows the finished strip alone stood for are COMPLETED (the status
// the pool, the parking, the top-up and the ERP sync all leave alone; Re-open
// in the Orders list brings them back). A row another live strip still
// carries — on a line or parked — is that strip's and stays as it is.
async function completeStripRows(conn, ids) {
    const list = [...new Set(ids.map(Number).filter(Boolean))];
    if (!list.length) return [];
    const onLine = await coveredRowIds(conn, list);
    const held   = await anchoredRowIds(conn, list);
    const { complete, release } = finishedStripRows(list, { onLine, held });
    if (complete.length) {
        await conn.query(
            `UPDATE planning_orders po
                SET po.planning_status = 'completed', po.updated_at = NOW()
              WHERE po.id IN (${complete.map(() => '?').join(',')})
                AND po.planning_status IN ('fully_planned', 'partially_planned', 'unplanned')
                AND (po.erp_po_id IS NULL OR po.erp_po_id NOT LIKE 'proj-%')`,
            complete);
    }
    // (a projection row has no quantity of its own to close: it follows its bar)
    await releaseOrderRows(conn, [...complete, ...release]);
    return complete;
}

// Order-status reconciliation: a confirm PO row that reads planned
// (fully_planned / partially_planned) while NO live bar on a line stands for
// it is a row the pool cannot see — its quantity is planned nowhere and no
// Auto plan run ever gets it back (the rule: a confirmed order's full
// quantity is on a line or on the Holding Row). Such rows go back to
// 'unplanned'. Projection rows (erp_po_id 'proj-%') follow their ev-proj bar
// in the sync's own pass; completed / cancelled rows are never touched.
// Runs after every ERP sync; GET /order-status/orphans previews it.
let orderStatusBusy = false;   // one reconcile at a time — the 15-minute sync and a Tools click must not park against each other (deadlocks)
async function reconcileOrderStatus(conn, tag = 'sync', { dry = false, park = false } = {}) {
    if (!dry && orderStatusBusy) return { rows : 0, qty : 0, perUnit : {}, dry, parked : 0, parkedQty : 0, busy : true };
    if (!dry) orderStatusBusy = true;
    try { return await reconcileOrderStatusRun(conn, tag, { dry, park }); }
    finally { if (!dry) orderStatusBusy = false; }
}
async function reconcileOrderStatusRun(conn, tag = 'sync', { dry = false, park = false } = {}) {
    const covered = await coveredRowIds(conn);
    const [rows] = await conn.query(
        `SELECT id, order_code, color, buyer_name, unit_id, prod_unit, order_quantity, erp_po_id, po_number, shipment_date FROM planning_orders
          WHERE planning_status IN ('fully_planned', 'partially_planned')
            AND (erp_po_id IS NULL OR erp_po_id NOT LIKE 'proj-%')`);
    const orphan = rows.filter(r => !covered.has(Number(r.id)));
    const perUnit = {};
    for (const r of orphan) {
        const u = perUnit[r.unit_id] || (perUnit[r.unit_id] = { rows : 0, qty : 0 });
        u.rows++; u.qty += Number(r.order_quantity) || 0;
    }
    const out = { rows : orphan.length, qty : orphan.reduce((t, r) => t + (Number(r.order_quantity) || 0), 0), perUnit, dry, parked : 0, parkedQty : 0,
        sample : orphan.slice(0, 60).map(r => ({ id : r.id, order : r.order_code, color : r.color, unit : r.unit_id, qty : Number(r.order_quantity) || 0, ship : r.shipment_date })) };
    if (!dry && orphan.length) {
        const ids = orphan.map(r => Number(r.id));
        for (let i = 0; i < ids.length; i += 500) {
            const chunk = ids.slice(i, i + 500);
            await conn.query(
                `UPDATE planning_orders SET planning_status = 'unplanned', updated_at = NOW()
                  WHERE id IN (${chunk.map(() => '?').join(',')}) AND planning_status IN ('fully_planned', 'partially_planned')`, chunk);
        }
        console.log(`[order-status] ${tag}: ${orphan.length} planned row(s) with no live bar on a line (${Math.round(out.qty)} pcs) back to unplanned — `
            + Object.entries(perUnit).map(([u, v]) => `unit ${u}: ${v.rows} row(s) / ${Math.round(v.qty)} pcs`).join(', '));
    }
    // A background sync may release planning status, but must never
    // manufacture, resize or remove strips behind the planner's back.
    if (!dry && !park) return out;
    // The quantity planned NOWHERE goes ON THE BOARD (planner, 2026-12-09,
    // 26SPNAU027: "auto plan chalabo na but remaining qty board e chai"):
    // every STRANDED confirm row — unplanned, no live bar of its own, not
    // inside a healthy PO-group bar, while its ORDER stands on a line —
    // gets a parked bar for its REMAINING quantity (ERP quantity minus its
    // sewn output) on its unit's Holding Row. Computed on its own, not only
    // for rows this run released: rows a parking-less reconcile freed
    // earlier (the 26SPNAU027 case: released, never parked, then "order
    // status is clean" with 12,072 pcs still on no board) are caught too.
    // A row sewn in full gets no bar; one run parks at most 200 rows.
    try {
        if (dry) {
            const stranded = await strandedConfirmRows(conn);
            out.stranded = stranded.length;
            out.strandedQty = stranded.reduce((t, r) => t + (Number(r.order_quantity) || 0), 0);
        }
        else {
            const stranded = await strandedConfirmRows(conn);   // the rows just released are now stranded too
            out.stranded = stranded.length;
            out.strandedQty = stranded.reduce((t, r) => t + (Number(r.order_quantity) || 0), 0);
            Object.assign(out, await parkReleasedRows(conn, stranded));
            // order-level arithmetic last: whatever per-row attribution said,
            // an order whose bars + off-board output miss its plan quantity
            // gets a top-up bar for the difference
            Object.assign(out, await topUpOrderGaps(conn));
        }
    }
    catch (e) { console.warn(`[order-status] ${tag}: parking stranded rows failed — ${e.message}`); }
    return out;
}

// ORDER-LEVEL top-up (planner, 2026-12-09, 26SPNAU027 again): the per-row
// sewn attribution can declare one colour row sewn in full (the lot rule
// filled 2TK's 8,400 outright) while the ORDER still misses quantity — the
// Find panel showed the gap (plan 15,450 − bars 7,657 − off-board sewn
// 6,585 = 1,208 pcs) but no row-wise pass could see it. This pass redoes
// exactly that arithmetic per order: plan quantity of its confirm rows,
// minus the live bars' plan quantity, minus the sewn output that happened
// OFF the bars (order raw sewn − production recorded on the live bars).
// A gap of 25+ pcs becomes ONE parked top-up bar (EV-C<row>-SEW-TOPUP) on
// the Holding Row, resized on later runs while it still stands there — a
// top-up the planner moved to a line is never touched again.
async function topUpOrderGaps(conn) {
    const CAP = 100, FLOOR = 25;
    // confirm rows + live-bar plan totals per order, one round trip each
    const [rows] = await conn.query(
        `SELECT po.order_code, SUM(ROUND(po.order_quantity * 1.03)) AS planQty, COUNT(*) AS nRows
           FROM planning_orders po
          WHERE po.erp_po_id IS NOT NULL AND po.erp_po_id NOT LIKE 'proj-%'
            AND po.planning_status NOT IN ('completed', 'cancelled')
            /* a row whose PO left the ERP (the sync no longer refreshes it) holds nothing to plan */
            AND NOT (po.erp_po_id REGEXP '^[0-9]+$' AND po.synced_at IS NOT NULL
                     AND po.synced_at < (SELECT MAX(x.synced_at) FROM planning_orders x) - INTERVAL 1 HOUR)
          GROUP BY po.order_code`);
    // the top-up bars still PARKED on the Holding Row do not count as plan:
    // counted, the very gap they fill reads closed and the next run cancels
    // the bar this run made (26SPNAU027's 2,105-pc top-up lived one sync);
    // a top-up the planner moved to a line is real planning and counts
    const [bars] = await conn.query(
        `SELECT po.order_code, SUM(e.planned_quantity) AS barQty,
                SUM((SELECT COALESCE(SUM(d.prod_qty), 0) FROM day_production_update_plan d WHERE d.event_id = e.id)) AS madeQty
           FROM planning_events e
           JOIN planning_orders po ON po.id = e.planning_order_id
           LEFT JOIN planning_assignments a ON a.event_id = e.id
           LEFT JOIN planning_resources r ON r.id = a.resource_id
          /* EVERY live strip counts, the Holding Row's too: a strip the board
             saved there has NO assignment row, and the inner joins that stood
             here left all of them out — whatever was parked read as "on no
             bar" and came back a second time as a top-up (27H1LEV052,
             2026-12-24: 6,973 parked + a 7,615-pc top-up for an order of
             10,719; 42 live orders stood over their quantity) */
          /* …and a strip that left the board FINISHED still stands for its plan
             quantity while its row is open (a piece of a split row: the other
             pieces keep the row) — else its unsewn part came back as a top-up */
          WHERE e.production_stage = 'sewing'
            AND ((e.event_status != 'cancelled'
                  AND NOT (e.event_code LIKE '%-SEW-TOPUP' AND (r.id IS NULL OR r.resource_code LIKE 'HOLD-%')))
              OR (e.event_status = 'cancelled' AND ${STRIP_DONE_SQL('e')} AND po.planning_status NOT IN ('completed', 'cancelled')))
          GROUP BY po.order_code`);
    const barOf = new Map(bars.map(b => [b.order_code, b]));
    const short = rows
        .map(r => ({ ...r, bar : barOf.get(r.order_code) }))
        .filter(r => r.bar && Number(r.bar.barQty) > 0)
        .map(r => ({ ...r, gap0 : Number(r.planQty) - Number(r.bar.barQty) }))
        .filter(r => r.gap0 >= FLOOR)
        .slice(0, CAP * 3);
    if (!short.length) return { topped : 0, toppedQty : 0 };
    // never above the ERP order quantity (the Orders list's Order Qty)
    const erpQty = new Map();
    try {
        const [hdr] = await conn.query(`SELECT order_code, MAX(order_qty) AS q, MAX(os_status) AS outsourced FROM \`${ERP_DB}\`.mr_order_entry WHERE order_code IN (?) GROUP BY order_code`,
            [short.slice(0, CAP).map(o => o.order_code)]);
        for (const h of hdr) if (Number(h.q) > 0) erpQty.set(String(h.order_code), [1,2].includes(Number(h.outsourced)) ? 0 : Number(h.q));
    }
    catch (e) { console.warn(`[order-status] top-up: ERP order quantities skipped — ${e.message}`); }
    let topped = 0, toppedQty = 0;
    for (const o of short.slice(0, CAP)) {
      try {
        if (!isGslCode(o.order_code) && !erpQty.get(String(o.order_code))) continue;
        // the order's raw ERP sewing output (uncapped, PO level)
        const [oRows] = await conn.query(
            `SELECT id, order_quantity, erp_po_id, po_number, prod_unit, unit_id, shipment_date, buyer_name, order_code, color
               FROM planning_orders WHERE order_code = ? AND erp_po_id IS NOT NULL AND erp_po_id NOT LIKE 'proj-%'
                AND planning_status NOT IN ('completed', 'cancelled')`, [o.order_code]);
        let rawSewn = 0;
        try {
            const sew = await sewingOutputForRows(oRows, conn);
            rawSewn = oRows.reduce((t, r) => t + (Number(sew.get(Number(r.id))?.sewn) || 0), 0);
        }
        catch { continue; } // Unknown output is not zero.
        const offBoardSewn = Math.max(0, rawSewn - (Number(o.bar.madeQty) || 0));
        const gap = topUpGap({ rowsPlan : Number(o.planQty), orderQty : erpQty.get(String(o.order_code)) ?? null, barQty : Number(o.bar.barQty), offBoardSewn });
        // the row the top-up anchors on: the largest row with no live bar of
        // its own, else the largest row
        const [anch] = await conn.query(
            `SELECT po.id, po.prod_unit, po.buyer_name, po.order_code FROM planning_orders po
              WHERE po.order_code = ? AND po.erp_po_id IS NOT NULL AND po.erp_po_id NOT LIKE 'proj-%'
                AND po.planning_status NOT IN ('completed', 'cancelled')
              ORDER BY NOT EXISTS (SELECT 1 FROM planning_events e WHERE e.planning_order_id = po.id
                                     AND e.event_status != 'cancelled' AND e.event_code NOT LIKE '%-SEW-TOPUP') DESC,
                       po.order_quantity DESC LIMIT 1`, [o.order_code]);
        const row = anch[0];
        if (!row) continue;
        const code = `EV-C${row.id}-SEW-TOPUP`;
        const [[ex]] = await conn.query(
            `SELECT e.id, r.resource_code FROM planning_events e
              LEFT JOIN planning_assignments a ON a.event_id = e.id
              LEFT JOIN planning_resources r ON r.id = a.resource_id
             WHERE e.event_code = ? AND e.event_status != 'cancelled' LIMIT 1`, [code]);
        // (no assignment row = saved by the board on the Holding Row)
        if (ex && ex.resource_code && !String(ex.resource_code).startsWith('HOLD-')) continue;   // the planner took it to a line
        if (gap < FLOOR) {
            // the gap closed (bars placed / output caught up): a top-up still
            // parked on the Holding Row goes again
            if (ex) {
                await conn.query(`UPDATE planning_events SET event_status = 'cancelled', updated_at = NOW() WHERE id = ?`, [ex.id]);
                await conn.query('DELETE FROM planning_assignments WHERE event_id = ?', [ex.id]);
            }
            continue;
        }
        const [holdRes] = await conn.query(
            `SELECT id, unit_id FROM planning_resources WHERE resource_code LIKE 'HOLD-%'`);
        const hid = new Map(holdRes.map(h => [Number(h.unit_id), Number(h.id)])).get(Number(row.prod_unit));
        if (!hid) continue;
        const start = new Date(); start.setHours(8, 0, 0, 0);
        const end = new Date(start); end.setDate(end.getDate() + 1); end.setHours(18, 0, 0, 0);
        const fmt = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:00:00`;
        const notes = JSON.stringify({
            parked : true, unit : Number(row.prod_unit) || null, pq3 : true, userPinned : true, manualGap : false,
            orderQty : Math.round(gap / 1.03), baseQty : Math.round(gap / 1.03),
            holdReason : 'Order top-up — the order\'s plan quantity is not fully on bars or sewn (Find: "not on board")'
        });
        const [result] = await conn.query(
            `INSERT INTO planning_events
                (project_id, planning_order_id, event_code, event_name, event_type, production_stage,
                 start_date, end_date, duration, duration_unit, planned_quantity, percent_done,
                 manually_scheduled, event_status, notes, created_by, created_at)
             VALUES (1, ?, ?, ?, 'production', 'sewing', ?, ?, 1, 'day', ?, 0, TRUE, 'draft', ?, 1, NOW())
             ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), updated_at = NOW()`,
            [Number(row.id), code, `${row.buyer_name || ''} | ${row.order_code || ''}`.trim(),
             fmt(start), fmt(end), gap, notes]);
        const evId = Number(result.insertId);
        if (!evId) continue;
        await conn.query(`UPDATE planning_events SET event_status = 'draft', planned_quantity = ?, notes = ?, updated_at = NOW() WHERE id = ?`, [gap, notes, evId]);
        await conn.query('DELETE FROM planning_assignments WHERE event_id = ?', [evId]);
        await conn.query(
            `INSERT INTO planning_assignments (event_id, resource_id, units, assigned_quantity, created_at)
             VALUES (?, ?, 100, ?, NOW())`, [evId, hid, gap]);
        topped++; toppedQty += gap;
      }
      catch (e) { console.warn(`[order-status] top-up for ${o.order_code} failed — ${e.message}`); }
    }
    if (topped) console.log(`[order-status] ${topped} order top-up bar(s) on the Holding Row — ${Math.round(toppedQty)} pcs the orders' bars and output did not account for`);
    return { topped, toppedQty };
}

// Confirm rows whose quantity is planned NOWHERE while their order stands on
// a line: status unplanned, no live bar anchored on them, and not covered by
// a PO-group bar that still adds up (coveredRowIds). A fully unplanned order
// is NOT included — its rows stay in the pool for the Auto plan.
async function strandedConfirmRows(conn) {
    const [cand] = await conn.query(
        `SELECT po.id, po.order_code, po.color, po.buyer_name, po.unit_id, po.prod_unit,
                po.order_quantity, po.erp_po_id, po.po_number, po.shipment_date
           FROM planning_orders po
          WHERE po.planning_status = 'unplanned'
            AND po.erp_po_id IS NOT NULL AND po.erp_po_id NOT LIKE 'proj-%'
            /* a row whose PO left the ERP is never put back on the board (27SPJCP024: a rest strip for a PO deleted on 27/11) */
            AND NOT (po.erp_po_id REGEXP '^[0-9]+$' AND po.synced_at IS NOT NULL
                     AND po.synced_at < (SELECT MAX(x.synced_at) FROM planning_orders x) - INTERVAL 1 HOUR)
            AND NOT EXISTS (SELECT 1 FROM planning_events e
                             WHERE e.planning_order_id = po.id AND e.event_status != 'cancelled')
            AND EXISTS (SELECT 1 FROM planning_events e2
                          JOIN planning_assignments a2 ON a2.event_id = e2.id
                          JOIN planning_resources r2 ON r2.id = a2.resource_id AND r2.resource_code NOT LIKE 'HOLD-%'
                          JOIN planning_orders po2 ON po2.id = e2.planning_order_id
                         WHERE e2.event_status != 'cancelled' AND po2.order_code = po.order_code)`);
    if (!cand.length) return [];
    const covered = await coveredRowIds(conn, cand.map(r => r.id));
    const open = cand.filter(r => !covered.has(Number(r.id)));
    if (!open.length) return [];
    // …nor a row a PARKED group strip carries in its notes.idList (27SUNAU012:
    // 12 member rows of one parked strip each got a -SEW-REST strip)
    const held = await groupHeldRowIds(conn, open.map(r => r.id));
    const left = open.filter(r => !held.has(Number(r.id)));
    if (!left.length) return [];
    // …nor a row of an order whose strips already carry the order's whole plan
    // quantity — shared out by the planner off the PO rows (26SUJCP022:
    // 5,671 + 5,669 on two lines for 11,010 pcs; the rows read 2,038 short and
    // a rest strip of 2,099 came back after every delete)
    const full = await ordersInFull(conn, [...new Set(left.map(r => String(r.order_code)))]);
    return left.filter(r => !full.has(String(r.order_code)));
}

// The orders (of `codes`) whose live sewing strips — every row of the order,
// on a line or on the Holding Row — add up to the plan quantity of its open
// confirm rows (parkedGroupCover.mjs, ordersCarriedInFull)
async function ordersInFull(conn, codes) {
    if (!codes.length) return new Set();
    try {
        const marks = codes.map(() => '?').join(',');
        const [rows] = await conn.query(
            `SELECT po.order_code, SUM(ROUND(po.order_quantity * 1.03)) AS planQty
               FROM planning_orders po
              WHERE po.order_code IN (${marks})
                AND po.erp_po_id IS NOT NULL AND po.erp_po_id NOT LIKE 'proj-%'
                AND po.planning_status NOT IN ('completed', 'cancelled')
                AND NOT (po.erp_po_id REGEXP '^[0-9]+$' AND po.synced_at IS NOT NULL
                         AND po.synced_at < (SELECT MAX(x.synced_at) FROM planning_orders x) - INTERVAL 1 HOUR)
              GROUP BY po.order_code`, codes);
        const [bars] = await conn.query(
            `SELECT po.order_code, SUM(e.planned_quantity) AS barQty
               FROM planning_events e
               JOIN planning_orders po ON po.id = e.planning_order_id
              WHERE po.order_code IN (${marks}) AND e.production_stage = 'sewing' AND e.event_status != 'cancelled'
              GROUP BY po.order_code`, codes);
        return ordersCarriedInFull(
            new Map(rows.map(r => [String(r.order_code), Number(r.planQty) || 0])),
            new Map(bars.map(b => [String(b.order_code), Number(b.barQty) || 0])));
    }
    catch (e) { console.warn(`[order-status] order totals skipped in the stranded check — ${e.message}`); return new Set(); }
}

// The rows (of `ids`) that a standing PO group carries through notes.idList —
// its strips on a line AND on the Holding Row together (parkedGroupCover.mjs)
async function groupHeldRowIds(conn, ids) {
    const want = new Set(ids.map(Number).filter(Boolean));
    if (!want.size) return new Set();
    const [evs] = await conn.query(
        `SELECT e.planned_quantity, e.notes FROM planning_events e
          WHERE e.event_status != 'cancelled' AND e.notes LIKE '%"idList"%'`);
    // every strip of a group that names one of the rows
    const keyOf = l => [...l].sort((x, y) => x - y).join(',');
    const keys = new Set(evs.map(e => idListOf(e.notes)).filter(l => l.some(i => want.has(i))).map(keyOf));
    const bars = evs.filter(e => keys.has(keyOf(idListOf(e.notes))));
    if (!bars.length) return new Set();
    const allIds = [...new Set(bars.flatMap(b => idListOf(b.notes)))];
    const [qr] = await conn.query(
        `SELECT id, order_quantity, erp_po_id, po_number, prod_unit, unit_id, shipment_date
           FROM planning_orders WHERE id IN (${allIds.map(() => '?').join(',')})`, allIds);
    let sew = new Map();
    try { sew = await sewingOutputForRows(qr, conn); }
    catch (e) { console.warn(`[order-status] sewing output skipped in group cover: ${e.message}`); }
    const held = groupHeldRows(bars, {
        qtyOf  : new Map(qr.map(r => [Number(r.id), Number(r.order_quantity) || 0])),
        sewnOf : new Map(qr.map(r => [Number(r.id), Number(sew.get(Number(r.id))?.sewn) || 0]))
    });
    return new Set([...held].filter(i => want.has(i)));
}

// the rows a LIVE bar of any kind is anchored on, Holding Row included —
// a released row with such a bar needs no new parked bar
async function anchoredRowIds(conn, ids) {
    const list = [...new Set(ids.map(Number).filter(Boolean))];
    if (!list.length) return new Set();
    const [rows] = await conn.query(
        `SELECT DISTINCT e.planning_order_id FROM planning_events e
          WHERE e.event_status != 'cancelled' AND e.planning_order_id IN (${list.map(() => '?').join(',')})`, list);
    return new Set(rows.map(r => Number(r.planning_order_id)).filter(Boolean));
}

async function parkReleasedRows(conn, orphan) {
    const CAP = 200;   // one run never floods the Holding Rows
    const held = await anchoredRowIds(conn, orphan.map(r => r.id));
    const todo0 = orphan.filter(r => !held.has(Number(r.id))).slice(0, CAP);
    if (!todo0.length) return { parked : 0, parkedQty : 0 };
    // remaining = the row's ERP quantity minus its sewn output
    let sew = new Map();
    try { sew = await sewingOutputForRows(todo0, conn); }
    catch (e) { throw new Error(`Cannot park without sewing output: ${e.message}`); }
    // A PO may be partly carried by a split group. Only restore whole
    // rows that fit the order budget. The order gap pass handles fractions.
    const codes = [...new Set(todo0.map(r => r.order_code))];
    const [limits] = await conn.query(
        `SELECT po.order_code, SUM(ROUND(po.order_quantity*1.03)) AS plan,
                MAX(h.order_qty) AS header, MAX(h.os_status) AS outsourced
           FROM planning_orders po
           LEFT JOIN (SELECT order_code, MAX(order_qty) AS order_qty, MAX(os_status) AS os_status
                        FROM \`${ERP_DB}\`.mr_order_entry WHERE order_code IN (?) GROUP BY order_code) h
             ON h.order_code=po.order_code
          WHERE po.order_code IN (?) AND po.erp_po_id NOT LIKE 'proj-%'
            AND po.planning_status NOT IN ('completed','cancelled')
            AND NOT (po.erp_po_id REGEXP '^[0-9]+$' AND po.synced_at IS NOT NULL
                     AND po.synced_at < (SELECT MAX(x.synced_at) FROM planning_orders x) - INTERVAL 1 HOUR)
          GROUP BY po.order_code`, [codes, codes]);
    const [live] = await conn.query(
        `SELECT po.order_code, SUM(e.planned_quantity) AS qty
           FROM planning_events e JOIN planning_orders po ON po.id=e.planning_order_id
          WHERE po.order_code IN (?) AND e.production_stage='sewing' AND e.event_status!='cancelled'
          GROUP BY po.order_code`, [codes]);
    const used = new Map(live.map(x => [x.order_code, Number(x.qty)]));
    const room = new Map(limits.map(x => [x.order_code, (!isGslCode(x.order_code) && !Number(x.header)) || [1,2].includes(Number(x.outsourced)) ? 0 :
        topUpGap({ rowsPlan : x.plan, orderQty : x.header, barQty : used.get(x.order_code) || 0 })]));
    const todo = todo0.map(r => {
        const sewn = Number(sew.get(Number(r.id))?.sewn) || 0;
        return { ...r, remaining : Math.max(0, (Number(r.order_quantity) || 0) - sewn) };
    }).filter(r => r.remaining > 0);
    if (!todo.length) return { parked : 0, parkedQty : 0 };
    const [holdRes] = await conn.query(
        `SELECT id, resource_code, unit_id FROM planning_resources WHERE resource_code LIKE 'HOLD-%'`);   // the HOLD rows carry active = 0 by design
    const holdOf = new Map(holdRes.map(h => [Number(h.unit_id), Number(h.id)]));
    let parked = 0, parkedQty = 0;
    for (const r of todo) {
      try {
        const hid = holdOf.get(Number(r.prod_unit));
        if (!hid) continue;   // the unit has no Holding Row — the pool row stands alone
        const planQty = Math.round(r.remaining * 1.03);
        const available = room.get(r.order_code) || 0;
        if (planQty > available) continue;
        room.set(r.order_code, available - planQty);
        const start = new Date(); start.setHours(8, 0, 0, 0);
        const end = new Date(start); end.setDate(end.getDate() + 1); end.setHours(18, 0, 0, 0);
        const fmt = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:00:00`;
        const notes = JSON.stringify({
            parked : true, unit : Number(r.prod_unit) || null, pq3 : true, userPinned : true, manualGap : false,
            orderQty : r.remaining, baseQty : r.remaining,
            holdReason : 'Remaining quantity returned to the board — the row read planned while its strips were cancelled'
        });
        const [result] = await conn.query(
            `INSERT INTO planning_events
                (project_id, planning_order_id, event_code, event_name, event_type, production_stage,
                 start_date, end_date, duration, duration_unit, planned_quantity, percent_done,
                 manually_scheduled, event_status, notes, created_by, created_at)
             VALUES (1, ?, ?, ?, 'production', 'sewing', ?, ?, 1, 'day', ?, 0, TRUE, 'draft', ?, 1, NOW())
             ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), updated_at = NOW()`,
            [Number(r.id), `EV-C${r.id}-SEW-REST`, `${r.buyer_name || ''} | ${r.order_code || ''}`.trim(),
             fmt(start), fmt(end), planQty, notes]);
        const evId = Number(result.insertId);
        if (!evId) continue;
        // a revived -REST code must stand again: draft, on the Holding Row, no stale line
        await conn.query(`UPDATE planning_events SET event_status = 'draft', planned_quantity = ?, notes = ?, updated_at = NOW() WHERE id = ?`, [planQty, notes, evId]);
        await conn.query('DELETE FROM planning_assignments WHERE event_id = ?', [evId]);
        await conn.query(
            `INSERT INTO planning_assignments (event_id, resource_id, units, assigned_quantity, created_at)
             VALUES (?, ?, 100, ?, NOW())`, [evId, hid, planQty]);
        parked++; parkedQty += r.remaining;
      }
      catch (e) { console.warn(`[order-status] parking row ${r.id} (${r.order_code}) failed — ${e.message}`); }
    }
    if (parked) console.log(`[order-status] ${parked} released row(s) parked on the Holding Row — ${Math.round(parkedQty)} pcs remaining quantity back on the board`);
    return { parked, parkedQty };
}

// Planning Manager only: preview (GET) / apply (POST) the reconciliation now
// instead of waiting for the next ERP sync
async function isPlanningManager(username) {
    if (!username) return false;
    const [[u]] = await pool.query('SELECT role FROM planning_users WHERE username = ? AND active = 1', [username]);
    return u?.role === 'Planning Manager';
}
app.get(`${BASE}/order-status/orphans`, async (req, res) => {
    try { res.json({ success : true, ...(await reconcileOrderStatus(pool, 'preview', { dry : true })) }); }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});
app.post(`${BASE}/order-status/reconcile`, async (req, res) => {
    try {
        const by = String(req.body?.by || '').trim();
        if (!(await isPlanningManager(by))) return res.status(403).json({ success : false, error : 'Planning Manager only' });
        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            const previous = await lockProjectPlan(conn, 1);
            const result = await reconcileOrderStatus(conn, `on demand by ${by}`, { park : true });
            await validateProjectPlan(conn, 1, previous);
            await conn.commit();
            res.json({ success : true, ...result });
        } catch (err) {
            await conn.rollback();
            if (err.allocation) return res.status(409).json({ success : false, error : err.message, allocation : err.allocation });
            throw err;
        } finally { conn.release(); }
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

// A projection bar whose order row is gone (or whose code the ERP does not
// know) but whose order lives on under its twin number in the other source
// (os_orders: os_order_code ↔ mr_order_code) is moved to the twin's
// projection row instead of being retired — the bar stays on the board under
// the other number. Returns the twin row id or null.
// home: the unit the strip may be re-anchored within (barUnit.mjs anchorUnit)
async function projTwinRowFor(conn, eventCode, home = null) {
    const code = String(eventCode || '').startsWith('ev-proj:') ? String(eventCode).slice(8).replace(/-\d{1,2}$/, '') : null;
    if (!code) return null;
    try {
        // the order's own current rows first (its OS confirm rows are re-keyed
        // by the sync — 'os-c-…' ids churn, GSL-251203 went 117212540 →
        // 120346297), then the twin number's rows; a row of the LINE's unit
        // wins (the MR row of an order handed to the OS side says prod_unit
        // 16 — anchoring there hands the bar to the unit rule next pass)
        const codes = new Set([code]);
        const [os] = await conn.query(
            `SELECT os_order_code, mr_order_code FROM \`${OS_DB}\`.os_orders
              WHERE os_order_code = ? OR mr_order_code = ? LIMIT 4`, [code, code]);
        for (const o of os) { if (o.os_order_code) codes.add(String(o.os_order_code)); if (o.mr_order_code) codes.add(String(o.mr_order_code)); }
        const list = [...codes];
        const [all] = await conn.query(
            `SELECT id, order_code, erp_po_id, COALESCE(prod_unit, unit_id) AS pu FROM planning_orders
              WHERE order_code IN (${list.map(() => '?').join(',')})
                AND planning_status NOT IN ('completed', 'cancelled')`, list);
        // never a row of another unit than the strip's, nor of a unit no board has
        const rows = all.filter(r => rowFitsStrip(r.pu, home));
        if (!rows.length) return null;
        const score = r => (String(r.order_code) === code ? 2 : 0)
            + (String(r.erp_po_id || '').startsWith('proj-') ? 1 : 0);
        rows.sort((a, b) => (score(b) - score(a)) || (Number(a.id) - Number(b.id)));
        return Number(rows[0].id);
    }
    catch (e) { console.warn(`[board-hygiene] twin lookup skipped: ${e.message}`); }
    return null;
}

// A CONFIRM bar whose order row is gone but whose order the bar still names
// itself (notes.os — the OS identity its Save wrote — or its event name): the
// ERP sync re-keys OS confirm rows ('os-c-<os_order_color.id>' ids churn),
// so the SAME colour of the SAME order is back under a new id. The bar is
// re-linked to that row (same order code, the bar's PO / colour when the
// snapshot has them, the line's unit) and the row reads planned again —
// a repair, never a removal. Returns { id, idList } or null.
async function confirmRowFor(conn, e) {
    if (String(e.event_code || '').startsWith('ev-proj:')) return null;
    let n = {};
    try { n = JSON.parse(e.notes || '{}') || {}; } catch { n = {}; }
    const code = (n.os && n.os.code) || savedOrderCodeOf(e);
    if (!code) return null;
    try {
        const [all] = await conn.query(
            `SELECT id, po_number, color, COALESCE(prod_unit, unit_id) AS pu, order_quantity, planning_status FROM planning_orders
              WHERE order_code = ? AND (erp_po_id IS NULL OR erp_po_id NOT LIKE 'proj-%')
                AND planning_status NOT IN ('completed', 'cancelled')`, [code]);
        const home = anchorUnit({ lineUnit : e.line_unit, notesUnit : n.unit });
        const rows = all.filter(r => rowFitsStrip(r.pu, home));
        if (!rows.length) return null;
        const po = n.os && n.os.po ? String(n.os.po) : '', color = n.os && n.os.color ? String(n.os.color).toUpperCase() : '';
        const score = r => (po && String(r.po_number) === po ? 4 : 0)
            + (color && String(r.color || '').toUpperCase() === color ? 2 : 0)
            + (r.planning_status === 'unplanned' ? 1 : 0);
        rows.sort((a, b) => (score(b) - score(a)) || (Number(a.id) - Number(b.id)));
        const best = rows[0];
        // the bar's PO / colour must match when the snapshot names them —
        // another colour's row is another bar's row; a bar saved before the
        // snapshot (no PO known) is re-linked only when the order has ONE row
        if (po && String(best.po_number) !== po) return null;
        if (color && String(best.color || '').toUpperCase() !== color) return null;
        if (!po && rows.length > 1) return null;
        // the old anchor inside the saved PO group follows the new id
        const idList = Array.isArray(n.idList) ? n.idList.map(i => (Number(i) === Number(e.planning_order_id) ? Number(best.id) : i)) : null;
        return { id : Number(best.id), idList };
    }
    catch (err) { console.warn(`[board-hygiene] confirm row lookup skipped: ${err.message}`); }
    return null;
}
async function relinkConfirmBar(conn, tag, e, hit) {
    let n = {};
    try { n = JSON.parse(e.notes || '{}') || {}; } catch { n = {}; }
    if (hit.idList) n.idList = hit.idList;
    delete n.erpFlag;
    await conn.query('UPDATE planning_events SET planning_order_id = ?, notes = ?, updated_at = NOW() WHERE id = ?', [hit.id, JSON.stringify(n), e.id]);
    // a bar on a line stands for its row: the re-created row is planned again
    // (the pool must not offer the same colour a second time)
    if (e.line_unit != null) {
        await conn.query(`UPDATE planning_orders SET planning_status = 'fully_planned', updated_at = NOW()
                           WHERE id = ? AND planning_status = 'unplanned'`, [hit.id]);
    }
    await conn.query(
        `INSERT INTO planning_change_logs (project_id, event_id, action_type, old_data, reason, changed_by, changed_at)
         VALUES (?, ?, 'update', ?, ?, 1, NOW())`,
        [e.project_id, e.id, JSON.stringify({ planning_order_id : e.planning_order_id, event_code : e.event_code }),
            `hidden bar kept (${tag}): ${e.reason} — re-linked to the order's re-created row ${hit.id}`]);
    console.log(`[board-hygiene] ${tag}: ${e.id} ${e.event_code} re-linked to row ${hit.id} (${e.reason})`);
}

async function retireHiddenEvents(conn, tag = 'sync', { only = null, list = null } = {}) {
    const hidden = list || (await findHiddenEvents(conn)).filter(e => !only || only.includes(e.reason));
    for (const e of hidden) {
        if (e.reason === 'order row no longer exists') {
            const hit = await confirmRowFor(conn, e);
            if (hit) { await relinkConfirmBar(conn, tag, e, hit); continue; }
        }
        if (e.reason === 'order row no longer exists' || e.reason === 'order unknown to ERP') {
            const twinId = await projTwinRowFor(conn, e.event_code, anchorUnit({ lineUnit : e.line_unit, notesUnit : savedUnitOf(e) }));
            if (twinId) {
                await conn.query('UPDATE planning_events SET planning_order_id = ?, updated_at = NOW() WHERE id = ?', [twinId, e.id]);
                await conn.query(
                    `INSERT INTO planning_change_logs (project_id, event_id, action_type, old_data, reason, changed_by, changed_at)
                     VALUES (?, ?, 'update', ?, ?, 1, NOW())`,
                    [e.project_id, e.id, JSON.stringify({ planning_order_id : e.planning_order_id, event_code : e.event_code }),
                        `hidden bar kept (${tag}): ${e.reason} — moved to the twin order's projection row ${twinId}`]);
                console.log(`[board-hygiene] ${tag}: ${e.id} ${e.event_code} moved to twin projection row ${twinId} (${e.reason})`);
                continue;
            }
        }
        await conn.query(
            "UPDATE planning_events SET event_status = 'cancelled', updated_at = NOW() WHERE id = ?", [e.id]);
        await conn.query(
            `INSERT INTO planning_change_logs (project_id, event_id, action_type, old_data, reason, changed_by, changed_at)
             VALUES (?, ?, 'remove', ?, ?, 1, NOW())`,
            [e.project_id, e.id,
                JSON.stringify({ line : e.resource_name, start_date : e.start_date, end_date : e.end_date,
                    planned_quantity : e.planned_quantity, order_code : e.order_code }),
                `hidden bar retired (${tag}): ${e.reason}`]);
        let ng = {};
        try { ng = JSON.parse(e.notes || '{}') || {}; } catch { /* no group */ }
        await releaseOrderRows(conn, [e.planning_order_id, ...(Array.isArray(ng.idList) ? ng.idList : [])]);
    }
    if (hidden.length) {
        console.log(`[board-hygiene] ${tag}: retired ${hidden.length} hidden bar(s) — `
            + hidden.map(e => `${e.id} ${e.order_code || e.event_code} on ${e.resource_name || 'no line'} (${e.reason})`).join('; '));
    }
    return hidden;
}

// RULE (planner, 2026-11-17 — "after Save the board must never go blank on
// a reload"): the ERP sync NEVER removes a bar on its own. What the hygiene
// finds is written on the bar (notes.erpFlag — the board shows it red-dashed
// with the reason in the tooltip); the planner removes or re-plans it, or
// the next Auto plan run blanks it like any other bar. Only two findings are
// certain enough to retire at once: an order the planner himself marked
// complete (2026-11-18: a zero-quantity bar is flagged too, not retired — "a
// saved bar leaves only by the planner or by production"). A projection bar
// whose row was re-keyed is still moved to its twin row (a repair, not a
// removal).
const HYGIENE_RETIRE_REASONS = ['order marked complete'];
async function flagHiddenEvents(conn, tag = 'sync') {
    // orders moved to another unit take their strips off the old unit's lines
    // first (unitMove.mjs) — what stays there has output and is flagged below
    let parked = 0;
    try { parked = (await parkMovedStripsAtomic(conn, { erpSewn : erpSewnStrips, release : releaseOrderRows, tag })).length; }
    catch (e) { console.warn(`[unit-move] ${tag} skipped: ${e.message}`); }
    const hidden = await findHiddenEvents(conn);
    const certain = hidden.filter(e => HYGIENE_RETIRE_REASONS.includes(e.reason));
    if (certain.length) await retireHiddenEvents(conn, tag, { list : certain });
    const flaggedIds = new Set();
    let flagged = 0, moved = 0;
    for (const e of hidden) {
        if (HYGIENE_RETIRE_REASONS.includes(e.reason)) continue;
        if (e.reason === 'order row no longer exists') {
            const hit = await confirmRowFor(conn, e);
            if (hit) { await relinkConfirmBar(conn, tag, e, hit); moved++; continue; }
        }
        if (e.reason === 'order row no longer exists' || e.reason === 'order unknown to ERP') {
            const twinId = await projTwinRowFor(conn, e.event_code, anchorUnit({ lineUnit : e.line_unit, notesUnit : savedUnitOf(e) }));
            if (twinId) {
                await conn.query('UPDATE planning_events SET planning_order_id = ?, updated_at = NOW() WHERE id = ?', [twinId, e.id]);
                await conn.query(
                    `INSERT INTO planning_change_logs (project_id, event_id, action_type, old_data, reason, changed_by, changed_at)
                     VALUES (?, ?, 'update', ?, ?, 1, NOW())`,
                    [e.project_id, e.id, JSON.stringify({ planning_order_id : e.planning_order_id, event_code : e.event_code }),
                        `hidden bar kept (${tag}): ${e.reason} — moved to the twin order's projection row ${twinId}`]);
                moved++;
                continue;
            }
        }
        flaggedIds.add(Number(e.id));
        let n = null;
        try { n = JSON.parse(e.notes || '{}') || {}; } catch { n = null; }
        if (!n || typeof n !== 'object' || Array.isArray(n)) continue;   // legacy free-text notes: never overwritten
        if (n.erpFlag === e.reason) continue;
        n.erpFlag = e.reason;
        await conn.query('UPDATE planning_events SET notes = ? WHERE id = ?', [JSON.stringify(n), e.id]);
        flagged++;
    }
    // a flag whose finding is gone (row back, order active again) is cleared
    const [withFlag] = await conn.query(`SELECT id, notes FROM planning_events WHERE event_status != 'cancelled' AND notes LIKE '%"erpFlag"%'`);
    let cleared = 0;
    for (const r of withFlag) {
        if (flaggedIds.has(Number(r.id))) continue;
        let n = null;
        try { n = JSON.parse(r.notes || '{}') || {}; } catch { n = null; }
        if (!n || !n.erpFlag) continue;
        delete n.erpFlag;
        await conn.query('UPDATE planning_events SET notes = ? WHERE id = ?', [JSON.stringify(n), r.id]);
        cleared++;
    }
    if (flagged || moved || cleared) {
        const why = {};
        for (const e of hidden) if (!HYGIENE_RETIRE_REASONS.includes(e.reason)) why[e.reason] = (why[e.reason] || 0) + 1;
        console.log(`[board-hygiene] ${tag}: ${flagged} bar(s) newly FLAGGED (kept on the board), ${moved} moved to a twin row, ${cleared} flag(s) cleared — `
            + Object.entries(why).map(([k, v]) => `${v}× ${k}`).join('; '));
    }
    return { retired : certain.length, flagged, moved, cleared, parked };
}

// Does a live bar still stand on this planning_orders row? Its anchor, a
// member of a consolidated bar's PO group (notes.idList), or — for a
// projection row — an ev-proj bar of its order code. Such a row is never
// touched by the sync (planner rule, 2026-11-18).
// the live strips anchored on a planning row, each with its line's unit
async function stripsOnRow(conn, rowId) {
    const [rows] = await conn.query(
        `SELECT e.id, e.notes, r.unit_id AS line_unit
           FROM planning_events e
           LEFT JOIN planning_assignments a ON a.event_id = e.id
           LEFT JOIN planning_resources r ON r.id = a.resource_id
          WHERE e.planning_order_id = ? AND e.event_status != 'cancelled'`, [rowId]);
    return [...new Map(rows.map(r => [r.id, r])).values()];
}

async function rowHasLiveBar(conn, row) {
    const id = Number(row.id);
    const [[a]] = await conn.query(
        `SELECT COUNT(*) AS n FROM planning_events
          WHERE event_status != 'cancelled' AND (planning_order_id = ? OR notes LIKE ?)`, [id, `%${id}%`]);
    if (Number(a.n) > 0) return true;
    if (String(row.erp_po_id || '').startsWith('proj-')) {
        const [[cp]] = await conn.query('SELECT order_code FROM planning_orders WHERE id = ?', [id]);
        const code = cp?.order_code;
        if (code) {
            const [[b]] = await conn.query(
                `SELECT COUNT(*) AS n FROM planning_events
                  WHERE event_status != 'cancelled' AND (event_code = CONCAT('ev-proj:', ?) OR event_code LIKE CONCAT('ev-proj:', ?, '-%'))`, [code, code]);
            if (Number(b.n) > 0) return true;
        }
    }
    return false;
}

// One source per business order — read-only audit of the rule
// (orderSources.mjs): the orders eligible in both sources and which source
// each is kept from, the OS orders without size rows, and the planning rows
// / bars of mr_order_entry orders whose source no longer qualifies (hidden
// from the lists now; retired by the sync only with ORDER_SOURCE_RETIRE=1).
app.get(`${BASE}/order-sources/audit`, async (req, res) => {
    try {
        const losers = await sourceLosers(pool, { fresh : true });
        const ph = OS_UNIT_IDS.map(() => '?').join(',');
        const [noSize] = await pool.query(`
            SELECT o.id, o.os_unit_id, o.os_order_code, o.mr_order_code, o.order_qty, o.odd
              FROM \`${OS_DB}\`.os_orders o
             WHERE o.os_unit_id IN (${ph}) AND o.order_status NOT IN ('Closed','Inactive')
               AND o.order_qty > 0 AND o.odd >= ?
               AND NOT EXISTS (SELECT 1 FROM \`${OS_DB}\`.os_order_color_size x WHERE x.os_order_id = o.id)
             ORDER BY o.odd, o.os_order_code`, [...OS_UNIT_IDS, ERP_CUTOFF]);
        const [unmapped] = await pool.query(`
            SELECT o.id, o.os_order_code, o.mr_order_id, o.mr_order_code
              FROM \`${OS_DB}\`.os_orders o
              LEFT JOIN \`${ERP_DB}\`.mr_order_entry oe
                     ON oe.order_id = o.mr_order_id AND oe.order_code = o.mr_order_code
             WHERE o.os_unit_id IN (${ph}) AND o.order_status NOT IN ('Closed','Inactive')
               AND o.order_qty > 0 AND o.odd >= ? AND oe.order_id IS NULL`, [...OS_UNIT_IDS, ERP_CUTOFF]);
        const [stale] = await pool.query(`
            SELECT x.kind, x.why, COUNT(*) AS planning_rows, SUM(x.bars) AS live_bars FROM (
                SELECT 'confirm' AS kind,
                       CASE WHEN COALESCE(oe.os_status, 0) <> 0 THEN CONCAT('os_status ', oe.os_status) ELSE CONCAT('prod_unit ', oe.prod_unit) END AS why,
                       (SELECT COUNT(*) FROM planning_events pe WHERE pe.planning_order_id = p.id AND pe.event_status != 'cancelled') AS bars
                  FROM planning_orders p
                  JOIN \`${ERP_DB}\`.mr_purchase_order po ON po.po_id = CAST(p.erp_po_id AS UNSIGNED)
                  JOIN \`${ERP_DB}\`.mr_order_entry oe ON oe.order_id = po.mr_order_entry_order_id
                 WHERE p.erp_po_id REGEXP '^[0-9]+$' AND (p.shipment_date IS NULL OR p.shipment_date >= ?)
                   AND NOT (${mrSourceOkSql('oe')})
                UNION ALL
                SELECT 'projection',
                       CASE WHEN COALESCE(oe.os_status, 0) <> 0 THEN CONCAT('os_status ', oe.os_status) ELSE CONCAT('prod_unit ', oe.prod_unit) END,
                       (SELECT COUNT(*) FROM planning_events pe
                         WHERE (pe.event_code = CONCAT('ev-proj:', p.order_code) OR pe.event_code LIKE CONCAT('ev-proj:', p.order_code, '-%'))
                           AND pe.event_status != 'cancelled')
                  FROM planning_orders p
                  JOIN \`${ERP_DB}\`.mr_order_entry oe ON CONCAT('proj-', oe.order_id) = p.erp_po_id
                 WHERE p.erp_po_id LIKE 'proj-%' AND p.erp_po_id NOT LIKE 'proj-os-%'
                   AND (p.shipment_date IS NULL OR p.shipment_date >= ?)
                   AND NOT (${mrSourceOkSql('oe')})
            ) x GROUP BY x.kind, x.why`, [ERP_CUTOFF, ERP_CUTOFF]);
        res.json({ success : true,
            identity : 'os_orders.mr_order_id = mr_order_entry.order_id AND os_orders.mr_order_code = mr_order_entry.order_code',
            precedence : 'eligible Confirm data beats Projection only; a tie falls back to os_orders',
            retire : ORDER_SOURCE_RETIRE,
            bothEligible : losers.decisions,
            osWithoutSizeRows : noSize,
            osWithoutErpOrder : unmapped,
            staleMrSource : stale.map(r => ({ ...r, planning_rows : Number(r.planning_rows), live_bars : Number(r.live_bars) })) });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

// Run the flag pass now (Planning Manager) instead of waiting for the sync
app.post(`${BASE}/board-hygiene/flag`, async (req, res) => {
    try {
        const by = String(req.body?.by || '').trim();
        if (!(await isPlanningManager(by))) return res.status(403).json({ success : false, error : 'Planning Manager only' });
        res.json({ success : true, ...(await flagHiddenEvents(pool, `on demand by ${by}`)) });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});
// Daily sewing ACTUALS of one production unit (sewingActuals.mjs): the ERP's
// sewing-out entries per date × PO × colour × line, mapped to board line
// codes, with the line-day manpower where the ERP recorded it. Read only —
// the board shows daily progress and forecasts from it; nothing is written.
//   GET /sewing-actuals?unit_id=2&from=2026-10-01&to=2026-11-18
app.get(`${BASE}/sewing-actuals`, async (req, res) => {
    try {
        const unitId = Number(req.query.unit_id) || 0;
        const unitShort = UNIT_NAMES[unitId];
        if (!unitShort) return res.status(400).json({ success : false, error : 'unit_id must be 1 (MBM), 2 (CEIL) or 3 (AQL)' });
        const today = new Date().toLocaleDateString('en-CA', { timeZone : SNAP_TZ });
        const okDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
        const to   = okDate(req.query.to) ? String(req.query.to) : today;
        const from = okDate(req.query.from) ? String(req.query.from) : new Date(Date.now() - 90 * 86400000).toLocaleDateString('en-CA', { timeZone : SNAP_TZ });
        const [raw] = await pool.query(sewingActualsSql(ERP_DB), [unitShort, from, to]);
        const rows = normalizeActualRows(raw, unitShort);
        const cutoff = rows.reduce((m, r) => (r.date > m ? r.date : m), '') || null;
        res.json({ success : true, unitId, unit : unitShort, from, to, today, cutoff,
            source : `${ERP_DB}.daily_productions (status out, operation 2 = sewing) per date × PO × colour × line; manpower from pt_sewing_daily_line_targets`,
            rows });
    }
    catch (e) { res.status(dbFail(e) ? 503 : 500).json({ success : false, error : e.message }); }
});

// The DB guard's triggers as installed (see installDbGuard) — read only
app.get(`${BASE}/db-guard`, async (req, res) => {
    try {
        const [rows] = await pool.query(
            `SELECT TRIGGER_NAME AS name, EVENT_MANIPULATION AS event, EVENT_OBJECT_TABLE AS \`table\`, CREATED AS created
               FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME LIKE 'mbm_guard_%'`);
        res.json({ success : true, enabled : DB_GUARD, triggers : rows });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});
// What the rule above would retire right now — read only
app.get(`${BASE}/board-hygiene`, async (req, res) => {
    try {
        const hidden = await findHiddenEvents(pool);
        res.json({ success : true, count : hidden.length,
            hidden : hidden.map(e => ({ id : e.id, order : e.order_code, eventCode : e.event_code, line : e.resource_name,
                start : e.start_date, end : e.end_date, qty : Number(e.planned_quantity) || 0, reason : e.reason,
                // 'dropped' | 'unknown' — the order is in no Orders list (goneOrderRule.mjs)
                gone : e.gone || null, offBoard : !!e.offBoard })) });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

// --------------------------------------------------------------------------
// Projected orders for the initial Planning Board (projection-only stage).
// Confirm orders are excluded here at backend level — the board's initial
// dataset never contains them. Sorted by effective PCD ascending.
// --------------------------------------------------------------------------
// a projection of a type outside the Orders list: still in the feed (saved
// strips take their style / buyer / delivery from it), never planned
const OTHER_TYPE = { eligible : false, reason : 'Order type is not bulk / replenishment.' };

app.get(`${BASE}/projected-orders`, async (req, res) => {
    const cutoff     = req.query.cutoff || ERP_CUTOFF;
    const prodUnitId = req.query.prod_unit ? Number(req.query.prod_unit) : null;
    const puf        = prodUnitId ? 'AND oe.prod_unit = ?' : '';
    const pbp        = prodUnitId ? [prodUnitId] : [];
    try {
        // one source per business order: the records of the losing source of
        // an order eligible in both (orderSources.mjs)
        const losers = await sourceLosers();
        // Order codes that already have synced POs (projection→confirm link)
        const [ploRows] = await pool.query(
            `SELECT erp_order_id, COUNT(*) AS po_count FROM planning_orders
             WHERE erp_order_id IS NOT NULL AND erp_order_id != ''
               AND erp_po_id NOT LIKE 'proj-%'
             GROUP BY erp_order_id`
        );
        const linkedPoCount = new Map(ploRows.map(r => [r.erp_order_id, Number(r.po_count)]));

        // Order codes whose confirm POs are ACTUALLY planned on the board —
        // these projections are replaced and must never be auto-planned again
        const [cpRows] = await pool.query(
            `SELECT DISTINCT po.erp_order_id
             FROM planning_orders po
             JOIN planning_events pe ON pe.planning_order_id = po.id AND pe.event_status != 'cancelled'
             WHERE po.erp_order_id IS NOT NULL AND po.erp_order_id != ''
               AND po.erp_po_id NOT LIKE 'proj-%'`
        );
        const confirmPlanned = new Set(cpRows.map(r => r.erp_order_id));
        const groups = await groupQtyInfo();   // incomplete groups: the projection is not replaced

        // OS orders (mbm_os.os_orders, e.g. os unit 20 = AQL): appended to
        // the ERP projections of their MAPPED production unit — the list
        // shows the OS order code, OS style and OS qty (the unit's share).
        const osProjectedRows = async units => {
            if (!units.length) return [];
            const ph = units.map(() => '?').join(',');
            const [osRows] = await pool.query(`
                SELECT
                    o.os_order_code                                        AS order_code,
                    o.order_status,
                    COALESCE(ob.b_name, b.b_name)                          AS buyer_name,
                    o.style                                                AS style_no,
                    COALESCE(NULLIF(o.product_type, ''), pt.prd_type_name, s.stl_type) AS product_category,
                    o.order_qty                                            AS order_qty,
                    o.odd                                                  AS shipment_date,
                    ${OS_SMV_SQL} AS smv,
                    oe.unit_id, o.os_unit_id AS prod_unit,
                    COALESCE(o.pcd, oe.pcd)                                AS source_pcd,
                    o.mr_order_code, o.mr_order_id,
                    oe.order_type                                          AS mbm_type
                FROM \`${OS_DB}\`.os_orders o
                LEFT JOIN \`${ERP_DB}\`.mr_order_entry oe
                       ON oe.order_id = o.mr_order_id AND oe.order_code = o.mr_order_code
                LEFT JOIN \`${ERP_DB}\`.mr_buyer b ON b.b_id = oe.mr_buyer_b_id
                LEFT JOIN \`${ERP_DB}\`.mr_buyer ob ON ob.b_id = o.buyer_id
                LEFT JOIN \`${ERP_DB}\`.mr_style s ON s.stl_id = oe.mr_style_stl_id
                LEFT JOIN \`${ERP_DB}\`.mr_product_type pt ON pt.prd_type_id = s.prd_type_id
                WHERE o.os_unit_id IN (${ph})
                  AND o.order_status NOT IN ('Closed','Inactive')
                  AND o.order_qty > 0
                  AND o.odd >= ?${sqlNotIn('o.id', losers.osIds)}
                ORDER BY shipment_date, order_code
            `, [...units, cutoff]);
            const completedOs = await completedOrderCodes();
            return osRows.map(r => {
                const pcd  = resolveEffectivePcd(r.source_pcd, r.shipment_date);
                const done = completedOs.has(r.order_code);
                const elig = done
                    ? { eligible : false, reason : 'Order marked complete - removed from the board.' }
                    : !listTypeOk(r.mbm_type) ? OTHER_TYPE
                    : projectedEligibility({ orderStatus : r.order_status });
                return {
                    order_type       : 'projected',
                    order_code       : r.order_code,
                    mr_order_code    : r.mr_order_code,
                    mr_order_id      : r.mr_order_id,
                    buyer_name       : r.buyer_name,
                    style_no         : r.style_no,
                    product_category : r.product_category,
                    order_qty        : Number(r.order_qty),
                    shipment_date    : r.shipment_date,
                    smv              : Number(r.smv) || 0,
                    unit_id          : r.unit_id,
                    // os_unit_id → planning prod unit (os_units 20 = AQL/3)
                    prod_unit        : OS_UNIT_MAP[r.prod_unit] ?? r.prod_unit,
                    source_pcd       : r.source_pcd,
                    effective_pcd    : pcd.effective_pcd,
                    pcd_source       : pcd.pcd_source,
                    pcd_status       : pcd.pcd_status,
                    replaced         : false,
                    linked_po_count  : linkedPoCount.get(r.order_code) || 0,
                    group_incomplete : groupFlag(groups, r.order_code),
                    eligible_for_initial_board : elig.eligible,
                    eligibility_reason         : elig.reason,
                    plan_warning     : pcd.pcd_status === 'missing' ? 'Cannot auto-plan: valid PCD is missing.'
                                     : !(Number(r.order_qty) > 0)   ? 'Cannot auto-plan: order quantity is 0 (os_orders.order_qty).'
                                     : null
                };
            });
        };

        const [rows] = await pool.query(`
            SELECT
                oe.order_code,
                oe.order_status,
                b.b_name                                                AS buyer_name,
                s.stl_no                                                AS style_no,
                COALESCE(pt.prd_type_name, s.stl_type)                 AS product_category,
                COALESCE(NULLIF(oe.order_qty, 0), NULLIF(SUM(po.po_qty), 0), 0) AS order_qty,
                COALESCE(MIN(po.po_ex_fty), oe.order_delivery_date)    AS shipment_date,
                ${MR_SMV_SQL} AS smv,
                oe.unit_id, oe.prod_unit,
                oe.pcd                                                  AS source_pcd,
                oe.order_type
            FROM \`${ERP_DB}\`.mr_order_entry oe
            JOIN \`${ERP_DB}\`.mr_buyer b ON b.b_id = oe.mr_buyer_b_id
            JOIN \`${ERP_DB}\`.mr_style s ON s.stl_id = oe.mr_style_stl_id
            LEFT JOIN \`${ERP_DB}\`.mr_product_type pt ON pt.prd_type_id = s.prd_type_id
            LEFT JOIN \`${ERP_DB}\`.mr_purchase_order po
                   ON po.mr_order_entry_order_id = oe.order_id AND po.po_qty > 0
            WHERE oe.order_status NOT IN ('Closed','Inactive')
              AND ${erpOrderOk('oe')}
              AND ${mrSourceOkSql('oe')}${sqlNotIn('oe.order_id', losers.mrIds)}
              ${puf}
            GROUP BY oe.order_id, oe.order_code, oe.order_status, b.b_name, s.stl_no,
                     pt.prd_type_name, s.stl_type, oe.unit_id, oe.prod_unit, oe.order_qty,
                     oe.order_delivery_date, s.production_smv, s.stl_smv, s.unit_wise_production_smv, oe.pcd, oe.order_type
            HAVING COALESCE(MIN(po.po_ex_fty), oe.order_delivery_date) >= ?
        `, [...pbp, cutoff]);

        const completed = await completedOrderCodes();

        const out = rows.map(r => {
            const pcd  = resolveEffectivePcd(r.source_pcd, r.shipment_date);
            const done = completed.has(r.order_code);
            const elig = done
                ? { eligible : false, reason : 'Order marked complete - removed from the board.' }
                : !listTypeOk(r.order_type) ? OTHER_TYPE
                : projectedEligibility({ orderStatus : r.order_status });
            const linked = linkedPoCount.get(r.order_code) || 0;
            return {
                order_type       : 'projected',
                order_code       : r.order_code,
                buyer_name       : r.buyer_name,
                style_no         : r.style_no,
                product_category : r.product_category,
                order_qty        : Number(r.order_qty),
                shipment_date    : r.shipment_date,
                smv              : Number(r.smv) || 0,
                unit_id          : r.unit_id,
                prod_unit        : r.prod_unit,
                source_pcd       : r.source_pcd,
                effective_pcd    : pcd.effective_pcd,
                pcd_source       : pcd.pcd_source,
                pcd_status       : pcd.pcd_status,
                // confirm POs planned — projection replaced; never while the
                // order's confirm rows are held (group quantity not complete)
                replaced         : confirmPlanned.has(r.order_code) && !groups.held.has(r.order_code),
                linked_po_count  : linked,
                group_incomplete : groupFlag(groups, r.order_code),
                eligible_for_initial_board : elig.eligible,
                eligibility_reason         : elig.reason,
                plan_warning     : pcd.pcd_status === 'missing' ? 'Cannot auto-plan: valid PCD is missing.'
                                 : !(Number(r.order_qty) > 0)   ? 'Cannot auto-plan: order quantity is 0 in ERP (mr_order_entry.order_qty).'
                                 : null
            };
        });
        // OS orders join their mapped unit's list (os 20 → AQL/3), and the
        // all-units list carries every OS unit's orders
        const osUnits = prodUnitId == null ? OS_UNIT_IDS : osUnitsForProdUnit(prodUnitId);
        if (osUnits.length) out.push(...await osProjectedRows(osUnits));
        // Effective PCD ascending; missing-PCD orders stay visible at the end
        out.sort((a, b) => {
            if (!a.effective_pcd && !b.effective_pcd) return String(a.order_code).localeCompare(String(b.order_code));
            if (!a.effective_pcd) return 1;
            if (!b.effective_pcd) return -1;
            return a.effective_pcd < b.effective_pcd ? -1 : a.effective_pcd > b.effective_pcd ? 1 : 0;
        });
        res.json({ success : true, rows : out, total : out.length });
    }
    catch (e) {
        res.status(500).json({ success : false, error : e.message });
    }
});

// --------------------------------------------------------------------------
// All Orders list: projected (mr_order_entry) + confirm (planning_orders + ERP)
// --------------------------------------------------------------------------
app.get(`${BASE}/all-orders`, async (req, res) => {
    const cutoff     = req.query.cutoff || ERP_CUTOFF;
    const prodUnitId = req.query.prod_unit ? Number(req.query.prod_unit) : null;
    const puf        = prodUnitId ? 'AND oe.prod_unit = ?' : '';
    const pbp        = prodUnitId ? [prodUnitId] : [];

    try {
        // one source per business order: the records of the losing source of
        // an order eligible in both (orderSources.mjs) — the same exclusion
        // for the Projection rows and the Confirm rows, so filtering one view
        // never brings the order back from the other source
        const losers = await sourceLosers();
        // Order codes whose confirm POs are ACTUALLY planned on the board
        // (have live planning events). Merely-synced POs do NOT replace the
        // projection — its status stays planned/unplanned until a confirm
        // order takes its slot.
        const [ploRows] = await pool.query(
            `SELECT DISTINCT po.erp_order_id
             FROM planning_orders po
             JOIN planning_events pe ON pe.planning_order_id = po.id AND pe.event_status != 'cancelled'
             WHERE po.erp_order_id IS NOT NULL AND po.erp_order_id != ''
               AND po.erp_po_id NOT LIKE 'proj-%'`
        );
        const plannedOrderCodes = new Set(ploRows.map(r => r.erp_order_id));
        const completedSet = await completedOrderCodes();

        // ALL order codes with synced confirm POs (planned or not) — a
        // projection with none is still waiting for its confirm to arrive
        const [syncRows] = await pool.query(
            `SELECT DISTINCT erp_order_id FROM planning_orders
             WHERE erp_order_id IS NOT NULL AND erp_order_id != ''
               AND erp_po_id NOT LIKE 'proj-%'`
        );
        const syncedOrderCodes = new Set(syncRows.map(r => r.erp_order_id));

        // Pre-fetch hr_unit short names for display (same DB as projected query — fast)
        const [huRows] = await pool.query(
            `SELECT hr_unit_id, hr_unit_short_name FROM \`${ERP_DB}\`.hr_unit`
        );
        const unitShortName = new Map(huRows.map(r => [r.hr_unit_id, r.hr_unit_short_name]));

        // Pre-fetch order_code → {prod_unit, unit_id, order_qty} from mr_order_entry (for confirm rows)
        const [puRows] = await pool.query(
            `SELECT order_code, prod_unit, unit_id, order_qty, order_delivery_date, order_type, is_tba, os_status
             FROM \`${ERP_DB}\`.mr_order_entry
             WHERE order_code IS NOT NULL AND order_code != ''`
        );
        const erpOrderMap = new Map(puRows.map(r => [r.order_code, {
            prod_unit : r.prod_unit, unit_id : r.unit_id, order_qty : r.order_qty,
            order_delivery_date : r.order_delivery_date,
            order_type : r.order_type, is_tba : r.is_tba, os_status : r.os_status, erp : true
        }]));

        // OS order codes (GSL-…) resolve to their MAPPED unit (os 20 → AQL/3)
        // and the OS order's own qty — so their confirm rows pass the unit
        // filter and show the unit's share, not the master order's total
        if (OS_UNIT_IDS.length) {
            const osPhAll = OS_UNIT_IDS.map(() => '?').join(',');
            const [osMapRows] = await pool.query(
                `SELECT o.os_order_code, o.order_qty, o.os_unit_id, o.odd, o.mr_order_code, oe.order_type AS mbm_type,
                        COALESCE(NULLIF(s.stl_no, ''), o.mr_style) AS mr_style, b.b_name AS mr_buyer
                 FROM \`${OS_DB}\`.os_orders o
                 LEFT JOIN \`${ERP_DB}\`.mr_order_entry oe ON oe.order_id = o.mr_order_id AND oe.order_code = o.mr_order_code
                 LEFT JOIN \`${ERP_DB}\`.mr_buyer b ON b.b_id = oe.mr_buyer_b_id
                 LEFT JOIN \`${ERP_DB}\`.mr_style s ON s.stl_id = oe.mr_style_stl_id
                 WHERE o.os_unit_id IN (${osPhAll})`,
                [...OS_UNIT_IDS]);
            for (const r of osMapRows) {
                erpOrderMap.set(r.os_order_code, {
                    prod_unit : OS_UNIT_MAP[r.os_unit_id] ?? r.os_unit_id,
                    unit_id   : null,
                    order_qty : r.order_qty,
                    order_delivery_date : r.odd,
                    erp_order_code : r.mr_order_code || null,   // the MBM order the OS order belongs to
                    mbm_type       : r.mbm_type,                // …and its order type (list rule)
                    erp_buyer_name : r.mr_buyer || null,        // …and that order's original buyer
                    erp_style      : r.mr_style || null         // …and the ERP style behind the OS style name
                });
            }
        }

        // 1. Projected orders: one row per mr_order_entry (no cross-DB planning join).
        // OS orders (mbm_os.os_orders, e.g. os unit 20 = AQL/3): appended to
        // their MAPPED unit's rows — OS order code / style / qty displayed.
        const osAllOrdersRows = async units => {
            if (!units.length) return [];
            const ph = units.map(() => '?').join(',');
            const [r] = await pool.query(`
                SELECT
                    'projected'                                            AS order_type,
                    o.os_order_code                                        AS order_code,
                    COALESCE(ob.b_name, b.b_name)                          AS buyer_name,
                    o.style                                                AS style_no,
                    COALESCE(NULLIF(o.product_type, ''), pt.prd_type_name, s.stl_type) AS product_category,
                    o.order_qty                                            AS order_qty,
                    NULL                                                   AS po_qty,
                    NULL                                                   AS po_number,
                    NULL                                                   AS color,
                    o.odd                                                  AS shipment_date,
                    o.odd                                                  AS order_delivery_date,
                    o.mr_order_code                                        AS erp_order_code,
                    COALESCE(NULLIF(s.stl_no, ''), o.mr_style)             AS erp_style,
                    b.b_name                                               AS erp_buyer_name,
                    ${OS_SMV_SQL} AS smv,
                    oe.unit_id,
                    o.os_unit_id                                           AS prod_unit,
                    COALESCE(o.pcd, oe.pcd)                                AS source_pcd,
                    o.created_at                                           AS created_at,
                    NULL AS start_date, NULL AS end_date, NULL AS resource_name
                FROM \`${OS_DB}\`.os_orders o
                LEFT JOIN \`${ERP_DB}\`.mr_order_entry oe
                       ON oe.order_id = o.mr_order_id AND oe.order_code = o.mr_order_code
                LEFT JOIN \`${ERP_DB}\`.mr_buyer b ON b.b_id = oe.mr_buyer_b_id
                LEFT JOIN \`${ERP_DB}\`.mr_buyer ob ON ob.b_id = o.buyer_id
                LEFT JOIN \`${ERP_DB}\`.mr_style s ON s.stl_id = oe.mr_style_stl_id
                LEFT JOIN \`${ERP_DB}\`.mr_product_type pt ON pt.prd_type_id = s.prd_type_id
                WHERE o.os_unit_id IN (${ph})
                  AND o.order_status NOT IN ('Closed','Inactive')
                  AND o.order_qty > 0
                  AND ${listTypeOkSql('oe')}
                  AND o.odd >= ?${sqlNotIn('o.id', losers.osIds)}
                ORDER BY shipment_date, order_code
            `, [...units, cutoff]);
            // os_unit_id → planning prod unit (os_units 20 = AQL/3)
            for (const x of r) x.prod_unit = OS_UNIT_MAP[x.prod_unit] ?? x.prod_unit;
            return r;
        };

        const [projRows] = await pool.query(`
            SELECT
                'projected'                                                AS order_type,
                oe.order_code,
                b.b_name                                                   AS buyer_name,
                s.stl_no                                                   AS style_no,
                COALESCE(pt.prd_type_name, s.stl_type)                    AS product_category,
                COALESCE(NULLIF(oe.order_qty, 0), NULLIF(SUM(po.po_qty), 0), 0) AS order_qty,
                NULL                                                       AS po_qty,
                NULL                                                       AS po_number,
                NULL                                                       AS color,
                COALESCE(MIN(po.po_ex_fty), oe.order_delivery_date)       AS shipment_date,
                oe.order_delivery_date                                     AS order_delivery_date,
                ${MR_SMV_SQL} AS smv,
                oe.unit_id,
                oe.prod_unit,
                oe.pcd                                                     AS source_pcd,
                MAX(oe.created_at)                                         AS created_at,
                NULL AS start_date, NULL AS end_date, NULL AS resource_name
            FROM \`${ERP_DB}\`.mr_order_entry oe
            JOIN \`${ERP_DB}\`.mr_buyer b ON b.b_id = oe.mr_buyer_b_id
            JOIN \`${ERP_DB}\`.mr_style s ON s.stl_id = oe.mr_style_stl_id
            LEFT JOIN \`${ERP_DB}\`.mr_product_type pt ON pt.prd_type_id = s.prd_type_id
            LEFT JOIN \`${ERP_DB}\`.mr_purchase_order po
                   ON po.mr_order_entry_order_id = oe.order_id AND po.po_qty > 0
            WHERE oe.order_status NOT IN ('Closed','Inactive')
              AND ${erpListOk('oe')}
              AND ${mrSourceOkSql('oe')}${sqlNotIn('oe.order_id', losers.mrIds)}
              ${puf}
            GROUP BY oe.order_id, oe.order_code, b.b_name, s.stl_no,
                     pt.prd_type_name, s.stl_type, oe.unit_id, oe.prod_unit, oe.order_qty,
                     oe.order_delivery_date, s.production_smv, s.stl_smv, s.unit_wise_production_smv, oe.pcd
            HAVING COALESCE(MIN(po.po_ex_fty), oe.order_delivery_date) >= ?
            ORDER BY shipment_date, order_code
        `, [...pbp, cutoff]);

        // OS orders join their mapped unit's list (os 19 → MBM/1, 48 → CEIL/2,
        // 20 → AQL/3); the all-units list carries every OS unit's orders
        const osUnits2 = prodUnitId == null ? OS_UNIT_IDS : osUnitsForProdUnit(prodUnitId);
        if (osUnits2.length) projRows.push(...await osAllOrdersRows(osUnits2));

        // Saved projection board events (event_code 'ev-proj:<order_code>') —
        // fill line / start / end for projected rows that are planned in DB
        const [projEvRows] = await pool.query(`
            SELECT pe.event_code, pe.start_date, pe.end_date, pr.resource_name
            FROM planning_events pe
            LEFT JOIN planning_assignments pa ON pa.event_id = pe.id AND pa.is_primary = 1
            LEFT JOIN planning_resources pr ON pr.id = pa.resource_id
            WHERE pe.event_code LIKE 'ev-proj:%' AND pe.event_status != 'cancelled'
        `);
        const projEvByCode = new Map(projEvRows.map(e => [String(e.event_code).slice(8), e]));

        // Enrich projected rows with planning_status and unit name lookups.
        // Status precedence: a projection whose OWN bar is live on the board
        // is PLANNED — 'replaced' only applies when the projection bar is
        // gone and a planned confirm order has taken its slot.
        const groups = await groupQtyInfo();
        projRows.forEach(r => {
            r.group_incomplete = groupFlag(groups, r.order_code);
            r.has_confirm      = syncedOrderCodes.has(r.order_code);
            r.prod_unit_name   = r.prod_unit ? (unitShortName.get(r.prod_unit) || null) : null;
            r.unit_short_name  = r.unit_id   ? (unitShortName.get(r.unit_id)   || null) : null;
            r.grouping_status  = 'not_applicable';   // projection orders never use PO grouping
            r.delivery_status  = null;
            r.po_count         = 0;
            r.po_details       = [];
            const pcd = resolveEffectivePcd(r.source_pcd, r.shipment_date);
            r.effective_pcd    = pcd.effective_pcd;
            r.pcd_source       = pcd.pcd_source;
            r.pcd_status       = pcd.pcd_status;
            r.eligible_for_initial_board = true;
            r.board_note       = !(Number(r.order_qty) > 0)
                ? 'Cannot auto-plan: order quantity is 0 in ERP (mr_order_entry.order_qty).'
                : 'Projected - included in initial capacity planning.';
            const ev = projEvByCode.get(r.order_code);
            if (ev) {
                r.start_date    = ev.start_date;
                r.end_date      = ev.end_date;
                r.resource_name = ev.resource_name;
            }
            // A planned confirm order replaces the projection — this wins even
            // when a stale ev-proj event is still lying around in the DB.
            // A completed order outranks everything.
            if (completedSet.has(r.order_code)) {
                r.planning_status = 'completed';
                r.board_note = 'Order marked complete - removed from the board.';
                r.start_date = null; r.end_date = null; r.resource_name = null;
            }
            else if (plannedOrderCodes.has(r.order_code) && !groups.held.has(r.order_code)) {
                r.planning_status = 'replaced';
            }
            else {
                r.planning_status = ev ? 'fully_planned' : 'unplanned';
            }
        });

        // ?only=projected — the order book alone (one row per order, no confirm
        // PO rows): the "Available Order" summary reads every unit this way
        if (req.query.only === 'projected') {
            return res.json({ success : true, rows : projRows, total : projRows.length,
                erpByOrder : await erpOrderInfo(projRows.map(r => r.order_code)) });   // ERP garments type per order (list "Product")
        }

        // 2. Confirm orders: one row per PO from planning_orders
        //    planning_status is derived from actual planning_events (not stale planning_orders status)
        //    One row per PO with its planning event/resource; grouping happens in JS below.
        const [confRows] = await pool.query(`
            SELECT
                po.id                                                      AS plo_id,
                po.order_code,
                po.buyer_name,
                po.style_no,
                po.product_category,
                po.order_quantity                                          AS po_qty,
                po.remaining_quantity,
                po.po_number,
                po.color,
                po.shipment_date,
                /* the ERP style's SMV as it stands NOW (planner, 2026-12-30: "not one
                   mismatch in the list") — the stored figure follows only with the
                   sync, and never for an order the sync no longer reads (completed) */
                COALESCE(NULLIF(${MR_SMV_SQL}, 0), po.smv)                 AS smv,
                po.pcd                                                     AS source_pcd,
                po.unit_id,
                po.planning_status                                         AS raw_status,
                COALESCE(epo.created_at, po.created_at)                    AS created_at,
                pe.id                                                      AS event_id,
                pe.start_date,
                pe.end_date,
                pa.resource_id,
                pr.resource_name,
                pr.manpower,
                pr.default_efficiency
            FROM planning_orders po
            LEFT JOIN \`${ERP_DB}\`.mr_purchase_order epo ON epo.po_id = po.erp_po_id
            LEFT JOIN \`${ERP_DB}\`.mr_order_entry oe ON oe.order_id = epo.mr_order_entry_order_id AND oe.order_code = po.order_code
            LEFT JOIN \`${ERP_DB}\`.mr_style s ON s.stl_id = oe.mr_style_stl_id
            LEFT JOIN planning_events pe ON pe.planning_order_id = po.id AND pe.event_status != 'cancelled'
            LEFT JOIN planning_assignments pa ON pa.event_id = pe.id AND pa.is_primary = 1
            LEFT JOIN planning_resources pr ON pr.id = pa.resource_id
            WHERE (po.shipment_date IS NULL OR po.shipment_date >= ?)
              AND po.po_number IS NOT NULL AND po.po_number != ''
              AND po.planning_status != 'cancelled'
            ORDER BY po.order_code, po.color, po.shipment_date
        `, [cutoff]);
        // one order, one SMV: a PO row reads the figure of its order's own row
        // above (the ERP as it stands now — also for a GSL order, and for a PO
        // the ERP has since re-created under another id)
        {
            const smvOf = new Map(projRows.filter(r => Number(r.smv) > 0).map(r => [r.order_code, Number(r.smv)]));
            for (const r of confRows) if (smvOf.has(r.order_code)) r.smv = smvOf.get(r.order_code);
        }

        // Consolidated bars carry their member PO row ids in notes.idList — a row
        // with no anchored event is still planned when another row's event lists it
        const [idlEvents] = await pool.query(`
            SELECT pe.id AS event_id, pe.notes, pe.start_date, pe.end_date,
                   pa.resource_id, pr.resource_name, pr.manpower, pr.default_efficiency
            FROM planning_events pe
            LEFT JOIN planning_assignments pa ON pa.event_id = pe.id AND pa.is_primary = 1
            LEFT JOIN planning_resources pr ON pr.id = pa.resource_id
            WHERE pe.notes LIKE '%idList%' AND pe.event_status != 'cancelled'
        `);
        const idListCover = new Map();
        for (const ev of idlEvents) {
            let ids = [];
            try { ids = JSON.parse(ev.notes || '{}').idList || []; }
            catch { /* malformed notes: skip */ }
            for (const id of ids) {
                const n = Number(id);
                if (n && !idListCover.has(n)) idListCover.set(n, ev);
            }
        }
        for (const r of confRows) {
            if (r.event_id) continue;
            const cov = idListCover.get(Number(r.plo_id));
            if (!cov) continue;
            r.event_id            = cov.event_id;
            r.start_date          = cov.start_date;
            r.end_date            = cov.end_date;
            r.resource_id         = cov.resource_id;
            r.resource_name       = cov.resource_name;
            r.manpower            = cov.manpower;
            r.default_efficiency  = cov.default_efficiency;
        }

        // Existing line workload: latest scheduled end per resource (for availableFrom)
        const [wlRows] = await pool.query(`
            SELECT pa.resource_id, MAX(pe.end_date) AS busy_until
            FROM planning_events pe
            JOIN planning_assignments pa ON pa.event_id = pe.id AND pa.is_primary = 1
            WHERE pe.event_status != 'cancelled'
            GROUP BY pa.resource_id
        `);
        const lineBusyUntil = new Map(wlRows.map(r => [r.resource_id, r.busy_until]));

        // Dedupe by planning_orders row id (NOT po_number — ERP reuses one PO
        // number across colours): the events LEFT JOIN can duplicate a row when
        // it has several events — keep the row with an event if any
        const byPo = new Map();
        for (const r of confRows) {
            const prev = byPo.get(r.plo_id);
            if (!prev || (!prev.event_id && r.event_id)) byPo.set(r.plo_id, r);
        }
        const poRows = [...byPo.values()];

        // Total order qty per order_code (across all POs of the order)
        const orderTotals = new Map();
        for (const r of poRows) {
            orderTotals.set(r.order_code, (orderTotals.get(r.order_code) || 0) + Number(r.po_qty || 0));
        }

        // Bucket POs by order_code + colour (stable colour key: name synced from ERP clr_id);
        // groupAndSplit makes ONE group of the colour — the POs of one order
        // with the same colour are one list row with the colour's first PO
        // delivery, whatever their delivery dates (planner, 2026-12-26),
        // whether they are planned or not
        const buckets = new Map();
        for (const r of poRows) {
            const key = `${r.order_code}::${r.color || 'NO-COLOR'}`;
            if (!buckets.has(key)) buckets.set(key, []);
            buckets.get(key).push(r);
        }

        const today = new Date().toISOString().slice(0, 10);
        const groupedConf = [];
        for (const [, members] of buckets) {
            const first = members[0];
            // Proposed line = primary resource of any already-planned member PO
            const plannedMember = members.find(m => m.resource_id);
            const line = plannedMember ? {
                name          : plannedMember.resource_name,
                manpower      : plannedMember.manpower,
                efficiency    : plannedMember.default_efficiency,
                availableFrom : lineBusyUntil.get(plannedMember.resource_id) || today
            } : null;

            const groups = groupAndSplit({
                orderCode : first.order_code,
                color     : first.color,
                smv       : Number(first.smv) || 0,
                line,
                pos       : members.map(m => ({
                    id            : m.plo_id,
                    po_number     : m.po_number,
                    qty           : Number(m.po_qty),
                    remaining_qty : Number(m.remaining_quantity ?? m.po_qty),
                    delivery      : m.shipment_date,
                    planned       : !!m.event_id
                }))
            });

            for (const g of groups) {
                const memberRows   = members.filter(m => g.pos.some(p =>
                    p.id != null ? p.id === m.plo_id : p.po_number === m.po_number));
                const plannedRows  = memberRows.filter(m => m.event_id);
                const allPlanned   = plannedRows.length === memberRows.length && memberRows.length > 0;
                const somePlanned  = plannedRows.length > 0;
                // The group's own share on the lines: a group that is only partly
                // planned (a PO of the same colour and date that came later is
                // still in the pool) is listed as ONE row — the list shows it
                // as still to plan, with this quantity noted as already on a line.
                // A bar parked on a Holding Row is on the board, not on a line.
                const isHoldRow    = m => /^holding\s*row/i.test(String(m.resource_name || ''));
                const lineRows     = plannedRows.filter(m => !isHoldRow(m));
                const lineNames    = [...new Set(lineRows.map(m => m.resource_name).filter(Boolean))];
                const groupLine    = lineNames.join(', ') || plannedRows[0]?.resource_name || line?.name || null;
                // Prefer actual event dates over simulation when POs are already planned
                const actualStart  = plannedRows.length ? plannedRows.reduce((min, m) => !min || m.start_date < min ? m.start_date : min, null) : null;
                const actualEnd    = plannedRows.length ? plannedRows.reduce((max, m) => !max || m.end_date > max ? m.end_date : max, null) : null;
                const plannedStart = actualStart ? new Date(actualStart) : g.planned_start_at;
                const plannedEnd   = actualEnd   ? new Date(actualEnd)   : g.planned_complete_at;

                const gForStatus = { ...g, planned_start_at : plannedStart, planned_complete_at : plannedEnd };
                const confPcd = resolveEffectivePcd(first.source_pcd, g.earliest_delivery);
                groupedConf.push({
                    effective_pcd    : confPcd.effective_pcd,
                    pcd_source       : confPcd.pcd_source,
                    pcd_status       : confPcd.pcd_status,
                    order_type       : 'confirm',
                    order_code       : first.order_code,
                    buyer_name       : first.buyer_name,
                    style_no         : first.style_no,
                    product_category : first.product_category,
                    order_qty        : orderTotals.get(first.order_code) || g.group_quantity,
                    po_qty           : g.group_quantity,
                    po_number        : g.pos[0]?.po_number || first.po_number,
                    po_count         : g.pos.length,
                    po_list          : g.pos.map(p => p.po_number),
                    po_details       : memberRows.map(m => ({
                        id       : m.plo_id,          // planning_orders.id — the board bar's dbId / idList
                        po       : m.po_number,
                        qty      : Number(m.po_qty),
                        delivery : m.shipment_date,
                        planned  : !!m.event_id,
                        line     : m.resource_name || null,
                        start    : m.start_date || null,
                        end      : m.end_date || null
                    })),
                    color            : first.color,
                    created_at       : memberRows.reduce((mx, m) =>
                        m.created_at && (!mx || m.created_at > mx) ? m.created_at : mx, null),
                    shipment_date    : g.earliest_delivery,
                    smv              : first.smv,
                    unit_id          : first.unit_id,
                    // fully planned = every PO on a line (or every PO parked: the
                    // list shows that as "holding"); a mix is partly planned
                    // (every PO row closed with its finished strip: a completed row
                    // of the list, not quantity still to plan — stripDone.mjs)
                    planning_status  : groupRowsDone(memberRows) ? 'completed'
                                     : allPlanned && (lineRows.length === memberRows.length || !lineRows.length) ? 'fully_planned'
                                     : somePlanned ? 'partially_planned' : 'unplanned',
                    planned_qty     : lineRows.reduce((t, m) => t + (Number(m.po_qty) || 0), 0),
                    planned_lines    : lineNames.join(', '),
                    has_holding      : plannedRows.length > lineRows.length,
                    start_date       : plannedStart,
                    end_date         : plannedEnd,
                    resource_name    : groupLine,
                    group_key        : g.group_key,
                    grouping_status  : g.grouping_status,
                    split_reason     : g.split_reason,
                    delivery_status  : deliveryStatus(gForStatus),
                    validation_notes : g.validation_notes
                });
            }
        }

        // Enrich confirm groups with prod_unit from pre-fetched ERP map
        groupedConf.forEach(r => {
            const erpInfo      = erpOrderMap.get(r.order_code) || {};
            // Order Qty always mirrors the SOURCE (mr_order_entry.order_qty) —
            // the sum of synced PO rows is only a fallback
            if (Number(erpInfo.order_qty) > 0) r.order_qty = Number(erpInfo.order_qty);
            // ERP order delivery (mr_order_entry.order_delivery_date / os_orders.odd)
            // drives the Planning Month; the PO delivery is only a fallback
            r.order_delivery_date = erpInfo.order_delivery_date || r.shipment_date || null;
            r.erp_order_code   = erpInfo.erp_order_code || null;   // OS confirm → its MBM order
            r.erp_buyer_name   = erpInfo.erp_buyer_name || null;   // …and the MBM order's original buyer
            r.erp_style        = erpInfo.erp_style || null;        // …and the ERP style number
            r.prod_unit        = erpInfo.prod_unit ?? null;
            r.prod_unit_name   = r.prod_unit ? (unitShortName.get(r.prod_unit) || null) : null;
            r.unit_short_name  = r.unit_id   ? (unitShortName.get(r.unit_id)   || null) : null;
            r.eligible_for_initial_board = false;
            r.board_note       = 'Confirm Order - not included in the initial projection plan.';
            if (completedSet.has(r.order_code)) {
                r.planning_status = 'completed';
                r.board_note = 'Order marked complete - removed from the board.';
                r.start_date = null; r.end_date = null; r.resource_name = null;
            }
            else if (r.planning_status === 'completed') {
                r.board_note = 'Strip marked complete - these PO rows are closed (Re-open brings them back).';
                r.start_date = null; r.end_date = null; r.resource_name = null;
            }
        });

        // Filter by prod_unit in JS (planning_orders lacks this column), and
        // apply the list rule to confirm groups of ERP orders (type / TBA / unit)
        const filteredConf = groupedConf.filter(r => {
            if (prodUnitId && r.prod_unit !== prodUnitId) return false;
            // an order kept from its OTHER source contributes no confirm row here
            if (losers.mrCodes.has(r.order_code) || losers.osCodes.has(r.order_code)) return false;
            const erpInfo = erpOrderMap.get(r.order_code);
            // an mr_order_entry order: the list rule incl. the source rule
            // (os_status = 0, MBM / CEIL / AQL); an OS order is judged by its unit
            // and by the order type of its MBM order
            return erpInfo?.erp ? erpListOkRow(erpInfo) : listTypeOk(erpInfo?.mbm_type);
        });

        // Actual sewing output of each confirm row (ERP daily_productions per
        // PO row — the figures the pool and the bars carry): the list's
        // quantity tiles count what has already left the line with Planned,
        // so Planned + Holding Qty + Unplanned add up to the Order Qty
        try {
            const sewIds = [...new Set(filteredConf.flatMap(r => (r.po_details || []).map(d => Number(d.id))).filter(i => i > 0))];
            const sewRows = [];
            for (let i = 0; i < sewIds.length; i += 1500) {
                const part = sewIds.slice(i, i + 1500);
                const [rs] = await pool.query(
                    `SELECT id, erp_po_id, order_quantity, prod_unit, unit_id, shipment_date FROM planning_orders
                      WHERE id IN (${part.map(() => '?').join(',')})`, part);
                sewRows.push(...rs);
            }
            if (sewRows.length) {
                const sew = await sewingOutputForRows(sewRows);
                for (const r of filteredConf) {
                    let sewn = 0;
                    for (const d of r.po_details || []) {
                        const so = sew.get(Number(d.id));
                        if (!so) continue;
                        d.sewn = Number(so.sewn) || 0;
                        sewn += Math.min(Number(d.qty) || 0, d.sewn);
                    }
                    r.sewn_qty = sewn;
                }
            }
        }
        catch (e) { console.warn(`[all-orders] sewing output skipped: ${e.message}`); }

        for (const r of filteredConf) r.group_incomplete = groupFlag(groups, r.order_code);
        const allRows = [...projRows, ...filteredConf];
        // ERP garments type per order (mr_style.gmt_id → Blazer, Chino, 5 Pocket…;
        // an OS order through its MBM twin) — the list's "Product" column
        const erpByOrder = await erpOrderInfo(allRows.map(r => r.order_code));
        res.json({ success : true, rows : allRows, total : allRows.length, erpByOrder });
    }
    catch (e) {
        res.status(500).json({ success : false, error : e.message });
    }
});

app.get(`${BASE}/sync-erp-orders`, async (req, res) => {
    try {
        const since = req.query.since || ERP_CUTOFF;
        const [sql, params] = ERP_QUERY(since, (await sourceLosers()).mrIds);
        const [rows] = await pool.query(sql, params);
        res.json({ success : true, count : rows.length, rows });
    }
    catch (e) {
        res.status(500).json({ success : false, error : e.message });
    }
});

// Manual sync trigger: runs the SAME logic as the scheduled auto-sync,
// including the removal of POs deleted/status-3 in ERP — a manual sync must
// never leave stale rows behind that the scheduled one would have removed.
app.post(`${BASE}/sync-erp-orders`, async (req, res) => {
    try {
        const result = await runAutoSync();
        if (!result) return res.json({ success : true, skipped : true, message : 'A sync is already running' });
        res.json({ success : true, ...result });
    }
    catch (e) {
        res.status(500).json({ success : false, error : e.message });
    }
});

// --------------------------------------------------------------------------
// Users & authentication: planning_users table, scrypt password hashes
// (no plain-text passwords are ever stored)
// --------------------------------------------------------------------------
function hashPassword(pw) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(String(pw), salt, 64).toString('hex');
    return `${salt}:${hash}`;
}

function verifyPassword(pw, stored) {
    const [salt, hash] = String(stored || '').split(':');
    if (!salt || !hash) return false;
    const test = crypto.scryptSync(String(pw), salt, 64).toString('hex');
    try { return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(test, 'hex')); }
    catch { return false; }
}

const userDto = u => ({
    id       : `u${u.id}`,
    username : u.username,
    name     : u.display_name,
    role     : u.role,
    boards   : (() => { try { return JSON.parse(u.boards || '[]'); } catch { return []; } })()
});

async function ensureUsersTable() {
    await pool.query(`CREATE TABLE IF NOT EXISTS planning_users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(50) NOT NULL UNIQUE,
        display_name VARCHAR(100) NOT NULL,
        role VARCHAR(40) NOT NULL DEFAULT 'Planner',
        boards TEXT,
        password_hash VARCHAR(200) NOT NULL,
        active TINYINT NOT NULL DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`);
    const [[{ n }]] = await pool.query('SELECT COUNT(*) n FROM planning_users');
    if (!n) {
        const seed = [
            ['ferdows',    'Ferdows',           'Planner',    '["b1","b2","b3"]'],
            ['unithead1',  'Unit Head — F1',    'Unit Head',  '["b2"]'],
            ['management', 'Management Viewer', 'Management', '["b1"]']
        ];
        for (const [u, d, r, b] of seed) {
            await pool.query(
                'INSERT INTO planning_users (username, display_name, role, boards, password_hash) VALUES (?,?,?,?,?)',
                [u, d, r, b, hashPassword('1234')]
            );
        }
        console.log('[users] planning_users created and seeded — default password: 1234');
    }
}

app.post(`${BASE}/auth/login`, async (req, res) => {
    try {
        const { username, password } = req.body || {};
        const [rows] = await pool.query(
            'SELECT * FROM planning_users WHERE username = ? AND active = 1',
            [String(username || '').trim().toLowerCase()]
        );
        const u = rows[0];
        if (!u || !verifyPassword(password, u.password_hash)) {
            return res.status(401).json({ success : false, error : 'Wrong username or password' });
        }
        res.json({ success : true, user : userDto(u) });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

// ---------------------------------------------------------------------------
// Board edit locks — one editor per board (unit) at a time. First user to
// open a board holds the lock; everyone else is read-only until the holder
// leaves or goes silent for LOCK_TTL_MS (browser crash / closed tab).
// In-memory: locks reset on API restart, clients re-acquire on heartbeat.
// ---------------------------------------------------------------------------
const boardLocks  = new Map();     // unitId -> { username, name, acquiredAt, lastSeen }
// Client heartbeats every 15s — a lock without a beat for 40s is stale
// (closed laptop / crashed browser) and frees automatically, so a "user is
// editing" banner never lingers long after they are actually gone
const LOCK_TTL_MS = 40 * 1000;

// An admin-killed user must not re-grab the lock on their next 15s beat
// (their tab may still be open somewhere). The ban lifts on a fresh login,
// or by itself after LOCK_BAN_MS for browsers running an old app build.
const lockBans    = new Map();     // username -> bannedUntil (ms epoch)
const LOCK_BAN_MS = 3 * 60 * 1000;

function lockBanned(username) {
    const until = lockBans.get(username);
    if (!until) return false;
    if (Date.now() >= until) { lockBans.delete(username); return false; }
    return true;
}

// --------------------------------------------------------------------------
// Explicit PLAN LOCK (FastReact "lock this plan to other users until you
// unlock it"): the toolbar key. Unlike the edit lock above it does not
// expire — it stays until the same planner (or a Planning Manager) opens
// the plan again, across logouts and restarts (planning_plan_locks).
// --------------------------------------------------------------------------
const planLocks = new Map();      // unitId -> { username, name, at }
async function ensurePlanLocksTable() {
    await pool.query(`CREATE TABLE IF NOT EXISTS planning_plan_locks (
        unit_id INT NOT NULL PRIMARY KEY,
        username VARCHAR(60) NOT NULL,
        name VARCHAR(120) NULL,
        locked_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    const [rows] = await pool.query('SELECT unit_id, username, name, locked_at FROM planning_plan_locks');
    planLocks.clear();
    for (const r of rows) planLocks.set(String(r.unit_id), { username : r.username, name : r.name || r.username, at : r.locked_at });
}
const planLockOf = unitId => planLocks.get(String(unitId)) || null;

app.get(`${BASE}/plan-lock`, (req, res) => {
    res.json({ success : true, lock : planLockOf(req.query.unit_id) });
});
// { unitId, username, name, role, lock : true | false }
app.post(`${BASE}/plan-lock`, async (req, res) => {
    const { unitId, username, name, role, lock } = req.body || {};
    if (!unitId || !username) return res.json({ success : false, error : 'unitId and username required' });
    const key = String(unitId);
    const cur = planLockOf(key);
    try {
        if (lock) {
            // the plan is locked by someone who may plan it: read access cannot
            if (!(await userBoardWrite(username, key))) {
                return res.json({ success : true, ok : false, lock : cur, error : 'Read access — you cannot lock this plan' });
            }
            if (cur && cur.username !== username) {
                return res.json({ success : true, ok : false, lock : cur, error : `Plan is locked by ${cur.name || cur.username}` });
            }
            const entry = { username, name : name || username, at : new Date() };
            await pool.query(
                `INSERT INTO planning_plan_locks (unit_id, username, name, locked_at) VALUES (?, ?, ?, NOW())
                 ON DUPLICATE KEY UPDATE username = VALUES(username), name = VALUES(name), locked_at = NOW()`,
                [Number(unitId), username, entry.name]);
            planLocks.set(key, entry);
            console.log(`[plan-lock] unit ${key} locked by ${username}`);
            return res.json({ success : true, ok : true, lock : entry });
        }
        if (cur && cur.username !== username && role !== 'Planning Manager') {
            return res.json({ success : true, ok : false, lock : cur, error : `Only ${cur.name || cur.username} (or a Planning Manager) can open this plan` });
        }
        await pool.query('DELETE FROM planning_plan_locks WHERE unit_id = ?', [Number(unitId)]);
        planLocks.delete(key);
        console.log(`[plan-lock] unit ${key} opened by ${username}`);
        return res.json({ success : true, ok : true, lock : null });
    }
    catch (e) { dbFail(res, e); }
});

function liveLockHolder(unitId) {
    const l = boardLocks.get(String(unitId));
    if (!l) return null;
    if (Date.now() - l.lastSeen > LOCK_TTL_MS) {
        boardLocks.delete(String(unitId));
        return null;
    }
    return l;
}

// Who may EDIT a unit's board (planning_users.boards: "<boardId>" = write,
// "<boardId>:read" = read only; Planning Manager = every board; Management =
// look only). A user without write access never holds the edit lock, so a
// viewer can never block the planner who may actually write — and a planner
// arriving later takes the lock over from a viewer that still holds it
// (older client). Cached per user for a minute (the lock beats every 5 s).
const UNIT_BOARD_IDS = { 3 : ['b1', 'b2', 'b3'], 1 : ['b4'], 2 : ['b5'] };
const boardWriteCache = new Map();   // username -> { at, boards : [], role }
async function userBoardWrite(username, unitId) {
    const u = String(username || '').trim().toLowerCase();
    if (!u) return false;
    let e = boardWriteCache.get(u);
    if (!e || Date.now() - e.at > 60000) {
        const [[row]] = await pool.query('SELECT role, boards FROM planning_users WHERE username = ? AND active = 1', [u]);
        let b = [];
        try { b = typeof row?.boards === 'string' ? JSON.parse(row.boards) : (row?.boards || []); } catch { b = []; }
        e = { at : Date.now(), role : row?.role || null, boards : Array.isArray(b) ? b : [], exists : !!row };
        boardWriteCache.set(u, e);
    }
    if (!e.exists) return true;                       // unknown to the users table (legacy / demo login): unchanged behaviour
    if (e.role === 'Planning Manager') return true;
    if (e.role === 'Management') return false;
    const ids = UNIT_BOARD_IDS[Number(unitId)] || [];
    return ids.some(id => e.boards.includes(id));
}

// Acquire doubles as heartbeat: the holder calls it periodically to stay live
app.post(`${BASE}/board-lock/acquire`, async (req, res) => {
    const { unitId, username, name } = req.body || {};
    if (!unitId || !username) {
        return res.json({ success : false, error : 'unitId and username required' });
    }
    const key = String(unitId);
    let cur = liveLockHolder(key);
    let canWrite = true;
    try { canWrite = await userBoardWrite(username, key); } catch { canWrite = true; }
    // a viewer (no write access) still holding the lock (older client) gives
    // way to a planner
    if (canWrite && cur && cur.username !== username) {
        let holderWrites = true;
        try { holderWrites = await userBoardWrite(cur.username, key); } catch { holderWrites = true; }
        if (!holderWrites) { boardLocks.delete(key); cur = null; }
    }
    // who holds the board now (boardLockRule.mjs): read access never holds
    // it; a plan lock is in force only while its owner is IN the board — with
    // the owner away it rests and the board is planned as usual
    const d = lockBeat({ username, name, canWrite, holder : cur, planLock : planLockOf(key), banned : lockBanned(username) });
    if (d.release) boardLocks.delete(key);
    if (d.set) {
        boardLocks.set(key, {
            username,
            name       : name || username,
            acquiredAt : (cur && cur.username === username && cur.acquiredAt) || Date.now(),
            lastSeen   : Date.now()
        });
        if (d.reply.tookOver) console.log(`[plan-lock] unit ${key}: ${username} is back in the board — taken over from ${d.reply.tookOver.username}`);
    }
    res.json({ success : true, ...d.reply });
});

app.post(`${BASE}/board-lock/release`, (req, res) => {
    const { unitId, username } = req.body || {};
    const key = String(unitId);
    const cur = liveLockHolder(key);
    if (cur && cur.username === username) boardLocks.delete(key);
    res.json({ success : true });
});

app.get(`${BASE}/board-lock`, (req, res) => {
    const cur = liveLockHolder(String(req.query.unit_id || ''));
    res.json({ success : true, holder : cur ? { username : cur.username, name : cur.name } : null });
});

// ---------------------------------------------------------------------------
// Login sessions — every signed-in browser heartbeats its presence, so
// Tools → Login status can list who is online, and an admin can kill a
// session (the kill also frees any board lock that user holds, which is the
// escape hatch for a stale "board in use by X" banner when X left a tab
// open somewhere). In-memory: resets on API restart, clients re-register.
// ---------------------------------------------------------------------------
const activeSessions = new Map(); // sid -> { sid, username, name, role, loginAt, lastSeen }
const killedSessions = new Map(); // sid -> killedAt; told to the client on its next beat
const SESSION_TTL_MS = 70 * 1000; // clients beat every 25s; 70s of silence = gone

function pruneSessions() {
    const now = Date.now();
    for (const [sid, s] of activeSessions) {
        if (now - s.lastSeen > SESSION_TTL_MS) activeSessions.delete(sid);
    }
    for (const [sid, t] of killedSessions) {
        if (now - t > 10 * 60 * 1000) killedSessions.delete(sid);
    }
}

app.post(`${BASE}/session/heartbeat`, (req, res) => {
    const { sid, username, name, role } = req.body || {};
    if (!sid || !username) {
        return res.json({ success : false, error : 'sid and username required' });
    }
    if (killedSessions.has(sid)) {
        activeSessions.delete(sid);
        return res.json({ success : true, ok : false, killed : true });
    }
    // First beat of a brand-new sid = a fresh login: lift any lock ban so a
    // killed-then-relogged user can edit again right away
    if (!activeSessions.has(sid)) lockBans.delete(username);
    const cur = activeSessions.get(sid);
    activeSessions.set(sid, {
        sid,
        username,
        name     : name || username,
        role     : role || '',
        loginAt  : cur?.loginAt || Date.now(),
        lastSeen : Date.now()
    });
    res.json({ success : true, ok : true });
});

// Logout / tab closed (sendBeacon) — drop the session from the online list
app.post(`${BASE}/session/end`, (req, res) => {
    const { sid } = req.body || {};
    if (sid) activeSessions.delete(String(sid));
    res.json({ success : true });
});

app.get(`${BASE}/sessions`, (req, res) => {
    pruneSessions();
    const heldBy = {};
    for (const [unitId, l] of boardLocks) {
        if (Date.now() - l.lastSeen <= LOCK_TTL_MS) heldBy[l.username] = unitId;
    }
    const list = [...activeSessions.values()]
        .sort((a, b) => a.loginAt - b.loginAt)
        .map(s => ({ ...s, boardUnit : heldBy[s.username] ?? null }));
    // A live board-lock holder with NO presence session is a browser running
    // an old app build (no heartbeat yet). They must still be visible — and
    // killable — here, otherwise a stale "in use by X" is unfixable.
    const seen = new Set(list.map(s => s.username));
    for (const [unitId, l] of boardLocks) {
        if (Date.now() - l.lastSeen > LOCK_TTL_MS) continue;
        if (seen.has(l.username)) continue;
        seen.add(l.username);
        list.push({
            sid : `lock:${l.username}`, username : l.username, name : l.name,
            role : '', loginAt : l.acquiredAt, lastSeen : l.lastSeen,
            boardUnit : unitId, lockOnly : true
        });
    }
    res.json({ success : true, sessions : list, now : Date.now() });
});

// Kill a session: its board locks free NOW (viewers promote on their next
// 15s beat), the username is lock-banned so an open tab cannot re-grab the
// lock, and a new-build browser signs itself out on its next beat (≤25s).
// 'lock:<username>' pseudo-sids target old-build browsers that only hold a
// lock (no presence session).
app.post(`${BASE}/session/kill`, (req, res) => {
    const sid = String(req.body?.sid || '');
    let username = null;
    if (sid.startsWith('lock:')) {
        username = sid.slice(5);
    }
    else {
        const s = activeSessions.get(sid);
        if (s) {
            killedSessions.set(s.sid, Date.now());
            activeSessions.delete(s.sid);
            username = s.username;
        }
    }
    if (!username) return res.json({ success : true, ok : false, error : 'session not found (already gone?)' });
    lockBans.set(username, Date.now() + LOCK_BAN_MS);
    for (const [unitId, l] of boardLocks) {
        if (l.username === username) boardLocks.delete(unitId);
    }
    res.json({ success : true, ok : true });
});

// Multiple strip handling audit: every link / unlink / live-sync action lands
// in planning_change_logs so the history of who linked what, when, survives
app.post(`${BASE}/link-audit`, async (req, res) => {
    const entries = Array.isArray(req.body?.entries) ? req.body.entries.slice(0, 100) : [];
    if (!entries.length) return res.json({ success : true, logged : 0 });
    try {
        for (const en of entries) {
            const evId = /^\d+$/.test(String(en.eventId ?? '')) ? Number(en.eventId) : null;
            await pool.query(
                `INSERT INTO planning_change_logs
                     (project_id, event_id, action_type, new_data, changed_by, changed_at, ip_address)
                 VALUES (1, ?, ?, ?, 1, NOW(), ?)`,
                [evId, String(en.action || 'link').slice(0, 20),
                 JSON.stringify(en).slice(0, 4000), req.ip]);
        }
        res.json({ success : true, logged : entries.length });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

app.get(`${BASE}/users`, async (req, res) => {
    try {
        const [rows] = await pool.query(
            'SELECT id, username, display_name, role, boards FROM planning_users WHERE active = 1 ORDER BY id');
        res.json({ success : true, users : rows.map(userDto) });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

// Upsert the user list. Existing users are matched by id; `password` (when
// present) rotates the hash; new entries need a username (+ optional password,
// default 1234).
app.post(`${BASE}/users`, async (req, res) => {
    try {
        const list = Array.isArray(req.body?.users) ? req.body.users : [];
        for (const u of list) {
            const dbId   = String(u.id || '').replace(/^u/, '');
            const boards = JSON.stringify(Array.isArray(u.boards) ? u.boards : []);
            if (/^\d+$/.test(dbId)) {
                await pool.query(
                    `UPDATE planning_users SET display_name = ?, role = ?, boards = ?${u.password ? ', password_hash = ?' : ''}, updated_at = NOW() WHERE id = ?`,
                    u.password
                        ? [u.name, u.role, boards, hashPassword(u.password), dbId]
                        : [u.name, u.role, boards, dbId]
                );
            }
            else if (u.username) {
                await pool.query(
                    `INSERT INTO planning_users (username, display_name, role, boards, password_hash)
                     VALUES (?,?,?,?,?)
                     ON DUPLICATE KEY UPDATE display_name = VALUES(display_name), role = VALUES(role), boards = VALUES(boards)`,
                    [String(u.username).trim().toLowerCase(), u.name || u.username, u.role || 'Planner', boards, hashPassword(u.password || '1234')]
                );
            }
        }
        const [rows] = await pool.query(
            'SELECT id, username, display_name, role, boards FROM planning_users WHERE active = 1 ORDER BY id');
        res.json({ success : true, users : rows.map(userDto) });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

// --------------------------------------------------------------------------
// Auto-sync: run ERP order sync on startup and every SYNC_INTERVAL_MS
// --------------------------------------------------------------------------
// Continuous auto-sync: the full ERP upsert is idempotent, so it simply runs
// every SYNC_INTERVAL_MS — new POs created in ERP surface in the Orders list
// within one interval instead of waiting for a fixed daily slot.
const SYNC_INTERVAL_MS = 15 * 60 * 1000;
let syncRunning = false;

async function runAutoSync() {
    if (syncRunning) {
        console.log(`[auto-sync] ${new Date().toISOString()} — previous sync still running, skipped`);
        return null;
    }
    syncRunning = true;
    // one source per business order: resolved once, at the order level, before
    // any PO / colour / size row of either source is read
    let losers = { mrIds : [], osIds : [], mrCodes : new Set(), osCodes : new Set(), decisions : [] };
    try { losers = await sourceLosers(pool, { fresh : true }); }
    catch (e) { console.warn(`[order-sources] winner lookup skipped: ${e.message}`); }
    const [sql, params] = ERP_QUERY(ERP_CUTOFF, losers.mrIds);
    const conn = await pool.getConnection();
    try {
        const [rows] = await conn.query(sql, params);
        if (!rows.length) {
            console.log(`[auto-sync] ${new Date().toISOString()} — no ERP orders found since ${ERP_CUTOFF}`);
            return { synced : 0, removed : 0 };
        }

        const safeStr = s => String(s || '')
            .replace(/[‐-―−]/g, '-')
            .replace(/['']/g, "'")
            .replace(/[""]/g, '"')
            .replace(/[^\x00-\xFF]/g, '?');

        // OS CONFIRM rows: os_order_color (colour/PO-wise share of an OS
        // order) combined with os_orders + mr_purchase_order — AQL's OS
        // unit(s) only. Keyed 'os-c-<os_order_color.id>'. po_number = the
        // master order's PO, order_code = the OS order (GSL-…), qty = the
        // colour's share. They ride the SAME confirm upsert/lifecycle below.
        // Quantity = the size rows of os_order_color_size, reduced to one row
        // per (os_order_id, po_id, clr_id, mr_product_size_id) and summed ONCE
        // to the PO–colour total BEFORE any join (osPoColorQtySql); an order
        // without size rows falls back to its os_order_color totals. The unit
        // is the ORDER's (os_orders.os_unit_id → os_units.id: 19 MBM, 48 CEIL,
        // 20 AQL). The colour row still gives the stable key and the colour's
        // delivery date, so existing rows / bars keep their identity.
        const osConfPh = OS_UNIT_IDS.map(() => '?').join(',');
        const [osConf] = await conn.query(`
            SELECT
                COALESCE(CONCAT('os-c-', oc.id),
                         CONCAT('os-cs-', q.os_order_id, '-', q.po_id, '-', COALESCE(q.clr_id, 0))) AS src_id,
                COALESCE(po.po_no, oc.po_no)                        AS po_number,
                o.os_order_code                                     AS order_code,
                COALESCE(ob.b_name, b.b_name)                       AS buyer_name,
                o.style                                             AS style_no,
                q.qty                                               AS order_quantity,
                q.qty_src, q.size_count,
                ${OS_SMV_SQL} AS smv,
                COALESCE(NULLIF(o.product_type, ''), pt.prd_type_name, s.stl_type) AS product_category,
                COALESCE(oc.delivery_date, po.po_ex_fty, o.odd)     AS shipment_date,
                CASE WHEN o.pcd >= '2020-01-01' THEN o.pcd ELSE NULL END AS pcd,
                NULL                                                AS material_ready_date,
                mc.clr_name                                         AS color,
                oe.unit_id                                          AS unit_id,
                o.os_unit_id                                        AS prod_unit
            FROM (${osPoColorQtySql(OS_DB)}) q
            JOIN \`${OS_DB}\`.os_orders o ON o.id = q.os_order_id
            JOIN \`${OS_DB}\`.os_units u ON u.id = o.os_unit_id
            LEFT JOIN (${osColorKeySql(OS_DB)}) oc
                   ON oc.os_order_id = q.os_order_id AND oc.po_id = q.po_id AND oc.clr_id <=> q.clr_id
            LEFT JOIN \`${ERP_DB}\`.mr_purchase_order po ON po.po_id = q.po_id
            LEFT JOIN \`${ERP_DB}\`.mr_order_entry oe
                   ON oe.order_id = o.mr_order_id AND oe.order_code = o.mr_order_code
            LEFT JOIN \`${ERP_DB}\`.mr_buyer b ON b.b_id = oe.mr_buyer_b_id
            LEFT JOIN \`${ERP_DB}\`.mr_buyer ob ON ob.b_id = o.buyer_id
            LEFT JOIN \`${ERP_DB}\`.mr_style s ON s.stl_id = oe.mr_style_stl_id
            LEFT JOIN \`${ERP_DB}\`.mr_product_type pt ON pt.prd_type_id = s.prd_type_id
            LEFT JOIN \`${ERP_DB}\`.mr_material_color mc ON mc.clr_id = q.clr_id
            WHERE o.os_unit_id IN (${osConfPh})
              AND q.qty > 0
              AND o.order_status NOT IN ('Closed','Inactive')
              AND o.order_qty > 0
              AND o.odd >= ?${sqlNotIn('o.id', losers.osIds)}
        `, [...OS_UNIT_IDS, ERP_CUTOFF]);
        const osNoSize = new Set(osConf.filter(r => r.qty_src === 'colour').map(r => r.order_code));
        if (osNoSize.size) console.log(`[order-sources] ${osNoSize.size} OS order(s) have no os_order_color_size rows — PO–colour qty taken from os_order_color: ${[...osNoSize].join(', ')}`);
        // ↑ window = the PROJECTION's own rule (o.odd >= cutoff, qty > 0):
        // a confirm appears ONLY for orders whose projection is in the list —
        // an order dropped by the cutoff never shows confirm-only rows.
        for (const r of osConf) {
            // os_unit_id → planning prod unit (os_units 20 = AQL/3)
            r.prod_unit = OS_UNIT_MAP[r.prod_unit] ?? r.prod_unit;
        }
        rows.push(...osConf.filter(r => r.po_number));

        await conn.beginTransaction();
        let synced = 0;
        // Chunked bulk upsert — one round trip per 200 rows instead of one
        // per row (the remote DB made 5,000+ per-row inserts take minutes)
        const C_CHUNK = 200;
        for (let i = 0; i < rows.length; i += C_CHUNK) {
            const chunk  = rows.slice(i, i + C_CHUNK);
            const values = [];
            const params = [];
            await logOrderFieldChanges(conn, chunk.map(r => ({ key : String(r.src_id), pcd : r.pcd, shipment_date : r.shipment_date, smv : r.smv, order_quantity : r.order_quantity })));
            for (const r of chunk) {
                values.push("(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unplanned', NOW(), NOW(), NOW())");
                params.push(
                    String(r.src_id),
                    r.order_code ? safeStr(r.order_code) : null,
                    safeStr(r.po_number),
                    r.order_code ? safeStr(r.order_code) : null,
                    safeStr(r.buyer_name),
                    safeStr(r.style_no),
                    r.color ? safeStr(r.color) : null,
                    Number(r.order_quantity) || 0,
                    Number(r.order_quantity) || 0,
                    Number(r.smv) || 0,
                    r.product_category || null,
                    r.shipment_date || null,
                    r.shipment_date || null,
                    r.pcd || null,
                    r.material_ready_date || null,
                    r.unit_id ?? null,
                    r.prod_unit ?? null,
                    2
                );
            }
            await conn.query(`
                INSERT INTO planning_orders
                    (erp_po_id, erp_order_id, po_number, order_code,
                     buyer_name, style_no, color,
                     order_quantity, remaining_quantity,
                     smv, product_category,
                     shipment_date, order_delivery_date, pcd, material_ready_date,
                     unit_id, prod_unit, priority, planning_status, synced_at, created_at, updated_at)
                VALUES ${values.join(',')}
                ON DUPLICATE KEY UPDATE
                    erp_order_id       = VALUES(erp_order_id),
                    -- the row's business order follows the PO: ERP moves a PO to
                    -- another order (26H1LEV763 → 26H1LEV1060), and a row left
                    -- under its OLD order code is listed — and judged by the
                    -- source rule — as an order it no longer belongs to
                    order_code         = COALESCE(VALUES(order_code), order_code),
                    buyer_name         = VALUES(buyer_name),
                    style_no           = VALUES(style_no),
                    color              = VALUES(color),
                    order_quantity     = VALUES(order_quantity),
                    remaining_quantity = VALUES(remaining_quantity),
                    smv                = IF(VALUES(smv) > 0, VALUES(smv), smv),
                    product_category   = COALESCE(VALUES(product_category), product_category),
                    shipment_date      = VALUES(shipment_date),
                    order_delivery_date= VALUES(order_delivery_date),
                    pcd                = COALESCE(VALUES(pcd), pcd),
                    unit_id            = VALUES(unit_id),
                    prod_unit          = COALESCE(VALUES(prod_unit), prod_unit),
                    priority           = COALESCE(VALUES(priority), priority),
                    -- a row that left the ERP once (kept, 'cancelled') is back in the pool
                    planning_status    = IF(planning_status = 'cancelled', 'unplanned', planning_status),
                    synced_at          = NOW(),
                    updated_at         = NOW()
            `, params);
            synced += chunk.length;
        }

        // ---- PROJECTION orders: stored in planning_orders under the SAME
        // lifecycle as confirm POs — one row per ERP order entry, keyed
        // erp_po_id 'proj-<order_id>', po_number NULL. All confirm-only
        // queries exclude these rows, so behaviour elsewhere is unchanged.
        const [projSrc] = await conn.query(`
            SELECT oe.order_id                                        AS src_id,
                   oe.order_code,
                   b.b_name                                           AS buyer_name,
                   s.stl_no                                           AS style_no,
                   COALESCE(pt.prd_type_name, s.stl_type)            AS product_category,
                   oe.order_qty                                       AS order_quantity,
                   oe.order_delivery_date                             AS shipment_date,
                   CASE WHEN oe.pcd >= '2020-01-01' THEN oe.pcd ELSE NULL END AS pcd,
                   ${MR_SMV_SQL} AS smv,
                   oe.unit_id, oe.prod_unit
            FROM \`${ERP_DB}\`.mr_order_entry oe
            JOIN \`${ERP_DB}\`.mr_buyer b ON b.b_id = oe.mr_buyer_b_id
            JOIN \`${ERP_DB}\`.mr_style s ON s.stl_id = oe.mr_style_stl_id
            LEFT JOIN \`${ERP_DB}\`.mr_product_type pt ON pt.prd_type_id = s.prd_type_id
            WHERE oe.order_status NOT IN ('Closed','Inactive')
              AND ${erpOrderOk('oe')}
              AND ${mrSourceOkSql('oe')}${sqlNotIn('oe.order_id', losers.mrIds)}
              AND oe.order_delivery_date >= ?`, [ERP_CUTOFF]);
        for (const r of projSrc) r.key = `proj-${r.src_id}`;

        // OS-unit projections (mbm_os.os_orders → e.g. unit 20/GSL): same
        // lifecycle, keyed 'proj-os-<id>' so the two sources never collide.
        // The row carries the OS order code / style / qty (the unit's share).
        const osPh = OS_UNIT_IDS.map(() => '?').join(',');
        const [osSrc] = await conn.query(`
            SELECT o.id                                                AS src_id,
                   o.os_order_code                                     AS order_code,
                   COALESCE(ob.b_name, b.b_name)                       AS buyer_name,
                   o.style                                             AS style_no,
                   COALESCE(NULLIF(o.product_type, ''), pt.prd_type_name, s.stl_type) AS product_category,
                   o.order_qty                                         AS order_quantity,
                   o.odd                                               AS shipment_date,
                   CASE WHEN o.pcd >= '2020-01-01' THEN o.pcd ELSE NULL END AS pcd,
                   ${OS_SMV_SQL} AS smv,
                   oe.unit_id, o.os_unit_id                            AS prod_unit
            FROM \`${OS_DB}\`.os_orders o
            LEFT JOIN \`${ERP_DB}\`.mr_order_entry oe
                   ON oe.order_id = o.mr_order_id AND oe.order_code = o.mr_order_code
            LEFT JOIN \`${ERP_DB}\`.mr_buyer b ON b.b_id = oe.mr_buyer_b_id
            LEFT JOIN \`${ERP_DB}\`.mr_buyer ob ON ob.b_id = o.buyer_id
            LEFT JOIN \`${ERP_DB}\`.mr_style s ON s.stl_id = oe.mr_style_stl_id
            LEFT JOIN \`${ERP_DB}\`.mr_product_type pt ON pt.prd_type_id = s.prd_type_id
            WHERE o.os_unit_id IN (${osPh})
              AND o.order_status NOT IN ('Closed','Inactive')
              AND o.order_qty > 0
              AND o.odd >= ?${sqlNotIn('o.id', losers.osIds)}`, [...OS_UNIT_IDS, ERP_CUTOFF]);
        for (const r of osSrc) {
            r.key = `proj-os-${r.src_id}`;
            // os_unit_id → planning prod unit (os_units 20 = AQL/3)
            r.prod_unit = OS_UNIT_MAP[r.prod_unit] ?? r.prod_unit;
        }
        const allProjSrc = [...projSrc, ...osSrc];

        // Chunked bulk upsert — one round trip per 200 rows instead of one
        // per row (the remote DB makes per-row inserts painfully slow)
        const P_CHUNK = 200;
        for (let i = 0; i < allProjSrc.length; i += P_CHUNK) {
            const chunk  = allProjSrc.slice(i, i + P_CHUNK);
            const values = [];
            const params = [];
            await logOrderFieldChanges(conn, chunk.map(r => ({ key : r.key, pcd : r.pcd, shipment_date : r.shipment_date, smv : r.smv, order_quantity : r.order_quantity })));
            for (const r of chunk) {
                values.push("(?, ?, NULL, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 2, 'unplanned', NOW(), NOW(), NOW())");
                params.push(
                    r.key,
                    r.order_code ? safeStr(r.order_code) : null,
                    r.order_code ? safeStr(r.order_code) : null,
                    safeStr(r.buyer_name),
                    safeStr(r.style_no),
                    Number(r.order_quantity) || 0,
                    Number(r.order_quantity) || 0,
                    Number(r.smv) || 0,
                    r.product_category || null,
                    r.shipment_date || null,
                    r.shipment_date || null,
                    r.pcd || null,
                    r.unit_id ?? null,
                    r.prod_unit ?? null
                );
            }
            await conn.query(`
                INSERT INTO planning_orders
                    (erp_po_id, erp_order_id, po_number, order_code,
                     buyer_name, style_no, color,
                     order_quantity, remaining_quantity,
                     smv, product_category,
                     shipment_date, order_delivery_date, pcd, material_ready_date,
                     unit_id, prod_unit, priority, planning_status, synced_at, created_at, updated_at)
                VALUES ${values.join(',')}
                ON DUPLICATE KEY UPDATE
                    erp_order_id       = VALUES(erp_order_id),
                    buyer_name         = VALUES(buyer_name),
                    style_no           = VALUES(style_no),
                    order_quantity     = VALUES(order_quantity),
                    remaining_quantity = VALUES(remaining_quantity),
                    smv                = IF(VALUES(smv) > 0, VALUES(smv), smv),
                    product_category   = COALESCE(VALUES(product_category), product_category),
                    shipment_date      = VALUES(shipment_date),
                    order_delivery_date= VALUES(order_delivery_date),
                    pcd                = COALESCE(VALUES(pcd), pcd),
                    unit_id            = VALUES(unit_id),
                    prod_unit          = COALESCE(VALUES(prod_unit), prod_unit),
                    -- a projection row that left the ERP once (kept, 'cancelled') is back
                    planning_status    = IF(planning_status = 'cancelled', 'unplanned', planning_status),
                    synced_at          = NOW(),
                    updated_at         = NOW()
            `, params);
            synced += chunk.length;
        }

        // Orders that left this unit / ERP in this sync take their bars along
        // (before the status pass below, so their rows read unplanned at once)
        try { await flagHiddenEvents(conn, 'ERP sync'); }
        catch (e) { console.warn(`[board-hygiene] skipped: ${e.message}`); }
        // Confirm rows that read planned without any live bar on a line
        // return to the pool (full-quantity rule)
        try { await reconcileOrderStatus(conn, 'ERP sync'); }
        catch (e) { console.warn(`[order-status] skipped: ${e.message}`); }

        // Projection row status follows its board bar (ev-proj event), the
        // same way confirm rows follow their anchored events
        await conn.query(`
            UPDATE planning_orders po
            LEFT JOIN planning_events pe
              ON (pe.event_code = CONCAT('ev-proj:', po.order_code)
                  OR pe.event_code LIKE CONCAT('ev-proj:', po.order_code, '-%'))
             AND pe.event_status != 'cancelled'
            SET po.planning_status = IF(pe.id IS NULL, 'unplanned', 'fully_planned'),
                po.updated_at = NOW()
            WHERE po.erp_po_id LIKE 'proj-%'
              AND po.planning_status NOT IN ('completed', 'cancelled')`);

        // Projection rows whose ERP order is gone/closed leave the table
        // (ORDER_SOURCE_RETIRE=1: a row whose SOURCE no longer qualifies —
        // order handed to the OS system, produced outside the planning units,
        // or lost to its twin in the other source — leaves too; without the
        // flag such rows stay in the table and are only hidden from the lists)
        const [liveOrd] = await conn.query(
            `SELECT order_id FROM \`${ERP_DB}\`.mr_order_entry
             WHERE order_status NOT IN ('Closed','Inactive') AND ${erpOrderOk('')}`
            + (ORDER_SOURCE_RETIRE ? ` AND ${mrSourceOkSql('')}${sqlNotIn('order_id', losers.mrIds)}` : ''));
        const liveOrdKeys = new Set(liveOrd.map(r => `proj-${r.order_id}`));
        // OS-unit projections stay while their os_orders row is alive
        const [liveOs] = await conn.query(
            `SELECT id FROM \`${OS_DB}\`.os_orders
             WHERE os_unit_id IN (${osPh}) AND order_status NOT IN ('Closed','Inactive')`
            + (ORDER_SOURCE_RETIRE ? sqlNotIn('id', losers.osIds) : ''),
            [...OS_UNIT_IDS]);
        for (const r of liveOs) liveOrdKeys.add(`proj-os-${r.id}`);
        const [projRows] = await conn.query(
            `SELECT id, erp_po_id, COALESCE(prod_unit, unit_id) AS pu FROM planning_orders
             WHERE erp_po_id LIKE 'proj-%'
               AND planning_status NOT IN ('completed', 'cancelled')
               AND (shipment_date IS NULL OR shipment_date >= ?)`,
            [ERP_CUTOFF]);
        // A projection row that leaves because its order is now kept from the
        // OTHER source (OS ↔ MR twin: os_orders.mr_order_id) hands its bars to
        // the twin's projection row first — the bar stays on the board under
        // the order's other number (planner rule, 2026-11-16: a saved plan
        // never loses a bar to a row swap; GSL-251203 → 26SPJCP115 on CEIL
        // Line 08 was hidden and then retired that way)
        const deadProj = projRows.filter(row => !liveOrdKeys.has(String(row.erp_po_id)));
        let projDeleted = 0, projMoved = 0;
        if (deadProj.length) {
            const osIds = deadProj.map(r => String(r.erp_po_id).match(/^proj-os-(\d+)$/)?.[1]).filter(Boolean);
            const mrIds = deadProj.map(r => String(r.erp_po_id).match(/^proj-(\d+)$/)?.[1]).filter(Boolean);
            const twinKey = new Map();   // dead key → twin key
            try {
                if (osIds.length) {
                    const [os] = await conn.query(`SELECT id, mr_order_id FROM \`${OS_DB}\`.os_orders WHERE id IN (${osIds.map(() => '?').join(',')})`, osIds);
                    for (const o of os) if (o.mr_order_id) twinKey.set(`proj-os-${o.id}`, `proj-${o.mr_order_id}`);
                }
                if (mrIds.length) {
                    const [os] = await conn.query(`SELECT id, mr_order_id FROM \`${OS_DB}\`.os_orders WHERE mr_order_id IN (${mrIds.map(() => '?').join(',')})`, mrIds);
                    for (const o of os) twinKey.set(`proj-${o.mr_order_id}`, `proj-os-${o.id}`);
                }
            }
            catch (e) { console.warn(`[auto-sync] projection twin lookup skipped: ${e.message}`); }
            const twinKeys = [...new Set(twinKey.values())];
            const twinRow = new Map();
            if (twinKeys.length) {
                const [rows] = await conn.query(`SELECT id, erp_po_id, COALESCE(prod_unit, unit_id) AS pu FROM planning_orders WHERE erp_po_id IN (${twinKeys.map(() => '?').join(',')})`, twinKeys);
                for (const r of rows) if (liveOrdKeys.has(String(r.erp_po_id))) twinRow.set(String(r.erp_po_id), { id : Number(r.id), pu : r.pu });
            }
            // RULE (planner, 2026-11-18): the sync DELETES NOTHING. A projection
            // row whose order left the ERP is kept and marked 'cancelled' (out
            // of the pool) — unless a live bar still stands on it: then the row
            // and the bar stay exactly as they are (the hygiene flags the bar)
            for (const row of deadProj) {
                const twin = twinRow.get(twinKey.get(String(row.erp_po_id)) || '');
                if (twin && twin.id !== Number(row.id)) {
                    // only the strips whose own unit the twin row has move
                    const evs = await stripsOnRow(conn, row.id);
                    const ids = evs.filter(ev => rowFitsStrip(twin.pu, anchorUnit({ lineUnit : ev.line_unit, rowUnit : row.pu, notesUnit : savedUnitOf(ev) })))
                        .map(ev => ev.id);
                    if (ids.length) {
                        const [u] = await conn.query('UPDATE planning_events SET planning_order_id = ?, updated_at = NOW() WHERE id IN (?)', [twin.id, ids]);
                        projMoved += u.affectedRows || 0;
                    }
                }
                if (await rowHasLiveBar(conn, row)) continue;
                const [u] = await conn.query(
                    `UPDATE planning_orders SET planning_status = 'cancelled', updated_at = NOW()
                      WHERE id = ? AND planning_status NOT IN ('completed', 'cancelled')`, [row.id]);
                projDeleted += u.affectedRows || 0;
            }
        }
        console.log(`[auto-sync] projections: src=${projSrc.length} os=${osSrc.length} inTable=${projRows.length} left the ERP (row kept, status cancelled)=${projDeleted}${projMoved ? ` (${projMoved} bar(s) moved to the twin projection row)` : ''}`);

        // Reconcile ERP-side deletions: a PO deleted from mr_purchase_order or
        // set to status 3 must leave the Orders list — and the board — on the
        // next sync tick, mirroring how creations flow IN automatically.
        const [liveRows] = await conn.query(ORDER_SOURCE_RETIRE
            ? `SELECT po.po_id FROM \`${ERP_DB}\`.mr_purchase_order po
                 JOIN \`${ERP_DB}\`.mr_order_entry oe ON oe.order_id = po.mr_order_entry_order_id
                WHERE (po.status IS NULL OR po.status != 3)
                  AND (po.po_status IS NULL OR po.po_status != 3)
                  AND ${mrSourceOkSql('oe')}${sqlNotIn('oe.order_id', losers.mrIds)}`
            : `SELECT po_id FROM \`${ERP_DB}\`.mr_purchase_order
             WHERE (status IS NULL OR status != 3)
               AND (po_status IS NULL OR po_status != 3)`);
        const liveIds = new Set(liveRows.map(r => String(r.po_id)));
        // OS PO–colour keys read in this sync (incl. 'os-cs-…' keys of a size
        // row that has no colour row)
        for (const r of osConf) liveIds.add(String(r.src_id));
        // OS confirm rows stay only while their os_order_color entry is alive
        // AND the parent order still qualifies for a projection (same window)
        const [liveOsc] = await conn.query(
            `SELECT oc.id FROM \`${OS_DB}\`.os_order_color oc
             JOIN \`${OS_DB}\`.os_orders o ON o.id = oc.os_order_id
             WHERE oc.os_unit_id IN (${osPh}) AND oc.status = 1
               AND o.order_status NOT IN ('Closed','Inactive')
               AND o.order_qty > 0
               AND o.odd >= ?` + (ORDER_SOURCE_RETIRE ? sqlNotIn('o.id', losers.osIds) : ''),
            [...OS_UNIT_IDS, ERP_CUTOFF]);
        for (const r of liveOsc) liveIds.add(`os-c-${r.id}`);
        const [ploRows] = await conn.query(
            `SELECT id, erp_po_id, order_code, po_number, color, order_quantity, COALESCE(prod_unit, unit_id) AS pu
             FROM planning_orders
             WHERE erp_po_id IS NOT NULL AND erp_po_id != ''
               AND erp_po_id NOT LIKE 'proj-%'
               AND planning_status NOT IN ('completed', 'cancelled')
               AND (shipment_date IS NULL OR shipment_date >= ?)`,
            [ERP_CUTOFF]);
        const dead = ploRows.filter(r => !liveIds.has(String(r.erp_po_id)));
        const deadIds = new Set(dead.map(r => Number(r.id)));
        // A row that dies while its PO lives on under ANOTHER row — the
        // order's twin in the other source (OS ↔ MR, the one-source rule can
        // flip between syncs) or a re-synced row — hands its bars to that row
        // instead of losing them. Planner rule (2026-11-16): a plan the
        // planner saved never loses a bar to a row swap; the live CEIL board
        // lost 132 freshly saved bars at the 15:49 tick that way ("order row
        // no longer exists" two minutes after the Save). A twin must be the
        // same PO number AND the same order code — or, across sources, the
        // same colour and quantity; a PO number alone is shared by orders.
        const twinCache = new Map();
        const twinRowsFor = async (po, color, orderCode, qty, home) => {
            const key = `${po}|${color || ''}|${orderCode || ''}|${qty || ''}|${home ?? ''}`;
            if (twinCache.has(key)) return twinCache.get(key);
            let rows = [];
            if (po) {
                const [all] = await conn.query(
                    `SELECT id, order_code, color, order_quantity, COALESCE(prod_unit, unit_id) AS pu FROM planning_orders
                      WHERE po_number = ? AND erp_po_id NOT LIKE 'proj-%'
                        AND (shipment_date IS NULL OR shipment_date >= ?)
                        AND planning_status NOT IN ('completed', 'cancelled')
                      ORDER BY id`, [String(po), ERP_CUTOFF]);
                const norm = v => String(v || '').trim().toLowerCase();
                // (a row of another unit than the strip's, or of a unit no board
                // has, is no twin: the strip would leave its board with it)
                const alive = all.filter(r => !deadIds.has(Number(r.id)) && rowFitsStrip(r.pu, home));
                // the twin is the same PO–COLOUR row: same order code and colour
                // (same quantity first), else the other source's row with the
                // same colour and quantity — never another colour of the order
                const sameColour = list => color ? list.filter(r => norm(r.color) === norm(color)) : list;
                const sameQty = list => { const q = list.filter(r => Number(r.order_quantity) === Number(qty)); return q.length ? q : list; };
                const sameOrder = sameColour(alive.filter(r => orderCode && norm(r.order_code) === norm(orderCode)));
                rows = sameOrder.length ? sameQty(sameOrder)
                    : alive.filter(r => color && norm(r.color) === norm(color) && Number(r.order_quantity) === Number(qty));
            }
            twinCache.set(key, rows);
            return rows;
        };
        // RULE (planner, 2026-11-18): the sync DELETES NOTHING and changes no
        // bar. A confirm / OS colour row whose PO left the ERP is kept: with
        // no live bar on it, it is marked 'cancelled' (out of the pool, back to
        // 'unplanned' the moment the ERP lists it again — see the upsert);
        // with a live bar, row and bar stay exactly as saved (the hygiene
        // flags the bar: "PO / colour no longer in ERP — row kept"). A bar
        // still moves to the row's live twin when there is one (the one-source
        // rule flipping between syncs — a repair, nothing is lost).
        let removed = 0, reanchored = 0, kept = 0;
        for (const row of dead) {
            const rowId = Number(row.id);
            const evs = await stripsOnRow(conn, rowId);
            for (const ev of evs) {
                let ng = {};
                try { ng = JSON.parse(ev.notes || '{}'); } catch { /* keep {} */ }
                const ids = Array.isArray(ng.idList) ? ng.idList.map(Number) : [];
                const idx = ids.indexOf(rowId);
                const po = (Array.isArray(ng.poList) && ng.poList.length === ids.length && idx >= 0) ? ng.poList[idx] : row.po_number;
                const home = anchorUnit({ lineUnit : ev.line_unit, rowUnit : row.pu, notesUnit : ng.unit });
                const twins = (await twinRowsFor(po, row.color, row.order_code, row.order_quantity, home)).filter(t => !ids.includes(Number(t.id)));
                if (!twins.length) continue;
                const twinId = Number(twins[0].id);
                if (idx >= 0) ids[idx] = twinId;
                else if (ids.length) ids.push(twinId);
                if (ids.length) ng.idList = ids;
                const anchor = ids.find(i => !deadIds.has(i)) ?? twinId;
                await conn.query('UPDATE planning_events SET planning_order_id = ?, notes = ?, updated_at = NOW() WHERE id = ?',
                    [anchor, JSON.stringify(ng), ev.id]);
                reanchored++;
            }
            if (await rowHasLiveBar(conn, row)) { kept++; continue; }
            const [u] = await conn.query(
                `UPDATE planning_orders SET planning_status = 'cancelled', updated_at = NOW()
                  WHERE id = ? AND planning_status NOT IN ('completed', 'cancelled')`, [rowId]);
            removed += u.affectedRows || 0;
        }

        await conn.commit();
        console.log(`[auto-sync] ${new Date().toISOString()} — synced ${synced} ERP orders (since ${ERP_CUTOFF})`
            + (removed ? `, ${removed} PO row(s) left the ERP (kept, status cancelled)` : '')
            + (kept ? `, ${kept} ERP-dead row(s) kept as they are under live bars` : '')
            + (reanchored ? `, ${reanchored} bar(s) moved to the twin row of a removed PO row` : ''));
        return { synced, removed };
    }
    catch (e) {
        try { await conn.rollback(); } catch { /* gone */ }
        console.error(`[auto-sync] ${new Date().toISOString()} — ERROR: ${e.message}`);
        return { synced : 0, removed : 0, error : e.message };
    }
    finally {
        conn.release();
        syncRunning = false;
    }
}

// --------------------------------------------------------------------------
// Board snapshots: an automatic backup of every board's live plan at 23:30
// (Asia/Dhaka) each day, plus on-demand backups; any snapshot can be
// compared with the current plan (Reports → Board backup & compare).
// --------------------------------------------------------------------------
const SNAP_TZ   = 'Asia/Dhaka';
const SNAP_TIME = '23:30';

// --------------------------------------------------------------------------
// Strip notes (FastReact Notes window): free-text notes a planner leaves on a
// strip, keyed by PO so every piece / re-plan of that PO shows them. Soft
// delete keeps the trail.
// --------------------------------------------------------------------------
// --------------------------------------------------------------------------
// Buyer colours (Setup → Buyer colours): one colour per buyer, shared by
// every planner; "Colour by: Buyer" paints the bars with them
// --------------------------------------------------------------------------
async function ensureBuyerColorsTable() {
    await pool.query(`CREATE TABLE IF NOT EXISTS planning_buyer_colors (
        buyer VARCHAR(120) NOT NULL PRIMARY KEY,
        color VARCHAR(9) NOT NULL,
        updated_by VARCHAR(60) NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`);
}
app.get(`${BASE}/buyer-colors`, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT buyer, color, updated_by, updated_at FROM planning_buyer_colors ORDER BY buyer');
        res.json({ success : true, rows });
    }
    catch (e) { dbFail(res, e); }
});
// { colors : { BUYER : '#rrggbb' | null }, by } — null / '' removes the buyer's own colour (back to automatic)
app.put(`${BASE}/buyer-colors`, async (req, res) => {
    const colors = req.body?.colors && typeof req.body.colors === 'object' ? req.body.colors : {};
    const by = req.body?.by ? String(req.body.by).slice(0, 60) : null;
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        let saved = 0, removed = 0;
        for (const [buyer0, color0] of Object.entries(colors)) {
            const buyer = String(buyer0 || '').trim().toUpperCase().slice(0, 120);
            if (!buyer) continue;
            const color = String(color0 || '').trim().toLowerCase();
            if (!color) { const [r] = await conn.query('DELETE FROM planning_buyer_colors WHERE buyer = ?', [buyer]); removed += r.affectedRows; continue; }
            if (!/^#[0-9a-f]{6}$/.test(color)) continue;
            await conn.query(
                `INSERT INTO planning_buyer_colors (buyer, color, updated_by) VALUES (?, ?, ?)
                 ON DUPLICATE KEY UPDATE color = VALUES(color), updated_by = VALUES(updated_by)`, [buyer, color, by]);
            saved++;
        }
        await conn.commit();
        res.json({ success : true, saved, removed });
    }
    catch (e) { try { await conn.rollback(); } catch { /* gone */ } dbFail(res, e); }
    finally { conn.release(); }
});

// ORDER CHANGE LOG (orderFieldLog.mjs): what the ERP sync is about to change
// of PCD / ex-factory / SMV / order qty on rows already in planning_orders,
// written before the upsert overwrites them. Never fails the sync.
async function ensureOrderFieldLogsTable() {
    await pool.query(`CREATE TABLE IF NOT EXISTS planning_order_field_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        order_row_id INT NOT NULL,
        erp_po_id VARCHAR(60) NULL,
        order_code VARCHAR(60) NULL,
        po_number VARCHAR(60) NULL,
        field VARCHAR(30) NOT NULL,
        old_value VARCHAR(40) NULL,
        new_value VARCHAR(40) NULL,
        changed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        KEY idx_ofl_row (order_row_id),
        KEY idx_ofl_code (order_code)
    )`);
}
async function logOrderFieldChanges(conn, incoming) {
    try {
        const byKey = new Map(incoming.filter(r => r.key != null).map(r => [String(r.key), r]));
        if (!byKey.size) return 0;
        const keys = [...byKey.keys()];
        const [old] = await conn.query(
            `SELECT id, erp_po_id, order_code, po_number, pcd, shipment_date, smv, order_quantity
               FROM planning_orders WHERE erp_po_id IN (${keys.map(() => '?').join(',')})`, keys);
        const vals = [], params = [];
        for (const o of old) {
            for (const c of orderFieldChanges(o, byKey.get(String(o.erp_po_id)))) {
                vals.push('(?, ?, ?, ?, ?, ?, ?, NOW())');
                params.push(o.id, o.erp_po_id, o.order_code, o.po_number, c.field, c.from, c.to);
            }
        }
        if (vals.length) {
            await conn.query(`INSERT INTO planning_order_field_logs (order_row_id, erp_po_id, order_code, po_number, field, old_value, new_value, changed_at) VALUES ${vals.join(',')}`, params);
        }
        return vals.length;
    }
    catch (e) { console.warn(`[order-change-log] skipped: ${e.message}`); return 0; }
}

async function ensureStripNotesTable() {
    await pool.query(`CREATE TABLE IF NOT EXISTS planning_strip_notes (
        id INT AUTO_INCREMENT PRIMARY KEY,
        po VARCHAR(60) NOT NULL,
        order_code VARCHAR(60) NULL,
        event_id INT NULL,
        note TEXT NOT NULL,
        created_by VARCHAR(60) NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        deleted_by VARCHAR(60) NULL,
        deleted_at DATETIME NULL,
        KEY idx_note_po (po, deleted_at)
    )`);
}

const noteDto = r => ({
    id : r.id, po : r.po, orderCode : r.order_code, eventId : r.event_id, note : r.note,
    by : r.created_by, at : r.created_at
});

// All live notes (no po) or one PO's notes, newest first
app.get(`${BASE}/strip-notes`, async (req, res) => {
    if (dbOffline()) return dbOfflineReply(res);
    try {
        const po = req.query.po ? String(req.query.po).slice(0, 60) : null;
        const [rows] = await pool.query(
            `SELECT id, po, order_code, event_id, note, created_by, created_at
               FROM planning_strip_notes
              WHERE deleted_at IS NULL ${po ? 'AND po = ?' : ''}
              ORDER BY created_at DESC, id DESC
              LIMIT 5000`, po ? [po] : []);
        // PCD history is already durable in the ERP audit log. Expose it
        // as read-only order notes without copying it into editable notes.
        const notes = rows.map(noteDto);
        if (!po || po.startsWith('ORD:')) {
            try {
                const [changes] = await pool.query(
                    `SELECT id, order_code, erp_po_id, old_value, new_value, changed_at
                       FROM planning_order_field_logs
                      WHERE field = 'pcd' AND order_code IS NOT NULL ${po ? 'AND order_code = ?' : ''}
                      ORDER BY changed_at DESC, id DESC`, po ? [po.slice(4)] : []);
                notes.push(...pcdStripNotes(changes));
                notes.sort((a, b) => String(b.at).localeCompare(String(a.at)));
            }
            catch (e) { console.warn('[strip-notes] PCD history unavailable', e.message); }
        }
        res.json({ success : true, notes });
    }
    catch (e) { dbFail(res, e); }
});

app.post(`${BASE}/strip-notes`, async (req, res) => {
    try {
        const po   = String(req.body?.po || '').trim().slice(0, 60);
        const note = String(req.body?.note || '').trim().slice(0, 4000);
        if (!po || !note) return res.status(400).json({ success : false, error : 'po and note are required' });
        const orderCode = req.body?.orderCode ? String(req.body.orderCode).slice(0, 60) : null;
        const eventId   = /^\d+$/.test(String(req.body?.eventId ?? '')) ? Number(req.body.eventId) : null;
        const by        = req.body?.user ? String(req.body.user).slice(0, 60) : null;
        const [r] = await pool.query(
            `INSERT INTO planning_strip_notes (po, order_code, event_id, note, created_by) VALUES (?, ?, ?, ?, ?)`,
            [po, orderCode, eventId, note, by]);
        const [[row]] = await pool.query(
            `SELECT id, po, order_code, event_id, note, created_by, created_at FROM planning_strip_notes WHERE id = ?`, [r.insertId]);
        res.json({ success : true, note : noteDto(row) });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

app.delete(`${BASE}/strip-notes/:id`, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!(id > 0)) return res.status(400).json({ success : false, error : 'bad id' });
        const by = req.query.user ? String(req.query.user).slice(0, 60) : null;
        await pool.query(`UPDATE planning_strip_notes SET deleted_at = NOW(), deleted_by = ? WHERE id = ? AND deleted_at IS NULL`, [by, id]);
        res.json({ success : true });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

// A projection bar (event_code 'ev-proj:<order>') stands for the ORDER, never
// for one PO row. Rows written before 2026-10 carried the first PO's id in
// planning_order_id; the board then loaded such a bar as a confirm bar of
// that one PO (2627G-S138: 115 pcs on CEIL Line 05) and planned the order's
// other POs as a second group — one order on two rows (planner, 2026-11-23).
// Idempotent start-up repair: the link goes; a PO row that no live bar covers
// any more (by planning_order_id or notes.idList) returns to the pool.
async function repairLegacyProjectionLinks() {
    // the other start-up jobs (ERP sync, snapshots) write the same tables: a
    // deadlock is retried, small statements, after a short delay
    await new Promise(r => setTimeout(r, 20000));
    const retry = async (fn, tries = 5) => {
        for (let k = 1; ; k++) {
            try { return await fn(); }
            catch (e) { if (e.code !== 'ER_LOCK_DEADLOCK' || k >= tries) throw e; await new Promise(r => setTimeout(r, 1500 * k)); }
        }
    };
    const [rows] = await pool.query(
        // …written before the fix only (2026-11-23). A row saved since carries
        // its link on purpose: a confirm order took the strip over in place
        // and it keeps its 'ev-proj:' code. Unlinking those at every start-up
        // made each of them an unsaved "replaced" change on the next board
        // open (planner, 2026-12-24) — 132 live strips at that date.
        `SELECT id, planning_order_id FROM planning_events WHERE event_code LIKE 'ev-proj:%' AND planning_order_id IS NOT NULL AND updated_at < '2026-11-24'`);
    if (!rows.length) return;
    const ids = [...new Set(rows.map(r => Number(r.planning_order_id)).filter(Boolean))];
    for (let i = 0; i < rows.length; i += 100) {
        const part = rows.slice(i, i + 100).map(r => r.id);
        await retry(() => pool.query(`UPDATE planning_events SET planning_order_id = NULL WHERE id IN (${part.map(() => '?').join(',')})`, part));
    }
    let freed = 0;
    for (let i = 0; i < ids.length; i += 100) {
        const part = ids.slice(i, i + 100);
        const ph = part.map(() => '?').join(',');
        const [r] = await retry(() => pool.query(
            `UPDATE planning_orders po SET po.planning_status = 'unplanned', po.updated_at = NOW()
              WHERE po.id IN (${ph}) AND po.planning_status = 'fully_planned'
                AND (po.erp_po_id IS NULL OR po.erp_po_id NOT LIKE 'proj-%')   /* a projection's own row follows its ev-proj bar */
                AND NOT EXISTS (SELECT 1 FROM planning_events pe
                                 WHERE pe.event_status <> 'cancelled'
                                   AND (pe.planning_order_id = po.id
                                        OR JSON_CONTAINS(COALESCE(JSON_EXTRACT(pe.notes, '$.idList'), '[]'), CAST(po.id AS CHAR))
                                        OR JSON_CONTAINS(COALESCE(JSON_EXTRACT(pe.notes, '$.idList'), '[]'), JSON_QUOTE(CAST(po.id AS CHAR)))))`, part));
        freed += r.affectedRows;
    }
    console.log(`[repair] ${rows.length} legacy projection event(s) unlinked from a PO row; ${freed} PO row(s) back in the pool`);
}

async function ensureSnapshotTable() {
    await pool.query(`CREATE TABLE IF NOT EXISTS planning_board_snapshots (
        id INT AUTO_INCREMENT PRIMARY KEY,
        snapshot_date DATE NOT NULL,
        unit_id INT NULL,
        taken_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        source VARCHAR(20) NOT NULL DEFAULT 'auto',
        taken_by VARCHAR(60) NULL,
        bars INT NOT NULL DEFAULT 0,
        data LONGTEXT,
        KEY idx_snap_date (snapshot_date, unit_id)
    )`);
}

const snapFmt = d => {
    if (!d) return null;
    const x = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(x.getTime())) return null;
    const p = n => String(n).padStart(2, '0');
    return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())} ${p(x.getHours())}:${p(x.getMinutes())}`;
};

// Every live bar of a board (all boards when unitId is null) with its order
async function liveBoardRows(unitId) {
    const uf = unitId ? 'AND pr.unit_id = ?' : '';
    const [rows] = await pool.query(`
        SELECT pe.id, pe.event_code, pe.event_name, pe.start_date, pe.end_date, pe.planned_quantity, pe.event_status,
               pa.resource_id, pr.resource_name, pr.unit_id,
               COALESCE(o.order_code, p.order_code) AS order_code, COALESCE(o.buyer_name, p.buyer_name) AS buyer,
               COALESCE(o.style_no, p.style_no) AS style_no, o.po_number
        FROM planning_events pe
        JOIN planning_assignments pa ON pa.event_id = pe.id
        JOIN planning_resources pr ON pr.id = pa.resource_id
        LEFT JOIN planning_orders o ON o.id = pe.planning_order_id
        LEFT JOIN planning_orders p ON pe.planning_order_id IS NULL AND pe.event_code LIKE 'ev-proj:%'
             AND p.id = (SELECT x.id FROM planning_orders x
                         WHERE x.order_code = REGEXP_REPLACE(SUBSTRING(pe.event_code, 9), '-[0-9]{1,2}$', '')
                         ORDER BY (x.erp_po_id LIKE 'proj-%') DESC, x.id LIMIT 1)
        WHERE pe.event_status <> 'cancelled' AND pr.resource_type = 'sewing_line' ${uf}
        ORDER BY pr.sort_order, pe.start_date, pe.id`, unitId ? [unitId] : []);
    return rows.map(r => ({
        id : r.id, code : r.event_code, name : r.event_name,
        order : r.order_code || (String(r.event_code || '').startsWith('ev-proj:') ? String(r.event_code).slice(8) : null),
        po : r.po_number || null, buyer : r.buyer || null, style : r.style_no || null,
        lineId : r.resource_id, line : r.resource_name, unit : r.unit_id,
        start : snapFmt(r.start_date), end : snapFmt(r.end_date),
        qty : Number(r.planned_quantity) || 0, status : r.event_status
    }));
}

async function takeBoardSnapshot(unitId, source = 'auto', by = null, dateStr = null) {
    const rows = await liveBoardRows(unitId);
    // Full event rows ride along (bar.row) so a backup can be RESTORED, not
    // only compared. Dates as strings → restore is time-zone safe.
    if (rows.length) {
        const ids = rows.map(r => r.id);
        const [full] = await pool.query({
            sql : `SELECT * FROM planning_events WHERE id IN (${ids.map(() => '?').join(',')})`, dateStrings : true
        }, ids);
        const byId = new Map(full.map(f => [f.id, f]));
        for (const r of rows) r.row = byId.get(r.id) || null;
    }
    const snapDate = dateStr || new Date().toLocaleDateString('en-CA', { timeZone : SNAP_TZ });
    const [ins] = await pool.query(
        `INSERT INTO planning_board_snapshots (snapshot_date, unit_id, source, taken_by, bars, data) VALUES (?, ?, ?, ?, ?, ?)`,
        [snapDate, unitId ?? null, source, by, rows.length, JSON.stringify(rows)]);
    console.log(`[snapshot] ${source} backup ${snapDate} unit ${unitId ?? 'all'}: ${rows.length} bars (id ${ins.insertId})`);
    return { id : ins.insertId, snapshotDate : snapDate, bars : rows.length };
}

// --------------------------------------------------------------------------
// What-if? databases (Tools): a named copy of the plan a planner takes for
// themselves — list / new / rename / delete (soft) / restore. Each one is a
// board snapshot (planning_board_snapshots) with a name, an owner and an
// expiry date; the owner sees their own, a Planning Manager sees everyone's.
// Expired ones retire by themselves (soft delete, deleted_by = 'expired').
// --------------------------------------------------------------------------
async function ensureWhatIfTable() {
    await pool.query(`CREATE TABLE IF NOT EXISTS planning_whatif_dbs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(80) NOT NULL,
        snapshot_id INT NOT NULL,
        unit_id INT NULL,
        bars INT NOT NULL DEFAULT 0,
        created_by VARCHAR(60) NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        expires_after DATE NOT NULL,
        deleted_at DATETIME NULL,
        deleted_by VARCHAR(60) NULL,
        KEY idx_wi_user (created_by, deleted_at),
        KEY idx_wi_created (created_at)
    )`);
    // the copy's own data (bars with their order rows, production figures,
    // ERP labels) — a What-if is a frozen picture of that day: later order,
    // production or ERP changes never reach it
    await pool.query('ALTER TABLE planning_whatif_dbs ADD COLUMN IF NOT EXISTS frozen MEDIUMTEXT NULL');
}

// Everything the board needs to show the copy, taken NOW: the bars' event +
// order rows (EVENT_SQL_HEAD), the production rows of those bars and the ERP
// labels. Stored with the What-if, served from there — never re-read live.
async function freezeWhatIfData(snapshotId) {
    const [[snap]] = await pool.query('SELECT data FROM planning_board_snapshots WHERE id = ?', [snapshotId]);
    let bars = [];
    try { bars = JSON.parse(snap?.data || '[]'); } catch { bars = []; }
    const ids = (Array.isArray(bars) ? bars : []).map(b => Number(b.id)).filter(Boolean);
    if (!ids.length) return { events : [], production : [], erpByOrder : {}, buyerShort : await buyerShortNames(), takenAt : new Date().toISOString() };
    const ph = ids.map(() => '?').join(',');
    const refs = ids.map(id => `db-${id}`);
    const [[events], [production]] = await Promise.all([
        pool.query(EVENT_SQL_HEAD + ` WHERE e.id IN (${ph})`, ids),
        pool.query(
            `SELECT id, event_id, event_ref, unit, floor, line, operation_type,
                    style, order_no, po_number, color, order_qty, day_plan_qty,
                    prod_qty, save_date
               FROM day_production_update_plan
              WHERE event_id IN (${ph}) OR SUBSTRING_INDEX(event_ref, ':po', 1) IN (${refs.map(() => '?').join(',')})
              ORDER BY save_date, line`, [...ids, ...refs])
    ]);
    const evOrderCode = e => e.order_code || (String(e.event_code || '').startsWith('ev-proj:') ? String(e.event_code).slice(8).replace(/-\d{1,2}$/, '') : null) || savedOrderCodeOf(e);
    const [erpByOrder, buyerShort] = await Promise.all([erpOrderInfo(events.map(evOrderCode)), buyerShortNames()]);
    // plain JSON (dates → ISO strings, exactly what the API would send)
    return JSON.parse(JSON.stringify({ events, production, erpByOrder, buyerShort, takenAt : new Date().toISOString() }));
}
async function whatIfUser(username) {
    const u = String(username || '').trim();
    if (!u) return null;
    const [[row]] = await pool.query('SELECT username, role, display_name FROM planning_users WHERE username = ? AND active = 1', [u]);
    return row || null;
}
const whatIfSees = (user, row) => user.role === 'Planning Manager' || row.created_by === user.username;
const whatIfRow = (r, user) => ({
    id : r.id, name : r.name, unitId : r.unit_id, unit : r.unit_id ? unitLabel(r.unit_id) : 'All units',
    bars : r.bars, createdBy : r.created_by, createdAt : snapFmt(r.created_at),
    expiresAfter : ymdStr(r.expires_after), snapshotId : r.snapshot_id,
    mine : r.created_by === user.username
});

app.get(`${BASE}/whatif`, async (req, res) => {
    try {
        const user = await whatIfUser(req.query.by);
        if (!user) return res.status(403).json({ success : false, error : 'Sign in first' });
        // expired copies retire by themselves
        await pool.query(`UPDATE planning_whatif_dbs SET deleted_at = NOW(), deleted_by = 'expired'
                           WHERE deleted_at IS NULL AND expires_after < CURDATE()`);
        const [rows] = await pool.query(
            `SELECT * FROM planning_whatif_dbs WHERE deleted_at IS NULL
              ${user.role === 'Planning Manager' ? '' : 'AND created_by = ?'}
              ORDER BY created_at DESC, id DESC LIMIT 300`, user.role === 'Planning Manager' ? [] : [user.username]);
        res.json({ success : true, rows : rows.map(r => whatIfRow(r, user)), planningManager : user.role === 'Planning Manager' });
    }
    catch (e) { dbFail(res, e); }
});

app.post(`${BASE}/whatif`, async (req, res) => {
    try {
        const user = await whatIfUser(req.body?.by);
        if (!user) return res.status(403).json({ success : false, error : 'Sign in first' });
        const name = String(req.body?.name || '').trim().slice(0, 80);
        if (!name) return res.status(400).json({ success : false, error : 'Give the What-if database a name' });
        const exp = String(req.body?.expiresAfter || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(exp)) return res.status(400).json({ success : false, error : 'Expiry date missing' });
        const unitId = req.body?.unit ? Number(req.body.unit) : null;
        const [[dup]] = await pool.query(
            'SELECT id FROM planning_whatif_dbs WHERE deleted_at IS NULL AND created_by = ? AND name = ?', [user.username, name]);
        if (dup) return res.status(409).json({ success : false, error : `You already have a What-if database named "${name}"` });
        const snap = await takeBoardSnapshot(unitId, 'whatif', user.username);
        const frozen = await freezeWhatIfData(snap.id);
        const [ins] = await pool.query(
            `INSERT INTO planning_whatif_dbs (name, snapshot_id, unit_id, bars, created_by, expires_after, frozen) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [name, snap.id, unitId, snap.bars, user.username, exp, JSON.stringify(frozen)]);
        console.log(`[whatif] "${name}" by ${user.username}: unit ${unitId ?? 'all'}, ${snap.bars} bars, ${frozen.production.length} production rows frozen, expires ${exp} (id ${ins.insertId})`);
        res.json({ success : true, id : ins.insertId, bars : snap.bars });
    }
    catch (e) { dbFail(res, e); }
});

async function whatIfOwned(req, res) {
    const user = await whatIfUser(req.body?.by);
    if (!user) { res.status(403).json({ success : false, error : 'Sign in first' }); return null; }
    const [[row]] = await pool.query('SELECT * FROM planning_whatif_dbs WHERE id = ? AND deleted_at IS NULL', [Number(req.params.id)]);
    if (!row) { res.status(404).json({ success : false, error : 'What-if database not found' }); return null; }
    if (!whatIfSees(user, row)) { res.status(403).json({ success : false, error : 'Not your What-if database' }); return null; }
    return { user, row };
}

app.put(`${BASE}/whatif/:id`, async (req, res) => {
    try {
        const o = await whatIfOwned(req, res);
        if (!o) return;
        const name = String(req.body?.name || '').trim().slice(0, 80);
        const exp  = String(req.body?.expiresAfter || ymdStr(o.row.expires_after)).slice(0, 10);
        if (!name) return res.status(400).json({ success : false, error : 'Give the What-if database a name' });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(exp)) return res.status(400).json({ success : false, error : 'Expiry date missing' });
        await pool.query('UPDATE planning_whatif_dbs SET name = ?, expires_after = ? WHERE id = ?', [name, exp, o.row.id]);
        res.json({ success : true });
    }
    catch (e) { dbFail(res, e); }
});

// ---- the copy's own board: moves / resizes / cancels / new bars made while
// the What-if is on screen land HERE (planning_whatif_dbs.frozen) and
// nowhere else — the live plan tables are never touched
app.put(`${BASE}/whatif/:id/board`, async (req, res) => {
    try {
        const o = await whatIfOwned(req, res);
        if (!o) return;
        let frozen = null;
        try { frozen = o.row.frozen ? JSON.parse(o.row.frozen) : null; } catch { frozen = null; }
        if (!frozen || !Array.isArray(frozen.events)) return res.status(409).json({ success : false, error : 'This What-if copy was taken before copies became editable — create a new What-if database to plan in' });
        const ev = req.body?.events || {};
        const updated = Array.isArray(ev.updated) ? ev.updated : [];
        const added   = Array.isArray(ev.added)   ? ev.added   : [];
        const removed = Array.isArray(ev.removed) ? ev.removed : [];
        if (!frozen.assign) {
            // first edit: remember every bar's line from the snapshot
            frozen.assign = {};
            const [[snap]] = await pool.query('SELECT data FROM planning_board_snapshots WHERE id = ?', [o.row.snapshot_id]);
            let bars = [];
            try { bars = JSON.parse(snap?.data || '[]'); } catch { bars = []; }
            for (const b of Array.isArray(bars) ? bars : []) if (b.id && b.lineId) frozen.assign[b.id] = b.lineId;
        }
        const byId = new Map(frozen.events.map(e => [Number(e.id), e]));
        const notesStr = n => (n == null ? null : (typeof n === 'string' ? n : JSON.stringify(n)));
        const apply = (e, u) => {
            if (u.startDate) e.start_date = u.startDate;
            if (u.endDate)   e.end_date   = u.endDate;
            if (u.duration != null) e.duration = u.duration;
            if (u.plannedQuantity != null) e.planned_quantity = Number(u.plannedQuantity) || 0;
            if (u.percentDone != null) e.percent_done = u.percentDone;
            if (u.status) e.event_status = u.status;
            if (u.notes !== undefined) e.notes = notesStr(u.notes);
            e.manually_scheduled = u.manuallyScheduled ? 1 : 0;
            frozen.assign[e.id] = u.resourceId ?? null;
        };
        let changed = 0;
        for (const u of updated) { const e = byId.get(Number(u.id)); if (e) { apply(e, u); changed++; } }
        for (const r of removed) { const e = byId.get(Number(r.id)); if (e) { e.event_status = 'cancelled'; changed++; } }
        // new bars placed inside the copy: a synthetic event row built from
        // the order (read only) — ids far above the live range so they never
        // collide with a planning_events id
        const mapped = [];
        let nextId = Math.max(900000000, ...frozen.events.map(e => Number(e.id) || 0)) + 1;
        for (const a of added) {
            let order = null;
            if (a.orderId) { const [[row]] = await pool.query('SELECT * FROM planning_orders WHERE id = ?', [Number(a.orderId)]); order = row || null; }
            const id = nextId++;
            const e = {
                id, planning_order_id : order?.id ?? null, event_code : a.eventCode || `wi-${id}`, event_name : a.name || order?.style_no || '', production_stage : 'sewing',
                start_date : a.startDate, end_date : a.endDate, duration : a.duration ?? null, duration_unit : 'day', planned_quantity : Number(a.plannedQuantity) || 0,
                percent_done : a.percentDone ?? 0, manually_scheduled : a.manuallyScheduled ? 1 : 0, event_status : a.status || 'draft', notes : notesStr(a.notes),
                buyer_name : order?.buyer_name ?? null, style_no : order?.style_no ?? null, po_number : order?.po_number ?? null, order_code : order?.order_code ?? null,
                order_quantity : order?.order_quantity ?? null, smv : order?.smv ?? null, product_category : order?.product_category ?? null, pcd : order?.pcd ?? null,
                shipment_date : order?.shipment_date ?? null, material_ready_date : order?.material_ready_date ?? null, priority : order?.priority ?? null,
                order_unit_id : order?.unit_id ?? null, color : order?.color ?? null, order_prod_unit : order?.prod_unit ?? order?.unit_id ?? null, proj_prod_unit : null,
                order_total_qty : order?.order_quantity ?? null, made_at_save : 0
            };
            frozen.events.push(e);
            frozen.assign[id] = a.resourceId ?? null;
            mapped.push({ eventCode : e.event_code, eventId : id });
            changed++;
        }
        frozen.editedAt = new Date().toISOString();
        frozen.editedBy = o.user.username;
        await pool.query('UPDATE planning_whatif_dbs SET frozen = ? WHERE id = ?', [JSON.stringify(frozen), o.row.id]);
        console.log(`[whatif] "${o.row.name}" (id ${o.row.id}) board saved by ${o.user.username}: ${updated.length} updated, ${added.length} added, ${removed.length} removed`);
        res.json({ success : true, changed, mapped, adjusted : [] });
    }
    catch (e) { dbFail(res, e); }
});

app.delete(`${BASE}/whatif/:id`, async (req, res) => {
    try {
        const o = await whatIfOwned(req, res);
        if (!o) return;
        await pool.query('UPDATE planning_whatif_dbs SET deleted_at = NOW(), deleted_by = ? WHERE id = ?', [o.user.username, o.row.id]);
        console.log(`[whatif] "${o.row.name}" (id ${o.row.id}) deleted by ${o.user.username}`);
        res.json({ success : true });
    }
    catch (e) { dbFail(res, e); }
});

// 23:30 Dhaka time, once per day per board unit
let snapLastRunDate = null;
async function snapshotTick() {
    try {
        const now  = new Date();
        const hm   = now.toLocaleTimeString('en-GB', { timeZone : SNAP_TZ, hour : '2-digit', minute : '2-digit', hour12 : false });
        const date = now.toLocaleDateString('en-CA', { timeZone : SNAP_TZ });
        if (hm !== SNAP_TIME || snapLastRunDate === date) return;
        snapLastRunDate = date;
        const [units] = await pool.query(`SELECT DISTINCT unit_id FROM planning_resources WHERE resource_type='sewing_line' AND active=1 AND unit_id IS NOT NULL`);
        for (const u of units) {
            const [[{ n }]] = await pool.query(`SELECT COUNT(*) n FROM planning_board_snapshots WHERE snapshot_date=? AND unit_id=? AND source='auto'`, [date, u.unit_id]);
            if (!n) await takeBoardSnapshot(u.unit_id, 'auto', 'scheduler', date);
        }
    }
    catch (e) { console.error('[snapshot] failed:', e.message); }
}

app.get(`${BASE}/board-snapshots`, async (req, res) => {
    const unitId = req.query.unit ? Number(req.query.unit) : null;
    try {
        const [rows] = await pool.query(
            `SELECT id, snapshot_date, unit_id, taken_at, source, taken_by, bars FROM planning_board_snapshots
             ${unitId ? 'WHERE unit_id = ?' : ''} ORDER BY taken_at DESC LIMIT 200`, unitId ? [unitId] : []);
        res.json({ success : true, rows : rows.map(r => ({ ...r, snapshot_date : r.snapshot_date instanceof Date ? r.snapshot_date.toLocaleDateString('en-CA') : r.snapshot_date })) });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

app.post(`${BASE}/board-snapshots`, async (req, res) => {
    const unitId = req.body?.unit ? Number(req.body.unit) : null;
    try {
        if (!(await mayBackupRestore(String(req.body?.by || '').trim()))) {
            return res.status(403).json({ success : false, error : 'No permission to back up the board' });
        }
        res.json({ success : true, ...(await takeBoardSnapshot(unitId, 'manual', req.body?.by || null)) });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

// Backup / Restore permission: Planning Manager always; others need the
// 'perm:backup' token (Settings → users & permissions)
const mayBackupRestore = username => userHasPermToken(username, 'perm:backup');
// Planning Manager always; others need the 'perm:<name>' token in their
// boards list (Settings → users & permissions)
async function userHasPermToken(username, token) {
    if (!username) return false;
    const [[u]] = await pool.query('SELECT role, boards FROM planning_users WHERE username = ? AND active = 1', [username]);
    if (!u) return false;
    if (u.role === 'Planning Manager') return true;
    let b = [];
    try { b = typeof u.boards === 'string' ? JSON.parse(u.boards) : (u.boards || []); } catch { b = []; }
    return Array.isArray(b) && b.includes(token);
}

// RESTORE the board to a backup: every bar of the backup returns to its saved
// line / start / end / qty / status (and notes when the backup holds full
// rows); bars created after the backup leave the board (their orders go back
// to the unplanned list). A 'pre-restore' backup of the CURRENT plan is taken
// first, so a restore can itself be undone.
const EVENT_COLS = ['project_id', 'planning_order_id', 'event_code', 'event_name', 'event_type', 'production_stage',
    'start_date', 'end_date', 'duration', 'duration_unit', 'planned_quantity', 'completed_quantity', 'percent_done',
    'scheduling_mode', 'manually_scheduled', 'constraint_type', 'constraint_date', 'deadline_date', 'priority',
    'event_status', 'risk_level', 'notes', 'created_by', 'updated_by', 'created_at'];
const noteIds = notes => {
    try { const n = typeof notes === 'string' ? JSON.parse(notes) : notes; return Array.isArray(n?.idList) ? n.idList.map(Number).filter(Boolean) : []; }
    catch { return []; }
};
const restoreSnapshotHandler = async (req, res) => {
    const by = String(req.body?.by || '').trim();
    try {
        if (!(await mayBackupRestore(by))) return res.status(403).json({ success : false, error : 'No permission to restore the board' });
        const [[snap]] = await pool.query('SELECT * FROM planning_board_snapshots WHERE id = ?', [Number(req.params.id)]);
        if (!snap) return res.status(404).json({ success : false, error : 'backup not found' });
        let bars = [];
        try { bars = JSON.parse(snap.data || '[]'); } catch { bars = []; }
        if (!Array.isArray(bars) || !bars.length) return res.status(400).json({ success : false, error : 'backup holds no bars' });
        const unitId = snap.unit_id ?? null;

        const pre = await takeBoardSnapshot(unitId, 'pre-restore', by);
        const live = await liveBoardRows(unitId);
        const snapIds = new Set(bars.map(b => Number(b.id)));
        const [resRows] = await pool.query('SELECT id FROM planning_resources WHERE active = TRUE');
        const resOk = new Set(resRows.map(r => Number(r.id)));

        let restored = 0, recreated = 0, cancelled = 0, parked = [];
        const missing = [];
        const touched = new Set(), planned = new Set();
        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            // 1. bars that did not exist at backup time leave the board
            const gone = live.filter(l => !snapIds.has(Number(l.id))).map(l => Number(l.id));
            if (gone.length) {
                const ph = gone.map(() => '?').join(',');
                const [gr] = await conn.query(`SELECT planning_order_id, notes FROM planning_events WHERE id IN (${ph})`, gone);
                for (const g of gr) { if (g.planning_order_id) touched.add(Number(g.planning_order_id)); noteIds(g.notes).forEach(i => touched.add(i)); }
                await conn.query(`UPDATE planning_events SET event_status = 'cancelled', updated_at = NOW() WHERE id IN (${ph})`, gone);
                await conn.query(`DELETE FROM planning_assignments WHERE event_id IN (${ph})`, gone);
                cancelled = gone.length;
            }
            // 2. every bar of the backup returns to its saved state — in BATCHES:
            //    one read of the current rows, multi-row writes of 200. Bar by
            //    bar (4 queries each) a 936-bar board took over 3 minutes on
            //    the remote DB, longer than a proxy waits — the screen said
            //    "Restore failed" while the server was still restoring
            //    (planner, 2026-11-22)
            const CHUNK = 200;
            const chunks = list => { const out = []; for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK)); return out; };
            const curById = new Map();
            for (const part of chunks(bars.map(b => Number(b.id)).filter(Boolean))) {
                const [cr] = await conn.query(`SELECT id, planning_order_id, notes FROM planning_events WHERE id IN (${part.map(() => '?').join(',')})`, part);
                for (const c of cr) curById.set(Number(c.id), c);
            }
            const fullRows = [], summaryBars = [], assignRows = [];
            for (const b of bars) {
                const id = Number(b.id);
                if (!resOk.has(Number(b.lineId))) { missing.push({ order : b.order, reason : `line ${b.line} no longer exists` }); continue; }
                const cur = curById.get(id);
                if (cur) { if (cur.planning_order_id) touched.add(Number(cur.planning_order_id)); noteIds(cur.notes).forEach(i => touched.add(i)); }
                if (b.row) {
                    fullRows.push({ id, row : b.row, exists : !!cur });
                    if (b.row.planning_order_id) planned.add(Number(b.row.planning_order_id));
                    noteIds(b.row.notes).forEach(i => planned.add(i));
                }
                else {
                    // older backup (summary only): position, quantity and status
                    if (!cur) { missing.push({ order : b.order, reason : 'bar was deleted and this older backup has no full copy of it' }); continue; }
                    summaryBars.push(b);
                    if (cur.planning_order_id) planned.add(Number(cur.planning_order_id));
                    noteIds(cur.notes).forEach(i => planned.add(i));
                }
                assignRows.push([id, Number(b.lineId), 100, Number(b.qty) || 0]);
            }
            // full rows: insert the missing ones and overwrite the existing ones in one statement per chunk
            if (fullRows.length) {
                const cols = EVENT_COLS.filter(c => c in fullRows[0].row);
                const upd  = [...cols.map(c => `${c} = VALUES(${c})`), 'updated_at = VALUES(updated_at)'].join(', ');
                for (const part of chunks(fullRows)) {
                    const vals = part.flatMap(f => [f.id, ...cols.map(c => f.row[c]), f.row.updated_at || snap.taken_at]);
                    await conn.query(
                        `INSERT INTO planning_events (id, ${cols.join(', ')}, updated_at)
                         VALUES ${part.map(() => `(?, ${cols.map(() => '?').join(', ')}, ?)`).join(',')}
                         ON DUPLICATE KEY UPDATE ${upd}`, vals);
                }
                restored  += fullRows.filter(f => f.exists).length;
                recreated += fullRows.filter(f => !f.exists).length;
            }
            for (const b of summaryBars) {
                await conn.query(
                    `UPDATE planning_events SET start_date = ?, end_date = ?,
                            duration = ROUND(TIMESTAMPDIFF(MINUTE, ?, ?) / 1440, 2),
                            planned_quantity = ?, event_status = ?,
                            notes = JSON_REMOVE(COALESCE(NULLIF(notes, ''), '{}'), '$.madeBase'),
                            updated_at = ? WHERE id = ?`,
                    [`${b.start}:00`, `${b.end}:00`, `${b.start}:00`, `${b.end}:00`, Number(b.qty) || 0, b.status || 'draft', snap.taken_at, Number(b.id)]);
                restored++;
            }
            // assignments: drop the current ones of every restored bar, write the backup's
            for (const part of chunks(assignRows)) {
                await conn.query(`DELETE FROM planning_assignments WHERE event_id IN (${part.map(() => '?').join(',')})`, part.map(a => a[0]));
                await conn.query(
                    `INSERT INTO planning_assignments (event_id, resource_id, units, assigned_quantity, created_at)
                     VALUES ${part.map(() => '(?, ?, ?, ?, NOW())').join(',')}`, part.flat());
            }
            // 3. order list status follows the restored board
            const setStatus = async (ids, status) => {
                if (!ids.length) return;
                await conn.query(
                    `UPDATE planning_orders SET planning_status = ?, updated_at = NOW()
                     WHERE id IN (${ids.map(() => '?').join(',')}) AND planning_status NOT IN ('completed', 'cancelled')`, [status, ...ids]);
            };
            await setStatus([...planned], 'fully_planned');
            await setStatus([...touched].filter(i => !planned.has(i)), 'unplanned');
            await conn.query(`
                UPDATE planning_orders po
                LEFT JOIN planning_events pe
                  ON (pe.event_code = CONCAT('ev-proj:', po.order_code)
                      OR pe.event_code LIKE CONCAT('ev-proj:', po.order_code, '-%'))
                 AND pe.event_status != 'cancelled'
                SET po.planning_status = IF(pe.id IS NULL, 'unplanned', 'fully_planned'), po.updated_at = NOW()
                WHERE po.erp_po_id LIKE 'proj-%' AND po.planning_status NOT IN ('completed', 'cancelled')`);
            // a backup taken before an order moved unit puts its strips back
            // on the old unit's lines: those go to the Holding Row
            parked = await parkMovedStrips(conn, { ids : bars.map(b => b.id), erpSewn : erpSewnStrips, release : releaseOrderRows, tag : 'restore' });
            await conn.commit();
        }
        catch (e) { try { await conn.rollback(); } catch { /* gone */ } throw e; }
        finally { conn.release(); }
        bumpRev(1);
        console.log(`[restore] backup ${snap.id} (${snap.snapshot_date}) restored by ${by}: ${restored} updated, ${recreated} re-created, ${cancelled} removed, ${missing.length} not restorable; pre-restore backup ${pre.id}`);
        res.json({ success : true, restored, recreated, cancelled, missing, preRestoreId : pre.id, bars : bars.length, unitParked : parked });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
};
app.post(`${BASE}/board-snapshots/:id/restore`, restoreSnapshotHandler);

// Snapshot vs the live plan: added / removed / line / moved / resized / qty
app.get(`${BASE}/board-snapshots/:id/compare`, async (req, res) => {
    try {
        const [[snap]] = await pool.query('SELECT * FROM planning_board_snapshots WHERE id = ?', [Number(req.params.id)]);
        if (!snap) return res.status(404).json({ success : false, error : 'snapshot not found' });
        const unitId = req.query.unit ? Number(req.query.unit) : (snap.unit_id ?? null);
        const before = (typeof snap.data === 'string' ? JSON.parse(snap.data) : snap.data) || [];
        const now = await liveBoardRows(unitId);
        const bMap = new Map(before.map(b => [String(b.id), b]));
        const nMap = new Map(now.map(n => [String(n.id), n]));
        const changes = [];
        for (const b of before) {
            const n = nMap.get(String(b.id));
            if (!n) { changes.push({ type : 'removed', ...pick(b, null) }); continue; }
            const lineChanged = b.lineId !== n.lineId;
            const startChanged = b.start !== n.start, endChanged = b.end !== n.end, qtyChanged = Number(b.qty) !== Number(n.qty);
            if (!lineChanged && !startChanged && !endChanged && !qtyChanged) continue;
            const type = lineChanged ? 'line' : startChanged ? 'moved' : endChanged ? 'resized' : 'qty';
            changes.push({ type, ...pick(b, n) });
        }
        for (const n of now) if (!bMap.has(String(n.id))) changes.push({ type : 'added', ...pick(null, n) });
        const order = { removed : 0, added : 1, line : 2, moved : 3, resized : 4, qty : 5 };
        changes.sort((a, b) => (order[a.type] - order[b.type]) || String(a.lineNew || a.lineOld).localeCompare(String(b.lineNew || b.lineOld)) || String(a.startNew || a.startOld || '').localeCompare(String(b.startNew || b.startOld || '')));
        const summary = { snapshotBars : before.length, liveBars : now.length };
        for (const k of Object.keys(order)) summary[k] = changes.filter(c => c.type === k).length;
        res.json({ success : true, snapshot : { id : snap.id, date : snap.snapshot_date, takenAt : snap.taken_at, source : snap.source, by : snap.taken_by, unit : snap.unit_id }, summary, changes });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
    function pick(b, n) {
        const x = n || b;
        return {
            id : x.id, order : x.order, po : x.po, buyer : x.buyer, style : x.style, code : x.code,
            lineOld : b?.line ?? null, lineNew : n?.line ?? null,
            startOld : b?.start ?? null, startNew : n?.start ?? null,
            endOld : b?.end ?? null, endNew : n?.end ?? null,
            qtyOld : b?.qty ?? null, qtyNew : n?.qty ?? null
        };
    }
});

// --------------------------------------------------------------------------
// Actual production from the ERP → day_production_update_plan
//   source: cuttingedgedb.daily_productions ONLY (sewing Out, unit AQL);
//           mbm_os.os_daily_productions is never read (OS production is not
//           planned on this board)
//   only orders / POs that exist in the plan order list (planning_orders)
//   one row per PO per day; rows are matched to the board bar (event_ref)
//   so "Made so far" in the Daily production update follows automatically.
//   Ran twice a day (18:00 and 23:30 Asia/Dhaka) plus a catch-up on start —
//   SWITCHED OFF for every planning board (planner decision 2026-11-11): all
//   units report production BY HAND in the production dialogs. The code and
//   the manual POST /production-sync stay; PROD_AUTO_SYNC=1 in the
//   environment turns the schedule back on.
// --------------------------------------------------------------------------
// 2026-12-09 (planner: "stop auto production — from now on the daily production is
// updated by the user by hand"): NO scheduled sync, whatever the environment says —
// PROD_AUTO_SYNC=1 in a .env / pm2 config no longer turns it on. What stays is
// what the planner starts herself: the "Sync ERP now" button of the Daily production
// update dialog and POST /production-sync.
const PROD_AUTO_SYNC  = false;
const PROD_SYNC_TIMES = ['18:00', '23:30'];
const PROD_SYNC_FROM  = '2026-09-26';        // daily rows start here; before it: one summary row per PO
const PROD_SUMMARY_TO = '2026-09-25';
const PROD_BOARD_FROM = '2026-09-16';        // only orders / POs planned on the board from this date are tracked
const OS_PROD_UNIT    = 20;                  // mbm_os.os_units id for AQL (order-code map only)

// ERP sewing line → planning_resources row, by resource_code: the unit's
// code letter + the ERP line number (AQL 'A01' → L01, MBM '3' → M03,
// CEIL '17' → C17). One board per production unit; every unit's output is
// synced to its own lines.
// ERP production is pulled for AQL only. MBM and CEIL report production BY
// HAND on the board (planner decision 2026-10-10): no automatic deduction
// there — their rows in day_production_update_plan come from the dialogs.
// hr_unit_short_name → board line-code prefix. All three units since
// 2026-11-22 (planner: "line-wise, PO-wise production — a planned order's
// output is never missed, the ERP daily production report and the MbmPlan
// production must be equal; line to line, else order / PO to PO"). Before,
// only AQL was synced and MBM / CEIL production was typed by hand.
const PROD_UNITS   = { AQL : 'L', MBM : 'M', CEIL : 'C' };
const PROD_AUTO_UNIT_NAMES = Object.keys(PROD_UNITS);
let   lineByCode   = new Map();                               // resource_code → { name, floor_id, unit_id }
async function loadLineCodes() {
    const [rows] = await pool.query(`SELECT resource_code, resource_name, floor_id, unit_id FROM planning_resources WHERE resource_type = 'sewing_line'`);
    lineByCode = new Map(rows.map(r => [String(r.resource_code).toUpperCase(), { name : r.resource_name, floor_id : r.floor_id, unit_id : r.unit_id }]));
}
// MBM runs paired lines as one board row ("Line 06+07" = M06): output the
// ERP books on the second line of a pair lands on that row. Lines 01–04 are
// single rows since 2026-12-15 (planner: MBM Line 01 / 02 / 03 / 04, 47
// manpower each) — ERP line 2 → M02 and 4 → M04 again.
const MBM_PAIR = { 7 : 6, 9 : 8, 12 : 11, 15 : 14, 17 : 16, 19 : 18 };
const erpLineCode = (unitShort, n) => {
    const num = /^[A-Z]?0*(\d{1,2})$/i.exec(String(n || '').trim());
    const u   = String(unitShort || '').toUpperCase();
    const pfx = PROD_UNITS[u];
    if (!num || !pfx) return null;
    let k = Number(num[1]);
    if (u === 'MBM' && MBM_PAIR[k]) k = MBM_PAIR[k];
    return `${pfx}${String(k).padStart(2, '0')}`;
};
const erpLineToBoard = (unitShort, n) => {
    const code = erpLineCode(unitShort, n);
    return code ? (lineByCode.get(code) || null) : null;
};
// Floor of a production row = the floor of the line it lands on (AQL is one floor)
const erpFloorOf = () => null;

// Production per PO per date per sewing line (or per PO only when summary=true).
//   ONLY cuttingedgedb.daily_productions (the ERP "Daily Production" page,
//   status Out, unit AQL). The OS system (mbm_os.os_daily_productions) is NOT
//   read: OS production is not planned on this board and its sewing_qty is a
//   lump figure that overwrote the real line output.
async function erpProductionRows(from, to, summary = false) {
    const dateSel = summary ? `'${PROD_SUMMARY_TO}'` : 'DATE(d.prod_date)';
    const grp     = summary ? 'd.po_id, u.hr_unit_short_name, hl.hr_line_name' : 'd.po_id, DATE(d.prod_date), u.hr_unit_short_name, hl.hr_line_name';
    const [erp] = await pool.query(`
        SELECT d.po_id, MAX(COALESCE(NULLIF(d.e_po_no, ''), po.po_no)) AS po_no, MAX(d.e_order_code) AS order_code, MAX(d.e_stl_no) AS style, MAX(d.e_clr_name) AS color,
               MAX(po.po_qty) AS po_qty, ${dateSel} AS prod_date, SUM(d.prod_qty) AS qty,
               hl.hr_line_name AS erp_line, u.hr_unit_short_name AS erp_unit
        FROM \`${ERP_DB}\`.daily_productions d
        LEFT JOIN \`${ERP_DB}\`.hr_unit u ON u.hr_unit_id = d.prod_unit_id
        LEFT JOIN \`${ERP_DB}\`.mr_purchase_order po ON po.po_id = d.po_id
        LEFT JOIN \`${ERP_DB}\`.hr_line hl ON hl.hr_line_id = d.hr_line_id
        WHERE d.mr_operation_type_id = 2 AND d.status = 'Out'
          AND u.hr_unit_short_name IN (${Object.keys(PROD_UNITS).map(() => '?').join(',')})
          AND DATE(d.prod_date) BETWEEN ? AND ?
        GROUP BY ${grp}`, [...Object.keys(PROD_UNITS), from, to]);
    return erp.filter(r => Number(r.qty) > 0);
}

let prodSyncRunning = false;
async function syncErpProduction({ from, to, summary = false } = {}) {
    if (prodSyncRunning) return { skipped : true };
    prodSyncRunning = true;
    try {
        await loadLineCodes();
        const rows = await erpProductionRows(from, to, summary);
        // plan order list: PO → order code, order code set
        const [plan] = await pool.query(`SELECT order_code, po_number, style_no, color, order_quantity FROM planning_orders`);
        const byPo   = new Map(plan.filter(r => r.po_number).map(r => [String(r.po_number), r]));
        const codes  = new Set(plan.map(r => String(r.order_code || '')));
        // board bars planned from PROD_BOARD_FROM: PO → confirm bar, order code →
        // projection bar (with line / floor). ONLY production of these is kept.
        // An order planned on SEVERAL bars (split over lines / dates): the
        // ERP output of the PO is spread over those bars in their planned
        // order, each bar taking at most what is planned on its line — the
        // board shows production per line exactly as it was planned there,
        // whichever ERP line booked the output (the last bar takes any rest).
        const [bars] = await pool.query(`
            SELECT pe.id, pe.event_code, pe.start_date, pe.end_date, pe.planned_quantity, DATE_FORMAT(pe.created_at, '%Y-%m-%d') AS created_on,
                   o.po_number, o.order_code, pr.resource_name AS line, pr.resource_code AS line_code, pr.floor_id, pr.unit_id AS line_unit
            FROM planning_events pe JOIN planning_assignments pa ON pa.event_id = pe.id
            JOIN planning_resources pr ON pr.id = pa.resource_id
            LEFT JOIN planning_orders o ON o.id = pe.planning_order_id
            WHERE pe.event_status <> 'cancelled' AND pr.resource_type = 'sewing_line' AND pe.start_date >= ?
            ORDER BY pe.start_date, pe.id`, [PROD_BOARD_FROM]);
        const barsByPo = new Map(), barsByCode = new Map();
        const push = (m, k, b) => { if (!k) return; if (!m.has(k)) m.set(k, []); m.get(k).push(b); };
        for (const b of bars) {
            if (b.po_number) push(barsByPo, String(b.po_number), b);
            const code = b.order_code || (String(b.event_code || '').startsWith('ev-proj:') ? String(b.event_code).slice(8).replace(/-\d{1,2}$/, '') : null);
            push(barsByCode, code, b);
        }
        // what each bar already holds from dates BEFORE this window (earlier
        // syncs) — the allocation continues from there
        const fill = new Map();
        if (!summary && from) {
            const [prior] = await pool.query(
                `SELECT SUBSTRING_INDEX(event_ref, ':po', 1) AS base, SUM(prod_qty) AS q FROM day_production_update_plan
                  WHERE save_date < ? AND event_ref LIKE '%:po%' AND unit IN (${PROD_AUTO_UNIT_NAMES.map(() => '?').join(',')}) GROUP BY base`,
                [from, ...PROD_AUTO_UNIT_NAMES]);
            for (const r of prior) fill.set(String(r.base), Number(r.q) || 0);
        }
        // chronological: earlier output fills the earlier bars first
        rows.sort((a, b) => String(a.prod_date).localeCompare(String(b.prod_date)) || String(a.erp_line || '').localeCompare(String(b.erp_line || '')));
        // The board plans OS orders under their OS code (GSL-250943) while the
        // ERP books production under the MR code (26SPJCP054) — map one to the other
        const osCodeByMr = new Map();
        try {
            const [osm] = await pool.query(`SELECT mr_order_code, os_order_code FROM \`${OS_DB}\`.os_orders WHERE os_unit_id = ? AND mr_order_code IS NOT NULL`, [OS_PROD_UNIT]);
            for (const r of osm) if (!osCodeByMr.has(r.mr_order_code)) osCodeByMr.set(r.mr_order_code, r.os_order_code);
        }
        catch (e) { console.warn('[prod-sync] OS code map unavailable:', e.message); }
        let written = 0, skipped = 0, unplannedRows = 0;
        const writtenRefs = new Map();                    // `${base}|${date}` → Set(event_ref) written this run
        const conn = await pool.getConnection();
        try {
            for (const r of rows) {
                const poNo = String(r.po_no || '').trim();
                const code = String(r.order_code || '').trim();
                const planRow = byPo.get(poNo);
                const dateOf = d => (typeof d === 'string' ? d.slice(0, 10) : new Date(d).toLocaleDateString('en-CA'));
                // only strips that EXISTED on the output's date take it: a strip
                // planned later for the order's remaining quantity (the pool
                // takes the ERP's output off that quantity) must not get the
                // earlier output as "made" too (planner, 2026-12-06, 26UNBES002)
                const existedOn = b => !b.created_on || String(b.created_on) <= dateOf(r.prod_date);
                const list0 = barsByPo.get(poNo) || barsByCode.get(code) || barsByCode.get(osCodeByMr.get(code)) || null;
                const list  = list0 && list0.some(existedOn) ? list0.filter(existedOn) : null;
                if (!list) {
                    // Not planned on the board (no bar of this PO / order on a sewing line): the
                    // output the ERP booked on a line is still shown under THAT line as a bar-less,
                    // read-only row (key erp-<po>:po<po>:<ERP line>) — the Daily production update
                    // lists it like output on another line, so the board shows per line exactly
                    // what the ERP reports, planned on the board or not
                    // a line the board does not have (MBM "TC", CEIL "Pilot Line", an
                    // entry without a line): still kept, under the ERP's own name, so
                    // the day's MbmPlan total equals the ERP's (planner, 2026-11-22)
                    const erpRes = erpLineToBoard(r.erp_unit, r.erp_line)
                        || { name : `ERP ${String(r.erp_line || '').trim() || 'no line'}`, floor_id : null };
                    if (!erpLineToBoard(r.erp_unit, r.erp_line)) skipped++;
                    const ref  = `erp-${r.po_id}:po${r.po_id}:${String(r.erp_line || 'none').trim()}`;
                    const unit = String(r.erp_unit || 'AQL').toUpperCase();
                    const date = typeof r.prod_date === 'string' ? r.prod_date.slice(0, 10) : new Date(r.prod_date).toLocaleDateString('en-CA');
                    await conn.query(`
                        INSERT INTO day_production_update_plan
                            (event_id, event_ref, unit, floor, line, operation_type, style, order_no, po_number, color, order_qty, day_plan_qty, prod_qty, save_date, created_at, updated_at)
                        VALUES (NULL, ?, ?, ?, ?, 'Sewing', ?, ?, ?, ?, ?, 0, ?, ?, NOW(), NOW())
                        ON DUPLICATE KEY UPDATE
                            unit = VALUES(unit), line = COALESCE(VALUES(line), line), floor = COALESCE(VALUES(floor), floor),
                            style = COALESCE(VALUES(style), style), order_no = VALUES(order_no), po_number = VALUES(po_number),
                            color = COALESCE(VALUES(color), color), order_qty = VALUES(order_qty), prod_qty = VALUES(prod_qty), updated_at = NOW()`,
                        [ref, unit, erpRes.floor_id != null ? `F${erpRes.floor_id}` : null, erpRes.name, r.style || planRow?.style_no || null, code || planRow?.order_code || null, poNo || null,
                         r.color || planRow?.color || null, Number(r.po_qty ?? planRow?.order_quantity) || 0, Number(r.qty) || 0, date]);
                    written++; unplannedRows++;
                    const wk = `erp-${r.po_id}|${date}`;
                    if (!writtenRefs.has(wk)) writtenRefs.set(wk, new Set());
                    writtenRefs.get(wk).add(ref);
                    continue;
                }
                // THE ERP LINE DECIDES: the output a line booked lands on that line's
                // bar of the PO / order (the bar running on that date, else the nearest),
                // the whole quantity, so the board shows per line exactly what the ERP
                // reports per line (an order sewn on three lines shows on all three).
                // Only when the PO has no bar on that line is the day's output spread
                // over its bars in planned order (each up to its planned quantity).
                const parts = [];
                let left = Number(r.qty) || 0;
                const erpCodeRow = erpLineCode(r.erp_unit, r.erp_line);
                const dateStr = typeof r.prod_date === 'string' ? r.prod_date.slice(0, 10) : new Date(r.prod_date).toLocaleDateString('en-CA');
                const onLine = erpCodeRow ? list.filter(b => String(b.line_code || '').toUpperCase().startsWith(erpCodeRow)) : [];
                if (onLine.length) {
                    const ymdOf = d => (d ? new Date(d).toLocaleDateString('en-CA') : '');
                    const running = onLine.find(b => ymdOf(b.start_date) <= dateStr && (!b.end_date || ymdOf(b.end_date) >= dateStr));
                    const nearest = running || onLine.slice().sort((a, b) => Math.abs(new Date(a.start_date) - new Date(dateStr)) - Math.abs(new Date(b.start_date) - new Date(dateStr)))[0];
                    const base = `db-${nearest.id}`;
                    parts.push({ bar : nearest, qty : left });
                    fill.set(base, (fill.get(base) || 0) + left);
                    left = 0;
                }
                for (let i = 0; i < list.length && left > 0; i++) {
                    const b = list[i], base = `db-${b.id}`;
                    const used = fill.get(base) || 0;
                    const room = i === list.length - 1 ? Infinity : Math.max(0, (Number(b.planned_quantity) || 0) - used);
                    const take = Math.min(left, room);
                    if (take <= 0) continue;
                    parts.push({ bar : b, qty : take });
                    fill.set(base, used + take);
                    left -= take;
                }
                for (const part of parts) {
                const bar = part.bar;
                // Row key: ERP rows are always "db-<id>:po<po_id>" (one per PO);
                // output booked on ANOTHER line than the bar's →
                // ":po<po_id>:<ERP line>" so the line-wise report shows it under
                // the real line. The app sums everything after ":po" onto the
                // bar. A plain "db-<id>" row is a manual entry from the dialog.
                // A shift row of the same ERP line (M03N = night of M03) is
                // the bar's own line, not "another line"
                const erpCode = erpLineCode(r.erp_unit, r.erp_line);
                const ownRow  = erpCode && bar.line_code && String(bar.line_code).toUpperCase().startsWith(erpCode);
                // A line the board does not have (CEIL "Pilot Line", MBM "TC", an
                // entry without a line) keeps the ERP's OWN name, like the bar-less
                // rows above (planner, 2026-11-30, CEIL 29/11: the ERP's Line 39
                // read 60 and its Pilot Line 34, MbmPlan showed 84 and 12 — the
                // Pilot Line output of POs planned on Line 39 / 36 / 29 was stored
                // under the BAR's line, so the day was equal in total and wrong
                // line by line). It still counts on the bar (":po<id>:<ERP line>").
                const erpName  = String(r.erp_line || '').trim();
                const boardRes = ownRow ? { name : bar.line, floor_id : bar.floor_id } : erpLineToBoard(r.erp_unit, r.erp_line);
                const erpRes   = boardRes || { name : `ERP ${erpName || 'no line'}`, floor_id : null };
                const erpLine = erpRes.name;
                const line    = erpLine;
                const otherLn = !ownRow && erpLine !== bar.line;
                const ref     = otherLn ? `db-${bar.id}:po${r.po_id}:${erpName || 'none'}` : `db-${bar.id}:po${r.po_id}`;
                const floorId = boardRes ? (erpRes.floor_id ?? bar.floor_id) : null;
                const floor = erpFloorOf(r.erp_unit, line) || (floorId != null ? `F${floorId}` : null);
                const unit  = String(r.erp_unit || unitLabel(bar.line_unit) || 'AQL').toUpperCase();
                const date  = typeof r.prod_date === 'string' ? r.prod_date.slice(0, 10) : new Date(r.prod_date).toLocaleDateString('en-CA');
                await conn.query(`
                    INSERT INTO day_production_update_plan
                        (event_id, event_ref, unit, floor, line, operation_type, style, order_no, po_number, color, order_qty, day_plan_qty, prod_qty, save_date, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, 'Sewing', ?, ?, ?, ?, ?, 0, ?, ?, NOW(), NOW())
                    ON DUPLICATE KEY UPDATE
                        event_id = VALUES(event_id), unit = VALUES(unit), line = COALESCE(VALUES(line), line), floor = COALESCE(VALUES(floor), floor),
                        style = COALESCE(VALUES(style), style), order_no = VALUES(order_no), po_number = VALUES(po_number),
                        color = COALESCE(VALUES(color), color), order_qty = VALUES(order_qty), prod_qty = VALUES(prod_qty), updated_at = NOW()`,
                    [bar?.id ?? null, ref, unit, floor, line, r.style || planRow?.style_no || null, code || planRow?.order_code || null, poNo || null,
                     r.color || planRow?.color || null, Number(r.po_qty ?? planRow?.order_quantity) || 0, Number(part.qty) || 0, date]);
                written++;
                const wk = `db-${bar.id}|${date}`;
                if (!writtenRefs.has(wk)) writtenRefs.set(wk, new Set());
                writtenRefs.get(wk).add(ref);
                }
            }
            // ERP is authoritative for a bar/date it has output for — every
            // OTHER row of that bar on that date (old key form, OS lump figure,
            // a line the PO no longer ran on) must go, or the day is counted twice
            for (const [wk, refs] of writtenRefs) {
                const [base, date] = wk.split('|');
                const keep = [...refs];
                await conn.query(
                    `DELETE FROM day_production_update_plan
                     WHERE save_date = ? AND (event_ref = ? OR event_ref LIKE ?) AND event_ref NOT IN (${keep.map(() => '?').join(',')})`,
                    [date, base, `${base}:po%`, ...keep]);
            }
            // Mirror: an ERP-synced row (":po" key) in the synced range that the
            // ERP no longer reports (deleted entry, OS lump figure of the past,
            // order dropped from the board) must not survive
            {
                // per (bar row, date): a day the ERP no longer books on that bar
                // (output re-spread over the order's bars after a plan change,
                // a deleted ERP entry, an OS lump figure of the past) goes
                // (auto-synced units only — MBM / CEIL rows are the planners' own)
                // …and a hand-typed row (plain "db-<id>") inside the synced window
                // goes the same way: the ERP's daily production report IS the
                // MbmPlan production (planner, 2026-11-22) — a day the ERP books
                // nothing on a bar is nothing on it here too
                const pairs = [...writtenRefs.entries()].flatMap(([wk, refs]) => { const date = wk.split('|')[1]; return [...refs].map(ref => `${ref}|${date}`); });
                const [gone] = await conn.query(
                    `DELETE FROM day_production_update_plan
                     WHERE save_date BETWEEN ? AND ?
                       AND unit IN (${PROD_AUTO_UNIT_NAMES.map(() => '?').join(',')})${pairs.length ? ` AND CONCAT(event_ref, '|', DATE_FORMAT(save_date, '%Y-%m-%d')) NOT IN (${pairs.map(() => '?').join(',')})` : ''}`,
                    [summary ? PROD_SUMMARY_TO : from, summary ? PROD_SUMMARY_TO : to, ...PROD_AUTO_UNIT_NAMES, ...pairs]);
                if (gone.affectedRows) console.log(`[prod-sync] removed ${gone.affectedRows} row(s) the ERP does not report in ${from} → ${to}`);
            }
            // The summary row (save_date = PROD_SUMMARY_TO) already contains
            // everything up to that date — older daily rows would count twice
            if (summary) {
                const [old] = await conn.query(
                    `DELETE FROM day_production_update_plan WHERE save_date < ? AND unit IN (${PROD_AUTO_UNIT_NAMES.map(() => '?').join(',')})`,
                    [PROD_SUMMARY_TO, ...PROD_AUTO_UNIT_NAMES]);
                if (old.affectedRows) console.log(`[prod-sync] removed ${old.affectedRows} daily row(s) dated before the ${PROD_SUMMARY_TO} summary`);
            }
            // Keep the table to the tracked board plan only
            const liveRefs = bars.map(b => `db-${b.id}`);
            if (liveRefs.length) {
                const [del] = await conn.query(
                    `DELETE FROM day_production_update_plan
                     WHERE unit IN (${PROD_AUTO_UNIT_NAMES.map(() => '?').join(',')})
                       AND event_ref NOT LIKE 'erp-%'
                       AND SUBSTRING_INDEX(event_ref, ':po', 1) NOT IN (${liveRefs.map(() => '?').join(',')})`,
                    [...PROD_AUTO_UNIT_NAMES, ...liveRefs]);
                if (del.affectedRows) console.log(`[prod-sync] removed ${del.affectedRows} row(s) of orders not planned on the board from ${PROD_BOARD_FROM}`);
            }
        }
        finally { conn.release(); }
        console.log(`[prod-sync] ${summary ? `summary ≤ ${PROD_SUMMARY_TO}` : `${from} → ${to}`}: ${written} row(s) written (${unplannedRows} under the ERP line without a board bar, ${skipped} of them under an ERP line the board does not have)`);
        return { written, skipped, unplannedRows };
    }
    catch (e) { console.error('[prod-sync] failed:', e.message); return { error : e.message }; }
    finally { prodSyncRunning = false; }
}

let prodSyncLastKey = null;
async function prodSyncTick() {
    const now  = new Date();
    const hm   = now.toLocaleTimeString('en-GB', { timeZone : SNAP_TZ, hour : '2-digit', minute : '2-digit', hour12 : false });
    const date = now.toLocaleDateString('en-CA', { timeZone : SNAP_TZ });
    if (!PROD_SYNC_TIMES.includes(hm) || prodSyncLastKey === `${date} ${hm}`) return;
    prodSyncLastKey = `${date} ${hm}`;
    const from = new Date(now.getTime() - 2 * 864e5).toLocaleDateString('en-CA', { timeZone : SNAP_TZ });
    await syncErpProduction({ from, to : date });
}

// Reconciliation of one date: per unit the ERP's sewing output (daily_productions,
// every line) against what day_production_update_plan holds, and the same per
// line — the Daily production update dialog shows them side by side so the
// planner sees at once that the two are equal (planner, 2026-11-22)
app.get(`${BASE}/production-reconcile`, async (req, res) => {
    const date = String(req.query.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ success : false, error : 'date=YYYY-MM-DD required' });
    try {
        await loadLineCodes();
        const units = Object.keys(PROD_UNITS);
        const ph = units.map(() => '?').join(',');
        const [[erp], [plan]] = await Promise.all([
            pool.query(`
                SELECT u.hr_unit_short_name AS unit, hl.hr_line_name AS erp_line, SUM(d.prod_qty) AS qty, COUNT(DISTINCT d.po_id) pos
                  FROM \`${ERP_DB}\`.daily_productions d
                  LEFT JOIN \`${ERP_DB}\`.hr_unit u ON u.hr_unit_id = d.prod_unit_id
                  LEFT JOIN \`${ERP_DB}\`.hr_line hl ON hl.hr_line_id = d.hr_line_id
                 WHERE d.mr_operation_type_id = 2 AND d.status = 'Out' AND DATE(d.prod_date) = ?
                   AND u.hr_unit_short_name IN (${ph})
                 GROUP BY u.hr_unit_short_name, hl.hr_line_name`, [date, ...units]),
            pool.query(`
                SELECT unit, line, SUM(prod_qty) AS qty, COUNT(DISTINCT po_number) pos
                  FROM day_production_update_plan
                 WHERE save_date = ? AND unit IN (${ph})
                 GROUP BY unit, line`, [date, ...units])
        ]);
        const out = {};
        const U = u => (out[u] ||= { unit : u, erpTotal : 0, planTotal : 0, lines : {} });
        for (const r of erp) {
            const u = U(String(r.unit).toUpperCase());
            const board = erpLineToBoard(r.unit, r.erp_line);
            const name = board?.name || `ERP ${String(r.erp_line || '').trim() || 'no line'}`;
            u.erpTotal += Number(r.qty) || 0;
            const L = (u.lines[name] ||= { line : name, erpLine : String(r.erp_line || '') || null, erpQty : 0, planQty : 0 });
            L.erpQty += Number(r.qty) || 0;
        }
        for (const r of plan) {
            const u = U(String(r.unit).toUpperCase());
            u.planTotal += Number(r.qty) || 0;
            const name = r.line || '—';
            const L = (u.lines[name] ||= { line : name, erpLine : null, erpQty : 0, planQty : 0 });
            L.planQty += Number(r.qty) || 0;
        }
        const rows = Object.values(out).map(u => ({ ...u, diff : u.planTotal - u.erpTotal,
            lines : Object.values(u.lines).map(l => ({ ...l, diff : l.planQty - l.erpQty })).sort((a, b) => String(a.line).localeCompare(String(b.line), undefined, { numeric : true })) }));
        res.json({ success : true, date, rows });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

// --------------------------------------------------------------------------
// PRODUCTION HISTORY FOR THE REPORTS — read from the ERP itself (planner,
// 2026-12-02, 26SPNAU037: "total production is done but the report does not
// show the full production — why"). The production table holds only the days
// a sync pulled (the dialog's "Sync ERP now" = that date and two days
// before): the order had sewn since 20/11, the table held 29/11 → 01/12, so
// the order report read 4,304 of the ERP's 14,581. Pulling the older days
// into the table is NOT the answer — a synced row counts on the PO's bar, and
// the bars on the board stand for the REMAINING quantity: old output would be
// taken off them a second time. So the reports (Date range / Style / Order)
// read the ERP's sewing output directly — date × PO × line, any period,
// nothing written, no bar touched.
//   GET /production-history?order=&style=&from=&to=
//   order: order code / PO number (contains; an OS code such as GSL-251187
//          is taken through to its MBM order), style: style number (contains),
//          from / to: yyyy-mm-dd (with an order or style, from is optional)
//   rows: the production table's own shape (event_ref erp-<po>:po<po>:<line>)
// --------------------------------------------------------------------------
// What the Orders list holds of MBM orders handed to OS (osListScope.mjs): MBM
// order code → (ERP po_id → quantity its ACTIVE GSL orders hold of that PO)
async function osListHeld(codes, q = pool) {
    const held = new Map();
    const mr = [...new Set((codes || []).map(c => String(c || '').trim()).filter(Boolean))];
    if (!mr.length) return held;
    try {
        const [osList] = await q.query(`SELECT os_order_code, mr_order_code FROM \`${OS_DB}\`.os_orders WHERE status = 1 AND mr_order_code IN (?)`, [mr]);
        if (!osList.length) return held;
        const mrOf = new Map(osList.map(o => [String(o.os_order_code), String(o.mr_order_code)]));
        const [rows] = await q.query(`SELECT order_code, erp_po_id, order_quantity FROM planning_orders
                                       WHERE order_code IN (?) AND erp_po_id LIKE 'os-c-%' AND planning_status != 'cancelled'`, [[...mrOf.keys()]]);
        const ids = rows.map(r => Number(String(r.erp_po_id).slice(5))).filter(v => v > 0);
        if (!ids.length) return held;
        const [oc] = await q.query(`SELECT id, po_id FROM \`${OS_DB}\`.os_order_color WHERE id IN (?)`, [ids]);
        const poOf = new Map(oc.map(c => [Number(c.id), Number(c.po_id)]));
        for (const r of rows) {
            const po = poOf.get(Number(String(r.erp_po_id).slice(5)));
            const code = mrOf.get(String(r.order_code));
            if (!po || !code) continue;
            if (!held.has(code)) held.set(code, new Map());
            held.get(code).set(po, (held.get(code).get(po) || 0) + (Number(r.order_quantity) || 0));
        }
    }
    catch (e) { console.warn(`[osListHeld] skipped: ${e.message}`); return new Map(); }
    return held;
}

app.get(`${BASE}/production-history`, async (req, res) => {
    const ymd = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '').slice(0, 10)) ? String(v).slice(0, 10) : null);
    const order = String(req.query.order || '').trim().slice(0, 80);
    const style = String(req.query.style || '').trim().slice(0, 80);
    const from = ymd(req.query.from), to = ymd(req.query.to);
    if (!order && !style && !(from && to)) return res.status(400).json({ success : false, error : 'order, style or from + to required' });
    try {
        await loadLineCodes();
        const like = v => `%${v.replace(/[\\%_]/g, m => '\\' + m)}%`;
        const units = Object.keys(PROD_UNITS);
        const where = [`d.mr_operation_type_id = 2`, `d.status = 'Out'`, `u.hr_unit_short_name IN (${units.map(() => '?').join(',')})`];
        const args  = [...units];
        if (from) { where.push('d.prod_date >= ?'); args.push(from); }
        if (to)   { where.push('d.prod_date <= ?'); args.push(to); }
        if (order) {
            // an OS order code (GSL-…) → the MBM order(s) the ERP books it under
            let mr = [];
            try {
                const [osm] = await pool.query(`SELECT DISTINCT mr_order_code FROM \`${OS_DB}\`.os_orders WHERE os_order_code LIKE ? AND mr_order_code IS NOT NULL LIMIT 50`, [like(order)]);
                mr = osm.map(r => String(r.mr_order_code || '').trim()).filter(Boolean);
            }
            catch { /* OS list unavailable: the ERP's own codes only */ }
            where.push(`(d.e_order_code LIKE ? OR d.e_po_no LIKE ? OR po.po_no LIKE ?${mr.length ? ` OR d.e_order_code IN (${mr.map(() => '?').join(',')})` : ''})`);
            args.push(like(order), like(order), like(order), ...mr);
        }
        if (style) { where.push('d.e_stl_no LIKE ?'); args.push(like(style)); }
        const [erpAll] = await pool.query(`
            SELECT d.po_id, MAX(COALESCE(NULLIF(d.e_po_no, ''), po.po_no)) AS po_no, MAX(d.e_order_code) AS order_code, MAX(d.e_stl_no) AS style, MAX(d.e_clr_name) AS color,
                   MAX(po.po_qty) AS po_qty, DATE_FORMAT(d.prod_date, '%Y-%m-%d') AS prod_date, SUM(d.prod_qty) AS qty,
                   hl.hr_line_name AS erp_line, u.hr_unit_short_name AS erp_unit
              FROM \`${ERP_DB}\`.daily_productions d
              LEFT JOIN \`${ERP_DB}\`.hr_unit u ON u.hr_unit_id = d.prod_unit_id
              LEFT JOIN \`${ERP_DB}\`.mr_purchase_order po ON po.po_id = d.po_id
              LEFT JOIN \`${ERP_DB}\`.hr_line hl ON hl.hr_line_id = d.hr_line_id
             WHERE ${where.join(' AND ')}
             GROUP BY d.po_id, d.prod_date, u.hr_unit_short_name, hl.hr_line_name
             ORDER BY d.prod_date`, args);
        // only what the Orders list holds of an order handed to OS (osListScope.mjs)
        const erp = scopeToList(erpAll, await osListHeld(erpAll.map(r => r.order_code)));
        const rows = erp.filter(r => Number(r.qty) > 0).map(r => {
            const res  = erpLineToBoard(r.erp_unit, r.erp_line);
            const name = String(r.erp_line || '').trim();
            return {
                event_id : null, event_ref : `erp-${r.po_id}:po${r.po_id}:${name || 'none'}`,
                unit : String(r.erp_unit || '').toUpperCase(), floor : res?.floor_id != null ? `F${res.floor_id}` : null,
                line : res?.name || `ERP ${name || 'no line'}`, operation_type : 'Sewing',
                style : r.style || null, order_no : r.order_code || null, po_number : r.po_no || null, color : r.color || null,
                order_qty : Number(r.po_qty) || 0, day_plan_qty : 0, prod_qty : Number(r.qty) || 0, save_date : r.prod_date, erp : true
            };
        });
        // A period report also prints "Made so far": what each PO had made on
        // each line BEFORE the period comes as ONE row per PO × line, dated
        // the day before `from` (prior : true) — counted in the totals, in no
        // date column
        if (from && rows.length && String(req.query.prior || '') === '1') {
            const poIds = [...new Set(erp.map(r => Number(r.po_id)).filter(v => v > 0))];
            const d0 = new Date(`${from}T00:00:00`);
            d0.setDate(d0.getDate() - 1);
            const dayBefore = `${d0.getFullYear()}-${String(d0.getMonth() + 1).padStart(2, '0')}-${String(d0.getDate()).padStart(2, '0')}`;
            const meta = new Map(erp.map(r => [Number(r.po_id), r]));
            for (let i = 0; i < poIds.length; i += 1000) {
                const part = poIds.slice(i, i + 1000);
                const [before] = await pool.query(`
                    SELECT d.po_id, SUM(d.prod_qty) AS qty, hl.hr_line_name AS erp_line, u.hr_unit_short_name AS erp_unit
                      FROM \`${ERP_DB}\`.daily_productions d
                      LEFT JOIN \`${ERP_DB}\`.hr_unit u ON u.hr_unit_id = d.prod_unit_id
                      LEFT JOIN \`${ERP_DB}\`.hr_line hl ON hl.hr_line_id = d.hr_line_id
                     WHERE d.mr_operation_type_id = 2 AND d.status = 'Out' AND u.hr_unit_short_name IN (${units.map(() => '?').join(',')})
                       AND d.prod_date < ? AND d.po_id IN (${part.map(() => '?').join(',')})
                     GROUP BY d.po_id, u.hr_unit_short_name, hl.hr_line_name`, [...units, from, ...part]);
                for (const r of before) {
                    if (!(Number(r.qty) > 0)) continue;
                    const m = meta.get(Number(r.po_id)) || {};
                    const lr = erpLineToBoard(r.erp_unit, r.erp_line);
                    const name = String(r.erp_line || '').trim();
                    rows.push({
                        event_id : null, event_ref : `erp-${r.po_id}:po${r.po_id}:${name || 'none'}`,
                        unit : String(r.erp_unit || '').toUpperCase(), floor : lr?.floor_id != null ? `F${lr.floor_id}` : null,
                        line : lr?.name || `ERP ${name || 'no line'}`, operation_type : 'Sewing',
                        style : m.style || null, order_no : m.order_code || null, po_number : m.po_no || null, color : m.color || null,
                        order_qty : Number(m.po_qty) || 0, day_plan_qty : 0, prod_qty : Number(r.qty) || 0, save_date : dayBefore, erp : true, prior : true
                    });
                }
            }
        }
        res.json({ success : true, rows, source : `${ERP_DB}.daily_productions (sewing, status Out) — read directly, nothing written` });
    }
    catch (e) { dbFail(res, e); }
});

// Manual / catch-up: POST { from, to } or { summary : true }
app.post(`${BASE}/production-sync`, async (req, res) => {
    const b = req.body || {};
    try {
        if (b.summary) return res.json({ success : true, ...(await syncErpProduction({ from : '2000-01-01', to : PROD_SUMMARY_TO, summary : true })) });
        const to   = b.to   || new Date().toLocaleDateString('en-CA', { timeZone : SNAP_TZ });
        const from = b.from || PROD_SYNC_FROM;
        res.json({ success : true, ...(await syncErpProduction({ from, to })) });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

// --------------------------------------------------------------------------
// Plan allocation (Available Order report → Plan allocation tab). The client
// posts the available orders { key, unit, qty, smv, pcd, ship, productType,
// buyer, style }; the server lays them on each unit's sewing lines by the
// board's rules (planAllocation.mjs: factory calendar + date / line overrides,
// saved bars, line manpower / hours / efficiency profiles, Build up curve,
// +3 % plan qty) and answers the day-wise pieces of every order. READ ONLY.
// --------------------------------------------------------------------------
app.post(`${BASE}/plan-allocation`, async (req, res) => {
    const orders = Array.isArray(req.body?.orders) ? req.body.orders : [];
    // ignoreBoard: the prediction uses the lines' WHOLE capacity for the
    // available orders alone — the bars already saved on the board are not
    // looked at (planner rule 2026-11-11: "what % of the capacity do the
    // available orders fill, what stays free")
    const ignoreBoard = !!req.body?.ignoreBoard;
    try {
        const [[lineRows], [calRows], [ovRows], [evRows], [profRows], [lcRows], [replRows], completed] = await Promise.all([
            pool.query(
                `SELECT id, resource_name AS name, unit_id, manpower, default_efficiency AS eff, working_hours_per_day AS hours
                   FROM planning_resources
                  WHERE active = TRUE AND resource_type = 'sewing_line' AND unit_id IN (1,2,3) AND resource_code NOT LIKE 'HOLD-%'
                  ORDER BY unit_id, sort_order, id`),
            pool.query(
                `SELECT c.unit_id, i.interval_type, i.weekday_no, i.start_time, i.end_time
                   FROM planning_calendars c JOIN planning_calendar_intervals i ON i.calendar_id = c.id
                  WHERE c.active = TRUE AND i.weekday_no IS NOT NULL
                    AND (i.recurrent_rule IS NULL OR i.recurrent_rule <> ?)`, [CAL_OVERRIDE]),
            pool.query(
                `SELECT c.unit_id, i.resource_id, DATE_FORMAT(i.start_date, '%Y-%m-%d') AS d, i.interval_name AS n
                   FROM planning_calendar_intervals i JOIN planning_calendars c ON c.id = i.calendar_id
                  WHERE i.recurrent_rule = ? AND i.start_date >= DATE_SUB(CURDATE(), INTERVAL 1 DAY)`, [CAL_OVERRIDE]),
            // saved bars on the lines (with the product / style the line is
            // running — the learning-curve run a new order follows)
            pool.query(
                `SELECT pe.event_code, pe.start_date, pe.end_date, pa.resource_id,
                        COALESCE(o.order_code, p.order_code) AS order_code,
                        COALESCE(o.product_category, p.product_category) AS product_category,
                        COALESCE(o.style_no, p.style_no) AS style_no
                   FROM planning_events pe
                   JOIN planning_assignments pa ON pa.event_id = pe.id AND pa.is_primary = 1
                   LEFT JOIN planning_orders o ON o.id = pe.planning_order_id
                   LEFT JOIN planning_orders p ON pe.planning_order_id IS NULL AND pe.event_code LIKE 'ev-proj:%'
                        AND p.id = (SELECT x.id FROM planning_orders x
                                     WHERE x.order_code = REGEXP_REPLACE(SUBSTRING(pe.event_code, 9), '-[0-9]{1,2}$', '')
                                     ORDER BY (x.erp_po_id LIKE 'proj-%') DESC, x.id LIMIT 1)
                  WHERE pe.event_status <> 'cancelled' AND pe.end_date >= DATE_SUB(CURDATE(), INTERVAL 1 DAY)`),
            pool.query('SELECT line, product_type, efficiency_pct FROM efficiency_profile'),
            pool.query('SELECT curve_name, period_days, unit_id, day_number, efficiency_pct FROM learning_curve ORDER BY curve_name, day_number'),
            // orders whose confirm POs are planned: their projection strips
            // are ghosts the board never shows
            pool.query(
                `SELECT DISTINCT po.erp_order_id AS code FROM planning_orders po
                   JOIN planning_events pe ON pe.planning_order_id = po.id AND pe.event_status <> 'cancelled'
                  WHERE po.erp_order_id IS NOT NULL AND po.erp_order_id <> '' AND po.erp_po_id NOT LIKE 'proj-%'`),
            completedOrderCodes()
        ]);
        const toMin = t => { const [h, m] = String(t || '08:00').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
        const blankCal = () => ({ days : {}, overrides : {}, lineOverrides : {} });
        const calByUnit = {};
        for (const r of calRows) {
            const c = calByUnit[r.unit_id] ||= blankCal();
            const start = toMin(r.start_time);
            let hours = 0;
            if (r.interval_type === 'working' && r.end_time) {
                let diff = toMin(r.end_time) - start;
                if (diff <= 0) diff += 1440;
                hours = diff / 60;
            }
            c.days[r.weekday_no] = { start, hours };
        }
        for (const r of ovRows) {
            const c = calByUnit[r.unit_id] ||= blankCal();
            const h = Number(String(r.n || '').replace(/^HOURS=/, ''));
            if (!r.d || !Number.isFinite(h)) continue;
            if (r.resource_id) (c.lineOverrides[r.resource_id] ||= {})[r.d] = h;
            else c.overrides[r.d] = h;
        }
        const profiles = {};
        for (const r of profRows) (profiles[r.line] ||= {})[r.product_type] = Number(r.efficiency_pct) || 0;
        const replaced = new Set(replRows.map(r => String(r.code)));
        const projCode = ec => (String(ec || '').startsWith('ev-proj:') ? String(ec).slice(8).replace(/-\d{1,2}$/, '') : null);
        const lineUnit = new Map(lineRows.map(l => [Number(l.id), Number(l.unit_id)]));
        const busyByUnit = {};
        for (const e of evRows) {
            const u = lineUnit.get(Number(e.resource_id));
            if (!u) continue;
            const pc   = projCode(e.event_code);
            const code = e.order_code || pc;
            if (code && completed.has(code)) continue;      // retired order — the board drops its bars
            if (pc && replaced.has(pc)) continue;           // projection replaced by its confirm POs
            (busyByUnit[u] ||= []).push({ lineId : Number(e.resource_id), start : e.start_date, end : e.end_date,
                productType : e.product_category, style : e.style_no });
        }
        const units = [1, 2, 3].map(uid => ({
            unitId   : uid,
            lines    : lineRows.filter(l => Number(l.unit_id) === uid)
                .map(l => ({ id : Number(l.id), name : l.name, manpower : Number(l.manpower), eff : Number(l.eff), hours : Number(l.hours) })),
            calendar : calByUnit[uid] || blankCal(),
            busy     : ignoreBoard ? [] : (busyByUnit[uid] || []),
            profiles,
            curve    : pickCurve(lcRows, uid),
            orders   : orders.filter(o => Number(o.unit) === uid)
        }));
        const out = simulateAllocation({ today : new Date(), units });
        res.json({ success : true, ...out });
    }
    catch (e) { res.status(500).json({ success : false, error : e.message }); }
});

// High Level Planning Board — standalone simulation (hl_* tables only; the
// live plan is read for the reference import and never written)
mountHighLevel(app, { pool, BASE, dbFail, ERP_DB, ERP_CUTOFF });

app.listen(PORT, () => {
    console.log(`Planning API listening on http://localhost:${PORT}${BASE} -> MySQL ${DB_HOST}/${DB_NAME}`);
    installDbGuard().catch(e => console.error('[db-guard]', e.message));
    // Actual production from the ERP: only when PROD_AUTO_SYNC=1 — one-time
    // summary (≤ PROD_SUMMARY_TO, one row per PO) if it is not there yet,
    // catch up daily rows since PROD_SYNC_FROM, then 18:00 / 23:30. Off by
    // default: every board's production is entered by hand.
    if (PROD_AUTO_SYNC) {
        setTimeout(async () => {
            try {
                const [[{ n }]] = await pool.query('SELECT COUNT(*) n FROM day_production_update_plan WHERE save_date = ?', [PROD_SUMMARY_TO]);
                if (!n) await syncErpProduction({ from : '2000-01-01', to : PROD_SUMMARY_TO, summary : true });
            }
            catch (e) { console.error('[prod-sync] summary check failed:', e.message); }
            await syncErpProduction({ from : PROD_SYNC_FROM, to : new Date().toLocaleDateString('en-CA', { timeZone : SNAP_TZ }) });
        }, 15000);
        setInterval(prodSyncTick, 60000);
        console.log(`[prod-sync] ERP production sync at ${PROD_SYNC_TIMES.join(' & ')} ${SNAP_TZ} (daily rows from ${PROD_SYNC_FROM})`);
    }
    else console.log('[prod-sync] automatic ERP production sync is OFF for every board (production is entered by hand; PROD_AUTO_SYNC is ignored) — the "Sync ERP now" button / POST /production-sync run it on demand');
    ensureUsersTable().catch(e => console.error('[users] table init failed:', e.message));
    ensureStripNotesTable().catch(e => console.error('[strip-notes] table init failed:', e.message));
    ensureOrderFieldLogsTable().catch(e => console.error('[order-change-log] table init failed:', e.message));
    ensureBuyerColorsTable().catch(e => console.error('[buyer-colors] table init failed:', e.message));
    ensurePlanLocksTable().catch(e => console.error('[plan-lock] table init failed:', e.message));
    repairLegacyProjectionLinks().catch(e => console.error('[repair] projection links failed:', e.message));
    ensureSnapshotTable()
        .then(() => { setInterval(snapshotTick, 60000); console.log(`[snapshot] daily board backup at ${SNAP_TIME} ${SNAP_TZ}`); })
        .then(() => ensureWhatIfTable())
        .catch(e => console.error('[snapshot] table init failed:', e.message));
    // ERP_AUTO_SYNC=0: a read-only instance (validation / audit beside the
    // main one) — it never writes the order mirror; POST /sync-erp-orders stays
    if (process.env.ERP_AUTO_SYNC === '0') {
        console.log('[auto-sync] ERP sync is OFF for this instance (ERP_AUTO_SYNC=0)');
        return;
    }
    // Run once on startup so orders are fresh immediately
    runAutoSync();
    // Then continuously, every SYNC_INTERVAL_MS
    setInterval(runAutoSync, SYNC_INTERVAL_MS);
    console.log(`[auto-sync] ERP sync runs every ${SYNC_INTERVAL_MS / 60000} min (cutoff: ${ERP_CUTOFF})`);
});
