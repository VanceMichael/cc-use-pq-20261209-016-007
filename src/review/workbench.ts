import { BadRecord,canonical,hash,list,object,unique } from '../values.js';
import { review,reviewId,type Review } from './measure.js';
import type { Intake } from './intake.js';
import { readRequest,planId,type Plan,type Request } from './plan.js';

interface Issue {
  code:string;
  requests:string[];
  windows:number;
}
interface Coupon {
  specimen:string;
  cycle:number;
  requests:string[];
  accepted:number;
  blocked:number;
  references:string[];
}

export interface BatchReport {
  plan:string;
  source:string;
  fingerprint:string;
  count:number;
  accepted:number;
  reports:{request:Request;accepted:boolean;key:string;worst:number|null}[];
  coupons:Coupon[];
  issues:Issue[];
}

function collect(raw:unknown):Request[] {
  const a = object(raw,['requests'],'work sheet');
  const requests = list(a.requests,'work sheet requests',1,96).map(readRequest);
  unique(requests.map(r=>r.id),'request identifiers');
  return requests;
}

function issues(value:Review,out:Map<string,Issue>):void {
  const seen=new Set<string>();
  for (const window of value.reports) {
    for (const code of window.issues) {
      const row=out.get(code)??{code,requests:[],windows:0};
      if (!seen.has(code)) row.requests.push(value.request.id);
      seen.add(code);
      row.windows++;
      out.set(code,row);
    }
  }
}

export function workbench(plan:Plan,input:Intake,raw:unknown):BatchReport {
  const requests=collect(raw);
  let estimatedRows=0;
  const maxRows=120000;
  for (const req of requests) {
    for (const limit of plan.limits) {
      const a=input.get('reference',plan.standard,req.cycle,limit.phase);
      const b=input.get('specimen',req.specimen,req.cycle,limit.phase);
      if (a.kind==='found' && b.kind==='found') {
        estimatedRows+=Math.min(a.record.frame.points.length+b.record.frame.points.length+2,limit.to-limit.from+1);
      }
      if (estimatedRows>maxRows) throw new BadRecord('budget','work scope exceeds the comparison row budget');
    }
  }
  const coupons=new Map<string,Coupon>();
  const warnings=new Map<string,Issue>();
  const reports:BatchReport['reports']=[];
  for (const request of requests) {
    const result=review(plan,input,request);
    const id=request.specimen+'/'+request.cycle;
    const coupon=coupons.get(id)??{specimen:request.specimen,cycle:request.cycle,requests:[],
      accepted:0,blocked:0,references:[]};
    coupon.requests.push(request.id);
    if (result.accepted) coupon.accepted++;
    else coupon.blocked++;
    let worst:number|null=null;
    const old=new Set(coupon.references);
    for (const window of result.reports) {
      if (window.reference) old.add(window.reference.cassette);
      const deviation=window.largestDelta;
      if (deviation!==null && (worst===null || deviation>worst)) worst=deviation;
    }
    coupon.references=[...old].sort();
    coupons.set(id,coupon);
    issues(result,warnings);
    reports.push({request,accepted:result.accepted,key:reviewId(result),worst});
  }
  const summary={
    plan:planId(plan),source:input.identity,count:requests.length,
    accepted:reports.filter(r=>r.accepted).length,reports,
    coupons:[...coupons.values()].sort((a,b)=>a.specimen.localeCompare(b.specimen)||a.cycle-b.cycle),
    issues:[...warnings.values()].sort((a,b)=>a.code.localeCompare(b.code)),
  };
  return {...summary,fingerprint:hash(canonical(summary))};
}
