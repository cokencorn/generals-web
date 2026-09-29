/**
 * Reader for SAGE "chunky" files (maps, save games): a `CkMp` name table followed by
 * nested chunks `{ u32 id, u16 version, i32 size, data }`. Port of DataChunk.cpp.
 */

export type DictValue = boolean | number | string;

export class ChunkReader {
  readonly names = new Map<number, string>();
  private readonly view: DataView;
  private readonly bytes: Uint8Array;
  pos = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic = String.fromCharCode(...bytes.subarray(0, 4));
    if (magic !== 'CkMp') {
      throw new Error(`not a chunk file (magic ${JSON.stringify(magic)})`);
    }
    this.pos = 4;
    const count = this.int();
    for (let i = 0; i < count; i++) {
      const len = this.byte();
      const name = this.ascii(len);
      this.names.set(this.uint(), name);
    }
  }

  get length(): number {
    return this.bytes.length;
  }

  /** Iterates chunks between the current position and `end`, calling `visit` with the cursor at the chunk data. */
  chunks(end: number, visit: (name: string, version: number, dataEnd: number) => void): void {
    while (this.pos < end) {
      const id = this.uint();
      const version = this.view.getUint16(this.pos, true);
      this.pos += 2;
      const size = this.int();
      const dataEnd = this.pos + size;
      visit(this.names.get(id) ?? `#${id}`, version, dataEnd);
      this.pos = dataEnd;
    }
  }

  byte(): number {
    return this.bytes[this.pos++]!;
  }

  int(): number {
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  uint(): number {
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  real(): number {
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  bytesOf(len: number): Uint8Array {
    const out = this.bytes.slice(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  int16Array(count: number): Int16Array {
    const out = new Int16Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = this.view.getInt16(this.pos + i * 2, true);
    }
    this.pos += count * 2;
    return out;
  }

  asciiString(): string {
    const len = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return this.ascii(len);
  }

  unicodeString(): string {
    const len = this.view.getUint16(this.pos, true);
    this.pos += 2;
    let s = '';
    for (let i = 0; i < len; i++) {
      s += String.fromCharCode(this.view.getUint16(this.pos + i * 2, true));
    }
    this.pos += len * 2;
    return s;
  }

  /** Reads a Dict (see DataChunkInput::readDict). Keys are resolved through the name table. */
  dict(): Record<string, DictValue> {
    const count = this.view.getUint16(this.pos, true);
    this.pos += 2;
    const out: Record<string, DictValue> = {};
    for (let i = 0; i < count; i++) {
      const keyAndType = this.int();
      const key = this.names.get(keyAndType >> 8) ?? `#${keyAndType >> 8}`;
      switch (keyAndType & 0xff) {
        case 0:
          out[key] = this.byte() !== 0;
          break;
        case 1:
          out[key] = this.int();
          break;
        case 2:
          out[key] = this.real();
          break;
        case 3:
          out[key] = this.asciiString();
          break;
        case 4:
          out[key] = this.unicodeString();
          break;
        default:
          throw new Error(`bad dict type ${keyAndType & 0xff}`);
      }
    }
    return out;
  }

  private ascii(len: number): string {
    let s = '';
    for (let i = 0; i < len; i++) {
      s += String.fromCharCode(this.bytes[this.pos + i]!);
    }
    this.pos += len;
    return s;
  }
}
