import test from 'node:test';
import assert from 'node:assert/strict';
import { planRestore, projectionCodes } from './projectionRestore.mjs';

const H = 3600 * 1000, D = 24 * H;
const strip = (key, line, from, to, qty, hold = false) => ({ key, line, hold, start : from * D, end : to * D, qty });

test('one confirm strip becomes one projection strip in place; the unconfirmed rest goes to the Holding Row', () => {
    const r = planRestore({ strips : [strip('a', 'L23', 10, 11, 155)], planQty : 1811 });
    assert.deepEqual(r.blocks, [{ line : 'L23', start : 10 * D, end : 11 * D, qty : 155, keys : ['a'] }]);
    assert.equal(r.holdQty, 1656);
});

test('flush strips of a line are one projection strip; another order between them keeps them apart', () => {
    const strips = [strip('b', 'L02', 12, 14, 200), strip('a', 'L02', 10, 12, 100), strip('c', 'L02', 20, 22, 50), strip('d', 'L04', 10, 11, 10)];
    const r = planRestore({ strips, planQty : 360 });
    assert.deepEqual(r.blocks.map(b => [b.line, b.start / D, b.end / D, b.qty, b.keys]), [
        ['L02', 10, 14, 300, ['a', 'b']], ['L02', 20, 22, 50, ['c']], ['L04', 10, 11, 10, ['d']]]);
    assert.equal(r.holdQty, 0);
    const gap = [strip('a', 'L1', 1, 2, 5), strip('b', 'L1', 2.5, 3, 5)];
    assert.equal(planRestore({ strips : gap, planQty : 10 }).blocks.length, 1);
    assert.equal(planRestore({ strips : gap, planQty : 10, between : () => true }).blocks.length, 2);
});

test('parked confirm strips are part of the Holding Row rest; existing projection pieces count', () => {
    const strips = [strip('a', 'L03', 10, 11, 232), strip('p', 'HOLD', 1, 2, 90, true)];
    const r = planRestore({ strips, planQty : 1400, projQty : 950 });
    assert.deepEqual(r.blocks.map(b => b.qty), [232]);
    assert.equal(r.holdQty, 218);
});

test('never more than the order: the latest strip gives way, an emptied one is gone', () => {
    const strips = [strip('a', 'L1', 1, 2, 60), strip('b', 'L2', 5, 6, 60), strip('c', 'L3', 9, 10, 20)];
    const r = planRestore({ strips, planQty : 100 });
    assert.deepEqual(r.blocks.map(b => [b.line, b.qty]), [['L1', 60], ['L2', 40]]);
    assert.equal(r.holdQty, 0);
});

test('piece codes skip the ones already used', () => {
    assert.deepEqual(projectionCodes('X', new Set(), 3), ['ev-proj:X', 'ev-proj:X-2', 'ev-proj:X-3']);
    assert.deepEqual(projectionCodes('X', new Set(['ev-proj:X', 'ev-proj:X-3']), 2), ['ev-proj:X-2', 'ev-proj:X-4']);
});
