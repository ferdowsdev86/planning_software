import test from 'node:test';
import assert from 'node:assert/strict';
import { isSessionStripId, savedStripId, splitUnsavedEntries } from './stripRef.mjs';

test('a saved strip id is db-<n>; list and split ids are session ids', () => {
    assert.equal(isSessionStripId('db-4137'), false);
    assert.equal(isSessionStripId('db-4137-sp1'), true);
    assert.equal(isSessionStripId('ev-54118942'), true);
    assert.equal(isSessionStripId('ev-54118942-sp2'), true);
    assert.equal(isSessionStripId(null), true);
});

test('26H1LEV1034: the split piece db-4137-sp1 becomes db-75639 with the Save', () => {
    assert.equal(savedStripId('db-4137-sp1', 75639), 'db-75639');
    assert.equal(savedStripId('ev-54118942', 900), 'db-900');
});

test('a saved strip keeps its id; no DB id → no rename', () => {
    assert.equal(savedStripId('db-4178', 4178), 'db-4178');
    assert.equal(savedStripId('db-4137-sp1', null), 'db-4137-sp1');
    assert.equal(savedStripId('db-4137-sp1', 0), 'db-4137-sp1');
});

test('production of an unsaved strip on screen is held back, the rest is saved', () => {
    const onBoard = id => ['db-4137-sp1', 'db-4178'].includes(id);
    const { ok, held } = splitUnsavedEntries(
        [{ evId : 'db-4178' }, { evId : 'db-4137-sp1' }, { evId : 'db-9' }], e => e.evId, onBoard);
    assert.deepEqual(ok.map(e => e.evId), ['db-4178', 'db-9']);
    assert.deepEqual(held.map(e => e.evId), ['db-4137-sp1']);
});

test('an old row under a lost id (no strip on screen) stays editable', () => {
    const { ok, held } = splitUnsavedEntries([{ evId : 'db-4137-sp1' }], e => e.evId, () => false);
    assert.equal(ok.length, 1);
    assert.equal(held.length, 0);
});
