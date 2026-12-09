import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeReportRows, poTotals, poKeyOf } from './prodReportRows.mjs';

const row = (ref, po, color, date, qty, extra = {}) => ({ event_ref : ref, po_number : po, color, order_no : '26SPNAU037', save_date : date, prod_qty : qty, line : 'Line 05', ...extra });
const total = rows => rows.reduce((a, r) => a + r.prod_qty, 0);

test('26SPNAU037: the table held 29/11 → 01/12 only — the report shows the ERP\'s whole run, each day once', () => {
    const erp = [
        row('erp-80677:po80677:A06', '7207493A', '4IE', '2026-11-20', 350),
        row('erp-80683:po80683:A04', '7207930A', '4TN', '2026-11-21', 1182),
        row('erp-80674:po80674:A05', '7207493A', '0TQ', '2026-11-29', 915),
        row('erp-80674:po80674:A05', '7207493A', '0TQ', '2026-11-30', 685),
        row('erp-80679:po80679:A05', '7207930A', '0TQ', '2026-11-30', 305)
    ];
    const table = [
        row('erp-80674:po80674:A05', '7207493A', '0TQ', '2026-11-29', 915),   // the same output, already synced
        row('db-555:po80674', '7207493A', '0TQ', '2026-11-30', 685),          // …keyed to a bar
        row('erp-80679:po80679:A05', '7207930A', '0TQ', '2026-11-30', 305)
    ];
    const m = mergeReportRows(erp, table);
    assert.equal(total(m.rows), 350 + 1182 + 915 + 685 + 305);              // nothing twice
    assert.deepEqual([m.fromErp, m.fromTable, m.dropped], [5, 0, 3]);
});

test('a figure typed by hand that the ERP does not hold stays in the report', () => {
    const erp = [row('erp-1:po1:A01', 'PO-1', 'RED', '2026-11-28', 400)];
    const table = [
        row('db-9', 'PO-1', 'RED', '2026-11-27', 120),                         // hand entry, a day the ERP has nothing
        row('db-9:po1', 'PO-1', 'RED', '2026-11-28', 400),                     // the ERP's day — its figure stands
        row('db-7', '', '', '2026-11-28', 60, { order_no : 'PROJ-ORDER' })     // a projection bar's hand figure, another order
    ];
    const m = mergeReportRows(erp, table);
    assert.equal(total(m.rows), 400 + 120 + 60);
    assert.deepEqual([m.fromTable, m.dropped], [2, 1]);
});

test('another colour of the same PO on the same day is not swallowed', () => {
    const erp = [row('erp-1:po1:A01', 'PO-1', 'RED', '2026-11-28', 400)];
    const table = [row('db-3', 'PO-1', 'BLUE', '2026-11-28', 75)];            // hand entry for BLUE, the ERP has RED only
    assert.equal(total(mergeReportRows(erp, table).rows), 475);
});

test('without the ERP (endpoint unreachable) the table rows are the report', () => {
    const table = [row('db-1', 'PO-1', 'RED', '2026-11-28', 10)];
    const m = mergeReportRows(null, table);
    assert.deepEqual(m.rows, table);
    assert.deepEqual([m.fromErp, m.fromTable], [0, 1]);
});

test('a table row without a PO is covered by the ERP\'s figure for its order that day', () => {
    const erp = [row('erp-1:po1:A01', 'PO-1', 'RED', '2026-11-28', 400)];
    const table = [row('db-5', '—', '', '2026-11-28', 400)];                  // order-level row, same order, same day
    assert.equal(total(mergeReportRows(erp, table).rows), 400);
});

test('a period report: what the PO made before the period comes once from the ERP — the table\'s earlier days of that PO are left out', () => {
    const erp = [
        row('erp-1:po1:A01', 'PO-1', 'RED', '2026-11-27', 900, { prior : true }),   // everything before 28/11
        row('erp-1:po1:A01', 'PO-1', 'RED', '2026-11-28', 400)
    ];
    const table = [
        row('db-9:po1', 'PO-1', 'RED', '2026-11-20', 500),                          // inside the ERP's 900
        row('db-9:po1', 'PO-1', 'RED', '2026-11-28', 400),
        row('db-4', 'PO-2', 'RED', '2026-11-20', 70)                                // a PO the ERP does not report: kept
    ];
    const m = mergeReportRows(erp, table, { priorBefore : '2026-11-28' });
    assert.equal(total(m.rows), 900 + 400 + 70);
    assert.deepEqual([m.fromTable, m.dropped], [1, 2]);
});

const plan3 = q => (q > 0 ? q + Math.round(q * 0.03) : 0);
const it = (po, color, orderQty, made) => ({ order : '26SPNAU037', style : 'B81002', po, color, orderQty, made });

test('remaining = plan qty − made so far, per PO / colour: a PO on two lines is one PO', () => {
    const items = [
        it('7207493A', '4TN', 2800, 1738),      // Line 04
        it('7207493A', '4TN', 2800, 1059),      // Line 06 — the same PO / colour
        it('7207930A', '0TQ', 3000, 2069),
        it('7207930A', '4TN', 3100, 510), it('7207930A', '4TN', 3100, 2704)     // over-sewn: 3,214 of plan 3,193
    ];
    const t = poTotals(items, plan3);
    // 7207930A 4TN made 3,214 of its plan 3,193: the 21 beyond it are counted on the colour's other short PO (7207493A 4TN)
    assert.deepEqual(t.get(poKeyOf(items[0])), { orderQty : 2800, planQty : 2884, made : 2818, rest : 66, over : 0, moved : 0, got : 21 });
    assert.deepEqual(t.get(poKeyOf(items[2])), { orderQty : 3000, planQty : 3090, made : 2069, rest : 1021, over : 0, moved : 0, got : 0 });
    assert.deepEqual(t.get(poKeyOf(items[3])), { orderQty : 3100, planQty : 3193, made : 3193, rest : 0, over : 0, moved : 21, got : 0 });   // never above its plan qty
    assert.equal(t.size, 3);
});

test('26SPNAU037 as a whole: plan 16,789, made 14,581, remaining counted once per PO', () => {
    const items = [it('7207493A', '0TQ', 1600, 1600), it('7207493A', '4IE', 3200, 3241), it('7207493A', '4TN', 2800, 1738), it('7207493A', '4TN', 2800, 1059),
        it('7207930A', '0TQ', 3000, 2069), it('7207930A', '4IE', 2600, 1660), it('7207930A', '4TN', 3100, 510), it('7207930A', '4TN', 3100, 2704)];
    const t = [...poTotals(items, plan3).values()];
    const sum = k => t.reduce((a, x) => a + x[k], 0);
    assert.deepEqual([sum('orderQty'), sum('planQty'), sum('made'), sum('rest')], [16300, 16789, 14581, 48 + 55 + 66 + 1021 + 1018 + 0]);
    // the figures add up once the over-made pieces are named: plan = made − over + remaining
    assert.equal(sum('over'), 0);                                   // the 21 went to 7207493A 4TN
    assert.equal(sum('made') + sum('rest'), sum('planQty'));
});

test('26SPJCP110: pieces made beyond a PO\'s plan qty are counted on the short POs of the same colour', () => {
    const o = (po, orderQty, made, color = 'BLUE TILDA STRIPE') => ({ order : '26SPJCP110', style : '399266', po, color, orderQty, made });
    const items = [o('300137283993', 2966, 3026), o('300137283994', 120, 126), o('300137283994', 120, 12), o('Liverpool-62161230', 791, 573)];
    const t = poTotals(items, plan3);
    const g = i => t.get(poKeyOf(items[i]));
    // …994: plan 124, made 138 → 124; the 14 go to the first short PO (…993: 3,026 + 14)
    assert.deepEqual([g(1).made, g(1).rest, g(1).over, g(1).moved], [124, 0, 0, 14]);
    assert.deepEqual([g(0).made, g(0).rest, g(0).got], [3040, 15, 14]);
    assert.deepEqual([g(3).made, g(3).rest], [573, 242]);
    const sum = k => [...t.values()].reduce((a, x) => a + x[k], 0);
    assert.equal(sum('over'), 0);
    assert.equal(sum('made'), 3737);                       // nothing lost, nothing counted twice
    assert.equal(sum('made') + sum('rest'), sum('planQty'));
});

test('a lot with no short PO keeps its over-plan pieces; another colour never takes them', () => {
    const o = (po, color, orderQty, made) => ({ order : 'X1', style : 'S', po, color, orderQty, made });
    const items = [o('P1', 'RED', 100, 120), o('P2', 'RED', 100, 110), o('P3', 'BLUE', 100, 10)];
    const t = poTotals(items, plan3);
    const g = i => t.get(poKeyOf(items[i]));
    assert.deepEqual([g(0).made, g(0).over, g(1).made, g(1).over], [120, 17, 110, 7]);   // plan 103 each: all over-sewn
    assert.deepEqual([g(2).made, g(2).over], [10, 0]);                                     // BLUE untouched
});
