/**
 * Bakes UI data for the client:
 *   build/ui/strings.json  – display strings from data/english/generals.csf (OBJECT:, CONTROLBAR:, ...)
 *   build/ui/cameos.png    – one sprite sheet of every button/portrait image the MVP rules use
 *   build/ui/cameos.json   – { imageName: [x, y, w, h] } into the sheet
 *
 * Usage: node tools/asset-pipeline/src/build-ui.ts
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { decodeTga, type TgaImage } from './tga.ts';
import { encodePng } from './png.ts';

const ASSETS = join(homedir(), 'Documents/generals-assets');
const VFS = join(ASSETS, 'vfs');
const OUT = join(ASSETS, 'build/ui');
type Node = [string, string] | [string, string, Node[]];
const rules = JSON.parse(readFileSync(join(ASSETS, 'build/mvp-rules.json'), 'utf8')) as Record<string, Record<string, Node[]>>;
const field = (nodes: Node[] | undefined, key: string): string | undefined =>
  nodes?.findLast((n) => n.length === 2 && n[0].toLowerCase() === key.toLowerCase())?.[1];

// --- Strings ---------------------------------------------------------------------------------

function parseCsf(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let p = 24;
  const labels = data.readUInt32LE(8);
  for (let i = 0; i < labels && p < data.length; i++) {
    p += 4; // ' LBL'
    const pairs = data.readUInt32LE(p);
    const len = data.readUInt32LE(p + 4);
    const label = data.toString('latin1', p + 8, p + 8 + len);
    p += 8 + len;
    for (let k = 0; k < pairs; k++) {
      const wide = data.toString('latin1', p, p + 4) === 'WRTS';
      const chars = data.readUInt32LE(p + 4);
      p += 8;
      let text = '';
      for (let c = 0; c < chars; c++) {
        text += String.fromCharCode(~data.readUInt16LE(p + c * 2) & 0xffff);
      }
      p += chars * 2;
      if (wide) {
        p += 4 + data.readUInt32LE(p);
      }
      if (k === 0) {
        out[label.toUpperCase()] = text;
      }
    }
  }
  return out;
}

const allStrings = parseCsf(readFileSync(join(VFS, 'data/english/generals.csf')));
const strings = Object.fromEntries(
  Object.entries(allStrings).filter(([k]) => /^(OBJECT|CONTROLBAR|UPGRADE|INI|GUI|TOOLTIP):/.test(k)),
);

// --- Cameos ----------------------------------------------------------------------------------

const imageNames = new Set<string>();
for (const b of Object.values(rules.CommandButton ?? {})) {
  const img = field(b, 'ButtonImage');
  if (img) imageNames.add(img);
}
for (const o of Object.values(rules.Object ?? {})) {
  for (const key of ['ButtonImage', 'SelectPortrait']) {
    const img = field(o, key);
    if (img) imageNames.add(img);
  }
}

const textureCache = new Map<string, TgaImage | null>();
function loadTexture(name: string): TgaImage | null {
  const lower = name.toLowerCase();
  if (!textureCache.has(lower)) {
    const candidates = ['data/english/art/textures', 'art/textures'].map((d) => join(VFS, d, lower));
    const path = candidates.find((c) => existsSync(c));
    let img: TgaImage | null = null;
    if (path && lower.endsWith('.tga')) {
      try {
        img = decodeTga(readFileSync(path));
      } catch {
        img = null;
      }
    }
    textureCache.set(lower, img);
  }
  return textureCache.get(lower)!;
}

const crops: Array<{ name: string; img: TgaImage; left: number; top: number; w: number; h: number }> = [];
for (const name of [...imageNames].sort()) {
  const mapped = rules.MappedImage?.[name];
  const texture = field(mapped, 'Texture');
  const coords = field(mapped, 'Coords');
  if (!texture || !coords) continue;
  const img = loadTexture(texture);
  const num = (k: string): number => Number(new RegExp(`${k}:\\s*(\\d+)`).exec(coords)?.[1] ?? 0);
  if (!img) continue;
  const left = num('Left');
  const top = num('Top');
  const w = Math.min(num('Right') - left, img.width - left);
  const h = Math.min(num('Bottom') - top, img.height - top);
  if (w > 0 && h > 0) crops.push({ name, img, left, top, w, h });
}

// Shelf packing at native size (cameos are ~60×48, portraits ~120×96), tallest first.
const sheetW = 2048;
crops.sort((a, b) => b.h - a.h || a.name.localeCompare(b.name));
const index: Record<string, [number, number, number, number]> = {};
let px = 0;
let py = 0;
let shelf = 0;
for (const c of crops) {
  if (px + c.w > sheetW) {
    px = 0;
    py += shelf + 1;
    shelf = 0;
  }
  index[c.name] = [px, py, c.w, c.h];
  px += c.w + 1;
  shelf = Math.max(shelf, c.h);
}
const sheetH = Math.max(1, py + shelf);
const sheet = new Uint8Array(sheetW * sheetH * 4);
for (const c of crops) {
  const [ox, oy] = index[c.name]!;
  for (let y = 0; y < c.h; y++) {
    // Coords are measured from the image top; bottom-origin TGAs store rows reversed.
    const fileRow = c.img.topOrigin ? c.top + y : c.img.height - 1 - (c.top + y);
    const src = (fileRow * c.img.width + c.left) * 4;
    sheet.set(c.img.rgba.subarray(src, src + c.w * 4), ((oy + y) * sheetW + ox) * 4);
  }
}

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'strings.json'), JSON.stringify(strings));
const cameosPng = encodePng(sheetW, sheetH, sheet);
writeFileSync(join(OUT, 'cameos.png'), cameosPng);
// `version` (content hash) goes on the image URL so a rebuilt atlas can never pair with a cached old one.
const version = createHash('sha1').update(cameosPng).digest('hex').slice(0, 12);
writeFileSync(join(OUT, 'cameos.json'), JSON.stringify({ width: sheetW, height: sheetH, version, images: index }));
console.log(`${Object.keys(strings).length} strings, ${crops.length}/${imageNames.size} cameos → ${OUT}`);
