import { BadRecord } from '../values.js';
import type { Point } from '../wire/curve.js';
import type { Limit, Plan } from './plan.js';
import type { Resolved } from './intake.js';

export interface Reading {
  force:number;
  first:number;
  last:number;
}

export interface GridRow {
  distance:number;
  reference:Reading|null;
  specimen:Reading|null;
}

type Corrected = Point & {index:number};

function align(plan:Plan, entry:Resolved):Corrected[] {
  const registered=plan.instruments.find(x=>x.id===entry.frame.apparatus);
  if (!registered) throw new BadRecord('instrument','curve uses an unregistered instrument');
  const adjusted=entry.frame.points.map((p,index)=>({
    index, distance:p.distance+registered.zero,
    force:p.force===null ? null : p.force+registered.forceBias,
  }));
  if (entry.frame.phase==='unloading') adjusted.reverse();
  return adjusted;
}

export function locate(points:readonly Corrected[],desired:number,maxGap:number):Reading|null {
  let low=0,high=points.length;
  while(low<high) {
    const middle=Math.floor((low+high)/2);
    if (points[middle]!.distance<desired) low=middle+1;
    else high=middle;
  }
  const right=points[low];
  if (!right) return null;
  if (right.distance===desired) {
    return right.force===null?null:{force:right.force,first:right.index,last:right.index};
  }
  const left=points[low-1];
  if (!left || left.force===null || right.force===null || right.distance-left.distance>maxGap) return null;
  const force=left.force+Math.round((right.force-left.force)*(desired-left.distance)/(right.distance-left.distance));
  return {force,first:left.index,last:right.index};
}

export function makeGrid(plan:Plan,window:Limit,reference:Resolved,specimen:Resolved):GridRow[] {
  const a=align(plan,reference),b=align(plan,specimen);
  const points=new Set([window.from,window.to]);
  for (const row of [...a,...b]) {
    if (row.distance>window.from && row.distance<window.to) points.add(row.distance);
  }
  return [...points].sort((a,b)=>a-b).map(distance=>({
    distance,reference:locate(a,distance,window.maxGap),specimen:locate(b,distance,window.maxGap),
  }));
}
