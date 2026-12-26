import test from 'node:test';
import assert from 'node:assert/strict';
import { STRIP_DONE_KEY, STRIP_DONE_SQL, stripDoneNotes, finishedStripRows, groupRowsDone } from './stripDone.mjs';

test('the finished mark is written into the cancelled row and keeps its other notes', () => {
    const n = stripDoneNotes({ idList : [5, 6], pq3 : true }, { by : 'kutub', at : '2026-12-26T04:50:35.000Z', qty : '3780.00' });
    assert.deepEqual(n.idList, [5, 6]);
    assert.equal(n.pq3, true);
    assert.deepEqual(n[STRIP_DONE_KEY], { by : 'kutub', at : '2026-12-26T04:50:35.000Z', qty : 3780 });
    // what the SQL test looks for is what JSON.stringify writes
    assert.ok(JSON.stringify(n).includes(`"${STRIP_DONE_KEY}":`));
    assert.ok(STRIP_DONE_SQL('e').includes(`"${STRIP_DONE_KEY}":`));
});

test('malformed notes still take the mark', () => {
    assert.deepEqual(Object.keys(stripDoneNotes(null, { qty : 10 })), [STRIP_DONE_KEY]);
    assert.deepEqual(Object.keys(stripDoneNotes([1, 2], { qty : 10 })), [STRIP_DONE_KEY]);
});

test('27H1LEV037: the only strip of its row is completed — the row is done, nothing returns', () => {
    const r = finishedStripRows([48836755], { onLine : new Set(), held : new Set() });
    assert.deepEqual(r, { complete : [48836755], release : [], kept : [] });
});

test('a piece of a split row: the row stays with the piece still on a line', () => {
    const r = finishedStripRows([54118942], { onLine : new Set([54118942]), held : new Set([54118942]) });
    assert.deepEqual(r, { complete : [], release : [], kept : [54118942] });
});

test('a row whose rest is parked on the Holding Row stays that strip\'s (unplanned, as parked rows are)', () => {
    const r = finishedStripRows([7, 8, 9], { onLine : new Set([9]), held : new Set([8, 9]) });
    assert.deepEqual(r, { complete : [7], release : [8], kept : [9] });
});

test('a colour-group strip closes every row it alone stood for, each once', () => {
    const r = finishedStripRows([7014385, '7014385', 7014188, 0, null], {});
    assert.deepEqual(r.complete, [7014385, 7014188]);
});

test('Orders list: a group is completed only when every PO row is completed and on no strip', () => {
    assert.equal(groupRowsDone([{ raw_status : 'completed', event_id : null }, { raw_status : 'completed', event_id : null }]), true);
    assert.equal(groupRowsDone([{ raw_status : 'completed', event_id : null }, { raw_status : 'unplanned', event_id : null }]), false);
    // a completed row that was planned again (Re-open → planned) is on a strip
    assert.equal(groupRowsDone([{ raw_status : 'completed', event_id : 12 }]), false);
    assert.equal(groupRowsDone([]), false);
});
