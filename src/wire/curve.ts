import { BadRecord, hash, hashBytes, one, whole } from '../values.js';
import { Builder, Cursor } from './cursor.js';

export const MAX_POINTS=2048;
export const MAX_FORCE=30000;
export const MAX_SEEK=60000;
export const MAX_CURVE_BYTES=16*1024;
export const directions=['loading','unloading'] as const;
export const forms=['words','steps'] as const;
export type Direction=(typeof directions)[number];
export type Form=(typeof forms)[number];

export interface Point { distance:number; force:number|null }
export interface SeriesInput {
  specimen:string;
  apparatus:string;
  phase:Direction;
  cycle:number;
  points:readonly Point[];
  form?:Form;
}
export interface Series extends Omit<SeriesInput,'points'|'form'> {
  points:Point[];
  form:Form;
  content:string;
}

function inspect(points:readonly Point[],direction:Direction):void {
  whole(points.length,'series readings',1,MAX_POINTS);
  let previous:number|undefined;
  for (const p of points) {
    whole(p.distance,'displacement',0,MAX_SEEK);
    if (p.force!==null) whole(p.force,'load',0,MAX_FORCE);
    if (previous!==undefined && (direction==='loading'?p.distance<=previous:p.distance>=previous)) {
      throw new BadRecord('direction','displacement must move in the declared direction');
    }
    previous=p.distance;
  }
}

function raw(out:Builder, p:Point):void {
  out.u16(p.distance);
  out.i16(p.force??-1);
}

function readRaw(input:Cursor):Point {
  const distance=input.u16();
  const f=input.i16();
  if (distance>MAX_SEEK || f<-1 || f>MAX_FORCE) {
    input.problem('point','sample is outside its range');
  }
  return {distance,force:f===-1?null:f};
}

function stepwise(points:readonly Point[],phase:Direction):Buffer {
  const out=new Builder();
  raw(out,points[0]!);
  for (let i=1;i<points.length;i++) {
    const last=points[i-1]!, now=points[i]!;
    const jump=phase==='loading'?now.distance-last.distance:last.distance-now.distance;
    if (jump<=63 && last.force!==null && now.force!==null) {
      const delta=now.force-last.force;
      if (delta>=-128 && delta<=127) {
        out.u8(jump);
        out.i8(delta);
        continue;
      }
    }
    out.u8(0);
    raw(out,now);
  }
  return out.finish();
}

function readSteps(input:Cursor,count:number,phase:Direction):Point[] {
  const points=[readRaw(input)];
  const polarity=phase==='loading'?1:-1;
  while (points.length<count) {
    const jump=input.u8();
    if (jump===0) {
      points.push(readRaw(input));
      continue;
    }
    if (jump>63) input.problem('step','reserved displacement step');
    const last=points.at(-1)!;
    if (last.force===null) input.problem('step','a delta must have a preceding measured force');
    const distance=last.distance+jump*polarity;
    const force=last.force+input.i8();
    if (distance<0 || distance>MAX_SEEK || force<0 || force>MAX_FORCE) {
      input.problem('point','cumulative sample is outside its range');
    }
    points.push({distance,force});
  }
  return points;
}

export function encodeSeries(series:SeriesInput):Buffer {
  const phase=one(series.phase,directions,'load phase');
  inspect(series.points,phase);
  let steps:Buffer|undefined;
  let form=series.form;
  if (form!=='words') steps=stepwise(series.points,phase);
  form=form??(steps!.length<4*series.points.length?'steps':'words');
  one(form,forms,'force representation');
  const out=new Builder();
  out.write(Buffer.from('PC'));
  out.u8(1);
  out.u8(directions.indexOf(phase));
  out.u8(forms.indexOf(form));
  out.text(series.specimen,'specimen');
  out.text(series.apparatus,'apparatus');
  out.u16(whole(series.cycle,'cycle',1,65535));
  out.u16(series.points.length);
  if (form==='steps') out.write(steps!);
  else for (const p of series.points) raw(out,p);
  const body=out.finish();
  return Buffer.concat([body,hashBytes(body)]);
}

export function decodeSeries(bytes:Buffer,offset=0):Series {
  if (bytes.length<46 || bytes.length>MAX_CURVE_BYTES) {
    throw new BadRecord('series-size','curve frame is outside its size bounds',offset);
  }
  const body=bytes.subarray(0,-32);
  if (!hashBytes(body).equals(bytes.subarray(-32))) {
    throw new BadRecord('series-hash','curve frame digest mismatch',offset+body.length);
  }
  const input=new Cursor(body,offset);
  if (!input.take(2).equals(Buffer.from('PC'))) input.problem('series-marker','bad curve frame marker');
  if (input.u8()!==1) input.problem('series-version','unsupported curve frame version');
  const phase=directions[input.u8()], form=forms[input.u8()];
  if (!phase || !form) return input.problem('series-type','reserved curve phase or representation');
  const specimen=input.text('specimen'),apparatus=input.text('apparatus');
  const cycle=input.u16(),count=input.u16();
  if (!cycle || count<1 || count>MAX_POINTS) input.problem('series-count','curve cycle or count is invalid');
  const points=form==='steps'?readSteps(input,count,phase):[];
  if (form==='words') {
    for (let n=0;n<count;n++) points.push(readRaw(input));
  }
  input.end('curve');
  try {
    inspect(points,phase);
  } catch (error) {
    if (!(error instanceof BadRecord)) throw error;
    throw new BadRecord(error.code,error.message,offset);
  }
  return {specimen,apparatus,phase,cycle,points,form,content:hash(bytes)};
}
