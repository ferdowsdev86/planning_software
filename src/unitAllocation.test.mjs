import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocationIndex, allocationConflicts, allocationPreview, planLimit } from './unitAllocation.mjs';
const parent='27SPJCP010', child='GSL-251531';
const row={os_order_code:child,mr_order_code:parent,os_unit_id:19,order_qty:'37349.00'};
const units={19:1,48:2};
const index=allocationIndex([row],units);
const totals=(lines,hold)=>new Map([['1/'+parent,lines],['1/'+child,hold]]);
test('one rounding per allocation, no 1.5% grace or per-strip rounding',()=>{
    assert.equal(planLimit(37349),38469);
    assert.equal(planLimit(50),52);
    assert.equal(allocationConflicts(index,new Map(),totals(39012,0))[0].excess,543);
    assert.equal(allocationConflicts(index,new Map(),totals(38470,0))[0].excess,1);
    assert.deepEqual(allocationConflicts(index,new Map(),totals(38469,0)),[]);
});
test('27SPJCP010: remove the duplicate on hold before reducing unstarted lines',()=>{
    const bars=[6646,6376,7824,3456,2639,5819,6252,38428].map((qty,key)=>({key,qty,hold:key===7,start:key}));
    const p=allocationPreview(bars,37349);
    assert.equal(p.onLines,39012);
    assert.equal(p.holding,38428);
    assert.deepEqual(p.changes,[{key:7,qty:0},{key:6,qty:5709}]);
    const corrected=bars.map(b=>({...b,qty:p.changes.find(c=>c.key===b.key)?.qty??b.qty}));
    assert.equal(allocationPreview(corrected,37349).onLines,38469);
    assert.deepEqual(allocationPreview(corrected,37349).changes,[]);
});
test('no proposal can touch made or locked quantities',()=>{
    const p=allocationPreview([{qty:39012,made:42},{qty:38428,hold:true,fixed:true}],37349);
    assert.equal(p.left,38971);
    assert.deepEqual(p.changes,[]);
});
test('a carried over excess allows reductions but not a single extra piece',()=>{
    const before=totals(39012,38428);
    assert.deepEqual(allocationConflicts(index,before,totals(39012,0)),[]);
    assert.deepEqual(allocationConflicts(index,before,before),[]);
    assert.equal(allocationConflicts(index,before,totals(39013,38428))[0].plan,77441);
});
test('siblings share the unit limit, child and other units have separate ceilings',()=>{
    const a=allocationIndex([row,row,{...row,os_order_code:'GSL-B',order_qty:1000},{...row,os_order_code:'GSL-C',os_unit_id:48,order_qty:2000}],units);
    assert.equal(a.parents.get('1/'+parent).qty,38349);
    assert.equal(a.parents.get('2/'+parent).qty,2000);
    assert.equal(allocationConflicts(a,new Map(),totals(0,38470))[0].code,child);
    assert.deepEqual(allocationConflicts(a,new Map(),totals(1030,38469)),[]);
});
