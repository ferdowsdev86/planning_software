import test from 'node:test';
import assert from 'node:assert/strict';
import { lockBeat } from './boardLockRule.mjs';

const sium = { username : 'sium', name : 'Sium' };
const rana = { username : 'shohel.rana', name : 'Rana' };

test('CEIL, Sium locked the plan and left: the lock rests — the next writer plans and saves, no alert', () => {
    const d = lockBeat({ username : 'ferdows', name : 'Ferdows', holder : null, planLock : sium });
    assert.equal(d.set, true);
    assert.deepEqual(d.reply, { ok : true, holder : { username : 'ferdows', name : 'Ferdows' }, planLock : null, planLockIdle : sium });
});

test('the plan lock is in force while its owner is in the board: everyone else is fully read-only', () => {
    const d = lockBeat({ username : 'ferdows', holder : sium, planLock : sium });
    assert.equal(d.set, false);
    assert.equal(d.reply.ok, false);
    assert.equal(d.reply.planLocked, true);
    assert.deepEqual(d.reply.planLock, sium);
    assert.deepEqual(d.reply.holder, sium);
});

test('the owner comes back while someone else edits: the board is the owner\'s at once', () => {
    const back = lockBeat({ username : 'sium', name : 'Sium', holder : rana, planLock : sium });
    assert.equal(back.set, true);
    assert.equal(back.reply.ok, true);
    assert.deepEqual(back.reply.planLock, sium);
    assert.deepEqual(back.reply.tookOver, rana);
    // …and the other writer's next beat finds the plan locked
    const next = lockBeat({ username : 'shohel.rana', holder : sium, planLock : sium });
    assert.equal(next.reply.planLocked, true);
});

test('the owner keeps the board on every beat; an owner whose session an admin ended does not take it', () => {
    const keep = lockBeat({ username : 'sium', name : 'Sium', holder : sium, planLock : sium });
    assert.deepEqual([keep.set, keep.reply.ok, keep.reply.tookOver], [true, true, null]);
    const banned = lockBeat({ username : 'sium', holder : rana, planLock : sium, banned : true });
    assert.equal(banned.set, false);
    assert.deepEqual(banned.reply.holder, rana);
    assert.deepEqual(banned.reply.planLockIdle, sium);
});

test('no plan lock: the first writer in the board holds it, the next one is told who is in', () => {
    const first = lockBeat({ username : 'sium', name : 'Sium' });
    assert.deepEqual([first.set, first.reply.ok, first.reply.planLockIdle], [true, true, null]);
    const second = lockBeat({ username : 'shohel.rana', holder : sium });
    assert.deepEqual([second.set, second.reply.ok], [false, false]);
    assert.deepEqual(second.reply.holder, sium);
    assert.equal(second.reply.planLock, null);
});

test('another writer is in the board and a third user\'s plan lock rests: "in use by", not "locked by"', () => {
    const d = lockBeat({ username : 'ferdows', holder : rana, planLock : sium });
    assert.equal(d.reply.ok, false);
    assert.equal(d.reply.planLocked, undefined);
    assert.deepEqual(d.reply.holder, rana);
    assert.deepEqual(d.reply.planLockIdle, sium);
});

test('read access: never holds the board, never shows to anyone — a lock it still holds is dropped', () => {
    const v = lockBeat({ username : 'jaman', canWrite : false, holder : null, planLock : sium });
    assert.deepEqual([v.set, v.release, v.reply.ok, v.reply.viewOnly], [false, false, false, true]);
    assert.equal(v.reply.holder, null);
    assert.equal(v.reply.planLock, null);           // the owner is not in the board
    const old = lockBeat({ username : 'jaman', canWrite : false, holder : { username : 'jaman', name : 'Jaman' } });
    assert.deepEqual([old.set, old.release, old.reply.holder], [false, true, null]);
    // a viewer's own plan lock (access taken away later) never counts as "in the board"
    const stale = lockBeat({ username : 'jaman', canWrite : false, holder : { username : 'jaman' }, planLock : { username : 'jaman' } });
    assert.equal(stale.reply.planLock, null);
    assert.equal(stale.release, true);
    // …and with the owner in the board a viewer is told so
    const seen = lockBeat({ username : 'jaman', canWrite : false, holder : sium, planLock : sium });
    assert.deepEqual(seen.reply.planLock, sium);
    assert.deepEqual(seen.reply.holder, sium);
});
