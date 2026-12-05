import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clampShift } from './dragWindows.mjs';

const view = { width : 1400, height : 800 };
const bar = { left : 500, top : 200, width : 400, height : 30 };

test('a move inside the screen is taken as asked', () => {
    assert.deepEqual(clampShift({ x : -120, y : 90 }, bar, view), { x : -120, y : 90 });
});

test('the title bar never leaves the top or the bottom', () => {
    assert.equal(clampShift({ x : 0, y : -999 }, bar, view).y, -200);   // top edge at 0
    assert.equal(clampShift({ x : 0, y : 999 }, bar, view).y, 570);     // bottom edge at 800
});

test('left and right: part of the title bar stays on screen', () => {
    assert.equal(bar.left + clampShift({ x : 9999, y : 0 }, bar, view).x, 1400 - 140);
    assert.equal(bar.left + bar.width + clampShift({ x : -9999, y : 0 }, bar, view).x, 140);
});

test('pushed left, the buttons are not counted as a place to drag by', () => {
    const x = clampShift({ x : -9999, y : 0 }, bar, view, 60).x;
    assert.equal(bar.left + bar.width + x, 200);
});

test('a window wider than the screen still moves and stays reachable', () => {
    const wide = { left : -50, top : 5, width : 1500, height : 30 };
    const right = clampShift({ x : 9999, y : 0 }, wide, view).x;
    const left = clampShift({ x : -9999, y : 0 }, wide, view).x;
    assert.equal(wide.left + right, 1260);
    assert.equal(wide.left + wide.width + left, 140);
});
