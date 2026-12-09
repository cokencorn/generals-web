import * as THREE from 'three';
import { RuleBlock, parseCoord } from '@gw/sim/rules.ts';
import { isLogicSpawn, SLOW_DEATH_CLASSES, type TemplateStore, type ThingTemplate } from '@gw/sim/templates.ts';

/** The sim's slow-death choice (module index, engine-frame timings, per-phase FX/OCL picks). */
export interface SlowChoice {
  index: number;
  sink: number;
  midpoint: number;
  destruction: number;
  picks: Record<string, { fx: number; ocl: number }>;
}
import type { FxContextLike } from './fx-api.ts';
import { Drawable, type DrawContext } from './drawable.ts';
import { parseDrawModules, simpleDrawModule, type DrawModuleData } from './draw-module.ts';

/**
 * Client-only objects that exist purely for presentation: dying units playing their death,
 * hulks, flying debris and rubble. Driven by the same INI modules as the original
 * (SlowDeathBehavior, FXListDie, CreateObjectDie, ObjectCreationList, LifetimeUpdate).
 */

const GRAVITY = -120;

interface SlowDeath {
  destructionDelay: number;
  /** Seconds after death at which MIDPOINT runs (35–65% of the destruction delay). */
  midpoint?: number;
  sinkDelay: number;
  sinkRate: number;
  /** Per-phase entry picked by the sim; otherwise one is picked at random, as the engine does. */
  picks?: Record<string, { fx: number; ocl: number }>;
  fx: Array<{ phase: string; name: string }>;
  ocl: Array<{ phase: string; name: string }>;
}

interface Remnant {
  drawable: Drawable;
  velocity: THREE.Vector3;
  spin: THREE.Vector3;
  age: number;
  /** When the object starts dying (lifetime objects: after their lifetime). */
  dieAt: number;
  death: SlowDeath | undefined;
  deathStarted: boolean;
  midpointDone: boolean;
  bounce: boolean;
  template: ThingTemplate | undefined;
  angle: number;
  owner: number;
  sinking: number;
  /** HelicopterSlowDeathBehavior spiral state. */
  heli?: HeliCrash;
  /** JetSlowDeathBehavior crash state. */
  jet?: JetCrash;
  /** SlowDeathBehavior FlingForce: thrown by the blast; death timers wait until it lands. */
  flung?: 'air' | 'landed';
  /** StructureCollapseUpdate state. */
  collapse?: Collapse;
  /** StructureToppleUpdate state. */
  topple?: Topple;
}

/**
 * StructureToppleUpdate (visual side; the sim runs the same curve for the crushing damage):
 * ToppleStartFX, ToppleDelayFX bursts while it waits and falls, AngleFX as it passes each angle,
 * ToppleDoneFX when it lands, then its POST_COLLAPSE state. Stepped at 30 Hz.
 */
interface Topple {
  block: RuleBlock;
  dirX: number;
  dirY: number;
  frame: number;
  startFrame: number;
  burstFrame: number;
  integrity: number;
  velocity: number;
  angle: number;
  done: boolean;
  carry: number;
  yaw: number;
}

/**
 * StructureCollapseUpdate: a dramatic shuddering pause (Min/MaxCollapseDelay), then the building
 * sinks under gravity (less CollapseDamping) still shuddering, with DELAY / BURST (1 in
 * BigBurstFrequency) effects every Min..MaxBurstDelay, until it is below ground: FINAL, and the
 * POST_COLLAPSE rubble model stays. Stepped at the engine's 30 Hz; times in engine frames.
 */
interface Collapse {
  block: RuleBlock;
  state: 'waiting' | 'collapsing';
  frame: number;
  collapseFrame: number;
  burstFrame: number;
  height: number;
  velocity: number;
  base: THREE.Vector3;
  carry: number;
}

/** HelicopterSlowDeathBehavior (HelicopterSlowDeathUpdate.cpp): spiral down, lose the blades, crash. */
interface HeliCrash {
  block: RuleBlock;
  orbitAngle: number;
  forwardSpeed: number;
  selfSpin: number;
  spinDirection: number;
  nextSpinUpdate: number;
  bladeAt: number;
  bladeDone: boolean;
  groundAt: number;
  smoke: { stop(): void } | undefined;
}

/**
 * JetSlowDeathBehavior: the wreck coasts on at its last velocity, falling at FallHowFast × gravity
 * (the lift left over) and rolling, with FX/OCLs at the initial death, the secondary delay, the
 * ground impact and the final blow-up. Stepped at the engine's 30 Hz.
 */
interface JetCrash {
  block: RuleBlock;
  velocity: THREE.Vector3;
  rollRate: number;
  pitchRate: number;
  carry: number;
  frame: number;
  secondaryAt: number;
  groundFrame: number;
  finalDelay: number;
  roll: number;
  pitch: number;
}

/** DeathTypes = "ALL -CRUSHED -SPLATTED" / "NONE +CRUSHED". */
function deathTypeMatches(spec: string | undefined, type: string): boolean {
  if (!spec) {
    return true;
  }
  let allowed = false;
  for (const token of spec.trim().split(/\s+/)) {
    const t = token.toUpperCase();
    if (t === 'ALL') allowed = true;
    else if (t === 'NONE') allowed = false;
    else if (t.startsWith('+') && t.slice(1) === type) allowed = true;
    else if (t.startsWith('-') && t.slice(1) === type) allowed = false;
    else if (!t.startsWith('+') && !t.startsWith('-') && t === type) allowed = true;
  }
  return allowed;
}

function parseSlowDeath(b: RuleBlock): SlowDeath {
  const phased = (key: string): Array<{ phase: string; name: string }> =>
    b.all(key).flatMap((v) => {
      const [phase, name] = v.trim().split(/\s+/);
      return phase && name ? [{ phase: phase.toUpperCase(), name }] : [];
    });
  const delay = b.num('DestructionDelay', 0) + Math.random() * b.num('DestructionDelayVariance', 0);
  return {
    destructionDelay: delay / 1000,
    sinkDelay: b.num('SinkDelay', 0) / 1000 + Math.random() * (b.num('SinkDelayVariance', 0) / 1000),
    sinkRate: b.num('SinkRate', 0),
    fx: phased('FX'),
    ocl: phased('OCL'),
  };
}

export class Remnants {
  private readonly list: Remnant[] = [];
  /** KeepObjectDie rubble: stays for the rest of the match. */
  private readonly kept: Drawable[] = [];
  private readonly scene: THREE.Scene;
  private readonly ctx: DrawContext;
  private readonly templates: TemplateStore;
  private readonly groundHeight: (x: number, y: number) => number;
  private readonly drawCache = new Map<string, DrawModuleData[]>();
  private readonly teamColors: Map<number, THREE.Color>;

  constructor(
    scene: THREE.Scene,
    ctx: DrawContext,
    templates: TemplateStore,
    groundHeight: (x: number, y: number) => number,
    teamColors: Map<number, THREE.Color>,
  ) {
    this.scene = scene;
    this.ctx = ctx;
    this.templates = templates;
    this.groundHeight = groundHeight;
    this.teamColors = teamColors;
  }

  get count(): number {
    return this.list.length;
  }

  drawModules(t: ThingTemplate): DrawModuleData[] {
    let d = this.drawCache.get(t.name);
    if (!d) {
      d = parseDrawModules(t.block);
      this.drawCache.set(t.name, d);
    }
    return d;
  }

  /**
   * Takes over the drawable of an object the simulation just destroyed and plays its death:
   * FXListDie, CreateObjectDie, one weighted SlowDeathBehavior (or an instant removal).
   */
  adoptDeath(
    drawable: Drawable,
    t: ThingTemplate,
    owner: number,
    deathType: string,
    simHandlesObjects = false,
    slow?: SlowChoice,
    velocity?: THREE.Vector3,
    topple?: { dirX: number; dirY: number; delay: number },
    retainedFlags?: ReadonlySet<string>,
  ): void {
    const b = t.block;
    const position = drawable.root.position.clone();
    const ctx = { position, owner, object: drawable.root, radius: t.geometry.major, groundHeight: this.groundHeight };
    for (const m of b.modules('FXListDie')) {
      if (deathTypeMatches(m.get('DeathTypes'), deathType)) {
        this.ctx.fx.playFxList(m.get('DeathFX'), ctx);
      }
    }
    for (const m of b.modules('CreateObjectDie')) {
      if (deathTypeMatches(m.get('DeathTypes'), deathType)) {
        // Objects from power payloads are spawned by the sim; only add the visual debris here.
        this.runOcl(m.get('CreationList'), drawable.root, owner, simHandlesObjects);
      }
    }
    for (const m of b.modules('InstantDeathBehavior')) {
      if (deathTypeMatches(m.get('DeathTypes'), deathType)) {
        for (const fx of m.all('FX')) this.ctx.fx.playFxList(fx.trim().split(/\s+/)[0], ctx);
        for (const ocl of m.all('OCL')) this.runOcl(ocl.trim().split(/\s+/)[0], drawable.root, owner);
      }
    }
    const toppler = b.modules('StructureToppleUpdate')[0];
    if (toppler && topple) {
      this.startTopple(drawable, t, owner, toppler, topple);
      return;
    }
    const collapse = b.modules('StructureCollapseUpdate')[0];
    if (collapse) {
      this.startCollapse(drawable, t, owner, collapse);
      return;
    }
    let death: SlowDeath | undefined;
    const chosen = slow ? b.modulesOfClasses(SLOW_DEATH_CLASSES)[slow.index] : undefined;
    if (chosen && slow) {
      const airborne = drawable.root.position.z > this.groundHeight(drawable.root.position.x, drawable.root.position.y) + 5;
      if (chosen.cls === 'HelicopterSlowDeathBehavior' && airborne) {
        this.startHeliCrash(drawable, t, owner, chosen.block);
        return;
      }
      if (chosen.cls === 'JetSlowDeathBehavior') {
        this.startJetCrash(drawable, t, owner, chosen.block, airborne, velocity ?? new THREE.Vector3());
        return;
      }
      death = {
        ...parseSlowDeath(chosen.block),
        destructionDelay: slow.destruction / 30,
        midpoint: slow.midpoint / 30,
        sinkDelay: slow.sink / 30,
        picks: slow.picks,
      };
    } else {
      const heli = b.modules('HelicopterSlowDeathBehavior').find((m) => deathTypeMatches(m.get('DeathTypes'), deathType));
      if (heli && drawable.root.position.z > this.groundHeight(drawable.root.position.x, drawable.root.position.y) + 5) {
        this.startHeliCrash(drawable, t, owner, heli);
        return;
      }
      const candidates = b.modules('SlowDeathBehavior').filter((m) => deathTypeMatches(m.get('DeathTypes'), deathType));
      if (candidates.length) {
        const total = candidates.reduce((s, m) => s + m.num('ProbabilityModifier', 10), 0);
        let roll = Math.random() * total;
        const pick = candidates.find((m) => (roll -= m.num('ProbabilityModifier', 10)) < 0) ?? candidates[0]!;
        death = parseSlowDeath(pick);
      }
    }
    // BODY_RUBBLE: a dead body's damage state (reactToBodyDamageStateChange → RUBBLE).
    const flags = new Set(['DYING', 'RUBBLE', ...[...(retainedFlags ?? [])].filter((f) => ['SMOLDERING', 'BURNED', 'TOPPLED'].includes(f))]);
    // CrushDie: a total crush (the sim only does those) flattens both ends.
    if (b.modules('CrushDie').some((m) => deathTypeMatches(m.get('DeathTypes'), deathType))) {
      flags.add('FRONTCRUSHED');
      flags.add('BACKCRUSHED');
    }
    if (t.isStructure) {
      flags.add('REALLYDAMAGED');
      // Structures without a slow death still collapse into the ground as rubble.
      death ??= { destructionDelay: 6, sinkDelay: 1.5, sinkRate: 4, fx: [], ocl: [] };
    }
    // FlingForce: the body is thrown (EXPLODED_FLAILING), mass from PhysicsBehavior.
    const fling = chosen?.block.num('FlingForce', 0) ?? 0;
    const flingVelocity = new THREE.Vector3();
    if (chosen && fling > 0 && death) {
      const blk = chosen.block;
      const mag = fling + Math.random() * blk.num('FlingForceVariance', 0);
      const pitch = THREE.MathUtils.degToRad(blk.num('FlingPitch', 0) + Math.random() * blk.num('FlingPitchVariance', 0));
      const yaw = (Math.random() * 2 - 1) * Math.PI;
      const mass = Math.max(0.1, t.physics?.mass ?? 1);
      // Force / mass per engine frame → units/s.
      const v = (mag / mass) * 30;
      flingVelocity.set(Math.cos(yaw) * Math.cos(pitch) * v, Math.sin(yaw) * Math.cos(pitch) * v, Math.sin(pitch) * v);
      flags.add('EXPLODED_FLAILING');
      drawable.root.position.z += 1;
    }
    // KeepObjectDie (tech buildings, oil tanks, walls): the dead object is never removed; it
    // stays on the map as its RUBBLE model.
    if (b.modules('KeepObjectDie').some((m) => deathTypeMatches(m.get('DeathTypes'), deathType))) {
      drawable.setConditions(new Set(['RUBBLE']));
      this.kept.push(drawable);
      return;
    }
    drawable.setConditions(flags);
    if (!death) {
      drawable.dispose();
      return;
    }
    this.list.push({
      drawable,
      velocity: new THREE.Vector3(),
      spin: new THREE.Vector3(),
      age: 0,
      dieAt: 0,
      death,
      deathStarted: false,
      midpointDone: false,
      bounce: false,
      template: t,
      angle: drawable.root.rotation.z,
      owner,
      sinking: 0,
      flung: flingVelocity.lengthSq() > 0 ? 'air' : undefined,
    });
    if (flingVelocity.lengthSq() > 0) this.list[this.list.length - 1]!.velocity.copy(flingVelocity);
  }

  private startTopple(drawable: Drawable, t: ThingTemplate, owner: number, m: RuleBlock, info: { dirX: number; dirY: number; delay: number }): void {
    const root = drawable.root;
    drawable.setConditions(new Set(['RUBBLE']));
    root.matrixAutoUpdate = true;
    this.ctx.fx.playFxList(m.get('ToppleStartFX')?.trim(), { owner, position: root.position.clone(), object: root, radius: t.geometry.major, groundHeight: this.groundHeight });
    const ms = (k: string): number => Math.ceil((m.num(k, 0) * 30) / 1000);
    this.list.push({
      drawable,
      velocity: new THREE.Vector3(),
      spin: new THREE.Vector3(),
      age: 0,
      dieAt: Infinity,
      death: undefined,
      deathStarted: true,
      midpointDone: false,
      bounce: false,
      template: t,
      angle: root.rotation.z,
      owner,
      sinking: 0,
      topple: {
        block: m,
        dirX: info.dirX,
        dirY: info.dirY,
        frame: 0,
        startFrame: info.delay,
        burstFrame: ms('MinToppleBurstDelay') + Math.floor(Math.random() * (Math.max(0, ms('MaxToppleBurstDelay') - ms('MinToppleBurstDelay')) + 1)),
        integrity: m.num('StructuralIntegrity', 0),
        velocity: 0,
        angle: 0.001,
        done: false,
        carry: 0,
        yaw: root.rotation.z,
      },
    });
  }

  /** StructureToppleUpdate::update (visual); returns true once it lies on the ground. */
  private updateTopple(r: Remnant, tp: Topple, dt: number): boolean {
    const m = tp.block;
    const t = r.template!;
    const root = r.drawable.root;
    const ctx = (): FxContextLike => ({ owner: r.owner, position: root.position.clone(), object: root, radius: t.geometry.major, groundHeight: this.groundHeight });
    const ms = (k: string): number => Math.ceil((m.num(k, 0) * 30) / 1000);
    const angleFx = m.all('AngleFX').map((v) => {
      const [deg, fx] = v.trim().split(/\s+/);
      return { angle: (Number(deg) * Math.PI) / 180, fx };
    });
    tp.carry += dt;
    while (tp.carry >= 1 / 30 && !tp.done) {
      tp.carry -= 1 / 30;
      tp.frame++;
      if (tp.frame >= tp.burstFrame) {
        this.ctx.fx.playFxList(m.get('ToppleDelayFX')?.trim(), ctx());
        tp.burstFrame = tp.frame + ms('MinToppleBurstDelay') + Math.floor(Math.random() * (Math.max(0, ms('MaxToppleBurstDelay') - ms('MinToppleBurstDelay')) + 1));
      }
      if (tp.frame < tp.startFrame) continue;
      tp.velocity += 0.02 * Math.sin(tp.angle) * (1 - tp.integrity);
      tp.integrity = Math.max(0, tp.integrity * m.num('StructuralDecay', 1));
      const next = tp.angle + tp.velocity;
      for (const a of angleFx) if (a.angle > tp.angle && a.angle <= next) this.ctx.fx.playFxList(a.fx, ctx());
      tp.angle = Math.min(Math.PI / 2, next);
      if (tp.angle >= Math.PI / 2) {
        tp.done = true;
        this.ctx.fx.playFxList(m.get('ToppleDoneFX')?.trim(), ctx());
      }
    }
    // Tilted about the horizontal axis across the fall direction, top towards (dirX, dirY).
    const tilt = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(-tp.dirY, tp.dirX, 0), tp.angle);
    root.quaternion.copy(tilt).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), tp.yaw));
    r.drawable.update(dt, { speed: 0, yawRate: 0, turretAngle: 0, built: 1 });
    if (tp.done) {
      r.drawable.setConditions(new Set(['POST_COLLAPSE']));
      return true;
    }
    return false;
  }

  /** StructureCollapseUpdate::beginStructureCollapse: the INITIAL phase and the pause. */
  private startCollapse(drawable: Drawable, t: ThingTemplate, owner: number, m: RuleBlock): void {
    const ms = (k: string, d = 0): number => Math.ceil((m.num(k, d) * 30) / 1000);
    const min = ms('MinCollapseDelay');
    const max = Math.max(min, ms('MaxCollapseDelay'));
    const root = drawable.root;
    drawable.setConditions(new Set(['RUBBLE']));
    root.matrixAutoUpdate = true;
    this.collapsePhase(m, 'INITIAL', root, t, owner);
    this.list.push({
      drawable,
      velocity: new THREE.Vector3(),
      spin: new THREE.Vector3(),
      age: 0,
      dieAt: Infinity,
      death: undefined,
      deathStarted: true,
      midpointDone: false,
      bounce: false,
      template: t,
      angle: root.rotation.z,
      owner,
      sinking: 0,
      collapse: { block: m, state: 'waiting', frame: 0, collapseFrame: min + Math.floor(Math.random() * (max - min + 1)), burstFrame: 0, height: 0, velocity: 0, base: root.position.clone(), carry: 0 },
    });
  }

  /** The FXList / OCL entries of one collapse phase (INITIAL, DELAY, BURST, FINAL). */
  private collapsePhase(m: RuleBlock, phase: string, root: THREE.Object3D, t: ThingTemplate, owner: number): void {
    const ctx = { position: root.position.clone(), object: root, radius: t.geometry.major, groundHeight: this.groundHeight };
    for (const line of m.all('FXList')) {
      const [p, name] = line.trim().split(/\s+/);
      if (p?.toUpperCase() === phase) this.ctx.fx.playFxList(name, ctx);
    }
    for (const line of m.all('OCL')) {
      const [p, name] = line.trim().split(/\s+/);
      if (p?.toUpperCase() === phase) this.runOcl(name, root, owner, true);
    }
  }

  /** StructureCollapseUpdate::update; returns true once the building is down. */
  private updateCollapse(r: Remnant, c: Collapse, dt: number): boolean {
    const m = c.block;
    const t = r.template!;
    const root = r.drawable.root;
    const shudder = m.num('MaxShudder', 0);
    const ms = (k: string): number => Math.ceil((m.num(k, 0) * 30) / 1000);
    const burstDelay = (): number => {
      const lo = ms('MinBurstDelay');
      return lo + Math.floor(Math.random() * (Math.max(lo, ms('MaxBurstDelay')) - lo + 1));
    };
    c.carry += dt;
    while (c.carry >= 1 / 30) {
      c.carry -= 1 / 30;
      c.frame++;
      if (c.state === 'waiting' && c.frame >= c.collapseFrame) {
        c.state = 'collapsing';
        this.collapsePhase(m, 'BURST', root, t, r.owner);
        c.burstFrame = c.frame + burstDelay();
      }
      if (c.state === 'collapsing') {
        c.height -= c.velocity;
        // TheGlobalData->m_gravity is -64/900 per frame².
        c.velocity += (64 / 900) * (1 - m.num('CollapseDamping', 0));
        if (c.frame >= c.burstFrame) {
          const big = Math.floor(Math.random() * Math.max(1, m.num('BigBurstFrequency', 1))) === 0;
          this.collapsePhase(m, big ? 'BURST' : 'DELAY', root, t, r.owner);
          c.burstFrame += burstDelay();
        }
        if (c.height + (t.geometry.height || t.geometry.major) <= 0) {
          this.collapsePhase(m, 'FINAL', root, t, r.owner);
          r.drawable.setConditions(new Set(['POST_COLLAPSE']));
          root.position.copy(c.base);
          r.drawable.update(0, { speed: 0, yawRate: 0, turretAngle: 0, built: 1 });
          return true;
        }
      }
    }
    // The instance matrix: a random shudder (and, collapsing, the sink below the base).
    const jitter = (): number => (Math.random() * 2 - 1) * shudder;
    root.position.set(c.base.x + jitter(), c.base.y + jitter(), c.base.z + c.height);
    r.drawable.update(dt, { speed: 0, yawRate: 0, turretAngle: 0, built: 1 });
    return false;
  }

  private startJetCrash(drawable: Drawable, t: ThingTemplate, owner: number, m: RuleBlock, airborne: boolean, velocity: THREE.Vector3): void {
    const root = drawable.root;
    const ctx = { owner, position: root.position.clone(), object: root, radius: t.geometry.major, groundHeight: this.groundHeight };
    if (!airborne) {
      // onDie on the ground: FXOnGroundDeath + OCLOnGroundDeath, gone at once.
      this.ctx.fx.playFxList(m.get('FXOnGroundDeath')?.trim(), ctx);
      this.runOcl(m.get('OCLOnGroundDeath')?.trim(), root, owner);
      drawable.dispose();
      return;
    }
    this.ctx.fx.playFxList(m.get('FXInitialDeath')?.trim(), ctx);
    this.runOcl(m.get('OCLInitialDeath')?.trim(), root, owner);
    const frames = (key: string): number => Math.ceil((m.num(key, 0) * 30) / 1000);
    drawable.setConditions(new Set(['DYING']));
    this.list.push({
      drawable,
      velocity: new THREE.Vector3(),
      spin: new THREE.Vector3(),
      age: 0,
      dieAt: Infinity,
      death: undefined,
      deathStarted: false,
      midpointDone: false,
      bounce: false,
      template: t,
      angle: root.rotation.z,
      owner,
      sinking: 0,
      jet: {
        block: m,
        velocity: velocity.clone().divideScalar(30),
        rollRate: m.num('RollRate', 0),
        pitchRate: 0,
        carry: 0,
        frame: 0,
        secondaryAt: frames('DelaySecondaryFromInitialDeath'),
        groundFrame: -1,
        finalDelay: frames('DelayFinalBlowUpFromHitGround'),
        roll: root.rotation.x,
        pitch: root.rotation.y,
      },
    });
  }

  /** One frame-stepped update of a jet crash; true when the wreck is gone. */
  private updateJetCrash(r: Remnant, j: JetCrash, dt: number): boolean {
    const root = r.drawable.root;
    const m = j.block;
    const fall = (() => {
      const v = m.get('FallHowFast');
      return v === undefined ? 0.5 : parseFloat(v) / (v.includes('%') ? 100 : 1);
    })();
    const rollDelta = (() => {
      const v = m.get('RollRateDelta');
      return v === undefined ? 1 : parseFloat(v) / (v.includes('%') ? 100 : 1);
    })();
    const ctx = (): FxContextLike => ({ owner: r.owner,
      position: root.position.clone(),
      object: root,
      radius: r.template?.geometry.major ?? 10,
      groundHeight: this.groundHeight,
    });
    j.carry += dt;
    while (j.carry >= 1 / 30) {
      j.carry -= 1 / 30;
      j.frame++;
      // Gravity minus the remaining lift: net fall at FallHowFast × gravity.
      j.velocity.z += (-64 / 900) * fall;
      root.position.add(j.velocity);
      // PitchRollYawFactor 2.
      j.roll += j.rollRate * 2;
      j.rollRate *= rollDelta;
      j.pitch += j.pitchRate * 2;
      if (j.groundFrame < 0) {
        if (j.secondaryAt >= 0 && j.frame >= j.secondaryAt) {
          this.ctx.fx.playFxList(m.get('FXSecondary')?.trim(), ctx());
          this.runOcl(m.get('OCLSecondary')?.trim(), root, r.owner);
          j.secondaryAt = -1;
        }
        const ground = this.groundHeight(root.position.x, root.position.y);
        if (root.position.z <= ground) {
          root.position.z = ground;
          j.velocity.set(0, 0, 0);
          this.ctx.fx.playFxList(m.get('FXHitGround')?.trim(), ctx());
          this.runOcl(m.get('OCLHitGround')?.trim(), root, r.owner);
          j.groundFrame = j.frame;
          j.pitchRate = m.num('PitchRate', 0);
          j.rollRate = 0;
        }
      } else if (j.frame - j.groundFrame >= j.finalDelay) {
        this.ctx.fx.playFxList(m.get('FXFinalBlowUp')?.trim(), ctx());
        this.runOcl(m.get('OCLFinalBlowUp')?.trim(), root, r.owner);
        return true;
      }
    }
    root.rotation.set(-j.roll, j.pitch, r.angle, 'ZYX');
    r.drawable.update(dt, { speed: 0, yawRate: 0, turretAngle: 0, built: 1 });
    return false;
  }

  private startHeliCrash(drawable: Drawable, t: ThingTemplate, owner: number, m: RuleBlock): void {
    drawable.setConditions(new Set(['DYING']));
    const deg = Math.PI / 180;
    const bladeDelay = (m.num('MinBladeFlyOffDelay', 1500) + Math.random() * (m.num('MaxBladeFlyOffDelay', 1500) - m.num('MinBladeFlyOffDelay', 1500))) / 1000;
    const smokeBone = m.get('AttachParticleBone')?.trim();
    const smokeAt = (smokeBone && drawable.findBone(smokeBone)) || drawable.root;
    const smoke = m.get('AttachParticle') ? this.ctx.fx.createParticleSystem(m.get('AttachParticle')!.trim(), smokeAt, { groundHeight: this.groundHeight }) : undefined;
    this.runOcl(m.get('OCLEjectPilot')?.trim(), drawable.root, owner);
    this.list.push({
      drawable,
      velocity: new THREE.Vector3(),
      spin: new THREE.Vector3(),
      age: 0,
      dieAt: Infinity,
      death: undefined,
      deathStarted: false,
      midpointDone: false,
      bounce: false,
      template: t,
      angle: drawable.root.rotation.z,
      owner,
      sinking: 0,
      heli: {
        block: m,
        orbitAngle: drawable.root.rotation.z,
        forwardSpeed: m.num('SpiralOrbitForwardSpeed', 350),
        selfSpin: m.num('MinSelfSpin', 100) * deg,
        spinDirection: 1,
        nextSpinUpdate: 0,
        bladeAt: bladeDelay,
        bladeDone: false,
        groundAt: -1,
        smoke: smoke ?? undefined,
      },
    });
  }

  /**
   * Spiral: orbit left at SpiralOrbitTurnRate with a damped forward push, self-spin ping-pong
   * between Min/MaxSelfSpin, fall at FallHowFast of gravity; blades fly off; ground hit, then
   * the final blow-up after DelayFromGroundToFinalDeath leaves FinalRubbleObject.
   * Returns true when the wreck is finished.
   */
  private updateHeliCrash(r: Remnant, h: HeliCrash, dt: number): boolean {
    const m = h.block;
    const root = r.drawable.root;
    const deg = Math.PI / 180;
    const ground = this.groundHeight(root.position.x, root.position.y);
    const ctx = { owner: r.owner, position: root.position.clone(), object: root, radius: r.template?.geometry.major ?? 10, groundHeight: this.groundHeight };
    if (h.groundAt < 0) {
      // Speeds are per 30 Hz frame in the engine; damping applies per frame.
      h.orbitAngle += m.num('SpiralOrbitTurnRate', 140) * deg * dt;
      h.forwardSpeed *= Math.pow(m.num('SpiralOrbitForwardSpeedDamping', 0.9999), dt * 30);
      const push = Math.min(90, h.forwardSpeed * 0.2);
      r.velocity.x += (Math.cos(h.orbitAngle) * push - r.velocity.x) * Math.min(1, dt * 2);
      r.velocity.y += (Math.sin(h.orbitAngle) * push - r.velocity.y) * Math.min(1, dt * 2);
      const fall = Math.abs(GRAVITY) * (m.num('FallHowFast', 12) / 100);
      r.velocity.z -= fall * dt;
      if (r.age >= h.nextSpinUpdate) {
        h.nextSpinUpdate = r.age + m.num('SelfSpinUpdateDelay', 100) / 1000;
        h.selfSpin += h.spinDirection * m.num('SelfSpinUpdateAmount', 10) * deg;
        const min = m.num('MinSelfSpin', 100) * deg;
        const max = m.num('MaxSelfSpin', 300) * deg;
        if (h.selfSpin >= max || h.selfSpin <= min) h.spinDirection = -h.spinDirection;
      }
      root.rotation.z += h.selfSpin * dt;
      root.position.addScaledVector(r.velocity, dt);
      if (!h.bladeDone && r.age >= h.bladeAt) {
        h.bladeDone = true;
        const boneName = m.get('BladeBoneName')?.trim();
        const bone = boneName ? r.drawable.findBone(boneName) : undefined;
        if (bone) bone.visible = false;
        const at = bone ?? root;
        this.ctx.fx.playFxList(m.get('FXBlade')?.trim(), { ...ctx, position: at.getWorldPosition(new THREE.Vector3()) });
        this.runOcl(m.get('OCLBlade')?.trim(), at, r.owner);
      }
      if (root.position.z <= ground) {
        root.position.z = ground;
        r.velocity.set(0, 0, 0);
        h.groundAt = r.age;
        h.smoke?.stop();
        this.ctx.fx.playFxList(m.get('FXHitGround')?.trim(), ctx);
        this.runOcl(m.get('OCLHitGround')?.trim(), root, r.owner);
      }
      return false;
    }
    if (r.age - h.groundAt < m.num('DelayFromGroundToFinalDeath', 1500) / 1000) {
      return false;
    }
    this.ctx.fx.playFxList(m.get('FXFinalBlowUp')?.trim(), ctx);
    this.runOcl(m.get('OCLFinalBlowUp')?.trim(), root, r.owner);
    const rubble = m.get('FinalRubbleObject')?.trim();
    const rt = rubble ? this.templates.thing(rubble) : undefined;
    if (rt) this.spawnObject(rt, new RuleBlock([]), root, r.owner);
    return true;
  }

  /** Runs an ObjectCreationList at an object's transform (CreateObject + CreateDebris). */
  runOcl(name: string | undefined, at: THREE.Object3D, owner: number, debrisOnly = false): void {
    const ocl = name ? this.templates.rules.get('ObjectCreationList', name) : undefined;
    if (!ocl) {
      return;
    }
    for (const node of ocl.nodes) {
      if (node.length !== 3) {
        continue;
      }
      const block = new RuleBlock(node[2]);
      if (/^createobject$/i.test(node[0]) && !debrisOnly) {
        const names = (block.get('ObjectNames') ?? '').trim().split(/\s+/).filter(Boolean);
        const count = block.num('Count', 1);
        for (let i = 0; i < count; i++) {
          const t = names.length ? this.templates.thing(names[Math.floor(Math.random() * names.length)]!) : undefined;
          // Units, structures and damage fields are real sim objects (spawned there).
          if (t && !isLogicSpawn(t)) {
            this.spawnObject(t, block, at, owner);
          }
        }
      } else if (/^createdebris$/i.test(node[0])) {
        const models = (block.get('ModelNames') ?? '').trim().split(/\s+/).filter(Boolean);
        const count = block.num('Count', 1);
        for (let i = 0; i < count && models.length; i++) {
          this.spawnDebris(models[Math.floor(Math.random() * models.length)]!, block, at);
        }
      }
    }
  }

  private launch(block: RuleBlock, at: THREE.Object3D): { position: THREE.Vector3; velocity: THREE.Vector3; spin: THREE.Vector3; bounce: boolean } {
    const offset = parseCoord(block.get('Offset'));
    const local = new THREE.Vector3(offset.x, offset.y, offset.z);
    at.updateWorldMatrix(true, false);
    const position = local.applyMatrix4(at.matrixWorld);
    const disposition = (block.get('Disposition') ?? 'LIKE_EXISTING').toUpperCase();
    const velocity = new THREE.Vector3();
    const spin = new THREE.Vector3();
    const flying = /SEND_IT_FLYING|RANDOM_FORCE|SEND_IT_UP|SEND_IT_OUT/.test(disposition);
    if (flying) {
      const mass = Math.max(1, block.num('Mass', 10));
      const force = block.num('MinForceMagnitude', 50) + Math.random() * (block.num('MaxForceMagnitude', 100) - block.num('MinForceMagnitude', 50));
      const pitch = THREE.MathUtils.degToRad(block.num('MinForcePitch', 45) + Math.random() * (block.num('MaxForcePitch', 80) - block.num('MinForcePitch', 45)));
      const yaw = Math.random() * Math.PI * 2;
      // Forces in the INI are tuned for the engine's 30 Hz integration; scale to units/s.
      const speed = Math.min(160, (force / mass) * 6);
      velocity.set(Math.cos(yaw) * Math.cos(pitch) * speed, Math.sin(yaw) * Math.cos(pitch) * speed, Math.sin(pitch) * speed);
      const rate = THREE.MathUtils.degToRad(block.num('SpinRate', 180));
      spin.set((Math.random() - 0.5) * rate, (Math.random() - 0.5) * rate, (Math.random() - 0.5) * rate);
    }
    return { position, velocity, spin, bounce: flying };
  }

  private spawnObject(t: ThingTemplate, block: RuleBlock, at: THREE.Object3D, owner: number): void {
    const drawable = new Drawable(this.ctx, this.drawModules(t), this.teamColors.get(owner));
    const { position, velocity, spin, bounce } = this.launch(block, at);
    drawable.root.position.copy(position);
    drawable.root.rotation.z = at.rotation.z;
    drawable.setConditions(new Set());
    this.scene.add(drawable.root);
    const lifetime = t.block.modules('LifetimeUpdate')[0];
    const life = lifetime
      ? (lifetime.num('MinLifetime', 2000) + Math.random() * (lifetime.num('MaxLifetime', 2000) - lifetime.num('MinLifetime', 2000))) / 1000
      : 10;
    const slow = t.block.modules('SlowDeathBehavior')[0];
    this.list.push({
      drawable,
      velocity,
      spin,
      age: 0,
      dieAt: life,
      death: slow ? parseSlowDeath(slow) : { destructionDelay: 2, sinkDelay: 0, sinkRate: 3, fx: [], ocl: [] },
      deathStarted: false,
      midpointDone: false,
      bounce,
      template: t,
      angle: at.rotation.z,
      owner,
      sinking: 0,
    });
  }

  private spawnDebris(model: string, block: RuleBlock, at: THREE.Object3D): void {
    const modules: DrawModuleData[] = [
      simpleDrawModule({ staticModel: model }),
    ];
    const drawable = new Drawable(this.ctx, modules, undefined);
    const { position, velocity, spin } = this.launch(block, at);
    drawable.root.position.copy(position);
    drawable.root.rotation.z = at.rotation.z;
    drawable.setConditions(new Set(['DEBRIS']));
    this.scene.add(drawable.root);
    const trail = block.get('ParticleSystem');
    if (trail) {
      this.ctx.fx.createParticleSystem(trail, drawable.root);
    }
    const life = (block.num('MinLifetime', 3000) + Math.random() * (block.num('MaxLifetime', 5000) - block.num('MinLifetime', 3000))) / 1000;
    this.list.push({
      drawable,
      velocity,
      spin,
      age: 0,
      dieAt: life,
      death: { destructionDelay: 2, sinkDelay: 0, sinkRate: 4, fx: [], ocl: [] },
      deathStarted: false,
      midpointDone: false,
      bounce: true,
      template: undefined,
      angle: 0,
      owner: -1,
      sinking: 0,
    });
  }

  update(dt: number): void {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const r = this.list[i]!;
      r.age += dt;
      if (r.topple) {
        if (this.updateTopple(r, r.topple, dt)) {
          this.kept.push(r.drawable);
          this.list.splice(i, 1);
        }
        continue;
      }
      if (r.collapse) {
        if (this.updateCollapse(r, r.collapse, dt)) {
          // Collapsed: the POST_COLLAPSE ruin stays for the rest of the match.
          this.kept.push(r.drawable);
          this.list.splice(i, 1);
        }
        continue;
      }
      if (r.jet) {
        if (this.updateJetCrash(r, r.jet, dt)) {
          r.drawable.dispose();
          this.list.splice(i, 1);
        }
        continue;
      }
      if (r.heli) {
        if (this.updateHeliCrash(r, r.heli, dt)) {
          r.heli.smoke?.stop();
          r.drawable.dispose();
          this.list.splice(i, 1);
        }
        continue;
      }
      const root = r.drawable.root;
      const ground = this.groundHeight(root.position.x, root.position.y);
      if (r.flung === 'air') {
        if (!r.deathStarted && r.death) {
          r.deathStarted = true;
          this.runPhase(r.death, 'INITIAL', { position: root.position.clone(), object: root, radius: r.template?.geometry.major ?? 10, groundHeight: this.groundHeight }, root, r.owner);
        }
        // Engine gravity; the death clock is held while airborne (SlowDeathBehavior::update).
        r.velocity.z += -64 * dt;
        root.position.addScaledVector(r.velocity, dt);
        root.rotation.z = Math.atan2(r.velocity.y, r.velocity.x);
        r.age -= dt;
        if (root.position.z <= this.groundHeight(root.position.x, root.position.y)) {
          root.position.z = this.groundHeight(root.position.x, root.position.y);
          r.velocity.set(0, 0, 0);
          r.flung = 'landed';
          const flags = new Set(['DYING', 'EXPLODED_BOUNCING']);
          r.drawable.setConditions(flags);
        }
        r.drawable.update(dt, { speed: 0, yawRate: 0, turretAngle: 0, built: 1 });
        continue;
      }
      // Ballistic motion for flung debris and hulks.
      if (r.velocity.lengthSq() > 0.01 || root.position.z > ground + 0.5) {
        r.velocity.z += GRAVITY * dt;
        root.position.addScaledVector(r.velocity, dt);
        root.rotation.x += r.spin.x * dt;
        root.rotation.y += r.spin.y * dt;
        root.rotation.z += r.spin.z * dt;
        if (root.position.z < ground) {
          root.position.z = ground;
          if (r.bounce && Math.abs(r.velocity.z) > 20) {
            r.velocity.z *= -0.35;
            r.velocity.x *= 0.6;
            r.velocity.y *= 0.6;
            r.spin.multiplyScalar(0.5);
          } else {
            r.velocity.set(0, 0, 0);
            r.spin.set(0, 0, 0);
          }
        }
      }
      const death = r.death;
      if (death && r.age >= r.dieAt) {
        const t = r.age - r.dieAt;
        const ctx = { position: root.position.clone(), object: root, radius: r.template?.geometry.major ?? 10, groundHeight: this.groundHeight };
        if (!r.deathStarted) {
          r.deathStarted = true;
          this.runPhase(death, 'INITIAL', ctx, root, r.owner);
        }
        if (!r.midpointDone && t >= (death.midpoint ?? death.destructionDelay / 2)) {
          r.midpointDone = true;
          this.runPhase(death, 'MIDPOINT', ctx, root, r.owner);
        }
        if (t >= death.sinkDelay && death.sinkRate > 0) {
          r.sinking += death.sinkRate * dt;
          root.position.z -= death.sinkRate * dt;
        }
        if (t >= death.destructionDelay) {
          this.runPhase(death, 'FINAL', ctx, root, r.owner);
          r.drawable.dispose();
          this.list.splice(i, 1);
          continue;
        }
      }
      r.drawable.update(dt, { speed: 0, yawRate: 0, turretAngle: 0, built: 1 });
    }
  }

  /** SlowDeathBehavior::doPhaseStuff: one FX list and one OCL of the phase (the sim's pick). */
  private runPhase(death: SlowDeath, phase: string, ctx: { position: THREE.Vector3; object: THREE.Object3D; radius: number; groundHeight: (x: number, y: number) => number }, at: THREE.Object3D, owner: number): void {
    const fx = death.fx.filter((f) => f.phase === phase);
    const ocl = death.ocl.filter((o) => o.phase === phase);
    const pick = death.picks?.[phase];
    const fxIndex = pick ? pick.fx : Math.floor(Math.random() * fx.length);
    const oclIndex = pick ? pick.ocl : Math.floor(Math.random() * ocl.length);
    if (fx[fxIndex]) this.ctx.fx.playFxList(fx[fxIndex]!.name, { ...ctx, owner });
    if (ocl[oclIndex]) this.runOcl(ocl[oclIndex]!.name, at, owner);
  }
}
