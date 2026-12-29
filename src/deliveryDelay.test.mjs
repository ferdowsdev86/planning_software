import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarState, erpOrderInfo, backWorkDays, sewCloseDay, isDeliveryDelay, orderWashOf, finishLeadDays, isProjectionRaw, isSwappedConfirmRaw, isPoGoneRaw, ymdOf } from './planningData.js';

// planner, 2026-12-29: "wash order → sewing has to close 7 working days
// before delivery, non-wash → 4; a strip that closes later is blue" — before,
// only a strip that ended after the delivery date itself was blue
const weekly = () => {
    for (let i = 0; i < 7; i++) calendarState.days[i] = { ...(calendarState.days[i] || {}), hours : i === 5 ? '0:00' : '10:00' };   // Friday off
    for (const k of Object.keys(calendarState.overrides)) delete calendarState.overrides[k];
};
const D = s => new Date(`${s}T00:00:00`);

test('working days back from the delivery date skip the weekly off day', () => {
    weekly();
    // delivery Thu 04/02/27: Wed 3, Tue 2, Mon 1, Sun 31 → 4 working days back = 31 Jan
    assert.equal(ymdOf(backWorkDays(D('2027-02-04'), 4)), '2027-01-31');
    // 7 back: … Sat 30, (Fri 29 off), Thu 28, Wed 27 → 27 Jan
    assert.equal(ymdOf(backWorkDays(D('2027-02-04'), 7)), '2027-01-27');
});

test('a holiday (0 hours) is not a working day either', () => {
    weekly();
    calendarState.overrides['2027-02-02'] = 0;
    assert.equal(ymdOf(backWorkDays(D('2027-02-04'), 4)), '2027-01-30');
    delete calendarState.overrides['2027-02-02'];
});

test('lead: wash 7, non-wash 4, unknown counts as wash', () => {
    assert.equal(finishLeadDays(true), 7);
    assert.equal(finishLeadDays(false), 4);
    assert.equal(finishLeadDays(null), 7);
});

test('delivery delay: the strip closes after the sewing close day', () => {
    weekly();
    const ship = D('2027-02-04');
    assert.equal(ymdOf(sewCloseDay(ship, false)), '2027-01-31');
    // non-wash: closing on 31 Jan is in time, 1 Feb is a delay — although before delivery
    assert.equal(isDeliveryDelay(new Date('2027-01-31T17:00:00'), ship, false), false);
    assert.equal(isDeliveryDelay(new Date('2027-02-01T09:00:00'), ship, false), true);
    // wash: 27 Jan in time, 28 Jan a delay
    assert.equal(isDeliveryDelay(new Date('2027-01-27T17:00:00'), ship, true), false);
    assert.equal(isDeliveryDelay(new Date('2027-01-28T09:00:00'), ship, true), true);
    // 27H1LEV016 (wash, delivery 04/02/27, strip to 07/02/27) is a delay
    assert.equal(isDeliveryDelay(new Date('2027-02-07T15:10:00'), ship, true), true);
    assert.equal(isDeliveryDelay(null, ship, true), false);
    assert.equal(isDeliveryDelay(new Date('2027-02-07'), null, true), false);
});

test('wash comes from the ERP order info (the Orders list Wash column)', () => {
    erpOrderInfo['T-WASH'] = { wash : true }; erpOrderInfo['T-DRY'] = { wash : false }; erpOrderInfo['T-NA'] = { wash : null };
    assert.equal(orderWashOf({ mbmOrder : 'T-WASH' }), true);
    assert.equal(orderWashOf({ mbmOrder : 'T-DRY' }), false);
    assert.equal(orderWashOf({ mbmOrder : 'T-NA' }), null);
    assert.equal(orderWashOf({ mbmOrder : 'T-NONE' }), null);
    assert.equal(orderWashOf({ mbmOrder : 'GSL-1', os : { mbm : 'T-DRY' } }), false);   // an OS strip through its MBM order
    for (const k of ['T-WASH', 'T-DRY', 'T-NA']) delete erpOrderInfo[k];
});

test('a projection is the strip that says so — never guessed from the PO number', () => {
    assert.equal(isProjectionRaw({ orderType : 'projection' }), true);
    assert.equal(isProjectionRaw({ id : 'proj:27H1LEV090' }), true);
    assert.equal(isProjectionRaw({ eventCode : 'ev-proj:27H1LEV090-2' }), true);
    assert.equal(isProjectionRaw({ orderType : 'confirm', eventCode : 'EV-C1-SEW' }), false);
    assert.equal(isProjectionRaw({ po : '1000663627' }), false);   // no type: not red by a hash of the PO
    assert.equal(isProjectionRaw(null), false);
});

// planner, 2026-12-29 (2727G-S013 / 2727G-S019): "PO ache → confirm order er
// rule, colour change; PO na thakle projected" — the strip kept its
// 'ev-proj:' code and stayed red although the order has its POs
test('an order with a PO is not a projection — only an order without one is', () => {
    const swapped = { orderType : 'projection', id : 'proj:2727G-S013', eventCode : 'ev-proj:2727G-S013', swapAnchor : 14027587, po : '4500403590' };
    assert.equal(isSwappedConfirmRaw(swapped), true);
    assert.equal(isProjectionRaw(swapped), false);
    // no PO anywhere: a projection
    assert.equal(isProjectionRaw({ ...swapped, swapAnchor : undefined, po : '' }), true);
    // linked to its own projection row (no PO number), the order has no PO rows: a projection
    assert.equal(isProjectionRaw({ ...swapped, po : '', linkedPoCount : 0 }), true);
    // the order's POs stand elsewhere (other strips / Holding Row / pool): confirm
    assert.equal(isProjectionRaw({ ...swapped, swapAnchor : undefined, po : '', linkedPoCount : 3 }), false);
    // 2727G-S019: POs 693 + 56 + 1 in different places, the strip flagged for its quantity — still confirm
    assert.equal(isProjectionRaw({ ...swapped, confirmMismatch : { confirmed : 59, full : 750 } }), false);
    assert.equal(isProjectionRaw({ ...swapped, groupIncomplete : { state : 'short' } }), false);
});

// planner, 2026-12-29, 26H1LEV785: the PO was cancelled in the ERP, the strip
// stayed grey — "the PO is not there, it has to be red"
test('a strip whose PO is gone from the ERP is red like a projection', () => {
    const flag = 'PO / colour no longer in ERP — row kept, bar stays until you remove it';
    assert.equal(isPoGoneRaw({ orderType : 'confirm', po : '2100270062', erpFlag : flag }), true);
    assert.equal(isPoGoneRaw({ orderType : 'confirm', po : '2100270062' }), false);
    // another finding of the sync (order moved unit) is not "no PO"
    assert.equal(isPoGoneRaw({ erpFlag : 'order moved to production unit 3 (line belongs to unit 2)' }), false);
    assert.equal(isPoGoneRaw(null), false);
});
