import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectPlan, checkUnitBudget } from './unitBudget.mjs';

test('scheduler save checks linked line and unassigned holding strips against the same ceiling', async()=>{
    const parent='27SPJCP010', child='GSL-251531';
    const events=[
        {order_code:parent,row_unit:1,line_unit:1,planned_quantity:'39012.00'},
        {order_code:child,row_unit:16,notes_unit:1,planned_quantity:'38428.00'}
    ];
    const db={query:async sql => {
        assert.match(sql,/^SELECT/);
        if(sql.includes('FROM planning_events')) return [events];
        return [[{mr_order_code:parent,os_order_code:child,order_qty:37349,os_unit_id:19}]];
    }};
    const read=()=>projectPlan(db,1,()=>null);
    const after=await read();
    assert.equal(after.get('1/'+child),38428);
    const check=(a,b)=>checkUnitBudget(db,a,b,'mbm_os',{19:1});
    const [issue]=await check(new Map(),after);
    assert.equal(issue.excess,38971);
    events.pop();
    events[0].planned_quantity=38469;
    const corrected=await read();
    assert.deepEqual(await check(after,corrected),[]);
    events.push({event_code:'ev-proj:27SPJCP010-2',notes_unit:1,planned_quantity:1});
    assert.equal((await check(corrected,await read()))[0].excess,1);
});
test('a DB failure never silently authorizes an increase',async()=>{
    const db={query:async()=>{throw Error('ERP unavailable')}};
    await assert.rejects(checkUnitBudget(db,new Map(),new Map([['1/ABC',50]]),'mbm_os',{}),/ERP unavailable/);
});
