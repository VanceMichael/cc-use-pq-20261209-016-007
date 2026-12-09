import { constants } from 'node:fs';
import { link,lstat,mkdir,mkdtemp,open,readdir,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BadRecord,hash } from '../values.js';
import { MAX_PARCEL,readParcel } from './parcel.js';

function errorCode(error:unknown):string {
  return error && typeof error==='object' && 'code' in error ? String(error.code):'';
}

export async function loadFile(path:string,limit:number):Promise<Buffer> {
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=await file.stat();
    if (!stat.isFile()) throw new BadRecord('file','expected a regular input file');
    if (stat.size>limit) throw new BadRecord('budget','file is above its byte limit');
    const contents=Buffer.allocUnsafe(stat.size);
    let size=0;
    while (size<contents.length) {
      const {bytesRead}=await file.read(contents,size,contents.length-size,size);
      if (!bytesRead) throw new BadRecord('file','input changed length during reading');
      size+=bytesRead;
    }
    const extra=await file.read(Buffer.alloc(1),0,1,size);
    const final=await file.stat();
    if (extra.bytesRead || final.size!==stat.size || final.mtimeMs!==stat.mtimeMs || final.ctimeMs!==stat.ctimeMs) {
      throw new BadRecord('file','input changed during reading');
    }
    return contents;
  } finally { await file.close(); }
}

async function flush(dir:string):Promise<void> {
  const handle=await open(dir,constants.O_RDONLY|constants.O_DIRECTORY);
  try { await handle.sync(); }
  finally { await handle.close(); }
}

export async function save(dir:string,bytes:Buffer):Promise<{path:string;already:boolean}> {
  const proof=readParcel(bytes);
  await mkdir(dir,{recursive:true,mode:0o700});
  if (!(await lstat(dir)).isDirectory()) throw new BadRecord('file','archive must be a real directory');
  const path=join(dir,proof.digest+'.pxp');
  const temp=await mkdtemp(join(dir,'.pending-'));
  const draft=join(temp,'parcel');
  try {
    const out=await open(draft,'wx',0o600);
    try {
      await out.writeFile(bytes);
      await out.sync();
    } finally { await out.close(); }
    try { await link(draft,path); }
    catch (error) {
      if (errorCode(error)!=='EEXIST') throw error;
      if (!(await loadFile(path,bytes.length)).equals(bytes)) {
        throw new BadRecord('archive','library already carries a different file at this identity');
      }
      return {path,already:true};
    }
    await flush(dir);
    return {path,already:false};
  } finally { await rm(temp,{recursive:true,force:true}); }
}

export async function inventory(dir:string) {
  const valid:string[]=[], invalid:{file:string;reason:string}[]=[];
  let pending=0;
  if (!(await lstat(dir)).isDirectory()) throw new BadRecord('file','archive must be a real directory');
  for (const entry of (await readdir(dir)).sort()) {
    if (entry.startsWith('.pending-')) {
      pending++;
      continue;
    }
    if (!/^[0-9a-f]{64}\.pxp$/.test(entry)) continue;
    try {
      const bytes=await loadFile(join(dir,entry),MAX_PARCEL);
      readParcel(bytes);
      if (entry!==hash(bytes)+'.pxp') throw new BadRecord('archive','parcel does not match file identity');
      valid.push(entry);
    } catch (error) {
      invalid.push({file:entry,reason:error instanceof Error?error.message:String(error)});
    }
  }
  return {valid,invalid,pending};
}
