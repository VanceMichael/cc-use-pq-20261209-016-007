import { BadRecord, name, utf8, whole } from '../values.js';

export class Cursor {
  private at = 0;

  constructor(private readonly source: Buffer, readonly start = 0) {}

  get offset(): number {
    return this.at+this.start;
  }

  get remaining(): number {
    return this.source.length-this.at;
  }

  problem(code:string, message:string):never {
    throw new BadRecord(code,message,this.offset);
  }

  take(size:number):Buffer {
    if (!Number.isSafeInteger(size) || size<0 || size>this.remaining) {
      this.problem('truncated','field crosses the authenticated byte boundary');
    }
    const from=this.at;
    this.at+=size;
    return this.source.subarray(from,this.at);
  }

  u8():number {
    return this.take(1)[0]!;
  }

  i8():number {
    return this.take(1).readInt8();
  }

  u16():number {
    return this.take(2).readUInt16LE();
  }

  i16():number {
    return this.take(2).readInt16LE();
  }

  u32():number {
    return this.take(4).readUInt32LE();
  }

  text(label:string):string {
    const size=this.u8();
    if (size<1 || size>32) this.problem('identifier','invalid '+label+' byte length');
    try {
      return name(utf8(this.take(size)),label);
    } catch {
      return this.problem('identifier','invalid '+label+' bytes');
    }
  }

  end(label:string):void {
    if (this.remaining) this.problem('extra','unexpected trailing bytes in '+label);
  }
}

export class Builder {
  private readonly parts:Buffer[]=[];
  private _size=0;

  get size():number {
    return this._size;
  }

  write(bytes:Buffer):void {
    this.parts.push(bytes);
    this._size+=bytes.length;
  }

  u8(value:number):void {
    const bytes=Buffer.allocUnsafe(1);
    bytes.writeUInt8(whole(value,'unsigned byte',0,255));
    this.write(bytes);
  }

  i8(value:number):void {
    const bytes=Buffer.allocUnsafe(1);
    bytes.writeInt8(whole(value,'signed byte',-128,127));
    this.write(bytes);
  }

  u16(value:number):void {
    const bytes=Buffer.allocUnsafe(2);
    bytes.writeUInt16LE(whole(value,'unsigned word',0,65535));
    this.write(bytes);
  }

  i16(value:number):void {
    const bytes=Buffer.allocUnsafe(2);
    bytes.writeInt16LE(whole(value,'signed word',-32768,32767));
    this.write(bytes);
  }

  u32(value:number):void {
    const bytes=Buffer.allocUnsafe(4);
    bytes.writeUInt32LE(whole(value,'unsigned integer',0,0xffffffff));
    this.write(bytes);
  }

  text(value:string,label:string):void {
    const bytes=Buffer.from(name(value,label));
    this.u8(bytes.length);
    this.write(bytes);
  }

  finish():Buffer {
    return Buffer.concat(this.parts,this._size);
  }
}
