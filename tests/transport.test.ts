import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,readdir,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BadRecord,hash } from '../src/values.js';
import {
  TransportReceiver,decodeTransport,encodeTransport,frameTransport,
  FLAG,ESC,HEADER,MAX_FRAMES,MAX_FRAME_BYTES,MAX_PAYLOAD,MAX_STREAM_BYTES,
} from '../src/transfer/transport.js';
import { openCassette,MAX_CASSETTE } from '../src/wire/cassette.js';
import { seriesSummary } from '../src/review/series-summary.js';
import { packet } from '../examples/material.js';
import { execute } from '../src/main.js';

const first=packet();
const second=packet(undefined,'reference',2);

function cassetteWith(marker:number):Buffer {
  for (let serial=1;serial<200;serial++) {
    const bytes=packet(undefined,'specimen',serial);
    if (bytes.includes(marker)) return bytes;
  }
  throw new Error('no sample cassette carries byte '+marker);
}

async function scratch(t:{after(fn:()=>Promise<void>):void}) {
  const dir=await mkdtemp(join(tmpdir(),'packaging-transport-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
}

test('transport frames round trip the original cassette bytes and preserve summaries',()=>{
  const wire=encodeTransport([first,second]);
  const result=decodeTransport(wire);
  assert.equal(result.faults.length,0);
  assert.equal(result.bytes,wire.length);
  assert.deepEqual(result.records.map(r=>r.sequence),[0,1]);
  assert.ok(result.records[0]!.payload.equals(first));
  assert.ok(result.records[1]!.payload.equals(second));
  const original=openCassette(first);
  const carried=result.records[0]!.cassette;
  assert.equal(carried.key,original.key);
  assert.deepEqual(carried.frames.map(seriesSummary),original.frames.map(seriesSummary));
  assert.equal(hash(result.records[1]!.payload),hash(second));
});

test('identical inputs always encode to identical transport bytes',()=>{
  assert.ok(encodeTransport([first,second]).equals(encodeTransport([first,second])));
  assert.ok(frameTransport(first,0).equals(frameTransport(first,0)));
});

test('every segmentation of the same stream reassembles identical records',()=>{
  const wire=encodeTransport([first,second]);
  const baseline=decodeTransport(wire);
  for (let cut=0;cut<=wire.length;cut++) {
    const receiver=new TransportReceiver();
    receiver.push(wire.subarray(0,cut));
    receiver.push(wire.subarray(cut));
    const result=receiver.finish();
    assert.deepEqual(result.faults,[]);
    assert.deepEqual(result.records.map(r=>r.payload),baseline.records.map(r=>r.payload));
    assert.deepEqual(result.records.map(r=>r.start),baseline.records.map(r=>r.start));
  }
  // One byte at a time, including empty pushes, must also work.
  const slow=new TransportReceiver();
  for (let i=0;i<wire.length;i++) slow.push(wire.subarray(i,i+1));
  slow.push(Buffer.alloc(0));
  assert.deepEqual(slow.finish().records.map(r=>r.sequence),[0,1]);
});

test('separator and escape bytes inside a cassette are stuffed and never split a frame',()=>{
  const marked=cassetteWith(FLAG);
  const escapeful=cassetteWith(ESC);
  for (const payload of [marked,escapeful]) {
    const wire=frameTransport(payload,0);
    assert.ok(wire.subarray(1,-1).includes(Buffer.of(ESC)));
    // Only the wrapping delimiters may be FLAG bytes: stuffed payload markers are gone.
    const flags:number[]=[];
    for (let i=0;i<wire.length;i++) if (wire[i]===FLAG) flags.push(i);
    assert.deepEqual(flags,[0,wire.length-1]);
    assert.ok(decodeTransport(wire).records[0]!.payload.equals(payload));
  }
  const wire=frameTransport(marked,0);
  const escIndex=wire.indexOf(Buffer.of(ESC),1);
  // Splitting between an escape marker and its escaped byte keeps the state machine coherent.
  const receiver=new TransportReceiver();
  receiver.push(wire.subarray(0,escIndex+1));
  receiver.push(wire.subarray(escIndex+1));
  assert.ok(receiver.finish().records[0]!.payload.equals(marked));
});

test('truncated tails locate the damaged frame while verified predecessors stay reviewable',()=>{
  const wire=encodeTransport([first,second]);
  const lastStart=wire.lastIndexOf(Buffer.of(FLAG),wire.length-2);
  const cut=wire.length-7;
  const result=decodeTransport(wire.subarray(0,cut));
  assert.equal(result.records.length,1);
  assert.ok(result.records[0]!.payload.equals(first));
  const fault=result.faults[0]!;
  assert.equal(fault.code,'frame-truncated');
  assert.equal(fault.start,lastStart);
  assert.equal(fault.end,cut);
  assert.equal(fault.offset,lastStart);
  // The surviving predecessor independently re-checks through the existing format.
  assert.equal(openCassette(result.records[0]!.payload).key,openCassette(first).key);
});

test('a dangling escape at the tail is located at the escape byte itself',()=>{
  const payload=cassetteWith(ESC);
  const wire=frameTransport(payload,0);
  const escIndex=wire.indexOf(Buffer.of(ESC),1);
  const cut=escIndex+1; // keep ESC, drop the escaped byte and everything after
  const result=decodeTransport(wire.subarray(0,cut));
  assert.equal(result.records.length,0);
  const fault=result.faults[0]!;
  assert.equal(fault.code,'frame-escape');
  assert.equal(fault.offset,escIndex);
  assert.equal(fault.start,0);
  assert.equal(fault.end,cut);
});

test('invalid escape sequences inside a closed frame fault at their exact position',()=>{
  const payload=cassetteWith(FLAG);
  const wire=frameTransport(payload,0);
  const escIndex=wire.indexOf(Buffer.of(ESC),1);
  const damaged=Buffer.from(wire);
  damaged[escIndex+1]=0x11;
  const result=decodeTransport(damaged);
  assert.equal(result.records.length,0);
  const fault=result.faults[0]!;
  assert.equal(fault.code,'frame-escape');
  assert.equal(fault.offset,escIndex);
  assert.equal(fault.start,0);
  assert.equal(fault.end,wire.length);
});

test('a corrupted frame is refused while the following frame still verifies',()=>{
  const wire=encodeTransport([first,second]);
  const frameTwo=wire.lastIndexOf(Buffer.of(FLAG),wire.length-2);
  const damaged=Buffer.from(wire);
  // Flip a byte inside the first frame's cassette payload, preserving stuffed length.
  let target=HEADER+32; // well past the length header, before the trailing digest
  while (target<frameTwo-32 &&
         (damaged[target]===FLAG || damaged[target]===ESC ||
          (damaged[target]!^1)===FLAG || (damaged[target]!^1)===ESC)) {
    target++;
  }
  assert.ok(target<frameTwo-32);
  damaged[target]=damaged[target]!^1;
  const result=decodeTransport(damaged);
  assert.equal(result.records.length,1);
  assert.ok(result.records[0]!.payload.equals(second));
  assert.equal(result.faults[0]!.code,'frame-digest');
  assert.equal(result.faults[0]!.start,0);
});

test('sequence and marker violations are rejected without poisoning later frames',()=>{
  const reordered=Buffer.concat([frameTransport(first,5),frameTransport(second,1)]);
  const result=decodeTransport(reordered);
  assert.equal(result.faults[0]!.code,'frame-sequence');
  assert.ok(result.records[0]!.payload.equals(second));
  const badMarker=Buffer.from(frameTransport(first,0));
  badMarker[1]=0; // first magic byte, never a delimiter after stuffing
  const mixed=decodeTransport(Buffer.concat([badMarker,frameTransport(second,1)]));
  assert.equal(mixed.faults[0]!.code,'frame-marker');
  assert.ok(mixed.records[0]!.payload.equals(second));
  // Consecutive delimiters are idle line separators, not empty frames.
  const idle=decodeTransport(Buffer.concat([Buffer.of(FLAG,FLAG),frameTransport(first,0)]));
  assert.deepEqual(idle.faults,[]);
  assert.ok(idle.records[0]!.payload.equals(first));
});

test('waiting buffers, payloads and frame counts have explicit hard limits',()=>{
  assert.throws(()=>frameTransport(Buffer.alloc(MAX_PAYLOAD+1),0),/byte bound/);
  assert.throws(()=>encodeTransport([]),/1 to/);
  assert.throws(()=>encodeTransport(Array.from({length:MAX_FRAMES+1},()=>first)),/frame limit|1 to/);
  const receiver=new TransportReceiver();
  receiver.push(Buffer.of(FLAG));
  assert.throws(()=>receiver.push(Buffer.alloc(MAX_FRAME_BYTES+1)),/waiting byte limit/);
  const capped=new TransportReceiver();
  for (let i=0;i<MAX_FRAMES;i++) capped.push(frameTransport(first,i));
  assert.equal(capped.finish().records.length,MAX_FRAMES);
  assert.throws(()=>capped.push(frameTransport(first,MAX_FRAMES)),/frame limit/);
  assert.equal(MAX_STREAM_BYTES,MAX_FRAMES*MAX_FRAME_BYTES);
  assert.ok(MAX_PAYLOAD===MAX_CASSETTE);
  // A small injected limit exercises the total-stream bound without allocating the full budget.
  const tight=new TransportReceiver(256);
  assert.throws(()=>tight.push(Buffer.alloc(257)),/total byte limit/);
  assert.throws(()=>new TransportReceiver(8),/below a single frame/);
  assert.throws(()=>encodeTransport([Buffer.alloc(64)]),/cassette/);
});

test('send and receive commands preserve bytes through the transport and report tail faults',async t=>{
  const dir=await scratch(t);
  const a=join(dir,'a.pck'),b=join(dir,'b.pck'),out=join(dir,'stream.txp'),received=join(dir,'inbox');
  await writeFile(a,first);
  await writeFile(b,second);
  const sent=await execute('send',[a,b,out]);
  assert.equal((sent.value as {frames:number}).frames,2);
  const name=(await readdir(out))[0]!;
  const got=await execute('receive',[join(out,name),received]);
  const value=got.value as {records:{path:string;key:string}[];faults:unknown[]};
  assert.equal(value.faults.length,0);
  assert.equal(value.records.length,2);
  assert.ok((await readFile(value.records[0]!.path)).equals(first));
  assert.ok((await readFile(value.records[1]!.path)).equals(second));
  assert.deepEqual(value.records.map(x=>x.key),[hash(first),hash(second)]);
  // Re-receiving identical bytes finds the same output names instead of overwriting.
  const again=await execute('receive',[join(out,name),received]);
  assert.equal((again.value as {records:{already:boolean}[]}).records.every(x=>x.already),true);
  const stream=await readFile(join(out,name));
  await writeFile(join(dir,'partial.txp'),stream.subarray(0,-9));
  const partial=await execute('receive',[join(dir,'partial.txp'),join(dir,'partial-inbox')]);
  assert.equal(partial.blocked,true);
  const pv=partial.value as {records:unknown[];faults:{code:string}[]};
  assert.equal(pv.records.length,1);
  assert.equal(pv.faults[0]!.code,'frame-truncated');
  await assert.rejects(execute('send',[]),/wrong command/);
});

test('old cassette format remains untouched and transport never accepts it as a stream',()=>{
  // PCK1 files keep their existing format and carry a different marker.
  assert.ok(openCassette(first).frames.length>=1);
  assert.ok(!first.subarray(0,4).equals(Buffer.from('TXP1')));
  // Bare cassette bytes contain no delimiter, so the reader treats the line as idle.
  assert.deepEqual(decodeTransport(first).faults,[]);
  assert.equal(decodeTransport(first).records.length,0);
  // Even when wrapped as a frame, it cannot impersonate a transport record.
  const wrapped=Buffer.concat([Buffer.of(FLAG),first,Buffer.of(FLAG)]);
  const result=decodeTransport(wrapped);
  assert.equal(result.records.length,0);
  assert.ok(['frame-escape','frame-marker'].includes(result.faults[0]!.code));
  // Encoding always embeds the exact original bytes; the cassette itself is never rewritten.
  assert.ok(decodeTransport(encodeTransport([first])).records[0]!.payload.equals(first));
});
