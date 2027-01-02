import test from 'node:test';
import assert from 'node:assert/strict';
import { reportSlice, workingDate, insertEdge } from './planReview.mjs';
import { buildLineLearning } from './learningCurveService.mjs';

test('Day plan excludes out-of-range days from line, floor and CM before rolling up months', () => {
    const days = {'2026-12-31':30000,'2027-01-02':591419,'2027-02-01':48765};
    const r = reportSlice(days,'2027-01-01','2027-01-31',1.23);
    assert.deepEqual(r.visible, {'2027-01-02':591419});
    assert.equal(r.qty,591419);
    assert.equal(r.totalCm,727445.37);
    assert.equal(reportSlice(days,'','',2,700000).qty,700000);
    assert.equal(reportSlice(days,'2027-01-03','2027-01-31',2).totalCm,0);
});
test('MBM January 2027 excludes days with zero hours on all lines but counts a single open line', () => {
    const lines = Array.from({length:20},(_,id)=>({id}));
    const closed = d => [1,15,22].includes(d);
    const off = (d,id) => closed(d) || [23,24].includes(d) || (id !== 0 && d === 8);
    assert.equal(Array.from({length:31},(_,i)=>i+1).filter(d=>workingDate(d,lines,off,closed)).length,26);
    assert.equal(workingDate(8,lines.slice(1),off,closed),false);
    assert.equal(workingDate(1,lines,()=>false,closed),true);
});
test('CEIL saved ramp survives loss of predecessor, then same-style followers continue it', () => {
    const plan = buildLineLearning([{id:1,typeKey:'Pant|gslb',savedRamp:true,workDayIndex:1},
        {id:2,typeKey:'Pant|gslb',workDayIndex:2}],{period:4});
    assert.equal(plan.get(1).applied,true);
    assert.equal(plan.get(2).dayOffset,1);
    assert.equal(plan.get(2).applied,true);
});
test('Leading edge inserts before a movable strip only, body and tail keep the normal placement', () => {
    const bars=[{startDate:new Date(100),endDate:new Date(200)}];
    const place=(x,locked=false)=>+insertEdge(bars,new Date(x),x,Number,()=>locked);
    assert.equal(place(105),100);
    assert.equal(place(105,true),105);
    assert.equal(place(198),198);
    assert.equal(place(150),150);
});
