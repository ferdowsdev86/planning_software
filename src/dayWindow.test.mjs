import test from 'node:test';
import assert from 'node:assert/strict';
import {
    calendarState, startOfWorkDay, workEndOfDay, endOfWorkDay, clampIntoWorkWindow, nextStartAfter,
    addWorkingMinutes, workingMinutesBetween, axisHours
} from './planningData.js';

// THE DAY'S WORK WINDOW (planner, 2026-12-30, 27SPJCP023 on CEIL Line 13):
// a date's window = calendar start + the hours the unit works that date. The
// overtime figure opens no time — nothing starts where nothing is made.
const ceil = () => {
    for (const d of [0, 1, 2, 3, 4, 6]) calendarState.days[d] = { start : '08:00', hours : '11:00', ot : '02:00' };
    calendarState.days[5] = { start : '08:00', hours : '00:00', ot : '02:00' };
    calendarState.offDays = new Set([5]);
    for (const k of Object.keys(calendarState.overrides)) delete calendarState.overrides[k];
    for (const k of Object.keys(calendarState.lineOverrides)) delete calendarState.lineOverrides[k];
};
const at = (d, hm) => { const [h, m] = hm.split(':').map(Number); return new Date(2026, 11, d, h, m); };
const hm = d => `${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

test('the window of an 11-hour day is 08:00–19:00, overtime or not', () => {
    ceil();
    assert.equal(hm(startOfWorkDay(at(29, '12:00'))), '29 08:00');
    assert.equal(hm(workEndOfDay(at(29, '12:00'))), '29 19:00');
    assert.equal(hm(endOfWorkDay(at(29, '12:00'))), '29 19:00');     // was 21:00 (start + hours + OT)
});

test('a strip cannot start after the window: it starts with the next working day', () => {
    ceil();
    assert.equal(hm(clampIntoWorkWindow(at(29, '18:59'))), '29 18:59');
    assert.equal(hm(clampIntoWorkWindow(at(29, '19:00'))), '30 08:00');
    assert.equal(hm(clampIntoWorkWindow(at(29, '20:03'))), '30 08:00');   // the strip of the report: was left on the 29th with 0 pcs
    assert.equal(hm(nextStartAfter(at(29, '19:00'))), '30 08:00');        // a follower of a strip that ends with the day
    // Thursday evening → Saturday (Friday is off)
    assert.equal(hm(clampIntoWorkWindow(at(31, '19:30'))), '2 08:00');
});

test('the hours the unit changed for a date are that date\'s window', () => {
    ceil();
    calendarState.overrides['2026-12-29'] = 14;     // AQL in January: the unit works 14 hours
    assert.equal(hm(workEndOfDay(at(29, '12:00'))), '29 22:00');
    assert.equal(hm(clampIntoWorkWindow(at(29, '21:30'))), '29 21:30');
    assert.equal(hm(clampIntoWorkWindow(at(30, '21:30'))), '31 08:00');   // the 30th is an ordinary 11-hour day
    calendarState.overrides['2026-12-29'] = 8;
    assert.equal(hm(clampIntoWorkWindow(at(29, '16:30'))), '30 08:00');
});

test('working minutes are counted inside the window only, and added the same way', () => {
    ceil();
    assert.equal(workingMinutesBetween(at(29, '18:00'), at(30, '09:00')), 120);
    assert.equal(hm(addWorkingMinutes(at(29, '18:00'), 120)), '30 09:00');
    assert.equal(hm(addWorkingMinutes(at(29, '20:00'), 60)), '30 09:00');   // a start saved after the window before this rule
});

test('the axis ends with the longest window of the unit that is still in the plan', () => {
    ceil();
    assert.deepEqual(axisHours(at(1, '00:00')), { fromHour : 8, toHour : 19 });
    // a line's own long dates never lengthen the window
    calendarState.lineOverrides[47] = { '2026-12-29' : 13 };
    assert.deepEqual(axisHours(at(1, '00:00')), { fromHour : 8, toHour : 19 });
    // an old long date of the unit is history; one still in the plan counts
    calendarState.overrides['2026-10-10'] = 13;
    assert.deepEqual(axisHours(at(1, '00:00')), { fromHour : 8, toHour : 19 });
    calendarState.overrides['2026-12-20'] = 14;
    assert.deepEqual(axisHours(at(1, '00:00')), { fromHour : 8, toHour : 22 });
    // shorter changed days never shorten it
    delete calendarState.overrides['2026-12-20'];
    calendarState.overrides['2026-12-25'] = 10;
    assert.deepEqual(axisHours(at(1, '00:00')), { fromHour : 8, toHour : 19 });
    ceil();
});
