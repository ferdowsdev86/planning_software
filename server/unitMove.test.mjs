import test from 'node:test';
import assert from 'node:assert/strict';
import { barBoardUnit, movedOffLine } from './barUnit.mjs';
import { findMovedStrips, parkMovedStrips, parkMovedStripsAtomic, parkedNotes, hasRecordedOutput, stripRowIds } from './unitMove.mjs';

// the connection the module sees: the two reads answered, the writes recorded
const fakeDb = (strips, hosts = [{ line_unit : 2, own : 40, other : 4 }], { gone = [], projRows = [] } = {}) => {
    const writes = [];
    return {
        writes,
        async query(sql, params) {
            if (/^\s*SELECT e\.id, e\.project_id/.test(sql)) return [strips.filter(s => !params.length || params[0].includes(s.id))];
            if (/SELECT order_code, COALESCE\(prod_unit/.test(sql)) return [projRows];
            if (/FROM day_production_update_plan/.test(sql)) {
                return [strips.filter(s => Number(s.recorded) > 0).map(s => ({ event_id : s.id, qty : s.recorded }))];
            }
            if (/SELECT r\.unit_id AS line_unit/.test(sql)) return [hosts];
            writes.push({ sql, params });
            return [{ affectedRows : /^DELETE/.test(sql) && gone.includes(params[0]) ? 0 : 1 }];
        }
    };
};
// 27SUNAU021: planned on CEIL Line 21, now produced in AQL
const strip = (over = {}) => ({ id : 47340, project_id : 1, event_code : 'EV-C128086052-SEW-2', planning_order_id : 128086052,
    notes : JSON.stringify({ unit : 2, pq3 : true, erpFlag : 'order moved to production unit 3 (line belongs to unit 2)' }),
    percent_done : '0.00', event_status : 'draft', start_date : '2027-03-18 10:11:00', end_date : '2027-03-21 14:31:00',
    planned_quantity : '1237.00', resource_id : 55, line : 'CEIL Line 21', line_unit : 2, row_unit : 3,
    order_code : '27SUNAU021', recorded : '0', ...over });
const nothingSewn = async () => new Set();

test('moved off its line = both units have a board and they differ', () => {
    assert.equal(movedOffLine({ rowUnit : 3, lineUnit : 2 }), true);
    assert.equal(movedOffLine({ rowUnit : '2', lineUnit : 2 }), false);
    assert.equal(movedOffLine({ rowUnit : 16, lineUnit : 2 }), false);   // GSL: the line decides already
    assert.equal(movedOffLine({ rowUnit : 3, lineUnit : null }), false); // on the Holding Row
    assert.equal(movedOffLine({}), false);
});

test('a sewn strip is shown with its line, an unsewn one with its order', () => {
    assert.equal(barBoardUnit({ rowUnit : 3, lineUnit : 2, sewn : true }), 2);
    assert.equal(barBoardUnit({ rowUnit : 3, lineUnit : 2 }), 3);
    assert.equal(barBoardUnit({ rowUnit : 3, lineUnit : null, sewn : true }), 3);
});

test('output on record: production rows, progress, production cut off, completed', () => {
    assert.equal(hasRecordedOutput({ recorded : '0', percent_done : '0.00', notes : '{}' }), false);
    assert.equal(hasRecordedOutput({ recorded : '120' }), true);
    assert.equal(hasRecordedOutput({ percent_done : '4.00' }), true);
    assert.equal(hasRecordedOutput({ notes : '{"madeBase":300}' }), true);
    assert.equal(hasRecordedOutput({ event_status : 'completed' }), true);
});

test('a strip stands for its anchor row and its PO group', () => {
    assert.deepEqual(stripRowIds({ planning_order_id : 5, notes : '{"idList":[5,6,7]}' }), [5, 6, 7]);
    assert.deepEqual(stripRowIds({ planning_order_id : null, notes : 'old text' }), []);
});

test('parked notes keep the strip, name the old line, drop the old floor and flag', () => {
    const n = JSON.parse(parkedNotes('{"unit":2,"orderQty":1201,"erpFlag":"x","holdFloor":"F2","holdManual":true}', { unit : 3, line : 'CEIL Line 21' }));
    assert.equal(n.parked, true);
    assert.equal(n.unit, 3);
    assert.equal(n.orderQty, 1201);
    assert.equal(n.holdReason, 'Order moved to AQL in the ERP — was on CEIL Line 21');
    assert.equal('erpFlag' in n || 'holdFloor' in n || 'holdManual' in n, false);
    assert.equal(parkedNotes('legacy free text', { unit : 3, line : 'x' }), null);
});

test('an unsewn strip leaves the line: assignment, notes, change log, row released', async () => {
    const db = fakeDb([strip()]);
    const released = [];
    const parked = await parkMovedStrips(db, { erpSewn : nothingSewn, release : async (q, ids) => released.push(ids), today : '2026-12-05' });
    assert.deepEqual(parked, [{ id : 47340, order : '27SUNAU021', line : 'CEIL Line 21', unit : 'AQL' }]);
    assert.match(db.writes[0].sql, /^DELETE FROM planning_assignments/);
    assert.deepEqual(db.writes[0].params, [47340, 55]);
    assert.match(db.writes[1].sql, /^UPDATE planning_events/);
    assert.doesNotMatch(db.writes[1].sql, /start_date|end_date|planned_quantity/);   // dates and quantity stay
    assert.match(db.writes[2].sql, /INSERT INTO planning_change_logs/);
    assert.equal(JSON.parse(db.writes[2].params[2]).line, 'CEIL Line 21');
    assert.deepEqual(released, [[128086052]]);
});

test('a Save that moved the strip meanwhile wins', async () => {
    const db = fakeDb([strip()], undefined, { gone : [47340] });
    const parked = await parkMovedStrips(db, { erpSewn : nothingSewn, release : async () => assert.fail('released'), today : '2026-12-05' });
    assert.deepEqual(parked, []);
    assert.equal(db.writes.length, 1);
});

test('a strip with output stays: recorded, or started with ERP output', async () => {
    const started = strip({ id : 2, start_date : '2026-12-01 08:00:00' });
    const db = fakeDb([strip({ id : 1, recorded : '50' }), started]);
    const asked = [];
    const erpSewn = async list => { asked.push(...list.map(s => s.id)); return new Set([2]); };
    assert.deepEqual(await parkMovedStrips(db, { erpSewn, release : async () => {}, today : '2026-12-05' }), []);
    assert.deepEqual(asked, [2]);
    assert.equal(db.writes.length, 0);
});

test('a strip not started yet is not asked for ERP output', async () => {
    const [s] = await findMovedStrips(fakeDb([strip()]), { erpSewn : async () => assert.fail('asked'), today : '2026-12-05' });
    assert.equal(s.hasOutput, false);
});

test('a failed ERP lookup leaves started strips on their line', async () => {
    const db = fakeDb([strip({ start_date : '2026-12-01 08:00:00' })]);
    const parked = await parkMovedStrips(db, { erpSewn : async () => { throw new Error('ERP down'); }, release : async () => {}, today : '2026-12-05' });
    assert.deepEqual(parked, []);
    assert.equal(db.writes.length, 0);
});

test('lines that mostly host other units (legacy unit_id) are left alone', async () => {
    const db = fakeDb([strip()], [{ line_unit : 2, own : 3, other : 300 }]);
    assert.deepEqual(await findMovedStrips(db, { erpSewn : nothingSewn }), []);
});

test('only the strips asked for are judged; an empty list judges nothing', async () => {
    const db = fakeDb([strip(), strip({ id : 47341 })]);
    assert.deepEqual((await findMovedStrips(db, { ids : [47341], erpSewn : nothingSewn, today : '2026-12-05' })).map(s => s.id), [47341]);
    assert.deepEqual(await findMovedStrips(db, { ids : [], erpSewn : nothingSewn }), []);
});

test('a projection strip takes its order row\'s unit, the projection row first', async () => {
    const proj = strip({ id : 9, planning_order_id : null, event_code : 'ev-proj:27SUNAU021-3', order_code : null, row_unit : null, notes : '{}' });
    const db = fakeDb([proj], undefined, { projRows : [{ order_code : '27SUNAU021', pu : 3 }, { order_code : '27SUNAU021', pu : 2 }] });
    const [s] = await findMovedStrips(db, { erpSewn : nothingSewn, today : '2026-12-05' });
    assert.equal(s.order_code, '27SUNAU021');
    assert.equal(s.row_unit, 3);
    // an order no row knows is not judged
    assert.deepEqual(await findMovedStrips(fakeDb([proj]), { erpSewn : nothingSewn }), []);
});

const opts = release => ({ erpSewn : nothingSewn, release, today : '2026-12-05' });
const statements = db => db.writes.map(w => w.sql.trim().split(/\s+/).slice(0, 3).join(' '));
const fails = async () => { throw new Error('release failed'); };

test('inside a transaction: a savepoint, rolled back when parking fails half way', async () => {
    const ok = fakeDb([strip()]);
    assert.equal((await parkMovedStripsAtomic(ok, opts(async () => {}))).length, 1);
    assert.equal(statements(ok)[0], 'SAVEPOINT unit_move');
    assert.equal(statements(ok).at(-1), 'RELEASE SAVEPOINT unit_move');

    const bad = fakeDb([strip()]);
    await assert.rejects(parkMovedStripsAtomic(bad, opts(fails)), /release failed/);
    assert.equal(statements(bad).at(-1), 'ROLLBACK TO SAVEPOINT');
});

test('on a pool: its own transaction, rolled back on failure, connection returned', async () => {
    for (const [release, last] of [[async () => {}, 'COMMIT'], [fails, 'ROLLBACK']]) {
        const conn = fakeDb([strip()]);
        let returned = 0;
        conn.release = () => returned++;
        await parkMovedStripsAtomic({ getConnection : async () => conn }, opts(release)).catch(() => {});
        assert.equal(statements(conn)[0], 'START TRANSACTION');
        assert.equal(statements(conn).at(-1), last);
        assert.equal(returned, 1);
    }
});
