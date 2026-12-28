import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effPct, lineEffDays, colSum } from './planEffService.mjs';

test('the planner\'s check: 1,561 pcs × SMV 23 on 64 people × 11 h = 85 %', () => {
    const r = lineEffDays({ manpower : 64, hours : { '2027-01-02' : 11 }, rows : [{ days : { '2027-01-02' : 1561 }, smv : 23, eff : 85 }] });
    assert.equal(Math.round(r.sah * 60), 35903);
    assert.equal(r.mh, 704);
    assert.equal(effPct(r.sah, r.mh), 85);
});

test('man hours only on the days with a plan, once per line-day', () => {
    const r = lineEffDays({
        manpower : 50, hours : { d1 : 10, d2 : 10, d3 : 10 },
        rows : [{ days : { d1 : 600 }, smv : 30, eff : 60 }, { days : { d1 : 300, d3 : 500 }, smv : 20, eff : 50 }]
    });
    assert.deepEqual(Object.keys(r.dayMh).sort(), ['d1', 'd3']);   // d2: no plan, no hours
    assert.equal(r.mh, 1000);                                        // 500 + 500, d1 counted once
    assert.equal(r.sah, 300 + 100 + 500 / 3);
    // d1's 500 man hours shared by the hours each strip needs: 500 vs 200
    assert.ok(Math.abs(r.rows[0].mh - 500 * 500 / 700) < 1e-9);
    assert.ok(Math.abs(r.rows[0].mh + r.rows[1].mh - 1000) < 1e-9);
});

test('days outside the report range carry nothing; a half day reads lower', () => {
    const r = lineEffDays({
        manpower : 64, hours : { '2026-12-31' : 11, '2027-01-01' : 11 },
        rows : [{ days : { '2026-12-31' : 1561, '2027-01-01' : 780 }, smv : 23, eff : 85 }],
        inRange : k => k >= '2027-01-01'
    });
    assert.equal(r.mh, 704);
    assert.equal(effPct(r.sah, r.mh), 42);
});

test('effPct and colSum', () => {
    assert.equal(effPct(10, 0), 0);
    assert.equal(colSum({ '2027-01-02' : 3, '2027-01-03' : 4, '2027-02-01' : 9 }, '2027-01'), 7);
    assert.equal(colSum({ '2027-01-02' : 3 }, '2027-01-02'), 3);
    assert.equal(colSum(null, '2027-01'), 0);
});
