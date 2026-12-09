import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,mkdir,readFile,readdir,rename,rm,symlink,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan,packet,standard,trial,request,directory,seal,series } from '../examples/material.js';
import { execute } from '../src/main.js';
import { readPlan,readRequest } from '../src/review/plan.js';
import { intake } from '../src/review/intake.js';
import { review } from '../src/review/measure.js';
import { checkParcel,makeParcel,readParcel,MAX_PARCEL } from '../src/transfer/parcel.js';
import { loadFile,inventory,save } from '../src/transfer/files.js';
import { createIndex,readIndex,verifyIndex,lookup,MAX_INDEX_BYTES } from '../src/transfer/index-page.js';
import { canonical,hash } from '../src/values.js';
import { openCassette } from '../src/wire/cassette.js';

const p=readPlan(plan),req=readRequest(request());
const reference=packet(standard(),'reference',1),valid=packet();
const files=[reference,valid];
const result=review(p,intake(p,files),req);
const parcel=makeParcel(result,files);

async function scratch(t:{after(fn:()=>Promise<void>):void}) {
  const dir=await mkdtemp(join(tmpdir(),'packaging-load-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
}

test('index reports authenticated curve extents and verifies that raw bytes actually match',()=>{
  const bytes=createIndex(valid);
  const known=verifyIndex(bytes,valid);
  const cassette=openCassette(valid);
  assert.equal(known.cassette,hash(valid));
  assert.equal(known.cassetteSize,valid.length);
  assert.equal(known.serial,10);
  assert.equal(known.entries.length,2);
  assert.equal(known.entries[0]?.offset,directory(valid).contents);
  assert.equal(known.entries[1]?.curve,cassette.frames[1]?.content);
  assert.deepEqual(lookup(known,{specimen:'bag-one',cycle:1,phase:'unloading',lot:'specimen'}),[known.entries[1]]);
  assert.deepEqual(lookup(known,{specimen:'bag-one',cycle:2,phase:'unloading',lot:'specimen'}),[]);
  assert.throws(()=>verifyIndex(bytes,reference),/does not reproduce/);
  assert.throws(()=>readIndex(Buffer.alloc(MAX_INDEX_BYTES+1)),/byte budget/);
  assert.throws(()=>readIndex(bytes.subarray(0,-1)),/digest mismatch/);
});

test('index keeps later good records at original ordinals and refuses forged extents',()=>{
  const broken=Buffer.from(valid.subarray(0,-32));
  broken[directory(valid).contents+8]=broken[directory(valid).contents+8]!^128;
  const damaged=seal(broken);
  const a=createIndex(damaged);
  const index=readIndex(a);
  assert.equal(index.entries[0]?.ordinal,1);
  assert.equal(index.entries[0]?.offset,openCassette(valid).frames[1]?.offset);
  assert.equal(index.entries[0]?.phase,'unloading');
  const end=a.length-32;
  const body=Buffer.from(a.subarray(0,end));
  body.writeUInt16LE(1,end-34);
  assert.throws(()=>readIndex(seal(body)),/entry conflicts/);
  body.writeUInt16LE(index.entries[0]!.bytes,end-34);
  body[end-1]=body[end-1]!^1;
  const falseFrame=seal(body);
  assert.notEqual(readIndex(falseFrame).entries[0]?.curve,index.entries[0]?.curve);
  assert.throws(()=>verifyIndex(falseFrame,damaged),/does not reproduce/);
});

test('parcel round trips the reviewed original bytes and only includes referenced cassettes',()=>{
  const other=packet([series('different','loading',[[0,10],[10,30]])],'specimen',20);
  const inputs=[other,valid,reference];
  const analysis=review(p,intake(p,inputs),req);
  const out=makeParcel(analysis,inputs);
  const checked=checkParcel(out,analysis);
  assert.equal(checked.originals.length,2);
  assert.deepEqual(checked.entries.map(e=>e.serial),[1,10]);
  assert.ok(checked.originals[0]?.equals(reference));
  assert.ok(checked.originals[1]?.equals(valid));
  assert.equal(checked.slices.length,4);
  assert.equal(checked.digest,hash(out));
  assert.throws(()=>checkParcel(out,result),/cannot be reproduced/);
  assert.throws(()=>makeParcel(result,[reference]),/no matching original file/);
  assert.throws(()=>makeParcel({...result,accepted:false},files),/ineligible/);
});

test('canonical parcel metadata and inner source offsets are checked independently',()=>{
  const off=8+parcel.readUInt32LE(4);
  const original=JSON.parse(parcel.subarray(8,off).toString());
  const body=parcel.subarray(off,-32);
  function wrap(raw:string):Buffer {
    const part=Buffer.from(raw);
    const head=Buffer.alloc(8);
    head.write('PXP1');
    head.writeUInt32LE(part.length,4);
    return seal(Buffer.concat([head,part,body]));
  }
  const changed=structuredClone(original);
  changed.entries[0].offset=1;
  assert.throws(()=>readParcel(wrap(canonical(changed))),/consecutive positions/);
  changed.entries[0].offset=0;
  changed.entries[0].serial=2;
  assert.throws(()=>readParcel(wrap(canonical(changed))),/identity/);
  changed.entries[0].serial=1;
  let broken=structuredClone(changed);
  broken.slices[0].offset=0;
  assert.throws(()=>readParcel(wrap(canonical(broken))),/verify the claimed original curve|unsorted/);
  broken=structuredClone(changed);
  broken.slices.push(broken.slices.at(-1));
  assert.throws(()=>readParcel(wrap(canonical(broken))),/duplicate or unsorted/);
  assert.throws(()=>readParcel(wrap(JSON.stringify(original,null,2))),/noncanonical/);
  assert.throws(()=>readParcel(parcel.subarray(0,-1)),/digest mismatch/);
  assert.throws(()=>readParcel(Buffer.alloc(MAX_PARCEL+1)),/byte bounds/);
});

test('parallel exchange retains one exact parcel and refuses to overwrite a damaged name',async t=>{
  const dir=await scratch(t);
  const values=await Promise.all([save(dir,parcel),save(dir,parcel),save(dir,parcel)]);
  assert.equal(values.filter(x=>x.already).length,2);
  const path=values[0]!.path, key=hash(parcel)+'.pxp';
  assert.equal(values.every(x=>x.path===path),true);
  assert.deepEqual(await readdir(dir),[key]);
  assert.ok((await readFile(path)).equals(parcel));
  await mkdir(join(dir,'.pending-interrupted'));
  await writeFile(join(dir,'unrelated.txt'),'ignore this');
  assert.deepEqual(await inventory(dir),{valid:[key],invalid:[],pending:1});
  const changed=Buffer.from(parcel);
  changed[2]=0;
  await writeFile(path,changed);
  await assert.rejects(save(dir,parcel),/different file/);
  const status=await inventory(dir);
  assert.equal(status.invalid.length,1);
  assert.equal(status.valid.length,0);
  assert.match(status.invalid[0]!.reason,/digest mismatch/);
  assert.ok((await readFile(path)).equals(changed));
});

test('archive audit and input preserve filesystem boundaries and exact byte sizes',async t=>{
  const dir=await scratch(t);
  const output=await save(dir,parcel);
  const changed=join(dir,'1'.repeat(64)+'.pxp');
  await rename(output.path,changed);
  const before=await inventory(dir);
  assert.deepEqual(before.valid,[]);
  assert.match(before.invalid[0]!.reason,/file identity/);
  await symlink(changed,output.path);
  await assert.rejects(loadFile(output.path,MAX_PARCEL),{code:'ELOOP'});
  await assert.rejects(loadFile(dir,MAX_PARCEL),/regular input/);
  await assert.rejects(loadFile(changed,parcel.length-1),/byte limit/);
  assert.ok((await loadFile(changed,parcel.length)).equals(parcel));
  const empty=join(dir,'empty');
  await writeFile(empty,Buffer.alloc(0));
  assert.deepEqual(await loadFile(empty,1),Buffer.alloc(0));
});

test('normal commands read relative source paths, retain proof, and verify against immutable inputs',async t=>{
  const dir=await scratch(t);
  const ref=join(dir,'ref.pck'),spec=join(dir,'spec.pck'),casePath=join(dir,'case.json'),reqPath=join(dir,'req.json');
  await writeFile(ref,reference);
  await writeFile(spec,valid);
  await writeFile(casePath,JSON.stringify({plan,cassettes:['ref.pck','spec.pck']}));
  await writeFile(reqPath,JSON.stringify(request()));
  const catalog=await execute('catalog',[casePath]);
  assert.deepEqual((catalog.value as {packets:{serial:number}[]}).packets.map(x=>x.serial),[1,10]);
  const exchange=await execute('exchange',[casePath,reqPath,join(dir,'records')]);
  const path=(exchange.value as {path:string}).path;
  const checked=await execute('verify',[path,casePath]);
  assert.equal((checked.value as {replayed:boolean}).replayed,true);
  const local=await execute('verify',[path]);
  assert.equal((local.value as {replayed:boolean}).replayed,false);
  assert.equal((local.value as {originals:number}).originals,2);
  await writeFile(spec,valid.subarray(0,-1));
  assert.equal((await execute('review',[casePath,reqPath])).blocked,true);
  assert.equal((await execute('exchange',[casePath,reqPath,join(dir,'records')])).blocked,true);
  assert.deepEqual(await readdir(join(dir,'records')),[hash(parcel)+'.pxp']);
  await assert.rejects(execute('verify',[path,casePath]),/cannot be reproduced/);
});

test('index, extraction, rewriting and summaries expose useful contrasts through their normal commands',async t=>{
  const dir=await scratch(t);
  const src=join(dir,'data.pck'),dest=join(dir,'output');
  await writeFile(src,valid);
  const first=await execute('make-index',[src,dest]);
  const px=(first.value as {path:string;entries:number}).path;
  assert.equal((first.value as {entries:number}).entries,2);
  const idx=await execute('read-index',[px,src]);
  assert.equal((idx.value as {cassette:string}).cassette,hash(valid));
  const rewrite=await execute('rewrite',[src,'words',dest]);
  assert.equal((rewrite.value as {already:boolean}).already,false);
  assert.equal(((await execute('rewrite',[src,'words',dest])).value as {already:boolean}).already,true);
  const ext=await execute('extract',[src,'bag-one','loading','1','19',dest]);
  const member=(ext.value as {path:string}).path;
  assert.equal(openCassette(await readFile(member)).frames.length,1);
  const summary=await execute('summarize',[member,'bag-one','1']);
  assert.equal((summary.value as {loss:number|null}).loss,null);
  assert.equal(((await execute('summarize',[src,'bag-one','1'])).value as {loss:number}).loss,360);
  assert.equal((await execute('summarize',[src,'absent','1'])).blocked,true);
  await assert.rejects(execute('extract',[src,'bag-one','other','1','19',dest]),/unknown phase/);
  await assert.rejects(execute('make-index',[src]),/wrong command/);
});
