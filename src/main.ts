import { mkdir,writeFile } from 'node:fs/promises';
import { dirname,join,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BadRecord,hash,list,name,object,one,readJSON,unique,whole } from './values.js';
import { openCassette,MAX_CASSETTE } from './wire/cassette.js';
import { extract } from './wire/extract.js';
import { createIndex,readIndex,verifyIndex,MAX_INDEX_BYTES } from './transfer/index-page.js';
import { seriesSummary,energyLoss } from './review/series-summary.js';
import { workbench } from './review/workbench.js';
import { directions } from './wire/curve.js';
import { rewrite } from './wire/recode.js';
import { intake } from './review/intake.js';
import { readPlan,readRequest } from './review/plan.js';
import { comparison,review } from './review/measure.js';
import { checkParcel,makeParcel,MAX_PARCEL,readParcel } from './transfer/parcel.js';
import { inventory,loadFile,save } from './transfer/files.js';
import { decodeTransport,encodeTransport,MAX_STREAM_BYTES } from './transfer/transport.js';

const MAX_JSON=150*1024;
const help={
  usage:'npm run press -- <command> [arguments]',
  commands:[
    'inspect <cassette>', 'summarize <cassette> <specimen> <cycle>', 'rewrite <cassette> <auto|words|steps> <output-directory>',
    'make-index <cassette> <output-directory>', 'read-index <index> [cassette]',
    'extract <cassette> <specimen> <phase> <cycle> <new-serial> <output-directory>',
    'workbench <case> <work-sheet>', 'catalog <case>', 'review <case> <request>', 'compare <prior-case> <new-case> <request>',
    'send <cassette..> <output-directory>', 'receive <transport> <output-directory>',
    'exchange <case> <request> <archive>', 'verify <parcel> [case]', 'inventory <archive>',
  ],
};

function count(args:string[],low:number,high=low):void {
  if (args.length<low || args.length>high || args.some(v=>!v.trim())) throw new BadRecord('arguments','wrong command arguments');
}

async function document(path:string):Promise<unknown> {
  return readJSON(await loadFile(path,MAX_JSON));
}

async function caseFile(path:string) {
  const row=object(await document(path),['plan','cassettes'],'case');
  const plan=readPlan(row.plan), dir=dirname(resolve(path));
  const files=list(row.cassettes,'cassette paths',0,20).map(value=>{
    if (typeof value!=='string' || !value.trim() || value.length>250 || value.includes('\0')) {
      throw new BadRecord('file','invalid cassette path');
    }
    return resolve(dir,value);
  });
  unique(files,'file path');
  const buffers:Buffer[]=[];
  let total=0;
  for (const filename of files) {
    const bytes=await loadFile(filename,MAX_CASSETTE);
    total+=bytes.length;
    if (total>8*MAX_CASSETTE) throw new BadRecord('budget','cassettes exceed total byte budget');
    buffers.push(bytes);
  }
  return {plan,buffers};
}

async function keepOutput(dir:string,suffix:string,output:Buffer):Promise<{path:string;already:boolean}> {
  await mkdir(dir,{recursive:true});
  const path=join(dir,hash(output)+'.'+suffix);
  try {
    await writeFile(path,output,{flag:'wx',mode:0o600});
    return {path,already:false};
  } catch (error) {
    if (!error || typeof error!=='object' || !('code' in error) || error.code!=='EEXIST') throw error;
    if (!(await loadFile(path,output.length)).equals(output)) throw new BadRecord('archive','unexpected rewrite file content');
    return {path,already:true};
  }
}

export async function execute(command:string,args:string[]):Promise<{value:unknown;blocked?:boolean}> {
  switch (command) {
    case 'help':
    case '--help':
      count(args,0);
      return {value:help};
    case 'inspect': {
      count(args,1);
      const decoded=openCassette(await loadFile(args[0]!,MAX_CASSETTE));
      return {value:decoded,blocked:decoded.problems.length>0};
    }
    case 'summarize': {
      count(args,3);
      const decoded=openCassette(await loadFile(args[0]!,MAX_CASSETTE));
      const specimen=name(args[1],'specimen'),cycle=whole(Number(args[2]),'cycle',1,65535);
      const selected=decoded.frames.filter(f=>f.specimen===specimen && f.cycle===cycle);
      const loading=selected.filter(f=>f.phase==='loading'),unloading=selected.filter(f=>f.phase==='unloading');
      const loss=loading.length===1 && unloading.length===1?energyLoss(loading[0]!,unloading[0]!):null;
      return {value:{specimen,cycle,curves:selected.map(seriesSummary),loss,problems:decoded.problems},
        blocked:!selected.length||decoded.problems.length>0};
    }
    case 'rewrite': {
      count(args,3);
      const form=one(args[1],['auto','words','steps'] as const,'rewrite representation');
      const {output,...details}=rewrite(await loadFile(args[0]!,MAX_CASSETTE),form);
      return {value:{...await keepOutput(args[2]!,'pck',output),...details}};
    }
    case 'make-index': {
      count(args,2);
      const raw=await loadFile(args[0]!,MAX_CASSETTE);
      const result=createIndex(raw);
      const {path}=await keepOutput(args[1]!,'pix',result);
      return {value:{path,entries:readIndex(result).entries.length}};
    }
    case 'read-index': {
      count(args,1,2);
      const raw=await loadFile(args[0]!,MAX_INDEX_BYTES);
      return {value:args.length===1?readIndex(raw):verifyIndex(raw,await loadFile(args[1]!,MAX_CASSETTE))};
    }
    case 'extract': {
      count(args,6);
      const raw=await loadFile(args[0]!,MAX_CASSETTE);
      const {output,...details}=extract(raw,{
        specimen:name(args[1],'specimen'),phase:one(args[2],directions,'phase'),
        cycle:whole(Number(args[3]),'cycle',1,65535),
      },whole(Number(args[4]),'serial',1,0xffffffff));
      return {value:{...details,...await keepOutput(args[5]!,'pck',output)}};
    }
    case 'workbench': {
      count(args,2);
      const {plan,buffers}=await caseFile(args[0]!);
      const report=workbench(plan,intake(plan,buffers),await document(args[1]!));
      return {value:report,blocked:report.accepted!==report.count};
    }
    case 'catalog': {
      count(args,1);
      const {plan,buffers}=await caseFile(args[0]!);
      return {value:intake(plan,buffers).describe()};
    }
    case 'review': {
      count(args,2);
      const {plan,buffers}=await caseFile(args[0]!);
      const result=review(plan,intake(plan,buffers),readRequest(await document(args[1]!)));
      return {value:result,blocked:!result.accepted};
    }
    case 'compare': {
      count(args,3);
      const before=await caseFile(args[0]!);
      const after=await caseFile(args[1]!);
      const request=readRequest(await document(args[2]!));
      const a=review(before.plan,intake(before.plan,before.buffers),request);
      const b=review(after.plan,intake(after.plan,after.buffers),request);
      return {value:{before:a,after:b,change:comparison(a,b)}};
    }
    case 'send': {
      if (args.length<2 || args.some(v=>!v.trim())) throw new BadRecord('arguments','wrong command arguments');
      const dir=args.at(-1)!;
      const sources=args.slice(0,-1);
      const payloads:Buffer[]=[];
      for (const source of sources) payloads.push(await loadFile(source,MAX_CASSETTE));
      const output=encodeTransport(payloads);
      const result=decodeTransport(output);
      if (result.faults.length) throw new BadRecord('transport','freshly framed transport failed its own verification');
      return {value:{...await keepOutput(dir,'txp',output),frames:result.records.length,bytes:output.length}};
    }
    case 'receive': {
      count(args,2);
      const result=decodeTransport(await loadFile(args[0]!,MAX_STREAM_BYTES));
      const saved=[];
      for (const record of result.records) {
        const {path,already}=await keepOutput(args[1]!,'pck',record.payload);
        saved.push({sequence:record.sequence,path,already,key:hash(record.payload)});
      }
      return {value:{bytes:result.bytes,records:saved,faults:result.faults},blocked:result.faults.length>0};
    }
    case 'exchange': {
      count(args,3);
      const {plan,buffers}=await caseFile(args[0]!);
      const result=review(plan,intake(plan,buffers),readRequest(await document(args[1]!)));
      if (!result.accepted) return {value:result,blocked:true};
      const output=makeParcel(result,buffers);
      return {value:{...await save(args[2]!,output),digest:hash(output)}};
    }
    case 'verify': {
      count(args,1,2);
      const bytes=await loadFile(args[0]!,MAX_PARCEL);
      const {originals,...meta}=readParcel(bytes);
      if (args.length===2) {
        const {plan,buffers}=await caseFile(args[1]!);
        checkParcel(bytes,review(plan,intake(plan,buffers),meta.request));
      }
      return {value:{...meta,originals:originals.length,replayed:args.length===2}};
    }
    case 'inventory': {
      count(args,1);
      const result=await inventory(args[0]!);
      return {value:result,blocked:result.invalid.length>0};
    }
    default:
      throw new BadRecord('arguments','unknown press command');
  }
}

async function start():Promise<void> {
  const [mode='help',...args]=process.argv.slice(2);
  try {
    const result=await execute(mode,args);
    console.log(JSON.stringify(result.value,null,2));
    if (result.blocked) process.exitCode=3;
  } catch (error) {
    const result=error instanceof BadRecord
      ? {code:error.code,message:error.message,offset:error.offset}
      : {code:'io',message:error instanceof Error?error.message:String(error)};
    console.error(JSON.stringify(result));
    process.exitCode=2;
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await start();
