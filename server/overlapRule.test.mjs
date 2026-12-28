import test from 'node:test';
import assert from 'node:assert/strict';
import { positionChanged, overlapObstacle, overlapMessage, OVERLAP_TOLERANCE_MS } from './overlapRule.mjs';

const row = (id, start_date, end_date, extra = {}) => ({ id, start_date, end_date, ...extra });

test('a strip saved where it already stands is not being placed', () => {
    const stored = { start_date : '2027-01-06 15:50:00', end_date : '2027-01-10 17:08:00', resource_id : 50, event_status : 'draft' };
    assert.equal(positionChanged({ startDate : '2027-01-06 15:50:00', endDate : '2027-01-10 17:08:00', resourceId : 50 }, stored), false);
    // seconds the board cut off are not a move
    assert.equal(positionChanged({ startDate : new Date('2027-01-06T15:50:30'), endDate : '2027-01-10 17:08:00', resourceId : '50' }, stored), false);
});

test('a new strip, another line, another start or end, a revived row: placed', () => {
    const stored = { start_date : '2027-01-06 15:50:00', end_date : '2027-01-10 17:08:00', resource_id : 50, event_status : 'draft' };
    assert.equal(positionChanged({ startDate : '2027-01-06 15:50:00', endDate : '2027-01-10 17:08:00', resourceId : 50 }, null), true);
    assert.equal(positionChanged({ startDate : '2027-01-06 15:50:00', endDate : '2027-01-10 17:08:00', resourceId : 49 }, stored), true);
    assert.equal(positionChanged({ startDate : '2027-01-14 08:48:00', endDate : '2027-01-18 10:06:00', resourceId : 50 }, stored), true);
    assert.equal(positionChanged({ startDate : '2027-01-06 15:50:00', endDate : '2027-01-11 17:08:00', resourceId : 50 }, stored), true);
    assert.equal(positionChanged({ startDate : '2027-01-06 15:50:00', endDate : '2027-01-10 17:08:00', resourceId : 50 }, { ...stored, event_status : 'cancelled' }), true);
});

test('27SIND006, 28/12 09:43: the pushed strip runs a day into the next saved strip — named, not moved', () => {
    const ev = { id : 20262, startDate : '2027-01-21 10:24:00', endDate : '2027-01-26 16:42:00', resourceId : 50 };
    const line = [
        row(13193, '2027-01-10 17:08:00', '2027-01-14 08:48:00'),
        row(12347, '2027-01-18 10:06:00', '2027-01-25 16:44:00'),      // same save: its stored dates are stale
        row(21032, '2027-01-25 16:44:00', '2027-01-28 16:13:00'),
        row(87262, '2027-01-28 16:13:00', '2027-02-04 14:22:00')
    ];
    const hit = overlapObstacle(ev, line, { batchIds : new Set(['12347', '20262']) });
    assert.equal(hit.id, 21032);
    // the incoming strip is left exactly as the planner sent it
    assert.equal(ev.startDate, '2027-01-21 10:24:00');
    assert.equal(ev.endDate, '2027-01-26 16:42:00');
});

test('flush strips and a shared minute are no overlap', () => {
    const line = [row(2, '2027-04-07 17:07:00', '2027-04-13 09:56:00')];
    // ends exactly where the next one starts
    assert.equal(overlapObstacle({ id : 1, startDate : '2027-04-04 09:29:00', endDate : '2027-04-07 17:07:00' }, line), null);
    // one minute into it (27H2LEV628, 28/12 10:34 — thrown to 05/05 for this)
    assert.equal(overlapObstacle({ id : 1, startDate : '2027-04-04 09:29:00', endDate : '2027-04-07 17:08:00' }, line), null);
    // two minutes is an overlap
    assert.equal(overlapObstacle({ id : 1, startDate : '2027-04-04 09:29:00', endDate : '2027-04-07 17:09:00' }, line).id, 2);
    assert.equal(OVERLAP_TOLERANCE_MS, 60000);
});

test('strips of the same save and strips the board does not show are no obstacles', () => {
    const ev = { id : 1, startDate : '2027-01-10 08:00:00', endDate : '2027-01-12 08:00:00' };
    const line = [row(2, '2027-01-11 08:00:00', '2027-01-13 08:00:00'), row(3, '2027-01-11 12:00:00', '2027-01-14 08:00:00')];
    assert.equal(overlapObstacle(ev, line, { batchIds : new Set(['2', '3']) }), null);
    assert.equal(overlapObstacle(ev, line, { visibleIds : new Set(['3']) }).id, 3);
    assert.equal(overlapObstacle(ev, line, { visibleIds : new Set() }), null);
    // its own stored row never blocks it
    assert.equal(overlapObstacle(ev, [row(1, '2027-01-09 08:00:00', '2027-01-11 08:00:00')]), null);
});

test('the earliest obstacle is the one named; a strip without a span is skipped', () => {
    const ev = { id : 1, startDate : '2027-01-10 08:00:00', endDate : '2027-01-20 08:00:00' };
    const line = [row(3, '2027-01-15 08:00:00', '2027-01-18 08:00:00'), row(2, '2027-01-11 08:00:00', '2027-01-13 08:00:00')];
    assert.equal(overlapObstacle(ev, line).id, 2);
    assert.equal(overlapObstacle({ id : 1, startDate : null, endDate : '2027-01-20 08:00:00' }, line), null);
    assert.equal(overlapObstacle({ id : 1, startDate : '2027-01-20 08:00:00', endDate : '2027-01-20 08:00:00' }, line), null);
});

test('the message names the strips and says nothing was written', () => {
    const m = overlapMessage([{ name : 'Inditex Group | 27SIND006', obstacleName : 'LEVI STRAUSS & CO | 27H1LEV051' }]);
    assert.match(m, /Not saved — 1 strip/);
    assert.match(m, /27SIND006 ↔ LEVI STRAUSS & CO \| 27H1LEV051/);
    assert.match(m, /Nothing was written/);
    const many = overlapMessage(Array.from({ length : 6 }, (_, i) => ({ eventId : i, obstacle : 100 + i })));
    assert.match(many, /\+2 more/);
});
