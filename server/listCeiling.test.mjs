import test from 'node:test';
import assert from 'node:assert/strict';
import { listCeilingOf } from './listCeiling.mjs';
import { planDedupe, applyCeiling } from '../src/dedupeService.mjs';

const osOrders = new Map([
    ['GSL-251391', { mr : '26FAJCP050', qty : 6552 }],
    ['GSL-251332', { mr : '26SPJCP126', qty : 8982 }],
    ['GSL-251333', { mr : '26SPJCP126', qty : 8982 }]
]);
const mrStatus = new Map([['26FAJCP050', 2], ['26SPJCP126', 1], ['27SUJCP007', 0]]);
const carried = new Map([['GSL-251391', 6552], ['GSL-251332', 10604]]);
const returned = new Map([['27SUJCP007', 32694]]);
const of = code => listCeilingOf(code, { osOrders, mrStatus, carried, returned });

test('what the list holds of an order', () => {
    assert.deepEqual(of('26FAJCP050'), { qty : 6552, gsl : 6552 });      // MBM strips: nothing left
    assert.deepEqual(of('26SPJCP126'), { qty : 17964, gsl : 8982 });     // a GSL order counts at most its own quantity
    assert.deepEqual(of('GSL-251391'), { qty : 6552, gsl : 0 });
    assert.deepEqual(of('GSL-251322'), { qty : 0, gsl : 0 });            // deleted in OS
    assert.deepEqual(of('27SUJCP007'), { qty : 32694, gsl : 0 });        // back in-house
    assert.equal(of('26H1LEV701'), null);                                // no GSL involved: no ceiling
});

test('26FAJCP050: the MBM strips beyond the list go, whatever rows they hold', () => {
    const bars = [{ key : 'a', qty : 1858, start : 1, rows : [{ id : 5, qty : 1804 }] }, { key : 'b', qty : 1471, start : 2, rows : [{ id : 6, qty : 1428 }] }];
    const dup = planDedupe({ need : 0, factor : 1.03, bars });
    const out = applyCeiling({ need : 0, bars, changes : dup.changes });
    assert.deepEqual(out.changes.map(c => [c.key, c.qty]).sort(), [['a', 0], ['b', 0]]);
});

test('the ceiling cuts only the part over the list, deleted-GSL strips first, never below what is made', () => {
    const bars = [{ key : 'later', qty : 3000, start : 9 }, { key : 'dead', qty : 7000, start : 1, stale : true }];
    const out = applyCeiling({ need : 8000, bars, changes : [] });
    assert.deepEqual(out.changes, [{ key : 'dead', qty : 5000 }]);
    // production stays
    const made = applyCeiling({ need : 0, bars : [{ key : 'x', qty : 500, min : 120 }], changes : [] });
    assert.deepEqual(made.changes, [{ key : 'x', qty : 120 }]);
    // a completed strip is not cut: reported
    const done = applyCeiling({ need : 0, bars : [{ key : 'y', qty : 500, fixed : true }], changes : [] });
    assert.deepEqual(done.changes, []);
    assert.equal(done.left, 500);
    // already within: the duplicate check's own changes pass through
    assert.deepEqual(applyCeiling({ need : 5000, bars : [{ key : 'z', qty : 6000 }], changes : [{ key : 'z', qty : 4000, rows : [1] }] }).changes, [{ key : 'z', qty : 4000, rows : [1] }]);
});

test('27SSOVS002: handed to OS, every GSL order in another unit — this board\'s list holds none of it', () => {
    const c = listCeilingOf('27SSOVS002', { osOrders : new Map(), mrStatus : new Map([['27SSOVS002', 1]]), elsewhere : new Set(['27SSOVS002']) });
    assert.deepEqual(c, { qty : 0, gsl : 0 });
    // not handed to OS, or no GSL order anywhere (a table being re-loaded): no ceiling
    assert.equal(listCeilingOf('27SSOVS002', { osOrders : new Map(), mrStatus : new Map([['27SSOVS002', 0]]), elsewhere : new Set(['27SSOVS002']) }), null);
    assert.equal(listCeilingOf('27SSOVS002', { osOrders : new Map(), mrStatus : new Map([['27SSOVS002', 1]]) }), null);
});
