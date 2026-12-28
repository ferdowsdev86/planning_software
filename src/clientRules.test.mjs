import test from 'node:test';
import assert from 'node:assert/strict';
import { CLIENT_RULES, saveAllowed } from './clientRules.mjs';

test('a Save from the current bundle is written', () => {
    assert.equal(saveAllowed(CLIENT_RULES), true);
    assert.equal(saveAllowed(CLIENT_RULES + 1, CLIENT_RULES), true);
});

test('a Save from an older bundle, or one that names no version, is refused', () => {
    assert.equal(saveAllowed(20261227, 20261228), false);
    assert.equal(saveAllowed(undefined, 20261228), false);
    assert.equal(saveAllowed(null, 20261228), false);
    assert.equal(saveAllowed('abc', 20261228), false);
});

test('MIN_CLIENT_RULES=0 switches the check off', () => {
    assert.equal(saveAllowed(undefined, 0), true);
    assert.equal(saveAllowed(undefined, '0'), true);
});
