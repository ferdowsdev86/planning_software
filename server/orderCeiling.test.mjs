import test from 'node:test';
import assert from 'node:assert/strict';
import { stripDead, orderCeilings, topUpGap } from './orderCeiling.mjs';

test('a strip is dead only when every row it stands on is dead', () => {
    const dead = new Set([1, 2]);
    assert.equal(stripDead([1, 2], dead), true);
    assert.equal(stripDead([1, 3], dead), false);
    assert.equal(stripDead([], dead), false);          // a projection strip: no rows
});

test('27SPJCP024: MBM board — the order is 6,754, nothing live stands elsewhere', () => {
    const dead = new Set([468, 668, 669]);             // the POs the ERP deleted on 27/11
    const strips = [
        { id : 51586, code : 'A', rows : [644], qty : 2823, here : true, board : true },
        { id : 50152, code : 'A', rows : [645], qty : 207, here : true, board : true },
        { id : 50158, code : 'A', rows : [644, 643], qty : 3927, here : true, board : true },
        { id : 12943, code : 'A', rows : [468, 642, 669, 668], qty : 6956, here : true, board : true },
        { id : 12942, code : 'A', rows : [468, 669], qty : 3927, here : false, board : true },   // CEIL Holding Row
        { id : 20499, code : 'A', rows : [668], qty : 207, here : false, board : true },
        { id : 51515, code : 'A', rows : [669], qty : 207, here : false, board : true }
    ];
    const out = orderCeilings({ strips, orderQty : new Map([['A', 6754]]), dead });
    assert.equal(out.size, 4);
    assert.deepEqual(out.get(12943), { orderQty : 6754, dead : false, elsewhere : 0 });
});

test('27SPJCP024: CEIL board — its three strips are dead, MBM holds the order', () => {
    const dead = new Set([468, 668, 669]);
    const strips = [
        { id : 51586, code : 'A', rows : [644], qty : 2823, here : false, board : true },
        { id : 12943, code : 'A', rows : [468, 642], qty : 6956, here : false, board : true },
        { id : 12942, code : 'A', rows : [468, 669], qty : 3927, here : true, board : true },
        { id : 20499, code : 'A', rows : [668], qty : 207, here : true, board : true }
    ];
    const out = orderCeilings({ strips, orderQty : new Map([['A', 6754]]), dead });
    assert.deepEqual(out.get(12942), { orderQty : 6754, dead : true, elsewhere : 9779 });
    assert.deepEqual(out.get(20499), { orderQty : 6754, dead : true, elsewhere : 9779 });
});

test('a strip on a unit without a board never counts as standing elsewhere', () => {
    const strips = [
        { id : 1, code : 'A', rows : [10], qty : 500, here : true, board : true },
        { id : 2, code : 'A', rows : [11], qty : 900, here : false, board : false }
    ];
    assert.equal(orderCeilings({ strips, orderQty : new Map([['A', 1000]]) }).get(1).elsewhere, 0);
});

test('an order the ERP gives no quantity for gets no ceiling', () => {
    const strips = [{ id : 1, code : 'GSL-1', rows : [10], qty : 500, here : true, board : true }];
    assert.equal(orderCeilings({ strips, orderQty : new Map() }).size, 0);
});

test('top-up gap: 27H1LEV052 — the Holding Row strips count, nothing is missing', () => {
    // order 10,719 → plan 11,041; line strip 3,425, parked 643 + five rest strips 6,973
    assert.equal(topUpGap({ rowsPlan : 11041, orderQty : 10719, barQty : 3425 + 643 + 6973 }), 0);
    // the old arithmetic saw only the line strip: a 7,616-pc top-up for pieces already parked
    assert.equal(topUpGap({ rowsPlan : 11041, orderQty : 10719, barQty : 3425 }), 7616);
});

test('top-up gap: rows of deleted POs never raise it above the ERP order quantity', () => {
    // 27SPJCP024: rows add up to 10,768 (→ 11,091 plan), the order is 6,754 (→ 6,957)
    assert.equal(topUpGap({ rowsPlan : 11091, orderQty : 6754, barQty : 6957 }), 0);
    assert.equal(topUpGap({ rowsPlan : 11091, orderQty : null, barQty : 6957 }), 4134);
    // sewn off the strips is not missing either
    assert.equal(topUpGap({ rowsPlan : 15450, orderQty : 15000, barQty : 7657, offBoardSewn : 6585 }), 1208);
});
