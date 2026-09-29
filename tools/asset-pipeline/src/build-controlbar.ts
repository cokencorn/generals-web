/**
 * Bakes the original in-game control bar for the client:
 *   build/ui/controlbar.png  – atlas of every image the three side schemes and ControlBar.wnd use
 *   build/ui/controlbar.json – { layout: window rects (800×600 space), schemes: per side, images: atlas rects }
 *
 * Sources: Window/ControlBar.wnd (layout), Data/INI/ControlBarScheme.ini (per-side skin) and the
 * MappedImage INIs (image → texture rectangle).
 *
 * Usage: node tools/asset-pipeline/src/build-controlbar.ts
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { decodeTga, type TgaImage } from './tga.ts';
import { encodePng } from './png.ts';

const ASSETS = join(homedir(), 'Documents/generals-assets');
const VFS = join(ASSETS, 'vfs');
const OUT = join(ASSETS, 'build/ui');
const SCHEMES: Record<string, string> = { America: 'America8x6', China: 'China8x6', GLA: 'GLA8x6' };

// --- Textures ----------------------------------------------------------------------------------

const TEXTURE_DIRS = ['data/english/art/textures', 'art/textures'].map((d) => join(VFS, d));
const texturePath = (name: string): string | undefined => TEXTURE_DIRS.map((d) => join(d, name.toLowerCase())).find((p) => existsSync(p));
const textures = new Map<string, TgaImage | null>();
function texture(name: string): TgaImage | null {
  const key = name.toLowerCase();
  if (!textures.has(key)) {
    const path = texturePath(key);
    let img: TgaImage | null = null;
    try {
      img = path && key.endsWith('.tga') ? decodeTga(readFileSync(path)) : null;
    } catch {
      img = null;
    }
    textures.set(key, img);
  }
  return textures.get(key)!;
}

// --- Mapped images -----------------------------------------------------------------------------

interface Mapped {
  texture: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** All MappedImage definitions; an entry whose texture actually exists wins over one that doesn't. */
function loadMappedImages(): Map<string, Mapped> {
  const out = new Map<string, Mapped>();
  const root = join(VFS, 'data/ini/mappedimages');
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ini'));
  for (const file of files) {
    const text = readFileSync(join(root, file), 'latin1');
    for (const m of text.matchAll(/^MappedImage\s+(\S+)([\s\S]*?)^End/gim)) {
      const body = m[2]!.replace(/;.*$/gm, '');
      const tex = /Texture\s*=\s*(\S+)/i.exec(body)?.[1];
      const coords = /Coords\s*=\s*(.*)/i.exec(body)?.[1] ?? '';
      const num = (k: string): number => Number(new RegExp(`${k}:\\s*(-?\\d+)`, 'i').exec(coords)?.[1] ?? 0);
      if (!tex) continue;
      const entry = { texture: tex, left: num('Left'), top: num('Top'), right: num('Right'), bottom: num('Bottom') };
      const current = out.get(m[1]!);
      if (!current || (!texturePath(current.texture) && texturePath(tex))) {
        out.set(m[1]!, entry);
      }
    }
  }
  return out;
}

// --- Control bar schemes -----------------------------------------------------------------------

interface Scheme {
  values: Record<string, string>;
  parts: Array<{ x: number; y: number; w: number; h: number; image: string; layer: number }>;
}

function loadSchemes(): Record<string, Scheme> {
  const text = readFileSync(join(VFS, 'data/ini/controlbarscheme.ini'), 'latin1').replace(/;.*$/gm, '');
  const out: Record<string, Scheme> = {};
  for (const [side, name] of Object.entries(SCHEMES)) {
    const m = new RegExp(`^ControlBarScheme\\s+${name}\\s*$([\\s\\S]*?)^End\\s*$`, 'im').exec(text);
    if (!m) continue;
    const scheme: Scheme = { values: {}, parts: [] };
    let body = m[1]!;
    for (const part of body.matchAll(/^\s*ImagePart\s*$([\s\S]*?)^\s*End\s*$/gim)) {
      const p = part[1]!;
      const xy = (k: string): [number, number] => {
        const r = new RegExp(`${k}\\s+X:(-?\\d+)\\s+Y:(-?\\d+)`, 'i').exec(p);
        return [Number(r?.[1] ?? 0), Number(r?.[2] ?? 0)];
      };
      const [x, y] = xy('Position');
      const [w, h] = xy('Size');
      scheme.parts.push({ x, y, w, h, image: /ImageName\s+(\S+)/i.exec(p)?.[1] ?? '', layer: Number(/Layer\s+(\d+)/i.exec(p)?.[1] ?? 0) });
    }
    body = body.replace(/^\s*ImagePart\s*$[\s\S]*?^\s*End\s*$/gim, '');
    for (const line of body.split('\n')) {
      const t = line.trim().split(/\s+/);
      if (t.length >= 2 && t[0]) {
        scheme.values[t[0]] = t.slice(1).join(' ');
      }
    }
    out[side] = scheme;
  }
  return out;
}

// --- Window layout -----------------------------------------------------------------------------

interface WindowInfo {
  rect: [number, number, number, number];
  type: string;
  image: string | undefined;
}

function loadLayout(): Record<string, WindowInfo> {
  const text = readFileSync(join(VFS, 'window/controlbar.wnd'), 'latin1');
  const out: Record<string, WindowInfo> = {};
  for (const block of text.split(/^\s*WINDOW\s*$/m).slice(1)) {
    const name = /NAME\s*=\s*"ControlBar\.wnd:([^"]*)"/.exec(block)?.[1];
    const rect = /UPPERLEFT:\s*(\d+)\s+(\d+),\s*BOTTOMRIGHT:\s*(\d+)\s+(\d+)/.exec(block);
    if (!name || !rect) continue;
    const image = /ENABLEDDRAWDATA\s*=\s*IMAGE:\s*(\S+?),/.exec(block)?.[1];
    out[name] = {
      rect: [Number(rect[1]), Number(rect[2]), Number(rect[3]), Number(rect[4])],
      type: /WINDOWTYPE\s*=\s*(\w+)/.exec(block)?.[1] ?? '',
      image: image && image !== 'NoImage' ? image : undefined,
    };
  }
  return out;
}

// --- Bake --------------------------------------------------------------------------------------

const mapped = loadMappedImages();
const schemes = loadSchemes();
const layout = loadLayout();

const wanted = new Set<string>();
for (const s of Object.values(schemes)) {
  for (const v of Object.values(s.values)) {
    if (mapped.has(v)) wanted.add(v);
  }
  for (const p of s.parts) wanted.add(p.image);
}
for (const w of Object.values(layout)) {
  if (w.image) wanted.add(w.image);
}
// Drawable::drawVeterancy chevrons and drawAmmo / drawContained pips, drawn by the health bar.
for (const extra of ['SCVETER1', 'SCVETER2', 'SCVETER3', 'SCPAmmoFull', 'SCPAmmoEmpty', 'SCPPipFull', 'SCPPipEmpty']) wanted.add(extra);

const crops: Array<{ name: string; img: TgaImage; m: Mapped; w: number; h: number }> = [];
for (const name of [...wanted].sort()) {
  const m = mapped.get(name);
  const img = m ? texture(m.texture) : null;
  if (!m || !img) {
    console.warn(`missing image ${name}${m ? ` (${m.texture})` : ''}`);
    continue;
  }
  const w = Math.min(m.right - m.left + 1, img.width - m.left);
  const h = Math.min(m.bottom - m.top + 1, img.height - m.top);
  if (w > 0 && h > 0) crops.push({ name, img, m, w, h });
}

// Shelf packing, tallest first.
const SHEET_W = 1024;
crops.sort((a, b) => b.h - a.h || b.w - a.w);
const placed: Array<{ c: (typeof crops)[number]; x: number; y: number }> = [];
let x = 0;
let y = 0;
let shelf = 0;
for (const c of crops) {
  if (x + c.w > SHEET_W) {
    x = 0;
    y += shelf + 1;
    shelf = 0;
  }
  placed.push({ c, x, y });
  x += c.w + 1;
  shelf = Math.max(shelf, c.h);
}
const sheetH = y + shelf;
const sheet = new Uint8Array(SHEET_W * sheetH * 4);
const images: Record<string, [number, number, number, number]> = {};
for (const { c, x: ox, y: oy } of placed) {
  for (let row = 0; row < c.h; row++) {
    const fileRow = c.img.topOrigin ? c.m.top + row : c.img.height - 1 - (c.m.top + row);
    const src = (fileRow * c.img.width + c.m.left) * 4;
    sheet.set(c.img.rgba.subarray(src, src + c.w * 4), ((oy + row) * SHEET_W + ox) * 4);
  }
  images[c.name] = [ox, oy, c.w, c.h];
}

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'controlbar.png'), encodePng(SHEET_W, sheetH, sheet));
const version = createHash('sha1').update(readFileSync(join(OUT, 'controlbar.png'))).digest('hex').slice(0, 12);
writeFileSync(join(OUT, 'controlbar.json'), JSON.stringify({ width: SHEET_W, height: sheetH, version, images, schemes, layout }));
console.log(`${crops.length}/${wanted.size} images, ${Object.keys(layout).length} windows, ${SHEET_W}×${sheetH} → ${OUT}`);
