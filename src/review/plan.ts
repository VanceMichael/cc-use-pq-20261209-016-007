import { BadRecord, canonical, hash, list, name, object, unique, whole } from '../values.js';
import { MAX_FORCE, MAX_SEEK, type Direction, directions } from '../wire/curve.js';
import { one } from '../values.js';

export interface Limit {
  phase: Direction;
  from: number;
  to: number;
  maxGap: number;
  tolerance: number;
  maxAreaDifference: number;
}

export interface Plan {
  campaign: string;
  lab: string;
  revision: string;
  standard: string;
  instruments: {id:string; zero:number; forceBias:number}[];
  limits: Limit[];
}

export interface Request {
  id:string;
  specimen:string;
  cycle:number;
  purpose:'diagnostic'|'handoff';
}

function limit(value:unknown):Limit {
  const row=object(value,['phase','from','to','maxGap','tolerance','maxAreaDifference'],'comparison window');
  const from=whole(row.from,'window start',0,MAX_SEEK-1);
  const to=whole(row.to,'window end',from+1,MAX_SEEK);
  return {
    phase:one(row.phase,directions,'phase'),
    from,to,
    maxGap:whole(row.maxGap,'maximum interpolation gap',1,MAX_SEEK),
    tolerance:whole(row.tolerance,'point tolerance',0,MAX_FORCE),
    maxAreaDifference:whole(row.maxAreaDifference,'work tolerance',0,MAX_SEEK*MAX_FORCE*2),
  };
}

export function readPlan(raw:unknown):Plan {
  const a=object(raw,['lab','campaign','revision','standard','instruments','limits'],'plan');
  const instruments=list(a.instruments,'instruments',1,32).map(value=>{
    const row=object(value,['id','zero','forceBias'],'instrument');
    return {
      id:name(row.id,'instrument'),zero:whole(row.zero,'zero adjustment',-1000,1000),
      forceBias:whole(row.forceBias,'load adjustment',-1500,1500),
    };
  });
  unique(instruments.map(x=>x.id),'instrument identifiers');
  instruments.sort((a,b)=>a.id<b.id?-1:a.id===b.id?0:1);
  const limits=list(a.limits,'comparison windows',2,32).map(limit);
  limits.sort((a,b)=>directions.indexOf(a.phase)-directions.indexOf(b.phase)||a.from-b.from||a.to-b.to);
  if (!directions.every(phase=>limits.some(item=>item.phase===phase))) {
    throw new BadRecord('plan','both phases require a comparison window');
  }
  for (let i=1;i<limits.length;i++) {
    const previous=limits[i-1]!,current=limits[i]!;
    if (previous.phase===current.phase && previous.to>=current.from) {
      throw new BadRecord('plan','comparison windows of the same phase overlap');
    }
  }
  return {
    lab:name(a.lab,'laboratory'), campaign:name(a.campaign,'campaign'),
    revision:name(a.revision,'plan revision'),standard:name(a.standard,'reference specimen'),
    instruments,limits,
  };
}

export function readRequest(raw:unknown):Request {
  const a=object(raw,['id','specimen','cycle','purpose'],'test request');
  return {
    id:name(a.id,'request'),specimen:name(a.specimen,'specimen'),
    cycle:whole(a.cycle,'cycle',1,65535),
    purpose:one(a.purpose,['diagnostic','handoff'] as const,'request purpose'),
  };
}

export function planId(plan:Plan):string {
  return hash(canonical(plan));
}
