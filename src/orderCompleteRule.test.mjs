import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderErpOpen } from './orderCompleteRule.mjs';

test('GSL-251187: the last strip finished on the board, the ERP had 10,277 of 16,300 sewn → the order stays open', () => {
    const r = orderErpOpen([{ id : 86663467, qty : 16300, sewn : 10277 }]);
    assert.equal(r.open, true);
    assert.equal(r.short, 6512);          // 16,789 plan pcs − 10,277 (2026-12-06: short of the PLAN quantity)
    assert.equal(r.planQty, 16789);
    // …and on 02/12 (14,581 sewn): still 2,208 plan pcs short
    assert.equal(orderErpOpen([{ id : 1, qty : 16300, sewn : 14581 }]).open, true);
});

test('sewn to the plan quantity → the order may complete; short of it → open (2026-12-06)', () => {
    assert.equal(orderErpOpen([{ id : 1, qty : 16300, sewn : 16300 }]).open, true);     // the 3 % allowance is still to sew (2026-12-06)
    assert.equal(orderErpOpen([{ id : 1, qty : 16300, sewn : 16789 }]).open, false);    // = the plan quantity
    assert.equal(orderErpOpen([{ id : 1, qty : 16300, sewn : 16420 }]).open, true);    // over the order qty, under the plan qty
    assert.equal(orderErpOpen([{ id : 1, qty : 16300, sewn : 16900 }]).open, false);   // over-sewn
    assert.equal(orderErpOpen([{ id : 1, qty : 2800, sewn : 2797 }]).open, true);      // 87 plan pcs short
    assert.equal(orderErpOpen([{ id : 1, qty : 10000, sewn : 10300 }]).open, false);   // exactly the plan quantity
    assert.equal(orderErpOpen([{ id : 1, qty : 10000, sewn : 10299 }]).open, true);
    assert.equal(orderErpOpen([{ id : 1, qty : 10000, sewn : 9690 }]).open, true);
});

test('no ERP output at all (production reported by hand) decides nothing', () => {
    assert.equal(orderErpOpen([{ id : 1, qty : 5000, sewn : 0 }]).open, false);
    assert.equal(orderErpOpen([]).open, false);
    assert.equal(orderErpOpen([{ id : 1, qty : 0, sewn : 0 }]).open, false);
});

test('each PO-row group counts once, however many strips carry it', () => {
    const rows = [{ id : 7, qty : 3000, sewn : 3000 }, { id : 7, qty : 3000, sewn : 3000 }, { id : 8, qty : 2000, sewn : 500 }];
    const r = orderErpOpen(rows);
    assert.deepEqual([r.qty, r.planQty, r.sewn, r.short, r.open], [5000, 5150, 3500, 1650, true]);
});
