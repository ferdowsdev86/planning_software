import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProfileEfficiency, stripEfficiency } from './stripEfficiency.mjs';

test('100 percent baseline preserves zero capability flags and strip multipliers', () => {
    const profile = Object.freeze({ _Default : 100, Chino : 100, Jacket : 0 });
    for (const product of ['Chino', 'Jacket', 'New style', '_Default']) {
        const base = resolveProfileEfficiency(profile, product, 60);
        assert.equal(base, 100);
        for (const strip of [75, 90, 100, 110]) assert.equal(stripEfficiency(base, strip), strip);
    }
    assert.equal(profile.Jacket, 0);
    assert.equal(resolveProfileEfficiency(null, 'Chino'), 100);
    assert.equal(resolveProfileEfficiency({ _Default : 100, Chino : 85 }, 'Chino', 100), 85);
});
