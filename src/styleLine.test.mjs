import { test } from 'node:test';
import assert from 'node:assert/strict';
import { barStyleLine, fmtDateDdMmmYyyy, poDeliveryOf, orderDeliveryOf } from './planningData.js';

test('fmtDateDdMmmYyyy formats DD-MMM-YYYY', () => {
    assert.equal(fmtDateDdMmmYyyy(new Date(2026, 10, 15)), '15-Nov-2026');
    assert.equal(fmtDateDdMmmYyyy(new Date(2026, 0, 3)), '03-Jan-2026');
});

test('fmtDateDdMmmYyyy shows N/A for missing/invalid dates', () => {
    assert.equal(fmtDateDdMmmYyyy(null), 'N/A');
    assert.equal(fmtDateDdMmmYyyy(undefined), 'N/A');
    assert.equal(fmtDateDdMmmYyyy(new Date('bogus')), 'N/A');
});

test('confirm bar: Style : Color : PO delivery', () => {
    const ship = new Date(2026, 10, 20);
    const line = barStyleLine({
        style : 'MSK-1101', color : 'Black', po : 'PO-171234',
        orderType : 'confirm', ship
    });
    assert.equal(line, `MSK-1101 : Black : ${fmtDateDdMmmYyyy(poDeliveryOf(ship))}`);
});

test('projection bar: order-code fallback style, N/A color, order delivery', () => {
    const ship = new Date(2026, 10, 20);
    const line = barStyleLine({
        style : '', mbmOrder : '26WISAN106', po : '',
        orderType : 'projection', ship
    });
    assert.equal(line, `26WISAN106 : N/A : ${fmtDateDdMmmYyyy(orderDeliveryOf(ship))}`);
});

test('missing everything renders N/A, never undefined/null/blank', () => {
    const line = barStyleLine({ orderType : 'projection' });
    assert.equal(line.includes('undefined'), false);
    assert.equal(line.includes('null'), false);
    assert.match(line, /N\/A : N\/A$/);
    assert.equal(barStyleLine(null), 'N/A : N/A : N/A');
});

test('grouped bar: comma-separated colours, earliest PO delivery', () => {
    const line = barStyleLine({
        style : 'MSK-2202', color : 'Black', colors : ['Black', 'Navy', 'Black'],
        po : 'PO-9', orderType : 'confirm',
        ship : new Date(2026, 11, 5),
        poDetails : [
            { po : 'PO-9', ship : new Date(2026, 11, 5) },
            { po : 'PO-10', ship : new Date(2026, 10, 15) } // earliest
        ]
    });
    assert.equal(line, `MSK-2202 : Black, Navy : ${fmtDateDdMmmYyyy(poDeliveryOf(new Date(2026, 10, 15)))}`);
});

test('compact variant drops the date but keeps style and colour', () => {
    const line = barStyleLine({ style : 'MSK-3', color : 'Red', po : 'PO-1', orderType : 'confirm' }, true);
    assert.equal(line, 'MSK-3 : Red');
});

test('OS order bar reads the MAIN order buyer (saved snapshot / server twin), other bars their own', async () => {
    const { barBuyerOf, barDisplayLine, mergeErpInfo } = await import('./planningData.js');
    // saved snapshot on the bar
    const snap = { buyer : 'GREAT SYNERGY LTD.', mbmOrder : 'GSL-251153', po : '300137220533', style : 'GSLB-44-180',
        os : { code : 'GSL-251153', mbm : '26SPJCP088', mbmBuyer : 'JCP', erpStyle : '300193' } };
    assert.equal(barBuyerOf(snap), 'JCP');
    assert.equal(barDisplayLine(snap, true), 'JCP:26SPJCP088');
    // no snapshot yet: the server's twin labels
    mergeErpInfo({ erpByOrder : { 'GSL-251199' : { twin : '26SPJCP099', twinBuyer : 'JCP', twinStyle : '300194' } } });
    assert.equal(barBuyerOf({ buyer : 'GREAT SYNERGY LTD.', mbmOrder : 'GSL-251199', po : 'P1' }), 'JCP');
    // an ordinary order keeps its own buyer
    assert.equal(barBuyerOf({ buyer : 'Nautica', mbmOrder : '26SPNAU024', po : 'P2' }), 'Nautica');
});

// planner, 2026-12-31 (2627G-S132): the strip writes the delivery it has —
// no week added (order and POs due 24/01/27, the strip read 31/01/27)
test('a strip writes its own delivery date, projection and confirm alike', async () => {
    const { barModeLine } = await import('./AppConfig.js').catch(() => ({}));
    const ship = new Date(2027, 0, 24);
    assert.equal(+orderDeliveryOf(ship), +ship);
    assert.equal(orderDeliveryOf(null), null);
    if (barModeLine) assert.equal(barModeLine({ ship, po : '4500402037', orderType : 'confirm' }, 'delivery'), '24/01/27');
});
