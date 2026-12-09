import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarState, lineOverrideOf, isLineOffDay, dayCapacityFactor, LINE_BY_ID } from './planningData.js';

// A line WITHOUT a changed figure works the unit calendar's hours and counts
// for the Holding Row with them (planner, 2026-12-09: CEIL Line 14 / 45 at
// HOURS=0 for weeks, the other lines unchanged — the Holding Row read "off"
// every day and a 2,055-pc parked strip stretched over 12 days)
test('Holding Row: lines without changed hours count with the unit calendar — one closed line does not close the row', () => {
    const saved = { overrides : calendarState.overrides, lineOverrides : calendarState.lineOverrides, days : calendarState.days };
    const added = ['tA', 'tB', 'tC'];
    try {
        LINE_BY_ID.tA = { id : 'tA', dbId : 48 }; LINE_BY_ID.tB = { id : 'tB', dbId : 80 }; LINE_BY_ID.tC = { id : 'tC', dbId : 35 };
        calendarState.days = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(d => [d, { hours : d === 5 ? '00:00' : '12:00' }]));
        calendarState.overrides = { '2026-12-25' : 8 };
        calendarState.lineOverrides = { 48 : { '2026-12-21' : 0, '2026-12-25' : 0 }, 80 : { '2026-12-21' : 0 } };
        const mon = new Date('2026-12-21T00:00:00');                            // two lines off, Line 01 unchanged (12 h)
        assert.equal(lineOverrideOf(mon, 'hold-F2'), 12);
        assert.equal(isLineOffDay(mon, 'hold-F2'), false);
        assert.equal(dayCapacityFactor(mon, 12, 'hold-F2'), 1);
        const xmas = new Date('2026-12-25T00:00:00');                           // the unit works 8 h that day, Line 14 off
        assert.equal(lineOverrideOf(xmas, 'hold-F2'), 8);
        calendarState.lineOverrides = { 48 : { '2026-12-21' : 0 }, 80 : { '2026-12-21' : 0 }, 35 : { '2026-12-21' : 0 } };
        assert.equal(lineOverrideOf(mon, 'hold-F2'), 0);                        // every line off → the row is off
        assert.equal(isLineOffDay(mon, 'hold-F2'), true);
        calendarState.lineOverrides = { 48 : { '2026-12-21' : 0 }, 35 : { '2026-12-21' : 14 } };
        assert.equal(lineOverrideOf(mon, 'hold-F2'), 14);                       // the most hours any line has
    }
    finally { Object.assign(calendarState, saved); for (const k of added) delete LINE_BY_ID[k]; }
});

// A Holding Row follows the unit's LINES on a date the planner changed for
// the lines only (planner, 2026-11-24: MBM Friday 04/12 — lines 10 h, unit
// calendar 0 h — a parked bar planned 0 pcs that day)
test('Holding Row: the most hours any line was given on the date; none → the unit calendar', () => {
    const saved = { overrides : calendarState.overrides, lineOverrides : calendarState.lineOverrides, days : calendarState.days };
    try {
        calendarState.days = { 0 : { hours : '12:00' }, 1 : { hours : '12:00' }, 2 : { hours : '12:00' }, 3 : { hours : '12:00' }, 4 : { hours : '12:00' }, 5 : { hours : '00:00' }, 6 : { hours : '12:00' } };
        calendarState.overrides = { '2026-12-04' : 0 };                       // the unit: Friday off
        calendarState.lineOverrides = { 18 : { '2026-12-04' : 10 }, 19 : { '2026-12-04' : 8 }, 20 : { '2026-12-05' : 13 } };
        const fri = new Date('2026-12-04T00:00:00');
        assert.equal(lineOverrideOf(fri, 'hold-F1'), 10);                       // the lines work 10 h → so does the Holding Row
        assert.equal(isLineOffDay(fri, 'hold-F1'), false);
        assert.equal(dayCapacityFactor(fri, 12, 'hold-F1'), 10 / 12);
        const sat = new Date('2026-12-05T00:00:00');
        assert.equal(lineOverrideOf(sat, 'hold-F1'), 13);
        const sun = new Date('2026-12-06T00:00:00');
        assert.equal(lineOverrideOf(sun, 'hold-F1'), undefined);                // no line figure → the unit calendar decides
        calendarState.lineOverrides = { 18 : { '2026-12-04' : 0 } };            // every line off → the Holding Row off too
        assert.equal(lineOverrideOf(fri, 'hold-F1'), 0);
        assert.equal(isLineOffDay(fri, 'hold-F1'), true);
    }
    finally { Object.assign(calendarState, saved); }
});
