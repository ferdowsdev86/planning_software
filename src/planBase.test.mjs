import test from 'node:test';
import assert from 'node:assert/strict';
import { planBaseFrom, planBaseValid, stablePlanMap, belowZero, fitPlanToQty } from './planBase.mjs';
import { spillSurplus } from './prodSpill.mjs';
import { lineDayRows, lineDayView } from './orderLines.mjs';

const AT = Date.parse('2027-01-09T09:30:00');
const DAYS = [{ ymd : '2027-01-08', q : 0, off : true }, { ymd : '2027-01-09', q : 405 }, { ymd : '2027-01-10', q : 874 }, { ymd : '2027-01-11', q : 1319 }];

test('26H1LEV940: the plan kept before production adds up to the strip (2,598)', () => {
    const base = planBaseFrom(DAYS, 2598, AT);
    assert.deepEqual(base.days, { '2027-01-09' : 405, '2027-01-10' : 874, '2027-01-11' : 1319 });
    assert.equal(planBaseValid(base, 2598, AT), true);
});

test('a plan that does not add up to the strip is not kept', () => {
    assert.equal(planBaseFrom(DAYS.slice(0, 3), 2598, AT), null);
    assert.equal(planBaseFrom([], 2598, AT), null);
});

test('the kept plan is void once the strip is moved or its quantity changes', () => {
    const base = planBaseFrom(DAYS, 2598, AT);
    assert.equal(planBaseValid(base, 2598, AT + 30000), true);          // saved to the minute
    assert.equal(planBaseValid(base, 2598, AT + 3600000), false);       // moved by the planner / pushed
    assert.equal(planBaseValid(base, 2000, AT), false);                 // re-sized
    assert.equal(planBaseValid(null, 2598, AT), false);
    assert.equal(planBaseValid({ at : AT, qty : 2598 }, 2598, AT), false);
});

test('Plan qty stays 405 / 874 / 1,319 — a day the rest moved to has no plan figure (was 569 → total 3,167)', () => {
    const base = planBaseFrom(DAYS, 2598, AT);
    const map = stablePlanMap(base, [{ ymd : '2027-01-10' }, { ymd : '2027-01-11' }, { ymd : '2027-01-12' }, { ymd : '2027-01-13', off : true }]);
    assert.deepEqual(map['2027-01-10'], { q : 874, off : false });
    assert.deepEqual(map['2027-01-12'], { q : 0, off : false });
    assert.deepEqual(map['2027-01-13'], { q : 0, off : true });
    assert.equal(Object.values(map).reduce((a, d) => a + d.q, 0), 2598);
});

test('a correction never takes more than the strip made', () => {
    const rows = [{ stripId : 'db-1', prodQty : 1000 }, { stripId : 'db-1', prodQty : -1000 }, { stripId : 'db-2', prodQty : '' }];
    assert.deepEqual(belowZero(rows, ['db-1']), []);
    rows[1].prodQty = -1200;
    assert.deepEqual(belowZero(rows, ['db-1']), [{ stripId : 'db-1', total : -200 }]);
    assert.deepEqual(belowZero(rows, ['db-2']), []);
});

test('-1000 is saved as typed (it was saved as 0) and nothing spills', () => {
    const r = spillSurplus({
        entries : [{ stripId : 'db-1', d : '2027-01-11', qty : -1000 }],
        strips  : [{ id : 'db-1', qty : 2598, lineKey : 'c20', start : 1 }, { id : 'db-2', qty : 500, lineKey : 'c20', start : 2 }],
        store   : { 'db-1' : { '2027-01-10' : 1000 } }
    });
    assert.deepEqual(r.rows, [{ stripId : 'db-1', d : '2027-01-11', qty : -1000 }]);
    assert.deepEqual(r.moved, []);
});

test('the dialog: 1,000 then -1,000 → Cum. actual 0, the row reads Correction, plan total 2,598', () => {
    const base = planBaseFrom(DAYS, 2598, AT);
    const rows = lineDayRows({
        strips : [{ id : 'db-1', plan : stablePlanMap(base, []), actual : {
            '2027-01-10' : { qty : 1000, manual : true, lines : [] }, '2027-01-11' : { qty : -1000, manual : true, lines : [] } } }],
        today : '2026-12-28'
    });
    const v = lineDayView(rows, '2026-12-28');
    assert.equal(v.act, 0);
    assert.equal(v.plan, 2598);
    assert.equal(rows.find(r => r.d === '2027-01-11').status, 'Correction');
    assert.equal(rows.find(r => r.d === '2027-01-11').prodQty, -1000);
});

test('26H1LEV940 after a reload: 874 + 1,319 + 569 = 2,762 becomes 874 / 1,319 / 405 = 2,598', () => {
    const m = fitPlanToQty({ '2027-01-10' : { q : 874, off : false }, '2027-01-11' : { q : 1319, off : false }, '2027-01-12' : { q : 569, off : false } },
        2598, ['2027-01-10', '2027-01-11']);
    assert.deepEqual(Object.values(m).map(d => d.q), [874, 1319, 405]);
});

test('a plan that already adds up is left as it is; a short one is completed on its last working day', () => {
    const ok = { a : { q : 405, off : false }, b : { q : 0, off : true }, c : { q : 2193, off : false } };
    assert.deepEqual(fitPlanToQty(ok, 2598, []), ok);
    const short = fitPlanToQty({ a : { q : 400, off : false }, b : { q : 100, off : false }, c : { q : 0, off : true } }, 600, ['a']);
    assert.deepEqual(short, { a : { q : 400, off : false }, b : { q : 200, off : false }, c : { q : 0, off : true } });
    assert.equal(Object.values(fitPlanToQty({ a : { q : 900, off : false }, b : { q : 900, off : false } }, 1000, ['a', 'b'])).reduce((t, d) => t + d.q, 0), 1000);
});
