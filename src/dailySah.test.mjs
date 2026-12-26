import test from 'node:test';
import assert from 'node:assert/strict';
import { sahOfDays, sahOfLineDay, stripDaySah, lineDaySah, dailySahMatrix, sahCell, sahTotal } from './dailySah.mjs';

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

test('sahOfLineDay: man power × full plan hours × efficiency', () => {
    assert.equal(sahOfLineDay(47, 11, 80), 413.6);
    assert.equal(sahOfLineDay(100, 11.5, 60), 690);
    assert.equal(sahOfLineDay(47, 0, 80), 0, 'an off day carries nothing');
    assert.equal(sahOfLineDay(47, 11, 0), 0, 'no plan, no SAH');
    assert.equal(sahOfLineDay(null, 11, 80), 0);
});

test('stripDaySah: MP × the hours the strip sews × the board efficiency', () => {
    const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);
    // CEIL Line 05, 64 people, 11 h, a G-Star strip planned at 45 %: a full day
    near(stripDaySah({ manpower : 64, effPct : 45, effHrs : 11, q : 207, cap : 207 }), 64 * 11 * 0.45);
    // a ramp day at 20 % of the hours
    near(stripDaySah({ manpower : 64, effPct : 45, effHrs : 2.2, q : 41, cap : 41 }), 64 * 2.2 * 0.45);
    // a 1-hour strip earns one hour, not the day
    near(stripDaySah({ manpower : 64, effPct : 40, effHrs : 1, q : 56, cap : 57 }), 64 * 1 * 0.40 * 56 / 57);
    // the strip ends before its window does: only the hours it sews
    near(stripDaySah({ manpower : 64, effPct : 85, effHrs : 11, q : 300, cap : 600 }), 64 * 5.5 * 0.85);
    // pieces left over at the bar's end stand on its last day (the bar covers 1.5 h,
    // the day's Plan Qty is 744): their own hours, as the report's qty shows…
    near(stripDaySah({ manpower : 64, effPct : 60, effHrs : 1.5, dayEffHrs : 12, q : 744, cap : 155 }), 64 * (1.5 * 744 / 155) * 0.60);
    // …but never more than the whole day has (47 people, 11.5 h, 60 %)
    near(stripDaySah({ manpower : 47, effPct : 60, effHrs : 11.5, dayEffHrs : 11.5, q : 2500, cap : 700 }), 47 * 11.5 * 0.60);
    near(stripDaySah({ manpower : 47, effPct : 60, effHrs : 2, dayEffHrs : 11.5, q : 2500, cap : 120 }), 47 * 11.5 * 0.60);
    assert.equal(stripDaySah({ manpower : 64, effPct : 45, effHrs : 11, q : 0, cap : 207 }), 0);
    assert.equal(stripDaySah({ manpower : 64, effPct : 45, effHrs : 0, q : 10, cap : 0 }), 0);
    assert.equal(stripDaySah(), 0);
});

test('lineDaySah: the strips of the day added up, held to the line\'s full man hours', () => {
    const sah = lineDaySah({
        manpower : 47,
        hours    : { d1 : 11, d2 : 9, d3 : 0, d4 : 11, d5 : 11 },
        // d1 one strip the whole day at 80 %; d2 two strips sharing the day;
        // d3 planned on an off day; d4 two over-lapping strips; d5 nothing
        sah      : { d1 : 47 * 11 * 0.8, d2 : 47 * 6 * 0.6 + 47 * 3 * 0.8, d3 : 100, d4 : 47 * 11 * 0.8 + 47 * 11 * 0.6, d5 : 0 },
        effMax   : { d1 : 80, d2 : 80, d3 : 80, d4 : 80 }
    });
    assert.deepEqual(Object.keys(sah), ['d1', 'd2', 'd4']);
    assert.ok(Math.abs(sah.d1 - 413.6) < 1e-9);
    assert.ok(Math.abs(sah.d2 - (47 * 6 * 0.6 + 47 * 3 * 0.8)) < 1e-9);
    assert.ok(Math.abs(sah.d4 - 413.6) < 1e-9, 'over-lapping strips: not more than MP × hours × the best efficiency');
    assert.deepEqual(lineDaySah(), {});
});
