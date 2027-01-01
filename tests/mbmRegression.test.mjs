// Exercise actual handlers in isolation. Importing server/index.mjs starts
// the API and database jobs, which must never happen in a regression test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { topUpGap } from '../server/orderCeiling.mjs';
import { isGslCode } from '../server/listCeiling.mjs';
function isolated(path, name, context) {
    const source = readFileSync(new URL('../'+path, import.meta.url), 'utf8');
    const start = source.indexOf('function '+name+'(');
    assert.ok(start >= 0);
    const body = source.slice(start,source.indexOf('\n}',start)+2);
    return vm.runInNewContext('('+(source.slice(start-6,start)==='async '?'async ':'')+body+')',context);
}
test('sync releases uncovered status without inserting REST or TOPUP strips', async()=>{
    const calls = [];
    const sync = isolated('server/index.mjs','reconcileOrderStatusRun',{
        coveredRowIds:async()=>new Set(), console,
        strandedConfirmRows:async()=>{ calls.push('stranded'); return []; },
        parkReleasedRows:async()=>calls.push('park'),topUpOrderGaps:async()=>calls.push('topup')
    });
    const db = {query:async q=>q.includes('SELECT id, order_code')?[[{id:1,order_quantity:2000,unit_id:1}]]:[[]]};
    assert.equal((await sync(db,'ERP sync')).rows,1);
    assert.deepEqual(calls,[]);
    await sync(db,'preview',{dry:true});
    assert.deepEqual(calls,['stranded']);
    await sync(db,'manager',{park:true});
    assert.deepEqual(calls,['stranded','stranded','park','topup']);
});
test('overlapping groups and outsourced orders cannot create another full REST strip',async()=>{
    const park = isolated('server/index.mjs','parkReleasedRows',{
        ERP_DB:'mock',anchoredRowIds:async()=>new Set(),sewingOutputForRows:async()=>new Map(),isGslCode,topUpGap
    });
    const db={query:async q=>{
        if(q.includes('AS plan,'))return [[{order_code:'A',plan:2266,header:2200},{order_code:'B',plan:44650,header:43349,outsourced:2}]];
        if(q.includes('AS qty'))return [[{order_code:'A',qty:2200},{order_code:'B',qty:39012}]];
        if(q.includes('planning_resources'))return [[{id:2,unit_id:1}]];
        throw Error('unexpected write: '+q);
    }};
    const result=await park(db,['A','B'].map((order_code,id)=>({order_code,id:id+1,prod_unit:1,order_quantity:2000})));
    assert.equal(result.parked,0);
});
test('a flush predecessor cannot mask the next locked strip on a full line',()=>{
    const t = new Date(2027,0,4,9), shift=(d,h)=>new Date(+d+h*3600000);
    const bars=[{startDate:shift(t,-1),endDate:t},{startDate:shift(t,1),endDate:shift(t,3),locked:true}];
    const insert=isolated('src/AppConfig.js','computeInsertStart',{
        barsOnLine:()=>bars,lockedBar:e=>e.locked,WORK_SNAP_MIN:5,isLineOffDay:()=>false,
        startOfWorkDay:()=>shift(t,-1),endOfWorkDay:()=>shift(t,10),endOfWork:shift,nextStartAfter:d=>d
    });
    assert.equal(+insert({},1,t,2).start,+bars[1].endDate);
});
test('Day Plan uses ERP CM and counts two working days back from sewing',()=>{
    const cm=isolated('src/App.vue','dpErpCmOf',{erpOrderInfo:{'27H1LEV309':{cm:1.92}},mbmOrderNo:()=>'',barOrderNo:()=>''});
    assert.equal(cm({mbmOrder:'27H1LEV309',cm:0.55}),1.92);
    const input=isolated('src/App.vue','dpInputDate',{DP_INPUT_LEAD_DAYS:2,isOffDay:d=>d.getDay()===5,isLineOffDay:()=>false});
    assert.equal(input(null,new Date(2027,0,3),1).getDate(),31);
    const delivery=isolated('src/planningData.js','orderDeliveryOf',{poDeliveryOf:isolated('src/planningData.js','poDeliveryOf',{})});
    assert.equal(+delivery(new Date(2027,0,3)),+new Date(2027,0,3));
});
