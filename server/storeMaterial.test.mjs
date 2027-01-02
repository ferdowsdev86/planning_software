import test from 'node:test';
import assert from 'node:assert/strict';
import { materialRows, storeMaterial } from './storeMaterial.mjs';

test('No order data gives exactly five N/A rows', () => {
    const rows = materialRows([], [{item:'Carton',received:20}]);
    assert.deepEqual(rows.map(r=>r.item), ['Fabric','Thread','Zipper','Label','Button']);
    assert.ok(rows.every(r=>r.received===null && r.available===null && r.booking===null));
});
test('Gate-in date and total received are independent of current stock and booking date', () => {
    const [fabric] = materialRows([{category:1,booked:1,eta:'2027-01-02'}], [
        {category:1,unit:'yd',received:'40.50',available:0,dt:'2027-01-03'},
        {category:1,unit:'yd',received:35,available:12.1999999,dt:'2027-01-01'}
    ]);
    assert.deepEqual(fabric, {item:'Fabric',unit:'yd',received:75.5,available:12.2,date:'2027-01-03',booking:'Yes',eta:null});
});
test('Booked with ETA, unbooked BOM and unknown order item remain distinct', () => {
    const rows = materialRows([{item:'Metal Zipper',booked:1,eta:'2027-01-11'}, {item:'Snap Button',booked:0}]);
    assert.equal(rows[2].eta,'2027-01-11');
    assert.equal(rows[2].booking,'Yes');
    assert.equal(rows[4].booking,'No');
    assert.equal(rows[1].booking,null);
});
test('ERP label references, stock zero, missing inventory and separate units', () => {
    const rows = materialRows([], [
        {item:'CL-3',ref_item:'label',received:12,available:0,unit:'pcs'},
        {item:'Care Label',received:20,available:0,unit:'pcs'},
        {item:'Sewing Thread',received:40,unit:'cone'},
        {item:'Thread',received:10,unit:'box'}
    ]);
    const label = rows.find(r=>r.item==='Label');
    assert.equal(label.received,32);
    assert.equal(label.available,0);
    assert.deepEqual(rows.filter(r=>r.item==='Thread').map(r=>r.received),[40,10]);
    assert.equal(rows[1].available,null);
});
test('Ambiguous or missing order does not fall through to another PO', async () => {
    for (const matches of [[],[{order_id:1},{order_id:2}]]) {
        const db = {query: async (sql,params) => {
            assert.match(sql,/WHERE order_code = \?/);
            assert.deepEqual(params,['ABC']);
            return [matches];
        }};
        assert.deepEqual(await storeMaterial(db,'ABC'), materialRows());
    }
});
