/**
 * Converts the original animated cursors (Data/Cursors/*.ani, RIFF "ACON") into a sprite sheet:
 *   build/ui/cursors.png  – every frame of every cursor
 *   build/ui/cursors.json – { name: { w, h, hotX, hotY, frames: [[x, y]], seq: [frame], rates: [ms] } }
 * and the MouseCursor table from Data/INI/Mouse.ini (cursor name → file, 8-direction scroll).
 *
 * Usage: node tools/asset-pipeline/src/build-cursors.ts
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { encodePng } from './png.ts';

const VFS = join(homedir(), 'Documents/generals-assets/vfs');
const OUT = join(homedir(), 'Documents/generals-assets/build/ui');

interface Frame {
  w: number;
  h: number;
  hotX: number;
  hotY: number;
  rgba: Uint8Array;
}

/** One CUR/ICO image (first directory entry): BMP DIB with AND mask, or embedded PNG (skipped). */
function decodeCur(buf: Buffer): Frame | undefined {
  const count = buf.readUInt16LE(4);
  if (count < 1) return undefined;
  const hotX = buf.readUInt16LE(6 + 4);
  const hotY = buf.readUInt16LE(6 + 6);
  const offset = buf.readUInt32LE(6 + 12);
  const dib = buf.subarray(offset);
  if (dib.readUInt32LE(0) !== 40) return undefined;
  const w = dib.readInt32LE(4);
  const h = dib.readInt32LE(8) / 2;
  const bpp = dib.readUInt16LE(14);
  const colors = dib.readUInt32LE(32) || (bpp <= 8 ? 1 << bpp : 0);
  const palette = dib.subarray(40, 40 + colors * 4);
  let p = 40 + colors * 4;
  const xorStride = Math.ceil((w * bpp) / 32) * 4;
  const andStride = Math.ceil(w / 32) * 4;
  const xor = dib.subarray(p, p + xorStride * h);
  p += xorStride * h;
  const and = dib.subarray(p, p + andStride * h);
  const rgba = new Uint8Array(w * h * 4);
  let anyAlpha = false;
  for (let y = 0; y < h; y++) {
    const row = h - 1 - y; // bottom-up
    for (let x = 0; x < w; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 255;
      const base = row * xorStride;
      if (bpp === 32) {
        b = xor[base + x * 4]!;
        g = xor[base + x * 4 + 1]!;
        r = xor[base + x * 4 + 2]!;
        a = xor[base + x * 4 + 3]!;
        if (a) anyAlpha = true;
      } else if (bpp === 24) {
        b = xor[base + x * 3]!;
        g = xor[base + x * 3 + 1]!;
        r = xor[base + x * 3 + 2]!;
      } else {
        const bit = x * bpp;
        const byte = xor[base + (bit >> 3)]!;
        const index = (byte >> (8 - bpp - (bit & 7))) & ((1 << bpp) - 1);
        b = palette[index * 4]!;
        g = palette[index * 4 + 1]!;
        r = palette[index * 4 + 2]!;
      }
      const masked = (and[row * andStride + (x >> 3)]! >> (7 - (x & 7))) & 1;
      if (bpp !== 32 && masked) a = 0;
      const o = (y * w + x) * 4;
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = a;
    }
  }
  // 32-bit cursors without an alpha channel fall back to the AND mask.
  if (bpp === 32 && !anyAlpha) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const masked = (and[(h - 1 - y) * andStride + (x >> 3)]! >> (7 - (x & 7))) & 1;
        rgba[(y * w + x) * 4 + 3] = masked ? 0 : 255;
      }
    }
  }
  return { w, h, hotX, hotY, rgba };
}

/** RIFF ACON: anih header, optional rate/seq tables, LIST fram of icon chunks. */
function decodeAni(buf: Buffer): { frames: Frame[]; seq: number[]; rates: number[] } {
  const frames: Frame[] = [];
  let seq: number[] = [];
  let rates: number[] = [];
  let defaultRate = 10;
  let steps = 0;
  const walk = (start: number, end: number): void => {
    let p = start;
    while (p + 8 <= end) {
      const id = buf.toString('latin1', p, p + 4);
      const size = buf.readUInt32LE(p + 4);
      const body = p + 8;
      if (id === 'LIST') {
        walk(body + 4, body + size);
      } else if (id === 'anih') {
        steps = buf.readUInt32LE(body + 8);
        defaultRate = buf.readUInt32LE(body + 28) || 10;
      } else if (id === 'rate') {
        rates = Array.from({ length: size / 4 }, (_, i) => buf.readUInt32LE(body + i * 4));
      } else if (id === 'seq ') {
        seq = Array.from({ length: size / 4 }, (_, i) => buf.readUInt32LE(body + i * 4));
      } else if (id === 'icon') {
        const f = decodeCur(buf.subarray(body, body + size));
        if (f) frames.push(f);
      }
      p = body + size + (size & 1);
    }
  };
  walk(12, buf.length);
  const n = steps || seq.length || frames.length;
  if (!seq.length) seq = Array.from({ length: n }, (_, i) => i % Math.max(1, frames.length));
  // Rates are in jiffies (1/60 s).
  const ms = seq.map((_, i) => Math.round(((rates[i] ?? defaultRate) * 1000) / 60));
  return { frames, seq, rates: ms };
}

// --- MouseCursor table ------------------------------------------------------------------------

const table: Record<string, { texture: string; directions: number }> = {};
const ini = readFileSync(join(VFS, 'data/ini/mouse.ini'), 'latin1').replace(/;.*$/gm, '');
for (const m of ini.matchAll(/^MouseCursor\s+(\S+)([\s\S]*?)^End/gim)) {
  const texture = /Texture\s*=\s*(\S+)/i.exec(m[2]!)?.[1];
  if (texture) table[m[1]!] = { texture: texture.toLowerCase(), directions: Number(/Directions\s*=\s*(\d+)/i.exec(m[2]!)?.[1] ?? 1) };
}

// --- Sheet -------------------------------------------------------------------------------------

const dir = join(VFS, 'data/cursors');
const cursors: Array<{ name: string; ani: ReturnType<typeof decodeAni> }> = [];
for (const file of readdirSync(dir).filter((f) => f.endsWith('.ani')).sort()) {
  const ani = decodeAni(readFileSync(join(dir, file)));
  if (ani.frames.length) cursors.push({ name: file.replace(/\.ani$/, ''), ani });
}
const SHEET_W = 1024;
let x = 0;
let y = 0;
let rowH = 0;
const placed: Array<{ f: Frame; x: number; y: number }> = [];
const index: Record<string, { w: number; h: number; hotX: number; hotY: number; frames: Array<[number, number]>; seq: number[]; rates: number[] }> = {};
for (const c of cursors) {
  const first = c.ani.frames[0]!;
  const entry = { w: first.w, h: first.h, hotX: first.hotX, hotY: first.hotY, frames: [] as Array<[number, number]>, seq: c.ani.seq, rates: c.ani.rates };
  for (const f of c.ani.frames) {
    if (x + f.w > SHEET_W) {
      x = 0;
      y += rowH;
      rowH = 0;
    }
    placed.push({ f, x, y });
    entry.frames.push([x, y]);
    x += f.w;
    rowH = Math.max(rowH, f.h);
  }
  index[c.name] = entry;
}
const sheetH = y + rowH;
const sheet = new Uint8Array(SHEET_W * sheetH * 4);
for (const { f, x: ox, y: oy } of placed) {
  for (let row = 0; row < f.h; row++) {
    sheet.set(f.rgba.subarray(row * f.w * 4, (row + 1) * f.w * 4), ((oy + row) * SHEET_W + ox) * 4);
  }
}
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'cursors.png'), encodePng(SHEET_W, sheetH, sheet));
writeFileSync(join(OUT, 'cursors.json'), JSON.stringify({ table, cursors: index }));
console.log(`${cursors.length} cursors, ${placed.length} frames, ${Object.keys(table).length} MouseCursor entries → ${OUT}`);
