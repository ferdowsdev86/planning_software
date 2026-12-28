import test from 'node:test';
import assert from 'node:assert/strict';
import { planDedupe, uncoveredRows, dupTol, applyCeiling } from './dedupeService.mjs';

const d = s => new Date(s).getTime();

// 26H1LEV701 (2026-11-24): 5,080-pc order, two bars on MBM Line 06+07 —
// 4,905 for its four 19/12 POs (20/12) and 5,232 for the whole order (24/12),
// the four rows on BOTH bars
const R = { 805 : 1228, 806 : 2834, 807 : 400, 808 : 300, 5805 : 318 };
const rows = ids => ids.map(id => ({ id, qty : R[id] }));
test('rows: the later bar is cut to the rows no other bar holds', () => {
    const r = planDedupe({ bars : [
        { key : 'db-12176', qty : 4905, start : d('2026-12-20T12:33'), rows : rows([806, 808, 807, 805]) },
        { key : 'db-12175', qty : 5232, start : d('2026-12-24T17:37'), rows : rows([808, 807, 806, 5805, 805]) }
    ] });
    assert.equal(r.mode, 'rows');
    assert.ok(Math.abs(r.excess - 4905) <= 1);
    assert.deepEqual(r.changes, [{ key : 'db-12175', qty : 328, rows : [5805] }]);
    assert.equal(r.left, 0);
});

test('rows: a whole copy of a PO row goes — even when the order has other rows off the board', () => {
    // 26SPNAU022: PO 77175 (1,164) on a line bar AND a parked bar, 1,199 each;
    // the order's two other rows (92 pcs) are on no bar at all
    const r = planDedupe({ bars : [
        { key : 'line', qty : 1199, start : d('2026-11-11'), rows : [{ id : 1, qty : 1164 }] },
        { key : 'hold', qty : 1199, hold : true, start : d('2026-11-18'), rows : [{ id : 1, qty : 1164 }] }
    ] });
    assert.deepEqual(r.changes, [{ key : 'hold', qty : 0 }]);
    // 26SUBOR498: 295 pcs, two 304-pc bars on Line 09 (07/01 and 01/03) — no idList, the anchor row
    const s = planDedupe({ bars : [
        { key : 'a', qty : 304, start : d('2027-01-07'), rows : [{ id : 9, qty : 295 }] },
        { key : 'b', qty : 304, start : d('2027-03-01'), rows : [{ id : 9, qty : 295 }] }
    ] });
    assert.deepEqual(s.changes, [{ key : 'b', qty : 0 }]);
});

test('rows: split pieces sharing their rows add up to the order — nothing to cut; a fourth piece goes', () => {
    const shared = [{ id : 1, qty : 6000 }, { id : 2, qty : 4000 }];
    const three = [1, 2, 3].map(k => ({ key : k, qty : 3434, start : k, rows : shared }));
    const ok = planDedupe({ bars : three });
    assert.equal(ok.excess, 0);
    assert.deepEqual(ok.changes, []);
    const four = planDedupe({ bars : [...three, { key : 4, qty : 3434, start : 4, rows : shared }] });
    assert.deepEqual(four.changes, [{ key : 4, qty : 0 }]);
    assert.equal(four.left, 0);
});

test('rows: a bar over its own rows is cut down to them — a merged duplicate, an order that shrank', () => {
    // 26H1LEV975: ONE 7,573-pc bar for a 5,121-pc order (a 2,298-pc rest bar was merged into it)
    const r = planDedupe({ bars : [{ key : 'db-12221', qty : 7573, start : 1, rows : [{ id : 1, qty : 737 }, { id : 2, qty : 2038 }, { id : 3, qty : 2146 }, { id : 4, qty : 200 }] }] });
    assert.equal(r.mode, 'rows');
    assert.equal(r.changes.length, 1);
    assert.ok(Math.abs(r.changes[0].qty - 5275) <= 1, String(r.changes[0].qty));
    assert.deepEqual(r.changes[0].rows, [1, 2, 3, 4]);
    // two colour bars, one over its row: only that one is cut
    const t = planDedupe({ bars : [
        { key : 'black', qty : 1030, start : 1, rows : [{ id : 1, qty : 800 }] },
        { key : 'blue',  qty : 721,  start : 2, rows : [{ id : 2, qty : 700 }] }
    ] });
    assert.deepEqual(t.changes, [{ key : 'black', qty : 824, rows : [1] }]);
    // within the rounding: nothing
    assert.deepEqual(planDedupe({ bars : [{ key : 1, qty : 1035, rows : [{ id : 1, qty : 1000 }] }] }).changes, []);
    // 27H1LEV043: a 9,119-pc bar on 5,270 pcs of rows — but the ORDER (16,314) is 1,495 short on
    // its bars: the planner's distribution, nothing to cut; over by 500 → only 500 comes off
    const conf = [
        { key : 'a', qty : 6189, start : 1, rows : [{ id : 1, qty : 6000 }] },
        { key : 'b', qty : 9119, start : 2, rows : [{ id : 2, qty : 5270 }] }
    ];
    assert.deepEqual(planDedupe({ need : 16803, bars : conf }).changes, []);
    const over = planDedupe({ need : 15308 - 500, bars : conf });
    assert.deepEqual(over.changes, [{ key : 'b', qty : 8619, rows : [2] }]);
    assert.equal(over.excess, 500);
});

test('rows: a past line bar with nothing made gives first; a bar with production keeps what it made', () => {
    // 26H1LEV803 (2026-11-25): the order's old bar from 10/11 (893, 12 made) beside the 881-pc rest the
    // Auto plan planned again on 24/11 — the past bar shrinks to its 12 pcs, the rest stays whole
    const r = planDedupe({ bars : [
        { key : 'old', qty : 893, start : d('2026-11-10'), past : true, min : 12, rows : [{ id : 1, qty : 464 }, { id : 2, qty : 403 }] },
        { key : 'rest', qty : 881, start : d('2026-11-24'), rows : [{ id : 1, qty : 464 }, { id : 2, qty : 403 }] }
    ] });
    assert.deepEqual(r.changes, [{ key : 'old', qty : 12, rows : [1, 2] }]);
    // …and after the planner merged the two: ONE 1,774-pc bar with 12 made → 893
    const m = planDedupe({ bars : [{ key : 'db-12085', qty : 1774, start : d('2026-11-24'), min : 12, rows : [{ id : 1, qty : 464 }, { id : 2, qty : 403 }] }] });
    assert.deepEqual(m.changes, [{ key : 'db-12085', qty : 893, rows : [1, 2] }]);
    // a bar that made everything it holds is not cut below it, never removed
    const p = planDedupe({ bars : [
        { key : 'a', qty : 500, start : 1, min : 500, rows : [{ id : 1, qty : 485 }] },
        { key : 'b', qty : 500, start : 2, min : 500, rows : [{ id : 1, qty : 485 }] }
    ] });
    assert.deepEqual(p.changes, []);
    assert.equal(p.left, 500);
});

test('rows: Holding Row bars give first; completed bars never — the excess is reported', () => {
    // 26H1LEV746: 10,300 on a line + a 1,970 "rest" parked after the order was restored in full
    const r = planDedupe({ bars : [
        { key : 'line', qty : 10300, start : d('2026-11-24'), rows : [{ id : 1, qty : 10000 }] },
        { key : 'hold', qty : 1970, hold : true, start : d('2026-11-23'), rows : [{ id : 1, qty : 10000 }] }
    ] });
    assert.deepEqual(r.changes, [{ key : 'hold', qty : 0 }]);
    const f = planDedupe({ bars : [
        { key : 'a', qty : 4905, start : 1, fixed : true, rows : rows([806, 808, 807, 805]) },
        { key : 'b', qty : 5232, start : 2, fixed : true, rows : rows([808, 807, 806, 5805, 805]) }
    ] });
    assert.deepEqual(f.changes, []);
    assert.ok(Math.abs(f.left - 4905) <= 1);
});

test('order mode (rows unknown): the bars of one order carry at most its quantity', () => {
    const r = planDedupe({ need : 5232, bars : [
        { key : 'db-12176', qty : 4905, start : d('2026-12-20T12:33') },
        { key : 'db-12175', qty : 5232, start : d('2026-12-24T17:37') }
    ] });
    assert.equal(r.mode, 'order');
    assert.deepEqual(r.changes, [{ key : 'db-12175', qty : 327 }]);
    // three synchronized split pieces, each rounded up: no duplicate
    const ok = planDedupe({ need : 10300, bars : [{ key : 1, qty : 3434, start : 1 }, { key : 2, qty : 3434, start : 2 }, { key : 3, qty : 3434, start : 3 }] });
    assert.deepEqual(ok.changes, []);
    // a sliver would be left: the bar goes with it
    const s = planDedupe({ need : 1000, bars : [{ key : 'a', qty : 1000, start : 1 }, { key : 'b', qty : 1005, start : 2 }] });
    assert.deepEqual(s.changes, [{ key : 'b', qty : 0 }]);
    // projection pieces of an order whose confirm bars carry it all (need 0): every piece goes
    const z = planDedupe({ need : 0, bars : [{ key : 'p1', qty : 9874, start : 2 }, { key : 'p2', qty : 3239, start : 1 }, { key : 'p3', qty : 3690, hold : true, start : 3 }] });
    assert.deepEqual(z.changes, [{ key : 'p3', qty : 0 }, { key : 'p1', qty : 0 }, { key : 'p2', qty : 0 }]);
    // 27H1LEV043: confirm bars carry 15,308 of 16,803 — the projection keeps 1,495, the later pieces go
    const m = planDedupe({ need : 16803 - 15308, bars : [{ key : 'p1', qty : 9874, start : 3 }, { key : 'p2', qty : 3239, start : 2 }, { key : 'p3', qty : 3690, hold : true, start : 1 }] });
    assert.deepEqual(m.changes, [{ key : 'p3', qty : 0 }, { key : 'p1', qty : 0 }, { key : 'p2', qty : 1495 }]);
    // under the lock: nothing is cut, the excess is reported
    const f = planDedupe({ need : 5232, bars : [{ key : 'a', qty : 4905, start : 1, fixed : true }, { key : 'b', qty : 5232, start : 2, fixed : true }] });
    assert.deepEqual(f.changes, []);
    assert.equal(f.left, 4905);
    assert.equal(dupTol(5232), 78);
});

test('order mode: the cut-down bar keeps the rows no other bar holds — when they make its new quantity', () => {
    const idList = [37234808, 37234807, 37234806, 37235805, 37234805];
    const others = [37234806, 37234808, 37234807, 37234805];
    const rowQty = new Map([[37234808, 300], [37234807, 400], [37234806, 2834], [37235805, 318], [37234805, 1228]]);
    assert.deepEqual(uncoveredRows({ idList, others, rowQty, base : 318 }), { ids : [37235805], apply : true });
    assert.equal(uncoveredRows({ idList, others : idList, rowQty, base : 318 }).apply, false);
    assert.equal(uncoveredRows({ idList, others, rowQty, base : 1000 }).apply, false);
    assert.deepEqual(uncoveredRows({ idList, others, base : 318 }), { ids : [37235805], apply : true });
    assert.equal(uncoveredRows({ idList, others : [], base : 5080 }).apply, false);
});

test('27SPJCP024: rows of deleted POs carry nothing — the order comes down to the list\'s Order Qty', () => {
    // order 6,754 (plan 6,957); the MBM board held 13,913: a merged strip still
    // standing on three rows whose PO the ERP had deleted (cap 0), a top-up and
    // the two group strips of the re-created POs
    const d = Date.parse;
    const bars = [
        { key : '51586', qty : 2823, start : d('2027-01-19'), rows : [{ id : 644, qty : 3612 }] },
        { key : '50152', qty : 207,  start : d('2027-01-21'), rows : [{ id : 645, qty : 201 }] },
        { key : '50158', qty : 3927, start : d('2027-01-25'), rows : [{ id : 644, qty : 3612 }, { id : 643, qty : 201 }] },
        { key : '12943', qty : 6956, start : d('2027-01-26'), rows : [{ id : 468, qty : 3612, cap : 0 }, { id : 642, qty : 2740 }, { id : 669, qty : 201, cap : 0 }, { id : 668, qty : 201, cap : 0 }] }
    ];
    const need = 6957;
    const p = planDedupe({ need, bars });
    const c = applyCeiling({ need, bars, changes : p.changes });
    assert.deepEqual(c.changes, [{ key : '12943', qty : 2822, rows : [642] }, { key : '50158', qty : 1105, rows : [644, 643] }]);
    assert.equal(2823 + 207 + 1105 + 2822, 6957);
    // CEIL's Holding Row: three strips on dead rows only, the order is planned on MBM — nothing of it is left for them
    const deadBars = [{ key : 'a', qty : 3927, hold : true, stale : true, start : 3 }, { key : 'b', qty : 207, hold : true, stale : true, start : 2 }, { key : 'c', qty : 207, hold : true, stale : true, start : 1 }];
    assert.deepEqual(applyCeiling({ need : 0, bars : deadBars }).changes.map(x => x.qty), [0, 0, 0]);
    // the same strips while the order has no living strip anywhere keep the order's quantity
    assert.deepEqual(applyCeiling({ need : 6957, bars : deadBars }).changes, []);
});


test('a rest strip the server parked gives first — the planner\'s strips on the lines stay (26SUJCP022)', () => {
    // 11,010-pc order shared out as 5,671 (rows 503 + 247 + 6,794) and 5,669 (row 3,466);
    // the server parked 2,099 + 242 for the rows it read short
    const bars = [
        { key : 'A', qty : 5671, start : 4, rows : [{ id : 1, qty : 503 }, { id : 2, qty : 247 }, { id : 3, qty : 6794 }] },
        { key : 'B', qty : 5669, start : 3, rows : [{ id : 4, qty : 3466 }] },
        { key : 'R1', qty : 2099, hold : true, filler : true, start : 1, rows : [{ id : 3, qty : 6794 }] },
        { key : 'R2', qty : 242, hold : true, filler : true, start : 1, rows : [{ id : 2, qty : 247 }] }
    ];
    const p = planDedupe({ need : 11340, bars });
    assert.deepEqual(p.changes.map(c => [c.key, c.qty]).sort(), [['R1', 0], ['R2', 0]]);
    assert.equal(p.left, 0);
    assert.equal(p.excess, 2341);
    // without the filler mark the row-wise cut still takes the line strip (unchanged behaviour)
    const q = planDedupe({ need : 11340, bars : bars.map(b => ({ ...b, filler : false })) });
    assert.ok(q.changes.some(c => c.key === 'B'));
});

test('a filler strip is not touched while the order is not over, and gives only what the order is over by', () => {
    const rows = [{ id : 1, qty : 1000 }];
    assert.deepEqual(planDedupe({ need : 2060, bars : [{ key : 'A', qty : 1030, rows }, { key : 'R', qty : 1030, hold : true, filler : true, rows : [{ id : 2, qty : 1000 }] }] }).changes, []);
    const p = planDedupe({ need : 2060, bars : [{ key : 'A', qty : 1030, rows }, { key : 'R', qty : 1530, hold : true, filler : true, rows : [{ id : 2, qty : 1000 }] }] });
    assert.deepEqual(p.changes, [{ key : 'R', qty : 1030 }]);
    // a filler with production keeps what it made
    const m = planDedupe({ need : 1030, bars : [{ key : 'A', qty : 1030, rows }, { key : 'R', qty : 600, min : 200, hold : true, filler : true, rows }] });
    assert.deepEqual(m.changes.find(c => c.key === 'R'), { key : 'R', qty : 200 });
});
