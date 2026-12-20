import test from 'node:test';
import assert from 'node:assert/strict';
import { sahOfDays, dailySahMatrix, sahCell, sahTotal } from './dailySah.mjs';

test('sahOfDays: pieces × SMV ÷ 60 per day, empty days dropped', () => {
    assert.deepEqual(sahOfDays({ '2026-12-01' : 600, '2026-12-02' : 0 }, 12), { '2026-12-01' : 120 });
    assert.deepEqual(sahOfDays(null, 12), {});
    assert.deepEqual(sahOfDays({ a : 100 }, 0), {});
});

test('dailySahMatrix: line totals, AVG over WORKING days, floor sub-totals and grand total', () => {
    const keys = ['d1', 'd2', 'd3'];          // d2 is an off day: no SAH on it
    const m = dailySahMatrix({
        keys, workDays : 2,
        lines : [
            { floor : 'Unit-1', line : 'Line 05', manpower : 45, days : { d1 : 200, d3 : 363 } },
            { floor : 'Unit-1', line : 'Line 10', manpower : 45, days : { d1 : 162 } },
            { floor : 'Unit-2', line : 'Line 21', manpower : 47, days : { d1 : 263, d3 : 427, d9 : 999 } }
        ]
    });
    assert.equal(m.floors.length, 2);
    const [u1, u2] = m.floors;
    assert.equal(u1.lines[0].total, 563);
    assert.equal(u1.lines[0].avg, 281.5);
    assert.equal(u1.lines[1].total, 162);
    assert.equal(u1.lines[1].avg, 81, 'an idle working day still counts in the average');
    assert.deepEqual(u1.sub.days, { d1 : 362, d3 : 363 });
    assert.equal(u1.sub.manpower, 90);
    assert.equal(u1.sub.total, 725);
    assert.equal(u2.lines[0].total, 690, 'a day outside the columns shown is not counted');
    assert.equal(m.grand.manpower, 137);
    assert.deepEqual(m.grand.days, { d1 : 625, d3 : 790 });
    assert.equal(m.grand.total, 1415);
    assert.equal(m.grand.avg, 707.5);
    // the grand total is the sum of the sub-totals, column by column
    assert.equal(u1.sub.total + u2.sub.total, m.grand.total);
});

test('dailySahMatrix: a line with its own off days averages over its own working days', () => {
    const m = dailySahMatrix({
        keys : ['d1', 'd2'], workDays : 2,
        lines : [{ floor : 'F', line : 'L1', manpower : 10, days : { d1 : 100 }, workDays : 1 }]
    });
    assert.equal(m.floors[0].lines[0].avg, 100);
    assert.equal(m.grand.avg, 50);
});

test('dailySahMatrix: nothing planned / no working day → zeros, no NaN', () => {
    const m = dailySahMatrix({ keys : ['d1'], workDays : 0, lines : [{ floor : 'F', line : 'L1', manpower : 10, days : {} }] });
    assert.equal(m.floors[0].lines[0].total, 0);
    assert.equal(m.floors[0].lines[0].avg, 0);
    assert.equal(m.grand.avg, 0);
    assert.deepEqual(dailySahMatrix(), { floors : [], grand : { manpower : 0, days : {}, total : 0, avg : 0 } });
});

test('the sheet\'s own figures: Line 01+02, 23,373.1 SAH over 29 working days = 806.0', () => {
    const m = dailySahMatrix({ keys : ['x'], workDays : 29, lines : [{ floor : 'Unit-1', line : 'Line 01+02', manpower : 96, days : { x : 23373.1 } }] });
    assert.equal(sahTotal(m.floors[0].lines[0].total), '23,373.1');
    assert.equal(sahTotal(m.floors[0].lines[0].avg), '806.0');
    assert.equal(sahCell(783.6), '784');
    assert.equal(sahCell(0), '-');
    assert.equal(sahCell(undefined), '-');
});
