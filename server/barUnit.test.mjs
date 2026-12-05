import test from 'node:test';
import assert from 'node:assert/strict';
import { barBoardUnit, anchorUnit, rowFitsStrip, offBoardStrips } from './barUnit.mjs';

test('a board unit on the order row decides, whatever the line or the saved unit say', () => {
    assert.equal(barBoardUnit({ rowUnit : 3, notesUnit : 2, lineUnit : 2 }), 3);
    assert.equal(barBoardUnit({ rowUnit : '1' }), 1);
});

test('a unit no board has (16) never hides a strip: line, else saved unit, else AQL', () => {
    assert.equal(barBoardUnit({ rowUnit : 16, notesUnit : 3, lineUnit : 2 }), 2);   // 41433 on a CEIL line
    assert.equal(barBoardUnit({ rowUnit : 16, notesUnit : 1 }), 1);                 // parked from MBM
    assert.equal(barBoardUnit({ rowUnit : 16 }), 3);
    assert.equal(barBoardUnit({ rowUnit : 16, notesUnit : 16, lineUnit : 28 }), 3);
});

test('no order row: saved unit, else line, else AQL — as before', () => {
    assert.equal(barBoardUnit({ notesUnit : 2, lineUnit : 1 }), 2);
    assert.equal(barBoardUnit({ lineUnit : 1 }), 1);
    assert.equal(barBoardUnit({}), 3);
});

test('a strip is re-anchored only to a row of its own board unit', () => {
    // a CEIL line strip never goes to the MBM row of unit 16 (26SPJCP126)
    const home = anchorUnit({ lineUnit : 2, rowUnit : 2, notesUnit : 2 });
    assert.equal(home, 2);
    assert.equal(rowFitsStrip(16, home), false);
    assert.equal(rowFitsStrip(3, home), false);
    assert.equal(rowFitsStrip(2, home), true);
    // parked: the row it is on now, else the saved unit
    assert.equal(anchorUnit({ rowUnit : 3, notesUnit : 1 }), 3);
    assert.equal(anchorUnit({ rowUnit : 16, notesUnit : 1 }), 1);
    // nothing says: any board unit, never a unit without a board
    assert.equal(anchorUnit({}), null);
    assert.equal(rowFitsStrip(1, null), true);
    assert.equal(rowFitsStrip(16, null), false);
});

const erp = new Map([['26SPJCP126', false], ['26H1LEV756', false], ['26SSID-047', false], ['26SPNAU037', true]]);
const os  = new Set(['GSL-251332']);
const strips = [
    { id : 41433, code : '26SPJCP126', rowUnit : 16 },   // MBM order handed to GSL
    { id : 5001, code : '26H1LEV756', rowUnit : 16 },    // GSL production, no OS order yet
    { id : 6329, code : '26SSID-047', rowUnit : 16 },
    { id : 5002, code : '26SPNAU037', rowUnit : 16 },    // stale row, the ERP has it in-house again: listed
    { id : 5003, code : '26SPJCP126', rowUnit : 2 },     // a board unit's row: not judged
    { id : 5004, code : 'GSL-251332', rowUnit : 16 },    // a GSL order of a board unit: listed
    { id : 5005, code : 'GSL-251264', rowUnit : 16 },    // unknown to the ERP: the gone-order rule's
    { id : 5006, code : '26SPJCP126', rowUnit : null },
    { id : 5007, code : '', rowUnit : 16 }
];

test('strips of orders produced on no board and listed nowhere leave', () => {
    assert.deepEqual([...offBoardStrips(strips, { erp, os, osTotal : 1349 })].sort((a, b) => a - b), [5001, 6329, 41433]);
});

test('a failed or empty lookup proves nothing', () => {
    assert.equal(offBoardStrips(strips, { erp : null, os, osTotal : 1349 }).size, 0);
    assert.equal(offBoardStrips(strips, { erp : new Map(), os, osTotal : 1349 }).size, 0);
    assert.equal(offBoardStrips(strips, { erp, os : null, osTotal : 1349 }).size, 0);
    assert.equal(offBoardStrips(strips, { erp, os, osTotal : 0 }).size, 0);
});
