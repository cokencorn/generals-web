import { bridgeAt, CELL, HEIGHT_SCALE, type GameMap } from './map.ts';

/** Even-odd point-in-polygon test (exact arithmetic on map coordinates). */
function insidePolygon(x: number, y: number, pts: Array<{ x: number; y: number }>): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i]!;
    const b = pts[j]!;
    if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

export interface Point {
  x: number;
  y: number;
}

/**
 * Pathfinder::getRadiusAndCenter: a unit's footprint in path cells — `r` cells either side,
 * centred on a cell (odd width) or on a cell corner (even width), at most 5×5.
 */
export function unitFootprint(boundingRadius: number): { r: number; center: boolean } {
  let diameter = 2 * boundingRadius;
  if (diameter > CELL && diameter < 2 * CELL) diameter = 2 * CELL;
  let r = Math.floor(diameter / CELL + 0.3);
  let center = false;
  if (r === 0) r = 1;
  if (r & 1) center = true;
  r = Math.floor(r / 2);
  if (r > 2) {
    r = 2;
    center = true;
  }
  return { r, center };
}

/** The unit a path is searched for, and how it regards the units in its way. */
export interface PathUnit {
  id: number;
  r: number;
  center: boolean;
  /** 0 = ignore (self, crushable, ignored obstacle), 1 = ally, 2 = enemy it can't crush. */
  relation(otherId: number): 0 | 1 | 2;
}

/** COST_DIAGONAL × 3 in unit-cell terms (orthogonal step = 1). */
const UNIT_COST = 3 * Math.SQRT2;

/**
 * Ground passability grid (one cell per height-map cell, CELL world units) and A* search.
 * Blocked = cliff, outside the playable area, or covered by a structure footprint.
 * All arithmetic is exact (integers, + - * / sqrt), so paths are identical on every client.
 */
export class PathGrid {
  readonly width: number;
  readonly height: number;
  private readonly border: number;
  private readonly cliff: Uint8Array;
  /** Cells on a bridge deck (no building there). */
  private readonly bridge: Uint8Array;
  /** Number of structures covering each cell (footprints may overlap while placing). */
  private readonly occupied: Uint16Array;
  /** PathfindCell posUnit / UNIT_PRESENT_MOVING / goalUnit, rebuilt every sim frame. */
  private readonly posUnit: Int32Array;
  private readonly posMoving: Uint8Array;
  private readonly goalUnit: Int32Array;
  // A* scratch buffers, reused between searches.
  private readonly gScore: Float64Array;
  private readonly parent: Int32Array;
  private readonly stamp: Uint32Array;
  private readonly closed: Uint32Array;
  private search = 0;
  private readonly heap: number[] = [];
  private readonly heapF: number[] = [];

  constructor(map: GameMap) {
    this.width = map.width;
    this.height = map.height;
    this.border = map.border;
    const size = map.width * map.height;
    this.cliff = new Uint8Array(size);
    const minX = map.border;
    const minY = map.border;
    const maxX = map.border + map.playableWidth / CELL;
    const maxY = map.border + map.playableHeight / CELL;
    for (let j = 0; j < map.height; j++) {
      for (let i = 0; i < map.width; i++) {
        const inside = i >= minX && i < maxX - 1 && j >= minY && j < maxY - 1;
        this.cliff[j * map.width + i] = !inside || map.cliffs[j * map.width + i] ? 1 : 0;
      }
    }
    // Submerged cells are impassable for ground units.
    for (const area of map.water) {
      const level = area.points[0]?.z ?? 0;
      for (let j = 0; j < map.height; j++) {
        for (let i = 0; i < map.width; i++) {
          const cx = (i - map.border + 0.5) * CELL;
          const cy = (j - map.border + 0.5) * CELL;
          if (map.heights[j * map.width + i]! * HEIGHT_SCALE < level && insidePolygon(cx, cy, area.points)) {
            this.cliff[j * map.width + i] = 1;
          }
        }
      }
    }
    // Bridge decks are walkable whatever lies below (their own pathfinding layer in the engine).
    this.bridge = new Uint8Array(size);
    for (let j = 0; j < map.height; j++) {
      for (let i = 0; i < map.width; i++) {
        const cx = (i - map.border + 0.5) * CELL;
        const cy = (j - map.border + 0.5) * CELL;
        if (map.bridgeCells[j * map.width + i] && bridgeAt(map, cx, cy)) {
          this.bridge[j * map.width + i] = 1;
          const inside = i >= minX && i < maxX - 1 && j >= minY && j < maxY - 1;
          if (inside) this.cliff[j * map.width + i] = 0;
        }
      }
    }
    this.occupied = new Uint16Array(size);
    this.posUnit = new Int32Array(size);
    this.posMoving = new Uint8Array(size);
    this.goalUnit = new Int32Array(size);
    this.gScore = new Float64Array(size);
    this.parent = new Int32Array(size);
    this.stamp = new Uint32Array(size);
    this.closed = new Uint32Array(size);
  }

  cellOf(x: number, y: number): number {
    const i = Math.floor(x / CELL) + this.border;
    const j = Math.floor(y / CELL) + this.border;
    if (i < 0 || j < 0 || i >= this.width || j >= this.height) {
      return -1;
    }
    return j * this.width + i;
  }

  centerOf(cell: number): Point {
    const i = cell % this.width;
    const j = (cell - i) / this.width;
    return { x: (i - this.border + 0.5) * CELL, y: (j - this.border + 0.5) * CELL };
  }

  isBlocked(cell: number): boolean {
    return cell < 0 || this.cliff[cell] !== 0 || this.occupied[cell] !== 0;
  }

  /** Group routes reserve the original six-cell corridor instead of a point path. */
  private blockedForDiameter(cell: number, diameter: number): boolean {
    if (diameter <= 1) return this.isBlocked(cell);
    if (cell < 0) return true;
    return !this.eachFootprint(cell, Math.floor(diameter / 2), diameter % 2 === 1, (c) => !this.isBlocked(c));
  }

  isBridge(cell: number): boolean {
    return cell >= 0 && this.bridge[cell] !== 0;
  }

  isCliff(cell: number): boolean {
    return cell < 0 || this.cliff[cell] !== 0;
  }

  isOccupied(cell: number): boolean {
    return cell >= 0 && this.occupied[cell] !== 0;
  }

  blockedAt(x: number, y: number): boolean {
    return this.isBlocked(this.cellOf(x, y));
  }

  /** Cells whose centers fall inside a (rotated) footprint. `cos/sin` of the object's angle. */
  footprintCells(x: number, y: number, cos: number, sin: number, box: boolean, major: number, minor: number): number[] {
    const reach = box ? Math.sqrt(major * major + minor * minor) : major;
    const out: number[] = [];
    const i0 = Math.floor((x - reach) / CELL);
    const i1 = Math.floor((x + reach) / CELL);
    const j0 = Math.floor((y - reach) / CELL);
    const j1 = Math.floor((y + reach) / CELL);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const cx = (i + 0.5) * CELL - x;
        const cy = (j + 0.5) * CELL - y;
        let inside: boolean;
        if (box) {
          const lx = cx * cos + cy * sin;
          const ly = -cx * sin + cy * cos;
          inside = lx >= -major && lx <= major && ly >= -minor && ly <= minor;
        } else {
          inside = cx * cx + cy * cy <= major * major;
        }
        const gi = i + this.border;
        const gj = j + this.border;
        if (inside && gi >= 0 && gj >= 0 && gi < this.width && gj < this.height) {
          out.push(gj * this.width + gi);
        }
      }
    }
    return out;
  }

  occupy(cells: number[], delta: 1 | -1): void {
    for (const c of cells) {
      this.occupied[c] = Math.max(0, this.occupied[c]! + delta);
    }
  }

  // ---------------------------------------------------------------------------------------
  // Units in the pathfinder (Pathfinder::updatePos / updateGoal)
  // ---------------------------------------------------------------------------------------

  /** Forgets all unit positions and goals (they are re-marked every frame). */
  clearUnits(): void {
    this.posUnit.fill(0);
    this.posMoving.fill(0);
    this.goalUnit.fill(0);
  }

  /** The anchor cell of a footprint at a world position (worldToCell, half a cell over for even widths). */
  anchorOf(x: number, y: number, center: boolean): number {
    return this.cellOf(center ? x : x + CELL / 2, center ? y : y + CELL / 2);
  }

  /** Calls `fn` for each cell of the footprint anchored at `anchor` (off-map cells as -1). */
  private eachFootprint(anchor: number, r: number, center: boolean, fn: (cell: number) => boolean | void): boolean {
    const ai = anchor % this.width;
    const aj = (anchor - ai) / this.width;
    const above = r + (center ? 1 : 0);
    for (let j = aj - r; j < aj + above; j++) {
      for (let i = ai - r; i < ai + above; i++) {
        const c = i < 0 || j < 0 || i >= this.width || j >= this.height ? -1 : j * this.width + i;
        if (fn(c) === false) return false;
      }
    }
    return true;
  }

  /** UNIT_PRESENT_FIXED / UNIT_PRESENT_MOVING over the unit's footprint. */
  markUnit(x: number, y: number, r: number, center: boolean, id: number, moving: boolean): void {
    const anchor = this.anchorOf(x, y, center);
    if (anchor < 0) return;
    this.eachFootprint(anchor, r, center, (c) => {
      if (c < 0) return;
      this.posUnit[c] = id;
      this.posMoving[c] = moving ? 1 : 0;
    });
  }

  /** UNIT_GOAL over the footprint at the unit's destination. */
  markGoal(x: number, y: number, r: number, center: boolean, id: number): void {
    const anchor = this.anchorOf(x, y, center);
    if (anchor < 0) return;
    this.eachFootprint(anchor, r, center, (c) => {
      if (c >= 0) this.goalUnit[c] = id;
    });
  }

  /**
   * Pathfinder::checkForMovement for a footprint: an enemy standing there that can't be
   * crushed blocks it; standing allies and nearby moving allies only make it dearer.
   */
  private unitsAt(anchor: number, u: PathUnit): { blocked: boolean; allyFixed: boolean; allyMoving: boolean } {
    let blocked = false;
    let allyFixed = false;
    let allyMoving = false;
    this.eachFootprint(anchor, u.r, u.center, (c) => {
      if (c < 0) {
        blocked = true;
        return false;
      }
      const id = this.posUnit[c]!;
      if (id === 0 || id === u.id) return;
      const rel = u.relation(id);
      if (rel === 0) return;
      if (this.posMoving[c]) {
        if (rel === 1) allyMoving = true;
        return;
      }
      if (rel === 2) blocked = true;
      else allyFixed = true;
    });
    return { blocked, allyFixed, allyMoving };
  }

  /** Whether a unit's footprint anchored at `anchor` is on passable ground. */
  private footprintPassable(anchor: number, u: PathUnit): boolean {
    return this.eachFootprint(anchor, u.r, u.center, (c) => !this.isBlocked(c));
  }

  /**
   * Pathfinder::checkDestination: nobody else's goal there, and nobody standing there who
   * would stay in the way (enemies it can crush don't count).
   */
  private destinationFree(anchor: number, u: PathUnit): boolean {
    return this.eachFootprint(anchor, u.r, u.center, (c) => {
      if (c < 0 || this.isBlocked(c)) return false;
      const goal = this.goalUnit[c]!;
      if (goal !== 0 && goal !== u.id && u.relation(goal) !== 0) return false;
      const pos = this.posUnit[c]!;
      if (pos !== 0 && pos !== u.id && !this.posMoving[c] && u.relation(pos) !== 0) return false;
    });
  }

  /** World point a footprint anchored at `anchor` stands on. */
  private anchorPoint(anchor: number, center: boolean): Point {
    const i = anchor % this.width;
    const j = (anchor - i) / this.width;
    const off = center ? CELL / 2 : 0;
    return { x: (i - this.border) * CELL + off, y: (j - this.border) * CELL + off };
  }

  /**
   * Pathfinder::adjustDestination: the nearest spot to (x, y) (spiralling out) where this unit
   * fits without taking another unit's goal, so a group spreads out instead of piling up.
   */
  adjustDestination(x: number, y: number, u: PathUnit, maxRadius = 12): Point | undefined {
    const anchor = this.anchorOf(x, y, u.center);
    if (anchor < 0) return undefined;
    if (this.destinationFree(anchor, u)) return this.anchorPoint(anchor, u.center);
    const ai = anchor % this.width;
    const aj = (anchor - ai) / this.width;
    for (let r = 1; r <= maxRadius; r++) {
      let best = -1;
      let bestD = Infinity;
      for (let dj = -r; dj <= r; dj++) {
        for (let di = -r; di <= r; di++) {
          if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
          const i = ai + di;
          const j = aj + dj;
          if (i < 0 || j < 0 || i >= this.width || j >= this.height) continue;
          const c = j * this.width + i;
          const d = di * di + dj * dj;
          if (d < bestD && this.destinationFree(c, u)) {
            bestD = d;
            best = c;
          }
        }
      }
      if (best >= 0) return this.anchorPoint(best, u.center);
    }
    return undefined;
  }

  /**
   * Pathfinder::getMoveAwayFromPath: the nearest free spot (spiralling out, never the start
   * cell) the unit can stand on and the caller accepts.
   */
  findSpotNear(x: number, y: number, u: PathUnit, maxRadius: number, accept: (x: number, y: number) => boolean): Point | undefined {
    const anchor = this.anchorOf(x, y, u.center);
    if (anchor < 0) return undefined;
    const ai = anchor % this.width;
    const aj = (anchor - ai) / this.width;
    for (let r = 1; r <= maxRadius; r++) {
      let best: Point | undefined;
      let bestD = Infinity;
      for (let dj = -r; dj <= r; dj++) {
        for (let di = -r; di <= r; di++) {
          if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
          const i = ai + di;
          const j = aj + dj;
          if (i < 0 || j < 0 || i >= this.width || j >= this.height) continue;
          const d = di * di + dj * dj;
          if (d >= bestD) continue;
          const c = j * this.width + i;
          if (!this.destinationFree(c, u)) continue;
          const p = this.anchorPoint(c, u.center);
          if (!accept(p.x, p.y) || !this.lineClear(x, y, p.x, p.y)) continue;
          bestD = d;
          best = p;
        }
      }
      if (best) return best;
    }
    return undefined;
  }

  /**
   * Straight-line check that also respects standing units (isLinePassable with units
   * considered): the unit's footprint is sampled along the line.
   */
  lineClearFor(ax: number, ay: number, bx: number, by: number, u: PathUnit): boolean {
    if (!this.lineClear(ax, ay, bx, by)) return false;
    const dx = bx - ax;
    const dy = by - ay;
    const steps = Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / (CELL / 2));
    const start = this.anchorOf(ax, ay, u.center);
    for (let s = 1; s <= steps; s++) {
      const anchor = this.anchorOf(ax + (dx * s) / steps, ay + (dy * s) / steps, u.center);
      if (anchor < 0) return false;
      if (anchor === start) continue;
      const m = this.unitsAt(anchor, u);
      if (m.blocked || m.allyFixed) return false;
    }
    return true;
  }

  /** Nearest passable cell to `cell` (ring search), or -1. */
  nearestOpen(cell: number, maxRadius = 40): number {
    if (cell >= 0 && !this.isBlocked(cell)) {
      return cell;
    }
    const ci = cell % this.width;
    const cj = (cell - ci) / this.width;
    for (let r = 1; r <= maxRadius; r++) {
      let best = -1;
      let bestD = Infinity;
      for (let dj = -r; dj <= r; dj++) {
        for (let di = -r; di <= r; di++) {
          if (Math.max(Math.abs(di), Math.abs(dj)) !== r) {
            continue;
          }
          const i = ci + di;
          const j = cj + dj;
          if (i < 0 || j < 0 || i >= this.width || j >= this.height) {
            continue;
          }
          const c = j * this.width + i;
          const d = di * di + dj * dj;
          if (!this.isBlocked(c) && d < bestD) {
            bestD = d;
            best = c;
          }
        }
      }
      if (best >= 0) {
        return best;
      }
    }
    return -1;
  }

  /** Straight walk check between two points over passable cells (supercover sampling). */
  lineClear(ax: number, ay: number, bx: number, by: number, diameter = 1): boolean {
    const dx = bx - ax;
    const dy = by - ay;
    const steps = Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / (CELL / 3));
    for (let s = 1; s <= steps; s++) {
      if (this.blockedForDiameter(this.cellOf(ax + (dx * s) / steps, ay + (dy * s) / steps), diameter)) {
        return false;
      }
    }
    return true;
  }

  /**
   * A* from (sx, sy) to (tx, ty). Returns smoothed world waypoints (excluding the start),
   * or an empty list when unreachable. The goal snaps to the nearest open cell.
   */
  findPath(sx: number, sy: number, tx: number, ty: number, maxExpansions = 40000, unit?: PathUnit, diameter = 1): Point[] {
    const blocked = (cell: number): boolean => this.blockedForDiameter(cell, diameter);
    const nearest = (cell: number, radius = 40): number => {
      if (!blocked(cell)) return cell;
      const point = this.centerOf(cell);
      for (let r = 1; r <= radius; r++) for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) {
        if (Math.max(Math.abs(i), Math.abs(j)) !== r) continue;
        const candidate = this.cellOf(point.x + i * CELL, point.y + j * CELL);
        if (!blocked(candidate)) return candidate;
      }
      return -1;
    };
    let start = this.cellOf(sx, sy);
    if (start < 0) {
      return [];
    }
    if (blocked(start)) {
      start = diameter === 1 ? this.nearestOpen(start, 6) : nearest(start, 6);
      if (start < 0) {
        return [];
      }
    }
    const goal = diameter === 1 ? this.nearestOpen(this.cellOf(tx, ty)) : nearest(this.cellOf(tx, ty));
    if (goal < 0) {
      return [];
    }
    if (goal === start) {
      return [{ x: tx, y: ty }];
    }
    if ((unit ? this.lineClearFor(sx, sy, tx, ty, unit) : this.lineClear(sx, sy, tx, ty, diameter)) && !blocked(this.cellOf(tx, ty))) {
      return [{ x: tx, y: ty }];
    }
    const si = start % this.width;
    const sj = (start - si) / this.width;

    const w = this.width;
    const id = ++this.search;
    const gi = goal % w;
    const gj = (goal - gi) / w;
    const heuristic = (c: number): number => {
      const ci = c % w;
      const dx = Math.abs(ci - gi);
      const dy = Math.abs((c - ci) / w - gj);
      return (dx + dy) + (Math.SQRT2 - 2) * Math.min(dx, dy);
    };
    this.heap.length = 0;
    this.heapF.length = 0;
    this.stamp[start] = id;
    this.gScore[start] = 0;
    this.parent[start] = -1;
    this.push(start, heuristic(start));

    let found = false;
    let bestCell = start;
    let bestH = heuristic(start);
    let expansions = 0;
    while (this.heap.length > 0 && expansions++ < maxExpansions) {
      const current = this.pop();
      if (this.closed[current] === id) {
        continue;
      }
      this.closed[current] = id;
      if (current === goal) {
        found = true;
        break;
      }
      const h = heuristic(current);
      if (h < bestH) {
        bestH = h;
        bestCell = current;
      }
      const ci = current % w;
      const cj = (current - ci) / w;
      for (let d = 0; d < 8; d++) {
        const di = NEIGHBOR_DI[d]!;
        const dj = NEIGHBOR_DJ[d]!;
        const ni = ci + di;
        const nj = cj + dj;
        if (ni < 0 || nj < 0 || ni >= w || nj >= this.height) {
          continue;
        }
        const next = nj * w + ni;
        if (blocked(next) || this.closed[next] === id) {
          continue;
        }
        // No corner cutting past blocked cells.
        if (di !== 0 && dj !== 0 && (blocked(cj * w + ni) || blocked(nj * w + ci))) {
          continue;
        }
        let g = this.gScore[current]! + (di !== 0 && dj !== 0 ? Math.SQRT2 : 1);
        if (unit) {
          // Units in the way (checkForMovement): relaxed right around the start so a unit
          // squeezed among others can still get out (m_isTunneling).
          const near = Math.max(Math.abs(ni - si), Math.abs(nj - sj));
          const m = this.unitsAt(next, unit);
          if (m.blocked && near > unit.r + 1) continue;
          if (m.allyFixed) g += UNIT_COST;
          if (m.allyMoving && near < 10) g += UNIT_COST;
        }
        if (this.stamp[next] !== id || g < this.gScore[next]!) {
          this.stamp[next] = id;
          this.gScore[next] = g;
          this.parent[next] = current;
          this.push(next, g + heuristic(next));
        }
      }
    }

    const end = found ? goal : bestCell;
    const cells: number[] = [];
    for (let c = end; c !== -1; c = this.parent[c]!) {
      cells.push(c);
      if (c === start) {
        break;
      }
    }
    cells.reverse();
    const points = cells.map((c) => this.centerOf(c));
    if (found && !blocked(this.cellOf(tx, ty))) {
      points[points.length - 1] = { x: tx, y: ty };
    }
    return this.smooth({ x: sx, y: sy }, points, unit, diameter);
  }

  /** Drops waypoints that can be skipped with a clear straight line. */
  private smooth(start: Point, points: Point[], unit?: PathUnit, diameter = 1): Point[] {
    const out: Point[] = [];
    let anchor = start;
    let i = 0;
    const clear = (a: Point, b: Point): boolean => (unit ? this.lineClearFor(a.x, a.y, b.x, b.y, unit) : this.lineClear(a.x, a.y, b.x, b.y, diameter));
    while (i < points.length) {
      let j = points.length - 1;
      while (j > i && !clear(anchor, points[j]!)) {
        j--;
      }
      out.push(points[j]!);
      anchor = points[j]!;
      i = j + 1;
    }
    return out;
  }

  private push(cell: number, f: number): void {
    const heap = this.heap;
    const fs = this.heapF;
    let i = heap.length;
    heap.push(cell);
    fs.push(f);
    while (i > 0) {
      const p = (i - 1) >> 1;
      // Tie-break on cell index so ordering is fully deterministic.
      if (fs[p]! < f || (fs[p] === f && heap[p]! < cell)) {
        break;
      }
      heap[i] = heap[p]!;
      fs[i] = fs[p]!;
      i = p;
    }
    heap[i] = cell;
    fs[i] = f;
  }

  private pop(): number {
    const heap = this.heap;
    const fs = this.heapF;
    const top = heap[0]!;
    const lastCell = heap.pop()!;
    const lastF = fs.pop()!;
    if (heap.length > 0) {
      let i = 0;
      const n = heap.length;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        let mf = lastF;
        let mc = lastCell;
        if (l < n && (fs[l]! < mf || (fs[l] === mf && heap[l]! < mc))) {
          m = l;
          mf = fs[l]!;
          mc = heap[l]!;
        }
        if (r < n && (fs[r]! < mf || (fs[r] === mf && heap[r]! < mc))) {
          m = r;
        }
        if (m === i) {
          break;
        }
        heap[i] = heap[m]!;
        fs[i] = fs[m]!;
        i = m;
      }
      heap[i] = lastCell;
      fs[i] = lastF;
    }
    return top;
  }
}

const NEIGHBOR_DI = [1, -1, 0, 0, 1, 1, -1, -1];
const NEIGHBOR_DJ = [0, 0, 1, -1, 1, -1, 1, -1];
