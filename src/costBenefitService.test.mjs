import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCostBenefit, changeoversOf, CPM_BUDGET, CM_ADJ_PCT } from './costBenefitService.mjs';

test('defaults are the sheet\'s: CPM 0.0466, CM = ERP + 20 %', () => {
    assert.equal(CPM_BUDGET, 0.0466);
    assert.equal(CM_ADJ_PCT, 20);
});

test('one line: the planner\'s worked example (60 people × 10 h, SMV 20, 1,200 pcs, CM 90, cost 90,000)', () => {
    // man-minutes 36,000 · CPM 2.50 → cost 90,000 · earning 108,000 · contribution 18,000
    // cost / pc 75 · break-even 1,000 pcs · efficiency 66.67 %
    const m = buildCostBenefit([{ floor : 'F', line : 'L1', manpower : 60, manHours : 600, changeovers : 1,
        orders : [{ qty : 1200, smv : 20, cm : 90 }] }], { cpm : 2.5, cmAdjPct : 0 });
    const r = m.groups[0].rows[0];
    assert.equal(r.manHours, 600);
    assert.equal(r.sah, 400);
    assert.equal(r.eff, 67);
    assert.equal(r.cost, 90000);
    assert.equal(r.cmEarn, 108000);
    assert.equal(r.profit, 18000);
    assert.equal(r.costPerPc, 75);
    assert.equal(r.cmPerPc, 90);
    assert.equal(r.breakEvenQty, 1000);
    assert.equal(r.earnedPerMin, 3);
    assert.equal(r.noCmQty, 0);
});

test('the sheet\'s Line 01+02: 34,368 manhours, 23,373 SAH → 68 %, cost ≈ 96 k, earned per man-minute 0.0428', () => {
    // 44,191 pcs at an average SMV giving 23,373 SAH and a CM giving $88,194 with the 20 % on top
    const qty = 44191, smv = 23373 * 60 / qty, cm = 88194 / 1.2 / qty;
    const m = buildCostBenefit([{ floor : '4th Floor', line : 'Line 01+02', manpower : 96, manHours : 34368, changeovers : 3,
        orders : [{ qty, smv, cm }] }]);
    const r = m.groups[0].rows[0];
    assert.equal(r.sah, 23373);
    assert.equal(r.eff, 68);
    assert.equal(r.cost, Math.round(34368 * 60 * 0.0466));     // 96,093 (the sheet's 96,163 uses an unrounded CPM)
    assert.equal(r.cmEarn, 88194);
    assert.equal(r.profit, 88194 - r.cost);
    assert.ok(r.profit < 0);
    assert.equal(r.earnedPerMin, 0.0428);
    assert.equal(r.changeovers, 3);
});

test('several orders: each with its OWN CM; an order without a CM earns nothing and is counted', () => {
    const m = buildCostBenefit([{ floor : 'F', line : 'L1', manpower : 10, manHours : 100, changeovers : 2,
        orders : [{ qty : 100, smv : 30, cm : 2 }, { qty : 200, smv : 15, cm : 1 }, { qty : 50, smv : 30, cm : null }, { qty : 0, smv : 9, cm : 9 }] }],
    { cpm : 0.05, cmAdjPct : 20 });
    const r = m.groups[0].rows[0];
    assert.equal(r.planQty, 350);
    assert.equal(r.sah, 125);                       // 50 + 50 + 25
    assert.equal(r.cmEarn, 480);                    // (200 + 200) × 1.2
    assert.equal(r.noCmQty, 50);
    assert.equal(r.cost, 300);
    assert.equal(r.profit, 180);
    assert.equal(r.cmPerPc, 1.6);                   // 480 ÷ 300 pcs that carry a CM
    assert.equal(r.breakEvenQty, 188);              // 300 ÷ 1.6, rounded up
    assert.equal(r.costPerPc, 0.86);
});

test('floor sub-totals and the grand total are recomputed from the sums; an idle line is all cost', () => {
    const m = buildCostBenefit([
        { floor : 'A', line : 'L1', manpower : 10, manHours : 100, changeovers : 1, orders : [{ qty : 300, smv : 16, cm : 1 }] },
        { floor : 'A', line : 'L2', manpower : 20, manHours : 200, changeovers : 0, orders : [] },
        { floor : 'B', line : 'L3', manpower : 30, manHours : 300, changeovers : 2, orders : [{ qty : 900, smv : 16, cm : 2 }] }
    ], { cpm : 0.05, cmAdjPct : 0 });
    const [a, b] = m.groups;
    const idle = a.rows[1];
    assert.equal(idle.cost, 600);
    assert.equal(idle.cmEarn, 0);
    assert.equal(idle.profit, -600);
    assert.equal(idle.costPerPc, null);
    assert.equal(idle.breakEvenQty, null);
    assert.equal(a.sub.manpower, 30);
    assert.equal(a.sub.manHours, 300);
    assert.equal(a.sub.eff, 27);                    // 80 SAH ÷ 300 h — not the average of 80 % and 0 %
    assert.equal(a.sub.cost, 900);
    assert.equal(a.sub.profit, 300 - 900);
    assert.equal(b.sub.profit, 1800 - 900);
    assert.equal(m.grand.manpower, 60);
    assert.equal(m.grand.planQty, 1200);
    assert.equal(m.grand.changeovers, 3);
    assert.equal(m.grand.cost, 1800);
    assert.equal(m.grand.cmEarn, 2100);
    assert.equal(m.grand.profit, a.sub.profit + b.sub.profit);
    assert.equal(m.grand.eff, 53);                  // 320 SAH ÷ 600 h
});

test('changeovers: strips that start in the range on another style than the one before', () => {
    const D = d => +new Date(2026, 11, d);
    const rows = [
        { start : D(28) - 86400000 * 30, style : 'A' },   // running since before the range
        { start : D(3),  style : 'A' },                    // same style goes on → none
        { start : D(9),  style : 'B' },                    // → 1
        { start : D(15), style : 'b ' },                   // same style, other spelling → none
        { start : D(20), style : 'A' }                     // back to A → 2
    ];
    assert.equal(changeoversOf(rows, D(1), D(31)), 2);
    assert.equal(changeoversOf([{ start : D(5), style : 'A' }], D(1), D(31)), 1);   // a new style comes onto the line
    assert.equal(changeoversOf([{ start : D(5), style : 'A' }], D(6), D(31)), 0);
    assert.equal(changeoversOf([], D(1), D(31)), 0);
});

test('empty input', () => {
    const m = buildCostBenefit([]);
    assert.deepEqual(m.groups, []);
    assert.equal(m.grand.cost, 0);
    assert.equal(m.grand.profit, 0);
});
