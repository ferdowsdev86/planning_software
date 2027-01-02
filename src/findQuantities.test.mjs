import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesOrder, demandSummary, planBalance, carryBox } from './findQuantities.mjs';

const mr = { code : '27SPJCP010', header : 43349, erpOutput : 42 };
const os = { code : 'GSL-251531', parent : mr.code, header : 37349 };
test('27SUNAU012 and GSL-251511 both find the same AQL strip without a toggle', () => {
    const code = 'GSL-251511', parent = '27SUNAU012';
    const match = v => v === parent;
    assert.ok(matchesOrder(match, code, {}, { twin : parent }, 3));
    assert.ok(matchesOrder(match, code, {}, parent, false));
    assert.ok(matchesOrder(match, code, { os : { mbm : parent, code } }));
    assert.ok(matchesOrder(match, code, { unitAllocation : { parent } }));
    assert.ok(matchesOrder(v => v === code, code, {}));
    assert.ok(matchesOrder(v => v === code, parent, { os : { code, mbm : parent } }));
    assert.ok(matchesOrder(v => v === 'PO2', code, { poList : ['PO1','PO2'] }));
    assert.ok(matchesOrder(null, code, {}));
});
test('reverse lookup stays on the selected board and never matches unrelated GSL siblings', () => {
    const info = { osOrders : [1,2,3].map(unit => ({ unit, code : 'GSL-' + unit })) };
    for (const unit of [1,2,3]) {
        const match = v => v === 'GSL-' + unit;
        assert.ok(matchesOrder(match, mr.code, {}, info, unit));
        assert.ok(!matchesOrder(match, mr.code, {}, info, unit % 3 + 1));
    }
    assert.ok(!matchesOrder(v => v === os.code, mr.code, { os : { code : os.code, unit : 2 } }, {}, 1));
    const row = { unitAllocation : { parent : mr.code, codes : [mr.code, os.code, 'GSL-2'] } };
    assert.ok(matchesOrder(v => v === os.code, mr.code, row));
    assert.ok(!matchesOrder(v => v === 'GSL-2', os.code, row));
    assert.ok(matchesOrder(v => /^27SP.*010$/i.test(v), os.code, row));
});
test('27SPJCP010 and GSL-251531 do not make an 80,698 piece order', () => {
    assert.equal(demandSummary([os,mr,mr]).qty,43349);
    assert.equal(demandSummary([os]).qty,37349);
    assert.equal(demandSummary([mr,mr]).output,42);
    assert.equal(demandSummary([mr,os]).linked,1);
    assert.equal(demandSummary([mr,os]).qty,43349);
});
test('27SUJCP008 uses ERP header despite overlapping PO shares', () => {
    const r = { code : '27SUJCP008', header : 24333, erpOutput : 11492 };
    const d = demandSummary([{ ...r, po : 'a', orderQty : 20000 },{ ...r, po : 'b', orderQty : 4744 }]);
    assert.equal(d.qty,24333);
    assert.equal(d.output,11492);
    assert.deepEqual(planBalance([{ qty : 24695, done : 8347 }, { qty : 640, hold : true }]),
        { remain : 16988, onLineRemain : 16348, holdRemain : 640, offRemain : 0 });
});
test('27H2LEV229 200+2000 is 2266 including allowance. Unplanned is separate', () => {
    const strips = [{ qty : 206 },{ qty : 2060, hold : true }];
    assert.deepEqual(planBalance(strips),{ remain : 2266, onLineRemain : 206, holdRemain : 2060, offRemain : 0 });
    assert.equal(planBalance([...strips,{ off : true, qty : 50 }]).onLineRemain,206);
});
test('pointer carries a 12px strip at its original size even on a slower line', () => {
    const target = { width : 80, height : 40, valid : true };
    assert.deepEqual(carryBox(target,{ width : 12, height : 18 },100,60,3,4),
        { valid : true, width : 12, height : 18, left : 97, top : 56 });
    assert.equal(target.width,80);
});
