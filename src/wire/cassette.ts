import { BadRecord, hash, hashBytes, one, whole } from '../values.js';
import { Builder, Cursor } from './cursor.js';
import { decodeSeries, encodeSeries, MAX_CURVE_BYTES, type Series, type SeriesInput } from './curve.js';

const MARK=Buffer.from('PCK1');
const MAX_SERIES=256;
export const MAX_CASSETTE=2*1024*1024;
export const lots=['reference','specimen'] as const;
export type Lot=(typeof lots)[number];

export interface CassetteInput {
  lab:string;
  campaign:string;
  lot:Lot;
  serial:number;
  frames:readonly SeriesInput[];
}
export interface Located extends Series {
  ordinal:number;
  offset:number;
  size:number;
}
export interface Problem {
  ordinal:number;
  start:number;
  bytes:number;
  code:string;
  offset:number;
}
export interface Cassette extends Omit<CassetteInput,'frames'> {
  frames:Located[];
  problems:Problem[];
  key:string;
  size:number;
}

export function createCassette(input:CassetteInput):Buffer {
  const out=new Builder();
  out.write(MARK);
  out.text(input.lab,'laboratory');
  out.text(input.campaign,'campaign');
  out.u8(lots.indexOf(one(input.lot,lots,'cassette lot')));
  out.u32(whole(input.serial,'cassette serial',1,0xffffffff));
  out.u16(whole(input.frames.length,'frame count',1,MAX_SERIES));
  const body=input.frames.map(encodeSeries);
  let offset=0;
  for (const frame of body) {
    out.u32(offset);
    out.u16(frame.length);
    offset+=frame.length;
    if (out.size+offset+32>MAX_CASSETTE) throw new BadRecord('budget','cassette exceeds maximum bytes');
  }
  for (const frame of body) out.write(frame);
  const plain=out.finish();
  return Buffer.concat([plain,hashBytes(plain)]);
}

function directory(cursor:Cursor,count:number):{relative:number;size:number}[] {
  if (cursor.remaining<count*6) cursor.problem('directory','truncated curve directory');
  const expected=cursor.remaining-count*6;
  const frames:{relative:number;size:number}[]=[];
  let next=0;
  for (let i=0;i<count;i++) {
    const relative=cursor.u32(),size=cursor.u16();
    if (relative!==next || size<46 || size>MAX_CURVE_BYTES || relative+size>expected) {
      cursor.problem('directory','curve directory is not a bounded consecutive layout');
    }
    frames.push({relative,size});
    next+=size;
  }
  if (next!==expected) cursor.problem('directory','unlisted bytes after last curve frame');
  return frames;
}

export function openCassette(bytes:Buffer):Cassette {
  if (bytes.length<=32 || bytes.length>MAX_CASSETTE) {
    throw new BadRecord('budget','cassette is outside maximum byte bounds',0);
  }
  const body=bytes.subarray(0,-32);
  if (!hashBytes(body).equals(bytes.subarray(-32))) {
    throw new BadRecord('cassette-hash','cassette digest mismatch',body.length);
  }
  const cursor=new Cursor(body);
  if (!cursor.take(4).equals(MARK)) cursor.problem('cassette-marker','unknown cassette marker');
  const lab=cursor.text('laboratory'),campaign=cursor.text('campaign');
  const lot=lots[cursor.u8()];
  if (!lot) return cursor.problem('cassette-lot','reserved cassette lot code');
  const serial=cursor.u32(), count=cursor.u16();
  if (!serial || count<1 || count>MAX_SERIES) cursor.problem('cassette-count','invalid cassette serial or curve count');
  const entries=directory(cursor,count);
  const frames:Located[]=[];
  const problems:Problem[]=[];
  for (const [ordinal,{size}] of entries.entries()) {
    const offset=cursor.offset;
    const frame=cursor.take(size);
    try {
      frames.push({...decodeSeries(frame,offset),ordinal,size,offset});
    } catch (error) {
      if (!(error instanceof BadRecord)) throw error;
      problems.push({ordinal,start:offset,bytes:size,code:error.code,offset:error.offset??offset});
    }
  }
  cursor.end('cassette');
  return {lab,campaign,lot,serial,frames,problems,key:hash(bytes),size:bytes.length};
}
