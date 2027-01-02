import test from 'node:test';
import assert from 'node:assert/strict';
import { monthlyOrders, monthlySummary, lateTotals, latePieces } from './monthlyLatePlan.mjs';

const a = { code: 'A', ship: '2027-01-12', buyer: 'Buyer', base: 100 };
test('Only targets after the full sewing close day are late', () => {
    const day = d => new Date(2027,0,d,12);
    assert.equal(latePieces([1,2,3,4].map(d => ({date: day(d), q: 10*d})), new Date(2027,0,2,23,59,59,999)),70);
});
test('Original and linked strips share one unit allocation, even with a larger ERP header', () => {
    const [m] = monthlySummary(monthlyOrders([
        {...a, allocation: 200, header: 900, line: '1', plan: 103, late: 17},
        {...a, allocation: 200, line: '2', plan: 103, late: 103},
        {...a, code: 'Holding'}, {...a, code: 'Unplanned'}
    ]));
    assert.deepEqual([m.orders,m.delayed,m.qty,m.plan,m.late,m.pct],[3,1,400,206,120,30]);
    assert.equal(m.details[0].lines,'1, 2');
});
test('Month splits reconcile to header and grand total uses pieces and distinct orders', () => {
    const rows = monthlyOrders([
        {...a, header: 301, line: '1', plan: 103, late: 40},
        {...a, header: 301, base: 200, ship: '2027-02-01'},
        {...a, code: 'B', ship: '2027-02-02', base: 99}
    ]);
    const [jan,feb] = monthlySummary(rows);
    assert.deepEqual([jan.qty,jan.pct,feb.qty,feb.pct],[100,40,300,0]);
    assert.deepEqual(lateTotals(rows),{orders:2,delayed:1,qty:400,plan:103,late:40,pct:10,orderPct:50});
});
test('Allowance stays in late plan and absent demand has no rate', () => {
    assert.equal(lateTotals(monthlyOrders([{...a,line:'1',plan:103,late:103}])).pct,103);
    assert.equal(lateTotals([]).pct,null);
});
