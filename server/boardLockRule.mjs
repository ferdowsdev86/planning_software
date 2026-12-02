// ---------------------------------------------------------------------------
// WHO HOLDS A BOARD — the reply to a board's lock beat (planner, 2026-12-02,
// the CEIL board reading "plan LOCKED by SIUM" the day after Sium had locked
// it and left: "the orange alert shows only when someone else who has WRITE
// permission on that board IS IN the board; someone who is there read-only
// shows nothing").
//
// Two locks stand on a board:
//   · the EDIT lock — the first user with write access who is in the board
//     holds it, a beat every 5 s keeps it, it goes when they leave;
//   · the PLAN lock (the toolbar key) — a planner locks the plan to the
//     others. It stays theirs until they (or a Planning Manager) open it, but
//     it is IN FORCE only while its owner is in the board: with the owner
//     away the lock RESTS — nobody is shown an alert, and the others plan and
//     save as on any board. When the owner opens the board again the board is
//     theirs at once, also from whoever was editing meanwhile.
//
// A user with read access never holds either lock and never shows to anyone.
//
// Pure — the endpoint supplies the facts and stores the result; node-tested.
// ---------------------------------------------------------------------------

const pub = h => (h ? { username : h.username, name : h.name || h.username } : null);

/**
 * @param {object} o
 * @param {string}  o.username   who beats
 * @param {string}  [o.name]
 * @param {boolean} [o.canWrite] write access to this board
 * @param {{username:string, name?:string}|null} [o.holder]  the LIVE holder of the
 *        edit lock (a stale one, or one without write access, is passed as null)
 * @param {{username:string, name?:string}|null} [o.planLock] the unit's plan lock
 * @param {boolean} [o.banned]   an admin ended this user's board session
 * @returns {{ set:boolean, release:boolean, reply:object }}
 *   set     — store this user as the edit-lock holder
 *   release — drop the edit lock this user still holds
 *   reply   — ok · viewOnly · planLocked · holder · planLock (IN FORCE) ·
 *             planLockIdle (a lock that rests: its owner is not in the board)
 */
export function lockBeat({ username, name, canWrite = true, holder = null, planLock = null, banned = false } = {}) {
    const me     = { username, name : name || username };
    const mine   = !!planLock && planLock.username === username;
    const iHold  = !!holder && holder.username === username;
    const other  = holder && !iHold ? holder : null;
    // in force = the owner is in the board (holds the edit lock)
    const ownerIn = !!planLock && !!holder && holder.username === planLock.username;

    // read access: never the edit lock — and a plan lock is not theirs to see
    // unless its owner is in the board
    if (!canWrite) {
        return {
            set : false, release : iHold,
            reply : { ok : false, viewOnly : true, holder : pub(other), planLock : ownerIn && !iHold ? planLock : null, planLockIdle : planLock && !(ownerIn && !iHold) ? planLock : null }
        };
    }
    // someone else's plan lock, and they are in the board: fully read-only
    if (planLock && !mine && ownerIn) {
        return { set : false, release : false, reply : { ok : false, planLocked : true, planLock, planLockIdle : null, holder : pub(planLock) } };
    }
    if (banned) {
        return {
            set : false, release : false,
            reply : { ok : false, holder : pub(other) || { username : 'admin', name : 'Admin — your board session was ended' }, planLock : null, planLockIdle : planLock || null }
        };
    }
    // my own plan lock: the board is mine, also from whoever edits it now
    if (mine) return { set : true, release : false, reply : { ok : true, holder : me, planLock, planLockIdle : null, tookOver : other ? pub(other) : null } };
    // another writer is in the board (a plan lock of a third user rests)
    if (other) return { set : false, release : false, reply : { ok : false, holder : pub(other), planLock : null, planLockIdle : planLock || null } };
    return { set : true, release : false, reply : { ok : true, holder : me, planLock : null, planLockIdle : planLock || null } };
}
