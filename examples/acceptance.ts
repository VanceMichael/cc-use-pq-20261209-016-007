import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan,packet,standard,trial,request,directory,seal } from './material.js';
import { intake } from '../src/review/intake.js';
import { readPlan,readRequest } from '../src/review/plan.js';
import { review } from '../src/review/measure.js';
import { openCassette } from '../src/wire/cassette.js';
import { makeParcel,checkParcel } from '../src/transfer/parcel.js';
import { inventory,loadFile,save } from '../src/transfer/files.js';
import { createIndex,verifyIndex } from '../src/transfer/index-page.js';

const p=readPlan(plan),q=readRequest(request());
const reference=packet(standard(),'reference',1), first=packet();
const initial=review(p,intake(p,[reference,first]),q);
assert.equal(initial.accepted,true);
const wrong=Buffer.from(first.subarray(0,-32));
wrong[directory(first).contents+8]=wrong[directory(first).contents+8]!^4;
const partial=seal(wrong);
const decoded=openCassette(partial);
assert.equal(decoded.problems.length,1);
assert.equal(decoded.frames[0]?.phase,'unloading');
const index=verifyIndex(createIndex(partial),partial);
assert.deepEqual(index.entries.map(row=>row.ordinal),[1]);
const fallback=packet([trial()[0]!],'specimen',11);
const incomplete=review(p,intake(p,[reference,partial]),q);
assert.equal(incomplete.accepted,false);
const replenished=review(p,intake(p,[reference,partial,fallback]),q);
assert.equal(replenished.reports[0]?.specimen?.serial,11);
assert.equal(replenished.reports[1]?.specimen?.serial,10);
assert.equal(replenished.accepted,true);

const dir=await mkdtemp(join(tmpdir(),'press-proof-'));
try {
  const inputs=[reference,partial,fallback];
  const parcel=makeParcel(replenished,inputs);
  const first=await save(dir,parcel);
  assert.equal((await save(dir,parcel)).already,true);
  const back=checkParcel(await loadFile(first.path,parcel.length),replenished);
  assert.equal(back.slices.length,4);
  assert.equal((await inventory(dir)).valid.length,1);
  console.log(JSON.stringify({
    framesAfterDamage:decoded.frames.length,missingLoad:incomplete.reports[0]?.issues,
    recovered:replenished.accepted,source:back.digest,
  }));
} finally { await rm(dir,{recursive:true,force:true}); }
