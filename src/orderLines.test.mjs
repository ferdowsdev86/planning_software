import test from 'node:test';
import assert from 'node:assert/strict';
import { orderLineRows, lineDayRows, prodBaseRef } from './orderLines.mjs';

test('26SPJCP081: one row per line — Updated / Balance / Allocated, as FastReact lists the Sew rows', () => {
    const { rows, total } = orderLineRows({
        strips : [
            { id : 'db-1', lineKey : 'C01', line : 'CEIL Line 01', floor : 'FLR-02', unit : 'CEIL', qty : 8000, made : 6665 },
            { id : 'db-2', lineKey : 'C01', line : 'CEIL Line 01', floor : 'FLR-02', unit : 'CEIL', qty : 7344, made : 0 },
            { id : 'db-3', lineKey : 'C27', line : 'CEIL Line 27', floor : 'FLR-04', unit : 'CEIL', qty : 18293, made : 10410 },
            { id : 'db-4', lineKey : 'hold-2', line : 'Holding Row', floor : 'FLR-04', unit : 'CEIL', hold : true, qty : 16819, made : 0 }
        ]
    });
    assert.deepEqual(rows.map(r => [r.line, r.updated, r.balance, r.allocated, r.strips.length]), [
        ['CEIL Line 01', 6665, 8679, 15344, 2],
        ['CEIL Line 27', 10410, 7883, 18293, 1],
        ['Holding Row', 0, 16819, 16819, 1]
    ]);
    assert.deepEqual(total, { allocated : 50456, updated : 17075, balance : 33381 });
});

test('a strip never counts more made than its own quantity', () => {
    const { rows } = orderLineRows({ strips : [{ id : 'a', lineKey : 'L1', line : 'Line 1', unit : 'AQL', qty : 1055, made : 9507 }] });
    assert.deepEqual([rows[0].updated, rows[0].balance, rows[0].allocated], [1055, 0, 1055]);
});

test('production of a strip that left the board adds to its line (Updated and Allocated), never to Balance', () => {
    const { rows, total } = orderLineRows({
        strips : [{ id : 'db-9', lineKey : 'C01', line : 'CEIL Line 01', floor : 'FLR-02', unit : 'CEIL', qty : 1000, made : 200 }],
        prod : [
            { ref : 'db-9:po77', line : 'CEIL Line 01', unit : 'CEIL', qty : 200 },        // the live strip's own — counted from the strip
            { ref : 'db-5', line : 'ceil line 01', unit : 'ceil', qty : 3000 },           // finished strip, same line
            { ref : 'db-6:po12:44', line : 'CEIL Line 14', floor : 'FLR-03', unit : 'CEIL', qty : 500 },
            { ref : 'db-6:po13:44', line : 'CEIL Line 14', floor : 'FLR-03', unit : 'CEIL', qty : 250 },
            { ref : 'db-7', line : 'CEIL Line 14', unit : 'CEIL', qty : 0 }
        ]
    });
    assert.deepEqual(rows.map(r => [r.line, r.updated, r.balance, r.allocated, r.finished, r.offBoard]), [
        ['CEIL Line 01', 3200, 800, 4000, 3000, false],
        ['CEIL Line 14', 750, 0, 750, 750, true]
    ]);
    assert.equal(rows[1].key, 'off:CEIL|CEIL LINE 14');
    assert.deepEqual(total, { allocated : 4750, updated : 3950, balance : 800 });
});

test('lines in natural order, the Holding Row after them, off-board lines last', () => {
    const { rows } = orderLineRows({
        strips : [
            { id : '1', lineKey : 'h', line : 'Holding Row', hold : true, unit : 'AQL', qty : 10, made : 0 },
            { id : '2', lineKey : 'L10', line : 'Line 10', unit : 'AQL', qty : 10, made : 0 },
            { id : '3', lineKey : 'L2', line : 'Line 2', unit : 'AQL', qty : 10, made : 0 }
        ],
        prod : [{ ref : 'x', line : 'Line 1', unit : 'AQL', qty : 5 }]
    });
    assert.deepEqual(rows.map(r => r.line), ['Line 2', 'Line 10', 'Holding Row', 'Line 1']);
    assert.deepEqual(orderLineRows().rows, []);
});

test('prodBaseRef: the bar behind a saved row', () => {
    assert.equal(prodBaseRef('db-123:po45:7'), 'db-123');
    assert.equal(prodBaseRef('db-123'), 'db-123');
    assert.equal(prodBaseRef('erp-9:po9:3'), 'erp-9');
});

test('a line\'s dates: strip after strip, running plan, status by date', () => {
    const rows = lineDayRows({
        today : '2026-11-29',
        strips : [
            { id : 'a', label : 'PO1 · Blue',
                plan : { '2026-11-27' : { q : 500 }, '2026-11-28' : { q : 0, off : true }, '2026-11-29' : { q : 500 } },
                actual : { '2026-11-27' : { qty : 450, erp : true, lines : ['Line 1'] } } },
            { id : 'b', label : 'PO2 · Red',
                plan : { '2026-11-29' : { q : 100 }, '2026-11-30' : { q : 600 } },
                actual : { '2026-11-29' : { qty : 80, manual : true } } }
        ]
    });
    assert.deepEqual(rows.map(r => [r.d, r.stripId, r.planQ, r.cumPlan, r.prodQty, r.status, r.editable, r.off]), [
        ['2026-11-27', 'a', 500, 500, 450, 'ERP', true, false],     // 2026-12-28: an ERP day takes the planner's figure too
        ['2026-11-28', 'a', 0, 500, '', 'Pending', true, true],
        ['2026-11-29', 'a', 500, 1000, '', 'Today — pending', true, false],
        ['2026-11-29', 'b', 100, 1100, 80, 'Updated', true, false],
        ['2026-11-30', 'b', 600, 1700, '', 'Future', true, false]
    ]);
    assert.equal(rows[0].wd, 'Fri');
    assert.equal(rows[0].lines, 'Line 1');
    assert.equal(rows[3].key, 'b|2026-11-29');
});

test('a day off shows once, and not beside a working row of the same date', () => {
    const rows = lineDayRows({
        today : '2026-11-01',
        strips : [
            { id : 'a', plan : { '2026-11-06' : { q : 0, off : true }, '2026-11-07' : { q : 0, off : true } }, actual : {} },
            { id : 'b', plan : { '2026-11-06' : { q : 0, off : true }, '2026-11-07' : { q : 300 } }, actual : {} }
        ]
    });
    assert.deepEqual(rows.map(r => [r.d, r.stripId, r.off]), [['2026-11-06', 'a', true], ['2026-11-07', 'b', false]]);
});

test('production of strips off the board: read-only rows, one per date', () => {
    const rows = lineDayRows({
        today : '2026-11-29',
        strips : [{ id : 'a', plan : { '2026-11-28' : { q : 400 } }, actual : {} }],
        finished : [
            { ymd : '2026-11-20', qty : 300, label : 'PO7' }, { ymd : '2026-11-20', qty : 200.4, label : 'PO8' },
            { ymd : '2026-11-28', qty : 50, label : 'PO7' }, { ymd : '', qty : 9 }, { ymd : '2026-11-21', qty : 0 }
        ]
    });
    assert.deepEqual(rows.map(r => [r.d, r.finished, r.prodQty, r.editable, r.strip, r.status]), [
        ['2026-11-20', true, 500, false, 'PO7, PO8', 'Strip off the board'],
        ['2026-11-28', true, 50, false, 'PO7', 'Strip off the board'],
        ['2026-11-28', false, '', true, '', 'Pending']
    ]);
    assert.deepEqual(lineDayRows(), []);
});

test('a strip planned ahead of today: the last working days take its production (a future day too since 2026-12-28)', () => {
    // CEIL Line 01, 26H1LEV636 on 25/12: planned 26 → 27/12, already sewn on the line
    const rows = lineDayRows({
        today : '2026-12-25', recent : ['2026-12-24', '2026-12-23', '2026-12-22'],
        strips : [{ id : 'db-18999', plan : { '2026-12-26' : { q : 1885 }, '2026-12-27' : { q : 1466 } }, actual : {} }]
    });
    assert.deepEqual(rows.map(r => [r.d, r.planQ, r.status, r.editable]), [
        ['2026-12-22', 0, 'Pending — before the plan', true],
        ['2026-12-23', 0, 'Pending — before the plan', true],
        ['2026-12-24', 0, 'Pending — before the plan', true],
        ['2026-12-26', 1885, 'Future', true],
        ['2026-12-27', 1466, 'Future', true]
    ]);
    assert.equal(rows[2].cumPlan, 0);
    assert.equal(rows[4].cumPlan, 3351);
});

test('a figure already saved on a future day can still be corrected', () => {
    const rows = lineDayRows({
        today : '2026-12-26', recent : ['2026-12-24'],
        strips : [{ id : 'a', plan : { '2026-12-26' : { q : 900 }, '2026-12-27' : { q : 900 } }, actual : { '2026-12-27' : { qty : 1000, manual : true } } }]
    });
    assert.deepEqual(rows.map(r => [r.d, r.status, r.editable]), [
        ['2026-12-24', 'Pending — before the plan', true],
        ['2026-12-26', 'Today — pending', true],
        ['2026-12-27', 'Updated', true]
    ]);
});

test('recent days: under the line\'s first strip only, not when a strip has a day before today, never on the Holding Row', () => {
    const ahead = [
        { id : 'h', hold : true, plan : { '2026-12-28' : { q : 500 } }, actual : {} },
        { id : 'b', plan : { '2026-12-27' : { q : 500 } }, actual : {} },
        { id : 'c', plan : { '2026-12-28' : { q : 500 } }, actual : {} }
    ];
    const rows = lineDayRows({ today : '2026-12-26', recent : ['2026-12-24', '2026-12-23', '2026-12-24'], strips : ahead });
    assert.deepEqual(rows.filter(r => r.early).map(r => [r.d, r.stripId]), [['2026-12-23', 'b'], ['2026-12-24', 'b']]);
    // a strip of the line already has 24/12: its days are the days to type on
    const running = [{ id : 'a', plan : { '2026-12-24' : { q : 300 }, '2026-12-26' : { q : 300 } }, actual : {} }, ...ahead];
    assert.equal(lineDayRows({ today : '2026-12-26', recent : ['2026-12-24', '2026-12-23'], strips : running }).filter(r => r.early).length, 0);
    // a Holding Row lane has no days at all
    assert.equal(lineDayRows({ today : '2026-12-26', recent : ['2026-12-24'], strips : [ahead[0]] }).filter(r => r.early).length, 0);
});

test('any date: every day is editable, days without a plan up to today become rows, a date added by hand too (planner, 2026-12-28)', () => {
    const strips = [{ id : 'db-1', plan : { '2026-12-24' : { q : 700 }, '2026-12-26' : { q : 700 }, '2026-12-30' : { q : 500 } },
        actual : { '2026-12-24' : { qty : 650, erp : true } } }];
    const rows = lineDayRows({ today : '2026-12-28', strips,
        fill : ['2026-12-28', '2026-12-27', '2026-12-26', '2026-12-24', '2026-12-23'], extra : ['2027-01-02', '2026-12-20'], hostId : 'db-1' });
    assert.deepEqual(rows.map(r => r.d), ['2026-12-20', '2026-12-24', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-30', '2027-01-02']);
    assert.ok(rows.every(r => r.editable && r.stripId === 'db-1'));          // ERP day, future day, added days: all take a figure
    assert.deepEqual(rows.filter(r => r.noPlan).map(r => r.d), ['2026-12-20', '2026-12-27', '2026-12-28', '2027-01-02']);
    assert.equal(rows.find(r => r.d === '2026-12-23'), undefined);           // before the line's first day: only by hand
    // two strips: the day goes to the strip that started last before it; the Holding Row takes a date only by hand
    const two = [{ id : 'a', plan : { '2026-12-20' : { q : 1 } }, actual : {} }, { id : 'b', plan : { '2026-12-24' : { q : 1 } }, actual : {} }];
    const r2 = lineDayRows({ today : '2026-12-28', strips : two, fill : ['2026-12-22', '2026-12-26'] });
    assert.equal(r2.find(r => r.d === '2026-12-22').stripId, 'a');
    assert.equal(r2.find(r => r.d === '2026-12-26').stripId, 'b');
    const hold = [{ id : 'h', hold : true, plan : {}, actual : {} }];
    assert.equal(lineDayRows({ today : '2026-12-28', strips : hold, fill : ['2026-12-27'] }).length, 0);
    assert.deepEqual(lineDayRows({ today : '2026-12-28', strips : hold, extra : ['2026-12-27'] }).map(r => r.stripId), ['h']);
});

test('GSL-251265: finished strips count as plan and actual; variance = cum. actual − cum. plan, none on a future day', async () => {
    const { lineDayView } = await import('./orderLines.mjs');
    const rows = lineDayRows({
        today : '2026-12-28',
        strips : [{ id : 'a', plan : { '2026-12-22' : { q : 1175 }, '2026-12-26' : { q : 722 }, '2026-12-27' : { q : 1023 }, '2026-12-28' : { q : 1116 }, '2026-12-29' : { q : 1116 }, '2026-12-30' : { q : 245 } },
            actual : { '2026-12-22' : { qty : 3000, manual : true }, '2026-12-26' : { qty : 1000, manual : true } } }],
        finished : [{ ymd : '2026-11-29', qty : 305 }, { ymd : '2026-12-22', qty : 1042 }, { ymd : '2026-12-24', qty : 12811 }]
    });
    const v = lineDayView(rows, '2026-12-28');
    assert.deepEqual(v.rows.map(r => [r.d, r.finished, r.planQ, r.cumPlan, r.cumAct, r.diff]), [
        ['2026-11-29', true, 305, 305, 305, 0],
        ['2026-12-22', true, 1042, 1347, 1347, 0],
        ['2026-12-22', false, 1175, 2522, 4347, 1825],
        ['2026-12-24', true, 12811, 15333, 17158, 1825],
        ['2026-12-26', false, 722, 16055, 18158, 2103],
        ['2026-12-27', false, 1023, 17078, 18158, 1080],
        ['2026-12-28', false, 1116, 18194, 18158, -36],
        ['2026-12-29', false, 1116, 19310, 18158, null],
        ['2026-12-30', false, 245, 19555, 18158, null]
    ]);
    assert.deepEqual([v.plan, v.act, v.diff], [19555, 18158, -36]);
    // a figure typed on a future day is judged
    rows[7].prodQty = 1200;
    assert.equal(lineDayView(rows, '2026-12-28').rows[7].diff, 18158 + 1200 - 19310);
});
