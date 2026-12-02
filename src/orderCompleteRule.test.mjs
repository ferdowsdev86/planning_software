import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderErpOpen } from './orderCompleteRule.mjs';

test('GSL-251187: the last strip finished on the board, the ERP had 10,277 of 16,300 sewn → the order stays open', () => {
    const r = orderErpOpen([{ id : 86663467, qty : 16300, sewn : 10277 }]);
    assert.equal(r.open, true);
    assert.equal(r.short, 6023);
    // …and on 02/12 (14,581 sewn): still 1,719 short, more than 3 %
    assert.equal(orderErpOpen([{ id : 1, qty : 16300, sewn : 14581 }]).open, true);
});

test('sewn in full, or short within the 3 % tolerance → the order may complete', () => {
    assert.equal(orderErpOpen([{ id : 1, qty : 16300, sewn : 16300 }]).open, false);
    assert.equal(orderErpOpen([{ id : 1, qty : 16300, sewn : 16420 }]).open, false);   // over-sewn
    assert.equal(orderErpOpen([{ id : 1, qty : 2800, sewn : 2797 }]).open, false);     // 3 pcs short
    assert.equal(orderErpOpen([{ id : 1, qty : 10000, sewn : 9700 }]).open, false);    // exactly 3 %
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
    assert.deepEqual([r.qty, r.sewn, r.short, r.open], [5000, 3500, 1500, true]);
});
