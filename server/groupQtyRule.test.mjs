import test from 'node:test';
import assert from 'node:assert/strict';
import { groupQtyState, incompleteGroups, heldOrders, restoreOrders } from './groupQtyRule.mjs';

test('complete only when the confirm quantity equals the order quantity', () => {
    assert.equal(groupQtyState(1758, 1758), 'complete');
    assert.equal(groupQtyState('2633', '2624'), 'short');      // 9 pcs short is not complete
    assert.equal(groupQtyState(12280, 22280), 'over');
    assert.equal(groupQtyState(1758, 0), null);                // no PO yet: nothing to flag
    assert.equal(groupQtyState(0, 500), null);
    assert.equal(groupQtyState(undefined, null), null);
});

test('only the incomplete orders are returned, with their quantities', () => {
    const g = incompleteGroups([
        { order_code : 'A', order_qty : 100, confirmed : 100 },
        { order_code : ' B ', order_qty : 1758, confirmed : '150' },
        { order_code : 'C', order_qty : 10, confirmed : 12 },
        { order_code : 'D', order_qty : 10, confirmed : null },
        { order_code : '', order_qty : 10, confirmed : 1 }
    ]);
    assert.deepEqual([...g], [
        ['B', { orderQty : 1758, confirmedQty : 150, state : 'short' }],
        ['C', { orderQty : 10, confirmedQty : 12, state : 'over' }]
    ]);
});

test('confirm rows are held until the group is complete; confirm strips already placed give the projection back', () => {
    const inc = incompleteGroups(['UNPLANNED', 'PROJ', 'BOTH', 'REPLACED', 'SEWN', 'SEWNBOTH'].map(c => ({ order_code : c, order_qty : 100, confirmed : 60 })));
    const confirmStrips = new Set(['BOTH', 'REPLACED', 'SEWN', 'SEWNBOTH', 'COMPLETE']);
    const keep = new Set(['SEWN', 'SEWNBOTH']);
    const held = heldOrders(inc, { projStrips : new Set(['PROJ', 'BOTH', 'SEWNBOTH']), keep });
    assert.deepEqual([...held].sort(), ['BOTH', 'PROJ', 'REPLACED', 'SEWNBOTH', 'UNPLANNED']);
    assert.deepEqual([...restoreOrders(held, { confirmStrips, keep })].sort(), ['BOTH', 'REPLACED']);
});

test('nothing incomplete holds or restores nothing', () => {
    assert.equal(heldOrders(new Map()).size, 0);
    assert.equal(heldOrders(null).size, 0);
    assert.equal(restoreOrders(null).size, 0);
});
