/**
 * FXList definitions (`fxlist.ini`) parsed into nugget lists. Mirrors the nugget classes and
 * their field parse tables in GameClient/FXList.cpp. Durations are converted to logic frames.
 */
import { RuleBlock } from '@gw/sim/rules.ts';
import type { RandomRange } from './template.ts';

const MSEC_PER_FRAME = 1000 / 30;

export interface ParticleNugget {
  kind: 'ParticleSystem';
  name: string;
  count: number;
  offset: [number, number, number];
  radius: RandomRange;
  height: RandomRange;
  /** InitialDelay in msec; negative = keep the particle system's own delay. */
  delay: RandomRange;
  rotateX: number;
  rotateY: number;
  rotateZ: number;
  orientToObject: boolean;
  ricochet: boolean;
  attachToObject: boolean;
  createAtGroundHeight: boolean;
  useCallersRadius: boolean;
}

export interface LightPulseNugget {
  kind: 'LightPulse';
  r: number;
  g: number;
  b: number;
  radius: number;
  radiusPercent: number;
  increaseFrames: number;
  decreaseFrames: number;
}

export interface ViewShakeNugget {
  kind: 'ViewShake';
  intensity: number;
}

export interface TerrainScorchNugget {
  kind: 'TerrainScorch';
  /** SCORCH_1..4 = 0..3, SHADOW_SCORCH = 4, RANDOM = -1. */
  type: number;
  radius: number;
}

export interface TracerNugget {
  kind: 'Tracer';
  /** Units per frame (0 = use the caller's speed). */
  speed: number;
  decayAt: number;
  length: number;
  width: number;
  r: number;
  g: number;
  b: number;
  probability: number;
}

export interface SoundNugget {
  kind: 'Sound';
  name: string;
}

export interface BonePosNugget {
  kind: 'FXListAtBonePos';
  fx: string;
  boneName: string;
  orientToBone: boolean;
}

export type FxNugget = ParticleNugget | LightPulseNugget | ViewShakeNugget | TerrainScorchNugget | TracerNugget | SoundNugget | BonePosNugget;

/** GlobalData Shake*Intensity defaults from gamedata.ini. */
const SHAKE_INTENSITY: Record<string, number> = {
  SUBTLE: 0.5,
  NORMAL: 1,
  STRONG: 2.5,
  SEVERE: 5,
  CINE_EXTREME: 7.5,
  CINE_INSANE: 10,
};

const SCORCH_TYPES: Record<string, number> = {
  SCORCH_1: 0,
  SCORCH_2: 1,
  SCORCH_3: 2,
  SCORCH_4: 3,
  SHADOW_SCORCH: 4,
  RANDOM: -1,
};

function num(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const n = parseFloat(value.trim().replace(/^[A-Za-z]+:\s*/, ''));
  if (Number.isNaN(n)) {
    return fallback;
  }
  return value.includes('%') ? n / 100 : n;
}

function range(value: string | undefined, fallback: number): RandomRange {
  if (value === undefined) {
    return { lo: fallback, hi: fallback };
  }
  const parts = value.trim().split(/\s+/);
  const lo = parseFloat(parts[0] ?? '');
  const hi = parseFloat(parts[1] ?? '');
  const l = Number.isNaN(lo) ? fallback : lo;
  return { lo: l, hi: Number.isNaN(hi) ? l : hi };
}

function coord(value: string | undefined): [number, number, number] {
  const get = (axis: string): number => {
    const m = new RegExp(`${axis}:\\s*(-?[\\d.]+)`, 'i').exec(value ?? '');
    return m ? parseFloat(m[1]!) : 0;
  };
  return [get('X'), get('Y'), get('Z')];
}

function rgb(value: string | undefined): [number, number, number] {
  const get = (c: string): number => {
    const m = new RegExp(`${c}:\\s*(-?[\\d.]+)`, 'i').exec(value ?? '');
    return m ? parseFloat(m[1]!) / 255 : 0;
  };
  return [get('R'), get('G'), get('B')];
}

function bool(value: string | undefined): boolean {
  return value !== undefined && /^(yes|true|1)/i.test(value.trim());
}

/** INI::parseDurationUnsignedInt: msec → frames, rounded up. */
function durationFrames(value: string | undefined): number {
  return Math.ceil(num(value, 0) / MSEC_PER_FRAME);
}

/** INI::parseAngleReal: degrees → radians. */
function angle(value: string | undefined): number {
  return (num(value, 0) * Math.PI) / 180;
}

function parseNugget(kind: string, b: RuleBlock): FxNugget | null {
  switch (kind.toLowerCase()) {
    case 'particlesystem':
      return {
        kind: 'ParticleSystem',
        name: (b.get('Name') ?? '').trim(),
        count: Math.trunc(num(b.get('Count'), 1)),
        offset: coord(b.get('Offset')),
        radius: range(b.get('Radius'), 0),
        height: range(b.get('Height'), 0),
        delay: range(b.get('InitialDelay'), -1),
        rotateX: angle(b.get('RotateX')),
        rotateY: angle(b.get('RotateY')),
        rotateZ: angle(b.get('RotateZ')),
        orientToObject: bool(b.get('OrientToObject')),
        ricochet: bool(b.get('Ricochet')),
        attachToObject: bool(b.get('AttachToObject')),
        createAtGroundHeight: bool(b.get('CreateAtGroundHeight')),
        useCallersRadius: bool(b.get('UseCallersRadius')),
      };
    case 'lightpulse': {
      const [r, g, bl] = rgb(b.get('Color'));
      return {
        kind: 'LightPulse',
        r,
        g,
        b: bl,
        radius: num(b.get('Radius'), 0),
        radiusPercent: num(b.get('RadiusAsPercentOfObjectSize'), 0),
        increaseFrames: durationFrames(b.get('IncreaseTime')),
        decreaseFrames: durationFrames(b.get('DecreaseTime')),
      };
    }
    case 'viewshake':
      return { kind: 'ViewShake', intensity: SHAKE_INTENSITY[(b.get('Type') ?? 'NORMAL').trim().toUpperCase()] ?? 1 };
    case 'terrainscorch':
      return {
        kind: 'TerrainScorch',
        type: SCORCH_TYPES[(b.get('Type') ?? 'RANDOM').trim().toUpperCase()] ?? -1,
        radius: num(b.get('Radius'), 0),
      };
    case 'tracer': {
      const color = b.get('Color');
      const [r, g, bl] = color === undefined ? [1, 1, 1] : rgb(color);
      return {
        kind: 'Tracer',
        // INI::parseVelocityReal: units per second → units per frame
        speed: num(b.get('Speed'), 0) / 30,
        decayAt: num(b.get('DecayAt'), 1),
        length: num(b.get('Length'), 10),
        width: num(b.get('Width'), 1),
        r,
        g,
        b: bl,
        probability: num(b.get('Probability'), 1),
      };
    }
    case 'sound':
      return { kind: 'Sound', name: (b.get('Name') ?? '').trim() };
    case 'fxlistatbonepos':
      return {
        kind: 'FXListAtBonePos',
        fx: (b.get('FX') ?? '').trim(),
        boneName: (b.get('BoneName') ?? '').trim(),
        orientToBone: b.get('OrientToBone') === undefined ? true : bool(b.get('OrientToBone')),
      };
    default:
      // RayEffect needs ray drawables; not supported.
      return null;
  }
}

/** All nuggets of an FXList block, in INI order. */
export function parseFxList(block: RuleBlock): FxNugget[] {
  const nuggets: FxNugget[] = [];
  for (const node of block.nodes) {
    if (node.length === 3) {
      const nugget = parseNugget(node[0], new RuleBlock(node[2]));
      if (nugget) {
        nuggets.push(nugget);
      }
    }
  }
  return nuggets;
}
