import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesOrder, demandSummary, planBalance, carryBox } from './findQuantities.mjs';

const mr = { code : '27SPJCP010', header : 43349, erpOutput : 42 };
const os = { code : 'GSL-251531', parent : mr.code, header : 37349 };
test('Find by MBM excludes related GSL until requested and keeps direct PO matches', () => {
    const m = v => v === mr.code;
    assert.equal(matchesOrder(m, mr.code, {}, null, false), true);
    assert.equal(matchesOrder(m, os.code, {}, mr.code, false), false);
    assert.equal(matchesOrder(m, os.code, {}, mr.code, true), true);
    assert.equal(matchesOrder(m, os.code, { poList : [mr.code] }, null, false), true);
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
