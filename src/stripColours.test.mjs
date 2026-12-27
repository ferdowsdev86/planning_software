import test from 'node:test';
import assert from 'node:assert/strict';
import { stripColours } from './stripColours.mjs';

test('a merged strip lists every colour of its PO rows (27H1LEV034)', () => {
    const raw = { color : '00ADN-0015', rowQty : [
        { id : 15614320, qty : 664,  color : '00ADN-0013' },
        { id : 15614322, qty : 1992, color : '00ADN-0014' },
        { id : 15614319, qty : 1105, color : '00ADN-0016' },
        { id : 15614318, qty : 340,  color : '00ADN-0015' },
        { id : 15614323, qty : 2013, color : '00ADN-0016' },
        { id : 15614325, qty : 1615, color : '00ADN-0014' },
        { id : 15614324, qty : 650,  color : '00ADN-0014' }
    ] };
    assert.deepEqual(stripColours(raw), [
        { color : '00ADN-0013', qty : 664 },
        { color : '00ADN-0014', qty : 4257 },
        { color : '00ADN-0016', qty : 3118 },
        { color : '00ADN-0015', qty : 340 }
    ]);
});

test('a one-colour strip stays one colour', () => {
    assert.deepEqual(stripColours({ color : 'RED', rowQty : [{ id : 1, qty : 10, color : 'RED' }, { id : 2, qty : 5, color : 'RED' }] }), [{ color : 'RED', qty : 15 }]);
});

test('dead rows carry no colour; no row colours → the anchor colour', () => {
    assert.deepEqual(stripColours({ color : 'RED', rowQty : [{ id : 1, qty : 10, color : 'RED' }, { id : 2, qty : 5, color : 'BLUE', dead : 1 }] }), [{ color : 'RED', qty : 10 }]);
    assert.deepEqual(stripColours({ color : 'RED', rowQty : [{ id : 1, qty : 10 }] }), [{ color : 'RED', qty : 0 }]);
    assert.deepEqual(stripColours({ color : 'RED' }), [{ color : 'RED', qty : 0 }]);
    assert.deepEqual(stripColours({}), []);
});
