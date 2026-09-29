/**
 * Baked map data (build/maps/<slug>/map.json) decoded into typed arrays. Shared by the
 * simulation (heights, cliffs, placed objects) and the client (terrain rendering).
 *
 * World space: X/Y ground plane in game units, Z up. Height-map sample (i, j) sits at
 * world ((i - border) * CELL, (j - border) * CELL); the playable area starts at (0, 0).
 */

export const CELL = 10;
export const HEIGHT_SCALE = CELL / 16;

export interface MapLight {
  ambient: [number, number, number];
  diffuse: [number, number, number];
  direction: [number, number, number];
}

export interface BlendedTile {
  blendNdx: number;
  horiz: number;
  vert: number;
  rightDiagonal: number;
  leftDiagonal: number;
  inverted: number;
  longDiagonal: number;
  customBlendEdgeClass: number;
}

export interface MapObjectPlacement {
  name: string;
  x: number;
  y: number;
  z: number;
  angle: number;
  flags: number;
  props: Record<string, boolean | number | string>;
}

/** A bridge as baked by build-map (roads.ini Bridge + its model's section extents). */
export interface BridgeJson {
  template: string;
  from: { x: number; y: number };
  to: { x: number; y: number };
  scale: number;
  model: string;
  texture: string;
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

/**
 * A decoded bridge: ends at terrain height + BRIDGE_FLOAT_AMT, its deck a plane between them
 * (Bridge::getBridgeHeight), `lo..hi` across the unit normal (-dir.y, dir.x).
 */
export interface MapBridge extends BridgeJson {
  fromZ: number;
  toZ: number;
  dirX: number;
  dirY: number;
  length: number;
  lo: number;
  hi: number;
}

/** W3DBridgeBuffer BRIDGE_FLOAT_AMT. */
const BRIDGE_FLOAT = 0.25;

export interface MapJson {
  name: string;
  width: number;
  height: number;
  border: number;
  boundaries: Array<{ x: number; y: number }>;
  numTiles: number;
  heights: string;
  tiles: string;
  blends: string;
  extraBlends: string;
  cliffs: string;
  blendedTiles: BlendedTile[];
  timeOfDay: number;
  /** WorldInfo weather: 0 normal, 1 snowy. */
  weather?: number;
  lighting: { terrain: MapLight[]; objects: MapLight[] };
  objects: MapObjectPlacement[];
  water?: Array<{ name: string; river: boolean; points: Array<{ x: number; y: number; z: number }> }>;
  bridges?: BridgeJson[];
  /** WaypointsList links `[fromId, toId]` in file order (TerrainLogic::parseWaypointData). */
  waypointLinks?: Array<[number, number]>;
}

export interface GameMap {
  name: string;
  width: number;
  height: number;
  border: number;
  /** Playable extent in world units. */
  playableWidth: number;
  playableHeight: number;
  heights: Uint8Array;
  tiles: Int16Array;
  blends: Int16Array;
  extraBlends: Int16Array;
  cliffs: Uint8Array;
  numTiles: number;
  blendedTiles: BlendedTile[];
  lighting: { terrain: MapLight[]; objects: MapLight[] };
  /** TimeOfDay (4 = night) and weather (1 = snowy) of the map. */
  timeOfDay: number;
  weather: number;
  objects: MapObjectPlacement[];
  water: Array<{ name: string; river: boolean; points: Array<{ x: number; y: number; z: number }> }>;
  bridges: MapBridge[];
  /** Per height-map cell: 1 + index of a bridge that may cover it, 0 = none. */
  bridgeCells: Uint8Array;
  /**
   * Waypoint links `[fromId, toId]` in file order; waypoints themselves are the
   * `*Waypoints/Waypoint` entries of `objects` (props waypointID / waypointName).
   */
  waypointLinks: Array<[number, number]>;
}

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/** Decodes the baked JSON form. */
export function decodeMap(json: MapJson): GameMap {
  const int16 = (text: string): Int16Array => {
    const bytes = decodeBase64(text);
    return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  };
  const bounds = json.boundaries[0] ?? { x: json.width - 2 * json.border, y: json.height - 2 * json.border };
  const map: GameMap = {
    name: json.name,
    width: json.width,
    height: json.height,
    border: json.border,
    playableWidth: bounds.x * CELL,
    playableHeight: bounds.y * CELL,
    heights: decodeBase64(json.heights),
    tiles: int16(json.tiles),
    blends: int16(json.blends),
    extraBlends: int16(json.extraBlends),
    cliffs: decodeBase64(json.cliffs),
    numTiles: json.numTiles,
    blendedTiles: json.blendedTiles,
    lighting: json.lighting,
    timeOfDay: json.timeOfDay,
    weather: json.weather ?? 0,
    objects: json.objects,
    water: json.water ?? [],
    bridges: [],
    bridgeCells: new Uint8Array(json.width * json.height),
    waypointLinks: json.waypointLinks ?? [],
  };
  addBridges(map, json.bridges ?? []);
  return map;
}

function addBridges(map: GameMap, list: BridgeJson[]): void {
  for (const b of list.slice(0, 254)) {
    const dx = b.to.x - b.from.x;
    const dy = b.to.y - b.from.y;
    // sqrt is correctly rounded everywhere (Math.hypot is not): the sim must agree across browsers.
    const length = Math.sqrt(dx * dx + dy * dy);
    if (length < 1) continue;
    const bridge: MapBridge = {
      ...b,
      fromZ: groundHeight(map, b.from.x, b.from.y) + BRIDGE_FLOAT,
      toZ: groundHeight(map, b.to.x, b.to.y) + BRIDGE_FLOAT,
      dirX: dx / length,
      dirY: dy / length,
      length,
      lo: b.minY * b.scale,
      hi: b.maxY * b.scale,
    };
    map.bridges.push(bridge);
    const id = map.bridges.length;
    // Mark every cell the deck might touch (a cell's centre within half a diagonal of it).
    const slack = CELL * 0.75;
    for (let j = 0; j < map.height; j++) {
      for (let i = 0; i < map.width; i++) {
        const cx = (i - map.border + 0.5) * CELL;
        const cy = (j - map.border + 0.5) * CELL;
        const t = (cx - b.from.x) * bridge.dirX + (cy - b.from.y) * bridge.dirY;
        const s = (cx - b.from.x) * -bridge.dirY + (cy - b.from.y) * bridge.dirX;
        if (t >= -slack && t <= length + slack && s >= bridge.lo - slack && s <= bridge.hi + slack) map.bridgeCells[j * map.width + i] = id;
      }
    }
  }
}

/** The bridge deck under a point (Bridge::isPointOnBridge), if any. */
export function bridgeAt(map: GameMap, x: number, y: number): MapBridge | undefined {
  if (!map.bridges.length) return undefined;
  const i = Math.floor(x / CELL) + map.border;
  const j = Math.floor(y / CELL) + map.border;
  if (i < 0 || j < 0 || i >= map.width || j >= map.height) return undefined;
  const id = map.bridgeCells[j * map.width + i]!;
  if (!id) return undefined;
  const b = map.bridges[id - 1]!;
  const t = (x - b.from.x) * b.dirX + (y - b.from.y) * b.dirY;
  const s = (x - b.from.x) * -b.dirY + (y - b.from.y) * b.dirX;
  return t >= 0 && t <= b.length && s >= b.lo && s <= b.hi ? b : undefined;
}

/** Bridge::getBridgeHeight: the deck plane between the two ends. */
export function bridgeHeight(b: MapBridge, x: number, y: number): number {
  const t = (x - b.from.x) * b.dirX + (y - b.from.y) * b.dirY;
  return b.fromZ + ((b.toZ - b.fromZ) * t) / b.length;
}

/**
 * Terrain height at a world position, bilinear over the height samples. Only +,-,*,/ and
 * floor are used, so results are bit-identical across JS engines (safe for lockstep).
 */
/**
 * Walkable surface height: a bridge deck where one spans the point (objects cross bridges on
 * their layer), otherwise the ground.
 */
export function terrainHeight(map: GameMap, x: number, y: number): number {
  const b = map.bridges.length ? bridgeAt(map, x, y) : undefined;
  return b ? bridgeHeight(b, x, y) : groundHeight(map, x, y);
}

/** Bilinear height-map ground height (ignoring bridges). */
export function groundHeight(map: GameMap, x: number, y: number): number {
  const fx = x / CELL + map.border;
  const fy = y / CELL + map.border;
  const ix = Math.min(Math.max(Math.floor(fx), 0), map.width - 2);
  const iy = Math.min(Math.max(Math.floor(fy), 0), map.height - 2);
  const tx = Math.min(Math.max(fx - ix, 0), 1);
  const ty = Math.min(Math.max(fy - iy, 0), 1);
  const w = map.width;
  const h00 = map.heights[iy * w + ix]!;
  const h10 = map.heights[iy * w + ix + 1]!;
  const h01 = map.heights[(iy + 1) * w + ix]!;
  const h11 = map.heights[(iy + 1) * w + ix + 1]!;
  const top = h00 + (h10 - h00) * tx;
  const bottom = h01 + (h11 - h01) * tx;
  return (top + (bottom - top) * ty) * HEIGHT_SCALE;
}
