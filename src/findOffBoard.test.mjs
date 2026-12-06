import test from 'node:test';
import assert from 'node:assert/strict';
import { groupOffBoard, poolOffBoard, capToList, spillDone } from './findOffBoard.mjs';

const planQty = q => (q > 0 ? q + Math.round(q * 0.03) : 0);

test('26WOJCP003: the two strips on the board + the parts off the board = the plan quantity, the output = the ERP', () => {
    // three POs (6,287 pcs): one strip of 3,230 left on Line 42, the other half sewn on Line 44 and taken off
    const a = groupOffBoard({ groupQty : 6287, groupSewn : 4083, strips : [{ qty : 3230, done : 1300 }], planQty });
    assert.deepEqual([a.qty, a.done, a.status, a.full, a.onBoard], [3246, 2783, 'part', 6476, 3230]);   // 2,783 of 3,246 plan pcs sewn: 463 to go
    // the fourth PO (1,067 pcs): a strip of 1,004 with nothing counted on it, the ERP has 1,088 sewn
    const b = groupOffBoard({ groupQty : 1067, groupSewn : 1088, strips : [{ qty : 1004, done : 0 }], planQty });
    assert.deepEqual([b.qty, b.done, b.status], [95, 1088, 'complete']);
    assert.equal(3230 + 1004 + a.qty + b.qty, planQty(7354));          // 7,575
    assert.equal(1300 + 0 + a.done + b.done, 4083 + 1088);              // 5,171 = the ERP's output
});

test('a group that stands on the board in full has no extra row (rounding of split pieces is not a part)', () => {
    assert.equal(groupOffBoard({ groupQty : 1000, groupSewn : 0, strips : [{ qty : 1030, done : 0 }], planQty }), null);
    assert.equal(groupOffBoard({ groupQty : 1000, groupSewn : 400, strips : [{ qty : 514, done : 400 }, { qty : 514, done : 0 }], planQty }), null);
    assert.equal(groupOffBoard({ groupQty : 1000, strips : [{ qty : 1400, done : 0 }], planQty }), null);   // more on the board than the rows hold
    assert.equal(groupOffBoard({ groupQty : 0, strips : [], planQty }), null);
    assert.equal(groupOffBoard({ groupQty : 1000, strips : [] }), null);
});

test('status: complete when the output covers the part\'s PLAN quantity, part when some of it is sewn, off when nothing is', () => {
    // half lost without any production
    const lost = groupOffBoard({ groupQty : 10000, groupSewn : 4000, strips : [{ qty : 5150, done : 4000 }], planQty });
    assert.deepEqual([lost.qty, lost.done, lost.status], [5150, 0, 'off']);
    // 500 pcs sewn that no strip counts — the output (4,500) does not cover the missing 5,000 ERP pcs
    const part = groupOffBoard({ groupQty : 10000, groupSewn : 4500, strips : [{ qty : 5150, done : 4000 }], planQty });
    assert.deepEqual([part.done, part.status], [500, 'part']);
    // 1,000 pcs no strip counts do not reach the part's 5,150 plan pcs: still part (2026-12-06 — the allowance is sewn too)
    const cov = groupOffBoard({ groupQty : 10000, groupSewn : 5000, strips : [{ qty : 5150, done : 4000 }], planQty });
    assert.deepEqual([cov.done, cov.status], [1000, 'part']);
    // the output no strip counts reaches the part's plan quantity: complete
    const cov2 = groupOffBoard({ groupQty : 10000, groupSewn : 9150, strips : [{ qty : 5150, done : 4000 }], planQty });
    assert.deepEqual([cov2.done, cov2.status], [5150, 'complete']);
    // the rows are sewn to their whole PLAN quantity: complete even when the strips count the whole output
    const full = groupOffBoard({ groupQty : 1000, groupSewn : 1030, strips : [{ qty : 500, done : 1030 }], planQty });
    assert.deepEqual([full.qty, full.done, full.status], [530, 0, 'complete']);
    // sewn to the order quantity only: 3 % still to sew → part
    const short = groupOffBoard({ groupQty : 1000, groupSewn : 1000, strips : [{ qty : 500, done : 500 }], planQty });
    assert.deepEqual([short.qty, short.done, short.status], [530, 500, 'part']);
    // 26UNBES002 (2026-12-06): 6,000 pcs, 3,768 sewn, 1,149 + 1,150 on the board → the part of 3,881 is 113 short
    const u = groupOffBoard({ groupQty : 6000, groupSewn : 3768, strips : [{ qty : 1149, done : 0 }, { qty : 1150, done : 0 }], planQty });
    assert.deepEqual([u.qty, u.done, u.status], [3881, 3768, 'part']);
});

test('a pool row: sewn to its plan qty → complete, partly sewn → complete + unplanned, not sewn → unplanned', () => {
    assert.deepEqual(poolOffBoard({ orderQty : 2000, remaining : 0, sewn : 2060, planQty }), { complete : { qty : 2060, done : 2060 }, unplanned : null });
    // sewn to the order quantity: the 3 % allowance is still to sew (2026-12-06)
    assert.deepEqual(poolOffBoard({ orderQty : 2000, remaining : 0, sewn : 2000, planQty }), { complete : { qty : 2000, done : 2000 }, unplanned : { qty : 60 } });
    assert.deepEqual(poolOffBoard({ orderQty : 2000, remaining : 1500, sewn : 500, planQty }), { complete : { qty : 500, done : 500 }, unplanned : { qty : 1560 } });
    assert.deepEqual(poolOffBoard({ orderQty : 2000, planQty }), { complete : null, unplanned : { qty : 2060 } });
    assert.deepEqual(poolOffBoard({ orderQty : 2000, remaining : 2000, sewn : 0, planQty }), { complete : null, unplanned : { qty : 2060 } });
    // the rest of a group whose other rows are on a bar: remaining below the quantity, output not known per row
    assert.deepEqual(poolOffBoard({ orderQty : 800, remaining : 300, sewn : 0, planQty }), { complete : { qty : 500, done : 500 }, unplanned : { qty : 324 } });
    assert.deepEqual(poolOffBoard({ orderQty : 0, planQty }), { complete : null, unplanned : null });
});

test('26SPJCP104: the strips hold the whole list quantity — no further quantity, the output no strip counts stays', () => {
    // list 10,421 → 10,734 plan pcs, all on two strips; the strips still name 6,321 pcs of a deleted GSL order
    const g = groupOffBoard({ groupQty : 16742, groupSewn : 3485, strips : [{ qty : 2334, done : 0 }, { qty : 8400, done : 965 }], planQty });
    assert.deepEqual([g.qty, g.done, g.status], [6510, 2520, 'part']);
    const out = capToList({ parts : [g], listPlanQty : planQty(10421), onBoard : 10734 });
    assert.deepEqual(out.map(p => [p.qty, p.done, p.status]), [[0, 2520, 'sewn']]);
});

test('capToList: a part inside the list stays, one beyond it is cut or goes; unknown list quantity cuts nothing', () => {
    const parts = [{ qty : 300, done : 300, status : 'complete' }, { qty : 500, done : 0, status : 'unplanned' }, { qty : 200, done : 0, status : 'off' }];
    assert.deepEqual(capToList({ parts, listPlanQty : 2000, onBoard : 1000 }), parts);
    assert.deepEqual(capToList({ parts, listPlanQty : 1600, onBoard : 1000 }).map(p => [p.qty, p.status]), [[300, 'complete'], [300, 'unplanned']]);
    assert.deepEqual(capToList({ parts, listPlanQty : 1003, onBoard : 1000 }).map(p => [p.qty, p.status]), [[0, 'sewn']]);
    assert.equal(capToList({ parts, listPlanQty : null, onBoard : 1000 }), parts);
});

test('26SPJCP081: the part off the board made more than its quantity — the surplus goes to the strip on the line', () => {
    const done = spillDone([{ qty : 5579, done : 2071 }, { qty : 28057, done : 29186 }]);
    assert.deepEqual(done, [3200, 28057]);
    assert.equal(done[0] + done[1], 2071 + 29186);
});

test('spillDone: nobody has room — the surplus stays where it was; rows without quantity neither give nor take', () => {
    assert.deepEqual(spillDone([{ qty : 100, done : 130 }, { qty : 50, done : 50 }]), [130, 50]);
    assert.deepEqual(spillDone([{ qty : 100, done : 90 }, { qty : 0, done : 400 }]), [90, 400]);
    assert.deepEqual(spillDone([{ qty : 100, done : 120 }, { qty : 100, done : 10 }, { qty : 100, done : 95 }]), [100, 30, 95]);
    assert.deepEqual(spillDone([]), []);
});
