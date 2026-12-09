import { canonical, hash, BadRecord } from '../values.js';
import { createCassette, openCassette, type Cassette } from './cassette.js';
import type { Form, SeriesInput } from './curve.js';

function semantic(data:Cassette):string {
  const frames=data.frames.map(({specimen,apparatus,phase,cycle,points})=>({
    specimen,apparatus,phase,cycle,points,
  }));
  return hash(canonical({lab:data.lab,campaign:data.campaign,lot:data.lot,serial:data.serial,frames}));
}

export function rewrite(bytes:Buffer,form:Form|'auto') {
  const cassette=openCassette(bytes);
  if (cassette.problems.length) throw new BadRecord('recode','cannot rewrite while a source curve is unverified');
  const frames:SeriesInput[]=cassette.frames.map(({specimen,apparatus,phase,cycle,points})=>({
    specimen,apparatus,phase,cycle,points,...(form==='auto'?{}:{form}),
  }));
  const output=createCassette({...cassette,frames});
  const after=openCassette(output);
  const semantics=semantic(cassette);
  if (after.problems.length || semantic(after)!==semantics) {
    throw new BadRecord('recode','rewritten cassette does not reproduce the source curves');
  }
  return {output,semantics,frames:after.frames.map((now,i)=>({
    ordinal:now.ordinal,before:cassette.frames[i]!.form,after:now.form,
    previous:cassette.frames[i]!.size,bytes:now.size,
  }))};
}
