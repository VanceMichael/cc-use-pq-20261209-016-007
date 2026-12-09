import { BadRecord, canonical, hash } from '../values.js';
import { makeGrid, type GridRow } from './grid.js';
import type { Intake, Source } from './intake.js';
import { planId, type Limit, type Plan, type Request } from './plan.js';

export interface Report {
  limit:Limit;
  reference:Source|null;
  specimen:Source|null;
  rows:GridRow[];
  issues:string[];
  largestDelta:number|null;
  worstDistance:number|null;
  doubleWork:{reference:number;specimen:number}|null;
}

export interface Review {
  accepted:boolean;
  request:Request;
  plan:string;
  entries:string;
  reports:Report[];
}

function summarize(report:Report):void {
  let trialWork=0,standardWork=0,complete=true;
  const {rows,limit,issues}=report;
  for (let i=0;i<rows.length;i++) {
    const current=rows[i]!, prior=rows[i-1];
    if (!current.reference || !current.specimen) {
      complete=false;
      continue;
    }
    const diff=Math.abs(current.reference.force-current.specimen.force);
    if (report.largestDelta===null || diff>report.largestDelta) {
      report.largestDelta=diff;
      report.worstDistance=current.distance;
    }
    if (!prior?.reference || !prior.specimen) continue;
    const width=current.distance-prior.distance;
    standardWork+=width*(current.reference.force+prior.reference.force);
    trialWork+=width*(current.specimen.force+prior.specimen.force);
  }
  if (!complete) issues.push('coverage');
  if (report.largestDelta!==null && report.largestDelta>limit.tolerance) issues.push('force');
  if (complete) {
    report.doubleWork={reference:standardWork,specimen:trialWork};
    if (Math.abs(trialWork-standardWork)>2*limit.maxAreaDifference) issues.push('work');
  }
}

export function review(plan:Plan,intake:Intake,request:Request):Review {
  if (plan.lab!==intake.lab || plan.campaign!==intake.campaign) {
    throw new BadRecord('scope','plan and materials refer to different campaigns');
  }
  const reports=plan.limits.map(limit=>{
    const a=intake.get('reference',plan.standard,request.cycle,limit.phase);
    const b=intake.get('specimen',request.specimen,request.cycle,limit.phase);
    const report:Report={
      limit, reference:a.kind==='found'?a.record.source:null, specimen:b.kind==='found'?b.record.source:null,
      rows:[],issues:[],largestDelta:null,worstDistance:null,doubleWork:null,
    };
    if(a.kind!=='found') report.issues.push('reference-'+a.kind);
    if(b.kind!=='found') report.issues.push('specimen-'+b.kind);
    if(a.kind==='found'&&b.kind==='found') {
      report.rows=makeGrid(plan,limit,a.record,b.record);
      summarize(report);
    }
    return report;
  });
  const accepted=request.purpose==='handoff'
    ? reports.every(report=>report.issues.length===0)
    : reports.some(report=>report.largestDelta!==null);
  return {accepted,request,plan:planId(plan),entries:intake.identity,reports};
}

export function reviewId(value:Review):string {
  return hash(canonical(value));
}

export function comparison(a:Review,b:Review) {
  if (canonical(a.request)!==canonical(b.request)) throw new BadRecord('scope','request differs between reviews');
  const affected:string[]=[];
  const identityChanged:string[]=[];
  const results=new Map(a.reports.map(r=>[r.limit.phase+'/'+r.limit.from+'/'+r.limit.to,r]));
  for (const after of b.reports) {
    const scope=after.limit.phase+'/'+after.limit.from+'/'+after.limit.to;
    const earlier=results.get(scope);
    results.delete(scope);
    if (!earlier || canonical(earlier.issues)!==canonical(after.issues) ||
        earlier.largestDelta!==after.largestDelta || canonical(earlier.doubleWork)!==canonical(after.doubleWork)) {
      affected.push(scope);
    }
    if (!earlier || canonical(earlier.reference)!==canonical(after.reference) ||
        canonical(earlier.specimen)!==canonical(after.specimen)) identityChanged.push(scope);
  }
  affected.push(...results.keys());
  identityChanged.push(...results.keys());
  return {acceptanceChanged:a.accepted!==b.accepted,affected,identityChanged};
}
