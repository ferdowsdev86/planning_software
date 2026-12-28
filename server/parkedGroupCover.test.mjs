import test from 'node:test';
import assert from 'node:assert/strict';
import { idListOf, groupHeldRows, ordersCarriedInFull } from './parkedGroupCover.mjs';

const M = o => new Map(Object.entries(o).map(([k, v]) => [Number(k), v]));

test('27SUNAU012: the member rows of a parked group strip are carried — none is stranded', () => {
    const ids = [60414306, 60414468, 60414274, 60414246, 60414309, 60414284, 60414452, 60414249, 60414287, 60414261, 60414455, 60414300, 60414265];
    const qty = [135, 1085, 1050, 171, 1064, 205, 172, 2256, 966, 226, 986, 214, 600];   // 9,130 pcs
    const qtyOf = new Map(ids.map((id, i) => [id, qty[i]]));
    const held = groupHeldRows([{ planned_quantity : '9405.00', notes : JSON.stringify({ parked : true, idList : ids }) }], { qtyOf });
    assert.deepEqual([...held].sort(), [...ids].sort());
});

test('a group split in two pieces (one on a line, one parked) adds up together', () => {
    const notes = JSON.stringify({ idList : [1, 2] });
    const held = groupHeldRows([{ planned_quantity : 600, notes }, { planned_quantity : 430, notes }], { qtyOf : M({ 1 : 500, 2 : 500 }) });
    assert.deepEqual([...held].sort(), [1, 2]);
});

test('26SPNAU027: one strip left of a cancelled group does not hold the whole group', () => {
    const held = groupHeldRows([{ planned_quantity : 3378, notes : { idList : [1, 2, 3, 4] } }],
        { qtyOf : M({ 1 : 3280, 2 : 4000, 3 : 4000, 4 : 3720 }) });
    assert.equal(held.size, 0);
});

test('sewn output counts towards the group: a strip cut by production still holds its rows', () => {
    const held = groupHeldRows([{ planned_quantity : 400, notes : { idList : [1, 2] } }],
        { qtyOf : M({ 1 : 500, 2 : 500 }), sewnOf : M({ 1 : 500, 2 : 100 }) });
    assert.deepEqual([...held].sort(), [1, 2]);
});

test('strips without a group, and malformed notes, hold nothing', () => {
    assert.equal(groupHeldRows([{ planned_quantity : 900, notes : '{"parked":true}' }, { planned_quantity : 5, notes : 'not json' },
        { planned_quantity : 5, notes : null }, { planned_quantity : 5, notes : '[1,2]' }], { qtyOf : M({ 1 : 10 }) }).size, 0);
    assert.deepEqual(idListOf('{"idList":["7","7",0,"x",8]}'), [7, 8]);
    assert.equal(groupHeldRows(null).size, 0);
});


test('an order whose strips carry its plan quantity has no stranded row (26SUJCP022)', () => {
    // 11,010 pcs → plan 11,340: 5,671 + 5,669 on two lines, shared out off the rows
    const plan = new Map([['26SUJCP022', 518 + 254 + 6998 + 3570], ['SHORT', 15450], ['NOBAR', 500]]);
    const bars = new Map([['26SUJCP022', 5671 + 5669], ['SHORT', 7657]]);
    assert.deepEqual([...ordersCarriedInFull(plan, bars)], ['26SUJCP022']);
    // rounding of the + 3 % over several strips is not a shortfall; a real gap is
    assert.ok(ordersCarriedInFull(new Map([['A', 11340]]), new Map([['A', 11200]])).has('A'));
    assert.ok(!ordersCarriedInFull(new Map([['A', 11340]]), new Map([['A', 11100]])).has('A'));
});
