import test from 'node:test';
import assert from 'node:assert/strict';
import { otManHours, buildManHourMatrix, NORMAL_DAY_HOURS } from './manHourService.mjs';

test('OT man hours = manpower × hours beyond the normal day (the factory sheet)', () => {
    assert.equal(NORMAL_DAY_HOURS, 8);
    assert.equal(otManHours(96, 13), 480);      // Line 01+02, a 5-hour OT day
    assert.equal(otManHours(96, 10), 192);      // a 2-hour OT day
    assert.equal(otManHours(90, 11), 270);
    assert.equal(otManHours(96, 8), 0);         // a normal day: worked, no OT
    assert.equal(otManHours(96, 6), 0);         // a short day is never negative
    assert.equal(otManHours(96, 0), null);      // off day
    assert.equal(otManHours(96, null), null);
    assert.equal(otManHours(47, 9.5), 70.5);
    assert.equal(otManHours(96, 13, 0), 1248);  // normal 0 → total man hours
});

test('matrix: line totals, AVG over the line\'s working days, unit sub-totals and grand total', () => {
    const days = (h5, h2, h0, off) => ({ '2026-12-01' : h0, '2026-12-02' : h5, '2026-12-03' : h5, '2026-12-04' : h2, '2026-12-11' : off });
    const m = buildManHourMatrix([
        { floor : 'Unit-1', line : 'Line 01+02', manpower : 96, hours : days(13, 10, 8, 0) },
        { floor : 'Unit-1', line : 'Line 05',    manpower : 45, hours : days(13, 10, 8, null) },
        { floor : 'Unit-2', line : 'Line 21',    manpower : 47, hours : days(13, 10, 8, 0) }
    ]);
    assert.equal(m.groups.length, 2);
    const [u1, u2] = m.groups;
    const a = u1.rows[0];
    assert.deepEqual(a.cols, { '2026-12-01' : 0, '2026-12-02' : 480, '2026-12-03' : 480, '2026-12-04' : 192 });
    assert.equal(a.cols['2026-12-11'], undefined);          // off day: no figure
    assert.equal(a.total, 1152);
    assert.equal(a.workDays, 4);                             // the 0-OT day counts
    assert.equal(a.avg, 288);
    assert.equal(u1.sub.manpower, 141);
    assert.equal(u1.sub.cols['2026-12-02'], 705);
    assert.equal(u1.sub.total, 1152 + 540);
    assert.equal(u2.sub.total, 47 * 12);
    assert.equal(m.grand.manpower, 188);
    assert.equal(m.grand.total, u1.sub.total + u2.sub.total);
    assert.equal(m.grand.workDays, 4);
    assert.equal(m.grand.avg, Math.round(m.grand.total / 4));
});

test('matrix: month columns sum the days; a line that works a day the others are off', () => {
    const m = buildManHourMatrix([
        { floor : 'U', line : 'A', manpower : 10, hours : { '2026-12-30' : 10, '2026-12-31' : 10, '2027-01-01' : 0, '2027-01-02' : 12 } },
        { floor : 'U', line : 'B', manpower : 10, hours : { '2026-12-30' : 0, '2026-12-31' : 10, '2027-01-01' : 9, '2027-01-02' : 12 } }
    ], { colOf : k => k.slice(0, 7) });
    const [a, b] = m.groups[0].rows;
    assert.deepEqual(a.cols, { '2026-12' : 40, '2027-01' : 40 });
    assert.deepEqual(b.cols, { '2026-12' : 20, '2027-01' : 50 });
    assert.equal(a.workDays, 3);
    assert.equal(b.workDays, 3);
    assert.equal(m.groups[0].sub.workDays, 4);               // days any line works
    assert.equal(m.grand.total, 150);
    assert.equal(m.grand.avg, 38);
});

test('matrix: empty input', () => {
    const m = buildManHourMatrix([]);
    assert.deepEqual(m.groups, []);
    assert.equal(m.grand.total, 0);
    assert.equal(m.grand.avg, 0);
});
