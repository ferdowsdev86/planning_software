import test from 'node:test';
import assert from 'node:assert/strict';
import { sameBarState, editedSince, keepEditsPending } from './savePending.mjs';

const bar = (id, o = {}) => ({ id, po : 'P', name : 'N', line : 'M01', start : 100, end : 4300, qty : 21068, eff : 100, peff : 0, lcm : '', ...o });

test('nothing changed while the save ran → nothing pending', () => {
    const sent = { 'db-1' : bar('db-1'), 'db-2' : bar('db-2', { line : 'M02' }) };
    const now  = { 'db-1' : bar('db-1'), 'db-2' : bar('db-2', { line : 'M02' }) };
    const d = editedSince(sent, now);
    assert.deepEqual(d, { changed : [], added : [], removed : [], any : false });
});

test('26H1LEV1034: a strip split while the save ran stays an unsaved change', () => {
    // sent: one 21,068-pc strip, 42 days. During the save it was split:
    // 3,479 pcs stay (shorter bar), 17,589 pcs are a new piece
    const sent = { 'db-4178' : bar('db-4178') };
    const now  = { 'db-4178' : bar('db-4178', { qty : 3479, end : 800 }), 'db-4178-sp1' : bar('db-4178-sp1', { qty : 17589, line : 'M02' }) };
    const d = editedSince(sent, now);
    assert.deepEqual(d.changed, ['db-4178']);
    assert.deepEqual(d.added, ['db-4178-sp1']);
    assert.equal(d.any, true);
    // the baseline taken after the save = the screen; the late edits go back in
    const baseline = keepEditsPending(structuredClone(now), sent, d);
    assert.equal(baseline['db-4178'].qty, 21068);          // as saved → the split shows as a change
    assert.equal(baseline['db-4178'].end, 4300);
    assert.equal('db-4178-sp1' in baseline, false);        // the new piece is NOT "saved"
    assert.equal(sameBarState(baseline['db-4178'], now['db-4178']), false);
});

test('a bar removed while the save ran is still in the saved picture', () => {
    const sent = { 'db-1' : bar('db-1'), 'db-2' : bar('db-2') };
    const now  = { 'db-1' : bar('db-1') };
    const d = editedSince(sent, now);
    assert.deepEqual(d.removed, ['db-2']);
    const state = keepEditsPending(structuredClone(now), sent, d);
    assert.equal(state['db-2'].qty, 21068);
});

test('a new bar that got its DB id from the save: the sent state goes under the new id', () => {
    const sent = { 'ev-77' : bar('ev-77', { start : 100, end : 900 }) };
    // moved while the save ran; the save renamed it db-900
    const nowByOldId = { 'ev-77' : bar('db-900', { start : 500, end : 1300 }) };
    const d = editedSince(sent, nowByOldId);
    assert.deepEqual(d.changed, ['ev-77']);
    const baseline = keepEditsPending({ 'db-900' : bar('db-900', { start : 500, end : 1300 }) }, sent, d, id => id === 'ev-77' ? 'db-900' : id);
    assert.equal(baseline['db-900'].start, 100);
    assert.equal(baseline['db-900'].id, 'db-900');
    assert.equal('ev-77' in baseline, false);
});

test('no state to patch → nothing happens', () => {
    assert.equal(keepEditsPending(null, {}, { changed : ['x'] }), null);
    assert.deepEqual(editedSince(), { changed : [], added : [], removed : [], any : false });
});
