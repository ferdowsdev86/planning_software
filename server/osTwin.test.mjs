import test from 'node:test';
import assert from 'node:assert/strict';
import { osPlannedByPo, takeFromMrRows } from './osTwin.mjs';
import { planDedupe } from '../src/dedupeService.mjs';

// 26FAJCP050: 8 POs, 9,784 pcs; GSL-251391 holds six of them (6,552)
const MR = [[1, 76187, 1212], [2, 76188, 1512], [3, 76189, 708], [4, 76190, 912], [5, 76191, 1804], [6, 76192, 1428], [7, 76193, 1008], [8, 76194, 1200]]
    .map(([id, po, qty]) => ({ id, po, qty, code : '26FAJCP050' }));
const GSL = [
    { carried : 4344, rows : [{ po : 76190, qty : 912 }, { po : 76189, qty : 708 }, { po : 76188, qty : 1512 }, { po : 76187, qty : 1212 }] },
    { carried : 1200, rows : [{ po : 76194, qty : 1200 }] },
    { carried : 1008, rows : [{ po : 76193, qty : 1008 }] }
];

test('the GSL strips take their PO pieces off the MBM rows', () => {
    const { byRow, byOrder } = takeFromMrRows(MR, osPlannedByPo(GSL));
    assert.deepEqual([...byRow.keys()].sort(), [1, 2, 3, 4, 7, 8]);
    assert.equal(byRow.get(8), 1200);
    assert.equal(byOrder.get('26FAJCP050'), 6552);
    // a PO with sewing output is left alone
    const sewn = takeFromMrRows(MR.map(r => r.po === 76194 ? { ...r, sewn : 10 } : r), osPlannedByPo(GSL));
    assert.equal(sewn.byRow.has(8), false);
    assert.equal(sewn.byOrder.get('26FAJCP050'), 5352);
    // no GSL strip on a board yet → nothing is taken
    assert.equal(takeFromMrRows(MR, osPlannedByPo([])).byRow.size, 0);
});

test('26FAJCP050: the old MBM strips are cut to the 3,232 pcs the GSL order does not hold', () => {
    const { byRow, byOrder } = takeFromMrRows(MR, osPlannedByPo(GSL));
    const row = id => { const r = MR.find(x => x.id === id); const os = byRow.get(id) || 0; return { id, qty : r.qty, ...(os ? { cap : r.qty - os } : {}) }; };
    const need = Math.round((9784 - byOrder.get('26FAJCP050')) * 1.03);
    const out = planDedupe({ need, factor : 1.03, bars : [
        { key : 'a', qty : 4474, past : true, start : 1, rows : [row(4), row(2), row(3), row(1)] },
        { key : 'b', qty : 3745, past : true, start : 2, rows : [row(8), row(6), row(7)] },
        { key : 'c', qty : 1858, past : true, start : 3, rows : [row(5)] }
    ] });
    const by = new Map(out.changes.map(c => [c.key, c]));
    assert.equal(by.get('a').qty, 0);                       // wholly the GSL order's
    assert.ok(Math.abs(by.get('b').qty - 1471) <= 2);       // keeps PO 76192 only
    assert.deepEqual(by.get('b').rows, [6]);
    assert.equal(by.has('c'), false);                       // not the GSL order's
    // an order handed over completely: its old strip goes
    const all = planDedupe({ need : 0, factor : 1.03, bars : [{ key : 'x', qty : 6129, rows : [{ id : 1, qty : 5950, cap : 0 }] }] });
    assert.deepEqual(all.changes, [{ key : 'x', qty : 0 }]);
    // …unless it has production: never below what is made
    const made = planDedupe({ need : 0, factor : 1.03, bars : [{ key : 'x', qty : 6129, min : 400, rows : [{ id : 1, qty : 5950, cap : 0 }] }] });
    assert.equal(made.changes[0].qty, 400);
});
