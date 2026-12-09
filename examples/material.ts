import { createCassette,type CassetteInput } from '../src/wire/cassette.js';
import { type Direction,type Point,type SeriesInput,type Form } from '../src/wire/curve.js';
import { hashBytes } from '../src/values.js';

export const lab='bench-a',campaign='mailer-trial';
export const plan={
  lab,campaign,revision:'edition-one',standard:'ref-one',
  instruments:[{id:'gauge-a',zero:0,forceBias:0},{id:'gauge-b',zero:2,forceBias:-5}],
  limits:[
    {phase:'loading',from:0,to:20,maxGap:10,tolerance:12,maxAreaDifference:150},
    {phase:'unloading',from:0,to:20,maxGap:10,tolerance:12,maxAreaDifference:150},
  ],
};
export function request(purpose:'handoff'|'diagnostic'='handoff',specimen='bag-one',cycle=1) {
  return {id:'opening-run',purpose,specimen,cycle};
}
export function series(
  specimen:string,phase:Direction,values:readonly (readonly [number,number|null])[],
  apparatus='gauge-a',form?:Form,cycle=1,
):SeriesInput {
  return {specimen,phase,apparatus,cycle,points:values.map(([distance,force]):Point=>({distance,force})),...(form?{form}:{})};
}
export function standard() {
  return [series('ref-one','loading',[[0,20],[10,50],[20,70]]),
    series('ref-one','unloading',[[20,65],[10,45],[0,15]])];
}
export function trial() {
  return [series('bag-one','loading',[[0,25],[10,52],[20,75]]),
    series('bag-one','unloading',[[20,64],[10,44],[0,16]])];
}
export function packet(frames:readonly SeriesInput[]=trial(),lot:'reference'|'specimen'='specimen',serial=10,
                       extra:Partial<CassetteInput>={}):Buffer {
  return createCassette({lab,campaign,lot,serial,frames,...extra});
}
export function seal(body:Buffer):Buffer {
  return Buffer.concat([body,hashBytes(body)]);
}
export function directory(wire:Buffer) {
  const a=wire[4]!,p=5+a, b=wire[p]!;
  const start=p+1+b+1+4;
  return {entry:start+2,contents:start+2+wire.readUInt16LE(start)*6};
}
