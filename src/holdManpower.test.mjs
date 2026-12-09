import test from 'node:test';
import assert from 'node:assert/strict';
import { holdManpowerOf, HOLD_AUTO_MANPOWER, HOLD_MANUAL_MANPOWER } from './holdManpower.mjs';

test('Holding Row manpower: Auto plan lane 400, the planner\'s own parks lane 70', () => {
    assert.equal(HOLD_AUTO_MANPOWER, 400);
    assert.equal(HOLD_MANUAL_MANPOWER, 70);
    assert.equal(holdManpowerOf({ parked : true }), 400);
    assert.equal(holdManpowerOf({ parked : true, holdManual : false }), 400);
    assert.equal(holdManpowerOf({ parked : true, holdManual : true }), 70);
    assert.equal(holdManpowerOf(null), 400);
});
