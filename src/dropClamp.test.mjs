import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarState, clampDropIntoDay, clampIntoWorkWindow, DAY_TAIL_MIN, LINE_BY_ID } from './planningData.js';

// Planner, 2026-12-30: "a strip put near the end of a day jumps to the next
// day, mostly inside the last hour — I must be able to place it with 10 or 5
// minutes of the day left". The day column is as wide as the board's longest
// day, so the end of the column lies after a shorter day's working window.
const hm = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
function withCalendar(fn) {
    const saved = { overrides : calendarState.overrides, lineOverrides : calendarState.lineOverrides, days : calendarState.days };
    try {
        // MBM: 08:00 + 12 h (to 20:00), 2 h overtime slot, Friday off
        calendarState.days = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(d => [d, { start : '08:00', hours : d === 5 ? '00:00' : '12:00', ot : '02:00' }]));
        calendarState.overrides = { '2027-07-05' : 11, '2027-07-07' : 0 };     // Mon: 11 h (to 19:00) · Wed: off
        calendarState.lineOverrides = { 77 : { '2027-07-06' : 0 } };           // line db id 77: Tue off
        fn();
    }
    finally { Object.assign(calendarState, saved); }
}

test('a drop after the end of a changed-hours day stays in that day — its last slot, not the next day', () => withCalendar(() => {
    assert.equal(DAY_TAIL_MIN, 5);
    for (const t of ['19:00', '19:30', '20:59']) {
        assert.equal(hm(clampDropIntoDay(new Date(`2027-07-05T${t}`))), '2027-07-05 18:55', t);
        // the old clamp sent these to Tuesday 08:00
        assert.equal(hm(clampIntoWorkWindow(new Date(`2027-07-05T${t}`))), '2027-07-06 08:00', t);
    }
}));

test('a drop in the overtime slot of a normal day takes the last slot of the working window (it had no output that day)', () => withCalendar(() => {
    assert.equal(hm(clampDropIntoDay(new Date('2027-07-06T20:00'))), '2027-07-06 19:55');
    assert.equal(hm(clampDropIntoDay(new Date('2027-07-06T20:40'))), '2027-07-06 19:55');
    assert.equal(hm(clampDropIntoDay(new Date('2027-07-06T22:30'))), '2027-07-06 19:55');
}));

test('inside the working window the drop point is kept to the minute — 10 and 5 minutes before the end too', () => withCalendar(() => {
    assert.equal(hm(clampDropIntoDay(new Date('2027-07-05T18:50'))), '2027-07-05 18:50');
    assert.equal(hm(clampDropIntoDay(new Date('2027-07-05T18:55'))), '2027-07-05 18:55');
    assert.equal(hm(clampDropIntoDay(new Date('2027-07-05T18:57'))), '2027-07-05 18:55');
    assert.equal(hm(clampDropIntoDay(new Date('2027-07-05T12:20'))), '2027-07-05 12:20');
    assert.equal(hm(clampDropIntoDay(new Date('2027-07-05T06:00'))), '2027-07-05 08:00');
}));

test('an off day — weekly, a zeroed date, a line\'s own off day — still goes to the next working day\'s first hour', () => withCalendar(() => {
    assert.equal(hm(clampDropIntoDay(new Date('2027-07-09T12:00'))), '2027-07-10 08:00');           // Friday
    assert.equal(hm(clampDropIntoDay(new Date('2027-07-07T19:30'))), '2027-07-08 08:00');           // date set to 0 hours
    // a line's own off day (Selected lines → 0 hours): Tuesday off for the
    // line, Wednesday off for the unit → Thursday; another line stays Tuesday
    LINE_BY_ID.tL77 = { id : 'tL77', dbId : 77 };
    try {
        assert.equal(hm(clampDropIntoDay(new Date('2027-07-06T19:30'), 'tL77')), '2027-07-08 08:00');
        assert.equal(hm(clampDropIntoDay(new Date('2027-07-06T20:30'), 'tOther')), '2027-07-06 19:55');
    }
    finally { delete LINE_BY_ID.tL77; }
}));
