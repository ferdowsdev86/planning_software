// ---------------------------------------------------------------------------
// Planning API client - loads board data from the MySQL-backed API
// (server/index.mjs -> 172.16.101.70 / fastreact). Falls back to the bundled
// demo dataset when the API or database is unreachable.
// ---------------------------------------------------------------------------
import { CLIENT_RULES } from './clientRules.mjs';
import { HOLD_AUTO_MANPOWER } from './holdManpower.mjs';
import {
    calcRisk, computeLineUtil, WORK_MIN_PER_DAY, buildManpowerRanges,
    addWorkDays, nextWorkingDay, startOfWorkDay, endOfWork, elapsedDays,
    addCalDays, randSmv, productTypeFor, LINES, LINE_BY_ID, STAGE_RESOURCES,
    workingMinutesBetween, planQtyOf, planLeftOf, mergeErpInfo, isLateVsTarget, erpOrderInfo, osSnapshotOf, mbmOrderNo
} from './planningData.js';
import { lineIdOf, removedDbEventIds, finishedDbEventIds, isHoldId, floorLabelOf } from './AppConfig.js';

// API base resolution with a Local / AWS switch.
//
// Two named endpoints come from build-time env:
//   VITE_API_URL_LOCAL — the API on this machine / LAN (default localhost:4000)
//   VITE_API_URL_AWS   — the API on the AWS deployment
// (legacy VITE_API_URL still counts as an extra candidate.)
//
// The visitor picks a mode in the status bar — persisted in localStorage:
//   auto  (default) — try the last base that worked, then local, then AWS,
//                     then same-origin; first whose /health answers wins
//   local / aws     — pin to that endpoint, no silent switching
const _strip = u => (u ? String(u).replace(/\/+$/, '') : '');
const ON_LOCALHOST = /^(localhost|127\.0\.0\.1|\[?::1\]?)$/.test(window.location.hostname);

export const LOCAL_BASE = _strip(import.meta.env.VITE_API_URL_LOCAL)
    || 'http://localhost:4000/api/v1/planning';
export const AWS_BASE = _strip(import.meta.env.VITE_API_URL_AWS);
const LEGACY_BASE = _strip(import.meta.env.VITE_API_URL);

export const apiMode = () => localStorage.getItem('planningApiMode') || 'auto';
export const setApiMode = m => localStorage.setItem('planningApiMode', m);

// A page served from the real host (mbmplan.mbm.group) never talks to a
// planner's OWN machine: an API answering on localhost there is some
// developer's instance — wrong DB, no VPN — and would silently hijack the
// board (bars that will not move, tooltips and saves failing). Only a page
// opened on localhost may use a localhost API; a pinned "local" mode or a
// cached localhost base is ignored elsewhere.
const isLocalBase = u => /\/\/(localhost|127\.0\.0\.1|\[?::1\]?)(:|\/|$)/i.test(String(u || ''));
const allowLocal  = ON_LOCALHOST;
const usable      = b => !!b && (allowLocal || !isLocalBase(b));

export let API_BASE = (() => {
    const mode = apiMode();
    if (mode === 'local' && allowLocal) return LOCAL_BASE;
    if (mode === 'aws' && AWS_BASE) return AWS_BASE;
    const cached = _strip(localStorage.getItem('planningApiBase'));
    if (usable(cached)) return cached;
    if (usable(LEGACY_BASE)) return LEGACY_BASE;
    return allowLocal ? LOCAL_BASE : (AWS_BASE || '/api/v1/planning');
})();
// The resolved base for modules that cannot import this one (AppConfig's
// tooltip fetches) — always the base the page actually talks to
globalThis.__mbmApiBase = API_BASE;

async function _healthy(base, timeoutMs = 2500) {
    if (!base) return false;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(`${base}/health`, { signal : ctrl.signal });
        if (!res.ok) return false;
        // A web server's SPA fallback answers 200 with HTML — only a real
        // JSON body proves this base is actually the planning API
        const data = await res.json();
        return !!data && typeof data === 'object';
    } catch {
        return false;
    } finally {
        clearTimeout(t);
    }
}

// Probe the candidates for the current mode and point API_BASE at the first
// one that answers. A pinned mode keeps its endpoint even when unhealthy, so
// the failure is visible instead of silently masked by a fallback.
export async function resolveApiBase() {
    const mode = apiMode();
    const candidates = mode === 'local' && allowLocal ? [LOCAL_BASE]
        : mode === 'aws' && AWS_BASE ? [AWS_BASE]
        : [...new Set([
            _strip(localStorage.getItem('planningApiBase')),
            // the real host: its own API first; a localhost page: the local API first
            allowLocal ? LOCAL_BASE : '/api/v1/planning',
            AWS_BASE, LEGACY_BASE, LOCAL_BASE,
            '/api/v1/planning',
        ].filter(usable))];

    for (const base of candidates) {
        if (await _healthy(base)) {
            API_BASE = base;
            globalThis.__mbmApiBase = base;
            localStorage.setItem('planningApiBase', base);
            return { base, mode, ok : true };
        }
    }
    if (candidates.length) API_BASE = candidates[0];
    globalThis.__mbmApiBase = API_BASE;
    return { base : API_BASE, mode, ok : false };
}

const CODE_TO_ID = {
    L01 : 'l1', L02 : 'l2', L03 : 'l3', L04 : 'l4',
    L05 : 'l5', L06 : 'l6', L07 : 'l7', L08 : 'l8',
    CUT1 : 'cut1', WSH1 : 'wash1', FIN1 : 'fin1', PCK1 : 'pack1'
};

const STAGE_NAME = {
    cutting : 'Cutting', wash : 'Wash', finishing : 'Finishing',
    packing : 'Packing', inspection : 'Inspection', shipment : 'Shipment'
};

const UNIT_NAMES = { 1 : 'MBM', 2 : 'CEIL', 3 : 'AQL', 4 : 'Cutting', 5 : 'Finishing' };
const unitLabel = id => UNIT_NAMES[Number(id)] || (id ? `Unit ${id}` : 'AQL');

const asDate = v => (v ? new Date(String(v).replace(' ', 'T')) : null);
// the server's flag for an order whose confirm quantity does not equal its
// order quantity (groupQtyRule.mjs) — undefined when the group is complete
const groupIncompleteOf = r => (r?.group_incomplete ? {
    orderQty     : Number(r.group_incomplete.order_qty) || 0,
    confirmedQty : Number(r.group_incomplete.confirmed_qty) || 0,
    state        : r.group_incomplete.state,
    // confirm strips stand in the projection's place: the board turns them back
    restore      : !!r.group_incomplete.restore
} : undefined);

function buildBoardResources(sewing, stages, effUnitId, effUnitName, holding = null) {
    const firstLine = sewing[0];
    const unit = firstLine?.unit || effUnitName || unitLabel(effUnitId) || 'AQL';
    const floor = firstLine?.floor || 'F1';
    // RULE (planner, 2026-12-05): every Holding Row has the capacity of the
    // unit's LINE 1 (its first sewing line — Line 01 / MBM Line 01 / CEIL
    // Line 01: manpower, efficiency, hours), so a parked strip is as long as it
    // would be on a line. The hidden HOLD-<unit> row (Setup → Line eff & hours
    // used to set its own figure — MBM's held 1,317 manpower, the sum of its
    // lines) only counts when the board has no line at all.
    const l1 = firstLine && Number(firstLine.manpower) > 0 ? firstLine : null;
    // …with the manpower of the lane (holdManpower.mjs): the row shows the Auto plan lane's 400
    const hMp  = HOLD_AUTO_MANPOWER;
    const hEff = l1 ? Number(l1.eff) || 0 : Number(holding?.eff) || 0;
    const hHrs = l1 ? Number(l1.hours) || 10 : Number(holding?.hours) || 0;
    const hMc  = l1 ? Number(l1.machines) || 0 : Number(holding?.machines) || 0;
    const holdRow = (id, name, fl, holdFloor) => ({
        id, name,
        unit, floor : fl, holdFloor,
        manpower : hMp, machines : hMc, eff : hEff, hours : hHrs || undefined,
        availMin : Math.round(hMp * hHrs * 60 * hEff / 100),
        capSet   : !!(l1 || holding),
        capFrom  : l1 ? (l1.name || 'Line 1') : null,     // the line the capacity follows
        holdingRow : true, cls : 'mb-hold-row'
    });
    // One Holding Row per floor, at the start of that floor's lines (a
    // single-floor board keeps the one 'hold' row at the top)
    const floors = [...new Set(sewing.map(l => l.floor))];
    const body = floors.length > 1
        ? floors.flatMap(fl => [
            holdRow(`hold-${fl}`, `Holding Row ${floorLabelOf(unit, fl)}`, fl, fl),
            ...sewing.filter(l => l.floor === fl)
        ])
        : [holdRow('hold', 'Holding Row', floor, null), ...sewing];
    return [
        ...body,
        ...(sewing.length ? [holdRow('hold-bottom', 'Holding Row · Manual', sewing.at(-1).floor, null)] : []),
        {
            id : 'subtot', name : 'Subtotal Row',
            unit, floor : firstLine?.floor || floor,
            manpower : sewing.reduce((a, l) => a + Number(l.manpower || 0), 0),
            machines : sewing.reduce((a, l) => a + Number(l.machines || 0), 0),
            eff : 0, availMin : 0,
            subtotalRow : true, cls : 'mb-subtotal-row'
        },
        ...stages
    ];
}

function fallbackSewingLines(effUnitId, effUnitName) {
    const unit = effUnitName || unitLabel(effUnitId) || 'AQL';
    return LINES.map(l => ({
        id : l.id, dbId : null, name : l.name,
        unit : l.unit || unit, unitId : effUnitId, floor : l.floor,
        manpower : l.manpower, machines : l.machines, eff : l.eff,
        availMin : l.availMin, utilization : 0, lineRow : true
    }));
}

function parseEventNotes(notes) {
    if (!notes) return {};
    try {
        const n = typeof notes === 'string' ? JSON.parse(notes) : notes;
        return n && typeof n === 'object' ? n : {};
    }
    catch { return {}; }
}

function eventParked(notes) {
    return !!parseEventNotes(notes).parked;
}

function eventNotesPayload(raw, onHold, unitId = null) {
    const notes = {
        parked     : !!(onHold || raw.parked),
        // the board (production unit) this bar was saved from — a parked bar
        // has no line, so this is what keeps it on its own unit's board
        unit       : Number(unitId) > 0 ? Number(unitId) : undefined,
        holdFloor  : onHold && raw.holdFloor ? raw.holdFloor : undefined,
        // parked BY HAND (the planner moved it onto the Holding Row): the
        // lower lane of the row; automatic parks sit in the upper lane
        holdManual : onHold && raw.holdManual ? true : undefined,
        // why the Auto plan parked it here (e.g. "Capacity — no line finishes it by delivery − 7")
        holdReason : onHold && raw.holdReason ? String(raw.holdReason) : undefined,
        erpFlag    : raw.erpFlag ? String(raw.erpFlag) : undefined,
        // dbPinned = the pin as loaded from DB; keeps saved positions pinned
        // even when load-time processing has cleared the working flag
        userPinned : !!(raw.userPinned || raw.dbPinned),
        manualGap  : !!raw.manualGap,
        // plan qty (+3%) already applied to this bar's quantity — never twice
        pq3        : true
    };
    if (Number(raw.orderQty) > 0) notes.orderQty = Number(raw.orderQty);
    if (Number(raw.baseQty) > 0)  notes.baseQty  = Number(raw.baseQty);   // ERP qty behind the plan qty
    if (Number(raw.fullOrderQty) > 0) notes.fullOrderQty = Number(raw.fullOrderQty);   // whole order (all colours)
    // Production already cut off the SAVED start — a reload must not cut it again
    const cutMade = Number(raw._cutMade ?? raw.madeBase) || 0;
    notes.madeBase = cutMade;       // explicit, 0 included — no server inference
    // Only the multiplier belongs to the strip. The line owns the profile.
    if (Number(raw.stripEff) > 0 && Number(raw.stripEff) !== 100) notes.stripEff = Number(raw.stripEff);
    if (raw.keepSeparate) notes.keepSeparate = true;
    if (raw.keepSepUser) notes.keepSepUser = true;   // the planner's own "Keep separate" tick
    // a gap-fill piece stays linked to its order (Orders list status) across reloads
    if (raw.gapFill) notes.gapFill = true;
    if (raw.pieceOf != null) notes.pieceOf = raw.pieceOf;
    // a split piece (Auto plan synchronized split / manual split) stays a piece
    // of ITS order across reloads — without this the Orders list lost the link
    // after a reload (a 'proj:GSL-251203-2' piece did not count for GSL-251203)
    if (raw.split && raw.split.of != null) {
        notes.split = { of : raw.split.of, part : Number(raw.split.part) || 1, parts : Number(raw.split.parts) || 1 };
    }
    // An OS order (GSL-…): its identity — OS code, MBM order, both styles,
    // both buyers, qty, delivery — is saved WITH the bar. The mirror row the
    // bar is anchored to is re-keyed by the ERP sync; without the snapshot a
    // reload showed "MBM-0 / (ERP row missing)" in place of the order
    const osSnap = osSnapshotOf(raw);
    if (osSnap) notes.os = osSnap;
    // Manually applied Build up curve (bar context menu) — snapshot the
    // percentages so the bar keeps ITS curve even if the profile is edited
    if (raw.lcManual && Array.isArray(raw.lcManual.pct) && raw.lcManual.pct.length) {
        notes.lcCurve = {
            name   : raw.lcManual.name,
            period : Number(raw.lcManual.period) || raw.lcManual.pct.length,
            pct    : raw.lcManual.pct.map(Number)
        };
    }
    // Multiple strip handling: linked build-up curve relationship (reference
    // bar, mode live/copy, version) must survive a reload
    if (raw.lcLink && raw.lcLink.refId != null) notes.lcLink = raw.lcLink;
    // the order was already in production when the bar was planned: the
    // learning curve entered at this ramp day — a reload must not restart it
    if (Number(raw.lcDone) > 0) notes.lcDone = Number(raw.lcDone);
    // the curve behind its plan (the ramp days' output so far — production
    // cut) and the target each recorded ramp day was planned with: the next
    // production entry is judged against the same targets after a reload
    if (Number(raw.lcLag) > 0) notes.lcLag = Number(raw.lcLag);
    if (Number(raw.lcRun) > 0) notes.lcRun = Number(raw.lcRun);   // days of a MANUAL curve its own production has run
    if (raw.lcT && typeof raw.lcT === 'object' && Object.keys(raw.lcT).length) notes.lcT = raw.lcT;
    // the plan the strip stood on before production touched it (planBase.mjs)
    if (raw.planBase && typeof raw.planBase === 'object' && raw.planBase.days && Object.keys(raw.planBase.days).length) notes.planBase = raw.planBase;
    // SOP-PLN-01 production run (whole days) + milestone snapshot
    if (raw.lc?.base && !raw.lcManual) notes.savedRamp = raw.lc.base.reason === 'product-change';
    else if (typeof raw.savedRamp === 'boolean') notes.savedRamp = raw.savedRamp;
    if (Number(raw.sopDur) > 0) notes.sop = { ...(raw.sop || {}), dur : Number(raw.sopDur) };
    // SMV the planner entered because ERP has none for the style
    if (Number(raw.smvManual) > 0) notes.smvManual = Number(raw.smvManual);
    // Consolidated bar: persist the PO group, otherwise a reload degrades the
    // bar to a single PO while keeping the group quantity (5,090 shown on a
    // 1,344-pc PO)
    if (Array.isArray(raw.idList) && raw.idList.length > 1) {
        notes.idList = raw.idList;
        notes.poList = Array.isArray(raw.poList) ? raw.poList : [];
    }
    return JSON.stringify(notes);
}

function hasClockTime(d) {
    return !!(d && (d.getHours() || d.getMinutes() || d.getSeconds()));
}

function boardSpanFromDb(e) {
    const rawStart = asDate(e.start_date);
    const rawEnd   = asDate(e.end_date);
    const dur      = Number(e.duration) || 1;

    // RULE (planner, 2026-11-17): a saved bar is shown EXACTLY where the DB
    // holds it — no clamp into the work window, no off-day snap, no end
    // re-fit. (clampIntoWorkWindow moved every bar saved on a day the global
    // calendar calls off — Friday 20/11 on the AQL board — to the next
    // working day's 08:00 with a re-cut end: the screen stacked them, the DB
    // kept Friday, and every later Save fought the difference.) Only a row
    // without dates (never saved properly) gets a placeholder span.
    const start = rawStart || startOfWorkDay(nextWorkingDay(new Date()));
    const end   = rawEnd && rawEnd > start ? rawEnd : endOfWork(start, dur);

    // The duration the board moves this bar with must reproduce the SAVED
    // span (working minutes of the calendar), not the DB's elapsed-day
    // figure — otherwise every move re-sizes the bar
    const spanUnits = workingMinutesBetween(start, end) / WORK_MIN_PER_DAY;
    return { start, end, dur : spanUnits > 0 ? Math.round(spanUnits * 1000) / 1000 : dur, pinned : true,
        // the DB's own span, kept on the event for the load self-check
        dbStart : rawStart ? rawStart.getTime() : null, dbEnd : rawEnd ? rawEnd.getTime() : null };
}

function orderRowId(planningOrderId) {
    return planningOrderId ? `dbo-${planningOrderId}` : null;
}

function buildEventRaw(e, effUnitId, qty, orderQty, smv, dur, start, end, ship, status) {
    // Projection events persist with event_code 'ev-proj:<order_code>' —
    // recover their stable identity so auto-plan re-runs recognise them on
    // the board instead of planning a duplicate block. A LEGACY projection
    // row that still carries a planning_order_id (2627G-S138, 2026-11-23: the
    // bar loaded as a confirm bar of its first PO, 115 pcs, while the other
    // 16 POs became a separate confirm group — one order on two rows) is a
    // projection all the same: the PO link is ignored here and the server
    // clears it at start-up.
    const isProj  = String(e.event_code || '').startsWith('ev-proj:');
    const orderId = isProj ? null : (e.planning_order_id || null);
    const projId  = isProj ? String(e.event_code).slice(3) : null;
    // A single-PO confirm bar can never carry MORE than its PO's quantity —
    // clamp stale group quantities left over from before groups were persisted
    // (split strips keep their smaller planned quantity untouched)
    const noteGroup = parseEventNotes(e.notes);
    // an order figure read from saved notes / mirrored rows, held to the ERP order quantity when the server sent it
    const capNow = v => (v != null && Number(e.order_qty_now) > 0 ? Math.min(Number(v), Number(e.order_qty_now)) : v);
    // Plan qty (+3%): bars saved before the rule carry the ERP qty — apply it
    // once on load; bars saved with the rule (notes.pq3) already hold it
    let baseQty = Number(noteGroup.baseQty) > 0 ? Number(noteGroup.baseQty) : null;
    if (!noteGroup.pq3) { baseQty = qty; qty = planQtyOf(qty); }
    if (Number(noteGroup.orderQty) > 0) orderQty = Number(noteGroup.orderQty);
    // A colour piece of a replaced projection inherited the projection's
    // whole-order base qty — its own base is its colour group's ERP qty
    if (orderId && baseQty > 0 && orderQty > 0 && baseQty > orderQty) baseQty = orderQty;
    // …but only where the ORDER's quantity is not known. With it (server:
    // order_qty_now) a strip is held to its ORDER, not to its anchor row
    // (planner, 2026-12-28, 26SUJCP022: an 11,010-pc order shared out over two
    // lines as 5,671 + 5,669 — the second strip stands on a 3,466-pc PO row,
    // so every load cut it to 3,570 while its saved dates still spanned 5,669:
    // two days at the end of the strip showed 0 planned pieces, and moving the
    // strip "fixed" it). A strip that holds more than its own rows while the
    // order adds up is the planner's distribution; an order that is OVER its
    // quantity is the duplicate check's to cut (dedupeConfirmBars — it re-sizes
    // the strip it cuts and the change is saved).
    if (orderId && !(noteGroup.idList && noteGroup.idList.length > 1) && Number(e.order_quantity) > 0) {
        qty = Math.min(qty, planQtyOf(Number(e.order_qty_now) > 0 ? Math.max(Number(e.order_quantity), Number(e.order_qty_now)) : e.order_quantity));
    }
    // Projection events have no planning_orders join — recover the buyer from
    // the saved event name ("Buyer | 26XXXX"), otherwise the blank-buyer
    // cleanup would strip every saved projection bar right after load
    const projBuyer = projId && e.event_name && String(e.event_name).includes('|')
        ? String(e.event_name).split('|')[0].trim() : '';
    // An OS order's saved identity (notes.os, see eventNotesPayload): the bar
    // keeps its code / style / buyer / dates when its mirror row is gone, and
    // the label helpers read the MBM order + ERP style from it. A bar saved
    // before the snapshot still names its order in the event name ("GREAT
    // SYNERGY LTD. | GSL-251203").
    const osSnap = noteGroup.os && noteGroup.os.code ? noteGroup.os : null;
    const nameCode = !orderId && !projId && String(e.event_name || '').includes('|')
        ? String(e.event_name).split('|').pop().trim().split(/\s+/)[0] : '';
    // the row is gone when the join brought nothing (a dangling
    // planning_order_id still counts as "has an id" — the row behind it does not)
    const rowGone = !projId && !e.order_code && !e.po_number && !e.shipment_date;
    if (rowGone && osSnap) {
        if (!e.style_no) e.style_no = osSnap.style || '';
        if (!e.po_number && osSnap.po) e.po_number = osSnap.po;
        if (!e.color && osSnap.color) e.color = osSnap.color;
        if (!ship && (osSnap.ship || osSnap.odd)) ship = asDate(osSnap.ship || osSnap.odd);
        if (!e.pcd && osSnap.pcd) e.pcd = osSnap.pcd;
        if (!e.product_category && osSnap.ptype) e.product_category = osSnap.ptype;
    }
    // the server's ERP labels may lack this code (ERP unreachable, row gone):
    // the snapshot fills the twin so the bar label and tooltip stay the same
    if (osSnap && osSnap.mbm && !erpOrderInfo[osSnap.code]?.twin) {
        mergeErpInfo({ erpByOrder : { [osSnap.code] : { twin : osSnap.mbm, twinBuyer : osSnap.mbmBuyer || null, twinStyle : osSnap.erpStyle || null,
            os : { code : osSnap.code, unit : osSnap.unit, style : osSnap.style, buyer : osSnap.buyer, qty : osSnap.qty, odd : osSnap.odd, pcd : osSnap.pcd, ptype : osSnap.ptype } } } });
    }
    const rawOut = {
        erpFields : e.erp_fields || [],
        savedRamp : typeof noteGroup.savedRamp === 'boolean' ? noteGroup.savedRamp : undefined,
        os       : osSnap || undefined,
        // floor whose Holding Row the bar was parked on
        holdFloor : noteGroup.holdFloor || null,
        // parked by hand → the Holding Row's lower lane
        holdManual : !!noteGroup.holdManual,
        // whole-order quantity of a colour piece (all colour groups together)
        // …never more than the ERP order holds now (orderCeiling.mjs: rows of
        // deleted POs made the saved figure 13,508 for an order of 6,754)
        fullOrderQty : capNow(Number(noteGroup.fullOrderQty) > 0 ? Number(noteGroup.fullOrderQty)
            : (orderId && Number(e.order_total_qty) > 0 ? Number(e.order_total_qty) : undefined)),
        id       : projId || orderRowId(orderId),
        buyer    : e.buyer_name || projBuyer || (projId ? 'Projection' : ''),
        style    : e.style_no || '',
        po       : e.po_number || '',
        // split strips carry a numeric suffix (proj:26XXX-2) — the order code
        // itself never does, so strip it back off
        mbmOrder : e.order_code || (projId ? projId.slice(5).replace(/-\d{1,2}$/, '') : ((osSnap && osSnap.code) || nameCode || '')),
        eventCode : e.event_code || null,
        // a strip a confirm order took over in place keeps its 'ev-proj:' code;
        // the PO row its saved row stands for (never saved from here — the
        // board uses it to see that the swap is already in the DB)
        swapAnchor : projId && e.planning_order_id ? Number(e.planning_order_id) : undefined,
        productType : productTypeFor(e.po_number, e.product_category),
        qty, orderQty : orderQty || qty, baseQty : baseQty || undefined, pq3 : true, smv,
        // production already cut off the saved start: explicit (saved by this
        // version) or inferred by the server for bars saved before it
        madeBase : noteGroup.madeBase != null ? (Number(noteGroup.madeBase) || 0)
            : (Number(e.made_at_save) > 0 ? Number(e.made_at_save) : undefined),
        smvMissing : !(Number(e.smv) > 0) && !(Number(noteGroup.smvManual) > 0),
        smvManual  : Number(noteGroup.smvManual) > 0 ? Number(noteGroup.smvManual) : undefined,
        reqMin   : Math.round(qty * smv),
        dur, start, end,
        pcd      : asDate(e.pcd) || (ship ? addCalDays(ship, -30) : null),
        ship,
        matReady : asDate(e.material_ready_date),
        progress : Number(e.percent_done) || 0,
        status,
        // Sewing that runs past the shipment date is a late plan (yellow strip)
        latePlan : isLateVsTarget(end, ship),
        userPinned : !!parseEventNotes(e.notes).userPinned,
        // Shadow copy of the DB pin: load-time processing (auto-plan,
        // reconciliation, repack) must never unpin a SAVED bar, whatever
        // happens to userPinned along the way. Only a deliberate board
        // compact clears this.
        // Every bar loaded from the DB is a SAVED plan: it is fixed until the
        // user moves it — no load-time repack, formula re-size or auto-plan
        // may touch it (a bar is only re-calculated while it is being placed)
        dbPinned   : !!e.start_date,
        manualGap  : !!parseEventNotes(e.notes).manualGap,
        // Saved efficiency edits (Strip/Order properties dialog) come back so
        // the duration formula reproduces the edited bar after reload
        stripEff     : Number(noteGroup.stripEff) > 0 ? Number(noteGroup.stripEff) : 100,
        keepSeparate : !!noteGroup.keepSeparate,
        keepSepUser  : !!noteGroup.keepSepUser,
        gapFill      : !!noteGroup.gapFill,
        pieceOf      : noteGroup.pieceOf ?? undefined,
        split        : noteGroup.split && noteGroup.split.of != null ? noteGroup.split : undefined,
        lcManual     : noteGroup.lcCurve && Array.isArray(noteGroup.lcCurve.pct) && noteGroup.lcCurve.pct.length
            ? noteGroup.lcCurve : undefined,
        lcLink       : noteGroup.lcLink && noteGroup.lcLink.refId != null ? noteGroup.lcLink : undefined,
        // SOP-PLN-01 planned bar: its whole-day production run survives a
        // reload (applyLineFormulaDuration keeps raw.sopDur over the formula)
        sopDur       : Number(noteGroup.sop?.dur) > 0 ? Number(noteGroup.sop.dur) : undefined,
        sop          : noteGroup.sop && typeof noteGroup.sop === 'object' ? noteGroup.sop : undefined,
        // the Auto plan's reason for parking the bar on the Holding Row
        holdReason   : noteGroup.holdReason ? String(noteGroup.holdReason) : undefined,
        // the ERP sync's finding about this bar (order dropped / unknown / row
        // gone / other unit) — shown on the bar, never acted on by the sync
        erpFlag      : e.off_board ? String(e.off_board) : noteGroup.erpFlag ? String(noteGroup.erpFlag) : undefined,
        // a strip of an order produced on no board and in no Orders list
        // (server barUnit.mjs): the board takes it off when it is opened
        offBoard     : !!e.off_board,
        dbId     : orderId,
        // the whole order's quantity in planning_orders NOW (every confirm PO
        // of the order code) — the saved fullOrderQty above is what it was
        // when the bar was planned; the duplicate check takes the larger
        orderTotalQty : capNow(orderId && Number(e.order_total_qty) > 0 ? Number(e.order_total_qty) : undefined),
        // the ERP order quantity NOW — the Orders list's Order Qty; the order's
        // strips never hold more (server orderCeiling.mjs). rowsDead: the
        // strip stands only on rows whose PO left the ERP (it gives first);
        // orderElse: plan pieces of the order on living strips of other boards
        erpOutput : e.erp_output == null ? undefined : Number(e.erp_output),
        unitAllocation : e.unit_allocation || undefined,
        orderQtyNow : Number(e.order_qty_now) > 0 ? Number(e.order_qty_now) : undefined,
        rowsDead    : !!e.rows_dead,
        orderElse   : Number(e.order_else) > 0 ? Number(e.order_else) : undefined,
        // ERP pieces of this MBM order that its GSL order's strips carry
        // (server osTwin.mjs) — the MBM strips may not hold them as well
        osTakenOrder : orderId && Number(e.os_taken_order) > 0 ? Number(e.os_taken_order) : undefined,
        // what the Orders list holds of this order (0 = nothing) and the part
        // of it on GSL strips — the board never holds more (listCeiling.mjs)
        listQty : e.list_qty != null ? Number(e.list_qty) : undefined,
        listGsl : e.list_qty != null ? Number(e.list_gsl) || 0 : undefined,
        // the bar still holds rows of a GSL order deleted in the OS system
        osDead  : !!e.os_dead,
        // what the bar's PO rows hold NOW (ERP qty; every piece of a split
        // order carries the same figure) and the plan qty of its pieces that
        // left the board finished — the re-plan restores the difference
        groupQty  : orderId && Number(e.group_qty) > 0 ? Number(e.group_qty) : undefined,
        // …and those PO rows one by one when they hold SEVERAL delivery dates
        // ({ id, po, qty, sewn, remaining, ship }): Auto plan plans the bar
        // again as its confirm order rows (order + colour + delivery date)
        poRows    : orderId && Array.isArray(e.group_rows) && e.group_rows.length ? e.group_rows : undefined,
        // every PO row of the bar with its ERP quantity ({ id, qty }) — the
        // duplicate check (one PO row on two bars, dedupeConfirmBars)
        rowQty    : orderId && Array.isArray(e.group_row_qty) && e.group_row_qty.length ? e.group_row_qty : undefined,
        groupDone : orderId ? (Number(e.group_done) || 0) : undefined,
        // plan qty of this order row standing on another unit's board (the
        // order moved unit, a sewn strip stayed): never planned again here
        groupOtherBoard : orderId && Number(e.group_other_board) > 0 ? Number(e.group_other_board) : undefined,
        // actual sewing output of those PO rows (ERP daily_productions) and
        // the POs whose output could not be reconciled (no new allocation)
        groupSewn  : orderId ? (Number(e.group_sewn) || 0) : undefined,
        groupSewnDays : orderId ? (Number(e.group_sewn_days) || 0) : undefined,
        // ramp days the order had already consumed when this bar was planned
        // for its remaining quantity (the curve continues after them)
        // a projection bar: what its order holds in the ERP NOW (the bar keeps
        // the quantity it was planned with — the board compares the two and
        // re-plans a changed order, see applyErpQtyUpdates)
        erpQty     : projId && Number(e.order_quantity) > 0 ? Number(e.order_quantity) : undefined,
        lcDone     : Number(noteGroup.lcDone) > 0 ? Number(noteGroup.lcDone) : undefined,
        lcLag      : Number(noteGroup.lcLag) > 0 ? Number(noteGroup.lcLag) : undefined,
        lcRun      : Number(noteGroup.lcRun) > 0 ? Number(noteGroup.lcRun) : undefined,
        lcT        : noteGroup.lcT && typeof noteGroup.lcT === 'object' ? { ...noteGroup.lcT } : undefined,
        planBase   : noteGroup.planBase && typeof noteGroup.planBase === 'object' && noteGroup.planBase.days ? { ...noteGroup.planBase, days : { ...noteGroup.planBase.days } } : undefined,
        groupIssue : orderId && e.group_issue ? String(e.group_issue) : undefined,
        // a projection bar whose order has confirm PO rows by now: their count,
        // quantity and actual ERP sewing output (server: attachProjectionTotals)
        // — confirm rows = the projection is replaced; sewn in full = the order
        // is done and the bar is obsolete
        linkedPoCount : projId ? (Number(e.proj_confirm_rows) || 0) : undefined,
        confirmQty    : projId ? (Number(e.proj_confirm_qty) || 0) : undefined,
        confirmSewn   : projId ? (Number(e.proj_sewn) || 0) : undefined,
        color     : e.color || '',
        orderType : projId ? 'projection' : (e.order_code || osSnap || nameCode ? 'confirm' : undefined),
        // Consolidated bars restore their full PO group from the saved notes
        poList   : noteGroup.poList?.length ? noteGroup.poList : (e.po_number ? [e.po_number] : []),
        idList   : noteGroup.idList?.length ? noteGroup.idList : (orderId ? [orderId] : []),
        poCount  : noteGroup.poList?.length || 1,
        unitId   : e.order_unit_id != null ? Number(e.order_unit_id) : effUnitId,
        unitName : unitLabel(e.order_unit_id ?? effUnitId),
        risk     : { score : 0, level : 'low', label : 'On track', reasons : [] }
    };
    return rawOut;
}

function fallbackStageLines(effUnitId, effUnitName) {
    const unit = effUnitName || unitLabel(effUnitId) || 'AQL';
    return STAGE_RESOURCES.map(s => ({
        id : s.id, dbId : null, name : s.name,
        unit : s.unit || unit, unitId : effUnitId, floor : s.floor,
        stageRow : true, cls : 'mb-stage-row'
    }));
}

async function get(path, timeoutMs = 4000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await apiFetch(`${API_BASE}${path}`, { signal : ctrl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    }
    finally {
        clearTimeout(t);
    }
}

// ---------------------------------------------------------------------------
// Daily production updates (day_production_update_plan table)
// ---------------------------------------------------------------------------
export async function loadProdUpdatesDb() {
    // a What-if copy on screen reads the production figures frozen with it
    const wiQ = whatIfView.id ? `?whatif=${whatIfView.id}&by=${encodeURIComponent(whatIfView.by || '')}` : '';
    // the whole production table (every unit, every date): well over the
    // default 4 s on the WAN — a timeout here showed every line at 0
    const data = await get(`/production-updates${wiQ}`, 30000);
    if (!data.success) throw new Error(data.error || 'load failed');
    return data.rows || [];
}

// Bars running on `date` on the lines of the given units, from the SAVED plan
// (the boards the planner may write but has not open) — day plan estimated
// ERP sewing output vs the MbmPlan production table for one date, per unit and
// per line (Daily production update dialog — "ERP = MbmPlan" check)
export async function loadProdReconcile(date) {
    const data = await get(`/production-reconcile?date=${encodeURIComponent(date)}`, 30000);
    if (!data.success) throw new Error(data.error || 'reconcile failed');
    return data.rows || [];
}
// The ERP's own sewing output for the reports (date × PO × line, any period,
// nothing written): by order / PO and / or style, or a date range
export async function loadProdHistoryDb({ order = '', style = '', from = '', to = '', prior = false } = {}) {
    const q = new URLSearchParams();
    if (order) q.set('order', order);
    if (style) q.set('style', style);
    if (from)  q.set('from', from);
    if (to)    q.set('to', to);
    if (prior) q.set('prior', '1');   // + one row per PO × line of everything made before `from`
    const data = await get(`/production-history?${q.toString()}`, 60000);
    if (!data.success) throw new Error(data.error || 'production history failed');
    return data.rows || [];
}
// Pull the ERP's sewing output of a date range into the production table now
export async function runProdSync(from, to) {
    const res = await apiFetch(`${API_BASE}/production-sync`, {
        method : 'POST', headers : { 'Content-Type' : 'application/json' },
        body : JSON.stringify({ from, to })
    });
    const j = await res.json();
    if (!j.success) throw new Error(j.error || 'sync failed');
    return j;
}
export async function loadProdDayBars(date, unitIds) {
    const ids = (unitIds || []).map(Number).filter(u => u > 0);
    if (!ids.length) return [];
    const data = await get(`/production-day-bars?date=${encodeURIComponent(date)}&units=${ids.join(',')}`, 30000);
    if (!data.success) throw new Error(data.error || 'load failed');
    return data.rows || [];
}

// Bars the server's board hygiene would retire on its next ERP sync (order
// marked complete, dropped in ERP, unknown, row gone, moved to another unit)
// — read only; Auto plan takes them off the board BEFORE it plans, so no
// piece is ever cut from an order the server is about to retire
export async function fetchBoardHygiene() {
    const res = await apiFetch(`${API_BASE}/board-hygiene`);
    const data = await res.json();
    if (!data?.success) throw new Error(data?.error || 'board hygiene failed');
    return Array.isArray(data.hidden) ? data.hidden : [];
}

export async function saveProdUpdatesDb(rows) {
    const res = await apiFetch(`${API_BASE}/production-updates`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ rows })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'save failed');
    return data;
}

// ---------------------------------------------------------------------------
// efficiency_profile / learning_curve tables - data collected
// from the running board (see App.vue syncMasterData)
// ---------------------------------------------------------------------------
async function postRows(path, rows) {
    const res = await apiFetch(`${API_BASE}${path}`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ rows })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'save failed');
    return data;
}

// Order-status reconciliation (Tools menu, Planning Manager): preview the
// planned rows no live bar stands for, then apply — the server returns them
// to Unplanned and parks their remaining quantity on the Holding Row
export async function orderStatusOrphansDb() {
    const data = await get('/order-status/orphans', 60000);
    if (!data.success) throw new Error(data.error || 'preview failed');
    return data;
}
export async function reconcileOrderStatusDb(by) {
    const res = await apiFetch(`${API_BASE}/order-status/reconcile`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ by })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'reconcile failed');
    return data;
}

export const saveEffProfilesDb     = rows => postRows('/efficiency-profiles', rows);
// Plan allocation (Available Order report): the server lays the posted
// available orders on every unit's lines by the board's rules and answers
// the day-wise pieces per order — nothing is written
// opts.ignoreBoard = true: the saved bars are not looked at — the available
// orders alone against the lines' whole capacity
export async function loadPlanAllocation(orders, opts = {}) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 90000);
    try {
        const res = await apiFetch(`${API_BASE}/plan-allocation`, {
            method  : 'POST',
            headers : { 'Content-Type' : 'application/json' },
            body    : JSON.stringify({ orders, ...opts }),
            signal  : ctl.signal
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'simulation failed');
        return data;
    }
    finally { clearTimeout(timer); }
}
// Line / product-type efficiency rows as saved in the DB (efficiency_profile)
// All units' sewing lines, as board line objects (id l6 / m3 / c17 like the board)
// { all : true } → the switched-off lines too (active : false)
export async function loadAllLinesDb({ all = false } = {}) {
    const j = await get(all ? '/lines?all=1' : '/lines', 8000);
    if (!j.success) throw new Error(j.error || 'load failed');
    return (j.rows || []).map(r => {
        const lm = /^([LMC])(\d+)$/.exec(String(r.resource_code || ''));
        return {
            id : CODE_TO_ID[r.resource_code] || (lm ? `${lm[1].toLowerCase()}${Number(lm[2])}` : `r${r.id}`),
            dbId : r.id, name : r.resource_name, unit : r.unit_name, unitId : r.unit_id,
            floor : `F${r.floor_id}`, manpower : r.manpower, machines : r.machine_count,
            eff : Number(r.default_efficiency), hours : Number(r.working_hours_per_day) || 10,
            active : r.active !== false && Number(r.active ?? 1) !== 0
        };
    });
}
// Switch a line on / off (planning_resources.active) — server checks the
// permission and refuses while the line still holds planned bars
export async function setLineActiveDb(resourceId, active, by) {
    const res = await apiFetch(`${API_BASE}/resources/active`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ resourceId, active : !!active, by })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'save failed');
    return data;
}
export async function loadEffProfilesDb() {
    const j = await get('/efficiency-profiles', 8000);
    if (!j.success) throw new Error(j.error || 'load failed');
    return j.rows || [];
}
export const saveLearningCurvesDb  = rows => postRows('/learning-curves', rows);
// Build up curves as saved in the DB (learning_curve): one row per curve day
export async function loadLearningCurvesDb() {
    const j = await get('/learning-curves', 8000);
    if (!j.success) throw new Error(j.error || 'load failed');
    return j.rows || [];
}

// Board snapshots (daily 23:30 auto backup + manual) and compare with the live plan
export async function loadBoardSnapshots(unitId) {
    const j = await get(`/board-snapshots${unitId ? `?unit=${unitId}` : ''}`, 8000);
    if (!j.success) throw new Error(j.error || 'load failed');
    return j.rows || [];
}
export async function createBoardSnapshot(unitId, by) {
    const res = await apiFetch(`${API_BASE}/board-snapshots`, {
        method : 'POST', headers : { 'Content-Type' : 'application/json' },
        body : JSON.stringify({ unit : unitId, by })
    });
    const j = await res.json();
    if (!j.success) throw new Error(j.error || 'backup failed');
    return j;
}
// Restore the board to a backup (server checks the permission and takes a
// 'pre-restore' backup of the current plan first)
export async function restoreBoardSnapshot(id, by) {
    // a big board takes a while; the server restores in one transaction, so a
    // dropped connection (proxy timeout) does not mean the restore failed
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10 * 60 * 1000);
    let res;
    try {
        res = await apiFetch(`${API_BASE}/board-snapshots/${id}/restore`, {
            method : 'POST', headers : { 'Content-Type' : 'application/json' },
            body : JSON.stringify({ by }), signal : ctl.signal
        });
    }
    catch (e) {
        throw new Error(`the connection dropped while the server was restoring (${e.name === 'AbortError' ? 'no answer in 10 minutes' : e.message}) — the restore runs as one transaction on the server: reload the board in a minute and check Board backup & compare before trying again`);
    }
    finally { clearTimeout(timer); }
    if (res.status === 502 || res.status === 504) throw new Error(`the proxy stopped waiting (HTTP ${res.status}) while the server was restoring — reload the board in a minute and check Board backup & compare before trying again`);
    const j = await res.json();
    if (!j.success) throw new Error(j.error || 'restore failed');
    return j;
}
// What-if? databases (Tools): the planner's own named copies of the plan
async function whatIfCall(path, method, body) {
    const res = await apiFetch(`${API_BASE}/whatif${path}`, {
        method, headers : { 'Content-Type' : 'application/json' },
        body : body ? JSON.stringify(body) : undefined
    });
    const j = await res.json().catch(() => ({}));
    if (!j.success) throw new Error(j.error || `${method} failed`);
    return j;
}
export async function loadWhatIfDb(by) {
    const j = await get(`/whatif?by=${encodeURIComponent(by || '')}`, 10000);
    if (!j.success) throw new Error(j.error || 'load failed');
    return j;
}
export const createWhatIfDb  = (by, name, expiresAfter, unit) => whatIfCall('', 'POST', { by, name, expiresAfter, unit });
export const renameWhatIfDb  = (id, by, name, expiresAfter) => whatIfCall(`/${id}`, 'PUT', { by, name, expiresAfter });
export const deleteWhatIfDb  = (id, by) => whatIfCall(`/${id}`, 'DELETE', { by });
// ---------------------------------------------------------------------------
// High Level Planning Board (standalone simulation — hl_* tables only)
// ---------------------------------------------------------------------------
async function hlCall(path, method = 'GET', body, signal) {
    const res = await apiFetch(`${API_BASE}/hl${path}`, {
        method, headers : { 'Content-Type' : 'application/json' },
        body : body ? JSON.stringify(body) : undefined, signal
    });
    const j = await res.json().catch(() => ({}));
    if (!j.success) { const e = new Error(j.error || `${method} failed`); e.conflict = !!j.conflict; e.version = j.version; throw e; }
    return j;
}
export const hlListScenarios  = by => hlCall(`/scenarios?by=${encodeURIComponent(by || '')}`);
export const hlCreateScenario = (by, name, { fromId = null, bundle = null } = {}) => hlCall('/scenarios', 'POST', { by, name, fromId, bundle });
export const hlLoadScenario   = (id, by) => hlCall(`/scenarios/${encodeURIComponent(id)}?by=${encodeURIComponent(by || '')}`);
export const hlSaveScenario   = (id, by, scenario) => hlCall(`/scenarios/${encodeURIComponent(id)}`, 'PUT', { by, scenario });
export const hlRenameScenario = (id, by, name) => hlCall(`/scenarios/${encodeURIComponent(id)}/rename`, 'PUT', { by, name });
export const hlDeleteScenario = (id, by) => hlCall(`/scenarios/${encodeURIComponent(id)}`, 'DELETE', { by });
export const hlErpSmv         = by => hlCall(`/erp-smv?by=${encodeURIComponent(by || '')}`);
export const hlErpSmvOrders   = (by, unitId, product) => hlCall(`/erp-smv-orders?by=${encodeURIComponent(by || '')}&unit=${encodeURIComponent(unitId)}&product=${encodeURIComponent(product)}`);
export const hlErpMonthly     = by => hlCall(`/erp-monthly?by=${encodeURIComponent(by || '')}`);
export const hlErpMonthOrders = (by, unitId, month) => hlCall(`/erp-month-orders?by=${encodeURIComponent(by || '')}&unit=${encodeURIComponent(unitId)}&month=${encodeURIComponent(month)}`);
export const hlErpLoad        = (by, from) => hlCall(`/erp-load?by=${encodeURIComponent(by || '')}${from ? `&from=${from}` : ''}`);
export const hlErpOrders      = by => hlCall(`/erp-orders?by=${encodeURIComponent(by || '')}`);
export const hlAutoBalance    = (by, scenario, options, signal) => hlCall('/auto-balance', 'POST', { by, scenario, options }, signal);
export const hlReference      = (from, to, by) => hlCall(`/reference?from=${from || ''}${to ? `&to=${to}` : ''}&by=${encodeURIComponent(by || '')}`);

// the board opens on a What-if copy (read only) while this is set
export const whatIfView = { id : null, by : null };
// Every request to the planning API goes through here: while a What-if copy
// is on screen NOTHING may be written to the live plan — any POST / PUT /
// DELETE except sign-in, sessions, the What-if list itself, the board lock
// and the High Level board is refused before it leaves the browser
const WI_ALLOW = /^\/(auth|session|sessions|users|whatif|hl|board-lock|tooltip-bulk|erp-order-info)(\/|\?|$)/;
function apiFetch(url, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase();
    const u = String(url);
    if (whatIfView.id && method !== 'GET' && u.startsWith(API_BASE) && !WI_ALLOW.test(u.slice(API_BASE.length))) {
        return Promise.reject(new Error('What-if view only — nothing is written to the live plan (open the normal plan to change it)'));
    }
    return fetch(url, opts);
}

export async function compareBoardSnapshot(id, unitId) {
    const j = await get(`/board-snapshots/${id}/compare${unitId ? `?unit=${unitId}` : ''}`, 15000);
    if (!j.success) throw new Error(j.error || 'compare failed');
    return j;
}

// ---------------------------------------------------------------------------
// Authentication — planning_users table (scrypt hashes verified server-side)
// ---------------------------------------------------------------------------
export async function authLogin(username, password) {
    // Login happens BEFORE any board load, so the cached endpoint may be
    // stale (e.g. cached while the API was restarting). Probe and repair the
    // base first — otherwise the POST lands on the web server, which answers
    // with an empty/HTML 404 and json() explodes.
    await resolveApiBase().catch(() => {});
    const res = await apiFetch(`${API_BASE}/auth/login`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ username, password })
    });
    let data;
    try {
        data = await res.json();
    }
    catch {
        // Non-JSON answer = wrong endpoint or API down; drop the bad cache
        localStorage.removeItem('planningApiBase');
        throw new Error('Server unreachable — API চালু আছে কিনা দেখুন, তারপর আবার চেষ্টা করুন');
    }
    if (!data.success) throw new Error(data.error || 'Login failed');
    return data.user; // { id, username, name, role, boards }
}

export async function loadUsersDb() {
    // Runs at app start (login chips) — repair a stale endpoint cache first
    await resolveApiBase().catch(() => {});
    const res = await apiFetch(`${API_BASE}/users`);
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'load failed');
    return data.users || [];
}

// Upsert users; entries carrying a `password` field rotate that user's hash
export async function saveUsersDb(users) {
    const res = await apiFetch(`${API_BASE}/users`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ users })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'save failed');
    return data.users || [];
}

// ---------------------------------------------------------------------------
// Board edit lock — one editor per board; later users get read-only
// ---------------------------------------------------------------------------
export async function acquireBoardLock(unitId, username, name) {
    const res = await apiFetch(`${API_BASE}/board-lock/acquire`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ unitId, username, name })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'lock failed');
    return data; // { ok, holder }
}

export function releaseBoardLock(unitId, username) {
    // sendBeacon survives tab close. The payload goes as text/plain — a
    // CORS-simple request needing no preflight; a JSON content-type beacon
    // silently FAILS cross-origin (beacons cannot preflight) even though
    // sendBeacon returns true, leaving a ghost lock for the TTL.
    const payload = JSON.stringify({ unitId, username });
    try {
        if (navigator.sendBeacon
            && navigator.sendBeacon(`${API_BASE}/board-lock/release`, payload)) {
            return Promise.resolve();
        }
    }
    catch { /* fall through */ }
    return apiFetch(`${API_BASE}/board-lock/release`, {
        method : 'POST', headers : { 'Content-Type' : 'application/json' },
        body : payload, keepalive : true
    }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Login sessions — presence heartbeat + Tools → Login status (admin kill)
// ---------------------------------------------------------------------------
export async function sessionHeartbeat(payload) {
    const res = await apiFetch(`${API_BASE}/session/heartbeat`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify(payload)
    });
    return res.json(); // { ok, killed }
}

export function endSession(sid) {
    // Same beacon rules as releaseBoardLock: text/plain = CORS-simple
    const payload = JSON.stringify({ sid });
    try {
        if (navigator.sendBeacon
            && navigator.sendBeacon(`${API_BASE}/session/end`, payload)) {
            return Promise.resolve();
        }
    }
    catch { /* fall through */ }
    return apiFetch(`${API_BASE}/session/end`, {
        method : 'POST', headers : { 'Content-Type' : 'application/json' },
        body : payload, keepalive : true
    }).catch(() => {});
}

export async function loadSessions() {
    const res = await apiFetch(`${API_BASE}/sessions`);
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'load failed');
    return data; // { sessions, now }
}

export async function killSession(sid) {
    const res = await apiFetch(`${API_BASE}/session/kill`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ sid })
    });
    const data = await res.json();
    if (!data.success || data.ok === false) throw new Error(data.error || 'kill failed');
    return data;
}

// Multiple strip handling: audit trail for link / unlink / sync actions —
// fire-and-forget, the board must never block on it
export function linkAudit(entries) {
    if (!entries?.length) return Promise.resolve();
    return apiFetch(`${API_BASE}/link-audit`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ entries })
    }).catch(() => {});
}

// Mark orders complete — flags them completed server-side; the caller removes
// their bars from the board and syncs the removals
export async function completeOrdersDb(orderCodes) {
    const res = await apiFetch(`${API_BASE}/orders/complete`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ orderCodes })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'complete failed');
    return data;
}

// Re-open completed orders (back to projection / confirm stage, unplanned)
// Date-specific working-hour overrides shared through the DB
export async function loadCalendarOverridesDb(calId = 1) {
    const data = await get(`/calendars/${calId}/overrides`, 6000);
    if (!data.success) throw new Error(data.error || 'load failed');
    return data.overrides || {};
}
// Unit overrides + per-line overrides ({ resourceDbId : { date : hours } })
export async function loadCalendarOverridesFullDb(calId = 1) {
    const data = await get(`/calendars/${calId}/overrides`, 6000);
    if (!data.success) throw new Error(data.error || 'load failed');
    return { overrides : data.overrides || {}, lineOverrides : data.lineOverrides || {} };
}
// lineOverrides omitted = the DB keeps its line rows untouched
export async function saveCalendarOverridesDb(overrides, calId = 1, lineOverrides = undefined) {
    const res = await apiFetch(`${API_BASE}/calendars/${calId}/overrides`, {
        method  : 'PUT',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify(lineOverrides ? { overrides, lineOverrides } : { overrides })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'save failed');
    return data;
}

export async function reopenOrdersDb(orderCodes, by) {
    const res = await apiFetch(`${API_BASE}/orders/reopen`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ orderCodes, by })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'reopen failed');
    return data;
}

// Persist line efficiency (profile _Default) to planning_resources
// Holding Row capacity (manpower / efficiency / hours) → hidden HOLD-<unit> row
export async function saveHoldingCapacityDb(unitId, { manpower, eff, hours }) {
    const res = await apiFetch(`${API_BASE}/resources/holding`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ unitId, manpower, eff, hours })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'save failed');
    return data;
}

export async function saveLineEfficiencyDb(updates) {
    const res = await apiFetch(`${API_BASE}/resources/efficiency`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ updates })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'save failed');
    return data;
}

// Fresh unplanned orders straight from the planning_orders table - used to
// keep the Orders window in sync with the DB (imported ERP orders included)
function mapUnplannedRow(o) {
    const ship = asDate(o.shipment_date);
    let suitable = [];
    try {
        const raw = typeof o.suitable_lines === 'string'
            ? JSON.parse(o.suitable_lines)
            : o.suitable_lines || [];
        suitable = raw.map(code => CODE_TO_ID[code] || code);
    }
    catch { /* bad JSON */ }

    // Consolidated bar: multiple POs with same order_code + color
    const poList   = Array.isArray(o.po_list)    ? o.po_list    : (o.po_list ? [o.po_number] : [o.po_number]);
    const idList   = Array.isArray(o.id_list)    ? o.id_list.map(Number) : [Number(o.id)];
    const poCount  = Number(o.po_count) || 1;
    const poDetails = Array.isArray(o.po_details) ? o.po_details : [];
    // Composite key used by board deduplication: order_code:color
    const ck = (o.order_code && o.color) ? `ck:${o.order_code}:${o.color}` : null;

    return {
        id       : ck ? ck : `dbo-${o.id}`,
        dbId     : o.id,
        buyer    : o.buyer_name,
        style    : o.style_no,
        po       : o.po_number,       // representative PO (earliest ship)
        poList,                        // all PO numbers in this color group
        idList,                        // all planning_orders.id values in group
        poCount,
        poDetails,                         // per-PO breakdown: [{po, qty, remaining, id, ship}]
        color     : o.color || '',
        // every planning_orders row is a synced ERP PO — always a confirm order
        // (never let orderTypeOf's hash fallback classify it as projection)
        orderType : 'confirm',
        mbmOrder : o.order_code || '',
        productType : productTypeFor(o.po_number, o.product_category),
        // plan pieces still to sew: plan qty − sewn (every sewn piece counts one — 2026-12-06)
        qty      : planLeftOf(o.order_quantity ?? o.remaining_quantity, { remaining : o.remaining_quantity, sewn : o.sewn_quantity }),
        baseQty  : Number(o.remaining_quantity ?? o.order_quantity),
        orderQty : Number(o.order_quantity ?? o.remaining_quantity),
        sewn     : Number(o.sewn_quantity) || 0,
        sewnDays : Number(o.sewn_days) || 0,   // working days already sewn on (ERP) — the learning curve continues after them
        sewIssue : o.sew_issue || null,
        smv      : Number(o.smv) > 0 ? Number(o.smv) : randSmv(o.po_number),
        smvMissing : !(Number(o.smv) > 0),
        pcd      : asDate(o.pcd) || (ship ? addCalDays(ship, -30) : null),
        matReady : asDate(o.material_ready_date),
        ship,
        priority : o.priority,
        suitable,
        // the board a row belongs to = its PRODUCTION unit (prod_unit; the
        // order-entry unit_id only as a fallback) — 26SUBOR481: entered under
        // MBM, produced in AQL; with unit_id the AQL run skipped it for good
        unitId   : o.prod_unit != null ? Number(o.prod_unit) : (o.unit_id != null ? Number(o.unit_id) : null),
        entryUnitId : o.unit_id != null ? Number(o.unit_id) : null,
        unitName : o.unit_name || unitLabel(o.unit_id)
    };
}

// The saved bar sits on the hidden HOLD-<unit> resource ("Holding Row"): on
// the board, but not planned on any line
const onHoldRes = r => /^holding\s*row/i.test(String(r.resource_name || ''));
// A confirm group (order + colour + delivery date) with only SOME of its POs on
// a line: one list row, still to plan, with the planned share noted beside the
// status ("1,200 on Line 04"). planned_qty comes with the grouped list rows.
const partOnLine = r => r.order_type === 'confirm' && r.planning_status === 'partially_planned' && r.planned_qty != null;
const isPlannedStatus = r => !partOnLine(r) && (r.planning_status === 'fully_planned' || r.planning_status === 'partially_planned');

// Load all ERP orders (projected from mr_order_entry + confirm from planning_orders)
// only = 'projected' → the order book alone (one row per order, no confirm PO
// rows) — light enough to read every unit at once (Available Order summary)
export async function loadErpAllOrders(prodUnit = null, only = '') {
    const qs = [];
    if (prodUnit) qs.push(`prod_unit=${prodUnit}`);
    if (only)     qs.push(`only=${only}`);
    const q = qs.length ? `?${qs.join('&')}` : '';
    const data = await get(`/all-orders${q}`, 15000);
    if (!data.success) throw new Error(data.error || 'load failed');
    const erpBy = data.erpByOrder || {};
    return (data.rows || []).map(r => ({
        id           : r.order_type === 'confirm' ? `erp-c-${r.group_key || r.po_number}` : `erp-p-${r.order_code}`,
        unit         : r.unit_short_name || (r.unit_id ? `Unit ${r.unit_id}` : '—'),
        prodUnit     : r.prod_unit || null,
        prodUnitName : r.prod_unit_name || '—',
        buyer        : r.buyer_name || '',
        style        : r.style_no   || '',
        // Product = the ERP style's GARMENTS TYPE (mr_style.gmt_id → Blazer,
        // Chino, 5 Pocket…; an OS order through its MBM twin), the planning
        // product category (Jacket, Pant) only when the ERP has none
        productType  : erpBy[r.order_code]?.gmt || r.product_category || '',
        // CM (ERP costing / OS order's CM) and whether the style has a wash —
        // the list's CM / Wash columns (planner, 2026-11-22)
        cm           : erpBy[r.order_code]?.cm ?? null,
        wash         : erpBy[r.order_code]?.wash ?? null,
        mbmOrder     : r.order_code || '',
        // OS order (GSL-…): the MBM order it is a part of (mr_order_code) — shown
        // beside the OS code so the row is found by either number
        erpOrder     : r.erp_order_code && r.erp_order_code !== r.order_code ? r.erp_order_code : '',
        // …and that MBM order's original buyer (GSL-251176 → 26SPJCP098 / JCP)
        erpBuyer     : r.erp_buyer_name && String(r.erp_buyer_name).trim().toUpperCase() !== String(r.buyer_name || '').trim().toUpperCase() ? String(r.erp_buyer_name).trim() : '',
        // …and the ERP style number behind the OS style name (GSLB-44-180 / 400636)
        erpStyle     : r.erp_style && String(r.erp_style).trim() !== String(r.style_no || '').trim() ? String(r.erp_style).trim() : '',
        orderType    : r.order_type || 'projected',
        // false = projection still waiting for its confirm POs from ERP
        confirmArrived : r.order_type === 'confirm' ? true : !!r.has_confirm,
        // confirm quantity ≠ order quantity: flagged, projection not replaced
        groupIncomplete : groupIncompleteOf(r),
        orderQty     : Number(r.order_qty   ?? 0),
        qty          : Number(r.po_qty ?? r.order_qty ?? 0),
        planQty      : planQtyOf(r.po_qty ?? r.order_qty),   // +3% — what the board plans
        po           : r.po_number || '',
        color        : r.color || '',
        garmentColor : r.color || '',
        orderDelivery : r.shipment_date ? new Date(r.shipment_date) : null,
        poDelivery    : r.order_type === 'confirm' && r.shipment_date ? new Date(r.shipment_date) : null,
        // ERP order delivery (mr_order_entry.order_delivery_date) — Planning Month base
        erpDelivery   : r.order_delivery_date ? new Date(r.order_delivery_date) : null,
        createdAt    : r.created_at ? new Date(r.created_at) : null,
        pcd          : r.effective_pcd ? new Date(r.effective_pcd) : null,
        pcdSource    : r.pcd_source || null,
        pcdStatus    : r.pcd_status || null,
        eligibleForInitialBoard : r.eligible_for_initial_board ?? (r.order_type !== 'confirm'),
        boardNote    : r.board_note || null,
        smv          : Math.round((Number(r.smv) || 0) * 100) / 100,
        smvMissing   : !(Number(r.smv) > 0),
        reqMin       : Math.round(Number(r.po_qty ?? r.order_qty ?? 0) * Number(r.smv || 0)),
        status       : r.planning_status === 'completed' ? 'completed'
                     : r.planning_status === 'replaced' ? 'replaced'
                     : partOnLine(r) ? (r.has_holding ? 'holding' : 'unplanned')
                     : onHoldRes(r) ? 'holding'
                     : isPlannedStatus(r) ? 'planned'
                     : 'unplanned',
        replaced     : r.planning_status === 'replaced',
        planned      : !onHoldRes(r) && isPlannedStatus(r),
        // An unplanned row never carries a line; a bar parked on the Holding Row shows "Holding"
        line         : partOnLine(r) ? (r.has_holding ? 'Holding' : '—')
                     : onHoldRes(r) ? 'Holding'
                     : isPlannedStatus(r) ? (r.resource_name || '—')
                     : '—',
        // the share of a partly planned group that is already on a line
        onBoardQty   : partOnLine(r) ? Number(r.planned_qty) || 0 : 0,
        onBoardLines : partOnLine(r) ? (r.planned_lines || '') : '',
        // pieces of this row the ERP has as sewn already (per PO row, never
        // more than the PO's quantity) — the quantity tiles count them as Planned
        sewnQty      : Number(r.sewn_qty) || 0,
        // Dates only for a planned row — an unplanned row's simulated start/end
        // (the proposal behind "Pending Line Selection") never shows beside "unplanned"
        start        : !onHoldRes(r) && isPlannedStatus(r) && r.start_date ? new Date(r.start_date) : null,
        end          : !onHoldRes(r) && isPlannedStatus(r) && r.end_date   ? new Date(r.end_date)   : null,
        progress     : 0,
        poCount      : r.po_count ?? (r.po_number ? 1 : 0),
        poList       : Array.isArray(r.po_list) ? r.po_list : (r.po_number ? [r.po_number] : []),
        poDetails    : Array.isArray(r.po_details) ? r.po_details : [],
        groupKey     : r.group_key || null,
        groupingStatus : r.grouping_status || 'not_applicable',
        deliveryStatus : r.delivery_status || null,
        splitReason  : r.split_reason || null,
        validationNotes : r.validation_notes || null,
    }));
}

// Load first N rows immediately (fast), then stream the rest via callback
export async function loadUnplannedDb(limit = 9999) {
    const unp = await get(`/unplanned-orders?limit=${limit}&offset=0`);
    if (!unp.success) throw new Error(unp.error || 'load failed');
    return (unp.rows || []).map(mapUnplannedRow).filter(u => String(u.buyer || '').trim());
}

// Load page-by-page in background; calls onBatch(rows, total) for each chunk
// unitId — if provided, only orders for that unit are returned
export async function loadUnplannedDbPaged(firstLimit, onBatch, unitId = null) {
    const PAGE    = 500;
    const unitQ   = unitId ? `&unit_id=${unitId}` : '';

    // First page — fast
    const first = await get(`/unplanned-orders?limit=${firstLimit}&offset=0${unitQ}`, 30000);
    if (!first.success) throw new Error(first.error || 'load failed');
    const total = first.total || 0;
    const firstRows = (first.rows || []).map(mapUnplannedRow).filter(u => String(u.buyer || '').trim());
    onBatch(firstRows, total, 0);

    // Rest in background chunks
    let offset = firstLimit;
    while (offset < total) {
        const page = await get(`/unplanned-orders?limit=${PAGE}&offset=${offset}${unitQ}`, 30000);
        if (!page.success) break;
        const chunk = (page.rows || []).map(mapUnplannedRow).filter(u => String(u.buyer || '').trim());
        if (!chunk.length) break;
        onBatch(chunk, total, offset);
        offset += PAGE;
    }
}

// Load scheduler data + unplanned orders and map them to the shapes the
// board uses (see AppConfig.js / planningData.js)
// unitId — when set, only resources/events/orders for that unit are returned
// Saved bars the last board load could NOT show (their order has no buyer).
// The board hands them to the next Save, which cancels them — the DB keeps no
// live bar that is not on the screen.
export const skippedDbEvents = [];

// Weekly calendar rows (planning_calendar_intervals) → { weekday : { start, hours, ot } }
export function calendarDaysFromRows(rows) {
    const toMin = t => {
        const [h, m] = String(t || '0').split(':').map(Number);
        return (h || 0) * 60 + (m || 0);
    };
    const fmtHM = mm => `${String(Math.floor(mm / 60)).padStart(2, '0')}:${String(mm % 60).padStart(2, '0')}`;
    const calendarDays = {};
    let calendarName = null, calendarId = null;
    for (const row of rows || []) {
        if (row.weekday_no === null || row.weekday_no === undefined) continue;
        calendarName = row.calendar_name;
        calendarId   = row.id;
        const start = fmtHM(toMin((row.start_time || '08:00').slice(0, 5)));
        let hours = '00:00';
        if (row.interval_type === 'working' && row.end_time) {
            let diff = toMin(row.end_time.slice(0, 5)) - toMin((row.start_time || '08:00').slice(0, 5));
            if (diff <= 0) diff += 1440;
            hours = fmtHM(diff);
        }
        const ot = String(row.interval_name || '').startsWith('OT=') ? row.interval_name.slice(3) : '02:00';
        calendarDays[row.weekday_no] = { start, hours, ot };
    }
    return { calendarDays, calendarName, calendarId };
}

// Daily sewing actuals of a production unit (ERP sewing-out per date × PO ×
// colour × line) — the board's daily progress and actual-based forecast
export async function loadSewingActualsDb(unitId, from, to) {
    const qs = [`unit_id=${Number(unitId) || 0}`];
    if (from) qs.push(`from=${from}`);
    if (to)   qs.push(`to=${to}`);
    const j = await get(`/sewing-actuals?${qs.join('&')}`, 30000);
    if (!j?.success) throw new Error(j?.error || 'sewing actuals unavailable');
    return j;
}

// ERP labels (garment type / buyer short name) for order codes the board
// has not got them for yet — bars placed from the Orders list this session
export async function loadErpOrderInfoDb(codes) {
    const list = [...new Set((codes || []).filter(Boolean))];
    if (!list.length) return false;
    const j = await get(`/erp-order-info?codes=${encodeURIComponent(list.join(','))}`, 15000);
    if (!j?.success) return false;
    mergeErpInfo(j);
    return true;
}

// Every unit's factory calendar: { id, unitId, unitName, name, days }
export async function loadCalendarsDb() {
    const j = await get('/calendars', 8000);
    if (!j.success) throw new Error(j.error || 'load failed');
    // the weekly 'working' row carries no weekday (it covers every working
    // day): fill the week with the factory default, Friday off, then overlay
    const DEF = { start : '08:00', hours : '10:00', ot : '02:00' };
    const week = { 0 : DEF, 1 : DEF, 2 : DEF, 3 : DEF, 4 : DEF, 5 : { start : '08:00', hours : '00:00', ot : '02:00' }, 6 : DEF };
    return (j.calendars || []).map(c => ({ id : c.id, unitId : c.unitId, unitName : c.unitName, name : c.name, days : { ...week, ...calendarDaysFromRows(c.rows).calendarDays } }));
}

export async function loadFromApi(unitId = null) {
    skippedDbEvents.length = 0;
    const unitQ = unitId ? `?unit_id=${unitId}` : '';
    const wiQ   = whatIfView.id ? `${unitQ ? '&' : '?'}whatif=${whatIfView.id}&by=${encodeURIComponent(whatIfView.by || '')}` : '';
    // The whole board in one answer (hundreds of bars, every order's notes):
    // over the internet this takes longer than the 4 s probe timeout, and
    // an aborted load used to leave the app on "demo data" for good
    const data = await get(`/projects/1/scheduler-data${unitQ}${wiQ}`, 90000);
    if (!data.success) throw new Error(data.error || 'load failed');
    mergeErpInfo(data);   // garment types + buyer short names for the bar labels

    const effUnitId = unitId || data.project?.unitId || null;
    const effUnitName = data.project?.unitName || unitLabel(effUnitId);
    const unpQ  = effUnitId ? `?unit_id=${effUnitId}` : '';
    const unp    = await get(`/unplanned-orders${unpQ}`, 60000);
    mergeErpInfo(unp);

    const dbIdToBoardId = {};
    const mapped = data.resources.rows.map(r => {
        // A sewing line's board id follows its code: AQL 'L<n>' → 'l<n>',
        // MBM 'M<n>' → 'm<n>', CEIL 'C<n>' → 'c<n>' — ids stay unique across
        // the units' boards (profiles, line maps and caches are keyed by them)
        const lm = /^([LMC])(\d+)$/.exec(String(r.resource_code || ''));
        const boardId = CODE_TO_ID[r.resource_code] || (lm ? `${lm[1].toLowerCase()}${Number(lm[2])}` : `r${r.id}`);
        dbIdToBoardId[r.id] = boardId;
        const isLine = r.resource_type === 'sewing_line';
        return isLine
            ? {
                id : boardId, dbId : r.id, name : r.resource_name,
                unit : effUnitName, unitId : r.unit_id, floor : `F${r.floor_id}`,
                manpower : r.manpower, machines : r.machine_count,
                eff : Number(r.default_efficiency),
                hours : Number(r.working_hours_per_day) || 10,
                availMin : Number(r.capacity_minutes_per_day) ||
                    Math.round(r.manpower * ((Number(r.working_hours_per_day) || 10) * 60) * r.default_efficiency / 100),
                utilization : 0, lineRow : true
            }
            : {
                id : boardId, dbId : r.id, name : r.resource_name,
                unit : effUnitName, unitId : r.unit_id, floor : `F${r.floor_id}`,
                stageRow : true, cls : 'mb-stage-row'
            };
    });

    const firstLine = mapped.find(r => r.lineRow);
    let sewing = mapped.filter(r => r.lineRow);

    registerBoardLines(sewing);
    let stages = mapped.filter(r => !r.lineRow);
    if (!sewing.length) {
        sewing = fallbackSewingLines(effUnitId, effUnitName);
        if (!stages.length) stages = fallbackStageLines(effUnitId, effUnitName);
    }
    const resources = buildBoardResources(sewing, stages, effUnitId, effUnitName, data.holding || null);

    setLineResourceDbMap(Object.fromEntries(
        sewing.filter(l => l.dbId != null).map(l => [l.id, l.dbId])
    ));

    const lineById = Object.fromEntries(resources.filter(r => r.lineRow).map(l => [l.id, l]));

    const resourceOfEvent = {};
    for (const a of data.assignments.rows) {
        resourceOfEvent[a.event_id] = dbIdToBoardId[a.resource_id];
    }

    const events = [];
    const extraUnplanned = [];
    const noRowIds = new Set();
    for (const e of data.events.rows) {
        const isStage = e.production_stage && e.production_stage !== 'sewing';
        const mappedId = resourceOfEvent[e.id]
            || (e.resource_id != null ? dbIdToBoardId[e.resource_id] : null);
        const known = mappedId && resources.some(r => r.id === mappedId && !r.holdingRow);
        const orderQty = Number(e.order_quantity) || Number(e.planned_quantity) || 0;
        const qty   = Number(e.planned_quantity ?? e.order_quantity) || 0;
        const noteSmv = Number(parseEventNotes(e.notes).smvManual) || 0;
        // ERP SMV, else the SMV the planner typed in (Recalculate duration),
        // else a placeholder that is FLAGGED as missing (never shown as real)
        const smv   = Number(e.smv) > 0 ? Number(e.smv) : (noteSmv > 0 ? noteSmv : randSmv(e.po_number));
        const { start, end, dur, dbStart, dbEnd } = boardSpanFromDb(e);
        const status = e.event_status === 'completed' ? 'completed' : e.event_status;
        // a confirm bar that stands for several PO rows carries the FIRST
        // delivery of the rows still to sew (server: group_first_ship) — the
        // date the pool gave the colour group — not the date of the row it was
        // saved on (2620BES060: 21/12 … 10/02 in one bar, shown as 13/01)
        const ship  = asDate(e.group_first_ship || e.shipment_date);
        // Saved projection events (event_code 'ev-proj:…') have no
        // planning_orders join, so buyer_name is NULL — their identity lives
        // in the event itself and they must NOT be dropped here
        const isProjEvent = !e.planning_order_id && String(e.event_code || '').startsWith('ev-proj:');
        const hasBuyer = String(e.buyer_name || '').trim()
            || (isProjEvent && String(e.event_name || '').trim());

        // A sewing bar whose order row is gone (no buyer from the join) is
        // NOT dropped: it loads under a placeholder buyer with the ERP flag —
        // a bar the planner cannot see is a bar the next Save cancels
        const noRow = !isStage && !hasBuyer;
        if (noRow) {
            // the bar's own saved identity first (notes.os of an OS order),
            // then the "Buyer | CODE" the event was named with
            const osSnap = parseEventNotes(e.notes).os;
            const nameBuyer = String(e.event_name || '').includes('|') ? String(e.event_name).split('|')[0].trim() : '';
            e.buyer_name = (osSnap && osSnap.buyer) || nameBuyer || '(ERP row missing)';
            noRowIds.add(`db-${e.id}`);
        }

        const parked = eventParked(e.notes);
        const unassigned = !known;

        // Parked (saved hold) or unassigned sewing events → the Holding Row
        // of the floor they were parked on (notes.holdFloor), else the first
        if (!isStage && (parked || unassigned)) {
            const holdRows = resources.filter(r => r.holdingRow);
            const hf = parseEventNotes(e.notes).holdFloor;
            const holdId = (hf && holdRows.find(r => (hf === '@bottom' ? r.id === 'hold-bottom' : r.holdFloor === hf))?.id) || holdRows[0]?.id || 'hold';
            events.push({
                id         : `db-${e.id}`,
                dbId       : e.id,
                dbStart, dbEnd, dbLine : mappedId || null,
                resourceId : holdId,
                startDate  : start,
                endDate    : end,
                duration   : elapsedDays(start, end),
                durationUnit : 'day',
                // the saved span, as saved: Save writes manually_scheduled = 0
                // for a Holding Row bar, and with the flag off Bryntum's engine
                // re-ends the bar from start + duration on the project calendar
                // (whole-day shifts → load diff + phantom changes; seen when the
                // Holding Row spread saved 222 parked bars, 2026-11-21)
                manuallyScheduled : true,
                name       : e.event_name,
                percentDone : Number(e.percent_done) || 0,
                draggable  : status !== 'completed',
                resizable  : status !== 'completed',
                raw        : buildEventRaw(e, effUnitId, qty, orderQty, smv, dur, start, end, ship, parked ? 'unplanned' : status)
            });
            if (parked) events[events.length - 1].raw.parked = true;
            continue;
        }

        events.push({
            id         : `db-${e.id}`,
            dbId       : e.id,
            dbStart, dbEnd, dbLine : mappedId || null,
            resourceId : known ? mappedId : mappedId,
            startDate  : start,
            endDate    : end,
            duration   : elapsedDays(start, end),
            durationUnit : 'day',
            manuallyScheduled : !!e.manually_scheduled,
            name       : e.event_name,
            percentDone : Number(e.percent_done) || 0,
            draggable  : status !== 'completed',
            resizable  : status !== 'completed',
            raw        : {
                ...buildEventRaw(e, effUnitId, qty, orderQty, smv, dur, start, end, ship, status),
                stage : isStage ? STAGE_NAME[e.production_stage] : undefined
            }
        });
    }

    for (const ev of events) if (noRowIds.has(String(ev.id)) && ev.raw) ev.raw.erpFlag = ev.raw.erpFlag || 'order row no longer exists';

    // Risk pass (document 12) once utilisation is known
    const util = computeLineUtil(events);
    for (const ev of events) {
        const r = ev.raw;
        if (r.stage) {
            r.risk = { score : 0, level : 'low', label : 'Stage', reasons : [`Linked stage of ${r.po}`] };
            continue;
        }
        r.risk = calcRisk({
            start    : r.start,
            end      : r.end,
            ship     : r.ship,
            matReady : r.matReady,
            lineUtil : util[ev.resourceId] ?? 0,
            status   : r.status
        });
    }

    const dependencies = data.dependencies.rows.map(d => ({
        id        : `db-dep-${d.id}`,
        fromEvent : `db-${d.from_event_id}`,
        toEvent   : `db-${d.to_event_id}`,
        type      : 2
    }));

    // Projected orders (mr_order_entry) — the initial Planning Board dataset.
    // Confirm POs below stay visible for reference but are never auto-planned.
    let projectedUnplanned = [];
    try {
        const pj = await get(`/projected-orders${effUnitId ? `?prod_unit=${effUnitId}` : ''}`, 20000);
        const onBoardIds = new Set(events.map(ev => ev.raw?.id).filter(Boolean).map(String));
        projectedUnplanned = (pj.rows || [])
            .filter(r => r.eligible_for_initial_board)
            .map(r => ({
                id          : `proj:${r.order_code}`,
                orderType   : 'projection',
                mbmOrder    : r.order_code,
                buyer       : r.buyer_name,
                style       : r.style_no,
                productType : productTypeFor(r.order_code, r.product_category),
                qty         : planQtyOf(r.order_qty),
                baseQty     : Number(r.order_qty) || 0,
                orderQty    : Number(r.order_qty) || 0,
                // round: ERP FLOAT smv arrives with float32 artifacts (23.600000381…)
                smv         : Number(r.smv) > 0 ? Math.round(Number(r.smv) * 100) / 100 : randSmv(r.order_code),
                smvMissing  : !(Number(r.smv) > 0),
                ship        : asDate(r.shipment_date),
                pcd         : r.effective_pcd ? asDate(r.effective_pcd) : null,
                pcdSource   : r.pcd_source,
                pcdStatus   : r.pcd_status,
                planWarning : r.plan_warning,
                // Confirm POs already planned — projection is replaced and
                // must never be auto-planned again (duplicate block)
                replaced    : !!r.replaced,
                linkedPoCount : r.linked_po_count || 0,
                groupIncomplete : groupIncompleteOf(r),
                priority    : 2,
                suitable    : [],
                unitId      : effUnitId,
                unitName    : effUnitName
            }))
            .filter(r => !onBoardIds.has(r.id));

        // Enrich projection events LOADED from the DB (their planning_orders
        // join is empty) with live feed data: style / ship / pcd / buyer.
        // Without this, saved projection bars show '—' and can't be matched
        // for confirm replacement.
        const feedByCode = new Map((pj.rows || []).map(r => [r.order_code, r]));
        for (const ev of events) {
            const raw = ev.raw;
            if (!raw || raw.stage) continue;
            if (!String(raw.id || '').startsWith('proj:')) continue;
            const f = feedByCode.get(raw.mbmOrder);
            if (!f) continue;
            if (!raw.style) raw.style = f.style_no || '';
            if (!raw.buyer || raw.buyer === 'Projection') raw.buyer = f.buyer_name || raw.buyer;
            if (!raw.ship && f.shipment_date) raw.ship = asDate(f.shipment_date);
            if (!raw.pcd && f.effective_pcd) raw.pcd = asDate(f.effective_pcd);
            if (!(Number(raw.smv) > 0) && Number(f.smv) > 0) raw.smv = Math.round(Number(f.smv) * 100) / 100;
            // confirm POs synced for this order (the feed counts them by ERP
            // order id): the planner never plans such a projection again
            if (!(Number(raw.linkedPoCount) > 0) && Number(f.linked_po_count) > 0) raw.linkedPoCount = Number(f.linked_po_count);
            // confirm quantity not complete: this projection is not replaced
            raw.groupIncomplete = groupIncompleteOf(f);
        }
    }
    catch { /* projected feed unavailable — board falls back to reference data only */ }

    const unplannedPos = new Set();
    const onBoardPo = new Set(events.map(ev => ev.raw?.po).filter(Boolean).map(String));
    // On-board identity by planning_orders row ids (dbId + every id in a
    // consolidated bar's idList) — NOT by po_number: one PO number can span
    // several colour groups, and a po-based filter would hide the still-
    // unplanned colours the moment one colour gets planned.
    const onBoardOrderIds = new Set(
        events.flatMap(ev => [ev.raw?.dbId, ...(ev.raw?.idList || [])])
            .filter(Boolean).map(Number));
    const unplanned = [
        ...projectedUnplanned,
        ...(unp.rows || []).map(o => {
        const ship = asDate(o.shipment_date);
        unplannedPos.add(String(o.po_number || ''));
        return {
            id       : `dbo-${o.id}`,
            dbId     : o.id,
            buyer    : o.buyer_name,
            style    : o.style_no,
            po       : o.po_number,
            mbmOrder : o.order_code || '',
            color    : o.color || '',
            orderType : 'confirm',   // planning_orders rows are always synced ERP POs
            // Full PO group of this colour — the save must mark EVERY member
            // PO planned, not just the group's representative row
            poList   : Array.isArray(o.po_list) ? o.po_list : (o.po_number ? [o.po_number] : []),
            idList   : Array.isArray(o.id_list) ? o.id_list.map(Number) : [Number(o.id)],
            poCount  : Number(o.po_count) || 1,
            poDetails : Array.isArray(o.po_details) ? o.po_details : [],
            productType : productTypeFor(o.po_number, o.product_category),
            // remaining sewing quantity = PO qty − actual sewing output (server)
            // plan pieces still to sew: plan qty − sewn (every sewn piece counts one — 2026-12-06)
            qty      : planLeftOf(o.order_quantity ?? o.remaining_quantity, { remaining : o.remaining_quantity, sewn : o.sewn_quantity }),
            baseQty  : Number(o.remaining_quantity ?? o.order_quantity),
            orderQty : Number(o.order_quantity ?? o.remaining_quantity),
            sewn     : Number(o.sewn_quantity) || 0,
            sewnDays : Number(o.sewn_days) || 0,
            sewIssue : o.sew_issue || null,
            smv      : Number(o.smv) > 0 ? Number(o.smv) : randSmv(o.po_number),
            smvMissing : !(Number(o.smv) > 0),
            pcd      : asDate(o.pcd) || (ship ? addCalDays(ship, -30) : null),
            matReady : asDate(o.material_ready_date),
            ship,
            priority : o.priority,
            suitable : (typeof o.suitable_lines === 'string' ? JSON.parse(o.suitable_lines) : o.suitable_lines || [])
                .map(code => CODE_TO_ID[code] || code),
            // the board unit is the PRODUCTION unit (mr_order_entry.prod_unit):
            // a PO entered under MBM but produced in AQL belongs to the AQL
            // board — the auto planner skipped such rows as "another unit's"
            unitId      : o.prod_unit != null ? Number(o.prod_unit) : (o.unit_id != null ? Number(o.unit_id) : null),
            entryUnitId : o.unit_id != null ? Number(o.unit_id) : null,
            unitName : o.unit_name || unitLabel(o.prod_unit ?? o.unit_id)
        };
    }),
        ...extraUnplanned.filter(u => !unplannedPos.has(String(u.po || '')))
    ].filter(u => String(u.buyer || '').trim())
        .map(u => {
            // DB-backed rows dedupe by row identity; demo rows (no dbId) by PO
            if (u.dbId == null) return onBoardPo.has(String(u.po || '')) ? null : u;
            const onBoard = id => onBoardOrderIds.has(Number(id));
            if (!onBoard(u.dbId) && !(u.idList || []).some(onBoard)) return u;   // nothing of it on the board
            // PART of the group is on a bar: the pool keeps the rows that are
            // NOT — before, the whole group row was dropped and its uncovered
            // rows were on neither the board nor the list (2627G-S138,
            // 2026-11-23: 16 of 17 POs on a Holding bar, the 17th PO's 115 pcs
            // vanished from both; "Total unplanned 0")
            const det  = (Array.isArray(u.poDetails) ? u.poDetails : []).filter(d => d && d.id != null);
            const rows = det.filter(d => !onBoard(d.id));
            if (!det.length || !rows.length) return null;              // every row on a bar (or rows unknown)
            const base = rows.reduce((t, d) => t + (d.remaining != null && Number.isFinite(Number(d.remaining)) ? Math.max(0, Number(d.remaining)) : (Number(d.qty) || 0)), 0);
            const left = rows.reduce((t, d) => t + planLeftOf(d.qty, { remaining : d.remaining, sewn : d.sewn }), 0);   // plan pieces still to sew
            if (!(base > 0) && !(left > 0)) return null;
            const ids  = rows.map(d => Number(d.id)).filter(Boolean);
            const pos  = [...new Set(rows.map(d => d.po).filter(Boolean))];
            const dbId = Math.min(...ids);
            return { ...u, id : `dbo-${dbId}`, dbId, po : pos[0] ?? u.po, poList : pos.length ? pos : u.poList, idList : ids, poCount : pos.length || 1,
                poDetails : rows, qty : left, baseQty : base, orderQty : rows.reduce((t, d) => t + (Number(d.qty) || 0), 0),
                sewn : 0, sewnDays : 0, restOfGroup : true };
        })
        .filter(Boolean);

    const assignments = events
        .filter(ev => ev.resourceId)
        .map(ev => ({ id : `asgn-${ev.id}`, eventId : ev.id, resourceId : ev.resourceId }));

    const resourceTimeRanges = buildManpowerRanges(resources.filter(r => r.lineRow));

    // Weekday calendar rows (document 4.8) -> Calendars dialog config
    const { calendarDays, calendarName, calendarId } = calendarDaysFromRows(data.calendars.rows);

    return {
        project : data.project, resources, events, assignments, dependencies, resourceTimeRanges,
        unplanned, lineById,
        whatIf  : data.whatIf || null,
        calendarDays : Object.keys(calendarDays).length ? calendarDays : null,
        calendarName,
        calendarId,
        unitId   : effUnitId,
        unitName : effUnitName
    };
}

// The open board's sewing lines ARE the line table: LINES / LINE_BY_ID feed
// every line-gated feature (reports, capacity, profiles, auto-plan). One
// board is open at a time, so another unit's board replaces them wholesale —
// AQL's Line 01 must not sit in an MBM report. The demo table stays only
// while no DB line is known.
export function registerBoardLines(resources) {
    const lines = (resources || []).filter(r => r && r.lineRow);
    if (!lines.length) return;
    for (const k of Object.keys(LINE_BY_ID)) delete LINE_BY_ID[k];
    LINES.length = 0;
    for (const l of lines) {
        const entry = {
            id : l.id, dbId : l.dbId || null, name : l.name, unit : l.unit, unitId : l.unitId, floor : l.floor,
            manpower : l.manpower, machines : l.machines, eff : l.eff, hours : l.hours,
            availMin : l.availMin
        };
        LINES.push(entry);
        LINE_BY_ID[l.id] = entry;
    }
}

let lineResourceDbMap = {};

export function setLineResourceDbMap(map) {
    lineResourceDbMap = { ...map };
}

export function resolveResourceDbId(scheduler, boardLineId) {
    if (!boardLineId || isHoldId(boardLineId)) return null;
    const res = scheduler.resourceStore?.getById(boardLineId);
    const fromRec = res?.data?.dbId ?? res?.get?.('dbId');
    if (fromRec != null) return Number(fromRec);
    const mapped = lineResourceDbMap[boardLineId];
    return mapped != null ? Number(mapped) : null;
}

export function poBaseEventCode(po) {
    return `EV-${String(po || 'NEW').replace(/[^A-Za-z0-9]/g, '')}-SEW`;
}

function eventCodeOf(ev, raw) {
    if (raw?.eventCode) return raw.eventCode;
    // Projection bars (no PO) persist under their stable board id
    // 'ev-proj:<order_code>' — NEVER the po-based fallback, which would give
    // every projection the same 'EV-NEW-SEW' code and collapse them all into
    // one row via the UNIQUE event_code upsert.
    const bid = String(ev?.id ?? raw?.id ?? '');
    if (bid.startsWith('ev-proj:')) return bid;
    if (bid.startsWith('proj:')) return `ev-${bid}`;
    if (String(raw?.id || '').startsWith('proj:')) return `ev-${raw.id}`;
    if (!String(raw?.po || '').trim() && raw?.mbmOrder) return `ev-proj:${raw.mbmOrder}`;
    return poBaseEventCode(raw?.po);
}

function resolveEventDbId(ev) {
    const d = ev.data || {};
    let id = ev.get?.('dbId') ?? d.dbId ?? null;
    if (!id) {
        const sid = String(ev.id ?? '');
        if (sid.startsWith('db-')) id = Number(sid.slice(3));
    }
    return id && !Number.isNaN(Number(id)) ? Number(id) : null;
}

// Persist current board state (dates / line moves / new events)
// Quick reachability probe — used before a save so a dead API/DB is reported
// immediately instead of the save appearing to hang
// Liveness ping: one retry, generous timeout — a slow moment must not be
// reported as "API/DB down"
export async function pingApi(timeoutMs = 10000) {
    try { return await get('/health', timeoutMs); }
    catch { return await get('/health', timeoutMs); }
}

// size of one save part (window.__mbm.syncOpts.chunk — tests lower it)
// (a part of 150 changes took ~40 s on the WAN DB — under a proxy's 60 s read timeout)
export const syncOpts = { chunk : 150 };
export async function syncToApi(scheduler, { eventIds = null, unitId = null, planLock = null, by = null, onProgress = null } = {}) {
    const updated = [];
    const added   = [];
    // a What-if copy on screen: the WHOLE board goes into the copy (its own
    // storage), never into the live plan
    const toWhatIf = !!whatIfView.id;
    const idFilter = eventIds && !toWhatIf ? new Set(eventIds.map(String)) : null;
    // the OS identity snapshot (notes.os) needs the server's ERP labels for
    // every code on the board — bars placed this session may lack them
    try {
        const missing = [];
        for (const ev of scheduler.eventStore.records) {
            const raw = ev.data?.raw;
            if (!raw || raw.stage) continue;
            if (idFilter && !idFilter.has(String(ev.id))) continue;
            const code = mbmOrderNo(raw.po, raw.mbmOrder);
            if (code && !/^MBM-\d*$/.test(code) && !erpOrderInfo[code]) missing.push(code);
        }
        if (missing.length) await loadErpOrderInfoDb(missing);
    }
    catch { /* offline — the snapshot is taken on the next Save */ }
    for (const ev of scheduler.eventStore.records) {
        if (idFilter && !idFilter.has(String(ev.id))) continue;
        const d = ev.data;
        const raw = d.raw;
        if (!raw || raw.stage) continue;

        const pad = n => String(n).padStart(2, '0');
        const fmt = x => {
            if (!x) return null;
            const d = x instanceof Date ? x : new Date(x);
            if (Number.isNaN(d.getTime())) return null;
            return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
        };

        const rid = lineIdOf(scheduler, ev);
        const onHold = isHoldId(rid);
        if (!onHold) raw.parked = false;
        // which floor's Holding Row the bar sits on — a reload puts it back there
        raw.holdFloor = rid === 'hold-bottom' ? '@bottom' : onHold ? (scheduler.resourceStore.getById(rid)?.data?.holdFloor || null) : null;
        if (!onHold) raw.holdManual = false;
        const resourceDbId = resolveResourceDbId(scheduler, rid);
        const eventCode = eventCodeOf(ev, raw);
        if (!raw.eventCode) raw.eventCode = eventCode;

        const eventDbId = resolveEventDbId(ev);

        const status = onHold
            ? 'draft'
            : raw.status === 'completed'
                ? 'completed'
                : raw.status === 'planned'
                    ? 'planned'
                    : 'draft';

        const payload = {
            startDate          : fmt(ev.startDate),
            endDate            : fmt(ev.endDate),
            duration           : ev.duration,
            percentDone        : ev.percentDone,
            plannedQuantity    : Number(raw.qty) || 0,
            resourceId         : resourceDbId,
            manuallyScheduled  : onHold ? false : true,
            onHold,
            orderId            : raw.dbId ?? null,
            // Consolidated bar: send all planning_orders.id values so server marks all as planned
            idList             : Array.isArray(raw.idList) && raw.idList.length > 1 ? raw.idList : undefined,
            eventCode,
            status,
            notes              : eventNotesPayload(raw, onHold, unitId)
        };

        if (eventDbId) {
            updated.push({ id : eventDbId, ...payload });
        }
        else {
            added.push({
                orderId         : raw.dbId,
                name            : ev.name,
                // Set by the approved projection→confirm replacement flow —
                // authorises this confirm bar past the initial-stage guard
                viaReplacement  : !!raw.viaReplacement,
                ...payload
            });
        }
    }
    // Strips merged back into their order (or otherwise dropped from the
    // board) must be cancelled in the DB or they resurrect on reload
    // — and never a bar that is on the screen (a removal noted before a
    // reload brought the bar back must not delete it now)
    // (a strip that is back on the screen — Undo — is not finished either)
    for (const id of finishedDbEventIds) if (scheduler.eventStore.getById(`db-${id}`)) finishedDbEventIds.delete(id);
    const removed = [...removedDbEventIds]
        .filter(id => !scheduler.eventStore.getById(`db-${id}`))
        // complete : the strip left the board FINISHED (server/stripDone.mjs)
        .map(id => (finishedDbEventIds.has(id) ? { id, complete : true } : { id }));
    // A dead connection must fail fast with a clear error, not hang the save
    const ctrl = new AbortController();
    // A whole-board save (auto plan: 400+ bars, ~5 DB round trips each over
    // the WAN) takes several minutes — the server keeps writing after a
    // client abort, so a short timeout only hid a save that did go through
    const timer = setTimeout(() => ctrl.abort(), 600000);
    if (toWhatIf) {
        const resW = await apiFetch(`${API_BASE}/whatif/${encodeURIComponent(whatIfView.id)}/board`, {
            method  : 'PUT',
            signal  : ctrl.signal,
            headers : { 'Content-Type' : 'application/json' },
            body    : JSON.stringify({ by : whatIfView.by, requestId : `whatif-save-${Math.random().toString(36).slice(2, 10)}`, events : { updated, added, removed } })
        });
        clearTimeout(timer);
        const outW = await resW.json();
        if (outW?.success) { removedDbEventIds.clear(); finishedDbEventIds.clear(); }
        return outW;
    }
    // Every DB bar on THIS board: the server's overlap check may only treat
    // these as obstacles (bars the board hides are not there as far as the
    // planner is concerned)
    const allVisible = scheduler.eventStore.records
        .filter(e => e.data?.raw && !e.data.raw.stage)
        .map(e => e.data.dbId ?? (String(e.id).startsWith('db-') ? Number(String(e.id).slice(3)) : null))
        .filter(v => v != null);
    // A proxy (nginx) in front of the API answers a request it rejects or
    // times out with an HTML page — "Unexpected token '<' … is not valid
    // JSON" told the planner nothing. Read the body as text, say what came back.
    const readJson = async res => {
        const text = await res.text();
        try { return JSON.parse(text); }
        catch {
            const plain = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
            throw new Error(`the server answered HTTP ${res.status} with a page instead of JSON (${plain || 'empty'}) — the request was rejected or timed out in front of the API; nothing of it was saved`);
        }
    };
    const postSync = async (events, visibleIds) => {
        const res = await apiFetch(`${API_BASE}/projects/1/scheduler-sync`, {
            method  : 'POST',
            signal  : ctrl.signal,
            headers : { 'Content-Type' : 'application/json' },
            body    : JSON.stringify({
                requestId : `plan-sync-${Math.random().toString(36).slice(2, 10)}`,
                // Replacement stage: confirm orders take their projection's slot
                // on the board, so confirm blocks are now authorized
                allowConfirmPlanning : true,
                visibleIds,
                // 10-day plan lock of an Auto Plan run: these bars are never
                // rewritten or cancelled by this save (the server drops any
                // change to them)
                planLock  : Array.isArray(planLock) && planLock.length ? planLock : undefined,
                // who saves — named in the bar history (tooltip → Notes)
                by        : by || undefined,
                // the rules version of this bundle — the API refuses a Save from
                // a page opened before the last rule change (clientRules.mjs)
                rules     : CLIENT_RULES,
                events
            })
        });
        const out = await readJson(res);
        if (!res.ok && !out?.error) throw new Error(`HTTP ${res.status}`);
        return out;
    };
    const total = updated.length + added.length + removed.length;
    // A whole-board save (Auto plan on CEIL: 3,000+ changes) in ONE request
    // ran for minutes and the proxy cut it off with an HTML 504 while the API
    // kept writing. Big saves go in PARTS of SYNC_CHUNK changes — removals
    // first (the rows a re-planned order re-uses are free before its new bars
    // arrive), then the updates, then the new bars — each part its own
    // transaction, a few seconds long. The overlap check of a part treats a
    // bar whose update is still to come as NO obstacle (its saved dates are
    // stale); once its part is saved it counts again.
    const SYNC_CHUNK = Math.max(50, Number(syncOpts.chunk) || 150);
    if (total <= SYNC_CHUNK) {
        const out = await postSync({ updated, added, removed }, allVisible);
        clearTimeout(timer);
        if (out?.success) { removedDbEventIds.clear(); finishedDbEventIds.clear(); }
        return out;
    }
    const pendingUpd = new Set(updated.map(u => String(u.id)));
    const merged = { success : true, mapped : [], adjusted : [], lockedSkipped : 0, unitParked : [], revision : null, parts : 0 };
    let done = 0;
    const part = async events => {
        const visible = allVisible.filter(id => !pendingUpd.has(String(id)));
        const out = await postSync(events, visible);
        if (!out?.success) { const err = new Error(out?.error || 'save failed'); err.overlaps = out?.overlaps || null; throw err; }
        merged.mapped.push(...(out.mapped || []));
        merged.adjusted.push(...(out.adjusted || []));
        merged.lockedSkipped += Number(out.lockedSkipped) || 0;
        merged.unitParked.push(...(out.unitParked || []));
        merged.revision = out.revision ?? merged.revision;
        merged.parts++;
    };
    const chunks = list => { const out = []; for (let i = 0; i < list.length; i += SYNC_CHUNK) out.push(list.slice(i, i + SYNC_CHUNK)); return out; };
    try {
        for (const c of chunks(removed)) { await part({ updated : [], added : [], removed : c }); done += c.length; onProgress?.(done, total); }
        for (const c of chunks(updated)) { await part({ updated : c, added : [], removed : [] }); for (const u of c) pendingUpd.delete(String(u.id)); done += c.length; onProgress?.(done, total); }
        for (const c of chunks(added))   { await part({ updated : [], added : c, removed : [] }); done += c.length; onProgress?.(done, total); }
    }
    catch (e) {
        clearTimeout(timer);
        const stop = new Error(`save stopped after ${done} of ${total} change(s) (${merged.parts} part(s) are in the DB — click Save again for the rest): ${e.message}`);
        // the server refused a part for an overlap: the board resolves it (App.vue)
        stop.overlaps = e.overlaps || null;
        throw stop;
    }
    clearTimeout(timer);
    removedDbEventIds.clear();
    finishedDbEventIds.clear();
    return merged;
}

// ---------------------------------------------------------------------------
// Strip notes (FastReact Notes window): free text per PO with user + date
// ---------------------------------------------------------------------------
export async function loadStripNotesDb(po = null) {
    const res = await apiFetch(`${API_BASE}/strip-notes${po ? `?po=${encodeURIComponent(po)}` : ''}`);
    const out = await res.json();
    if (!out?.success) throw new Error(out?.error || 'strip notes failed');
    return out.notes || [];
}

export async function addStripNoteDb({ po, orderCode, eventId, note, user }) {
    const res = await apiFetch(`${API_BASE}/strip-notes`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ po, orderCode, eventId, note, user })
    });
    const out = await res.json();
    if (!out?.success) throw new Error(out?.error || 'add note failed');
    return out.note;
}

export async function deleteStripNoteDb(id, user) {
    const res = await apiFetch(`${API_BASE}/strip-notes/${encodeURIComponent(id)}?user=${encodeURIComponent(user || '')}`, { method : 'DELETE' });
    const out = await res.json();
    if (!out?.success) throw new Error(out?.error || 'delete note failed');
    return true;
}

// Tooltip data for a whole board in one request (board open): ERP detail per
// PO + PO summary rows per bar — see server tooltip-bulk
export async function tooltipBulkDb(pos, groups) {
    const res = await apiFetch(`${API_BASE}/tooltip-bulk`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ pos, groups })
    });
    const out = await res.json();
    if (!out?.success) throw new Error(out?.error || 'tooltip bulk failed');
    return out;
}

// Buyer colours (Setup → Buyer colours), shared by every planner
export async function loadBuyerColorsDb() {
    const j = await get('/buyer-colors', 8000);
    if (!j.success) throw new Error(j.error || 'load failed');
    return j.rows || [];
}
export async function saveBuyerColorsDb(colors, by) {
    const res = await apiFetch(`${API_BASE}/buyer-colors`, {
        method  : 'PUT',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ colors, by })
    });
    const j = await res.json();
    if (!j.success) throw new Error(j.error || 'save failed');
    return j;
}

// Explicit plan lock (toolbar key / padlock)
export async function setPlanLockDb({ unitId, username, name, role, lock }) {
    const res = await apiFetch(`${API_BASE}/plan-lock`, {
        method  : 'POST',
        headers : { 'Content-Type' : 'application/json' },
        body    : JSON.stringify({ unitId, username, name, role, lock })
    });
    const j = await res.json();
    if (!j.success) throw new Error(j.error || 'plan lock failed');
    return j;   // { ok, lock, error? }
}
