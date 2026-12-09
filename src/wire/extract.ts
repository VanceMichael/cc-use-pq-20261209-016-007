import { BadRecord,hash } from '../values.js';
import { createCassette,openCassette,type Cassette,type Located } from './cassette.js';
import type { Direction,SeriesInput } from './curve.js';

export interface Extraction {
  source:string;
  sourceFrames:{ordinal:number;offset:number;bytes:number;curve:string;phase:Direction}[];
  outputFrames:{ordinal:number;offset:number;bytes:number;curve:string;phase:Direction}[];
  output:Buffer;
}
export interface Selector {
  phase?:Direction;
  specimen?:string;
  cycle?:number;
}

function matches(frame:Located,selector:Selector):boolean {
  return (selector.phase===undefined || frame.phase===selector.phase) &&
    (selector.specimen===undefined || frame.specimen===selector.specimen) &&
    (selector.cycle===undefined || frame.cycle===selector.cycle);
}
function entry({ordinal,offset,size,phase,content}:Located) {
  return {ordinal,offset,bytes:size,curve:content,phase};
}

function verify(previous:Located[], next:Cassette):void {
  if (next.problems.length || next.frames.length!==previous.length ||
      next.frames.some((f,i)=>f.content!==previous[i]!.content)) {
    throw new BadRecord('extract','selected frames changed during extraction');
  }
}

export function extract(input:Buffer,selector:Selector,newSerial:number):Extraction {
  const cassette=openCassette(input);
  if (cassette.problems.length) throw new BadRecord('extract','cannot determine selection of unreadable curves');
  if (cassette.serial===newSerial) throw new BadRecord('extract','selected cassette needs a distinct serial');
  const chosen=cassette.frames.filter(row=>matches(row,selector));
  if (!chosen.length) throw new BadRecord('extract','no curves match the requested selection');
  const frames:SeriesInput[]=chosen.map(({specimen,apparatus,phase,cycle,points,form})=>({
    specimen,apparatus,phase,cycle,points,form,
  }));
  const output=createCassette({...cassette,serial:newSerial,frames});
  const checked=openCassette(output);
  verify(chosen,checked);
  return {source:hash(input),sourceFrames:chosen.map(entry),outputFrames:checked.frames.map(entry),output};
}
