import { BadRecord,hash,hashBytes,name,whole } from '../values.js';
import { Builder,Cursor } from '../wire/cursor.js';
import { openCassette,MAX_CASSETTE,type Lot,lots, type Cassette } from '../wire/cassette.js';
import { directions,MAX_CURVE_BYTES,type Direction } from '../wire/curve.js';

const MAGIC=Buffer.from('PIX1');
const MAX_ENTRIES=1024;
export const MAX_INDEX_BYTES=130*1024;
export interface Entry {
  specimen:string;
  lot:Lot;
  cycle:number;
  phase:Direction;
  ordinal:number;
  offset:number;
  bytes:number;
  curve:string;
}
export interface IndexPage {
  lab:string;
  campaign:string;
  serial:number;
  cassette:string;
  cassetteSize:number;
  entries:Entry[];
}
export interface Query {
  specimen:string;
  cycle:number;
  phase:Direction;
  lot:Lot;
}

function entries(cassette:Cassette):Entry[] {
  return cassette.frames.map(f=>({specimen:f.specimen,lot:cassette.lot,cycle:f.cycle,
    phase:f.phase,ordinal:f.ordinal,offset:f.offset,bytes:f.size,curve:f.content}));
}

export function createIndex(cassetteBytes:Buffer):Buffer {
  const c=openCassette(cassetteBytes);
  if (!c.frames.length) throw new BadRecord('index','cannot index a cassette without valid good curves');
  const out=new Builder();
  out.write(MAGIC);
  out.text(c.lab,'laboratory');
  out.text(c.campaign,'campaign');
  out.u32(c.serial);
  out.u32(c.size);
  out.write(Buffer.from(c.key,'hex'));
  out.u16(c.frames.length);
  for (const f of entries(c)) {
    out.text(f.specimen,'specimen');
    out.u8(lots.indexOf(f.lot));
    out.u16(f.cycle);
    out.u8(directions.indexOf(f.phase));
    out.u16(f.ordinal);
    out.u32(f.offset);
    out.u16(f.bytes);
    out.write(Buffer.from(f.curve,'hex'));
  }
  const result=out.finish();
  if (result.length+32>MAX_INDEX_BYTES) throw new BadRecord('budget','curve index exceeds byte budget');
  return Buffer.concat([result,hashBytes(result)]);
}

export function readIndex(input:Buffer):IndexPage {
  if (input.length<=32 || input.length>MAX_INDEX_BYTES) {
    throw new BadRecord('budget','curve index is outside its byte budget');
  }
  const body=input.subarray(0,-32);
  if (!hashBytes(body).equals(input.subarray(-32))) {
    throw new BadRecord('index','curve index digest mismatch',body.length);
  }
  const cursor=new Cursor(body);
  if (!cursor.take(4).equals(MAGIC)) cursor.problem('index','unknown index marker');
  const lab=cursor.text('laboratory');
  const campaign=cursor.text('campaign');
  const serial=cursor.u32();
  const cassetteSize=cursor.u32();
  if (!serial || cassetteSize<=32 || cassetteSize>MAX_CASSETTE) {
    cursor.problem('index','invalid cassette identity or length');
  }
  const cassette=cursor.take(32).toString('hex');
  const count=cursor.u16();
  if (!count || count>MAX_ENTRIES || count*46>cursor.remaining) {
    cursor.problem('index','invalid number of index entries');
  }
  const entries:Entry[]=[];
  let lastOrdinal=-1,lastEnd=0;
  for (let i=0;i<count;i++) {
    const specimen=cursor.text('specimen');
    const lot=lots[cursor.u8()];
    const cycle=cursor.u16();
    const phase=directions[cursor.u8()];
    const ordinal=cursor.u16();
    const offset=cursor.u32();
    const bytes=cursor.u16();
    const curve=cursor.take(32).toString('hex');
    if (!lot || !phase || !cycle || ordinal<=lastOrdinal || offset<lastEnd ||
        bytes<46 || bytes>MAX_CURVE_BYTES || offset+bytes>cassetteSize-32) {
      return cursor.problem('index','entry conflicts with cassette layout');
    }
    entries.push({specimen,lot,cycle,phase,ordinal,offset,bytes,curve});
    lastOrdinal=ordinal;
    lastEnd=offset+bytes;
  }
  cursor.end('curve index');
  return {lab,campaign,serial,cassette,cassetteSize,entries};
}

export function verifyIndex(bytes:Buffer,cassetteBytes:Buffer):IndexPage {
  const index=readIndex(bytes);
  if (index.cassette!==hash(cassetteBytes) || !createIndex(cassetteBytes).equals(bytes)) {
    throw new BadRecord('index','index does not reproduce authenticated cassette extents');
  }
  return index;
}

export function lookup(index:IndexPage,criteria:Query):Entry[] {
  const specimen=name(criteria.specimen,'specimen');
  const cycle=whole(criteria.cycle,'cycle',1,65535);
  return index.entries.filter(row=>row.specimen===specimen && row.cycle===cycle &&
    row.phase===criteria.phase && row.lot===criteria.lot);
}
