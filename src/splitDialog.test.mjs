import test from 'node:test';
import assert from 'node:assert/strict';
import { splitLimits, splitAnswer, runCutAt } from './splitDialog.mjs';

test('one strip: remain and remove are the two sides of the same cut', () => {
    const l = splitLimits([{ qty : 2292 }]);
    assert.deepEqual(l, { total : 2292, minRemain : 1, maxRemain : 2291 });
    assert.deepEqual(splitAnswer({ mode : 'remain', value : '431', ...l }), { ok : true, remain : 431, remove : 1861 });
    assert.deepEqual(splitAnswer({ mode : 'remove', value : '431', ...l }), { ok : true, remain : 1861, remove : 431 });
    assert.deepEqual(splitAnswer({ mode : 'remain', value : '1,861', ...l }), { ok : true, remain : 1861, remove : 431 });
    for (const bad of ['', '0', '2292', '3000', '-5', '12.5', 'abc']) assert.equal(splitAnswer({ mode : 'remain', value : bad, ...l }).ok, false, bad);
});

test('sewn pieces stay on the left: they cannot be removed', () => {
    const l = splitLimits([{ qty : 2300, made : 948 }]);
    assert.deepEqual(l, { total : 2300, minRemain : 948, maxRemain : 2299 });
    assert.deepEqual(splitAnswer({ mode : 'remain', value : 900, ...l }), { ok : false, min : 948, max : 2299 });
    assert.deepEqual(splitAnswer({ mode : 'remove', value : 1400, ...l }), { ok : false, min : 1, max : 1352 });
    assert.equal(splitAnswer({ mode : 'remove', value : 1352, ...l }).remain, 948);
    // fully sewn: nothing to split
    const full = splitLimits([{ qty : 500, made : 500 }]);
    assert.ok(full.maxRemain < full.minRemain);
});

test('a consolidated run is cut inside the strip the quantity reaches, or parted at a joint', () => {
    const qtys = [1000, 600, 400];
    assert.deepEqual(runCutAt(qtys, 300), { index : 0, q2 : 700 });
    assert.deepEqual(runCutAt(qtys, 1000), { joint : 1 });
    assert.deepEqual(runCutAt(qtys, 1250), { index : 1, q2 : 350 });
    assert.deepEqual(runCutAt(qtys, 1600), { joint : 2 });
    assert.deepEqual(runCutAt(qtys, 1999), { index : 2, q2 : 1 });
    assert.equal(runCutAt(qtys, 0), null);
    assert.equal(runCutAt(qtys, 2000), null);
    // production on the second strip: everything up to its sewn pieces stays
    assert.equal(splitLimits([{ qty : 1000, made : 1000 }, { qty : 600, made : 100 }]).minRemain, 1100);
});
