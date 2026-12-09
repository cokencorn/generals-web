/**
 * Visual effects engine: ParticleSystems and FXLists driven by the original INI data.
 * Simulation is a port of ParticleSys.cpp / FXList.cpp running at the engine's 30 Hz logic rate;
 * rendering batches particles per (texture, shader) into instanced billboards and streak ribbons.
 */
import * as THREE from 'three';
import type { Rules } from '@gw/sim/rules.ts';
import { parseFxList, type FxNugget, type ParticleNugget } from './fxlist.ts';
import { LightPulseSystem, ScorchSystem, TracerSystem } from './extras.ts';
import { ParticleManager, type GroundHeightFn, type ParticleSystem } from './particles.ts';
import { ParticleRenderer, TextureStore } from './renderer.ts';
import { rand, randReal } from './template.ts';

export interface FxContext {
  /** World position where the FX plays. */
  position: THREE.Vector3;
  /** Hidden effects still route sound nuggets through the audio event's shroud policy. */
  soundOnly?: boolean;
  /** Owning player only for original doFXObj calls, not doFXPos. */
  owner?: number;
  /** Optional facing (unit vector) used for Offset/orientation (e.g. muzzle direction). */
  direction?: THREE.Vector3;
  /** Optional target position (tracers). */
  target?: THREE.Vector3;
  /** Object the FX relates to: used for FXListAtBonePos bones, AttachToObject, and radius (userData.radius). */
  object?: THREE.Object3D;
  /** Radius of the caller (UseCallersRadius / RadiusAsPercentOfObjectSize). */
  radius?: number;
  /** Terrain height lookup for CreateAtGroundHeight and ground-aligned particles. */
  groundHeight?: (x: number, y: number) => number;
}

export interface ParticleHandle {
  stop(): void;
  readonly alive: boolean;
  setPosition(p: THREE.Vector3): void;
  /** Re-orients an unattached system (local X axis = direction, Z up). */
  setDirection(d: THREE.Vector3): void;
}

/** Logic frame length: the engine updates particles 30 times per second. */
const FRAME = 1 / 30;
/** Most logic frames simulated per update() call (avoids a catch-up spiral after a stall). */
const MAX_STEPS = 6;
/** FXListAtBonePos nesting guard. */
const MAX_FX_DEPTH = 4;
/** Default tracer speed when neither the nugget nor the caller gives one (units per frame). */
const DEFAULT_TRACER_SPEED = 600 / 30;

const tmpOffset = new THREE.Vector3();
const tmpPos = new THREE.Vector3();
const tmpQuat = new THREE.Quaternion();
const tmpScale = new THREE.Vector3();
const tmpColor = new THREE.Color();
const tmpDir = new THREE.Vector3();
const tmpY = new THREE.Vector3();
const tmpZ = new THREE.Vector3();
const zAxis = new THREE.Vector3(0, 0, 1);

/**
 * Matrix3D::buildTransformMatrix(pos, dir) rotation: X = dir, Y = Z × X, Z = X × Y.
 * Falls back to identity for a (near) vertical or zero direction.
 */
function directionMatrix(dir: THREE.Vector3, out: THREE.Matrix4): THREE.Matrix4 {
  const x = tmpDir.copy(dir);
  if (x.lengthSq() < 1e-12) {
    return out.identity();
  }
  x.normalize();
  const y = tmpY.crossVectors(zAxis, x);
  if (y.lengthSq() < 1e-8) {
    y.set(0, 1, 0);
  }
  y.normalize();
  const z = tmpZ.crossVectors(x, y).normalize();
  return out.makeBasis(x, y, z);
}

function objectRotation(obj: THREE.Object3D, out: THREE.Matrix4): THREE.Matrix4 {
  obj.updateWorldMatrix(true, false);
  obj.matrixWorld.decompose(tmpPos, tmpQuat, tmpScale);
  return out.makeRotationFromQuaternion(tmpQuat);
}

/** Pivot objects named `name` (exact), found on `root` by w3d name or Object3D name. */
function findBones(root: THREE.Object3D, name: string): THREE.Object3D[] {
  const wanted = name.toLowerCase();
  const found: THREE.Object3D[] = [];
  root.traverse((obj) => {
    const w3d = obj.userData['w3dName'];
    const n = (typeof w3d === 'string' ? w3d : obj.name).toLowerCase();
    if (n === wanted) {
      found.push(obj);
    }
  });
  return found;
}

export class FxSystem {
  private readonly scene: THREE.Scene;
  private readonly rules: Rules;
  private readonly manager: ParticleManager;
  private readonly renderer: ParticleRenderer;
  private readonly tracers = new TracerSystem();
  private readonly scorches: ScorchSystem;
  private readonly lights: LightPulseSystem;
  private readonly fxLists = new Map<string, FxNugget[] | null>();
  private readonly warned = new Set<string>();
  private accumulator = 0;

  onViewShake: (intensity: number, position?: THREE.Vector3) => void = () => {};
  onSound: (name: string, position: THREE.Vector3, owner?: number) => void = () => {};

  constructor(scene: THREE.Scene, rules: Rules, loadTexture: (name: string) => Promise<THREE.Texture>) {
    this.scene = scene;
    this.rules = rules;
    this.manager = new ParticleManager(rules);
    this.renderer = new ParticleRenderer(scene, new TextureStore(loadTexture));
    this.scorches = new ScorchSystem(scene, loadTexture);
    this.lights = new LightPulseSystem(scene);
  }

  /** Live particle count (for perf HUD). */
  get particleCount(): number {
    return this.manager.particleCount;
  }

  /** Live particle systems. */
  get systemCount(): number {
    return this.manager.systems.length;
  }

  /** Particle/streak/tracer draw calls issued last frame. */
  get drawCalls(): number {
    return this.renderer.drawCalls;
  }

  /** Particle cap (engine MaxParticleCount); lower priorities are dropped first. */
  get maxParticles(): number {
    return this.manager.maxParticles;
  }

  set maxParticles(value: number) {
    this.manager.maxParticles = value;
  }

  /** Default terrain lookup used when an FxContext has no groundHeight. */
  get groundHeight(): GroundHeightFn | null {
    return this.manager.groundHeight;
  }

  set groundHeight(fn: GroundHeightFn | null) {
    this.manager.groundHeight = fn;
  }

  /** Peak intensity of LightPulse point lights. */
  get lightIntensity(): number {
    return this.lights.intensity;
  }

  set lightIntensity(value: number) {
    this.lights.intensity = value;
  }

  /** Plays an FXList by name (no-op + one warning if unknown). */
  playFxList(name: string | undefined, ctx: FxContext): void {
    this.playFx(name, ctx, 0);
  }

  /**
   * Starts a (usually continuous) particle system, e.g. building damage smoke or missile exhaust.
   * If `attach` is an Object3D the system follows it (world position and rotation each frame).
   */
  createParticleSystem(name: string, attach: THREE.Object3D | THREE.Vector3, ctx?: Partial<FxContext>): ParticleHandle | undefined {
    const template = this.manager.findTemplate(name);
    if (!template) {
      return undefined;
    }
    const sys = this.manager.createSystem(template, true);
    sys.groundHeight = ctx?.groundHeight ?? null;
    if (ctx?.direction) {
      sys.setLocalRotation(directionMatrix(ctx.direction, scratchMatrix));
    }
    if (attach instanceof THREE.Vector3) {
      sys.setPosition(attach.x, attach.y, attach.z);
    } else {
      sys.attachTo(attach);
    }
    if (ctx?.radius) {
      sys.setEmissionRadius(ctx.radius);
    }
    return makeHandle(sys);
  }

  /** Advance and render; camera needed for billboards. */
  update(dt: number, camera: THREE.Camera): void {
    void camera; // billboards use the view matrix of whichever camera renders the scene
    this.accumulator += Math.min(Math.max(dt, 0), 0.25);
    let steps = 0;
    while (this.accumulator >= FRAME) {
      this.accumulator -= FRAME;
      if (steps < MAX_STEPS) {
        this.manager.step();
        this.tracers.step();
        steps++;
      }
    }
    this.lights.update(Math.max(dt, 0) / FRAME);
    const alpha = this.accumulator / FRAME;
    this.renderer.begin();
    this.renderer.writeSystems(this.manager, alpha);
    this.tracers.write(this.renderer, alpha);
    this.renderer.end();
  }

  /** Removes every particle system, tracer and scorch mark. */
  clear(): void {
    this.manager.clear();
    this.scorches.clear();
  }

  // -------------------------------------------------------------------------------------------

  private findFxList(name: string): FxNugget[] | null {
    const key = name.toLowerCase();
    let list = this.fxLists.get(key);
    if (list === undefined) {
      let block = this.rules.get('FXList', name);
      if (!block) {
        const match = this.rules.names('FXList').find((n) => n.toLowerCase() === key);
        block = match ? this.rules.get('FXList', match) : undefined;
      }
      list = block ? parseFxList(block) : null;
      this.fxLists.set(key, list);
    }
    return list;
  }

  private playFx(name: string | undefined, ctx: FxContext, depth: number): void {
    if (!name || name.toLowerCase() === 'none' || depth > MAX_FX_DEPTH) {
      return;
    }
    const nuggets = this.findFxList(name);
    if (!nuggets) {
      if (!this.warned.has(name.toLowerCase())) {
        this.warned.add(name.toLowerCase());
        console.warn(`[fx] unknown FXList ${name}`);
      }
      return;
    }
    // The primary matrix: a caller-supplied facing (doFXPos with a muzzle matrix) wins over the object's transform (doFXObj).
    let mtx: THREE.Matrix4 | null = null;
    if (ctx.direction) {
      mtx = directionMatrix(ctx.direction, fxMatrix);
    } else if (ctx.object) {
      mtx = objectRotation(ctx.object, fxMatrix);
    }
    // doFXObj passes an override radius of 0; only positional calls carry the caller's radius
    const overrideRadius = ctx.radius ?? 0;
    for (const nugget of nuggets) {
      if (ctx.soundOnly && nugget.kind !== 'Sound' && nugget.kind !== 'FXListAtBonePos') continue;
      switch (nugget.kind) {
        case 'ParticleSystem':
          this.doParticleNugget(nugget, ctx, mtx, overrideRadius);
          break;
        case 'LightPulse': {
          let radius = nugget.radius;
          if (nugget.radiusPercent > 0) {
            const objRadius = ctx.radius ?? (ctx.object ? Number(ctx.object.userData['radius']) || 0 : 0);
            if (objRadius > 0) {
              radius = objRadius * nugget.radiusPercent;
            }
          }
          this.lights.spawn(ctx.position, nugget.r, nugget.g, nugget.b, radius, nugget.increaseFrames, nugget.decreaseFrames);
          break;
        }
        case 'ViewShake':
          this.onViewShake(nugget.intensity, ctx.position);
          break;
        case 'TerrainScorch': {
          const type = nugget.type < 0 ? Math.floor(Math.random() * 4) : nugget.type;
          const ground = ctx.groundHeight ?? this.manager.groundHeight;
          const z = ground ? ground(ctx.position.x, ctx.position.y) : ctx.position.z;
          this.scorches.add(ctx.position.x, ctx.position.y, z, nugget.radius, type);
          break;
        }
        case 'Tracer': {
          if (!ctx.target || nugget.probability <= Math.random()) {
            break;
          }
          const speed = nugget.speed || DEFAULT_TRACER_SPEED;
          tmpColor.setRGB(nugget.r, nugget.g, nugget.b);
          this.tracers.spawn(ctx.position, ctx.target, speed, nugget.length, nugget.width, tmpColor, nugget.decayAt);
          break;
        }
        case 'Sound':
          if (nugget.name) {
            this.onSound(nugget.name, ctx.position, ctx.owner);
          }
          break;
        case 'FXListAtBonePos':
          this.doBoneNugget(nugget.fx, nugget.boneName, nugget.orientToBone, ctx, depth);
          break;
      }
    }
  }

  /** ParticleSystemFXNugget::reallyDoFX. */
  private doParticleNugget(n: ParticleNugget, ctx: FxContext, primaryMtx: THREE.Matrix4 | null, overrideRadius: number): void {
    const template = this.manager.findTemplate(n.name);
    if (!template) {
      return;
    }
    let mtx = primaryMtx;
    if (n.ricochet && ctx.direction) {
      // orient away from the attacker: the direction of travel of the incoming shot
      mtx = ricochetMatrix.makeRotationZ(Math.atan2(ctx.direction.y, ctx.direction.x));
    }
    tmpOffset.set(n.offset[0], n.offset[1], n.offset[2]);
    if (mtx) {
      tmpOffset.applyMatrix4(mtx); // rotation-only matrix (adjustVector)
    }
    const p = ctx.position;
    const ground = ctx.groundHeight ?? this.manager.groundHeight;
    const attachObject = n.attachToObject ? ctx.object : undefined;
    for (let i = 0; i < n.count; i++) {
      const sys = this.manager.createSystem(template, true);
      sys.groundHeight = ctx.groundHeight ?? null;
      const radius = rand(n.radius);
      const angle = randReal(0, 2 * Math.PI);
      const x = p.x + tmpOffset.x + radius * Math.cos(angle);
      const y = p.y + tmpOffset.y + radius * Math.sin(angle);
      const z = n.createAtGroundHeight ? (ground ? ground(x, y) : 0) : p.z + tmpOffset.z + rand(n.height);
      if (n.orientToObject && mtx) {
        sys.setLocalRotation(mtx);
      }
      if (n.rotateX !== 0) {
        sys.rotateLocal('x', n.rotateX);
      }
      if (n.rotateY !== 0) {
        sys.rotateLocal('y', n.rotateY);
      }
      if (n.rotateZ !== 0) {
        sys.rotateLocal('z', n.rotateZ);
      }
      if (attachObject) {
        sys.attachTo(attachObject);
      } else {
        sys.setPosition(x, y, z);
      }
      const delayMs = rand(n.delay);
      if (delayMs >= 0) {
        sys.delayLeft = Math.ceil(delayMs / (1000 / 30));
      }
      if (n.useCallersRadius && overrideRadius) {
        sys.setEmissionRadius(overrideRadius);
      }
    }
  }

  /** FXListAtBonePosFXNugget: the unadorned bone name, then NAME01, NAME02, ... */
  private doBoneNugget(fx: string, boneName: string, orient: boolean, ctx: FxContext, depth: number): void {
    const obj = ctx.object;
    if (!obj || !fx || !boneName) {
      return;
    }
    const bones = findBones(obj, boneName);
    for (let i = 1; i < 100; i++) {
      const numbered = findBones(obj, `${boneName}${String(i).padStart(2, '0')}`);
      if (numbered.length === 0) {
        break;
      }
      bones.push(...numbered);
    }
    for (const bone of bones) {
      bone.updateWorldMatrix(true, false);
      const position = new THREE.Vector3().setFromMatrixPosition(bone.matrixWorld);
      const sub: FxContext = { position, groundHeight: ctx.groundHeight, radius: ctx.radius, soundOnly: ctx.soundOnly };
      if (orient) {
        sub.direction = new THREE.Vector3().setFromMatrixColumn(bone.matrixWorld, 0).normalize();
      }
      this.playFx(fx, sub, depth + 1);
    }
  }
}

const scratchMatrix = new THREE.Matrix4();
const fxMatrix = new THREE.Matrix4();
const ricochetMatrix = new THREE.Matrix4();

function makeHandle(sys: ParticleSystem): ParticleHandle {
  const id = sys.id;
  const valid = (): boolean => sys.id === id && !sys.removed;
  return {
    stop(): void {
      if (valid()) {
        sys.destroy();
      }
    },
    get alive(): boolean {
      return valid();
    },
    setPosition(p: THREE.Vector3): void {
      if (valid()) {
        sys.setPosition(p.x, p.y, p.z);
      }
    },
    setDirection(d: THREE.Vector3): void {
      if (valid()) {
        sys.setLocalRotation(directionMatrix(d, scratchMatrix));
      }
    },
  };
}
