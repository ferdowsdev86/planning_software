import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boardProduction, lastWorkingDayBefore, ymdLocal } from './prodDayRules.mjs';

test('the board counts production up to yesterday — the running day (and later) is left out', () => {
    const store = {
        'db-1' : { '2026-11-27' : 400, '2026-11-28' : 610, '2026-11-29' : 129 },
        'db-2' : { '2026-11-29' : 1065 },                       // only today: nothing for the board
        'db-3' : { '2026-11-28' : 0 },                          // a real zero of a closed day stays
        'db-4' : { '2026-11-30' : 50, '2026-11-20' : 5 }
    };
    assert.deepEqual(boardProduction(store, '2026-11-29'), {
        'db-1' : { '2026-11-27' : 400, '2026-11-28' : 610 },
        'db-3' : { '2026-11-28' : 0 },
        'db-4' : { '2026-11-20' : 5 }
    });
    // the store itself is not touched (the dialogs and reports read all of it)
    assert.equal(store['db-1']['2026-11-29'], 129);
    assert.deepEqual(boardProduction(null, '2026-11-29'), {});
});

test('the day after: yesterday\'s figures now count', () => {
    const store = { 'db-1' : { '2026-11-28' : 610, '2026-11-29' : 129 } };
    assert.deepEqual(boardProduction(store, '2026-11-30'), store);
});

test('default date = the day before today', () => {
    const noOff = () => false;
    assert.equal(ymdLocal(lastWorkingDayBefore(new Date(2026, 10, 29, 18, 30), noOff)), '2026-11-28');
    assert.equal(ymdLocal(lastWorkingDayBefore(new Date(2026, 11, 1, 0, 5), noOff)), '2026-11-30');
});

test('yesterday off on the board → the day before it; a run of off days → the last working day', () => {
    const friday = d => d.getDay() === 5;
    // Saturday 28/11/2026: yesterday (Fri 27) is off → Thursday 26
    assert.equal(ymdLocal(lastWorkingDayBefore(new Date(2026, 10, 28, 9), friday)), '2026-11-26');
    // Sunday: yesterday is Saturday, a working day
    assert.equal(ymdLocal(lastWorkingDayBefore(new Date(2026, 10, 29, 9), friday)), '2026-11-28');
    // Friday + a holiday on Thursday
    const offs = new Set(['2026-11-27', '2026-11-26']);
    assert.equal(ymdLocal(lastWorkingDayBefore(new Date(2026, 10, 28, 9), d => offs.has(ymdLocal(d)))), '2026-11-25');
    // a calendar that is off throughout does not loop: yesterday
    assert.equal(ymdLocal(lastWorkingDayBefore(new Date(2026, 10, 28, 9), () => true)), '2026-11-27');
});

test('a figure the planner typed counts on any date; the ERP sync\'s running day still waits (planner, 2026-12-28)', () => {
    const store  = { 'db-1' : { '2026-12-27' : 600, '2026-12-28' : 900, '2026-12-30' : 50 }, 'db-2' : { '2026-12-28' : 300 } };
    const manual = { 'db-1' : { '2026-12-28' : 400, '2026-12-30' : 50 } };
    assert.deepEqual(boardProduction(store, '2026-12-28', manual), { 'db-1' : { '2026-12-27' : 600, '2026-12-28' : 400, '2026-12-30' : 50 } });
});
