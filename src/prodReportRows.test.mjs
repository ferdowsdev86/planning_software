import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeReportRows } from './prodReportRows.mjs';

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
