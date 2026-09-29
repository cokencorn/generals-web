/**
 * ParticleSystem INI definitions (`particlesystem.ini`) parsed into flat templates.
 * Mirrors ParticleSystemTemplate::m_fieldParseTable in the original ParticleSys.cpp.
 * All time values stay in logic frames (30 per second), exactly as the original stores them.
 */
import type { RuleBlock } from '@gw/sim/rules.ts';

/** GameClientRandomVariable: every distribution the engine supports is effectively uniform. */
export interface RandomRange {
  lo: number;
  hi: number;
}

export function rand(r: RandomRange): number {
  return r.lo === r.hi ? r.lo : r.lo + Math.random() * (r.hi - r.lo);
}

export function randReal(lo: number, hi: number): number {
  return lo + Math.random() * (hi - lo);
}

/** ParticlePriorityType (ParticleSys.h). */
export const PRIORITY = {
  NONE: 0,
  WEAPON_EXPLOSION: 1,
  SCORCHMARK: 2,
  DUST_TRAIL: 3,
  BUILDUP: 4,
  DEBRIS_TRAIL: 5,
  UNIT_DAMAGE_FX: 6,
  DEATH_EXPLOSION: 7,
  SEMI_CONSTANT: 8,
  CONSTANT: 9,
  WEAPON_TRAIL: 10,
  AREA_EFFECT: 11,
  CRITICAL: 12,
  ALWAYS_RENDER: 13,
} as const;
export const NUM_PRIORITIES = 14;

/** ParticleShaderType. */
export const SHADER_NONE = 0;
export const SHADER_ADDITIVE = 1;
export const SHADER_ALPHA = 2;
export const SHADER_ALPHA_TEST = 3;
export const SHADER_MULTIPLY = 4;
const SHADER_NAMES = ['NONE', 'ADDITIVE', 'ALPHA', 'ALPHA_TEST', 'MULTIPLY'];

/** ParticleType. */
export const TYPE_PARTICLE = 1;
export const TYPE_DRAWABLE = 2;
export const TYPE_STREAK = 3;
export const TYPE_VOLUME_PARTICLE = 4;
export const TYPE_SMUDGE = 5;
const TYPE_NAMES = ['NONE', 'PARTICLE', 'DRAWABLE', 'STREAK', 'VOLUME_PARTICLE', 'SMUDGE'];

/** EmissionVelocityType. */
export const VEL_ORTHO = 1;
export const VEL_SPHERICAL = 2;
export const VEL_HEMISPHERICAL = 3;
export const VEL_CYLINDRICAL = 4;
export const VEL_OUTWARD = 5;
const VEL_NAMES = ['NONE', 'ORTHO', 'SPHERICAL', 'HEMISPHERICAL', 'CYLINDRICAL', 'OUTWARD'];

/** EmissionVolumeType. */
export const VOL_POINT = 1;
export const VOL_LINE = 2;
export const VOL_BOX = 3;
export const VOL_SPHERE = 4;
export const VOL_CYLINDER = 5;
const VOL_NAMES = ['NONE', 'POINT', 'LINE', 'BOX', 'SPHERE', 'CYLINDER'];

export const MAX_KEYFRAMES = 8;

export interface ParticleTemplate {
  readonly name: string;
  priority: number;
  isOneShot: boolean;
  shader: number;
  type: number;
  /** Texture name (PARTICLE/STREAK) or drawable name (DRAWABLE). */
  particleName: string;
  /** Heat-haze "smudge" particles (texture starts with SMUD): simulated but not drawn. */
  isSmudge: boolean;
  angleZ: RandomRange;
  angularRateZ: RandomRange;
  angularDamping: RandomRange;
  velDamping: RandomRange;
  gravity: number;
  slaveSystem: string;
  slavePosOffset: [number, number, number];
  attachedSystem: string;
  lifetime: RandomRange;
  systemLifetime: number;
  startSize: RandomRange;
  startSizeRate: RandomRange;
  sizeRate: RandomRange;
  sizeRateDamping: RandomRange;
  alphaKeys: RandomRange[];
  alphaFrames: Uint32Array;
  /** r,g,b (0..1) per keyframe, flattened. */
  colorKeys: Float32Array;
  colorFrames: Uint32Array;
  /** ColorScale, already divided by 255 like the ParticleSystem constructor does. */
  colorScale: RandomRange;
  burstDelay: RandomRange;
  burstCount: RandomRange;
  initialDelay: RandomRange;
  drift: [number, number, number];
  velocityType: number;
  /**
   * Emission velocity union (ParticleSystemInfo::m_emissionVelocity): slot 0 = ortho.x / spherical /
   * hemispherical / cylindrical.radial / outward.speed; slot 1 = ortho.y / cylindrical.normal /
   * outward.otherSpeed; slot 2 = ortho.z. Later INI fields overwrite shared slots like the C++ union.
   */
  vel: [RandomRange, RandomRange, RandomRange];
  volumeType: number;
  /**
   * Emission volume union: line.start (0..2) line.end (3..5); box.halfSize (0..2);
   * sphere.radius (0); cylinder.radius (0) cylinder.length (1).
   */
  vol: Float32Array;
  isHollow: boolean;
  isGroundAligned: boolean;
  isEmitAboveGroundOnly: boolean;
  isParticleUpTowardsEmitter: boolean;
}

function range(value: string | undefined): RandomRange {
  if (!value) {
    return { lo: 0, hi: 0 };
  }
  const parts = value.trim().split(/\s+/);
  const lo = parseFloat(parts[0] ?? '0') || 0;
  const hiText = parts[1];
  const hi = hiText === undefined ? lo : parseFloat(hiText) || 0;
  return { lo, hi };
}

function coord(value: string): [number, number, number] {
  const get = (axis: string): number => {
    const m = new RegExp(`${axis}:\\s*(-?[\\d.]+)`, 'i').exec(value);
    return m ? parseFloat(m[1]!) : 0;
  };
  return [get('X'), get('Y'), get('Z')];
}

function indexOf(names: readonly string[], value: string): number {
  const i = names.indexOf(value.trim().toUpperCase());
  return i < 0 ? 0 : i;
}

function bool(value: string): boolean {
  return /^(yes|true|1)/i.test(value.trim());
}

/** RGB keyframe `R:255 G:128 B:0 12` → [r, g, b] in 0..1 plus frame. */
function colorKey(value: string): { r: number; g: number; b: number; frame: number } {
  const get = (c: string): number => {
    const m = new RegExp(`${c}:\\s*(-?[\\d.]+)`, 'i').exec(value);
    return m ? parseFloat(m[1]!) : 0;
  };
  const frameMatch = /(-?[\d.]+)\s*$/.exec(value.trim());
  return { r: get('R') / 255, g: get('G') / 255, b: get('B') / 255, frame: frameMatch ? Math.trunc(parseFloat(frameMatch[1]!)) : 0 };
}

/** Parses a ParticleSystem block, applying fields in INI order (later wins, unions alias). */
export function parseParticleTemplate(name: string, block: RuleBlock): ParticleTemplate {
  const t: ParticleTemplate = {
    name,
    priority: PRIORITY.WEAPON_EXPLOSION,
    isOneShot: false,
    shader: SHADER_NONE,
    type: TYPE_PARTICLE,
    particleName: '',
    isSmudge: false,
    angleZ: { lo: 0, hi: 0 },
    angularRateZ: { lo: 0, hi: 0 },
    angularDamping: { lo: 0, hi: 0 },
    velDamping: { lo: 0, hi: 0 },
    gravity: 0,
    slaveSystem: '',
    slavePosOffset: [0, 0, 0],
    attachedSystem: '',
    lifetime: { lo: 0, hi: 0 },
    systemLifetime: 0,
    startSize: { lo: 0, hi: 0 },
    startSizeRate: { lo: 0, hi: 0 },
    sizeRate: { lo: 0, hi: 0 },
    sizeRateDamping: { lo: 0, hi: 0 },
    alphaKeys: Array.from({ length: MAX_KEYFRAMES }, () => ({ lo: 0, hi: 0 })),
    alphaFrames: new Uint32Array(MAX_KEYFRAMES),
    colorKeys: new Float32Array(MAX_KEYFRAMES * 3),
    colorFrames: new Uint32Array(MAX_KEYFRAMES),
    colorScale: { lo: 0, hi: 0 },
    burstDelay: { lo: 0, hi: 0 },
    burstCount: { lo: 0, hi: 0 },
    initialDelay: { lo: 0, hi: 0 },
    drift: [0, 0, 0],
    velocityType: 0,
    vel: [
      { lo: 0, hi: 0 },
      { lo: 0, hi: 0 },
      { lo: 0, hi: 0 },
    ],
    volumeType: 0,
    vol: new Float32Array(6),
    isHollow: false,
    isGroundAligned: false,
    isEmitAboveGroundOnly: false,
    isParticleUpTowardsEmitter: false,
  };

  for (const node of block.nodes) {
    if (node.length !== 2) {
      continue;
    }
    const key = node[0].toLowerCase();
    const value = node[1];
    const alpha = /^alpha([1-8])$/.exec(key);
    if (alpha) {
      const i = Number(alpha[1]) - 1;
      const parts = value.trim().split(/\s+/);
      t.alphaKeys[i] = { lo: parseFloat(parts[0] ?? '0') || 0, hi: parseFloat(parts[1] ?? '0') || 0 };
      t.alphaFrames[i] = Math.max(0, Math.trunc(parseFloat(parts[2] ?? '0') || 0));
      continue;
    }
    const color = /^color([1-8])$/.exec(key);
    if (color) {
      const i = Number(color[1]) - 1;
      const c = colorKey(value);
      t.colorKeys[i * 3] = c.r;
      t.colorKeys[i * 3 + 1] = c.g;
      t.colorKeys[i * 3 + 2] = c.b;
      t.colorFrames[i] = Math.max(0, c.frame);
      continue;
    }
    switch (key) {
      case 'priority':
        t.priority = indexOf(Object.keys(PRIORITY), value);
        break;
      case 'isoneshot':
        t.isOneShot = bool(value);
        break;
      case 'shader':
        t.shader = indexOf(SHADER_NAMES, value);
        break;
      case 'type':
        t.type = indexOf(TYPE_NAMES, value);
        break;
      case 'particlename':
        t.particleName = value.trim();
        break;
      case 'anglez':
        t.angleZ = range(value);
        break;
      case 'angularratez':
        t.angularRateZ = range(value);
        break;
      case 'angulardamping':
        t.angularDamping = range(value);
        break;
      case 'velocitydamping':
        t.velDamping = range(value);
        break;
      case 'gravity':
        t.gravity = parseFloat(value) || 0;
        break;
      case 'slavesystem':
        t.slaveSystem = value.trim();
        break;
      case 'slaveposoffset':
        t.slavePosOffset = coord(value);
        break;
      case 'perparticleattachedsystem':
        t.attachedSystem = value.trim();
        break;
      case 'lifetime':
        t.lifetime = range(value);
        break;
      case 'systemlifetime':
        t.systemLifetime = Math.max(0, Math.trunc(parseFloat(value) || 0));
        break;
      case 'size':
        t.startSize = range(value);
        break;
      case 'startsizerate':
        t.startSizeRate = range(value);
        break;
      case 'sizerate':
        t.sizeRate = range(value);
        break;
      case 'sizeratedamping':
        t.sizeRateDamping = range(value);
        break;
      case 'colorscale': {
        const r = range(value);
        t.colorScale = { lo: r.lo / 255, hi: r.hi / 255 };
        break;
      }
      case 'burstdelay':
        t.burstDelay = range(value);
        break;
      case 'burstcount':
        t.burstCount = range(value);
        break;
      case 'initialdelay':
        t.initialDelay = range(value);
        break;
      case 'driftvelocity':
        t.drift = coord(value);
        break;
      case 'velocitytype':
        t.velocityType = indexOf(VEL_NAMES, value);
        break;
      case 'velorthox':
      case 'velspherical':
      case 'velhemispherical':
      case 'velcylindricalradial':
      case 'veloutward':
        t.vel[0] = range(value);
        break;
      case 'velorthoy':
      case 'velcylindricalnormal':
      case 'veloutwardother':
        t.vel[1] = range(value);
        break;
      case 'velorthoz':
        t.vel[2] = range(value);
        break;
      case 'volumetype':
        t.volumeType = indexOf(VOL_NAMES, value);
        break;
      case 'vollinestart':
      case 'volboxhalfsize':
        t.vol.set(coord(value), 0);
        break;
      case 'vollineend':
        t.vol.set(coord(value), 3);
        break;
      case 'volsphereradius':
      case 'volcylinderradius':
        t.vol[0] = parseFloat(value) || 0;
        break;
      case 'volcylinderlength':
        t.vol[1] = parseFloat(value) || 0;
        break;
      case 'ishollow':
        t.isHollow = bool(value);
        break;
      case 'isgroundaligned':
        t.isGroundAligned = bool(value);
        break;
      case 'isemitabovegroundonly':
        t.isEmitAboveGroundOnly = bool(value);
        break;
      case 'isparticleuptowardsemitter':
        t.isParticleUpTowardsEmitter = bool(value);
        break;
      default:
        // Wind* fields: wind motion is not simulated.
        break;
    }
  }
  t.isSmudge = t.particleName.toUpperCase().startsWith('SMUD');
  return t;
}
