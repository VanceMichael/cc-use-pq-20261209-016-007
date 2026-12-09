import { BadRecord, canonical, hash } from '../values.js';
import { openCassette, MAX_CASSETTE, type Cassette, type Located, type Lot } from '../wire/cassette.js';
import type { Direction } from '../wire/curve.js';
import type { Plan } from './plan.js';

export interface Source {
  cassette:string;
  content:string;
  serial:number;
  ordinal:number;
  offset:number;
  size:number;
}
export interface Resolved {
  frame:Located;
  source:Source;
}
export type Selection={kind:'absent'|'conflicting'}|{kind:'found'; record:Resolved};
interface Item { packet:Cassette; record:Located }

function identity(frame:Located):string {
  return hash(canonical({
    specimen:frame.specimen,apparatus:frame.apparatus,phase:frame.phase,cycle:frame.cycle,points:frame.points,
  }));
}

export class Intake {
  private readonly selected = new Map<string,Item[]>();
  private readonly packets: Cassette[]=[];
  private readonly issues: {cassette:string;code:string;offset:number|null;ordinal:number|null}[]=[];
  readonly identity:string;

  constructor(readonly lab:string,readonly campaign:string,inputs:readonly Buffer[]) {
    if (inputs.length>20) throw new BadRecord('budget','too many cassettes');
    let total=0;
    const blobs=inputs.map(buf=>{
      total+=buf.length;
      if (total>8*MAX_CASSETTE) throw new BadRecord('budget','cassettes exceed total byte budget');
      return {buf,key:hash(buf)};
    }).sort((a,b)=>a.key.localeCompare(b.key));
    const seen=new Set<string>();
    const serials=new Map<number,string>();
    for (const {buf,key} of blobs) {
      if (seen.has(key)) continue;
      seen.add(key);
      let packet:Cassette;
      try {
        packet=openCassette(buf);
      } catch (error) {
        if (!(error instanceof BadRecord)) throw error;
        this.issues.push({cassette:key,code:error.code,offset:error.offset??null,ordinal:null});
        continue;
      }
      if (packet.lab!==lab || packet.campaign!==campaign) {
        this.issues.push({cassette:key,code:'foreign',offset:null,ordinal:null});
        continue;
      }
      const previous=serials.get(packet.serial);
      if (previous) throw new BadRecord('serial-conflict','two different cassettes claim serial '+packet.serial);
      serials.set(packet.serial,packet.key);
      this.packets.push(packet);
      for (const p of packet.problems) {
        this.issues.push({cassette:key,code:p.code,offset:p.offset,ordinal:p.ordinal});
      }
      for (const record of packet.frames) {
        const id=Intake.key(packet.lot,record.specimen,record.cycle,record.phase);
        const found=this.selected.get(id)??[];
        found.push({packet,record});
        this.selected.set(id,found);
      }
    }
    this.identity=hash(canonical({lab,campaign,inputs:[...seen]}));
  }

  private static key(lot:Lot,specimen:string,cycle:number,phase:Direction):string {
    return [lot,specimen,String(cycle),phase].join('/');
  }

  get(lot:Lot,specimen:string,cycle:number,phase:Direction):Selection {
    const entries=this.selected.get(Intake.key(lot,specimen,cycle,phase));
    if (!entries?.length) return {kind:'absent'};
    if (new Set(entries.map(x=>identity(x.record))).size!==1) return {kind:'conflicting'};
    const first=entries.reduce((a,b)=>a.packet.serial<b.packet.serial ||
      (a.packet.serial===b.packet.serial && a.record.ordinal<b.record.ordinal)?a:b);
    return {kind:'found',record:{frame:first.record,source:{
      content:first.record.content,cassette:first.packet.key,serial:first.packet.serial,
      ordinal:first.record.ordinal,offset:first.record.offset,size:first.record.size,
    }}};
  }

  describe() {
    return {lab:this.lab,campaign:this.campaign,identity:this.identity,issues:[...this.issues],
      packets:this.packets.map(x=>({serial:x.serial,lot:x.lot,key:x.key,frames:x.frames.length}))
        .sort((a,b)=>a.serial-b.serial)};
  }
}

export function intake(plan:Plan,inputs:readonly Buffer[]):Intake {
  return new Intake(plan.lab,plan.campaign,inputs);
}
