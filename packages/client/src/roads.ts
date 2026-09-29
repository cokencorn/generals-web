import * as THREE from 'three';
import { CELL, HEIGHT_SCALE, type GameMap } from '@gw/sim/map.ts';
import type { Rules } from '@gw/sim/rules.ts';
import type { TerrainShading } from './terrain.ts';

/**
 * Map roads, ported from W3DRoadBuffer. Road map objects come in FLAG_ROAD_POINT1/POINT2 pairs;
 * the pairs are linked into chains, joined with tee / Y / h / 4-way intersection pieces, curve
 * pieces and alpha-blended ends, and each piece becomes a mesh floating just above the height
 * map. Every piece samples its UVs from a fixed region of its road type's texture: the straight
 * strip on top, the curves, tees and joins below it.
 */

// MapObject.h flags.
const FLAG_ROAD_POINT1 = 0x02;
const FLAG_ROAD_POINT2 = 0x04;
const FLAG_ROAD_CORNER_ANGLED = 0x08;
const FLAG_ROAD_CORNER_TIGHT = 0x40;
const FLAG_ROAD_JOIN = 0x80;

// W3DRoadBuffer.h / .cpp constants.
const DEFAULT_ROAD_SCALE = 8;
const MIN_ROAD_SEGMENT = 0.25;
const TEE_WIDTH_ADJUSTMENT = 1.03;
/** The radius of the center of the road is 1.5 - outer radius 2.0, inner radius 1.0. */
const CORNER_RADIUS = 1.5;
/** The radius of the center of the road is 0.5 - outer radius 1.0, inner radius 0.0. */
const TIGHT_CORNER_RADIUS = 0.5;
const FLOAT_AMOUNT = HEIGHT_SCALE / 8;
const MAX_ERROR = HEIGHT_SCALE * 1.1;
const MAX_ROWS = 100;
const PI = Math.PI;

/** TCorner: the kind of road piece, also the order pieces are drawn in within a road type. */
const SEGMENT = 0;
const CURVE = 1;
const TEE = 2;
const FOUR_WAY = 3;
const THREE_WAY_Y = 4;
const THREE_WAY_H = 5;
const THREE_WAY_H_FLIP = 6;
const ALPHA_JOIN = 7;
const NUM_JOINS = 8;

interface Vec {
  x: number;
  y: number;
}

const vec = (x: number, y: number): Vec => ({ x, y });
const add = (a: Vec, b: Vec): Vec => ({ x: a.x + b.x, y: a.y + b.y });
const sub = (a: Vec, b: Vec): Vec => ({ x: a.x - b.x, y: a.y - b.y });
const mul = (a: Vec, k: number): Vec => ({ x: a.x * k, y: a.y * k });
const neg = (a: Vec): Vec => ({ x: -a.x, y: -a.y });
const dot = (a: Vec, b: Vec): number => a.x * b.x + a.y * b.y;
const length = (a: Vec): number => Math.sqrt(a.x * a.x + a.y * a.y);
const same = (a: Vec, b: Vec): boolean => a.x === b.x && a.y === b.y;
/** Vector3::Cross_Product_Z. */
const crossZ = (a: Vec, b: Vec): number => a.x * b.y - a.y * b.x;
/** Vector2::Normalize (a zero vector stays zero). */
const normalize = (a: Vec): Vec => {
  const len2 = a.x * a.x + a.y * a.y;
  return len2 !== 0 ? mul(a, 1 / Math.sqrt(len2)) : { x: a.x, y: a.y };
};
/** Vector2::Rotate. */
const rotate = (a: Vec, theta: number): Vec => {
  const s = Math.sin(theta);
  const c = Math.cos(theta);
  return { x: a.x * c - a.y * s, y: a.x * s + a.y * c };
};
/**
 * Sign of the cross product: -1 means v2 is to the right of v1, 1 means to the left, 0 parallel
 * (xpSign).
 */
const xpSign = (v1: Vec, v2: Vec): number => {
  const xpdct = v1.x * v2.y - v1.y * v2.x;
  return xpdct < 0 ? -1 : xpdct > 0 ? 1 : 0;
};

/**
 * LineSegClass::Find_Intersection for lines in the ground plane: the point on line (p0, p1)
 * closest to the infinite line (q0, q1), or undefined when they are parallel.
 */
function lineIntersection(p0: Vec, p1: Vec, q0: Vec, q1: Vec): Vec | undefined {
  const d1 = normalize(sub(p1, p0));
  const d2 = normalize(sub(q1, q0));
  const cross1 = crossZ(d1, d2);
  const bottom = cross1 * cross1;
  if (bottom === 0) return undefined;
  const top = crossZ(sub(q0, p0), d2) * cross1;
  return add(p0, mul(d1, top / bottom));
}

/** LineSegClass::Find_Point_Closest_To: the point of segment (p0, p1) nearest pos. */
function closestOnSegment(p0: Vec, p1: Vec, pos: Vec): Vec {
  const seg = sub(p1, p0);
  const len = length(seg);
  const dir = normalize(seg);
  const d = dot(dir, sub(pos, p0));
  if (d <= 0) return p0;
  if (d >= len) return p1;
  return add(p0, mul(dir, d));
}

/** TRoadPt. */
interface RoadPt {
  loc: Vec;
  top: Vec;
  bottom: Vec;
  count: number;
  last: boolean;
  multi: boolean;
  isAngled: boolean;
  isJoin: boolean;
}

/** A piece's vertices (x, y, z), UVs and triangle indices. */
interface SegMesh {
  positions: number[];
  uvs: number[];
  indices: number[];
}

/** RoadSegment. */
interface RoadSegment {
  pt1: RoadPt;
  pt2: RoadPt;
  curveRadius: number;
  type: number;
  scale: number;
  widthInTexture: number;
  uniqueID: number;
  mesh?: SegMesh;
}

/** RoadType: one texture, drawn as one mesh at its stacking order. */
interface RoadType {
  uniqueID: number;
  texture: string;
  stacking: number;
}

const newPt = (): RoadPt => ({
  loc: vec(0, 0),
  top: vec(0, 0),
  bottom: vec(0, 0),
  count: 0,
  last: false,
  multi: false,
  isAngled: false,
  isJoin: false,
});

const clonePt = (p: RoadPt): RoadPt => ({ ...p, loc: { ...p.loc }, top: { ...p.top }, bottom: { ...p.bottom } });

const newSegment = (): RoadSegment => ({
  pt1: newPt(),
  pt2: newPt(),
  curveRadius: 0,
  type: SEGMENT,
  scale: 1,
  widthInTexture: 1,
  uniqueID: 0,
});

const cloneSegment = (s: RoadSegment): RoadSegment => ({ ...s, pt1: clonePt(s.pt1), pt2: clonePt(s.pt2) });

/** RoadSegment corners, indexed like the engine's bottomLeft/bottomRight/topLeft/topRight. */
interface Corners {
  bottomLeft: Vec;
  bottomRight: Vec;
  topLeft: Vec;
  topRight: Vec;
}

/** One column of a floated road section (always collapsed to its two edge vertices). */
interface Column {
  deleted: boolean;
  bottom: [number, number, number];
  top: [number, number, number];
  uIndex: number;
  index0: number;
  index1: number;
}

/**
 * W3DRoadBuffer's road network build: the segment list with its intersections, curves and joins,
 * and the floated geometry of every piece.
 */
class RoadBuffer {
  readonly roads: RoadSegment[] = [];
  readonly roadTypes: RoadType[];
  private readonly map: GameMap;
  private readonly rules: Rules;
  private readonly maxRoadSegments: number;
  private readonly minHeight: number;

  constructor(map: GameMap, rules: Rules) {
    this.map = map;
    this.rules = rules;
    this.maxRoadSegments = rules.get('GameData', '')?.num('MaxRoadSegments', 4000) ?? 4000;
    let min = 255;
    for (const h of map.heights) if (h < min) min = h;
    this.minHeight = min * HEIGHT_SCALE;
    // TerrainRoadCollection ids count from 1 in INI order; the collection prepends each new road,
    // so allocateRoadBuffers fills m_roadTypes last-defined first.
    this.roadTypes = rules
      .names('Road')
      .map((name, i) => ({ uniqueID: i + 1, texture: rules.get('Road', name)?.get('Texture') ?? '', stacking: 0 }))
      .reverse();
  }

  /** W3DRoadBuffer::loadRoads (minus the GPU buffers). */
  loadRoads(): void {
    this.addMapObjects();
    this.updateCountsAndFlags();
    this.insertTeeIntersections();
    this.insertCurveSegments();
    this.insertCrossTypeJoins();
    this.preloadRoadsInVertexAndIndexBuffers();
  }

  private get full(): boolean {
    return this.roads.length >= this.maxRoadSegments;
  }

  // ---------------------------------------------------------------------------------------------
  // Segment list
  // ---------------------------------------------------------------------------------------------

  /** W3DRoadBuffer::addMapObjects: one segment per POINT1/POINT2 map object pair. */
  private addMapObjects(): void {
    const objects = this.map.objects;
    const names = this.rules.names('Road');
    for (let n = 0; n < objects.length; n++) {
      if (this.full) break;
      const o1 = objects[n]!;
      if (!(o1.flags & FLAG_ROAD_POINT1)) continue;
      const o2 = objects[n + 1];
      if (!o2) break;
      if (!(o2.flags & FLAG_ROAD_POINT2)) continue;
      const loc1 = vec(o1.x, o1.y);
      const loc2 = vec(o2.x, o2.y);
      if (loc1.x === loc2.x && loc1.y === loc2.y) loc2.x += 0.25;
      const road = newSegment();
      road.scale = DEFAULT_ROAD_SCALE;
      road.widthInTexture = 1;
      road.uniqueID = 1;
      const index = names.indexOf(o1.name);
      if (index >= 0) {
        const def = this.rules.get('Road', o1.name)!;
        road.widthInTexture = def.num('RoadWidthInTexture');
        road.scale = def.num('RoadWidth');
        road.uniqueID = index + 1;
      }
      road.pt1.loc = loc1;
      road.pt1.isAngled = (o1.flags & FLAG_ROAD_CORNER_ANGLED) !== 0;
      road.pt1.isJoin = (o1.flags & FLAG_ROAD_JOIN) !== 0;
      road.pt2.loc = loc2;
      road.pt2.isAngled = (o2.flags & FLAG_ROAD_CORNER_ANGLED) !== 0;
      road.pt2.isJoin = (o2.flags & FLAG_ROAD_JOIN) !== 0;
      road.type = SEGMENT;
      road.curveRadius = o1.flags & FLAG_ROAD_CORNER_TIGHT ? TIGHT_CORNER_RADIUS : CORNER_RADIUS;
      this.addMapObject(road, true);
      n++;
    }
    // Add them all again, now that the counts are known, so the chains link up in order.
    const first = this.roads.splice(0, this.roads.length);
    for (const road of first) this.addMapObject(road, false);
  }

  /** W3DRoadBuffer::addMapObject: inserts a segment next to the one it links to. */
  private addMapObject(road: RoadSegment, updateTheCounts: boolean): void {
    const cur = cloneSegment(road);
    const loc1 = cur.pt1.loc;
    const loc2 = cur.pt2.loc;
    const roadNormal = mul(normalize(vec(-(loc2.y - loc1.y), loc2.x - loc1.x)), (cur.scale * cur.widthInTexture) / 2);
    cur.pt1.top = add(loc1, roadNormal);
    cur.pt1.bottom = sub(loc1, roadNormal);
    cur.pt2.top = add(loc2, roadNormal);
    cur.pt2.bottom = sub(loc2, roadNormal);
    if (updateTheCounts) this.updateCounts(cur);
    if (this.full) return;

    const roads = this.roads;
    let flip = false;
    let addBefore = false;
    let addAfter = false;
    let bothMatch = false;
    let i: number;
    for (i = 0; i < roads.length; i++) {
      const r = roads[i]!;
      bothMatch = false;
      if ((same(r.pt1.loc, loc1) && same(r.pt2.loc, loc2)) || (same(r.pt1.loc, loc2) && same(r.pt2.loc, loc1))) {
        bothMatch = true; // identical segment, so discard.
        break;
      }
      if (cur.pt1.count === 1) {
        if (same(r.pt1.loc, loc1)) {
          flip = true;
          addAfter = true;
        }
        if (same(r.pt2.loc, loc1)) {
          flip = false;
          addBefore = true;
        }
      }
      if (cur.pt2.count === 1) {
        if (same(r.pt1.loc, loc2)) {
          flip = false;
          addAfter = true;
        }
        if (same(r.pt2.loc, loc2)) {
          flip = true;
          addBefore = true;
        }
      }
      if (addBefore || addAfter) break;
    }
    if (bothMatch) return;
    let addIndex = i;
    if (addAfter) addIndex++;
    roads.splice(addIndex, 0, cur);
    if (flip) this.flipTheRoad(cur);
    if (addBefore) {
      this.checkLinkBefore(addIndex);
    } else if (addAfter) {
      this.checkLinkAfter(addIndex);
    }
  }

  /** W3DRoadBuffer::flipTheRoad: swaps the two ends. */
  private flipTheRoad(road: RoadSegment): void {
    const tmp = road.pt1;
    road.pt1 = road.pt2;
    road.pt2 = tmp;
  }

  /** W3DRoadBuffer::moveRoadSegTo. */
  private moveRoadSegTo(fromNdx: number, toNdx: number): void {
    const n = this.roads.length;
    if (fromNdx < 0 || fromNdx >= n || toNdx < 0 || toNdx >= n || fromNdx === toNdx) return;
    const [cur] = this.roads.splice(fromNdx, 1);
    this.roads.splice(toNdx, 0, cur!);
  }

  /** W3DRoadBuffer::checkLinkBefore: pulls in segments that continue the chain before ndx. */
  private checkLinkBefore(ndx: number): void {
    const roads = this.roads;
    if (roads[ndx]!.pt2.count !== 1) return;
    let loc2 = roads[ndx]!.pt2.loc;
    let endOfCurSeg = ndx + 1;
    while (endOfCurSeg < roads.length - 1) {
      if (!same(roads[endOfCurSeg]!.pt1.loc, roads[endOfCurSeg + 1]!.pt2.loc)) break;
      endOfCurSeg++;
    }
    let checkNdx = endOfCurSeg + 1;
    while (checkNdx < roads.length) {
      if (same(roads[checkNdx]!.pt1.loc, loc2)) {
        this.moveRoadSegTo(checkNdx, ndx);
        loc2 = roads[ndx]!.pt2.loc;
        if (roads[ndx]!.pt2.count !== 1) return;
        endOfCurSeg++;
      } else if (same(roads[checkNdx]!.pt2.loc, loc2)) {
        this.flipTheRoad(roads[checkNdx]!);
        this.moveRoadSegTo(checkNdx, ndx);
        loc2 = roads[ndx]!.pt2.loc;
        if (roads[ndx]!.pt2.count !== 1) return;
        endOfCurSeg++;
      } else {
        checkNdx++;
      }
      if (checkNdx <= endOfCurSeg) checkNdx = endOfCurSeg + 1;
    }
  }

  /** W3DRoadBuffer::checkLinkAfter: pulls in segments that continue the chain after ndx. */
  private checkLinkAfter(ndx: number): void {
    const roads = this.roads;
    if (roads[ndx]!.pt1.count !== 1) return;
    if (ndx >= roads.length - 1) return;
    let loc1 = roads[ndx]!.pt1.loc;
    let checkNdx = ndx + 1;
    while (checkNdx < roads.length && ndx < roads.length - 1) {
      if (same(roads[checkNdx]!.pt2.loc, loc1)) {
        ndx++;
        this.moveRoadSegTo(checkNdx, ndx);
        loc1 = roads[ndx]!.pt1.loc;
        if (roads[ndx]!.pt1.count !== 1) return;
      } else if (same(roads[checkNdx]!.pt1.loc, loc1)) {
        this.flipTheRoad(roads[checkNdx]!);
        ndx++;
        this.moveRoadSegTo(checkNdx, ndx);
        loc1 = roads[ndx]!.pt1.loc;
        if (roads[ndx]!.pt1.count !== 1) return;
      } else {
        checkNdx++;
      }
    }
  }

  /** W3DRoadBuffer::updateCounts: how many same-type segments share each end. */
  private updateCounts(road: RoadSegment): void {
    road.pt1.last = true;
    road.pt2.last = true;
    road.pt1.multi = false;
    road.pt2.multi = false;
    road.pt1.count = 0;
    road.pt2.count = 0;
    const loc1 = road.pt1.loc;
    const loc2 = road.pt2.loc;
    for (const r of this.roads) {
      // Only connect same type of road.
      if (r.uniqueID !== road.uniqueID) continue;
      if (same(r.pt1.loc, loc1)) {
        r.pt1.count++;
        road.pt1.count++;
      }
      if (same(r.pt1.loc, loc2)) {
        r.pt1.count++;
        road.pt2.count++;
      }
      if (same(r.pt2.loc, loc1)) {
        r.pt2.count++;
        road.pt1.count++;
      }
      if (same(r.pt2.loc, loc2)) {
        r.pt2.count++;
        road.pt2.count++;
      }
      r.pt1.multi = r.pt1.count > 1;
      r.pt2.multi = r.pt2.count > 1;
    }
    road.pt1.multi = road.pt1.count > 1;
    road.pt2.multi = road.pt2.count > 1;
  }

  /** W3DRoadBuffer::updateCountsAndFlags: recounts the shared ends over the linked list. */
  private updateCountsAndFlags(): void {
    const roads = this.roads;
    for (const r of roads) {
      r.pt1.last = true;
      r.pt2.last = true;
      r.pt1.count = 0;
      r.pt2.count = 0;
    }
    for (let j = roads.length - 1; j > 0; j--) {
      const rj = roads[j]!;
      const loc1 = rj.pt1.loc;
      const loc2 = rj.pt2.loc;
      for (let i = 0; i < j; i++) {
        const ri = roads[i]!;
        if (ri.uniqueID !== rj.uniqueID) continue;
        if (same(ri.pt1.loc, loc1)) {
          ri.pt1.last = false;
          ri.pt1.count++;
          rj.pt1.count++;
        }
        if (same(ri.pt1.loc, loc2)) {
          ri.pt1.last = false;
          ri.pt1.count++;
          rj.pt2.count++;
        }
        if (same(ri.pt2.loc, loc1)) {
          ri.pt2.last = false;
          ri.pt2.count++;
          rj.pt1.count++;
        }
        if (same(ri.pt2.loc, loc2)) {
          ri.pt2.last = false;
          ri.pt2.count++;
          rj.pt2.count++;
        }
      }
    }
  }

  /** Appends a generated piece (the engine writes it into m_roads[m_numRoads]). */
  private addPiece(type: number, loc1: Vec, loc2: Vec, from: RoadSegment, widthInTexture = from.widthInTexture): RoadSegment | undefined {
    if (this.full) return undefined;
    const piece = newSegment();
    piece.pt1.loc = { ...loc1 };
    piece.pt2.loc = { ...loc2 };
    piece.pt1.last = true; // if not, that one will clear flag in prior loop.
    piece.pt2.last = true;
    piece.scale = from.scale;
    piece.widthInTexture = widthInTexture;
    piece.type = type;
    piece.uniqueID = from.uniqueID;
    this.roads.push(piece);
    return piece;
  }

  // ---------------------------------------------------------------------------------------------
  // Intersections
  // ---------------------------------------------------------------------------------------------

  /** W3DRoadBuffer::insertTeeIntersections: 3 and 4 way intersections where ends meet. */
  private insertTeeIntersections(): void {
    const numRoadSegments = this.roads.length;
    for (let i = 0; i < numRoadSegments; i++) {
      const r = this.roads[i]!;
      if (r.type !== SEGMENT) continue;
      if (r.pt1.count === 2) this.insertTee(r.pt1.loc, i, r.scale);
      if (r.pt2.count === 2) this.insertTee(r.pt2.loc, i, r.scale);
      if (r.pt1.count === 3) this.insert4Way(r.pt1.loc, i, r.scale);
      if (r.pt2.count === 3) this.insert4Way(r.pt2.loc, i, r.scale);
    }
  }

  /**
   * The segment ends meeting at loc: pc = the end at loc, pr = the far end, starting with
   * segment index1 and followed by up to `max - 1` later segments (whose counts become -2).
   */
  private endsAt(loc: Vec, index1: number, max: number): Array<{ pc: RoadPt; pr: RoadPt }> {
    const first = this.roads[index1]!;
    const ends = [same(first.pt1.loc, loc) ? { pc: first.pt1, pr: first.pt2 } : { pc: first.pt2, pr: first.pt1 }];
    for (let i = index1 + 1; i < this.roads.length; i++) {
      const r = this.roads[i]!;
      for (const [pc, pr] of [
        [r.pt1, r.pt2],
        [r.pt2, r.pt1],
      ] as const) {
        if (!same(pc.loc, loc)) continue;
        pc.count = -2;
        // Further ends overwrite the last slot, as the engine's else branch does.
        if (ends.length < max) ends.push({ pc, pr });
        else ends[max - 1] = { pc, pr };
      }
    }
    return ends;
  }

  /** W3DRoadBuffer::insertTee: a Y, a slanted (h) tee or a square tee. */
  private insertTee(loc: Vec, index1: number, scale: number): void {
    if (this.insertY(loc, index1, scale)) return;
    const ends = this.endsAt(loc, index1, 3);
    if (ends.length < 3) return;
    const [e1, e2, e3] = ends as [{ pc: RoadPt; pr: RoadPt }, { pc: RoadPt; pr: RoadPt }, { pc: RoadPt; pr: RoadPt }];
    const { pc: pc1 } = e1;
    const { pc: pc2 } = e2;
    const { pc: pc3 } = e3;
    const v1 = normalize(sub(e1.pr.loc, loc));
    const v2 = normalize(sub(e2.pr.loc, loc));
    const v3 = normalize(sub(e3.pr.loc, loc));
    const dot12 = dot(v1, v2);
    const dot13 = dot(v1, v3);
    const dot32 = dot(v3, v2);
    // The greatest negative dot product is the pair that is heading most opposite each other.
    let do12 = false;
    let do13 = false;
    let do32 = false;
    if (dot12 < dot13) {
      if (dot12 < dot32) do12 = true;
      else do32 = true;
    } else {
      if (dot13 < dot32) do13 = true;
      else do32 = true;
    }
    let upVector = vec(0, 0);
    let decider = vec(0, 0);
    if (do12) {
      upVector = sub(v2, v1);
      decider = v3;
    }
    if (do13) {
      upVector = sub(v3, v1);
      decider = v2;
    }
    if (do32) {
      upVector = sub(v2, v3);
      decider = v1;
    }
    upVector = normalize(upVector);
    const road = this.roads[index1]!;
    const widthInTexture = road.widthInTexture;

    // Check to see if the Tee side is slanted.
    const cos60 = 0.5;
    if (Math.abs(dot(upVector, decider)) > cos60) {
      // The arm of the tee is slanted, so do a slant tee.
      let angle = PI / 2;
      let mirror = false;
      if (crossZ(upVector, decider) < 0) {
        angle = -angle;
        mirror = true;
      }
      upVector = mul(normalize(upVector), 0.5 * scale); // we are offseting one half road width.
      const teeVector = rotate(upVector, angle);
      let flip = false;
      if (do12) {
        flip = xpSign(teeVector, v3) === 1;
        this.offsetH(pc1, pc2, pc3, loc, upVector, teeVector, flip, mirror, widthInTexture);
      }
      if (do13) {
        flip = xpSign(teeVector, v2) === 1;
        this.offsetH(pc1, pc3, pc2, loc, upVector, teeVector, flip, mirror, widthInTexture);
      }
      if (do32) {
        flip = xpSign(teeVector, v1) === 1;
        this.offsetH(pc3, pc2, pc1, loc, upVector, teeVector, flip, mirror, widthInTexture);
      }
      for (const pc of [pc1, pc2, pc3]) {
        pc.last = true;
        pc.count = 0;
      }
      const piece = this.addPiece(flip ? THREE_WAY_H_FLIP : THREE_WAY_H, loc, add(loc, teeVector), road);
      if (piece) piece.pt1.count = -3;
    } else {
      // Do a not slanted tee.
      let angle = PI / 2;
      if (crossZ(upVector, decider) < 0) angle = -angle;
      upVector = mul(normalize(upVector), 0.5 * scale);
      const teeVector = rotate(upVector, angle);
      if (do12) this.offset3Way(pc1, pc2, pc3, loc, upVector, teeVector, widthInTexture);
      if (do13) this.offset3Way(pc1, pc3, pc2, loc, upVector, teeVector, widthInTexture);
      if (do32) this.offset3Way(pc3, pc2, pc1, loc, upVector, teeVector, widthInTexture);
      for (const pc of [pc1, pc2, pc3]) {
        pc.last = true;
        pc.count = 0;
      }
      const piece = this.addPiece(TEE, loc, add(loc, teeVector), road);
      if (piece) piece.pt1.count = -3;
    }
  }

  /** W3DRoadBuffer::insertY: a Y intersection if the corner meets "Y" criteria. */
  private insertY(loc: Vec, index1: number, scale: number): boolean {
    const ends = this.endsAt(loc, index1, 3);
    if (ends.length < 3) return false;
    const [e1, e2, e3] = ends as [{ pc: RoadPt; pr: RoadPt }, { pc: RoadPt; pr: RoadPt }, { pc: RoadPt; pr: RoadPt }];
    const { pc: pc1 } = e1;
    const { pc: pc2 } = e2;
    const { pc: pc3 } = e3;
    const v1 = normalize(sub(e1.pr.loc, loc));
    const v2 = normalize(sub(e2.pr.loc, loc));
    const v3 = normalize(sub(e3.pr.loc, loc));
    let do12 = false;
    let do13 = false;
    let do32 = false;
    const dot12 = dot(v1, v2);
    const dot13 = dot(v1, v3);
    const dot32 = dot(v3, v2);
    let score12 = 2;
    let score13 = 2;
    let score32 = 2;
    const cos30 = 0.866;
    const cos45 = 0.707;
    // Too close to a straight line: do a straight side tee.
    if (dot12 < -cos30 || dot13 < -cos30 || dot32 < -cos30) return false;

    let s1 = 0;
    let s2 = xpSign(v1, v2);
    let s3 = xpSign(v1, v3);
    if (s2 !== s3 && s2 + s3 === 0) {
      const v1_90 = vec(-v1.y, v1.x);
      if (xpSign(v1_90, v2) === 1 && xpSign(v1_90, v3) === 1) {
        // s2 & s3 could be Y legs.
        do32 = true;
        score32 = Math.abs(dot12 + cos45) + Math.abs(dot13 + cos45);
      }
    }
    s1 = xpSign(v3, v1);
    s2 = xpSign(v3, v2);
    if (s2 !== s1 && s2 + s1 === 0) {
      const v3_90 = vec(-v3.y, v3.x);
      if (xpSign(v3_90, v2) === 1 && xpSign(v3_90, v1) === 1) {
        do12 = true;
        score12 = Math.abs(dot13 + cos45) + Math.abs(dot32 + cos45);
      }
    }
    s1 = xpSign(v2, v1);
    s3 = xpSign(v2, v3);
    if (s3 !== s1 && s3 + s1 === 0) {
      const v2_90 = vec(-v2.y, v2.x);
      if (xpSign(v2_90, v3) === 1 && xpSign(v2_90, v1) === 1) {
        do13 = true;
        score13 = Math.abs(dot12 + cos45) + Math.abs(dot32 + cos45);
      }
    }
    if (score12 < score13) {
      do13 = false;
      if (score12 < score32) do32 = false;
      else do12 = false;
    } else {
      do12 = false;
      if (score13 < score32) do32 = false;
      else do13 = false;
    }

    let upVector: Vec;
    if (do12) upVector = v3;
    else if (do13) upVector = v2;
    else if (do32) upVector = v1;
    else return false;

    upVector = mul(normalize(upVector), 0.5 * scale); // we are offseting one half road width.
    const teeVector = rotate(upVector, -(PI / 2));
    const road = this.roads[index1]!;
    const w = road.widthInTexture;
    // Offset the ends of the road to meet the stumps of the y.
    if (do12) {
      if (xpSign(v3, v1) === -1) this.offsetY(pc1, pc2, pc3, loc, upVector, w);
      else this.offsetY(pc2, pc1, pc3, loc, upVector, w);
    }
    if (do13) {
      if (xpSign(v2, v1) === -1) this.offsetY(pc1, pc3, pc2, loc, upVector, w);
      else this.offsetY(pc3, pc1, pc2, loc, upVector, w);
    }
    if (do32) {
      if (xpSign(v1, v3) === -1) this.offsetY(pc3, pc2, pc1, loc, upVector, w);
      else this.offsetY(pc2, pc3, pc1, loc, upVector, w);
    }
    for (const pc of [pc1, pc2, pc3]) {
      pc.last = true;
      pc.count = 0;
    }
    if (this.full) return false;
    const piece = this.addPiece(THREE_WAY_Y, loc, add(loc, teeVector), road)!;
    piece.pt1.count = -3;
    return true;
  }

  /** W3DRoadBuffer::offset3Way: moves the ends coming into a tee to its join points. */
  private offset3Way(pc1: RoadPt, pc2: RoadPt, pc3: RoadPt, loc: Vec, upVector: Vec, teeVector: Vec, widthInTexture: number): void {
    pc1.loc = sub(loc, upVector);
    pc2.loc = add(loc, upVector);
    pc3.loc = add(loc, teeVector);
    // Make sure the t vector goes right with respect to the up vector.
    let rightTee = crossZ(upVector, teeVector) < 0 ? neg(teeVector) : teeVector;
    rightTee = mul(rightTee, widthInTexture);
    for (const pc of [pc1, pc2]) {
      if (crossZ(upVector, sub(pc.top, pc.loc)) > 0) {
        pc.bottom = sub(pc.loc, rightTee);
        pc.top = add(pc.loc, rightTee);
      } else {
        pc.bottom = add(pc.loc, rightTee);
        pc.top = sub(pc.loc, rightTee);
      }
    }
    const up = mul(upVector, widthInTexture);
    if (crossZ(rightTee, sub(pc3.top, pc3.loc)) < 0) {
      pc3.bottom = sub(pc3.loc, up);
      pc3.top = add(pc3.loc, up);
    } else {
      pc3.bottom = add(pc3.loc, up);
      pc3.top = sub(pc3.loc, up);
    }
  }

  /** W3DRoadBuffer::offsetH: moves the ends coming into a slanted (h) tee to its join points. */
  private offsetH(
    pc1: RoadPt,
    pc2: RoadPt,
    pc3: RoadPt,
    loc: Vec,
    upVector: Vec,
    teeVector: Vec,
    flip: boolean,
    mirror: boolean,
    widthInTexture: number,
  ): void {
    if (flip !== mirror) {
      pc1.loc = sub(loc, mul(upVector, 2.05));
      pc2.loc = add(loc, mul(upVector, 0.46));
    } else {
      pc1.loc = sub(loc, mul(upVector, 0.46));
      pc2.loc = add(loc, mul(upVector, 2.05));
    }
    let rightTee = crossZ(upVector, teeVector) < 0 ? neg(teeVector) : teeVector;
    rightTee = mul(rightTee, widthInTexture);
    for (const pc of [pc1, pc2]) {
      if (crossZ(upVector, sub(pc.top, pc.loc)) > 0) {
        pc.bottom = sub(pc.loc, rightTee);
        pc.top = add(pc.loc, rightTee);
      } else {
        pc.bottom = add(pc.loc, rightTee);
        pc.top = sub(pc.loc, rightTee);
      }
    }
    const arm = rotate(teeVector, flip ? PI / 4 : -PI / 4);
    const armNormal = mul(vec(-arm.y, arm.x), widthInTexture);
    pc3.loc = add(pc3.loc, mul(arm, 2.1));
    if (xpSign(arm, sub(pc3.top, loc)) === 1) {
      pc3.top = add(pc3.loc, armNormal);
      pc3.bottom = sub(pc3.loc, armNormal);
    } else {
      pc3.top = sub(pc3.loc, armNormal);
      pc3.bottom = add(pc3.loc, armNormal);
    }
  }

  /** W3DRoadBuffer::offsetY: moves the ends coming into a Y to its stumps. */
  private offsetY(pc1: RoadPt, pc2: RoadPt, pc3: RoadPt, loc: Vec, upVector: Vec, widthInTexture: number): void {
    const up = mul(upVector, 0.55);
    pc3.loc = add(pc3.loc, up);
    pc3.top = add(pc3.top, up);
    pc3.bottom = add(pc3.bottom, up);
    for (const [pc, angle] of [
      [pc2, (3 * PI) / 4],
      [pc1, (-3 * PI) / 4],
    ] as const) {
      const arm = rotate(upVector, angle);
      const armNormal = mul(vec(-arm.y, arm.x), widthInTexture);
      pc.loc = add(pc.loc, mul(arm, 1.1));
      if (xpSign(arm, sub(pc.top, loc)) === 1) {
        pc.top = add(pc.loc, armNormal);
        pc.bottom = sub(pc.loc, armNormal);
      } else {
        pc.top = sub(pc.loc, armNormal);
        pc.bottom = add(pc.loc, armNormal);
      }
    }
  }

  /** W3DRoadBuffer::offset4Way: moves the ends coming into a 4 way intersection to its join points. */
  private offset4Way(pc1: RoadPt, pc2: RoadPt, pc3: RoadPt, pr3: RoadPt, pc4: RoadPt, loc: Vec, alignVector: Vec, widthInTexture: number): void {
    pc1.loc = sub(loc, alignVector);
    pc2.loc = add(loc, alignVector);
    const v3 = sub(pr3.loc, loc);
    let angle = PI / 2;
    if (crossZ(alignVector, v3) < 0) angle = -angle;
    const teeVector = rotate(alignVector, angle);
    pc3.loc = add(loc, teeVector);
    pc4.loc = sub(loc, teeVector);
    const realTee = mul(rotate(alignVector, PI / 2), widthInTexture);
    // Fix up the top & bottom points.
    for (const pc of [pc1, pc2]) {
      if (crossZ(alignVector, sub(pc.top, pc.loc)) > 0) {
        pc.bottom = sub(pc.loc, realTee);
        pc.top = add(pc.loc, realTee);
      } else {
        pc.bottom = add(pc.loc, realTee);
        pc.top = sub(pc.loc, realTee);
      }
    }
    const align = mul(alignVector, widthInTexture);
    for (const pc of [pc3, pc4]) {
      if (crossZ(realTee, sub(pc.top, pc.loc)) < 0) {
        pc.bottom = sub(pc.loc, align);
        pc.top = add(pc.loc, align);
      } else {
        pc.bottom = add(pc.loc, align);
        pc.top = sub(pc.loc, align);
      }
    }
    for (const pc of [pc1, pc2, pc3, pc4]) {
      pc.last = true;
      pc.count = 0;
    }
  }

  /** W3DRoadBuffer::insert4Way: a 4 way intersection aligned with the straightest pair. */
  private insert4Way(loc: Vec, index1: number, scale: number): void {
    const ends = this.endsAt(loc, index1, 4);
    if (ends.length < 4) return;
    const pc = ends.map((e) => e.pc);
    const pr = ends.map((e) => e.pr);
    const v = pr.map((p) => normalize(sub(p.loc, loc)));
    // The most negative dot product is the pair that is heading most opposite each other.
    const pairs: Array<[number, number]> = [
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 2],
      [1, 3],
      [2, 3],
    ];
    let best = pairs[0]!;
    let curDot = dot(v[0]!, v[1]!);
    for (const p of pairs.slice(1)) {
      const d = dot(v[p[0]]!, v[p[1]]!);
      if (d < curDot) {
        best = p;
        curDot = d;
      }
    }
    const [a, b] = best;
    let alignVector = mul(normalize(sub(v[b]!, v[a]!)), 0.5 * scale); // we are offseting one half road width.
    // The other two ends, in the engine's argument order for each pair.
    const others: Record<string, [number, number]> = { '01': [2, 3], '02': [1, 3], '03': [2, 1], '12': [0, 3], '13': [0, 2], '23': [0, 1] };
    const [c, d] = others[`${a}${b}`]!;
    const road = this.roads[index1]!;
    this.offset4Way(pc[a]!, pc[b]!, pc[c]!, pr[c]!, pc[d]!, loc, alignVector, road.widthInTexture);
    if (alignVector.x < 0) {
      // Since the 4 way intersection is symmetrical, make it go right (pos x)
      alignVector = neg(alignVector);
    }
    const piece = this.addPiece(FOUR_WAY, loc, add(loc, alignVector), road, TEE_WIDTH_ADJUSTMENT); // It is symmetrical.
    if (piece) piece.pt1.count = -4;
  }

  // ---------------------------------------------------------------------------------------------
  // Curves
  // ---------------------------------------------------------------------------------------------

  /** W3DRoadBuffer::insertCurveSegments: curves (or miters) at the corners along each chain. */
  private insertCurveSegments(): void {
    const roads = this.roads;
    const numRoadSegments = roads.length;
    let segmentStartIndex = -1;
    for (let i = 0; i < numRoadSegments; i++) {
      if (i < numRoadSegments - 1 && same(roads[i]!.pt1.loc, roads[i + 1]!.pt2.loc)) {
        if (roads[i + 1]!.pt2.count === 1 && roads[i]!.pt1.count === 1) {
          this.insertCurveSegmentAt(i, i + 1);
          if (segmentStartIndex < 0) segmentStartIndex = i;
        }
      } else if (segmentStartIndex >= 0) {
        // A closed loop: the chain's last segment meets its first.
        if (same(roads[i]!.pt1.loc, roads[segmentStartIndex]!.pt2.loc)) {
          if (roads[segmentStartIndex]!.pt2.count === 1 && roads[i]!.pt1.count === 1) {
            this.insertCurveSegmentAt(i, segmentStartIndex);
          }
        }
        segmentStartIndex = -1;
      }
    }
  }

  /** W3DRoadBuffer::miter: extends both edges of two joined segments to where they meet. */
  private miter(ndx1: number, ndx2: number): void {
    const r1 = this.roads[ndx1]!;
    const r2 = this.roads[ndx2]!;
    const top = lineIntersection(r1.pt1.top, r1.pt2.top, r2.pt1.top, r2.pt2.top);
    if (top) {
      r2.pt2.top = { ...top };
      r1.pt1.top = { ...top };
    }
    const bottom = lineIntersection(r1.pt1.bottom, r1.pt2.bottom, r2.pt1.bottom, r2.pt2.bottom);
    if (bottom) {
      r2.pt2.bottom = { ...bottom };
      r1.pt1.bottom = { ...bottom };
    }
  }

  /** W3DRoadBuffer::rotateAbout: rotates a point about center. */
  private rotateAbout(pt: Vec, center: Vec, angle: number): Vec {
    const offset = sub(pt, center);
    return add(pt, sub(rotate(offset, angle), offset));
  }

  /** W3DRoadBuffer::insertCurveSegmentAt: curve pieces at the corner of 2 segments. */
  private insertCurveSegmentAt(ndx1: number, ndx2: number): void {
    const DOT_LIMIT = 0.5; // If the dot product of the new line is less than this, abort.
    const r1 = this.roads[ndx1]!;
    const r2 = this.roads[ndx2]!;
    const radius = r1.curveRadius * r1.scale;
    const originalPt = { ...r1.pt1.loc };
    if (r1.uniqueID !== r2.uniqueID) return;
    const dir1 = normalize(sub(r1.pt2.loc, r1.pt1.loc));
    const dir2 = normalize(sub(r2.pt2.loc, r2.pt1.loc));
    const curSin = dot(dir1, dir2);
    // pr1-pr4 are the ends (pr1→pr2 then pr3→pr4) ordered so the corner turns right.
    let pr1: RoadPt;
    let pr2: RoadPt;
    let pr3: RoadPt;
    let pr4: RoadPt;
    if (crossZ(dir1, dir2) > 0) {
      pr1 = r1.pt1;
      pr2 = r1.pt2;
      pr3 = r2.pt1;
      pr4 = r2.pt2;
    } else {
      pr4 = r1.pt1;
      pr3 = r1.pt2;
      pr2 = r2.pt1;
      pr1 = r2.pt2;
    }
    const line1 = normalize(sub(pr2.loc, pr1.loc));
    const line2 = normalize(sub(pr4.loc, pr3.loc));
    const angle = Math.acos(Math.min(1, Math.max(-1, curSin)));
    const count = angle / (PI / 6); // number of 30 degree steps.
    if (count < 0.9 || r1.pt1.isAngled) {
      this.miter(ndx1, ndx2);
      return;
    }

    // Vector3::Rotate_Z(-PI/2).
    const offset1 = mul(vec(line1.y, -line1.x), radius);
    const offset2 = mul(vec(line2.y, -line2.x), radius);
    const center = lineIntersection(add(pr1.loc, offset1), add(pr2.loc, offset1), add(pr3.loc, offset2), add(pr4.loc, offset2));
    if (!center) return;
    r2.pt2.last = true;
    // Where the curve meets each line: the feet of the perpendiculars from its center.
    const pInt1 = lineIntersection(center, sub(center, offset2), pr3.loc, pr4.loc) ?? center;
    const pInt3 = lineIntersection(center, sub(center, offset1), pr1.loc, pr2.loc) ?? center;
    // Make sure the lines didn't clip out of existence.
    if (dot(line2, sub(pInt1, pr3.loc)) < DOT_LIMIT || dot(line1, sub(pr2.loc, pInt3)) < DOT_LIMIT) {
      pr1.loc = { ...originalPt };
      pr4.loc = { ...originalPt };
      this.miter(ndx1, ndx2);
      return;
    }
    pr4.loc = { ...pInt1 };
    const step = -PI / 6; // -30 degrees.
    let pt2 = pr4.loc;
    let direction = sub(pr3.loc, pt2);
    // offset = normal of the vector from pt1 to pt2.
    const centerOfCurve = add(mul(normalize(vec(-direction.y, direction.x)), r1.curveRadius * r1.scale), pt2);
    pt2 = this.rotateAbout(pt2, centerOfCurve, step);
    direction = rotate(direction, step);
    let pt1 = add(pt2, direction);
    this.addCurve(pt2, pt1, r1);
    if (count > 2) {
      for (let i = 2; i < count; i++) {
        direction = rotate(direction, step);
        pt2 = this.rotateAbout(pt2, centerOfCurve, step);
        pt1 = add(pt2, direction);
        this.addCurve(pt2, pt1, r1);
      }
    }
    pr1.loc = { ...pInt3 };
    r1.pt1.last = true;
    if (count > 1) {
      pt2 = pr1.loc;
      pt1 = sub(add(pr1.loc, pr1.loc), pr2.loc);
      this.addCurve(pt2, pt1, r1);
    }

    // Recalculate top & bottom.
    const n1 = mul(normalize(vec(-(r1.pt2.loc.y - r1.pt1.loc.y), r1.pt2.loc.x - r1.pt1.loc.x)), (r1.scale * r1.widthInTexture) / 2);
    r1.pt1.top = add(r1.pt1.loc, n1);
    r1.pt1.bottom = sub(r1.pt1.loc, n1);
    const n2 = mul(normalize(vec(-(r2.pt2.loc.y - r2.pt1.loc.y), r2.pt2.loc.x - r2.pt1.loc.x)), (r2.scale * r2.widthInTexture) / 2);
    r2.pt2.top = add(r2.pt2.loc, n2);
    r2.pt2.bottom = sub(r2.pt2.loc, n2);
  }

  /** Appends one 30 degree CURVE piece from loc1 heading toward loc2. */
  private addCurve(loc1: Vec, loc2: Vec, from: RoadSegment): void {
    const piece = this.addPiece(CURVE, loc1, loc2, from);
    if (piece) piece.curveRadius = from.curveRadius;
  }

  // ---------------------------------------------------------------------------------------------
  // Cross-type joins
  // ---------------------------------------------------------------------------------------------

  /** W3DRoadBuffer::findCrossTypeJoinVector: a different road type's segment under loc. */
  private findCrossTypeJoinVector(loc: Vec, joinVector: { v: Vec }, uniqueID: number): number {
    for (const r of this.roads) {
      // we only want different road types, and only join to straight line segments.
      if (r.uniqueID === uniqueID || r.type !== SEGMENT) continue;
      const loc1 = r.pt1.loc;
      const loc2 = r.pt2.loc;
      const half = r.scale / 2;
      const lo = vec(Math.min(loc1.x, loc2.x) - half, Math.min(loc1.y, loc2.y) - half);
      const hi = vec(Math.max(loc1.x, loc2.x) + half, Math.max(loc1.y, loc2.y) + half);
      if (loc.x < lo.x || loc.y < lo.y || loc.x > hi.x || loc.y > hi.y) continue;
      const dist = length(sub(closestOnSegment(loc1, loc2, loc), loc));
      if (dist < r.scale * 0.55) {
        const roadVec = sub(loc2, loc1);
        joinVector.v = rotate(roadVec, xpSign(roadVec, joinVector.v) === 1 ? PI / 2 : -PI / 2);
        return r.uniqueID;
      }
    }
    return 0;
  }

  /** W3DRoadBuffer::adjustStacking: puts the top road type above the bottom one. */
  private adjustStacking(topUniqueID: number, bottomUniqueID: number): void {
    const top = this.roadTypes.find((t) => t.uniqueID === topUniqueID);
    const bottom = this.roadTypes.find((t) => t.uniqueID === bottomUniqueID);
    if (!top || !bottom) return;
    if (top.stacking > bottom.stacking) return; // It's already on top.
    const newStacking = bottom.stacking;
    for (const t of this.roadTypes) {
      if (t.stacking > newStacking) t.stacking++;
    }
    top.stacking = newStacking + 1;
  }

  /** W3DRoadBuffer::insertCrossTypeJoins: alpha blend caps at open ends flagged as joins. */
  private insertCrossTypeJoins(): void {
    const numRoadSegments = this.roads.length;
    for (let i = 0; i < numRoadSegments; i++) {
      const r = this.roads[i]!;
      let loc1: Vec;
      let loc2: Vec;
      let isPt1 = false;
      if (r.pt2.count === 0 && r.pt2.isJoin) {
        loc1 = r.pt2.loc;
        loc2 = r.pt1.loc;
      } else if (r.pt1.count === 0 && r.pt1.isJoin) {
        loc1 = r.pt1.loc;
        loc2 = r.pt2.loc;
        isPt1 = true;
      } else {
        continue;
      }
      const roadVector = normalize(sub(loc2, loc1));
      const joinVector = { v: roadVector };
      const otherID = this.findCrossTypeJoinVector(loc1, joinVector, r.uniqueID);
      if (!otherID) joinVector.v = mul(joinVector.v, 100);
      const roadNormal = vec(-roadVector.y, roadVector.x);
      const joinNormal = vec(-joinVector.v.y, joinVector.v.x);
      const halfWidth = (r.scale * r.widthInTexture) / 2;
      const joinEnd = add(joinNormal, loc1);

      let top = r.pt1.top;
      const edge1 = mul(roadNormal, halfWidth);
      const pInt1 = lineIntersection(loc1, joinEnd, add(loc1, edge1), add(loc2, edge1));
      if (pInt1) {
        if (isPt1) {
          r.pt1.top = { ...pInt1 };
          top = r.pt1.top;
        } else {
          r.pt2.bottom = { ...pInt1 };
          top = r.pt2.bottom;
        }
      }
      let bottom = r.pt1.bottom;
      const pInt2 = lineIntersection(loc1, joinEnd, sub(loc1, edge1), sub(loc2, edge1));
      if (pInt2) {
        if (isPt1) {
          r.pt1.bottom = { ...pInt2 };
          bottom = r.pt1.bottom;
        } else {
          r.pt2.top = { ...pInt2 };
          bottom = r.pt2.top;
        }
      }
      const scaleAdjustment = length(sub(bottom, top)) / (r.scale * r.widthInTexture);
      if (otherID) this.adjustStacking(r.uniqueID, otherID);
      const piece = this.addPiece(ALPHA_JOIN, loc1, add(loc1, joinVector.v), r, r.scale * scaleAdjustment);
      if (piece) piece.pt1.count = 0;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Geometry
  // ---------------------------------------------------------------------------------------------

  /** W3DRoadBuffer::preloadRoadsInVertexAndIndexBuffers: builds every piece's mesh. */
  private preloadRoadsInVertexAndIndexBuffers(): void {
    for (const r of this.roads) {
      switch (r.type) {
        case SEGMENT:
          this.preloadRoadSegment(r);
          break;
        case CURVE:
          this.loadCurve(r, r.pt1.loc, r.pt2.loc, r.scale);
          break;
        case THREE_WAY_Y:
          this.loadY(r, r.pt1.loc, r.pt2.loc, r.scale);
          break;
        case THREE_WAY_H:
        case THREE_WAY_H_FLIP:
          this.loadH(r, r.pt1.loc, r.pt2.loc, r.type === THREE_WAY_H_FLIP, r.scale);
          break;
        case TEE:
        case FOUR_WAY:
          this.loadTee(r, r.pt1.loc, r.pt2.loc, r.type === FOUR_WAY, r.scale);
          break;
        case ALPHA_JOIN:
          this.loadAlphaJoin(r, r.pt1.loc, r.pt2.loc, r.scale);
          break;
      }
    }
  }

  /** The unit road vector and normal of a piece, (1,0)/(0,1) when it is too short. */
  private static pieceAxes(loc1: Vec, loc2: Vec): { roadVector: Vec; roadNormal: Vec } {
    const rv = sub(loc2, loc1);
    if (Math.abs(rv.x) < MIN_ROAD_SEGMENT && Math.abs(rv.y) < MIN_ROAD_SEGMENT) {
      return { roadVector: vec(1, 0), roadNormal: vec(0, 1) };
    }
    return { roadVector: normalize(rv), roadNormal: normalize(vec(-rv.y, rv.x)) };
  }

  /** W3DRoadBuffer::preloadRoadSegment: a straight section from the texture's top strip. */
  private preloadRoadSegment(r: RoadSegment): void {
    const roadVector = sub(r.pt2.loc, r.pt1.loc);
    const roadNormal = mul(normalize(vec(-roadVector.y, roadVector.x)), (r.widthInTexture * r.scale) / 2);
    const corners: Corners = { bottomLeft: r.pt1.bottom, topLeft: r.pt1.top, bottomRight: r.pt2.bottom, topRight: r.pt2.top };
    this.loadFloat4PtSection(r, r.pt1.loc, roadNormal, roadVector, corners, 0, 85 / 512, r.scale, r.scale);
  }

  /** W3DRoadBuffer::loadCurve: a 30 degree curve piece (radius 1.5, or 0.5 when tight). */
  private loadCurve(r: RoadSegment, loc1: Vec, loc2: Vec, scale: number): void {
    const tight = r.curveRadius === TIGHT_CORNER_RADIUS;
    const uOffset = 4 / 512;
    const vOffset = tight ? 425 / 512 : 255 / 512;
    const rv0 = sub(loc2, loc1);
    const roadVector = mul(normalize(rv0), scale);
    const roadNormal = mul(normalize(vec(-rv0.y, rv0.x)), Math.abs((r.widthInTexture * scale) / 2));
    // Tweak a little.
    const k = tight ? 0.5 : 1;
    const out = tight ? 0.2 : 0.4;
    const inner = tight ? 0.1 : 0.2;
    let bottomLeft = sub(loc1, roadNormal);
    let bottomRight = add(bottomLeft, mul(roadVector, k));
    let topRight = add(bottomRight, mul(roadNormal, 2));
    let topLeft = add(bottomLeft, mul(roadNormal, 2));
    bottomRight = add(add(bottomRight, mul(roadVector, 0.1)), mul(roadNormal, out));
    bottomLeft = sub(sub(bottomLeft, mul(roadNormal, inner)), mul(roadVector, 0.02));
    topLeft = sub(topLeft, mul(roadVector, 0.02));
    topRight = add(sub(topRight, mul(roadVector, 0.4)), mul(roadNormal, out));
    this.loadFloat4PtSection(r, loc1, roadNormal, roadVector, { bottomLeft, bottomRight, topLeft, topRight }, uOffset, vOffset, scale, scale);
  }

  /** W3DRoadBuffer::loadTee: a square tee (or 4 way) intersection piece. */
  private loadTee(r: RoadSegment, loc1: Vec, loc2: Vec, is4Way: boolean, scale: number): void {
    const uOffset = 425 / 512;
    const vOffset = is4Way ? 425 / 512 : 255 / 512;
    const teeFactor = (scale * TEE_WIDTH_ADJUSTMENT) / 2;
    const left = (r.widthInTexture * scale) / 2;
    this.loadFloatSection(r, loc1, sub(loc2, loc1), teeFactor, left, teeFactor, uOffset, vOffset, scale);
  }

  /** W3DRoadBuffer::loadAlphaJoin: the alpha faded cap where a road ends on another type. */
  private loadAlphaJoin(r: RoadSegment, loc1: Vec, loc2: Vec, scale: number): void {
    const axes = RoadBuffer.pieceAxes(loc1, loc2);
    const uScale = r.widthInTexture;
    const roadVector = mul(axes.roadVector, (scale * 48) / 128); // we just want 48 pixels.
    const roadNormal = mul(axes.roadNormal, uScale * (1 + 8 / 128)); // we want 8 extra pixels.
    const topLeft = sub(add(loc1, mul(roadNormal, 0.5)), mul(roadVector, 0.65));
    const bottomLeft = sub(topLeft, roadNormal);
    const corners: Corners = { topLeft, bottomLeft, bottomRight: add(bottomLeft, roadVector), topRight: add(topLeft, roadVector) };
    this.loadFloat4PtSection(r, loc1, roadNormal, roadVector, corners, 106 / 512, 425 / 512, scale, uScale);
  }

  /** W3DRoadBuffer::loadY: a Y intersection piece. */
  private loadY(r: RoadSegment, loc1: Vec, loc2: Vec, scale: number): void {
    const axes = RoadBuffer.pieceAxes(loc1, loc2);
    const roadVector = mul(axes.roadVector, scale * 1.59);
    const roadNormal = mul(axes.roadNormal, scale);
    const topLeft = sub(add(loc1, mul(roadNormal, 0.29)), mul(roadVector, 0.5));
    const bottomLeft = sub(topLeft, mul(roadNormal, 1.08));
    const corners: Corners = { topLeft, bottomLeft, bottomRight: add(bottomLeft, roadVector), topRight: add(topLeft, roadVector) };
    this.loadFloat4PtSection(r, loc1, roadNormal, roadVector, corners, 255 / 512, 226 / 512, scale, scale);
  }

  /** W3DRoadBuffer::loadH: a slanted (h shaped) tee piece. */
  private loadH(r: RoadSegment, loc1: Vec, loc2: Vec, flip: boolean, scale: number): void {
    const axes = RoadBuffer.pieceAxes(loc1, loc2);
    const roadVector = mul(axes.roadVector, scale);
    let roadNormal = mul(axes.roadNormal, scale * 1.35);
    const halfWidth = mul(roadVector, r.widthInTexture / 2);
    const bottomLeft = sub(sub(loc1, mul(roadNormal, flip ? 0.2 : 0.8)), halfWidth);
    const width = add(halfWidth, mul(roadVector, 1.2));
    const bottomRight = add(bottomLeft, width);
    const corners: Corners = { bottomLeft, bottomRight, topRight: add(bottomRight, roadNormal), topLeft: add(bottomLeft, roadNormal) };
    if (flip) roadNormal = neg(roadNormal);
    this.loadFloat4PtSection(r, loc1, roadNormal, roadVector, corners, 202 / 512, 364 / 512, scale, scale);
  }

  /** W3DRoadBuffer::loadFloatSection: a rectangle around loc, `left` back and `right` ahead. */
  private loadFloatSection(
    r: RoadSegment,
    loc: Vec,
    roadVector: Vec,
    halfHeight: number,
    left: number,
    right: number,
    uOffset: number,
    vOffset: number,
    scale: number,
  ): void {
    const roadNormal = mul(normalize(vec(-roadVector.y, roadVector.x)), Math.abs(halfHeight));
    let rv = mul(normalize(roadVector), right);
    const roadLeft = mul(normalize(rv), left);
    rv = add(rv, roadLeft);
    const leftCenter = sub(loc, roadLeft);
    const bottomLeft = sub(leftCenter, roadNormal);
    const bottomRight = add(bottomLeft, rv);
    const corners: Corners = {
      bottomLeft,
      bottomRight,
      topRight: add(bottomRight, mul(roadNormal, 2)),
      topLeft: add(bottomLeft, mul(roadNormal, 2)),
    };
    this.loadFloat4PtSection(r, loc, roadNormal, rv, corners, uOffset, vOffset, scale, scale);
  }

  /** BaseHeightMapRenderObjClass::getMaxCellHeight: the highest corner of the cell under (x, y). */
  private maxCellHeight(x: number, y: number): number {
    const { width, height, border, heights } = this.map;
    let iX = Math.trunc(x / CELL) + border;
    let iY = Math.trunc(y / CELL) + border;
    if (iX < 0) iX = 0;
    if (iY < 0) iY = 0;
    if (iX >= width - 1) iX = width - 2;
    if (iY >= height - 1) iY = height - 2;
    const k = iX + iY * width;
    return Math.max(heights[k]!, heights[k + 1]!, heights[k + width + 1]!, heights[k + width]!) * HEIGHT_SCALE;
  }

  /**
   * W3DRoadBuffer::loadFloat4PtSection: the quadrilateral `corners` as a strip of columns one
   * height-map cell apart, each column lifted to the highest cell corner under it plus
   * FLOAT_AMOUNT, dropping columns that a straight line between their neighbours already
   * follows (within MAX_ERROR). `loc` is where u == uOffset and v == vOffset; the texture
   * scale is 4 world units per texel repeat (u / (scale * 4)).
   */
  private loadFloat4PtSection(
    r: RoadSegment,
    loc: Vec,
    roadNormalIn: Vec,
    roadVectorIn: Vec,
    corners: Corners,
    uOffset: number,
    vOffset: number,
    uScale: number,
    vScale: number,
  ): void {
    const roadLen = length(roadVectorIn);
    const halfHeight = length(roadNormalIn);
    const roadNormal = normalize(roadNormalIn);
    const roadVector = normalize(roadVectorIn);
    const uCount = Math.max(2, Math.trunc(roadLen / CELL) + 1);
    const vCount = Math.min(MAX_ROWS, Math.max(2, Math.trunc((2 * halfHeight) / CELL) + 1));

    const origin = corners.bottomLeft;
    const uVector1 = sub(corners.bottomRight, corners.bottomLeft);
    const vVector1 = sub(corners.topLeft, corners.bottomLeft);
    const vVector2 = sub(corners.topRight, corners.bottomRight);
    const uVector2 = add(sub(corners.topRight, corners.topLeft), sub(vVector1, vVector2));

    const mesh: SegMesh = { positions: [], uvs: [], indices: [] };
    const emit = (p: [number, number, number]): number => {
      const cx = p[0] - loc.x;
      const cy = p[1] - loc.y;
      const V = roadNormal.x * cx + roadNormal.y * cy;
      const U = roadVector.x * cx + roadVector.y * cy;
      mesh.positions.push(p[0], p[1], p[2] + FLOAT_AMOUNT);
      mesh.uvs.push(uOffset + U / (uScale * 4), vOffset - V / (vScale * 4));
      return mesh.positions.length / 3 - 1;
    };

    const empty = (): Column => ({ deleted: true, bottom: [0, 0, 0], top: [0, 0, 0], uIndex: 0, index0: -1, index1: -1 });
    let prevColumn = empty();
    let curColumn = empty();
    let nextColumn = empty();
    for (let i = 0; i <= uCount; i++) {
      const iFactor = i / (uCount - 1);
      const iBarFactor = 1 - iFactor;
      if (i < uCount) {
        nextColumn = { deleted: false, bottom: [0, 0, 0], top: [0, 0, 0], uIndex: i, index0: -1, index1: -1 };
        let maxHeight = this.minHeight;
        for (let j = 0; j < vCount; j++) {
          const jFactor = j / (vCount - 1);
          const jBarFactor = 1 - jFactor;
          const x =
            origin.x + uVector1.x * jBarFactor * iFactor + uVector2.x * jFactor * iFactor + vVector1.x * iBarFactor * jFactor + vVector2.x * iFactor * jFactor;
          const y =
            origin.y + uVector1.y * jBarFactor * iFactor + uVector2.y * jFactor * iFactor + vVector1.y * iBarFactor * jFactor + vVector2.y * iFactor * jFactor;
          maxHeight = Math.max(maxHeight, this.maxCellHeight(x, y));
          if (j === 0) nextColumn.bottom = [x, y, 0];
          if (j === vCount - 1) nextColumn.top = [x, y, 0];
        }
        // The column collapses to its two edge vertices at the highest height under it.
        nextColumn.bottom[2] = maxHeight;
        nextColumn.top[2] = maxHeight;
        if (i < 2) {
          curColumn = nextColumn;
        } else {
          // (The engine weights prev by (cur - prev) and next by (next - cur); kept as is.)
          const span = nextColumn.uIndex - prevColumn.uIndex;
          const wPrev = curColumn.uIndex - prevColumn.uIndex;
          const wNext = nextColumn.uIndex - curColumn.uIndex;
          const z0 = (prevColumn.bottom[2] * wPrev + nextColumn.bottom[2] * wNext) / span;
          if (z0 >= curColumn.bottom[2] && z0 < curColumn.bottom[2] + MAX_ERROR) {
            const z1 = (prevColumn.top[2] * wPrev + nextColumn.top[2] * wNext) / span;
            if (z1 >= curColumn.top[2] && z1 < curColumn.top[2] + MAX_ERROR) curColumn.deleted = true;
          }
        }
      }
      if (!curColumn.deleted && i !== 1) {
        // Write out the vertices, then the two triangles back to the previous column.
        curColumn.index0 = emit(curColumn.bottom);
        curColumn.index1 = emit(curColumn.top);
        if (i > 1) {
          mesh.indices.push(prevColumn.index1, prevColumn.index0, curColumn.index0);
          mesh.indices.push(prevColumn.index1, curColumn.index0, curColumn.index1);
          prevColumn = curColumn;
        } else if (i === 0) {
          prevColumn = curColumn;
        }
      }
      curColumn = nextColumn;
    }
    r.mesh = mesh;
  }
}

const vertexShader = /* glsl */ `
  #include <common>
  #include <shadowmap_pars_vertex>
  out vec3 vWorld;
  out vec3 vNormal;
  out vec2 vUv;
  void main() {
    vWorld = position;
    vNormal = normal;
    vUv = uv;
    vec3 transformedNormal = normalMatrix * normal;
    vec4 worldPosition = modelMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * viewMatrix * worldPosition;
    #include <shadowmap_vertex>
  }
`;

/**
 * RoadShader2Stage (ST_ROAD_BASE_NOISE12): the road texture modulated by the terrain's static
 * vertex lighting, then by the cloud and light maps, alpha blended onto the terrain. The
 * lighting, playable-area darkening and shroud are the terrain shader's (terrain.ts).
 */
const fragmentShader = /* glsl */ `
  precision highp float;

  #include <common>
  #include <packing>
  #include <lights_pars_begin>
  #include <shadowmap_pars_fragment>
  #include <shadowmask_pars_fragment>

  uniform sampler2D map;
  uniform float border;
  uniform vec3 ambient;
  uniform vec3 diffuse;
  uniform vec3 lightDir;
  uniform vec2 playable;
  uniform sampler2D shroud;
  uniform vec2 gridSize;
  uniform sampler2D cloudMap;
  uniform sampler2D noiseMap;
  uniform vec2 cloudOffset;

  in vec3 vWorld;
  in vec3 vNormal;
  in vec2 vUv;
  layout(location = 0) out highp vec4 fragColor;

  void main() {
    vec4 color = texture(map, vUv);
    vec3 n = normalize(vNormal);
    float mask = getShadowMask();
    vec3 lit = ambient * mix(0.62, 1.0, mask) + diffuse * max(dot(n, -lightDir), 0.0) * mask;
    vec2 inside = step(vec2(0.0), vWorld.xy) * step(vWorld.xy, playable);
    float playableMask = mix(0.45, 1.0, inside.x * inside.y);
    vec2 g = vWorld.xy / ${CELL.toFixed(1)} + border;
    float fog = texture(shroud, g / gridSize).r;
    vec2 st = vWorld.xy * ${(1 / ((63 * 10) / 2)).toFixed(8)};
    vec3 clouds = texture(cloudMap, st + cloudOffset).rgb * texture(noiseMap, st).rgb;
    fragColor = linearToOutputTexel(vec4(color.rgb * lit * clouds * playableMask * fog, color.a));
  }
`;

const WHITE = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
WHITE.needsUpdate = true;

/**
 * The terrain normal at the height sample nearest (x, y): RoadSegment::updateSegLighting takes
 * each road vertex's diffuse from that sample's static terrain lighting.
 */
function sampleNormal(map: GameMap, x: number, y: number, out: number[]): void {
  const { width: w, height: h, border, heights } = map;
  const height = (i: number, j: number): number => heights[Math.min(Math.max(j, 0), h - 1) * w + Math.min(Math.max(i, 0), w - 1)]! * HEIGHT_SCALE;
  const i = Math.trunc(x / CELL + 0.5) + border;
  const j = Math.trunc(y / CELL + 0.5) + border;
  const nx = height(i - 1, j) - height(i + 1, j);
  const ny = height(i, j - 1) - height(i, j + 1);
  const nz = 2 * CELL;
  const len = Math.hypot(nx, ny, nz);
  out.push(nx / len, ny / len, nz / len);
}

/**
 * Builds the map's roads (W3DRoadBuffer::loadRoads + drawRoads): one static mesh per road type
 * holding all its pieces in the engine's draw order (segments, curves, tees, 4-ways, Ys, hs,
 * joins), the types drawn by stacking order after the terrain. Pass the terrain's `shading` so
 * the roads share its fog of war, cloud and light maps (they then follow `terrain.setShroud`
 * and `terrain.setCloudMaps` with no work of their own); without it they draw fully revealed.
 */
export async function buildRoads(
  map: GameMap,
  rules: Rules,
  loadTexture: (name: string) => Promise<THREE.Texture>,
  shading?: TerrainShading,
): Promise<THREE.Group> {
  const group = new THREE.Group();
  group.name = 'roads';
  const buffer = new RoadBuffer(map, rules);
  buffer.loadRoads();

  const light = map.lighting.terrain[0]!;
  const shared = shading ?? {
    shroud: { value: WHITE },
    cloudMap: { value: WHITE },
    noiseMap: { value: WHITE },
    cloudOffset: { value: new THREE.Vector2() },
  };
  const uniformsFor = (texture: THREE.Texture): Record<string, THREE.IUniform> => ({
    ...THREE.UniformsUtils.clone(THREE.UniformsLib.lights),
    map: { value: texture },
    border: { value: map.border },
    ambient: { value: new THREE.Vector3(...light.ambient) },
    diffuse: { value: new THREE.Vector3(...light.diffuse) },
    lightDir: { value: new THREE.Vector3(...light.direction).normalize() },
    playable: { value: new THREE.Vector2(map.playableWidth, map.playableHeight) },
    gridSize: { value: new THREE.Vector2(map.width, map.height) },
    shroud: shared.shroud,
    cloudMap: shared.cloudMap,
    noiseMap: shared.noiseMap,
    cloudOffset: shared.cloudOffset,
  });

  // drawRoads: stacking 0 upward, each stacking level in m_roadTypes order.
  const drawOrder = buffer.roadTypes.map((type, index) => ({ type, index })).sort((a, b) => a.type.stacking - b.type.stacking || a.index - b.index);
  const meshes = await Promise.all(
    drawOrder.map(async ({ type }, order) => {
      const positions: number[] = [];
      const uvs: number[] = [];
      const indices: number[] = [];
      // loadRoadsInVertexAndIndexBuffers: all pieces of this type, one TCorner kind at a time.
      for (let corner = SEGMENT; corner < NUM_JOINS; corner++) {
        for (const r of buffer.roads) {
          if (r.uniqueID !== type.uniqueID || r.type !== corner || !r.mesh) continue;
          const base = positions.length / 3;
          positions.push(...r.mesh.positions);
          uvs.push(...r.mesh.uvs);
          for (const k of r.mesh.indices) indices.push(base + k);
        }
      }
      if (!indices.length) return undefined;
      const normals: number[] = [];
      for (let k = 0; k < positions.length; k += 3) sampleNormal(map, positions[k]!, positions[k + 1]!, normals);
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
      geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      geometry.setIndex(positions.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(indices, 1) : new THREE.Uint16BufferAttribute(indices, 1));
      geometry.computeBoundingSphere();
      const texture = await loadTexture(type.texture);
      const material = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader,
        fragmentShader,
        lights: true,
        uniforms: uniformsFor(texture),
        transparent: true,
        blending: THREE.NormalBlending,
        depthWrite: false,
        // Both windings occur (flipped segments mirror their quads); the engine draws them all.
        side: THREE.DoubleSide,
        // The pieces float FLOAT_AMOUNT over the highest cell corner; keep them clear of the
        // terrain's depth where they sit flush on flat ground.
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -4,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = `road ${type.texture}`;
      mesh.receiveShadow = true;
      // Right after the terrain, before any other blended ground layer (decals, track marks).
      mesh.renderOrder = -1000 + order;
      return mesh;
    }),
  );
  for (const mesh of meshes) if (mesh) group.add(mesh);
  group.updateMatrixWorld(true);
  group.matrixAutoUpdate = false;
  return group;
}
