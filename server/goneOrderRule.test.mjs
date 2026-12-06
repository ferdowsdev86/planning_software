import test from 'node:test';
import assert from 'node:assert/strict';
import { goneOrders } from './goneOrderRule.mjs';

const erp = new Map([['2627G-S135', false], ['26SPNAU037', true], ['27H1LEV201', false], ['26FAJCP050', false]]);
const os  = new Set(['GSL-251391', '26FAJCP050']);

test('2627G-S135: the ERP holds the order with quantity 0 — it is gone from the Orders list, so from the board', () => {
    const g = goneOrders(['2627G-S135', '26SPNAU037'], { erp, os, osTotal : 1349 });
    assert.equal(g.get('2627G-S135'), 'dropped');
    assert.equal(g.has('26SPNAU037'), false);
});

test('a GSL order deleted in the OS system (in neither ERP nor OS) is gone; a live GSL order is not', () => {
    const g = goneOrders(['GSL-251330', 'GSL-251391'], { erp, os, osTotal : 1349 });
    assert.equal(g.get('GSL-251330'), 'unknown');
    assert.equal(g.has('GSL-251391'), false);
});

test('an MBM order with ERP qty 0 that the OS system still holds stays (its GSL order is in the list)', () => {
    const g = goneOrders(['26FAJCP050'], { erp, os, osTotal : 1349 });
    assert.equal(g.size, 0);
});

test('a failed or empty lookup proves nothing', () => {
    assert.equal(goneOrders(['2627G-S135', 'GSL-251330'], { erp : null, os, osTotal : 1349 }).size, 0);
    assert.equal(goneOrders(['2627G-S135', 'GSL-251330'], { erp : new Map(), os, osTotal : 1349 }).size, 0);
    // the OS lookup failed: nothing is judged (a dropped order might be an OS order)
    assert.equal(goneOrders(['2627G-S135', 'GSL-251330'], { erp, os : null, osTotal : 0 }).size, 0);
    // the OS table is empty (re-load in progress): dropped is still certain, unknown is not
    const g = goneOrders(['2627G-S135', 'GSL-251330'], { erp, os : new Set(), osTotal : 0 });
    assert.deepEqual([...g], [['2627G-S135', 'dropped']]);
});

test('blank codes are never judged, a code is judged once', () => {
    const g = goneOrders(['', null, ' 27H1LEV201 ', '27H1LEV201'], { erp, os, osTotal : 5 });
    assert.deepEqual([...g], [['27H1LEV201', 'dropped']]);
});

test('an order that is not bulk or replenishment is gone — MBM or GSL, held by OS or not', () => {
    const erp = new Map([['27H1LEV350', true], ['26SPJCP104', true], ['MBM-OS', true], ['ZERO', false]]);
    const os = new Set(['MBM-OS', 'GSL-1', 'GSL-2']);
    const types = new Map([['27H1LEV350', false], ['26SPJCP104', true], ['MBM-OS', false], ['GSL-1', false], ['GSL-2', true], ['ZERO', false]]);
    const g = goneOrders(['27H1LEV350', '26SPJCP104', 'MBM-OS', 'GSL-1', 'GSL-2', 'ZERO'], { erp, os, osTotal : 9, types });
    assert.deepEqual([...g], [['27H1LEV350', 'type'], ['MBM-OS', 'type'], ['GSL-1', 'type'], ['ZERO', 'dropped']]);
});

test('no type lookup, or a code it does not know, removes nothing', () => {
    const erp = new Map([['A', true]]);
    assert.equal(goneOrders(['A'], { erp, os : new Set(), osTotal : 1 }).size, 0);
    assert.equal(goneOrders(['A'], { erp, os : new Set(), osTotal : 1, types : new Map() }).size, 0);
    assert.equal(goneOrders(['A'], { erp : null, os : new Set(), osTotal : 1, types : new Map([['A', false]]) }).size, 0);
});

test('27SSID-008: TBA / unit 16 in the ERP and not in the OS system — gone; held by the OS system, it stays', () => {
    const erp = new Map([['27SSID-008', true], ['TBA-OS', true], ['NORMAL', true]]);
    const os = new Set(['TBA-OS']);
    const unlisted = new Map([['27SSID-008', true], ['TBA-OS', true], ['NORMAL', false]]);
    const g = goneOrders(['27SSID-008', 'TBA-OS', 'NORMAL'], { erp, os, osTotal : 9, unlisted });
    assert.deepEqual([...g], [['27SSID-008', 'unlisted']]);
    // no lookup, nothing judged
    assert.equal(goneOrders(['27SSID-008'], { erp, os, osTotal : 9 }).size, 0);
});
