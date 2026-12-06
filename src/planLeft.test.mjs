import test from 'node:test';
import assert from 'node:assert/strict';
import { planLeftOf, planQtyOf } from './planningData.js';

// planner, 2026-12-06 (26UNBES002): every sewn piece counts one against the
// plan quantity — the +3 % allowance is sewn too
test('plan pieces still to sew = plan qty − sewn', () => {
    assert.equal(planQtyOf(6000), 6180);
    assert.equal(planLeftOf(6000, { remaining : 2232, sewn : 3768 }), 2412);   // not 2,299 (3 % of the sewn part was dropped before)
    assert.equal(planLeftOf(6000, { remaining : 2232 }), 2412);                 // from the remaining pieces when sewn is not given
    assert.equal(planLeftOf(2000, { remaining : 0, sewn : 2000 }), 60);         // sewn to the order qty: 3 % left
    assert.equal(planLeftOf(2000, { remaining : 0, sewn : 2060 }), 0);          // sewn to the plan qty: complete
    assert.equal(planLeftOf(2000, { remaining : 0, sewn : 2500 }), 0);          // over-sewn: nothing left
    assert.equal(planLeftOf(2000, {}), 2060);                                   // nothing sewn
    assert.equal(planLeftOf(0, { sewn : 10 }), 0);
});
