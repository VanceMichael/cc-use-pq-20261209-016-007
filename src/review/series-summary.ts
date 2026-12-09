import { BadRecord } from '../values.js';
import type { Direction, Point, Series } from '../wire/curve.js';

export interface Gap {
  fromIndex:number;
  toIndex:number;
  low:number;
  high:number;
}

export interface Excursion {
  fromIndex:number;
  toIndex:number;
  fromDistance:number;
  toDistance:number;
  doubledWork:number;
}

export interface SeriesSummary {
  phase:Direction;
  frame:string;
  points:number;
  measured:number;
  movement:number;
  maximum:{index:number;distance:number;force:number}|null;
  gaps:Gap[];
  segments:Excursion[];
}

function work(points:readonly Point[],first:number,last:number):number {
  let doubleWork=0;
  for (let i=first+1;i<=last;i++) {
    const a=points[i-1]!,b=points[i]!;
    if (a.force===null || b.force===null) throw new BadRecord('summary','work interval crosses a missing reading');
    doubleWork+=Math.abs(b.distance-a.distance)*(a.force+b.force);
  }
  return doubleWork;
}

export function seriesSummary(series:Series):SeriesSummary {
  const {points}=series;
  const gaps:Gap[]=[],segments:Excursion[]=[];
  let maximum:SeriesSummary['maximum']=null;
  let measured=0;
  let fromIndex=0;
  while (fromIndex<points.length) {
    const start=points[fromIndex]!;
    const missing=start.force===null;
    let stop=fromIndex;
    while (stop<points.length && (points[stop]!.force===null)===missing) {
      const {distance,force}=points[stop]!;
      if (force!==null) {
        if (!maximum || force>maximum.force) maximum={index:stop,distance,force};
        measured++;
      }
      stop++;
    }
    const toIndex=stop-1;
    const end=points[toIndex]!.distance;
    if (missing) {
      gaps.push({fromIndex,toIndex,low:Math.min(start.distance,end),high:Math.max(start.distance,end)});
    } else {
      segments.push({fromIndex,toIndex,fromDistance:start.distance,toDistance:end,
        doubledWork:work(points,fromIndex,toIndex)});
    }
    fromIndex=stop;
  }
  return {
    phase:series.phase,frame:series.content,points:points.length,measured,
    movement:Math.abs(points.at(-1)!.distance-points[0]!.distance),
    maximum,gaps,segments,
  };
}

export function energyLoss(load:Series,unload:Series):number|null {
  if (load.specimen!==unload.specimen || load.cycle!==unload.cycle ||
      load.phase!=='loading' || unload.phase!=='unloading') {
    throw new BadRecord('summary','loss requires a matched loading and unloading curve');
  }
  const a=seriesSummary(load),b=seriesSummary(unload);
  if (a.gaps.length || b.gaps.length || load.points[0]!.distance!==unload.points.at(-1)!.distance ||
      load.points.at(-1)!.distance!==unload.points[0]!.distance) return null;
  return a.segments[0]!.doubledWork-b.segments[0]!.doubledWork;
}
