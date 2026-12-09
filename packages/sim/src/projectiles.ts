import { dcos, datan2, dsin } from './dmath.ts';
import { terrainHeight, type GameMap } from './map.ts';
import type { LocomotorTemplate, ProjectileFlight, ThingTemplate, WeaponTemplate } from './templates.ts';

/** GameData.ini Gravity (-64 dist/s²) per engine frame². */
const GRAVITY = -64 / 900;
/** MissileAIUpdate APPROACH_HEIGHT: position shots with a lock distance aim this far above the goal. */
const APPROACH_HEIGHT = 10;
const CELL = 10;

type Missile = Extract<ProjectileFlight, { kind: 'missile' }>;
type Dumb = Extract<ProjectileFlight, { kind: 'dumb' }>;

export const MissileState = { Launch: 0, AttackNoTurn: 1, Attack: 2, Kill: 3 } as const;
export type MissileState = (typeof MissileState)[keyof typeof MissileState];

/**
 * A projectile object in flight, stepped at the engine's 30 Hz.
 * Positions are world units; velocities are per engine frame.
 */
export interface Projectile {
  id: number;
  template: ThingTemplate;
  weapon: WeaponTemplate;
  owner: number;
  shooter: number;
  /** Launcher's container (a garrison or transport it fires from); never collided with. */
  shooterContainer: number;
  /** Intended victim, 0 for a position shot. */
  victim: number;
  damage: number;
  /** The object it detonated against, if any. */
  hit: number;
  /** Body health: point-defense lasers shoot projectiles down. */
  health: number;
  subdualDamage?: number;
  jammed?: boolean;
  /** Countermeasures: age (engine frames) at which it diverts to a flare; decoyed missiles do no damage. */
  decoyAt: number;
  noDamage: boolean;
  x: number;
  y: number;
  z: number;
  /** Position at the start of the current sim frame (client interpolation). */
  px: number;
  py: number;
  pz: number;
  /** Unit forward vector. */
  fx: number;
  fy: number;
  fz: number;
  age: number;
  // DumbProjectileBehavior
  path: number[];
  step: number;
  segments: number;
  speed: number;
  sx: number;
  sy: number;
  sz: number;
  ex: number;
  ey: number;
  ez: number;
  // MissileAIUpdate
  state: MissileState;
  stateAge: number;
  vx: number;
  vy: number;
  vz: number;
  fuelLeft: number;
  noTurnLeft: number;
  gx: number;
  gy: number;
  gz: number;
  tracking: boolean;
  armed: boolean;
  precise: boolean;
  maxSpeed: number;
  maxAccel: number;
}

/** What a projectile needs from the game each step. */
export interface ProjectileWorld {
  map: GameMap;
  objects: ReadonlyArray<ProjectileTarget>;
  get(id: number): ProjectileTarget | undefined;
  /** The countermeasure flare to divert to when decoyed (0: none). */
  decoyFor(victim: number): number;
}

export interface ProjectileTarget {
  id: number;
  owner: number;
  x: number;
  y: number;
  z: number;
  angle: number;
  dead: boolean;
  containedIn: number;
  template: ThingTemplate;
}

export type StepResult = 'fly' | 'detonate' | 'vanish';

const len3 = (x: number, y: number, z: number): number => Math.sqrt(x * x + y * y + z * z);

/** The victim's geometry centre (Geometry::getCenterPosition): halfway up its height. */
export function centerOf(t: ProjectileTarget): [number, number, number] {
  return [t.x, t.y, t.z + t.template.geometry.height / 2];
}

/** Rotates `cur` toward `goal` by at most `maxAngle` radians (tryToRotateVector3D). Returns [dir, angle]. */
function rotateToward(cx: number, cy: number, cz: number, gx: number, gy: number, gz: number, maxAngle: number): [number, number, number, number] {
  if (Math.abs(maxAngle) < 1e-6) return [cx, cy, cz, 0];
  let l = len3(cx, cy, cz) || 1;
  cx /= l;
  cy /= l;
  cz /= l;
  l = len3(gx, gy, gz) || 1;
  gx /= l;
  gy /= l;
  gz /= l;
  // Axis = cur × goal; angle from atan2(|cross|, dot) (deterministic, unlike acos).
  let ax = cy * gz - cz * gy;
  let ay = cz * gx - cx * gz;
  let az = cx * gy - cy * gx;
  const sinA = len3(ax, ay, az);
  const between = datan2(sinA, cx * gx + cy * gy + cz * gz);
  if (between <= maxAngle || sinA < 1e-9) return [gx, gy, gz, between];
  ax /= sinA;
  ay /= sinA;
  az /= sinA;
  // Rodrigues: v cosθ + (k × v) sinθ (k ⟂ v, so the k(k·v) term vanishes).
  const c = dcos(maxAngle);
  const s = dsin(maxAngle);
  return [cx * c + (ay * cz - az * cy) * s, cy * c + (az * cx - ax * cz) * s, cz * c + (ax * cy - ay * cx) * s, maxAngle];
}

/** estimateTerrainExtremesAlongLine: the highest ground between two points. */
function highestTerrain(map: GameMap, x0: number, y0: number, x1: number, y1: number): number {
  const d = Math.sqrt((x1 - x0) ** 2 + (y1 - y0) ** 2);
  const n = Math.max(1, Math.ceil(d / CELL));
  let top = -Infinity;
  for (let i = 0; i <= n; i++) {
    top = Math.max(top, terrainHeight(map, x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n));
  }
  return top;
}

/** BezierSegment::getApproximateLength (tolerance 1): subdivide until the hull is tight. */
function bezierLength(p: number[], depth = 0): number {
  const d = (i: number, j: number): number => len3(p[j * 3]! - p[i * 3]!, p[j * 3 + 1]! - p[i * 3 + 1]!, p[j * 3 + 2]! - p[i * 3 + 2]!);
  const chord = d(0, 3);
  const hull = d(0, 1) + d(1, 2) + d(2, 3);
  if (hull - chord > 1 && depth < 12) {
    const a: number[] = [];
    const b: number[] = [];
    for (let k = 0; k < 3; k++) {
      const p0 = p[k]!;
      const p1 = p[3 + k]!;
      const p2 = p[6 + k]!;
      const p3 = p[9 + k]!;
      const q0 = (p0 + p1) / 2;
      const q1 = (p1 + p2) / 2;
      const q2 = (p2 + p3) / 2;
      const r0 = (q0 + q1) / 2;
      const r1 = (q1 + q2) / 2;
      const m = (r0 + r1) / 2;
      a[k] = p0;
      a[3 + k] = q0;
      a[6 + k] = r0;
      a[9 + k] = m;
      b[k] = m;
      b[3 + k] = r1;
      b[6 + k] = q2;
      b[9 + k] = p3;
    }
    return bezierLength(a, depth + 1) + bezierLength(b, depth + 1);
  }
  return (chord + hull) / 2;
}

/** DumbProjectileBehavior::calcFlightPath: control points over the terrain, sampled at uniform t. */
function calcFlightPath(p: Projectile, f: Dumb, map: GameMap, recount: boolean): void {
  const dx = p.ex - p.sx;
  const dy = p.ey - p.sy;
  const dz = p.ez - p.sz;
  const top = Math.max(highestTerrain(map, p.sx, p.sy, p.ex, p.ey), p.sz, p.ez);
  const cp = [
    p.sx, p.sy, p.sz,
    p.sx + dx * f.firstIndent, p.sy + dy * f.firstIndent, top + f.firstHeight,
    p.sx + dx * f.secondIndent, p.sy + dy * f.secondIndent, top + f.secondHeight,
    p.ex, p.ey, p.ez,
  ];
  // The indents run along the full 3D line; only their x/y are used.
  void dz;
  if (recount) {
    p.segments = Math.max(1, Math.ceil(bezierLength(cp) / p.speed));
  }
  const n = p.segments;
  p.path.length = 0;
  for (let i = 0; i < n; i++) {
    const t = n <= 1 ? 0 : i / (n - 1);
    const u = 1 - t;
    const b0 = u * u * u;
    const b1 = 3 * u * u * t;
    const b2 = 3 * u * t * t;
    const b3 = t * t * t;
    for (let k = 0; k < 3; k++) {
      p.path.push(b0 * cp[k]! + b1 * cp[3 + k]! + b2 * cp[6 + k]! + b3 * cp[9 + k]!);
    }
  }
}

/**
 * Creates a projectile at the launch point aimed at a victim (or a ground point).
 * `facing` is the launcher's barrel heading (radians) for missiles' initial direction.
 */
export function launchProjectile(
  id: number,
  template: ThingTemplate,
  weapon: WeaponTemplate,
  owner: number,
  shooter: number,
  shooterContainer: number,
  launch: [number, number, number],
  facing: number,
  victim: ProjectileTarget | undefined,
  aim: [number, number, number],
  damage: number,
  map: GameMap,
  /** Launch bone heading (world space) when it isn't simply the barrel facing. */
  dir?: [number, number, number],
): Projectile | undefined {
  const flight = template.flight;
  if (!flight) return undefined;
  const [x, y, z] = launch;
  const p: Projectile = {
    id, template, weapon, owner, shooter, shooterContainer, victim: victim?.id ?? 0, damage, hit: 0, health: template.initialHealth || 1, decoyAt: 0, noDamage: false,
    x, y, z, px: x, py: y, pz: z, fx: dcos(facing), fy: dsin(facing), fz: 0, age: 0,
    path: [], step: 0, segments: 0, speed: 0, sx: x, sy: y, sz: z, ex: aim[0], ey: aim[1], ez: aim[2],
    state: MissileState.Launch, stateAge: 0, vx: 0, vy: 0, vz: 0, fuelLeft: Infinity, noTurnLeft: 0,
    gx: aim[0], gy: aim[1], gz: aim[2], tracking: false, armed: false, precise: false, maxSpeed: 0, maxAccel: 0,
  };
  if (flight.kind === 'dumb') {
    if (victim) [p.ex, p.ey, p.ez] = centerOf(victim);
    // ScaleWeaponSpeed: speed scales from MinWeaponSpeed at minimum range to WeaponSpeed at max.
    let speed = weapon.speed === Infinity ? 999999 : weapon.speed;
    if (weapon.scaleSpeed) {
      const range = Math.sqrt((p.ex - x) ** 2 + (p.ey - y) ** 2);
      const ratio = (range - weapon.minRange) / Math.max(1e-3, weapon.range - weapon.minRange);
      speed = ratio * (speed - weapon.minSpeed) + weapon.minSpeed;
    }
    p.speed = Math.max(0.01, speed / 30);
    calcFlightPath(p, flight, map, true);
    if (p.path.length >= 6) orientAlong(p, 0, 1);
    p.armed = true;
    return p;
  }
  const loco = template.locomotor;
  p.maxSpeed = (loco?.speed ?? 0) / 30;
  p.maxAccel = (loco?.acceleration ?? 0) / 900;
  let initial = flight.initialVelocity;
  if (flight.useWeaponSpeed && weapon.speed !== Infinity) {
    initial = weapon.speed / 30;
    p.maxSpeed = initial;
    p.maxAccel = initial;
  }
  if (dir) {
    const l = len3(dir[0], dir[1], dir[2]) || 1;
    [p.fx, p.fy, p.fz] = [dir[0] / l, dir[1] / l, dir[2] / l];
  } else {
    // Pitch the nose up by twice the climb gradient to an elevated goal.
    const xy = Math.max(1, Math.sqrt((aim[0] - x) ** 2 + (aim[1] - y) ** 2));
    const zFactor = aim[2] - z > 0 ? (aim[2] - z) / xy : 0;
    const fz = 2 * zFactor;
    const l = len3(p.fx, p.fy, fz);
    p.fx /= l;
    p.fy /= l;
    p.fz = fz / l;
  }
  if (initial > 0) {
    p.vx = p.fx * initial;
    p.vy = p.fy * initial;
    p.vz = p.fz * initial;
  }
  if (victim && flight.follow) {
    p.tracking = true;
    [p.gx, p.gy, p.gz] = [victim.x, victim.y, victim.z];
  } else {
    // A coordinate shot: no intended victim, only the collide mask applies.
    p.victim = 0;
    p.gz += flight.lockDistance > 0 ? APPROACH_HEIGHT : 0;
  }
  p.noTurnLeft = flight.noTurnDistance;
  return p;
}

function orientAlong(p: Projectile, i: number, j: number): void {
  const dx = p.path[j * 3]! - p.path[i * 3]!;
  const dy = p.path[j * 3 + 1]! - p.path[i * 3 + 1]!;
  const dz = p.path[j * 3 + 2]! - p.path[i * 3 + 2]!;
  const l = len3(dx, dy, dz);
  if (l > 1e-6) {
    p.fx = dx / l;
    p.fy = dy / l;
    p.fz = dz / l;
  }
}

/** One engine frame (1/30 s) of flight. Collisions are checked by the caller. */
export function stepProjectile(p: Projectile, world: ProjectileWorld): StepResult {
  p.age++;
  const flight = p.template.flight!;
  return flight.kind === 'dumb' ? stepDumb(p, flight, world) : stepMissile(p, flight, world);
}

function stepDumb(p: Projectile, f: Dumb, world: ProjectileWorld): StepResult {
  if (p.age >= f.lifespan || p.step >= p.segments) return 'detonate';
  if (p.victim && f.adjustPerFrame > 0) {
    const v = world.get(p.victim);
    if (v && !v.dead) {
      const [cx, cy, cz] = centerOf(v);
      const dx = cx - p.ex;
      const dy = cy - p.ey;
      const dz = cz - p.ez;
      const moved = len3(dx, dy, dz);
      if (moved * moved > 0.1) {
        const k = Math.min(moved, f.adjustPerFrame) / moved;
        p.ex += dx * k;
        p.ey += dy * k;
        p.ez += dz * k;
        calcFlightPath(p, f, world.map, false);
      }
    }
  }
  const i = p.step;
  p.x = p.path[i * 3]!;
  p.y = p.path[i * 3 + 1]!;
  p.z = p.path[i * 3 + 2]!;
  if (p.segments > 1) orientAlong(p, i > 0 ? i - 1 : 0, i > 0 ? i : 1);
  p.step++;
  return 'fly';
}

function switchState(p: Projectile, s: MissileState): void {
  if (p.state !== s) {
    p.state = s;
    p.stateAge = 0;
  }
}

function stepMissile(p: Projectile, f: Missile, world: ProjectileWorld): StepResult {
  const loco = p.template.locomotor;
  p.stateAge++;
  if (p.decoyAt && p.age >= p.decoyAt) {
    // MissileAIUpdate: divert to the victim's closest recent flare; the warhead is now harmless.
    p.decoyAt = 0;
    p.noDamage = true;
    const flare = world.decoyFor(p.victim);
    if (flare) {
      p.victim = flare;
      p.tracking = true;
    }
  }
  if (p.state >= MissileState.AttackNoTurn && p.noTurnLeft > 0) {
    // Distance flown since the last frame counts against DistanceToTravelBeforeTurning.
    p.noTurnLeft -= len3(p.x - p.sx, p.y - p.sy, p.z - p.sz);
  }
  p.sx = p.x;
  p.sy = p.y;
  p.sz = p.z;
  const victim = p.tracking ? world.get(p.victim) : undefined;
  if (p.tracking && (!victim || victim.dead)) {
    // airborneTargetGone: run out of gas and quietly disappear.
    return 'vanish';
  }
  if (victim) {
    p.gx = victim.x;
    p.gy = victim.y;
    p.gz = victim.z;
  }
  let accel = 0;
  let turn = 0;
  let braking = false;
  if (p.state === MissileState.Launch) {
    if (p.stateAge > f.ignition) {
      // IgnitionState: arm the warhead and start the fuel clock.
      p.armed = true;
      p.fuelLeft = f.fuel > 0 ? f.fuel : Infinity;
      switchState(p, MissileState.AttackNoTurn);
      accel = p.maxAccel;
    }
  } else if (p.state === MissileState.Kill) {
    if (p.fuelLeft <= 0) {
      if (f.detonateOnNoFuel) return 'detonate';
      return 'vanish';
    }
    accel = p.maxAccel;
    turn = Infinity;
    braking = true;
  } else {
    if (p.fuelLeft <= 0) {
      if (f.detonateOnNoFuel) return 'detonate';
    } else {
      accel = p.maxAccel;
      turn = p.state === MissileState.Attack ? Infinity : 0;
    }
    if (f.lockDistance > 0) {
      let lock = p.tracking ? f.lockDistance : f.lockDistance * 0.5;
      lock *= lock;
      const d2 = (p.gx - p.x) ** 2 + (p.gy - p.y) ** 2;
      if (d2 < lock) {
        switchState(p, MissileState.Kill);
        braking = true;
        turn = Infinity;
      }
    }
    if (loco && loco.preferredHeight > 0 && (p.gx - p.x) ** 2 + (p.gy - p.y) ** 2 < f.diveDistance * f.diveDistance) {
      p.precise = true;
    }
    if (p.noTurnLeft <= 0 && p.state === MissileState.AttackNoTurn) switchState(p, MissileState.Attack);
  }
  if (p.fuelLeft !== Infinity) p.fuelLeft--;
  if (loco) thrust(p, loco, world.map, accel, turn === Infinity ? loco.turnRate / 30 : 0, braking);
  // PhysicsBehavior: gravity, integrate (braking projectiles "cheat" straight at the goal instead).
  p.vz += GRAVITY;
  if (braking) {
    const dx = p.gx - p.x;
    const dy = p.gy - p.y;
    const dz = p.gz - p.z;
    const d = len3(dx, dy, dz);
    const v = Math.min(d, Math.max(CELL / 30, len3(p.vx, p.vy, p.vz)));
    if (d <= Math.max(v, p.maxSpeed) || d < 1e-3) {
      p.x = p.gx;
      p.y = p.gy;
      p.z = p.gz;
      return 'detonate';
    }
    p.x += (dx / d) * v;
    p.y += (dy / d) * v;
    p.z += (dz / d) * v;
  } else {
    p.x += p.vx;
    p.y += p.vy;
    p.z += p.vz;
  }
  return 'fly';
}

/** Locomotor::moveTowardsPositionThrust + calcDirectionToApplyThrust, per engine frame. */
function thrust(p: Projectile, loco: LocomotorTemplate, map: GameMap, maxAccel: number, maxTurn: number, braking: boolean): void {
  const maxSpeed = Math.max(0.01, p.maxSpeed);
  const minSpeed = loco.minSpeed / 30;
  const desired = Math.min(maxSpeed, Math.max(minSpeed, maxSpeed));
  const forward = p.vx * p.fx + p.vy * p.fy + p.vz * p.fz;
  let gz = p.gz;
  if (loco.preferredHeight !== 0 && !p.precise) {
    const want = loco.preferredHeight + terrainHeight(map, p.x, p.y);
    gz = p.z + (want - p.z) * loco.block.num('PreferredHeightDamping', 1);
  }
  const delta = desired - forward;
  // Missiles have no braking: always thrust at full acceleration.
  // What direction must we thrust in to swing our velocity onto the goal?
  let tx = p.gx - p.x;
  let ty = p.gy - p.y;
  let tz = gz - p.z;
  const dist = len3(tx, ty, tz);
  let dx = p.fx;
  let dy = p.fy;
  let dz = p.fz;
  if (dist > 1e-3) {
    const cvx = p.vx;
    const cvy = p.vy;
    const cvz = p.vz + GRAVITY;
    const vmag = len3(cvx, cvy, cvz);
    const denom = vmag * vmag - maxAccel * maxAccel;
    let solved = false;
    if (Math.abs(denom) > 1e-6) {
      let t = (dist * (vmag + maxAccel)) / denom;
      const t2 = (dist * (vmag - maxAccel)) / denom;
      if (t >= 0 || t2 >= 0) {
        if (t < 0 || (t2 >= 0 && t2 < t)) t = t2;
        if (Math.abs(t) > 1e-6) {
          dx = tx / t - cvx;
          dy = ty / t - cvy;
          dz = tz / t - cvz;
          solved = len3(dx, dy, dz) > 1e-9;
        }
      }
    }
    if (!solved) {
      dx = tx;
      dy = ty;
      dz = tz;
    }
  }
  const thrustAngle = maxTurn > 0 ? (loco.block.num('MaxThrustAngle', 0) * Math.PI) / 180 : 0;
  const [ax, ay, az, used] = rotateToward(p.fx, p.fy, p.fz, dx, dy, dz, thrustAngle);
  // Orient toward the velocity (braking: toward the goal, three times as fast).
  let ox = p.vx;
  let oy = p.vy;
  let oz = p.vz;
  let turn = maxTurn;
  if (braking) {
    ox = tx;
    oy = ty;
    oz = p.gz - p.z;
    turn *= 3;
  }
  if (len3(ox, oy, oz) > 1e-6 && turn > 0) {
    const [nx, ny, nz] = rotateToward(p.fx, p.fy, p.fz, ox, oy, oz, turn);
    p.fx = nx;
    p.fy = ny;
    p.fz = nz;
  }
  if (delta !== 0 || used !== 0) {
    const damping = Math.min(1, Math.max(0, maxAccel / maxSpeed));
    p.vx += ax * maxAccel - p.vx * damping;
    p.vy += ay * maxAccel - p.vy * damping;
    p.vz += az * maxAccel - p.vz * damping;
  }
  void tx;
  void ty;
}

/** Whether a projectile at its current position touches an object's geometry. */
export function touches(p: Projectile, o: ProjectileTarget): boolean {
  const g = o.template.geometry;
  const r = p.template.geometry.major;
  if (p.z > o.z + g.height + r || p.z < o.z - r) return false;
  const dx = p.x - o.x;
  const dy = p.y - o.y;
  if (!g.box) {
    const reach = g.major + r;
    return dx * dx + dy * dy <= reach * reach;
  }
  // Box: test in the object's frame.
  const c = dcos(o.angle);
  const s = dsin(o.angle);
  const lx = dx * c + dy * s;
  const ly = -dx * s + dy * c;
  return Math.abs(lx) <= g.major + r && Math.abs(ly) <= g.minor + r;
}

/** MissileAIUpdate::projectileHandleCollision(NULL): ground hits above and away from the goal pass. */
export function groundHitCounts(p: Projectile): boolean {
  if (p.template.flight?.kind !== 'missile') return true;
  if (!p.armed) return false;
  const above = p.z - p.gz;
  return !(above > CELL && len3(p.x - p.gx, p.y - p.gy, above) > 3 * CELL);
}
