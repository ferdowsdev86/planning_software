// Every popup window of the board (.cal-dialog) moves by its title bar (.cal-title).
// One listener on the document covers them all, so a new window needs no code of its own.
// The window is shifted with position:relative left/top: nothing inside it that is
// position:fixed (hover tips) is re-anchored, and a re-opened window starts centred.

const KEEP = 140;   // px of draggable title bar that always stay on screen
const NO_DRAG = '.cal-title-btns, .cal-x, button, input, select, textarea, a, label';

// The shift that keeps the title bar reachable. `title` = the bar's box at shift 0,
// `view` = viewport size, `btns` = width of the buttons at its right end (no drag there).
export function clampShift(shift, title, view, btns = 0) {
    const keep = Math.min(btns + KEEP, title.width);
    const within = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    return {
        x : within(shift.x, keep - title.width - title.left, view.width - Math.min(KEEP, title.width) - title.left),
        y : within(shift.y, -title.top, Math.max(-title.top, view.height - title.height - title.top))
    };
}

export function installWindowDrag(doc = document, win = window) {
    const shifts = new WeakMap();   // dialog → { x, y }

    function place(dialog, wanted) {
        const title = dialog.querySelector(':scope > .cal-title');
        if (!title) return;
        const was = shifts.get(dialog) || { x : 0, y : 0 };
        const r = title.getBoundingClientRect();
        const next = clampShift(
            wanted || was,
            { left : r.left - was.x, top : r.top - was.y, width : r.width, height : r.height },
            { width : doc.documentElement.clientWidth, height : doc.documentElement.clientHeight },
            title.querySelector('.cal-title-btns')?.offsetWidth || 0
        );
        shifts.set(dialog, next);
        dialog.style.position = 'relative';
        dialog.style.left = `${next.x}px`;
        dialog.style.top = `${next.y}px`;
    }

    // A moved window that grows or shrinks (tab change, list load) is re-centred by
    // the overlay; pull it back if that would take the title bar off screen.
    const watched = new WeakSet();
    const sizes = win.ResizeObserver ? new win.ResizeObserver(list => list.forEach(e => place(e.target))) : null;
    win.addEventListener('resize', () => doc.querySelectorAll('.cal-dialog').forEach(d => shifts.has(d) && place(d)));

    doc.addEventListener('mousedown', e => {
        if (e.button !== 0) return;
        const title = e.target.closest?.('.cal-dialog > .cal-title');
        if (!title || e.target.closest(NO_DRAG)) return;
        const dialog = title.parentElement;
        const start = shifts.get(dialog) || { x : 0, y : 0 };
        const from = { x : e.clientX, y : e.clientY };
        let moved = false;
        e.preventDefault();         // no text selection while dragging

        const move = ev => {
            if (!(ev.buttons & 1)) { end(); return; }   // button let go outside the page
            const dx = ev.clientX - from.x, dy = ev.clientY - from.y;
            if (!moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
            moved = true;
            place(dialog, { x : start.x + dx, y : start.y + dy });
        };
        const end = () => {
            win.removeEventListener('mousemove', move, true);
            win.removeEventListener('mouseup', end, true);
            if (!moved) return;
            if (sizes && !watched.has(dialog)) { watched.add(dialog); sizes.observe(dialog); }
            // Let go over the dimmed backdrop, the browser would report a click on it
            // and the window would close (@click.self) — swallow that one click.
            const swallow = ev => ev.stopPropagation();
            win.addEventListener('click', swallow, true);
            win.setTimeout(() => win.removeEventListener('click', swallow, true), 0);
        };
        win.addEventListener('mousemove', move, true);
        win.addEventListener('mouseup', end, true);
    }, true);
}
