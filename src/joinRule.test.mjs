import test from 'node:test';
import assert from 'node:assert/strict';
import { faceOf, joinFacesAllowed } from './joinRule.mjs';

const mbm = { mbmOrder : '27SPJCP006', color : 'BLACK', orderQty : 14175 };
const gsl = { mbmOrder : '27SPJCP006', color : 'BLACK', orderQty : 14175, os : { code : 'GSL-251489', mbm : '27SPJCP006' } };

test('face: the GSL order of a strip, none for an MBM strip', () => {
    assert.equal(faceOf(mbm), '');
    assert.equal(faceOf(gsl), 'GSL-251489');
    assert.equal(faceOf({ os : { code : ' gsl-251489 ' } }), 'GSL-251489');
    assert.equal(faceOf(null), '');
});

test('27SPJCP006: the MBM strip and the GSL strip of the same pieces stay two', () => {
    assert.equal(joinFacesAllowed(mbm, gsl), false);
    assert.equal(joinFacesAllowed(gsl, mbm), false);
});

test('strips of one face join as before', () => {
    assert.equal(joinFacesAllowed(mbm, { ...mbm }), true);
    assert.equal(joinFacesAllowed(gsl, { ...gsl }), true);
});

test('two different GSL orders of one MBM order stay apart', () => {
    assert.equal(joinFacesAllowed(gsl, { ...gsl, os : { code : 'GSL-251500' } }), false);
});

test('a strip on rows of a deleted GSL order joins nothing', () => {
    assert.equal(joinFacesAllowed(mbm, { ...mbm, osDead : true }), false);
    assert.equal(joinFacesAllowed({ ...gsl, osDead : true }, { ...gsl }), false);
});

test('missing strip: no join', () => {
    assert.equal(joinFacesAllowed(mbm, null), false);
});
