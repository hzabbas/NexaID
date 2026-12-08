/**
 * Minimal protobuf wire helpers for the handful of Bale messages NexaID uses.
 *
 * This is deliberately not a schema engine: each Bale request/response in `baleApi.ts` reads and
 * writes its own fields, so only the wire types actually needed are implemented. 64-bit values
 * are handled as bigint/decimal strings end to end, because Bale ids exceed JavaScript's safe
 * integer range.
 */

const WIRE = { VARINT: 0, I64: 1, LEN: 2, I32: 5 } as const;
const MAX_VARINT_BYTES = 10;

export class ProtoWriter {
  private readonly parts: Buffer[] = [];

  private varint(value: bigint): void {
    let n = BigInt.asUintN(64, value);
    const out: number[] = [];
    while (n > 0x7fn) {
      out.push(Number(n & 0x7fn) | 0x80);
      n >>= 7n;
    }
    out.push(Number(n));
    this.parts.push(Buffer.from(out));
  }

  private tag(field: number, wire: number): void {
    this.varint(BigInt((field << 3) | wire));
  }

  int(field: number, value: number | string | bigint | undefined | null): this {
    if (value === undefined || value === null) return this;
    this.tag(field, WIRE.VARINT);
    this.varint(BigInt(value));
    return this;
  }

  bool(field: number, value: boolean | undefined | null): this {
    if (value === undefined || value === null) return this;
    this.tag(field, WIRE.VARINT);
    this.varint(value ? 1n : 0n);
    return this;
  }

  string(field: number, value: string | undefined | null): this {
    if (value === undefined || value === null || value === '') return this;
    const bytes = Buffer.from(value, 'utf8');
    this.tag(field, WIRE.LEN);
    this.varint(BigInt(bytes.length));
    this.parts.push(bytes);
    return this;
  }

  bytes(field: number, value: Buffer | undefined | null): this {
    if (value === undefined || value === null) return this;
    this.tag(field, WIRE.LEN);
    this.varint(BigInt(value.length));
    this.parts.push(value);
    return this;
  }

  message(field: number, value: ProtoWriter | Buffer | undefined | null): this {
    if (value === undefined || value === null) return this;
    const bytes = Buffer.isBuffer(value) ? value : value.finish();
    this.tag(field, WIRE.LEN);
    this.varint(BigInt(bytes.length));
    this.parts.push(bytes);
    return this;
  }

  finish(): Buffer {
    return Buffer.concat(this.parts);
  }
}

export interface ProtoField {
  no: number;
  wire: number;
  value: bigint | Buffer;
}

function readVarint(buf: Buffer, start: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  let pos = start;
  for (let count = 0; count < MAX_VARINT_BYTES; count += 1) {
    if (pos >= buf.length) throw new Error('Bale protobuf: truncated varint');
    const byte = buf[pos];
    pos += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, pos];
    shift += 7n;
  }
  throw new Error('Bale protobuf: varint too long');
}

/** Parses one protobuf message into its raw fields. Unknown fields are simply kept. */
export function parseFields(buf: Buffer): ProtoField[] {
  const fields: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    let key: bigint;
    [key, pos] = readVarint(buf, pos);
    const no = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (no <= 0) throw new Error('Bale protobuf: invalid field number');

    if (wire === WIRE.VARINT) {
      let value: bigint;
      [value, pos] = readVarint(buf, pos);
      fields.push({ no, wire, value });
    } else if (wire === WIRE.I64) {
      if (pos + 8 > buf.length) throw new Error('Bale protobuf: truncated fixed64');
      fields.push({ no, wire, value: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wire === WIRE.I32) {
      if (pos + 4 > buf.length) throw new Error('Bale protobuf: truncated fixed32');
      fields.push({ no, wire, value: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else if (wire === WIRE.LEN) {
      let length: bigint;
      [length, pos] = readVarint(buf, pos);
      const size = Number(length);
      if (!Number.isSafeInteger(size) || pos + size > buf.length) {
        throw new Error('Bale protobuf: truncated length-delimited field');
      }
      fields.push({ no, wire, value: buf.subarray(pos, pos + size) });
      pos += size;
    } else {
      throw new Error(`Bale protobuf: unsupported wire type ${wire}`);
    }
  }
  return fields;
}

export class ProtoReader {
  private readonly fields: ProtoField[];

  constructor(buf: Buffer) {
    this.fields = parseFields(buf);
  }

  private first(no: number): ProtoField | undefined {
    return this.fields.find((field) => field.no === no);
  }

  private all(no: number): ProtoField[] {
    return this.fields.filter((field) => field.no === no);
  }

  /** A varint as a decimal string (exact for uint64/int64). */
  int(no: number): string | undefined {
    const field = this.first(no);
    return field && typeof field.value === 'bigint' ? field.value.toString() : undefined;
  }

  /** A varint as a JS number; only for small values such as enums. */
  number(no: number): number | undefined {
    const value = this.int(no);
    return value === undefined ? undefined : Number(value);
  }

  bool(no: number): boolean | undefined {
    const value = this.int(no);
    return value === undefined ? undefined : value !== '0';
  }

  string(no: number): string | undefined {
    const field = this.first(no);
    return field && Buffer.isBuffer(field.value) ? field.value.toString('utf8') : undefined;
  }

  bytes(no: number): Buffer | undefined {
    const field = this.first(no);
    return field && Buffer.isBuffer(field.value) ? field.value : undefined;
  }

  message(no: number): ProtoReader | undefined {
    const bytes = this.bytes(no);
    return bytes ? new ProtoReader(bytes) : undefined;
  }

  messages(no: number): ProtoReader[] {
    return this.all(no)
      .filter((field) => Buffer.isBuffer(field.value))
      .map((field) => new ProtoReader(field.value as Buffer));
  }
}

/**
 * Bale sometimes wraps human-readable strings in a `StringValue` message ({ field 1: string })
 * and sometimes sends them plain. This returns the plain form for both.
 */
export function readText(reader: ProtoReader, no: number): string | undefined {
  const raw = reader.bytes(no);
  if (!raw) return undefined;

  // StringValue is exactly field 1 (tag 0x0a), one length-delimited payload covering the rest.
  if (raw.length >= 2 && raw[0] === 0x0a) {
    let length = 0;
    let shift = 0;
    let pos = 1;
    let complete = false;
    while (pos < raw.length && shift <= 28) {
      const byte = raw[pos];
      pos += 1;
      length |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        complete = true;
        break;
      }
      shift += 7;
    }
    if (complete && pos + length === raw.length) {
      return raw.subarray(pos).toString('utf8');
    }
  }

  return raw.toString('utf8');
}
