import { createHash } from 'node:crypto';

export class BadRecord extends Error {
  constructor(readonly code: string, message: string, readonly offset?: number) {
    super(message);
    this.name = 'BadRecord';
  }
}

export function hash(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function hashBytes(value: Uint8Array): Buffer {
  return createHash('sha256').update(value).digest();
}

export function whole(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new BadRecord('range', `${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function name(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(value)) {
    throw new BadRecord('document', label + ' must be a short lowercase identifier');
  }
  return value;
}

export function fingerprint(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new BadRecord('document', label + ' must be a SHA-256 digest');
  }
  return value;
}

export function object(value: unknown, fields: string[], label: string): Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRecord('document', label + ' must be an object');
  }
  const raw = value as Record<string,unknown>;
  if (Object.keys(raw).length !== fields.length || fields.some(key => !Object.hasOwn(raw,key))) {
    throw new BadRecord('document', label + ' contains unknown fields or is incomplete');
  }
  return raw;
}

export function list(value: unknown, label: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw new BadRecord('document', `${label} must contain ${min} to ${max} items`);
  }
  return value;
}

export function unique(values: unknown[], label: string): void {
  if (new Set(values).size !== values.length) throw new BadRecord('conflict', 'duplicate ' + label);
}

export function canonical(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value) ||
      typeof value === 'string' || typeof value === 'boolean' || value === null) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (!value || typeof value !== 'object') throw new BadRecord('document','invalid canonical value');
  return '{'+Object.keys(value).sort().map(key => JSON.stringify(key) + ':' +
    canonical((value as Record<string,unknown>)[key])).join(',')+'}';
}

const decoder = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true});

export function utf8(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new BadRecord('text', 'invalid UTF-8');
  }
}

export function readJSON(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(utf8(bytes));
  } catch {
    throw new BadRecord('document','file is not a UTF-8 JSON document');
  }
}

export function one<T>(value: unknown, choices: readonly T[], label: string): T {
  if (!choices.includes(value as T)) throw new BadRecord('document','unknown ' + label);
  return value as T;
}

export interface Span { start:number; end:number }

export function spans(points: number[]): Span[] {
  const result: Span[] = [];
  for (const p of [...new Set(points)].sort((a,b)=>a-b)) {
    const last = result.at(-1);
    if (last && p === last.end) last.end++;
    else result.push({start:p,end:p+1});
  }
  return result;
}
