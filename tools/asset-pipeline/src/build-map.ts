/**
 * Bakes a multiplayer map into client/sim-ready files:
 *   build/maps/<slug>/map.json   – dimensions, heights, per-cell tile/blend data, lighting, objects
 *   build/maps/<slug>/tiles.bin  – terrain tile texture array: numBitmapTiles × 64×64 RGBA
 *
 * Tile numbering mirrors WorldHeightMap::readTiles: each texture class TGA is cut into
 * `width × width` 64px tiles, indexed left→right then in FILE row order, starting at
 * the class's `firstTile`. Tiles are written top-down (row 0 = top of the tile image).
 *
 * Usage: node tools/asset-pipeline/src/build-map.ts ["tournament desert"]
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { parseMap } from './map.ts';
import { writeMapIndex } from './build-map-index.ts';
import { decodeTga } from './tga.ts';
import { loadRules } from './rules.ts';
import { field } from './ini.ts';
import { parseW3D } from '../../../packages/client/src/w3d/parse.ts';
import type { Quat, Vec3, W3DFile } from '../../../packages/client/src/w3d/types.ts';

const TILE = 64;
const mapName = process.argv[2] ?? 'tournament desert';
const ASSETS = join(homedir(), 'Documents/generals-assets');
const VFS = join(ASSETS, 'vfs');
const slug = mapName.replace(/\s+/g, '-');
const outDir = join(ASSETS, 'build/maps', slug);

const map = parseMap(readFileSync(join(VFS, 'maps', mapName, `${mapName}.map`)));
const rules = loadRules(join(VFS, 'data/ini'));
const terrainTypes = rules.get('Terrain')!;

const tiles = new Uint8Array(map.numBitmapTiles * TILE * TILE * 4);
for (const cls of map.textureClasses) {
  const terrain = terrainTypes.get(cls.name);
  const textureName = terrain && field(terrain.entry, 'Texture');
  const path = textureName && join(VFS, 'art/terrain', textureName.toLowerCase());
  if (!path || !existsSync(path)) {
    console.warn(`missing terrain texture for ${cls.name} (${textureName})`);
    continue;
  }
  const img = decodeTga(readFileSync(path));
  const perRow = cls.width;
  for (let t = 0; t < perRow * perRow && t < cls.numTiles; t++) {
    const tileCol = t % perRow;
    const tileRow = Math.floor(t / perRow);
    const dst = (cls.firstTile + t) * TILE * TILE * 4;
    for (let y = 0; y < TILE; y++) {
      // The engine maps FILE row 0 of a tile to the tile's high-world-Y edge, so store it as
      // the last row: output row r sits at v = r / 64, with v growing along world +Y.
      const fileRow = tileRow * TILE + y;
      const outRow = TILE - 1 - y;
      const src = (fileRow * img.width + tileCol * TILE) * 4;
      tiles.set(img.rgba.subarray(src, src + TILE * 4), dst + outRow * TILE * 4);
    }
  }
}

const toBase64 = (a: ArrayBufferView): string => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');

/** Objects the game cares about; decorative ambient sound emitters and road nodes are dropped. */
const objects = map.objects
  .filter((o) => !o.name.startsWith('Amb_'))
  .map((o) => ({ name: o.name, x: o.x, y: o.y, z: o.z, angle: o.angle, flags: o.flags, props: o.props }));

// ---------------------------------------------------------------------------------------
// Bridges (W3DBridgeBuffer::loadBridges / W3DBridge::load)
// ---------------------------------------------------------------------------------------

/** A bridge model's section extents in model space (after the sub-object transforms). */
interface BridgeGeometry {
  leftMinX: number;
  leftMaxX: number;
  spanMinX: number;
  spanMaxX: number;
  rightMinX: number;
  rightMaxX: number;
  minY: number;
  maxY: number;
  sectional: boolean;
}

function rotate(q: Quat, v: Vec3): [number, number, number] {
  const [x, y, z, w] = q;
  const [vx, vy, vz] = v;
  // v' = q v q^-1
  const ix = w * vx + y * vz - z * vy;
  const iy = w * vy + z * vx - x * vz;
  const iz = w * vz + x * vy - y * vx;
  const iw = -x * vx - y * vy - z * vz;
  return [ix * w + iw * -x + iy * -z - iz * -y, iy * w + iw * -y + iz * -x - ix * -z, iz * w + iw * -z + ix * -y - iy * -x];
}

/** World transform of a pivot as a function (parents applied). */
function pivotTransform(file: W3DFile, hierarchyName: string, index: number): (v: Vec3) => [number, number, number] {
  const h = file.hierarchies.find((x) => x.name.toLowerCase() === hierarchyName.toLowerCase()) ?? file.hierarchies[0];
  const chain: number[] = [];
  for (let i = index; h && i >= 0 && i < h.pivots.length; i = h.pivots[i]!.parent) chain.push(i);
  return (v) => {
    let p: [number, number, number] = [v[0], v[1], v[2]];
    for (const i of chain) {
      const pv = h!.pivots[i]!;
      p = rotate(pv.rotation, p);
      p = [p[0] + pv.translation[0], p[1] + pv.translation[1], p[2] + pv.translation[2]];
    }
    return p;
  };
}

const w3dCache = new Map<string, W3DFile | null>();
function loadW3D(name: string): W3DFile | null {
  const key = name.toLowerCase();
  if (!w3dCache.has(key)) {
    const path = join(VFS, 'art/w3d', `${key}.w3d`);
    let file: W3DFile | null = null;
    try {
      file = existsSync(path) ? parseW3D(new Uint8Array(readFileSync(path)).buffer) : null;
    } catch {
      file = null;
    }
    w3dCache.set(key, file);
  }
  return w3dCache.get(key)!;
}

function bridgeGeometry(model: string): BridgeGeometry | undefined {
  const file = loadW3D(model);
  if (!file) return undefined;
  const hlod = file.hlods[0];
  const extents = (suffix: string): { minX: number; maxX: number; minY: number; maxY: number } | undefined => {
    const full = `${model}.${suffix}`.toLowerCase();
    const sub = hlod?.lods.flat().find((o) => o.name.toLowerCase().startsWith(full));
    const mesh = file.meshes.find((m) => m.fullName.toLowerCase() === (sub?.name ?? full).toLowerCase());
    if (!mesh) return undefined;
    const xf = sub && hlod ? pivotTransform(file, hlod.hierarchyName, sub.boneIndex) : (v: Vec3) => [v[0], v[1], v[2]] as [number, number, number];
    const e = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
    for (let i = 0; i < mesh.vertexCount; i++) {
      const [x, y] = xf([mesh.vertices[i * 3]!, mesh.vertices[i * 3 + 1]!, mesh.vertices[i * 3 + 2]!]);
      e.minX = Math.min(e.minX, x);
      e.maxX = Math.max(e.maxX, x);
      e.minY = Math.min(e.minY, y);
      e.maxY = Math.max(e.maxY, y);
    }
    return e;
  };
  const left = extents('BRIDGE_LEFT');
  if (!left) return undefined;
  const span = extents('BRIDGE_SPAN');
  const right = extents('BRIDGE_RIGHT');
  const g: BridgeGeometry = {
    leftMinX: left.minX,
    leftMaxX: left.maxX,
    spanMinX: span?.minX ?? left.maxX,
    spanMaxX: span?.maxX ?? left.maxX,
    rightMinX: right?.minX ?? left.maxX,
    rightMaxX: right?.maxX ?? left.maxX,
    // All sections are assumed to be as wide as the left end (W3DBridge::load).
    minY: left.minY,
    maxY: left.maxY,
    sectional: span !== undefined && right !== undefined,
  };
  const length = Math.max(1, g.rightMaxX - g.leftMinX);
  if (g.sectional && (g.leftMaxX > g.spanMinX + 0.05 * length || g.rightMinX < g.spanMaxX - 0.05 * length)) g.sectional = false;
  return g;
}

const bridgeDefs = rules.get('Bridge');
const bridges: Array<Record<string, unknown>> = [];
for (let i = 0; i < map.objects.length; i++) {
  const a = map.objects[i]!;
  // FLAG_BRIDGE_POINT1 followed by its FLAG_BRIDGE_POINT2.
  if (!(a.flags & 0x10)) continue;
  const b = map.objects[i + 1];
  if (!b || !(b.flags & 0x20)) continue;
  i++;
  const def = bridgeDefs?.get(a.name);
  if (!def) {
    console.warn(`unknown bridge ${a.name}`);
    continue;
  }
  const model = field(def.entry, 'BridgeModelName') ?? '';
  const geometry = bridgeGeometry(model);
  if (!geometry) {
    console.warn(`bridge model ${model} (${a.name}) has no BRIDGE_LEFT section`);
    continue;
  }
  bridges.push({
    template: a.name,
    from: { x: a.x, y: a.y },
    to: { x: b.x, y: b.y },
    scale: Number(field(def.entry, 'BridgeScale') ?? 1),
    model,
    texture: field(def.entry, 'Texture') ?? '',
    ...geometry,
  });
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'tiles.bin'), tiles);
writeFileSync(
  join(outDir, 'map.json'),
  JSON.stringify({
    name: mapName,
    width: map.width,
    height: map.height,
    border: map.border,
    boundaries: map.boundaries,
    numTiles: map.numBitmapTiles,
    heights: toBase64(map.heights),
    tiles: toBase64(map.tiles),
    blends: toBase64(map.blends),
    extraBlends: toBase64(map.extraBlends),
    cliffs: toBase64(map.cliffs),
    blendedTiles: map.blendedTiles,
    timeOfDay: map.timeOfDay,
    /** WorldInfo "weather" (WorldHeightMap::ParseWorldDictDataChunk): 0 normal, 1 snowy. */
    weather: Number(map.worldInfo['weather'] ?? 0),
    lighting: map.lighting[map.timeOfDay - 1] ?? map.lighting[0],
    objects,
    water: map.water,
    waypointLinks: map.waypointLinks,
    bridges,
  }),
);
console.log(`${slug}: ${map.width}×${map.height}, ${map.numBitmapTiles} tiles, ${objects.length} objects, ${bridges.length} bridges → ${outDir}`);
writeMapIndex(join(ASSETS, 'build/maps'));
