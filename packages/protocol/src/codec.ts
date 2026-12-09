/**
 * Binary encoding of the lockstep hot path (commands, turns, hashes).
 *
 * Numbers are LEB128 varints (ZigZag for signed values), world coordinates are quantised to
 * 1/16 unit and angles to 1/4096 rad. The server never decodes commands: it stamps the
 * sender's slot on the bytes it received and relays them, and every client — the sender
 * included — decodes the same bytes, so quantisation cannot desync the simulation.
 *
 * An empty turn is 2–4 bytes, a typical move order ~10 bytes plus ~1–2 per selected unit.
 */
import type { Command, TurnCommands } from './index.ts';

/** First byte of every binary frame. */
export const Bin = {
  /** client → server: one command. */
  Cmd: 1,
  /** client → server: state hash at a frame. */
  Hash: 2,
  /** server → client: turn n with its commands. */
  Turn: 3,
  /** server → client (rejoin): all turns before upTo; only non-empty ones are listed. */
  History: 4,
  /** server → client: ping for round-trip measurement (echoed as Pong). */
  Ping: 5,
  /** client → server: echo of a Ping. */
  Pong: 6,
} as const;

const COORD = 16;
const ANGLE = 4096;

type Kind = 'ids' | 'int' | 'coord' | 'angle' | 'str' | 'bool';
type Field = readonly [key: string, kind: Kind, optional?: boolean];

/**
 * Field layout per command type (the order is the wire order). Optional fields and booleans
 * are flagged in a presence bitmask written after the type byte.
 */
const SCHEMA: Record<Command['t'], readonly Field[]> = {
  move: [['ids', 'ids'], ['x', 'coord'], ['y', 'coord'], ['attackMove', 'bool', true]],
  attack: [['ids', 'ids'], ['target', 'int']],
  stop: [['ids', 'ids']],
  build: [['id', 'int'], ['template', 'str'], ['x', 'coord'], ['y', 'coord'], ['angle', 'angle']],
  construct: [['ids', 'ids'], ['target', 'int']],
  train: [['id', 'int'], ['template', 'str']],
  upgrade: [['id', 'int'], ['upgrade', 'str']],
  cancel: [['id', 'int'], ['index', 'int']],
  gather: [['ids', 'ids'], ['target', 'int']],
  enter: [['ids', 'ids'], ['target', 'int']],
  evacuate: [['id', 'int']],
  hackInternet: [['ids', 'ids']],
  overcharge: [['id', 'int']],
  switchWeapon: [['ids', 'ids'], ['slot', 'int']],
  carBomb: [['ids', 'ids'], ['target', 'int']],
  infiltrate: [['ids', 'ids'], ['target', 'int']],
  fireWeapon: [['ids', 'ids'], ['slot', 'int'], ['x', 'coord', true], ['y', 'coord', true], ['target', 'int', true]],
  power: [['id', 'int'], ['power', 'str'], ['x', 'coord'], ['y', 'coord'], ['target', 'int'], ['option', 'int', true]],
  science: [['science', 'str']],
  repair: [['ids', 'ids'], ['target', 'int']],
  rally: [['id', 'int'], ['x', 'coord'], ['y', 'coord']],
  sell: [['id', 'int']],
  selfDestruct: [['transfer', 'bool', true]],
  // Append new commands: existing command type bytes must stay stable for replay.
  guard: [['ids', 'ids'], ['x', 'coord'], ['y', 'coord'], ['mode', 'str']],
  combatDrop: [['ids', 'ids'], ['x', 'coord'], ['y', 'coord'], ['target', 'int', true]],
  waypoint: [['ids', 'ids'], ['x', 'coord'], ['y', 'coord']],
  powerConstruct: [['id', 'int'], ['power', 'str'], ['x', 'coord'], ['y', 'coord'], ['angle', 'angle']],
  formation: [['ids', 'ids']],
};
const TYPES = Object.keys(SCHEMA) as Array<Command['t']>;
const TYPE_INDEX = new Map(TYPES.map((t, i) => [t, i]));

/** Growable byte buffer with varint writers. */
export class ByteWriter {
  private buf = new Uint8Array(64);
  length = 0;

  private room(n: number): void {
    if (this.length + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.length + n));
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }

  u8(v: number): void {
    this.room(1);
    this.buf[this.length++] = v & 0xff;
  }

  /** Unsigned LEB128 (up to 2^53). */
  uv(v: number): void {
    let n = Math.max(0, Math.floor(v));
    while (n >= 0x80) {
      this.u8((n % 0x80) | 0x80);
      n = Math.floor(n / 0x80);
    }
    this.u8(n);
  }

  /** ZigZag signed varint. */
  sv(v: number): void {
    const n = Math.round(v);
    this.uv(n >= 0 ? n * 2 : -n * 2 - 1);
  }

  u32(v: number): void {
    this.room(4);
    new DataView(this.buf.buffer).setUint32(this.length, v >>> 0, true);
    this.length += 4;
  }

  bytes(b: Uint8Array): void {
    this.room(b.length);
    this.buf.set(b, this.length);
    this.length += b.length;
  }

  str(s: string): void {
    const b = new TextEncoder().encode(s);
    this.uv(b.length);
    this.bytes(b);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

export class ByteReader {
  readonly buf: Uint8Array;
  private readonly view: DataView;
  pos: number;

  constructor(buf: Uint8Array, pos = 0) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.pos = pos;
  }

  get done(): boolean {
    return this.pos >= this.buf.length;
  }

  u8(): number {
    if (this.pos >= this.buf.length) throw new RangeError('truncated message');
    return this.buf[this.pos++]!;
  }

  uv(): number {
    let n = 0;
    let mul = 1;
    for (let i = 0; i < 8; i++) {
      const b = this.u8();
      n += (b & 0x7f) * mul;
      if (b < 0x80) return n;
      mul *= 0x80;
    }
    throw new RangeError('varint too long');
  }

  sv(): number {
    const n = this.uv();
    return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
  }

  u32(): number {
    if (this.pos + 4 > this.buf.length) throw new RangeError('truncated message');
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  bytes(n: number): Uint8Array {
    if (this.pos + n > this.buf.length) throw new RangeError('truncated message');
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }

  str(): string {
    return new TextDecoder().decode(this.bytes(this.uv()));
  }
}

/** Command → bytes (without a frame type). */
export function encodeCommand(cmd: Command): Uint8Array {
  const w = new ByteWriter();
  const fields = SCHEMA[cmd.t];
  w.u8(TYPE_INDEX.get(cmd.t)!);
  const rec = cmd as unknown as Record<string, unknown>;
  let mask = 0;
  let bit = 0;
  for (const [key, kind, optional] of fields) {
    if (!optional && kind !== 'bool') continue;
    const v = rec[key];
    if (kind === 'bool' ? v === true : v !== undefined && v !== null) mask |= 1 << bit;
    bit++;
  }
  if (bit) w.u8(mask);
  bit = 0;
  for (const [key, kind, optional] of fields) {
    const flagged = optional || kind === 'bool';
    const present = !flagged || (mask & (1 << bit++)) !== 0;
    if (!present || kind === 'bool') continue;
    const v = rec[key];
    switch (kind) {
      case 'ids': {
        const ids = (v as number[] | undefined) ?? [];
        w.uv(ids.length);
        // Selection order matters (formations): delta-encode without sorting.
        let prev = 0;
        for (const id of ids) {
          w.sv(id - prev);
          prev = id;
        }
        break;
      }
      case 'int':
        w.sv(Number(v) || 0);
        break;
      case 'coord':
        w.sv((Number(v) || 0) * COORD);
        break;
      case 'angle':
        w.sv((Number(v) || 0) * ANGLE);
        break;
      case 'str':
        w.str(String(v ?? ''));
        break;
    }
  }
  return w.finish();
}

/** Bytes → command. Throws on malformed input. */
export function decodeCommand(r: ByteReader): Command {
  const t = TYPES[r.u8()];
  if (!t) throw new RangeError('unknown command');
  const fields = SCHEMA[t];
  const flagged = fields.filter(([, kind, optional]) => optional || kind === 'bool').length;
  const mask = flagged ? r.u8() : 0;
  const out: Record<string, unknown> = { t };
  let bit = 0;
  for (const [key, kind, optional] of fields) {
    const isFlagged = optional || kind === 'bool';
    const present = !isFlagged || (mask & (1 << bit++)) !== 0;
    if (kind === 'bool') {
      if (present) out[key] = true;
      continue;
    }
    if (!present) continue;
    switch (kind) {
      case 'ids': {
        const n = r.uv();
        if (n > 4096) throw new RangeError('too many ids');
        const ids: number[] = [];
        let prev = 0;
        for (let i = 0; i < n; i++) {
          prev += r.sv();
          ids.push(prev);
        }
        out[key] = ids;
        break;
      }
      case 'int':
        out[key] = r.sv();
        break;
      case 'coord':
        out[key] = r.sv() / COORD;
        break;
      case 'angle':
        out[key] = r.sv() / ANGLE;
        break;
      case 'str':
        out[key] = r.str();
        break;
    }
  }
  return out as unknown as Command;
}

/** A command frame as the server stores it: the sender's slot and the raw command bytes. */
export interface RawCommand {
  slot: number;
  bytes: Uint8Array;
}

function writeCommands(w: ByteWriter, cmds: readonly RawCommand[]): void {
  w.uv(cmds.length);
  for (const c of cmds) {
    w.u8(c.slot);
    w.uv(c.bytes.length);
    w.bytes(c.bytes);
  }
}

function readCommands(r: ByteReader): TurnCommands {
  const n = r.uv();
  const out: TurnCommands = [];
  for (let i = 0; i < n; i++) {
    const slot = r.u8();
    const len = r.uv();
    const body = new ByteReader(r.bytes(len));
    out.push({ slot, cmd: decodeCommand(body) });
  }
  return out;
}

export function encodeCmdFrame(cmd: Command): Uint8Array {
  const body = encodeCommand(cmd);
  const out = new Uint8Array(body.length + 1);
  out[0] = Bin.Cmd;
  out.set(body, 1);
  return out;
}

export function encodeHashFrame(frame: number, hash: number): Uint8Array {
  const w = new ByteWriter();
  w.u8(Bin.Hash);
  w.uv(frame);
  w.u32(hash);
  return w.finish();
}

export function encodeTurnFrame(n: number, cmds: readonly RawCommand[]): Uint8Array {
  const w = new ByteWriter();
  w.u8(Bin.Turn);
  w.uv(n);
  writeCommands(w, cmds);
  return w.finish();
}

export function encodeHistoryFrame(upTo: number, turns: ReadonlyArray<{ n: number; cmds: readonly RawCommand[] }>): Uint8Array {
  const w = new ByteWriter();
  w.u8(Bin.History);
  w.uv(upTo);
  w.uv(turns.length);
  for (const t of turns) {
    w.uv(t.n);
    writeCommands(w, t.cmds);
  }
  return w.finish();
}

export function encodePingFrame(type: typeof Bin.Ping | typeof Bin.Pong, stamp: number): Uint8Array {
  const w = new ByteWriter();
  w.u8(type);
  w.uv(stamp);
  return w.finish();
}

/** Server-bound or client-bound binary frames, decoded. */
export type BinaryFrame =
  | { t: 'turn'; n: number; cmds: TurnCommands }
  | { t: 'history'; upTo: number; turns: Array<{ n: number; cmds: TurnCommands }> }
  | { t: 'ping'; stamp: number }
  | { t: 'pong'; stamp: number }
  | { t: 'hash'; frame: number; hash: number };

/** Decodes a client-bound frame (turn, history, ping). */
export function decodeClientFrame(buf: Uint8Array): BinaryFrame {
  const r = new ByteReader(buf);
  switch (r.u8()) {
    case Bin.Turn:
      return { t: 'turn', n: r.uv(), cmds: readCommands(r) };
    case Bin.History: {
      const upTo = r.uv();
      const count = r.uv();
      const turns: Array<{ n: number; cmds: TurnCommands }> = [];
      for (let i = 0; i < count; i++) turns.push({ n: r.uv(), cmds: readCommands(r) });
      return { t: 'history', upTo, turns };
    }
    case Bin.Ping:
      return { t: 'ping', stamp: r.uv() };
    default:
      throw new RangeError('unexpected frame');
  }
}
