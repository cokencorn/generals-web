/**
 * Parser for SAGE `.map` files: the chunks a multiplayer game needs (terrain heights,
 * tile/blend layout, lighting, world info and placed objects). Script, trigger and
 * build-list chunks are skipped — multiplayer-only rewrite.
 * Ported from WorldHeightMap::Parse*DataChunk.
 */
import { ChunkReader, type DictValue } from './datachunk.ts';
import { decompressEar } from './refpack.ts';

export interface BlendedTile {
  /** Tile index (same encoding as `tiles`) drawn over the base tile. */
  blendNdx: number;
  horiz: number;
  vert: number;
  rightDiagonal: number;
  leftDiagonal: number;
  inverted: number;
  longDiagonal: number;
  customBlendEdgeClass: number;
}

export interface TextureClass {
  firstTile: number;
  numTiles: number;
  width: number;
  name: string;
}

export interface MapObject {
  x: number;
  y: number;
  z: number;
  angle: number;
  flags: number;
  name: string;
  props: Record<string, DictValue>;
}

export interface Light {
  ambient: [number, number, number];
  diffuse: [number, number, number];
  direction: [number, number, number];
}

export interface ParsedMap {
  width: number;
  height: number;
  border: number;
  boundaries: Array<{ x: number; y: number }>;
  /** Raw height samples (0..255), row-major, `width * height`. World z = h * MAP_HEIGHT_SCALE. */
  heights: Uint8Array;
  /** Per-cell tile index: `>> 2` = source tile, `& 3` = quadrant. */
  tiles: Int16Array;
  /** Per-cell index into `blendedTiles` (0 = none). */
  blends: Int16Array;
  extraBlends: Int16Array;
  cliffInfo: Int16Array;
  /** Per-cell cliff flag (1 = impassable cliff), unpacked from the chunk's bit rows. */
  cliffs: Uint8Array;
  numBitmapTiles: number;
  blendedTiles: BlendedTile[];
  textureClasses: TextureClass[];
  timeOfDay: number;
  /** Lighting per time of day (1..4 → index 0..3): terrain lights and object lights. */
  lighting: Array<{ terrain: Light[]; objects: Light[] }>;
  worldInfo: Record<string, DictValue>;
  objects: MapObject[];
  /** Water polygons (PolygonTriggers flagged as water); points in world units, z = water height. */
  water: Array<{ name: string; river: boolean; points: Array<{ x: number; y: number; z: number }> }>;
  /** Waypoint links `[fromId, toId]` in file order (TerrainLogic::parseWaypointData). */
  waypointLinks: Array<[number, number]>;
}

const K_HEIGHT_MAP_VERSION_3 = 3;
const K_HEIGHT_MAP_VERSION_4 = 4;
const K_BLEND_TILE_VERSION_3 = 3;
const K_BLEND_TILE_VERSION_4 = 4;
const K_BLEND_TILE_VERSION_5 = 5;
const K_BLEND_TILE_VERSION_6 = 6;
const K_BLEND_TILE_VERSION_7 = 7;
const K_LIGHTING_VERSION_2 = 2;
const K_LIGHTING_VERSION_3 = 3;
const K_OBJECTS_VERSION_2 = 2;
const FLAG_VAL = 0x7ada0000;

/** Parses a (possibly EAR-compressed) `.map` file. */
export function parseMap(file: Uint8Array): ParsedMap {
  const r = new ChunkReader(decompressEar(file));
  const map: ParsedMap = {
    width: 0,
    height: 0,
    border: 0,
    boundaries: [],
    heights: new Uint8Array(),
    tiles: new Int16Array(),
    blends: new Int16Array(),
    extraBlends: new Int16Array(),
    cliffInfo: new Int16Array(),
    cliffs: new Uint8Array(),
    numBitmapTiles: 0,
    blendedTiles: [],
    textureClasses: [],
    timeOfDay: 1,
    lighting: [],
    worldInfo: {},
    objects: [],
    water: [],
    waypointLinks: [],
  };

  r.chunks(r.length, (name, version, end) => {
    switch (name) {
      case 'HeightMapData':
        readHeights(r, version, map);
        break;
      case 'BlendTileData':
        readBlendTiles(r, version, map);
        break;
      case 'WorldInfo':
        map.worldInfo = r.dict();
        break;
      case 'GlobalLighting':
        readLighting(r, version, end, map);
        break;
      case 'PolygonTriggers':
        readPolygonTriggers(r, version, map);
        break;
      case 'WaypointsList':
        readWaypointLinks(r, map);
        break;
      case 'ObjectsList':
        r.chunks(end, (child, childVersion) => {
          if (child === 'Object') {
            map.objects.push(readObject(r, childVersion));
          }
        });
        break;
    }
  });
  return map;
}

function readHeights(r: ChunkReader, version: number, map: ParsedMap): void {
  map.width = r.int();
  map.height = r.int();
  map.border = version >= K_HEIGHT_MAP_VERSION_3 ? r.int() : 0;
  if (version >= K_HEIGHT_MAP_VERSION_4) {
    const count = r.int();
    for (let i = 0; i < count; i++) {
      map.boundaries.push({ x: r.int(), y: r.int() });
    }
  } else {
    map.boundaries.push({ x: map.width - 2 * map.border, y: map.height - 2 * map.border });
  }
  const size = r.int();
  if (size !== map.width * map.height) {
    throw new Error('height map size mismatch');
  }
  map.heights = r.bytesOf(size);
}

function readBlendTiles(r: ChunkReader, version: number, map: ParsedMap): void {
  const size = r.int();
  if (size !== map.width * map.height) {
    throw new Error('blend tile size mismatch');
  }
  map.tiles = r.int16Array(size);
  map.blends = r.int16Array(size);
  map.extraBlends = version >= K_BLEND_TILE_VERSION_6 ? r.int16Array(size) : new Int16Array(size);
  map.cliffInfo = version >= K_BLEND_TILE_VERSION_5 ? r.int16Array(size) : new Int16Array(size);
  map.cliffs = new Uint8Array(size);
  if (version >= K_BLEND_TILE_VERSION_7) {
    // Cliff state bit flags, one bit per cell; the version-7 writer used a too-short row width.
    const byteWidth = version === K_BLEND_TILE_VERSION_7 ? (map.width + 1) >> 3 : (map.width + 7) >> 3;
    const bits = r.bytesOf(map.height * byteWidth);
    for (let y = 0; y < map.height; y++) {
      for (let x = 0; x < map.width && x >> 3 < byteWidth; x++) {
        map.cliffs[y * map.width + x] = (bits[y * byteWidth + (x >> 3)]! >> (x & 7)) & 1;
      }
    }
  }
  map.numBitmapTiles = r.int();
  const numBlendedTiles = r.int();
  const numCliffInfo = version >= K_BLEND_TILE_VERSION_5 ? r.int() : 1;

  const numClasses = r.int();
  for (let i = 0; i < numClasses; i++) {
    const firstTile = r.int();
    const numTiles = r.int();
    const width = r.int();
    r.int(); // legacy GDF flag
    map.textureClasses.push({ firstTile, numTiles, width, name: r.asciiString() });
  }
  if (version >= K_BLEND_TILE_VERSION_4) {
    r.int(); // numEdgeTiles
    const numEdgeClasses = r.int();
    for (let i = 0; i < numEdgeClasses; i++) {
      r.int();
      r.int();
      r.int();
      r.asciiString();
    }
  }
  map.blendedTiles.push({
    blendNdx: 0, horiz: 0, vert: 0, rightDiagonal: 0, leftDiagonal: 0, inverted: 0, longDiagonal: 0, customBlendEdgeClass: -1,
  });
  for (let i = 1; i < numBlendedTiles; i++) {
    const tile: BlendedTile = {
      blendNdx: r.int(),
      horiz: r.byte(),
      vert: r.byte(),
      rightDiagonal: r.byte(),
      leftDiagonal: r.byte(),
      inverted: r.byte(),
      longDiagonal: version >= K_BLEND_TILE_VERSION_3 ? r.byte() : 0,
      customBlendEdgeClass: version >= K_BLEND_TILE_VERSION_4 ? r.int() : -1,
    };
    if (r.uint() !== FLAG_VAL) {
      throw new Error(`corrupt blend tile ${i}`);
    }
    map.blendedTiles.push(tile);
  }
  // Cliff UV info (numCliffInfo - 1 entries × 8 reals + 2 bytes) — cliffs use the default mapping for now.
  r.pos += Math.max(0, numCliffInfo - 1) * (4 + 8 * 4 + 2);
}

function readLight(r: ChunkReader): Light {
  return {
    ambient: [r.real(), r.real(), r.real()],
    diffuse: [r.real(), r.real(), r.real()],
    direction: [r.real(), r.real(), r.real()],
  };
}

function readLighting(r: ChunkReader, version: number, end: number, map: ParsedMap): void {
  map.timeOfDay = r.int();
  for (let i = 0; i < 4; i++) {
    const terrain = [readLight(r)];
    const objects = [readLight(r)];
    if (version >= K_LIGHTING_VERSION_2) {
      objects.push(readLight(r), readLight(r));
    }
    if (version >= K_LIGHTING_VERSION_3) {
      terrain.push(readLight(r), readLight(r));
    }
    map.lighting.push({ terrain, objects });
  }
  r.pos = end;
}

function readObject(r: ChunkReader, version: number): MapObject {
  const x = r.real();
  const y = r.real();
  let z = r.real();
  if (version <= K_OBJECTS_VERSION_2) {
    z = 0;
  }
  const angle = r.real();
  const flags = r.int();
  const name = r.asciiString();
  const props = version >= K_OBJECTS_VERSION_2 ? r.dict() : {};
  return { x, y, z, angle, flags, name, props };
}

function readPolygonTriggers(r: ChunkReader, version: number, map: ParsedMap): void {
  const count = r.int();
  for (let i = 0; i < count; i++) {
    const name = r.asciiString();
    if (version >= 4) {
      r.asciiString(); // layer
    }
    r.int(); // trigger id
    const isWater = version >= 2 ? r.byte() !== 0 : false;
    let river = false;
    if (version >= 3) {
      river = r.byte() !== 0;
      r.int(); // river start
    }
    const n = r.int();
    const points: Array<{ x: number; y: number; z: number }> = [];
    for (let k = 0; k < n; k++) {
      points.push({ x: r.int(), y: r.int(), z: r.int() });
    }
    if (isWater && points.length >= 3) {
      map.water.push({ name, river, points });
    }
  }
}

/** TerrainLogic::parseWaypointData: an Int count, then `count` pairs of waypoint IDs. */
function readWaypointLinks(r: ChunkReader, map: ParsedMap): void {
  const count = r.int();
  for (let i = 0; i < count; i++) {
    const from = r.int();
    const to = r.int();
    map.waypointLinks.push([from, to]);
  }
}
