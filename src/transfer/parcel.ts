import { BadRecord, canonical, hash, hashBytes, fingerprint, list, name, object, readJSON, whole } from '../values.js';
import { Builder, Cursor } from '../wire/cursor.js';
import { openCassette, MAX_CASSETTE, type Cassette } from '../wire/cassette.js';
import { readRequest, type Request } from '../review/plan.js';
import { reviewId, type Review } from '../review/measure.js';

const MAX_METADATA=80*1024;
const MAX_COPIES=8;
export const MAX_PARCEL=MAX_COPIES*MAX_CASSETTE+MAX_METADATA+1024;

interface Entry {
  cassette:string;
  serial:number;
  offset:number;
  bytes:number;
}

interface Slice {
  cassette:string;
  frame:string;
  offset:number;
  size:number;
}

interface Header {
  review:string;
  plan:string;
  request:Request;
  lab:string;
  campaign:string;
  entries:Entry[];
  slices:Slice[];
}

export interface Parcel extends Header {
  originals:Buffer[];
  digest:string;
}

function sourceIds(review:Review):Slice[] {
  const seen=new Map<string,Slice>();
  for (const item of review.reports) {
    for (const src of [item.reference,item.specimen]) {
      if (!src) continue;
      const slice={cassette:src.cassette,frame:src.content,offset:src.offset,size:src.size};
      seen.set(canonical(slice),slice);
    }
  }
  return [...seen.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([,x])=>x);
}

function assertSlices(slices:Slice[],copies:Map<string,Cassette>):void {
  const referenced=new Set<string>();
  const order=slices.map(canonical);
  if (order.some((a,i)=>i>0 && a<=order[i-1]!)) throw new BadRecord('parcel','duplicate or unsorted source slices');
  for (const slice of slices) {
    const entry=copies.get(slice.cassette);
    if (!entry?.frames.some(frame=>frame.content===slice.frame && frame.offset===slice.offset && frame.size===slice.size)) {
      throw new BadRecord('parcel','included cassettes cannot verify the claimed original curve');
    }
    referenced.add(slice.cassette);
  }
  if (referenced.size!==copies.size) throw new BadRecord('parcel','parcel contains unreferenced cassettes');
}

export function makeParcel(review:Review,inputs:readonly Buffer[]):Buffer {
  if (!review.accepted) throw new BadRecord('parcel','review is ineligible for exchange');
  const all=new Map(inputs.map(bytes=>[hash(bytes),bytes]));
  const slices=sourceIds(review);
  const keys=[...new Set(slices.map(s=>s.cassette))];
  if (!keys.length || keys.length>MAX_COPIES) throw new BadRecord('parcel','wrong number of referenced cassettes');
  const originals=keys.map(key=>{
    const original=all.get(key);
    if (!original) throw new BadRecord('parcel','review has no matching original file');
    const decoded=openCassette(original);
    return {original,decoded};
  }).sort((a,b)=>a.decoded.serial-b.decoded.serial);
  const first=originals[0]!.decoded;
  const copies=new Map(originals.map(x=>[x.decoded.key,x.decoded]));
  assertSlices(slices,copies);
  let offset=0;
  let serial=0;
  const entries=originals.map(({original,decoded})=>{
    if (decoded.lab!==first.lab || decoded.campaign!==first.campaign || decoded.serial<=serial) {
      throw new BadRecord('parcel','original file identity conflicts');
    }
    serial=decoded.serial;
    const entry={cassette:decoded.key,serial,offset,bytes:original.length};
    offset+=original.length;
    return entry;
  });
  const header:Header={
    review:reviewId(review),plan:review.plan,request:review.request,
    lab:first.lab,campaign:first.campaign,entries,slices,
  };
  const data=Buffer.from(canonical(header));
  if (data.length>MAX_METADATA) throw new BadRecord('budget','parcel metadata exceeds budget');
  const out=new Builder();
  out.write(Buffer.from('PXP1'));
  out.u32(data.length);
  out.write(data);
  for (const item of originals) out.write(item.original);
  const body=out.finish();
  return Buffer.concat([body,hashBytes(body)]);
}

function parseHeader(raw:unknown):Header {
  const a=object(raw,['review','plan','request','lab','campaign','entries','slices'],'parcel header');
  const entries=list(a.entries,'parcel entries',1,MAX_COPIES).map(v=>{
    const o=object(v,['cassette','serial','offset','bytes'],'parcel entry');
    return {
      cassette:fingerprint(o.cassette,'cassette digest'),
      serial:whole(o.serial,'serial',1,0xffffffff),offset:whole(o.offset,'entry offset',0,MAX_PARCEL),
      bytes:whole(o.bytes,'original bytes',33,MAX_CASSETTE),
    };
  });
  const slices=list(a.slices,'referenced curves',1,32).map(v=>{
    const o=object(v,['cassette','frame','offset','size'],'source slice');
    return {
      cassette:fingerprint(o.cassette,'cassette digest'),frame:fingerprint(o.frame,'frame digest'),
      offset:whole(o.offset,'frame offset',0,MAX_CASSETTE),
      size:whole(o.size,'frame size',46,MAX_CASSETTE),
    };
  });
  return {
    review:fingerprint(a.review,'review digest'),plan:fingerprint(a.plan,'plan digest'),request:readRequest(a.request),
    lab:name(a.lab,'laboratory'),campaign:name(a.campaign,'campaign'),entries,slices,
  };
}

export function readParcel(bytes:Buffer):Parcel {
  if (bytes.length<41 || bytes.length>MAX_PARCEL) throw new BadRecord('budget','parcel is outside its byte bounds');
  const body=bytes.subarray(0,-32);
  if (!hashBytes(body).equals(bytes.subarray(-32))) throw new BadRecord('parcel-hash','parcel digest mismatch',body.length);
  const input=new Cursor(body);
  if (!input.take(4).equals(Buffer.from('PXP1'))) input.problem('parcel','unknown parcel marker');
  const size=input.u32();
  if (size<1 || size>MAX_METADATA) input.problem('parcel','parcel metadata is outside its byte budget');
  const metadata=input.take(size);
  const header=parseHeader(readJSON(metadata));
  if (canonical(header)!==metadata.toString('utf8')) input.problem('parcel','noncanonical parcel metadata');
  const copies=new Map<string,Cassette>();
  const originals:Buffer[]=[];
  const first=input.offset;
  let serial=0;
  for (const entry of header.entries) {
    if (entry.offset!==input.offset-first || entry.serial<=serial) {
      input.problem('parcel','parcel entries must have ordered and consecutive positions');
    }
    const bytes=input.take(entry.bytes);
    const original=openCassette(bytes);
    if (original.lab!==header.lab || original.campaign!==header.campaign ||
        original.key!==entry.cassette || original.serial!==entry.serial) {
      input.problem('parcel','enclosed cassette identity does not match declared identity');
    }
    copies.set(original.key,original);
    originals.push(bytes);
    serial=entry.serial;
  }
  input.end('parcel');
  assertSlices(header.slices,copies);
  return {...header, originals,digest:hash(bytes)};
}

export function checkParcel(bytes:Buffer,result:Review):Parcel {
  const verified=readParcel(bytes);
  if (verified.review!==reviewId(result) || !result.accepted ||
      !makeParcel(result,verified.originals).equals(bytes)) {
    throw new BadRecord('parcel-review','previous review cannot be reproduced from this exchange parcel');
  }
  return verified;
}
