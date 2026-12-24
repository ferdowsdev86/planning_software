// A Save takes seconds (the request, then the read-back check). What the
// planner changes on the board in that time was NOT in the save: it must stay
// an unsaved change, and the read-back must not put such a bar back where the
// DB holds it (planner, 2026-12-20, 26H1LEV1034: a strip split while a Save was
// on its way kept its new 3,479 pcs but got the old 21,068-pc end back — a
// 42-day bar — and the cut-off 17,589-pc piece read "saved" without being in
// the DB). Pure functions over the board's state snapshots
// ({ id : { line, start, end, qty, eff, peff, lcm, … } }).

export const sameBarState = (a, b) => !!a && !!b && a.line === b.line && a.start === b.start && a.end === b.end
    && a.qty === b.qty && a.eff === b.eff && a.peff === b.peff && a.lcm === b.lcm;

// what changed between the snapshot the save was built from (`sent`) and the
// board now (`now`, keyed by the ids the bars had when the save was built)
export function editedSince(sent = {}, now = {}) {
    const changed = [], added = [], removed = [];
    for (const id of Object.keys(now)) {
        if (!sent[id]) added.push(id);
        else if (!sameBarState(sent[id], now[id])) changed.push(id);
    }
    for (const id of Object.keys(sent)) if (!now[id]) removed.push(id);
    return { changed, added, removed, any : changed.length + added.length + removed.length > 0 };
}

// …and the snapshot taken after the save (baseline / DB picture) keeps those
// bars as the save left them: a changed bar reads as sent, a bar added since
// is not in it, a bar removed since is still in it. `idNow` maps an id of the
// sent snapshot to the bar's id now (a new bar gets its DB id from the save).
export function keepEditsPending(state, sent = {}, diff = {}, idNow = id => id) {
    if (!state) return state;
    for (const id of diff.changed || []) {
        const nid = idNow(id);
        state[nid] = { ...sent[id], id : state[nid]?.id ?? sent[id].id };
    }
    for (const id of diff.added || []) delete state[idNow(id)];
    for (const id of diff.removed || []) state[id] = { ...sent[id] };
    return state;
}
