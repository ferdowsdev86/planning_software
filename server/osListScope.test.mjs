import test from 'node:test';
import assert from 'node:assert/strict';
import { scopeToList } from './osListScope.mjs';

test('26SPJCP081: only the POs the GSL order holds, each with the quantity it holds', () => {
    const erp = [
        { po_id : 78366, order_code : '26SPJCP081', qty : 3565, po_qty : 8346 },   // GSL holds 3,488 of it
        { po_id : 78367, order_code : '26SPJCP081', qty : 10, po_qty : 1757 },     // not in the GSL order
        { po_id : 78365, order_code : '26SPJCP081', qty : 1807, po_qty : 1758 },
        { po_id : 900, order_code : '26OTHER001', qty : 50, po_qty : 100 }
    ];
    const held = new Map([['26SPJCP081', new Map([[78366, 3488], [78365, 1758]])]]);
    const out = scopeToList(erp, held);
    assert.deepEqual(out.map(r => [r.po_id, r.qty, r.po_qty]), [[78366, 3565, 3488], [78365, 1807, 1758], [900, 50, 100]]);
});

test('an order with no GSL rows, or nothing held at all, is left as the ERP has it', () => {
    const erp = [{ po_id : 1, order_code : 'A', qty : 5, po_qty : 10 }];
    assert.equal(scopeToList(erp, new Map()), erp);
    assert.deepEqual(scopeToList(erp, new Map([['B', new Map([[9, 1]])]])), erp);
    assert.deepEqual(scopeToList(erp, new Map([['A', new Map()]])), erp);
});
