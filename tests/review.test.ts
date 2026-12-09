import assert from 'node:assert/strict';
import test from 'node:test';
import { plan,packet,standard,trial,request,series,directory,seal } from '../examples/material.js';
import { readPlan,readRequest,planId } from '../src/review/plan.js';
import { intake } from '../src/review/intake.js';
import { comparison,review } from '../src/review/measure.js';
import { workbench } from '../src/review/workbench.js';
import { energyLoss,seriesSummary } from '../src/review/series-summary.js';
import { openCassette } from '../src/wire/cassette.js';
import { makeGrid } from '../src/review/grid.js';

const p=readPlan(plan);
const reference=packet(standard(),'reference',1);
const valid=packet();
const list=(...a:Buffer[])=>intake(p,[reference,...a]);
const req=readRequest(request());

test('reads and normalizes the exact product contract without silently selecting defaults',()=>{
  const a=readPlan({...plan,instruments:[...plan.instruments].reverse(),limits:[...plan.limits].reverse()});
  assert.deepEqual(a,p);
  assert.equal(planId(a),planId(p));
  const b=readPlan({...plan,revision:'edition-two'});
  assert.notEqual(planId(p),planId(b));
  assert.throws(()=>readPlan({...plan,extra:0}),/unknown fields/);
  assert.throws(()=>readPlan({...plan,instruments:[plan.instruments[0],plan.instruments[0]]}),/duplicate/);
  assert.throws(()=>readPlan({...plan,limits:[plan.limits[0],plan.limits[0]]}),/both phases/);
  const overlapping={...plan.limits[0],from:5,to:7};
  assert.throws(()=>readPlan({...plan,limits:[...plan.limits,overlapping]}),/overlap/);
  assert.throws(()=>readRequest({...request(),cycle:65536}),/cycle/);
  assert.throws(()=>readRequest({...request(),purpose:'discard'}),/request purpose/);
});

test('intake distinguishes equivalent wire forms, forked content, and batch identity',()=>{
  const same=packet(trial().map(f=>({...f,form:'words'})),'specimen',11);
  const input=list(same,valid,same);
  assert.equal(input.describe().packets.length,3);
  assert.equal(input.identity,list(valid,same).identity);
  const result=input.get('specimen','bag-one',1,'loading');
  assert.equal(result.kind,'found');
  if (result.kind==='found') {
    assert.equal(result.record.source.serial,10);
    assert.equal(result.record.frame.points[1]?.force,52);
    assert.equal(result.record.source.offset,directory(valid).contents);
  }
  const different=packet([series('bag-one','loading',[[0,1],[10,2],[20,3]])],'specimen',12);
  assert.equal(list(valid,different).get('specimen','bag-one',1,'loading').kind,'conflicting');
  assert.equal(list(valid,different).get('specimen','bag-one',1,'unloading').kind,'found');
  assert.throws(()=>list(valid,packet([], 'specimen',10)),/frame count/);
  assert.throws(()=>list(valid,packet([trial()[0]!],'specimen',10)),/same|different cassettes/);
  assert.equal(list(valid).get('specimen','missing',1,'loading').kind,'absent');
});

test('intake isolates foreign and unreadable packs before selecting the correct reference',()=>{
  const foreign=packet(trial(),'specimen',13,{campaign:'other-trial'});
  const truncated=valid.subarray(0,-1);
  const current=list(valid,foreign,truncated);
  assert.deepEqual(current.describe().issues.map(x=>x.code).sort(),['cassette-hash','foreign']);
  assert.deepEqual(current.describe().packets.map(p=>p.serial),[1,10]);
  const broken=Buffer.from(valid.subarray(0,-32));
  broken[directory(valid).contents+8]=255;
  const damaged=seal(broken);
  assert.equal(list(damaged).get('specimen','bag-one',1,'loading').kind,'absent');
  assert.equal(list(damaged).get('specimen','bag-one',1,'unloading').kind,'found');
  assert.equal(list(damaged).describe().issues[0]?.ordinal,0);
  assert.equal(list(damaged).describe().issues[0]?.code,'series-hash');
  assert.throws(()=>list(...Array<Buffer>(20).fill(valid)),/too many/);
});

test('measured curve comparison preserves each phase and actual retest results',()=>{
  const result=review(p,list(valid),req);
  assert.equal(result.accepted,true);
  assert.equal(result.reports[0]?.largestDelta,5);
  assert.equal(result.reports[0]?.worstDistance,0);
  assert.deepEqual(result.reports[0]?.doubleWork,{reference:1900,specimen:2040});
  assert.deepEqual(result.reports[1]?.doubleWork,{reference:1700,specimen:1680});
  assert.equal(result.reports[1]?.rows[0]?.specimen?.first,2);
  const limited=readPlan({...plan,limits:plan.limits.map(l=>({...l,tolerance:3,maxAreaDifference:60}))});
  const blocked=review(limited,list(valid),req);
  assert.equal(blocked.accepted,false);
  assert.deepEqual(blocked.reports[0]?.issues,['force','work']);
  assert.equal(blocked.reports[1]?.issues.length,0);
  const diagnostic=review(limited,list(valid),readRequest(request('diagnostic')));
  assert.equal(diagnostic.accepted,true);
  assert.deepEqual(comparison(result,blocked),{
    acceptanceChanged:true,affected:['loading/0/20'],identityChanged:[],
  });
  assert.throws(()=>comparison(blocked,diagnostic),/request differs/);
});

test('grid observes calibrated positions, absence, and exact original measured indexes',()=>{
  const ref=list(valid).get('reference','ref-one',1,'loading');
  const curved=series('bag-one','loading',[[0,20],[8,55],[18,75]],'gauge-b');
  const item=list(packet([curved],'specimen',12)).get('specimen','bag-one',1,'loading');
  assert.equal(ref.kind,'found');
  assert.equal(item.kind,'found');
  if (ref.kind!=='found' || item.kind!=='found') assert.fail('missing frames');
  const grid=makeGrid(p,p.limits[0]!,ref.record,item.record);
  assert.deepEqual(grid.map(x=>[x.distance,x.reference?.force??null,x.specimen?.force??null]),[
    [0,20,null],[2,26,15],[10,50,50],[20,70,70],
  ]);
  assert.deepEqual(grid[1]?.reference,{force:26,first:0,last:1});
  assert.deepEqual(grid[2]?.specimen,{force:50,first:1,last:1});
  const denied=review(p,list(packet([curved,trial()[1]!],'specimen',12)),req);
  assert.equal(denied.accepted,false);
  assert.equal(denied.reports[0]?.doubleWork,null);
  assert.deepEqual(denied.reports[0]?.issues,['coverage']);
  const unknown={...curved,apparatus:'no-gauge'};
  assert.throws(()=>review(p,list(packet([unknown,trial()[1]!],'specimen',13)),req),/unregistered/);
});

test('comparison reports source movement separately from changed measured values',()=>{
  const a=review(p,list(valid),req);
  const later=packet(trial(),'specimen',18);
  const b=review(p,list(later),req);
  assert.deepEqual(comparison(a,b),{
    acceptanceChanged:false,affected:[],identityChanged:['loading/0/20','unloading/0/20'],
  });
  const altered=packet([series('bag-one','loading',[[0,20],[10,130],[20,90]]),trial()[1]!],'specimen',19);
  const c=review(p,list(altered),req);
  const delta=comparison(a,c);
  assert.equal(delta.acceptanceChanged,true);
  assert.deepEqual(delta.affected,['loading/0/20']);
  assert.deepEqual(delta.identityChanged,['loading/0/20','unloading/0/20']);
});

test('inspection work excludes missing readings and never joins a work interval across a gap',()=>{
  const a=packet([series('bag-one','loading',[[0,20],[4,40],[8,null],[12,70],[20,80]]),trial()[1]!]);
  const [load,unload]=openCassette(a).frames;
  const metric=seriesSummary(load!);
  assert.equal(metric.phase,'loading');
  assert.equal(metric.measured,4);
  assert.deepEqual(metric.maximum,{index:4,distance:20,force:80});
  assert.deepEqual(metric.gaps,[{fromIndex:2,toIndex:2,low:8,high:8}]);
  assert.equal(metric.segments[0]?.doubledWork,240);
  assert.equal(metric.segments[1]?.doubledWork,1200);
  assert.equal(energyLoss(load!,unload!),null);
  const [complete,down]=openCassette(valid).frames;
  assert.equal(energyLoss(complete!,down!),360);
  assert.throws(()=>energyLoss(down!,complete!),/matched/);
});

test('workbench reports the total number of affected windows separately from affected requests',()=>{
  const requests=[
    request(),
    {...request('diagnostic','absent'),id:'missing-one'},
    {...request('handoff','absent'),id:'missing-two'},
  ];
  const report=workbench(p,list(valid),{requests});
  assert.equal(report.count,3);
  assert.equal(report.accepted,1);
  assert.equal(report.coupons.find(x=>x.specimen==='bag-one')?.accepted,1);
  assert.deepEqual(report.coupons.find(x=>x.specimen==='absent')?.requests,['missing-one','missing-two']);
  assert.deepEqual(report.issues,[{code:'specimen-absent',requests:['missing-one','missing-two'],windows:4}]);
  assert.equal(report.reports[0]?.worst,5);
  assert.equal(report.reports[1]?.worst,null);
  assert.throws(()=>workbench(p,list(valid),{requests:[requests[0],requests[0]]}),/duplicate/);
});
