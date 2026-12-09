import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRecord,hash,hashBytes,canonical } from '../src/values.js';
import { Builder,Cursor } from '../src/wire/cursor.js';
import { encodeSeries,decodeSeries,MAX_POINTS,MAX_CURVE_BYTES } from '../src/wire/curve.js';
import { createCassette,openCassette,MAX_CASSETTE } from '../src/wire/cassette.js';
import { rewrite } from '../src/wire/recode.js';
import { extract } from '../src/wire/extract.js';
import { directory,packet,seal,series,standard,trial } from '../examples/material.js';

test('cursor reads bounded little-endian signed fields and preserves the absolute error location',()=>{
  const b=new Builder();
  b.u8(255);
  b.i8(-128);
  b.u16(65535);
  b.i16(-32768);
  b.u32(0xffffffff);
  b.text('curve-a','curve');
  const raw=b.finish();
  const c=new Cursor(raw,100);
  assert.equal(raw.length,b.size);
  assert.equal(c.u8(),255);
  assert.equal(c.i8(),-128);
  assert.equal(c.u16(),65535);
  assert.equal(c.i16(),-32768);
  assert.equal(c.u32(),0xffffffff);
  assert.equal(c.text('curve'),'curve-a');
  assert.equal(c.offset,100+raw.length);
  c.end('complete cursor');
  assert.throws(()=>c.take(1),e=>e instanceof BadRecord && e.code==='truncated' && e.offset===100+raw.length);
  assert.throws(()=>b.u32(0x100000000),/unsigned integer/);
  assert.throws(()=>new Cursor(Buffer.of(1,255)).text('curve'),/invalid curve bytes/);
});

test('words and delta steps preserve both directions, zero and unmeasured readings',()=>{
  const cases=[
    series('bag-one','loading',[[0,0],[10,126],[11,null],[15,220],[16,92],[17,219],[61,219]]),
    series('bag-one','unloading',[[1000,30000],[999,29872],[900,null],[830,0],[829,127],[820,254]]),
  ];
  for (const value of cases) {
    const fixed=encodeSeries({...value,form:'words'});
    const steps=encodeSeries({...value,form:'steps'});
    assert.notEqual(hash(fixed),hash(steps));
    const a=decodeSeries(fixed);
    const b=decodeSeries(steps);
    assert.equal(a.form,'words');
    assert.equal(b.form,'steps');
    assert.deepEqual(a.points,value.points);
    assert.deepEqual(b.points,value.points);
    assert.equal(a.phase,value.phase);
    assert.equal(b.phase,value.phase);
    assert.equal(b.points[2]?.force,null);
    assert.ok(encodeSeries(b).equals(steps));
  }
});

test('automatic representation avoids expanding isolated zero and missing forces',()=>{
  const dense=series('bag-one','loading',Array.from({length:100},(_,i)=>[i,500+i] as const));
  const sparse=series('bag-one','loading',[[0,0],[100,30000],[200,null],[300,50]]);
  const a=decodeSeries(encodeSeries(dense));
  const b=decodeSeries(encodeSeries(sparse));
  assert.equal(a.form,'steps');
  assert.equal(b.form,'words');
  assert.deepEqual(a.points,dense.points);
  assert.deepEqual(b.points,sparse.points);
  assert.ok(encodeSeries(dense).length<encodeSeries({...dense,form:'words'}).length);
  assert.equal(a.points.at(-1)?.force,599);
  assert.equal(b.points[0]?.force,0);
  assert.equal(b.points[2]?.force,null);
  assert.throws(()=>encodeSeries({...dense,cycle:0}),/cycle/);
  assert.throws(()=>encodeSeries({...sparse,points:[]}),/series readings/);
});

test('curve rejects nonmonotone or repeated positions for their declared direction',()=>{
  const source=series('bag-one','loading',[[0,300],[10,310],[20,320]]);
  assert.throws(()=>encodeSeries({...source,points:source.points.slice().reverse()}),/move in the declared direction/);
  assert.throws(()=>encodeSeries({...source,phase:'unloading'}),/move in the declared direction/);
  assert.throws(()=>encodeSeries({...source,points:[source.points[0]!,source.points[0]!]}),/move in the declared direction/);
  assert.throws(()=>encodeSeries({...source,points:[{distance:60001,force:0}]}),/displacement/);
  assert.throws(()=>encodeSeries({...source,points:[{distance:0,force:30001}]}),/load/);
  const maximal=series('bag-one','loading',Array.from({length:MAX_POINTS},(_,i)=>[i,1] as const));
  assert.equal(decodeSeries(encodeSeries(maximal)).points.length,MAX_POINTS);
  assert.throws(()=>encodeSeries({...maximal,points:[...maximal.points,{distance:3000,force:1}]}),/series readings/);
  assert.throws(()=>decodeSeries(Buffer.alloc(MAX_CURVE_BYTES+1)),/size bounds/);
});

function header(wire:Buffer):number {
  const label=wire[5]!, other=wire[6+label]!;
  return 6+label+1+other+4;
}

test('crafted malformed synthetic steps fail before becoming a valid sample',()=>{
  const sample=encodeSeries(series('bag-one','loading',[[10,29997],[20,30000]],'gauge-a','steps'));
  const payload=header(sample);
  const body=Buffer.from(sample.subarray(0,-32));
  const errors=[
    {at:payload+4,to:64,message:/reserved displacement/},
    {at:payload+5,to:127,message:/cumulative sample/},
  ];
  for (const {at,to,message} of errors) {
    const changed=Buffer.from(body);
    changed[at]=to;
    assert.throws(()=>decodeSeries(seal(changed),1000),message);
    assert.deepEqual(decodeSeries(sample).points.map(x=>x.force),[29997,30000]);
  }
  const miss=Buffer.from(body);
  miss.writeInt16LE(-1,payload+2);
  assert.throws(()=>decodeSeries(seal(miss)),/preceding measured force/);
  const badWord=Buffer.from(body);
  badWord.writeInt16LE(-2,payload+2);
  assert.throws(()=>decodeSeries(seal(badWord)),/outside its range/);
  assert.throws(()=>decodeSeries(seal(Buffer.concat([body,Buffer.of(1)]))),/trailing bytes/);
});

test('every proper prefix of a small curve is refused even with refreshed outer bytes',()=>{
  const wire=encodeSeries(trial()[0]!);
  const full=wire.subarray(0,-32);
  let rejected=0;
  for (let n=0;n<full.length;n++) {
    assert.throws(()=>decodeSeries(seal(full.subarray(0,n))),BadRecord);
    rejected++;
  }
  assert.equal(rejected,full.length);
  assert.equal(decodeSeries(wire).points.length,3);
  const changed=Buffer.from(full);
  changed[2]=0;
  assert.throws(()=>decodeSeries(seal(changed)),/version/);
  changed[2]=1;
  changed[3]=5;
  assert.throws(()=>decodeSeries(seal(changed)),/phase or representation/);
});

test('bounded top level ignores a bad inner curve and still discovers later curve offsets',()=>{
  const normal=packet();
  const a=openCassette(normal);
  const body=Buffer.from(normal.subarray(0,-32));
  const first=directory(normal).contents;
  body[first+8]=body[first+8]!^1;
  const decoded=openCassette(seal(body));
  assert.deepEqual(decoded.frames.map(f=>f.ordinal),[1]);
  assert.equal(decoded.frames[0]?.offset,a.frames[1]?.offset);
  assert.equal(decoded.frames[0]?.content,a.frames[1]?.content);
  assert.equal(decoded.problems[0]?.ordinal,0);
  assert.equal(decoded.problems[0]?.start,first);
  assert.equal(decoded.problems[0]?.bytes,a.frames[0]?.size);
  assert.equal(decoded.problems[0]?.code,'series-hash');
  assert.throws(()=>openCassette(Buffer.concat([body,normal.subarray(-32)])),/cassette digest mismatch/);
  assert.throws(()=>openCassette(Buffer.alloc(MAX_CASSETTE+1)),/maximum/);
});

test('shifted offsets, insufficient directory, and extra bytes make the outer pack unreadable',()=>{
  const normal=packet();
  const a=openCassette(normal);
  const {entry,contents}=directory(normal);
  const body=Buffer.from(normal.subarray(0,-32));
  const over=Buffer.from(body);
  over.writeUInt32LE(11,entry);
  assert.throws(()=>openCassette(seal(over)),/consecutive layout/);
  const wrong=Buffer.from(body);
  wrong.writeUInt16LE(a.frames[0]!.size+1,entry+4);
  assert.throws(()=>openCassette(seal(wrong)),/consecutive layout/);
  const short=body.subarray(0,contents-4);
  assert.throws(()=>openCassette(seal(short)),/truncated curve directory/);
  assert.throws(()=>openCassette(seal(Buffer.concat([body,Buffer.of(0)]))),/unlisted/);
  assert.throws(()=>createCassette({lab:a.lab,campaign:a.campaign,lot:a.lot,serial:0,frames:[]}),/serial/);
});

test('full recode changes the physical encoding while preserving all points and phase names',()=>{
  const complete=packet(standard(),'reference',7);
  const plain=rewrite(complete,'words');
  const compressed=rewrite(plain.output,'steps');
  const auto=rewrite(compressed.output,'auto');
  assert.equal(plain.semantics,compressed.semantics);
  assert.equal(compressed.semantics,auto.semantics);
  assert.equal(openCassette(plain.output).serial,7);
  assert.deepEqual(openCassette(compressed.output).frames.map(f=>f.points),standard().map(f=>f.points));
  assert.ok(plain.frames.every(x=>x.after==='words'));
  assert.ok(compressed.frames.every(x=>x.after==='steps'));
  const bad=Buffer.from(complete.subarray(0,-32));
  bad[directory(complete).contents]=0;
  assert.throws(()=>rewrite(seal(bad),'words'),/unverified/);
});

test('subsetting reports both physical sites and exactly preserves each retained frame',()=>{
  const complete=packet();
  const result=extract(complete,{phase:'unloading',specimen:'bag-one',cycle:1},17);
  const a=openCassette(complete), b=openCassette(result.output);
  assert.equal(b.frames.length,1);
  assert.equal(b.serial,17);
  assert.deepEqual(b.frames[0]?.points,a.frames[1]?.points);
  assert.equal(b.frames[0]?.content,a.frames[1]?.content);
  assert.equal(result.sourceFrames[0]?.ordinal,1);
  assert.equal(result.outputFrames[0]?.ordinal,0);
  assert.notEqual(result.sourceFrames[0]?.offset,result.outputFrames[0]?.offset);
  assert.throws(()=>extract(complete,{phase:'loading'},10),/distinct serial/);
  assert.throws(()=>extract(complete,{specimen:'missing'},17),/no curves match/);
  assert.equal(canonical(result.sourceFrames[0]?.curve),canonical(result.outputFrames[0]?.curve));
  assert.deepEqual(hashBytes(complete.subarray(0,-32)),complete.subarray(-32));
});
