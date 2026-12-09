import { RuleBlock } from '@gw/sim/rules.ts';

/**
 * Parsed data of one INI `Draw = W3D*Draw` module (port of W3DModelDrawModuleData parsing).
 * Each object may have several draw modules (main model, scaffolding, flags, doors...),
 * each independently choosing its best-matching condition state.
 */

export type AnimationMode = 'ONCE' | 'LOOP' | 'ONCE_BACKWARDS' | 'LOOP_BACKWARDS' | 'PING_PONG' | 'MANUAL';

/** One `Animation` / `IdleAnimation` entry (W3DAnimationInfo). */
export interface AnimEntry {
  name: string;
  /** Idle anims are re-picked (a different one) each time the current one completes. */
  idle: boolean;
  /** DistanceCovered: playback is throttled so one cycle covers this distance at the unit's speed. */
  distance: number;
}

export interface ConditionStateInfo {
  /** Each entry is one accepted flag combination (ConditionState + AliasConditionState lines). */
  conditions: string[][];
  /** Model name, or null for "NONE" (module invisible in this state). */
  model: string | null;
  /** Names of every animation entry (normal and idle). */
  animations: string[];
  /** The state's animation pool: one is picked at random (repeats weight the pick). */
  anims: AnimEntry[];
  /** WaitForStateToFinishIfPossible: entering this state waits for a state with this TransitionKey to finish. */
  allowToFinishKey: string | undefined;
  mode: AnimationMode;
  flags: Set<string>;
  hide: string[];
  show: string[];
  /** [bone, particle system] pairs attached while in this state. */
  particleBones: Array<{ bone: string; system: string }>;
  /** Weapon slot (PRIMARY/SECONDARY/TERTIARY) → bone names. */
  fireFxBone: Map<string, string>;
  recoilBone: Map<string, string>;
  muzzleFlash: Map<string, string>;
  launchBone: Map<string, string>;
  turret: string | undefined;
  /** TurretArtAngle: the turret model's rest facing relative to the chassis (radians). */
  turretArtAngle: number;
  turretArtPitch: number;
  /** WeaponHideShowBone: one sub-object per slot hidden while that weapon's clip is empty. */
  weaponHideShow: Map<string, string>;
  turretPitch: string | undefined;
  speedRange: [number, number];
  /** TransitionKey (lowercase): moving between two keyed states may play a TransitionState. */
  transitionKey: string | undefined;
}

export interface DrawModuleData {
  drawClass: string;
  tag: string;
  states: ConditionStateInfo[];
  okToChangeColor: boolean;
  animationsRequirePower: boolean;
  /** W3DTankDraw: tread texture UV scroll per (30 Hz) frame. */
  treadRate: number;
  /** Treads scroll straight above this share of max speed, and counter-scroll to pivot below that one. */
  treadDriveFraction: number;
  treadPivotFraction: number;
  /** IgnoreConditionStates: flags this module never reacts to. */
  ignoreFlags: Set<string>;
  /** ProjectileBoneFeedbackEnabledSlots: launch bones shown per round left in the clip. */
  projectileFeedbackSlots: Set<string>;
  /** AttachToBoneInAnotherModule: this module's model rides a bone of another module. */
  attachToBone: string | undefined;
  /** Particle systems kicked up by the treads while moving. */
  treadDebris: string[];
  trackMarks: string | undefined;
  /** W3DTruckDraw tyre bones. */
  wheels: { frontLeft?: string; frontRight?: string; rearLeft?: string; rearRight?: string; midFrontLeft?: string; midFrontRight?: string; midRearLeft?: string; midRearRight?: string };
  tireRotationMultiplier: number;
  dust: string | undefined;
  /** W3DTruckDraw DirtSpray (accelerating from low speed) and PowerslideSpray (turning), extra rear spin. */
  dirtSpray: string | undefined;
  powerslideSpray: string | undefined;
  powerslideRotation: number;
  /** W3DTreeDraw / W3DPropDraw style static model. */
  staticModel: string | undefined;
  /** W3DSupplyDraw: sub-objects PREFIX01..NN hidden as the supplies run down. */
  supplyBonePrefix: string | undefined;
  /** TransitionState blocks keyed `from to` (lowercase transition keys). */
  transitions: Map<string, ConditionStateInfo>;
}

const MODE_NAMES = new Set<AnimationMode>(['ONCE', 'LOOP', 'ONCE_BACKWARDS', 'LOOP_BACKWARDS', 'PING_PONG', 'MANUAL']);

function emptyState(): ConditionStateInfo {
  return {
    conditions: [],
    model: null,
    animations: [],
    anims: [],
    allowToFinishKey: undefined,
    mode: 'LOOP',
    flags: new Set(),
    hide: [],
    show: [],
    particleBones: [],
    fireFxBone: new Map(),
    recoilBone: new Map(),
    muzzleFlash: new Map(),
    launchBone: new Map(),
    turret: undefined,
    turretArtAngle: 0,
    turretArtPitch: 0,
    weaponHideShow: new Map(),
    turretPitch: undefined,
    speedRange: [1, 1],
    transitionKey: undefined,
  };
}

function copyState(s: ConditionStateInfo): ConditionStateInfo {
  return {
    ...s,
    conditions: [],
    animations: [...s.animations],
    anims: [...s.anims],
    allowToFinishKey: undefined,
    flags: new Set(s.flags),
    hide: [...s.hide],
    show: [...s.show],
    particleBones: [...s.particleBones],
    fireFxBone: new Map(s.fireFxBone),
    recoilBone: new Map(s.recoilBone),
    muzzleFlash: new Map(s.muzzleFlash),
    launchBone: new Map(s.launchBone),
    weaponHideShow: new Map(s.weaponHideShow),
    // Transition keys are never inherited from the default state.
    transitionKey: undefined,
  };
}

function parseFlags(value: string): string[] {
  return value
    .trim()
    .split(/\s+/)
    .map((f) => f.toUpperCase())
    .filter((f) => f && f !== 'NONE');
}

function firstToken(value: string): string {
  return value.trim().split(/\s+/)[0] ?? '';
}

/** Applies one state's fields on top of `into` (which may be a copy of the default). */
function applyStateFields(into: ConditionStateInfo, block: RuleBlock, copiedFromDefault: boolean): void {
  let animsReplaced = !copiedFromDefault;
  for (const node of block.nodes) {
    if (node.length !== 2) {
      continue;
    }
    const key = node[0].toLowerCase();
    const value = node[1].trim();
    switch (key) {
      case 'model': {
        const m = firstToken(value);
        into.model = !m || /^(none|null)$/i.test(m) ? null : m;
        break;
      }
      case 'animation':
      case 'idleanimation': {
        // parseAnimation: "Name [DistanceCovered] [TimesToRepeat]"; the first anim line of a
        // state copied from the default replaces the inherited pool.
        if (!animsReplaced) {
          into.anims = [];
          animsReplaced = true;
        }
        const [name, distance, repeat] = value.split(/\s+/);
        if (name && !/^none$/i.test(name)) {
          for (let i = 0; i < Math.max(1, Number(repeat) || 1); i++) {
            into.anims.push({ name, idle: key === 'idleanimation', distance: Number(distance) || 0 });
          }
        }
        into.animations = into.anims.map((e) => e.name);
        break;
      }
      case 'waitforstatetofinishifpossible':
        into.allowToFinishKey = firstToken(value).toLowerCase() || undefined;
        break;
      case 'animationmode': {
        const m = firstToken(value).toUpperCase() as AnimationMode;
        if (MODE_NAMES.has(m)) {
          into.mode = m;
        }
        break;
      }
      case 'flags':
        into.flags = new Set(parseFlags(value));
        break;
      case 'hidesubobject':
        into.hide.push(...value.split(/\s+/).filter(Boolean).map((s) => s.toLowerCase()));
        break;
      case 'showsubobject':
        into.show.push(...value.split(/\s+/).filter(Boolean).map((s) => s.toLowerCase()));
        break;
      case 'particlesysbone': {
        const [bone, system] = value.split(/\s+/);
        if (bone && system) {
          into.particleBones.push({ bone, system });
        }
        break;
      }
      case 'weaponfirefxbone':
      case 'weaponrecoilbone':
      case 'weaponmuzzleflash':
      case 'weaponlaunchbone': {
        const [slot, bone] = value.split(/\s+/);
        if (slot && bone) {
          const map =
            key === 'weaponfirefxbone'
              ? into.fireFxBone
              : key === 'weaponrecoilbone'
                ? into.recoilBone
                : key === 'weaponmuzzleflash'
                  ? into.muzzleFlash
                  : into.launchBone;
          map.set(slot.toUpperCase(), bone);
        }
        break;
      }
      case 'turret':
        into.turret = firstToken(value);
        break;
      case 'turretartpitch':
        into.turretArtPitch = (Number(firstToken(value)) || 0) * (Math.PI / 180);
        break;
      case 'turretartangle':
        into.turretArtAngle = (Number(firstToken(value)) || 0) * (Math.PI / 180);
        break;
      case 'weaponhideshowbone': {
        const [slot, bone] = value.split(/\s+/);
        if (slot && bone) into.weaponHideShow.set(slot.toUpperCase(), bone.toLowerCase());
        break;
      }
      case 'turretpitch':
        into.turretPitch = firstToken(value);
        break;
      case 'transitionkey':
        into.transitionKey = firstToken(value).toLowerCase() || undefined;
        break;
      case 'animationspeedfactorrange': {
        const [a, b] = value.split(/\s+/).map(Number);
        into.speedRange = [a ?? 1, b ?? a ?? 1];
        break;
      }
    }
  }
}

/** A draw module with default settings (for models that aren't INI objects, e.g. UI markers, debris). */
export function simpleDrawModule(fields: Partial<DrawModuleData>): DrawModuleData {
  return {
    drawClass: 'W3DModelDraw',
    tag: '',
    states: [],
    okToChangeColor: false,
    animationsRequirePower: true,
    treadRate: 0,
    treadDriveFraction: 0.3,
    treadPivotFraction: 0.6,
    treadDebris: [],
    ignoreFlags: new Set(),
    projectileFeedbackSlots: new Set(),
    attachToBone: undefined,
    trackMarks: undefined,
    wheels: {},
    tireRotationMultiplier: 0,
    dust: undefined,
    dirtSpray: undefined,
    powerslideSpray: undefined,
    powerslideRotation: 0,
    staticModel: undefined,
    transitions: new Map(),
    supplyBonePrefix: undefined,
    ...fields,
  };
}

/** A single condition state showing `model` (optionally animated). */
export function simpleState(fields: Partial<ConditionStateInfo>): ConditionStateInfo {
  return { ...emptyState(), conditions: [[]], ...fields };
}

/** Parses every W3D*Draw module of an object block. */
export function parseDrawModules(object: RuleBlock): DrawModuleData[] {
  const out: DrawModuleData[] = [];
  for (const draw of object.blocks('Draw')) {
    const [drawClass = '', tag = ''] = draw.value.split(/\s+/);
    if (!/^W3D/i.test(drawClass)) {
      continue;
    }
    const b = draw.block;
    const data: DrawModuleData = {
      drawClass,
      tag,
      states: [],
      okToChangeColor: b.bool('OkToChangeModelColor', false),
      animationsRequirePower: b.bool('AnimationsRequirePower', true),
      treadRate: b.num('TreadAnimationRate', 0),
      ignoreFlags: new Set(parseFlags(b.get('IgnoreConditionStates') ?? '')),
      projectileFeedbackSlots: new Set(parseFlags(b.get('ProjectileBoneFeedbackEnabledSlots') ?? '')),
      attachToBone: b.get('AttachToBoneInAnotherModule')?.trim(),
      treadDriveFraction: b.num('TreadDriveSpeedFraction', 0.3),
      treadPivotFraction: b.num('TreadPivotSpeedFraction', 0.6),
      treadDebris: /^W3D(Tank|TankTruck|OverlordTank)Draw$/i.test(drawClass)
        ? [b.get('TreadDebrisLeft')?.trim() ?? 'TrackDebrisDirtLeft', b.get('TreadDebrisRight')?.trim() ?? 'TrackDebrisDirtRight']
        : [],
      trackMarks: b.get('TrackMarks'),
      wheels: {
        frontLeft: b.get('LeftFrontTireBone'),
        frontRight: b.get('RightFrontTireBone'),
        rearLeft: b.get('LeftRearTireBone'),
        rearRight: b.get('RightRearTireBone'),
        midFrontLeft: b.get('MidLeftFrontTireBone'),
        midFrontRight: b.get('MidRightFrontTireBone'),
        midRearLeft: b.get('MidLeftRearTireBone'),
        midRearRight: b.get('MidRightRearTireBone'),
      },
      tireRotationMultiplier: b.num('TireRotationMultiplier', 0),
      dust: b.get('Dust')?.trim(),
      dirtSpray: b.get('DirtSpray')?.trim(),
      powerslideSpray: b.get('PowerslideSpray')?.trim(),
      powerslideRotation: b.num('PowerslideRotationAddition', 0),
      staticModel: b.get('ModelName'),
      transitions: new Map(),
      supplyBonePrefix: /^W3DSupplyDraw$/i.test(drawClass) ? b.get('SupplyBonePrefix')?.trim() : undefined,
    };
    let defaultState: ConditionStateInfo | undefined;
    for (const node of b.nodes) {
      if (node.length === 2 && /^aliasconditionstate$/i.test(node[0])) {
        data.states[data.states.length - 1]?.conditions.push(parseFlags(node[1]));
        continue;
      }
      if (node.length !== 3) {
        continue;
      }
      const key = node[0].toLowerCase();
      const block = new RuleBlock(node[2]);
      if (key === 'defaultconditionstate') {
        const state = emptyState();
        applyStateFields(state, block, false);
        state.conditions.push([]);
        defaultState = state;
        data.states.push(state);
      } else if (key === 'conditionstate') {
        const state = defaultState ? copyState(defaultState) : emptyState();
        applyStateFields(state, block, defaultState !== undefined);
        state.conditions.push(parseFlags(node[1]));
        data.states.push(state);
      } else if (key === 'transitionstate') {
        const [from, to] = node[1].trim().toLowerCase().split(/\s+/);
        if (from && to) {
          const state = defaultState ? copyState(defaultState) : emptyState();
          applyStateFields(state, block, defaultState !== undefined);
          data.transitions.set(`${from} ${to}`, state);
        }
      }
    }
    out.push(data);
  }
  return out;
}

/**
 * Picks the state with the most matching "yes" flags, tie-broken by the fewest flags the
 * state requires that are not currently set (SparseMatchFinder::findBestInfoSlow).
 */
export function bestState(module: DrawModuleData, current: Set<string>): ConditionStateInfo | undefined {
  let best: ConditionStateInfo | undefined;
  let bestYes = 0;
  let bestExtraneous = 999;
  for (const state of module.states) {
    for (const yes of state.conditions) {
      let match = 0;
      let extraneous = 0;
      for (const f of yes) {
        if (current.has(f)) {
          match++;
        } else {
          extraneous++;
        }
      }
      if (match > bestYes || (match >= bestYes && extraneous < bestExtraneous)) {
        best = state;
        bestYes = match;
        bestExtraneous = extraneous;
      }
    }
  }
  return best;
}
