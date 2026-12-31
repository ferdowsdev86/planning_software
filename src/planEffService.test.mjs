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

// ---- Buyer wise / Product wise plan qty: one grouping, any key ----
{
    const { planGroupRows, occPct } = await import('./planEffService.mjs');
    const rows = [
        { buyer : 'JCP',  itemName : '5 PKT',  planQty : 1000, smv : 24, sahR : 400, mhR : 500 },
        { buyer : 'JCP',  itemName : 'Shorts', planQty :  600, smv : 12, sahR : 120, mhR : 200 },
        { buyer : 'LEVI', itemName : '5 PKT',  planQty :  500, smv : 30, sahR : 250, mhR : 300 },
        { buyer : '',     itemName : '—',      planQty :  100, smv :  6, sahR :  10, mhR :  40 },
        { buyer : 'LEVI', itemName : '_Default', planQty : 50, smv : 12, sahR :  10, mhR :  20 }
    ];
    test('planGroupRows: product rows — qty, SAH, eff and load per product, largest first', () => {
        const p = planGroupRows(rows, r => r.itemName);
        assert.deepEqual(p.map(x => x.key), ['5 PKT', 'Shorts', '—']);
        assert.deepEqual(p[0], { key : '5 PKT', qty : 1500, sah : 650, eff : 81, load : 800 });   // 650 SAH ÷ 800 mh
        assert.deepEqual(p[1], { key : 'Shorts', qty : 600, sah : 120, eff : 60, load : 200 });
        // no product and the profile's '_Default' share the one '—' row
        assert.deepEqual(p[2], { key : '—', qty : 150, sah : 20, eff : 33, load : 60 });
    });
    test('planGroupRows: buyer and product tables add up to the same totals', () => {
        const b = planGroupRows(rows, r => r.buyer), p = planGroupRows(rows, r => r.itemName);
        assert.deepEqual(b.map(x => x.key), ['JCP', 'LEVI', '—']);
        const sum = (a, f) => a.reduce((t, x) => t + x[f], 0);
        for (const f of ['qty', 'load']) assert.equal(sum(b, f), sum(p, f));
        assert.equal(sum(p, 'qty'), 2250);
        assert.equal(sum(p, 'load'), 1060);
        // Occupied % of the rows adds up to Load % (1,060 of 2,000 man hours)
        assert.equal(occPct(1060, 2000), 53);
        assert.ok(Math.abs(sum(p.map(x => ({ o : occPct(x.load, 2000) })), 'o') - 53) < 0.11);
    });
    test('occPct: one decimal, null without a capacity', () => {
        assert.equal(occPct(279, 1000), 27.9);
        assert.equal(occPct(100, 0), null);
        assert.deepEqual(planGroupRows([], r => r.buyer), []);
    });
}
