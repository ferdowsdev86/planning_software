import test from 'node:test';
import assert from 'node:assert/strict';
import { spillSurplus } from './prodSpill.mjs';

const strips = [
    { id : 'db-23721', qty : 1560, lineKey : 'c02', start : 10 },
    { id : 'db-12793', qty : 237, lineKey : 'c02', start : 20 }
];

test('2627G-S145: 1,546 typed on the 237-pc strip — the surplus goes to the 1,560-pc strip', () => {
    const r = spillSurplus({
        entries : [{ stripId : 'db-12793', d : '2026-12-21', qty : 1546 }], strips,
        store : { 'db-12793' : { '2026-11-29' : 14 } }
    });
    assert.deepEqual(r.rows, [
        { stripId : 'db-12793', d : '2026-12-21', qty : 223 },
        { stripId : 'db-23721', d : '2026-12-21', qty : 1323, spilled : true }
    ]);
    assert.deepEqual(r.moved, [{ from : 'db-12793', to : 'db-23721', d : '2026-12-21', qty : 1323 }]);
});

test('a figure the strip can hold is saved as typed', () => {
    const r = spillSurplus({ entries : [{ stripId : 'db-23721', d : '2026-12-21', qty : 900 }], strips, store : {} });
    assert.deepEqual(r.rows, [{ stripId : 'db-23721', d : '2026-12-21', qty : 900 }]);
    assert.equal(r.moved.length, 0);
});

test('correcting a saved day counts the other days only', () => {
    const r = spillSurplus({
        entries : [{ stripId : 'db-12793', d : '2026-12-21', qty : 230 }], strips,
        store : { 'db-12793' : { '2026-12-21' : 100, '2026-12-20' : 7 } }
    });
    assert.deepEqual(r.rows, [{ stripId : 'db-12793', d : '2026-12-21', qty : 230 }]);
});

test('the surplus adds to what the next strip already has that day; what no strip holds stays', () => {
    const r = spillSurplus({
        entries : [{ stripId : 'db-12793', d : '2026-12-21', qty : 2000 }], strips,
        store : { 'db-23721' : { '2026-12-21' : 60, '2026-12-20' : 1000 } }
    });
    // 237 stay, 500 fit on the other strip (1,560 − 1,060), 1,263 nowhere → back on the typed strip
    assert.deepEqual(r.rows, [
        { stripId : 'db-12793', d : '2026-12-21', qty : 1500 },
        { stripId : 'db-23721', d : '2026-12-21', qty : 560, spilled : true }
    ]);
});

test('another line, a Holding Row strip and a strip typed in the same save take nothing', () => {
    const all = [
        { id : 'a', qty : 100, lineKey : 'c02', start : 1 },
        { id : 'b', qty : 500, lineKey : 'c03', start : 2 },
        { id : 'h', qty : 500, lineKey : 'c02', start : 3, hold : true },
        { id : 'c', qty : 500, lineKey : 'c02', start : 4 }
    ];
    const r = spillSurplus({
        entries : [{ stripId : 'a', d : '2026-12-21', qty : 300 }, { stripId : 'c', d : '2026-12-21', qty : 50 }],
        strips : all, store : {}
    });
    assert.deepEqual(r.rows, [
        { stripId : 'a', d : '2026-12-21', qty : 300 },
        { stripId : 'c', d : '2026-12-21', qty : 50 }
    ]);
    assert.equal(r.moved.length, 0);
});
