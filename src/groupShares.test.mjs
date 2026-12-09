import test from 'node:test';
import assert from 'node:assert/strict';
import { groupAllocation } from './groupShares.mjs';

const plan = x => Math.round(x * 1.03);

test('26SPNAU027: one strip with 558 pcs left does not make every colour planned', () => {
    const rows = [{ key : '13S', qty : 2400, sewn : 959 }, { key : '2TK', qty : 8400, sewn : 8400 },
                  { key : '42T', qty : 2400, sewn : 10 }, { key : '63D', qty : 1800, sewn : 36 }];
    const a = groupAllocation(rows, 3378 - 2820, 0, plan);
    assert.ok(a);
    assert.equal(a.get('13S').line, 558);            // the strip's rest goes to the first row that still needs it
    assert.equal(a.get('2TK').cap, 0);               // sewn in full: nothing to plan
    assert.equal(a.get('42T').line, 0);
    assert.equal(a.get('63D').line, 0);
    const total = [...a.values()].reduce((t, x) => t + x.line, 0);
    assert.equal(total, 558);                        // shared once, never per row
});

test('strips that cover what is left leave the rows as they are', () => {
    const rows = [{ key : 'a', qty : 1000, sewn : 0 }, { key : 'b', qty : 2000, sewn : 0 }];
    assert.equal(groupAllocation(rows, 3090, 0, plan), null);
    assert.equal(groupAllocation(rows, 2800, 0, plan), null);     // ≥ 90 % of the 3,090 left
});

test('Holding Row quantity fills what the line strips do not cover', () => {
    const rows = [{ key : 'a', qty : 1000, sewn : 0 }, { key : 'b', qty : 2000, sewn : 0 }];
    const a = groupAllocation(rows, 1030, 1500, plan);
    assert.deepEqual(a.get('a'), { line : 1030, hold : 0, cap : 1030 });
    assert.deepEqual(a.get('b'), { line : 0, hold : 1500, cap : 2060 });
});

test('nothing left to sew → null (rows keep their reading)', () => {
    assert.equal(groupAllocation([{ key : 'a', qty : 100, sewn : 100 }], 0, 0, plan), null);
});
