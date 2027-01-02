import test from 'node:test';
import assert from 'node:assert/strict';
import { orderFieldChanges, orderChangeText, stripChanges, pcdStripNotes } from './orderFieldLog.mjs';

test('PCD, ex-factory, SMV and qty changes are found; what the upsert ignores is no change', () => {
    const old = { pcd : '2026-12-05', shipment_date : '2027-01-11', smv : 14.2, order_quantity : 6180 };
    assert.deepEqual(orderFieldChanges(old, { pcd : '2026-12-12 00:00:00', shipment_date : '2027-01-18', smv : '15.1', order_quantity : 6500 }), [
        { field : 'pcd', from : '2026-12-05', to : '2026-12-12' },
        { field : 'shipment_date', from : '2027-01-11', to : '2027-01-18' },
        { field : 'smv', from : '14.200', to : '15.100' },
        { field : 'order_quantity', from : '6180', to : '6500' }
    ]);
    assert.deepEqual(orderFieldChanges(old, { ...old }), []);
    // blank PCD / zero SMV from the ERP keep the stored value — not a change
    assert.deepEqual(orderFieldChanges(old, { pcd : null, shipment_date : '2027-01-11', smv : 0, order_quantity : 6180 }), []);
    // a value set for the first time is the order's set-up, not a change
    assert.deepEqual(orderFieldChanges({ pcd : null, shipment_date : null, smv : 0, order_quantity : 0 }, old), []);
    assert.deepEqual(orderFieldChanges(null, old), []);
});

test('the wording of a change row', () => {
    assert.equal(orderChangeText({ field : 'pcd', old_value : '2026-12-05', new_value : '2026-12-12' }), 'PCD changed: 05/12/26 → 12/12/26');
    assert.equal(orderChangeText({ field : 'shipment_date', old_value : '2027-01-11', new_value : '2027-01-18' }), 'Delivery / Ex-factory changed: 11/01/27 → 18/01/27');
    assert.equal(orderChangeText({ field : 'smv', old_value : '14.200', new_value : '15.100' }), 'SMV changed: 14.200 → 15.100');
    assert.equal(orderChangeText({ field : 'order_quantity', old_value : '6180', new_value : '6500' }), 'Order qty changed: 6,180 → 6,500');
});

test('split strips include order totals and dated PO changes without leaking other orders', () => {
    const logs = [
        { id : 1, order_row_id : 1, order_code : 'A', erp_po_id : 'proj-11', field : 'order_quantity' },
        { id : 2, order_row_id : 2, order_code : 'A', erp_po_id : '22', field : 'pcd' },
        { id : 3, order_row_id : 3, order_code : 'A', erp_po_id : '33', field : 'shipment_date' },
        { id : 4, order_row_id : 2, order_code : 'B', erp_po_id : '22', field : 'pcd' },
        { id : 5, order_row_id : 4, order_code : 'OS', erp_po_id : 'os-c-4', field : 'smv' }
    ];
    const ids = (...args) => stripChanges(logs, ...args).map(c => c.id);
    assert.deepEqual(ids([{ id : 2, order_code : 'A' }]), [1,2,3]);
    assert.deepEqual(ids([], null, 'A'), [1,2,3]);
    assert.deepEqual(ids([{ id : 4, order_code : 'OS' }], 'A'), [1,5]);
    assert.deepEqual(ids([], null, 'C'), []);
});

test('PCD notes show old and new dates once per order revision, including later reversals', () => {
    const log = { id : 8, order_code : 'ORD1', old_value : '2027-01-03', new_value : '2027-01-08', changed_at : '2027-01-01 11:00:00' };
    const notes = pcdStripNotes([log, { ...log, id : 7, erp_po_id : 'proj-ORD1' },
        { ...log, id : 6, order_code : 'ORD2' },
        { ...log, id : 5, changed_at : '2026-12-31 10:00:00', old_value : log.new_value, new_value : log.old_value },
        { ...log, old_value : null }, { ...log, new_value : log.old_value }]);
    assert.equal(notes.length, 3);
    assert.equal(notes[0].po, 'ORD:ORD1');
    assert.equal(notes[0].pcdHeader, true);
    assert.equal(notes[0].system, true);
    assert.equal(notes[0].note, 'ORD1 · PCD changed: 03/01/27 → 08/01/27');
    assert.equal(notes[1].po, 'ORD:ORD2');
    assert.match(notes[2].note, /08\/01\/27 → 03\/01\/27/);
});
