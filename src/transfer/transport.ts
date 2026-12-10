import { BadRecord, hashBytes } from '../values.js';
import { MAX_CASSETTE, openCassette, type Cassette } from '../wire/cassette.js';

// DLE-style byte stuffing. FLAG separates frames on the wire; any FLAG or ESC
// appearing inside the authenticated frame is escaped, so payload bytes that
// equal the separator can never split a frame.
export const FLAG=0x7e;
export const ESC=0x7d;
const ESC_FLAG=0x5e;
const ESC_ESC=0x5d;

const MAGIC=Buffer.from('TXP1');
const VERSION=1;
export const HEADER=4+1+4+4; // marker, version, sequence, payload length
const DIGEST=32;
const MIN_FRAME=HEADER+DIGEST;

// A transport record carries one existing cassette unchanged, so its payload
// may never exceed the largest accepted incoming cassette.
export const MAX_PAYLOAD=MAX_CASSETTE;
// Every authenticated byte can at worst double after escaping.
export const MAX_FRAME_BYTES=(HEADER+MAX_PAYLOAD+DIGEST)*2;
export const MAX_FRAMES=256;
export const MAX_STREAM_BYTES=MAX_FRAMES*MAX_FRAME_BYTES;

export interface TransportFault {
  code:string;
  message:string;
  // Wire byte range affected by the fault, half-open [start,end).
  start:number;
  end:number;
  // Best-effort precise wire position; equals start for whole-frame faults.
  offset:number;
}

export interface TransportRecord {
  sequence:number;
  start:number;
  end:number;
  payload:Buffer;
  cassette:Cassette;
  frameDigest:string;
}

export interface TransportResult {
  bytes:number;
  records:TransportRecord[];
  faults:TransportFault[];
}

function u32(value:number):Buffer {
  const bytes=Buffer.allocUnsafe(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function authenticated(sequence:number,payload:Buffer):Buffer {
  const head=Buffer.concat([MAGIC,Buffer.of(VERSION),u32(sequence),u32(payload.length)]);
  const body=Buffer.concat([head,payload]);
  return Buffer.concat([body,hashBytes(body)]);
}

function stuff(frame:Buffer):Buffer {
  const out=Buffer.allocUnsafe(frame.length*2);
  let at=0;
  for (const byte of frame) {
    if (byte===FLAG) { out[at++]=ESC; out[at++]=ESC_FLAG; }
    else if (byte===ESC) { out[at++]=ESC; out[at++]=ESC_ESC; }
    else out[at++]=byte;
  }
  return out.subarray(0,at);
}

export function frameTransport(payload:Buffer,sequence:number):Buffer {
  if (!Buffer.isBuffer(payload) || payload.length<1 || payload.length>MAX_PAYLOAD) {
    throw new BadRecord('budget','transport payload must contain one cassette within the cassette byte bound');
  }
  if (!Number.isSafeInteger(sequence) || sequence<0 || sequence>0xffffffff) {
    throw new BadRecord('range','transport sequence must be an unsigned 32-bit integer');
  }
  return Buffer.concat([Buffer.of(FLAG),stuff(authenticated(sequence,payload)),Buffer.of(FLAG)]);
}

export function encodeTransport(payloads:readonly Buffer[]):Buffer {
  if (payloads.length<1 || payloads.length>MAX_FRAMES) {
    throw new BadRecord('budget','a transport stream must carry 1 to '+MAX_FRAMES+' records');
  }
  const frames:Buffer[]=[];
  payloads.forEach((payload,sequence)=>{
    // Only authenticated existing cassettes may enter the transport stream.
    openCassette(payload);
    frames.push(frameTransport(payload,sequence));
  });
  return Buffer.concat(frames);
}

/**
 * Streaming transport reader. Feed arbitrary chunk sizes: the escape state
 * machine makes reassembly independent of how the transport device segmented
 * the stream. All waiting data is bounded by the exported byte constants.
 */
export class TransportReceiver {
  readonly records:TransportRecord[]=[];
  readonly faults:TransportFault[]=[];
  private total=0;
  private completed=0;
  private inFrame=false;
  private escaped=false;
  private frameStart=0;
  private escapeError=-1;
  private raw=Buffer.allocUnsafe(64);
  private size=0;

  constructor(private readonly streamLimit:number=MAX_STREAM_BYTES) {
    if (!Number.isSafeInteger(streamLimit) || streamLimit<MIN_FRAME) {
      throw new BadRecord('budget','transport stream limit is below a single frame');
    }
  }

  push(chunk:Buffer):void {
    if (!Buffer.isBuffer(chunk)) throw new BadRecord('document','transport chunk must be a buffer');
    if (this.total+chunk.length>this.streamLimit) {
      throw new BadRecord('budget','transport stream exceeds the total byte limit',this.total);
    }
    for (let i=0;i<chunk.length;i++) {
      const byte=chunk[i]!;
      const position=this.total+i;
      if (!this.inFrame) {
        if (byte===FLAG) this.open(position);
        continue;
      }
      if (this.escaped) {
        this.escaped=false;
        if (byte===ESC_FLAG) { this.emit(FLAG,position); continue; }
        if (byte===ESC_ESC) { this.emit(ESC,position); continue; }
        // A dangling escape marker followed by anything else poisons the frame.
        if (this.escapeError<0) this.escapeError=position-1;
        this.emit(byte,position);
        continue;
      }
      if (byte===ESC) { this.escaped=true; continue; }
      if (byte===FLAG) { this.close(position+1); continue; }
      this.emit(byte,position);
    }
    this.total+=chunk.length;
  }

  finish():TransportResult {
    if (this.inFrame) {
      const code=this.escaped||this.escapeError>=0?'frame-escape':'frame-truncated';
      const offset=this.escaped?this.total-1:this.escapeError>=0?this.escapeError:this.frameStart;
      this.faults.push({code,message:code==='frame-escape'
        ?'transport frame ends on an incomplete escape sequence'
        :'transport frame is missing its closing separator',
        start:this.frameStart,end:this.total,offset});
      this.inFrame=false;
      this.escaped=false;
      this.size=0;
    }
    return {bytes:this.total,records:this.records,faults:this.faults};
  }

  private open(position:number):void {
    this.inFrame=true;
    this.escaped=false;
    this.escapeError=-1;
    this.frameStart=position;
    this.size=0;
    if (this.raw.length<64) this.raw=Buffer.allocUnsafe(64);
  }

  private emit(byte:number,position:number):void {
    if (this.size===this.raw.length) {
      const grown=Buffer.allocUnsafe(Math.min(this.raw.length*2,MAX_FRAME_BYTES+1));
      this.raw.copy(grown);
      this.raw=grown;
    }
    this.raw[this.size++]=byte;
    if (this.size>MAX_FRAME_BYTES) {
      throw new BadRecord('budget','transport frame exceeds the waiting byte limit',position);
    }
  }

  private close(end:number):void {
    const start=this.frameStart;
    const raw=this.raw.subarray(0,this.size);
    this.inFrame=false;
    this.escaped=false;
    this.size=0;
    // Consecutive delimiters are idle line separators, not empty frames.
    if (!raw.length) return;
    const sequence=this.completed++;
    if (this.completed>MAX_FRAMES) {
      throw new BadRecord('budget','transport stream carries more than the frame limit',end);
    }
    const fail=(code:string,message:string,offset=start):void=>{
      this.faults.push({code,message,start,end,offset});
    };
    if (this.escapeError>=0) {
      fail('frame-escape','transport frame contains an invalid escape sequence',this.escapeError);
      return;
    }
    if (raw.length<MIN_FRAME) {
      fail('frame-short','transport frame is shorter than its header and digest');
      return;
    }
    if (!raw.subarray(0,4).equals(MAGIC)) {
      fail('frame-marker','unknown transport frame marker');
      return;
    }
    if (raw[4]!==VERSION) {
      fail('frame-version','unsupported transport frame version',start+4);
      return;
    }
    const claimed=raw.readUInt32BE(5);
    if (claimed!==sequence) {
      fail('frame-sequence','transport frames must arrive in consecutive sequence',start+5);
      return;
    }
    const length=raw.readUInt32BE(9);
    if (length<1 || length>MAX_PAYLOAD || raw.length!==HEADER+length+DIGEST) {
      fail('frame-length','transport frame declares a payload outside its byte bounds',start+9);
      return;
    }
    const body=raw.subarray(0,HEADER+length);
    if (!hashBytes(body).equals(raw.subarray(HEADER+length))) {
      fail('frame-digest','transport frame digest mismatch');
      return;
    }
    const payload=Buffer.from(raw.subarray(HEADER,HEADER+length));
    let cassette:Cassette;
    try {
      cassette=openCassette(payload);
    } catch (error) {
      if (!(error instanceof BadRecord)) throw error;
      fail('frame-payload','transport payload is not a readable cassette: '+error.message,
        start+HEADER+(error.offset??0));
      return;
    }
    this.records.push({sequence,start,end,payload,cassette,
      frameDigest:hashBytes(raw).toString('hex')});
  }
}

export function decodeTransport(bytes:Buffer):TransportResult {
  const receiver=new TransportReceiver();
  receiver.push(bytes);
  return receiver.finish();
}
