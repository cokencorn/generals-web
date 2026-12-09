import * as THREE from 'three';
import type { W3DAssetManager } from '../w3d/index.ts';
import { findBone, setTeamColor } from '../w3d/index.ts';
import { cloneW3DMaterial } from '../w3d/materials.ts';
import { naturalAnimationDuration, randomAnimationStart, maintainedAnimationStart } from '../w3d/animation.ts';
import { bestState, type AnimEntry, type ConditionStateInfo, type DrawModuleData } from './draw-module.ts';
import type { FxApi, ParticleHandleLike } from './fx-api.ts';

const Z_AXIS = new THREE.Vector3(0, 0, 1);
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const X_AXIS = new THREE.Vector3(1, 0, 0);

export interface DrawContext {
  assets: W3DAssetManager;
  fx: FxApi;
}

/** Per-frame inputs from the simulation (already interpolated). */
export interface DrawUpdate {
  /** Ground speed in units/s (signed: negative when reversing). */
  speed: number;
  /** Body yaw rate in rad/s (steering). */
  yawRate: number;
  turretAngle: number;
  /** Turret elevation in radians (TurretPitch bones). */
  turretPitch?: number;
  built: number;
  /** Explicit duration assigned by a logic module, in seconds. */
  animationDuration?: number;
  /** Rounds left per weapon slot (launch-bone missiles, WeaponHideShowBone). */
  clips?: Record<string, { remaining: number; max: number }>;
  /** Current locomotor top speed (units/s), for tread thresholds. */
  maxSpeed?: number;
  /** Speeding up (not braking) — trucks spray dirt. */
  accelerating?: boolean;
  airborne?: boolean;
  /** Steering angle of the front wheels (radians), from the wheel physics. */
  wheelAngle?: number;
  wheelOffsets?: { frontLeft: number; frontRight: number; rearLeft: number; rearRight: number };
}

interface BoneRest {
  bone: THREE.Object3D;
  rest: THREE.Quaternion;
  restPosition: THREE.Vector3;
}

interface ModuleInstance {
  data: DrawModuleData;
  state: ConditionStateInfo | undefined;
  modelName: string | null;
  object: THREE.Object3D | undefined;
  /** Model height (for construction height adjustment). */
  height: number;
  loadToken: number;
  mixer: THREE.AnimationMixer | undefined;
  action: THREE.AnimationAction | undefined;
  animationName: string | undefined;
  particles: ParticleHandleLike[];
  /** Tread textures by side (TREADSL / TREADSR / other), with their UV offsets. */
  treadTextures: Array<{ texture: THREE.Texture; side: 'L' | 'R' | 'M' }>;
  treadOffset: number;
  treadClock: number;
  treadDebris: ParticleHandleLike[];
  truckFx: { dust?: ParticleHandleLike; dirt?: ParticleHandleLike; powerslide?: ParticleHandleLike };
  rearWheelRotation: number;
  wheels: Array<BoneRest & { front: boolean; side: 'frontLeft' | 'frontRight' | 'rearLeft' | 'rearRight' }>;
  wheelRotation: number;
  turret: BoneRest | undefined;
  turretPitch: BoneRest | undefined;
  recoil: Map<string, BoneRest & { kick: number }>;
  muzzles: Map<string, THREE.Object3D[]>;
  muzzleUntil: Map<string, number>;
  /** Every MUZZLEFX/TURRETFX mesh; used when a state doesn't name the flash explicitly. */
  flashes: THREE.Object3D[];
  flashUntil: number;
  bones: Map<string, THREE.Object3D | null>;
  /** Last supply share applied (and to which loaded model). */
  supplyShown?: number;
  supplyObject?: THREE.Object3D;
  /** The animation entry now playing, its index in the state's pool, and its speed factor. */
  animEntry?: AnimEntry;
  animIndex?: number;
  animSpeed?: number;
  /** Waiting to be parented to another module's bone. */
  attachPending?: boolean;
  /** Last clip state applied per slot. */
  clipKeys: Map<string, string>;
  /** State to enter once the current TransitionState animation finishes. */
  pending: ConditionStateInfo | undefined;
  pendingSince: number;
}

/**
 * Client representation of one object, mirroring W3DModelDraw/W3DTankDraw/W3DTruckDraw:
 * every Draw module picks its best condition state for the current model-condition flags
 * and shows that state's model, animation, sub-object visibility and attached particles.
 */
export class Drawable {
  /**
   * Model conditions every drawable carries on this map (ForceModelsToFollowTimeOfDay /
   * ForceModelsToFollowWeather: NIGHT on night maps, SNOW on snowy ones).
   */
  static globalConditions: ReadonlySet<string> = new Set();

  readonly root = new THREE.Group();
  private readonly modules: ModuleInstance[];
  private readonly ctx: DrawContext;
  private readonly teamColor: THREE.Color | undefined;
  /** Sentinel so the first setConditions() call always evaluates states. */
  private flagsKey = '\u0000';
  private clock = 0;
  private built = 1;
  onModelChanged: () => void = () => {};
  private opacity = 1;
  /** Per-drawable material clones used while translucent (stealth), keyed by the shared material. */
  private readonly ghostMaterials = new Map<THREE.Material, THREE.Material>();
  /** Tint envelope (TintEnvelope): target colour, 0..1 level, whether sustaining. */
  private tintTarget: [number, number, number] = [0, 0, 0];
  private tintLevel = 0;
  private tintSustain = false;
  private tintKey = '';
  private tintApplied = false;
  /** Selection flash (Drawable::flashAsSelected): seconds since it started, or -1 when idle. */
  private flashTime = -1;
  private animationsPaused = false;
  private animationsUnderpowered = false;
  private readonly flashMaterials = new Map<THREE.Material, THREE.MeshLambertMaterial | THREE.MeshBasicMaterial>();

  /** Makes the whole drawable translucent (own stealthed units); 1 restores shared materials. */
  setOpacity(alpha: number): void {
    if (Math.abs(alpha - this.opacity) < 0.02) {
      return;
    }
    this.opacity = alpha;
    this.root.traverse((c) => {
      const mesh = c as THREE.Mesh;
      if (!mesh.isMesh) {
        return;
      }
      const original = (mesh.userData['opaqueMaterial'] ?? mesh.material) as THREE.Material | THREE.Material[];
      mesh.userData['opaqueMaterial'] = original;
      if (alpha >= 1) {
        mesh.material = original;
        return;
      }
      const ghost = (m: THREE.Material): THREE.Material => {
        let g = this.ghostMaterials.get(m);
        if (!g) {
          g = cloneW3DMaterial(m);
          g.transparent = true;
          g.depthWrite = false;
          this.ghostMaterials.set(m, g);
        }
        g.opacity = alpha * (m.opacity ?? 1);
        return g;
      };
      mesh.material = Array.isArray(original) ? original.map(ghost) : ghost(original);
    });
  }

  /**
   * Whether the model casts a shadow-map shadow: SHADOW_VOLUME objects do; SHADOW_DECAL ones
   * get a ground decal instead and SHADOW_NONE ones have none.
   */
  castsShadow = true;

  /** Persistent sub-object visibility set by upgrades (name → visible). */
  private readonly subObjectOverrides = new Map<string, boolean>();
  private subObjectKey = '';

  /** Replaces the upgrade sub-object overrides (applied now and after every state change). */
  setSubObjectOverrides(overrides: Array<[string, boolean]>): void {
    const key = overrides.map(([n, v]) => `${n}${v ? '+' : '-'}`).join(',');
    if (key === this.subObjectKey) return;
    this.subObjectKey = key;
    this.subObjectOverrides.clear();
    for (const [n, v] of overrides) this.subObjectOverrides.set(n, v);
    for (const m of this.modules) {
      if (!m.object) continue;
      for (const [name, visible] of this.subObjectOverrides) {
        for (const o of this.subObjects(m, name)) o.visible = visible;
      }
    }
  }

  constructor(ctx: DrawContext, modules: DrawModuleData[], teamColor: THREE.Color | undefined) {
    this.ctx = ctx;
    this.teamColor = teamColor;
    this.modules = modules.map((data) => ({
      data,
      state: undefined,
      modelName: null,
      object: undefined,
      height: 0,
      loadToken: 0,
      mixer: undefined,
      action: undefined,
      animationName: undefined,
      particles: [],
      treadTextures: [],
      treadOffset: 0,
      treadClock: 0,
      treadDebris: [],
      truckFx: {},
      rearWheelRotation: 0,
      wheels: [],
      wheelRotation: 0,
      turret: undefined,
      turretPitch: undefined,
      recoil: new Map(),
      muzzles: new Map(),
      muzzleUntil: new Map(),
      flashes: [],
      flashUntil: 0,
      bones: new Map(),
      pending: undefined,
      pendingSince: 0,
      clipKeys: new Map(),
    }));
  }

  /** True when every module's current model is loaded (or has none). */
  get ready(): boolean {
    return this.modules.every((m) => !m.modelName || m.object);
  }

  /** Applies model-condition flags; re-evaluates states only when the set changed. */
  setConditions(flags: Set<string>): void {
    // TheGlobalData time of day / weather: every drawable follows the map (NIGHT, SNOW).
    for (const g of Drawable.globalConditions) flags.add(g);
    const key = [...flags].sort().join(' ');
    if (key === this.flagsKey) {
      return;
    }
    this.flagsKey = key;
    for (const m of this.modules) {
      // IgnoreConditionStates: the module chooses its state as if those flags were clear.
      const seen = m.data.ignoreFlags.size ? new Set([...flags].filter((f) => !m.data.ignoreFlags.has(f))) : flags;
      const state = m.data.staticModel ? m.state : bestState(m.data, seen);
      if (m.data.staticModel && !m.object && m.loadToken === 0) {
        this.loadModel(m, m.data.staticModel, undefined);
        continue;
      }
      // While a transition plays, its destination counts as the current state.
      if (state !== (m.pending ?? m.state)) {
        this.enterState(m, state);
      }
    }
  }

  private enterState(m: ModuleInstance, target: ConditionStateInfo | undefined): void {
    const previous = m.state;
    // WaitForStateToFinishIfPossible: let the current (keyed) state's animation finish first.
    if (
      target &&
      previous &&
      target !== previous &&
      target.allowToFinishKey &&
      target.allowToFinishKey === previous.transitionKey &&
      m.action?.isRunning()
    ) {
      m.pending = target;
      m.pendingSince = this.clock;
      return;
    }
    // W3DModelDraw: keyed state → keyed state plays the matching TransitionState first.
    let state = target;
    m.pending = undefined;
    const transition =
      previous?.transitionKey && target?.transitionKey && previous !== target
        ? m.data.transitions.get(`${previous.transitionKey} ${target.transitionKey}`)
        : undefined;
    if (transition) {
      m.pending = target;
      m.pendingSince = this.clock;
      state = transition;
    }
    m.state = state;
    for (const p of m.particles) {
      p.stop();
    }
    m.particles = [];
    const model = state?.model ?? null;
    if (model?.toLowerCase() !== m.modelName?.toLowerCase()) {
      this.loadModel(m, model, state);
    } else if (m.object && state) {
      this.applyState(m, state, previous);
    }
  }

  private loadModel(m: ModuleInstance, name: string | null, state: ConditionStateInfo | undefined): void {
    m.modelName = name;
    const token = ++m.loadToken;
    if (!name) {
      this.detach(m);
      // Model = NONE states can still carry particle systems (fire fields: `ParticleSysBone = None X`).
      for (const pb of state?.particleBones ?? []) {
        const handle = this.ctx.fx.createParticleSystem(pb.system, this.root);
        if (handle) m.particles.push(handle);
      }
      return;
    }
    void this.ctx.assets.loadModel(name).then((object) => {
      if (token !== m.loadToken) {
        return;
      }
      this.detach(m);
      if (this.teamColor) {
        setTeamColor(object, this.teamColor);
      }
      const flashes: THREE.Object3D[] = [];
      object.traverse((c) => {
        const mesh = c as THREE.Mesh;
        if (!mesh.isMesh) {
          return;
        }
        mesh.castShadow = this.castsShadow;
        mesh.receiveShadow = true;
        const name = String(c.userData['w3dName'] ?? c.name).toUpperCase();
        // W3DModelDraw::hideAllHeadlights — headlight cones only show at night.
        if (name.includes('HEADLIGHT')) {
          mesh.visible = false;
          mesh.castShadow = false;
        }
        // Muzzle flashes are hidden until a weapon fires (shown by fired()).
        if (name.includes('MUZZLEFX') || name.includes('TURRETFX')) {
          mesh.visible = false;
          mesh.castShadow = false;
          flashes.push(mesh);
        }
      });
      m.object = object;
      m.flashes = flashes;
      m.bones.clear();
      const box = new THREE.Box3().setFromObject(object);
      m.height = Number.isFinite(box.max.z) ? Math.max(1, box.max.z - Math.min(0, box.min.z)) : 10;
      if (m.data.attachToBone) {
        // AttachToBoneInAnotherModule: parented to that bone once the other module has loaded.
        m.attachPending = true;
      } else {
        this.root.add(object);
      }
      this.bindTreadsAndWheels(m);
      // A model that arrives while the drawable is translucent (stealth, placement ghost) joins in.
      if (this.opacity < 1) {
        const alpha = this.opacity;
        this.opacity = 1;
        this.setOpacity(alpha);
      }
      if (state ?? m.state) {
        this.applyState(m, (state ?? m.state)!, undefined);
      }
      this.onModelChanged();
    });
  }

  private detach(m: ModuleInstance): void {
    if (m.object) {
      this.root.remove(m.object);
      m.mixer?.stopAllAction();
    }
    m.object = undefined;
    m.mixer = undefined;
    m.action = undefined;
    m.animationName = undefined;
    m.treadTextures = [];
    m.wheels = [];
    m.turret = undefined;
    m.turretPitch = undefined;
    m.recoil.clear();
    m.muzzles.clear();
    m.flashes = [];
  }

  private bone(m: ModuleInstance, name: string): THREE.Object3D | undefined {
    const key = name.toLowerCase();
    if (!m.bones.has(key)) {
      m.bones.set(key, (m.object && findBone(m.object, name)) ?? null);
    }
    return m.bones.get(key) ?? undefined;
  }

  private rest(bone: THREE.Object3D): BoneRest {
    return { bone, rest: bone.quaternion.clone(), restPosition: bone.position.clone() };
  }

  /** Sub-objects are addressed by the mesh name after the container dot (case-insensitive). */
  private subObjects(m: ModuleInstance, name: string): THREE.Object3D[] {
    const wanted = name.toLowerCase();
    const out: THREE.Object3D[] = [];
    m.object?.traverse((c) => {
      const full = String(c.userData['w3dName'] ?? c.name).toLowerCase();
      const short = full.includes('.') ? full.slice(full.indexOf('.') + 1) : full;
      if ((c as THREE.Mesh).isMesh && (short === wanted || full === wanted)) {
        out.push(c);
      }
    });
    return out;
  }

  private bindTreadsAndWheels(m: ModuleInstance): void {
    const d = m.data;
    if (d.treadRate > 0) {
      m.object?.traverse((c) => {
        const mesh = c as THREE.Mesh;
        const full = String(c.userData['w3dName'] ?? '').toLowerCase();
        const short = full.includes('.') ? full.slice(full.indexOf('.') + 1) : full;
        if (!mesh.isMesh || !short.startsWith('treads')) {
          return;
        }
        // Per-instance material + texture so each tank scrolls its own treads.
        const materials = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).map((mat) => {
          const clone = cloneW3DMaterial(mat) as THREE.MeshLambertMaterial;
          clone.userData['w3dNoUvScroll'] = true;
          if (clone.map) {
            clone.map = clone.map.clone();
            clone.map.wrapS = THREE.RepeatWrapping;
            clone.map.needsUpdate = true;
            const side = short[6] === 'l' ? 'L' : short[6] === 'r' ? 'R' : 'M';
            m.treadTextures.push({ texture: clone.map, side });
          }
          return clone;
        });
        mesh.material = Array.isArray(mesh.material) ? materials : materials[0]!;
      });
    }
    const wheelBones: Array<[string | undefined, boolean, 'frontLeft' | 'frontRight' | 'rearLeft' | 'rearRight']> = [
      [d.wheels.frontLeft, true, 'frontLeft'],
      [d.wheels.frontRight, true, 'frontRight'],
      [d.wheels.midFrontLeft, true, 'frontLeft'],
      [d.wheels.midFrontRight, true, 'frontRight'],
      [d.wheels.rearLeft, false, 'rearLeft'],
      [d.wheels.rearRight, false, 'rearRight'],
      [d.wheels.midRearLeft, false, 'rearLeft'],
      [d.wheels.midRearRight, false, 'rearRight'],
    ];
    for (const [name, front, side] of wheelBones) {
      const bone = name ? this.bone(m, name) : undefined;
      if (bone) {
        m.wheels.push({ ...this.rest(bone), front, side });
      }
    }
  }

  private applyState(m: ModuleInstance, state: ConditionStateInfo, previous: ConditionStateInfo | undefined): void {
    if (!m.object) {
      return;
    }
    m.clipKeys.clear();
    // Sub-object visibility.
    for (const name of state.hide) {
      for (const o of this.subObjects(m, name)) o.visible = false;
    }
    for (const name of state.show) {
      for (const o of this.subObjects(m, name)) o.visible = true;
    }
    // W3DModelDraw::showSubObject overrides (SubObjectsUpgrade) outlast state changes.
    for (const [name, visible] of this.subObjectOverrides) {
      for (const o of this.subObjects(m, name)) o.visible = visible;
    }
    // Muzzle flashes stay hidden until the weapon fires.
    m.muzzles.clear();
    for (const [slot, name] of state.muzzleFlash) {
      const meshes = this.subObjects(m, name);
      for (const o of meshes) o.visible = false;
      m.muzzles.set(slot, meshes);
    }
    // Turret and recoil bones.
    const turret = state.turret ? this.bone(m, state.turret) : undefined;
    m.turret = turret ? this.rest(turret) : undefined;
    const pitch = state.turretPitch ? this.bone(m, state.turretPitch) : undefined;
    m.turretPitch = pitch ? this.rest(pitch) : undefined;
    m.recoil.clear();
    for (const [slot, name] of state.recoilBone) {
      const bone = this.bone(m, name);
      if (bone) {
        m.recoil.set(slot, { ...this.rest(bone), kick: 0 });
      }
    }
    // Continuous particle systems at bones (exhaust, smoke stacks, lights).
    for (const pb of state.particleBones) {
      const bone = this.bone(m, pb.bone) ?? m.object;
      const handle = this.ctx.fx.createParticleSystem(pb.system, bone);
      if (handle) {
        m.particles.push(handle);
      }
    }
    this.playAnimation(m, state, previous);
  }

  /**
   * W3DModelDraw::adjustAnimation: pick one animation from the state's pool (a different one
   * when re-picking within the same state, e.g. idle fidgets), start it at the frame the flags
   * ask for (backwards modes from the end, RANDOMSTART, START_FRAME_FIRST/LAST, or the previous
   * state's progress when both share a MAINTAIN_FRAME_ACROSS_STATES flag), at a random speed
   * from AnimationSpeedFactorRange. States switch animations instantly, as in the engine.
   */
  private playAnimation(m: ModuleInstance, state: ConditionStateInfo, previous: ConditionStateInfo | undefined): void {
    const pool = state.anims;
    if (!pool.length) {
      m.mixer?.stopAllAction();
      m.action = undefined;
      m.animationName = undefined;
      m.animEntry = undefined;
      return;
    }
    let index = 0;
    if (pool.length > 1) {
      const avoid = previous === state ? m.animIndex : -1;
      do {
        index = Math.floor(Math.random() * pool.length);
      } while (index === avoid);
    }
    const entry = pool[index]!;
    const prevFraction = m.action && m.action.getClip().duration > 0 ? m.action.time / m.action.getClip().duration : -1;
    const object = m.object!;
    void this.ctx.assets.loadAnimation(entry.name).then((clip) => {
      if (!clip || m.object !== object || m.state !== state) {
        return;
      }
      m.mixer ??= new THREE.AnimationMixer(object);
      m.mixer.stopAllAction();
      const action = m.mixer.clipAction(clip);
      action.reset();
      const [lo, hi] = state.speedRange;
      m.animSpeed = lo + Math.random() * (hi - lo);
      action.timeScale = m.animSpeed;
      action.clampWhenFinished = true;
      const backwards = state.mode === 'ONCE_BACKWARDS' || state.mode === 'LOOP_BACKWARDS';
      switch (state.mode) {
        case 'ONCE':
        case 'ONCE_BACKWARDS':
          action.setLoop(THREE.LoopOnce, 1);
          break;
        case 'PING_PONG':
          action.setLoop(THREE.LoopPingPong, Infinity);
          break;
        case 'MANUAL':
          action.setLoop(THREE.LoopOnce, 1);
          action.paused = true;
          break;
        default:
          action.setLoop(THREE.LoopRepeat, Infinity);
      }
      if (backwards) action.timeScale = -Math.abs(action.timeScale);
      let start = backwards ? clip.duration : 0;
      const maintain = (f: Set<string>): string[] => [...f].filter((x) => x.startsWith('MAINTAIN_FRAME_ACROSS_STATES'));
      if (state.flags.has('RANDOMSTART')) {
        start = randomAnimationStart(clip, Math.random());
      } else if (state.flags.has('START_FRAME_FIRST')) {
        start = 0;
      } else if (state.flags.has('START_FRAME_LAST')) {
        start = clip.duration;
      } else if (previous && previous !== state && prevFraction >= 0 && maintain(state.flags).some((f) => previous.flags.has(f))) {
        start = maintainedAnimationStart(clip, prevFraction);
      }
      action.time = start;
      action.play();
      m.action = action;
      m.animationName = entry.name;
      m.animEntry = entry;
      m.animIndex = index;
    });
  }

  /**
   * doDrawModule's per-frame animation upkeep: finished idle anims pick another idle,
   * RESTART_ANIM_WHEN_COMPLETE replays, DistanceCovered anims match the unit's speed, and
   * getShouldAnimate pauses everything while the object is disabled.
   */
  private updateAnimation(m: ModuleInstance, speed: number, duration?: number): void {
    const action = m.action;
    const state = m.state;
    if (!action || !state) return;
    if (state.mode !== 'MANUAL') action.paused = this.animationsPaused || (this.animationsUnderpowered && m.data.animationsRequirePower);
    const entry = m.animEntry;
    if (duration && duration > 0 && state.mode !== 'MANUAL') {
      action.timeScale = naturalAnimationDuration(action.getClip()) / duration * Math.sign(action.timeScale || 1);
    } else if (entry?.distance && speed > 0) {
      const clip = naturalAnimationDuration(action.getClip());
      const desired = entry.distance / speed;
      action.timeScale = (clip / Math.max(0.01, desired)) * Math.sign(action.timeScale || 1);
    } else if (entry && m.animSpeed !== undefined && !entry.distance) {
      action.timeScale = m.animSpeed * Math.sign(action.timeScale || 1);
    }
    if (!action.isRunning() && !action.paused && !m.pending) {
      if (entry?.idle) {
        this.playAnimation(m, state, state);
      } else if (state.flags.has('RESTART_ANIM_WHEN_COMPLETE')) {
        this.playAnimation(m, state, state);
      }
    }
  }

  /** Drawable::getShouldAnimate: hacked, EMP'd, paralysed or unmanned objects freeze. */
  setAnimationsPaused(paused: boolean, underpowered = false): void {
    this.animationsPaused = paused;
    this.animationsUnderpowered = underpowered;
  }

  /** World position and forward direction of a weapon's fire bone (falls back to the model top). */
  private barrel = new Map<string, number>();

  /**
   * World position and forward direction of a weapon's launch/fire bone. Like the engine, a
   * base name `WeaponA` cycles through numbered barrels `WeaponA01`, `WeaponA02`, ...
   */
  weaponMuzzle(slot: string): { position: THREE.Vector3; direction: THREE.Vector3 } | undefined {
    for (const m of this.modules) {
      const boneName = m.state?.launchBone.get(slot) ?? m.state?.fireFxBone.get(slot);
      let bone = boneName ? this.bone(m, boneName) : undefined;
      if (!bone && boneName) {
        const barrels = this.bonesWithPrefix(boneName);
        if (barrels.length) {
          const next = ((this.barrel.get(slot) ?? -1) + 1) % barrels.length;
          this.barrel.set(slot, next);
          barrels.sort((a, b) => String(a.userData['w3dName']).localeCompare(String(b.userData['w3dName'])));
          bone = barrels[next];
        }
      }
      if (bone) {
        bone.updateWorldMatrix(true, false);
        const position = new THREE.Vector3().setFromMatrixPosition(bone.matrixWorld);
        const direction = X_AXIS.clone().transformDirection(bone.matrixWorld);
        return { position, direction };
      }
    }
    return undefined;
  }

  /** Recoil kick and muzzle flash for one shot. */
  fired(slot: string, recoil: number): void {
    for (const m of this.modules) {
      const r = m.recoil.get(slot);
      if (r) {
        r.kick = Math.max(r.kick, recoil || 2);
      }
      if (m.muzzles.get(slot)?.length) {
        m.muzzleUntil.set(slot, this.clock + 0.08);
      } else if (m.flashes.length) {
        m.flashUntil = this.clock + 0.08;
      }
    }
  }

  /** Named bone of any module (for FX attachment). */
  findBone(name: string): THREE.Object3D | undefined {
    for (const m of this.modules) {
      const b = this.bone(m, name);
      if (b) {
        return b;
      }
    }
    return undefined;
  }

  /** Bones whose names start with a prefix (TransitionDamageFX "Bone:Smoke RandomBone:Yes"). */
  bonesWithPrefix(prefix: string): THREE.Object3D[] {
    const lower = prefix.toLowerCase();
    const out: THREE.Object3D[] = [];
    for (const m of this.modules) {
      m.object?.traverse((c) => {
        if (c.userData['w3dPivot'] !== undefined && String(c.userData['w3dName']).toLowerCase().startsWith(lower)) {
          out.push(c);
        }
      });
    }
    return out;
  }

  /**
   * White selection flash, as TintEnvelope::play(white, 0, 4): full brightness after one
   * logic frame, then a linear fade over four frames (30 Hz), added on top of the lighting.
   */
  flashAsSelected(): void {
    this.flashTime = 0;
  }

  /**
   * TintEnvelope::play(color, 30, 30, SUSTAIN_INDEFINITELY) while a tint status holds (disabled:
   * dark grey), release() when it clears. `null` releases.
   */
  setTint(color: [number, number, number] | null, instant = false): void {
    const key = color ? color.join(',') : '';
    if (key === this.tintKey) return;
    this.tintKey = key;
    if (color) this.tintTarget = color;
    this.tintSustain = color !== null;
    // Drawable::colorTint: colorFlash(color, 0, 0, TRUE) — full strength at once, locked.
    if (instant) this.tintLevel = color ? 1 : 0;
  }

  /** Selection flash + tint envelope, applied as the engine does: added to every light. */
  private updateFlash(dt: number): void {
    // Envelope: 30 frames to attack, 30 to decay (linear).
    const step = (dt * 30) / 30;
    this.tintLevel = this.tintSustain ? Math.min(1, this.tintLevel + step) : Math.max(0, this.tintLevel - step);
    if (this.flashTime < 0 && this.tintLevel === 0 && !this.tintApplied) {
      return;
    }
    let level = 0;
    let flashing = false;
    if (this.flashTime >= 0) {
      this.flashTime += dt;
      const frames = this.flashTime * 30;
      level = frames < 1 ? frames : Math.max(0, 1 - (frames - 1) / 4);
      flashing = frames < 5;
      if (!flashing) this.flashTime = -1;
    }
    const tint = this.tintTarget.map((c) => c * this.tintLevel) as [number, number, number];
    const done = !flashing && this.tintLevel === 0;
    this.tintApplied = !done;
    this.root.traverse((c) => {
      const mesh = c as THREE.Mesh;
      if (!mesh.isMesh || Array.isArray(mesh.material)) {
        return;
      }
      const base = (mesh.userData['preFlash'] as THREE.Material | undefined) ?? mesh.material;
      if (done) {
        if (mesh.userData['preFlash'] && this.flashMaterials.get(base) === mesh.material) {
          mesh.material = base;
        }
        delete mesh.userData['preFlash'];
        return;
      }
      let flash = this.flashMaterials.get(base);
      if (!flash) {
        if (!(base instanceof THREE.MeshLambertMaterial) && !(base instanceof THREE.MeshBasicMaterial)) {
          return;
        }
        flash = cloneW3DMaterial(base);
        this.flashMaterials.set(base, flash);
      }
      const bc = (base as THREE.MeshLambertMaterial | THREE.MeshBasicMaterial).color;
      // tex × (light + tint): negative channels darken the colour, positive ones glow.
      const dark = (i: number): number => 1 + Math.min(0, tint[i]!);
      const glow = (i: number): number => Math.max(0, tint[i]!) + level * 1.6;
      if (flash instanceof THREE.MeshLambertMaterial) {
        flash.color.setRGB(bc.r * dark(0), bc.g * dark(1), bc.b * dark(2));
        flash.emissiveMap = (base as THREE.MeshLambertMaterial).map;
        flash.emissive.setRGB(bc.r * glow(0), bc.g * glow(1), bc.b * glow(2));
      } else {
        flash.color.setRGB(bc.r * (dark(0) + glow(0)), bc.g * (dark(1) + glow(1)), bc.b * (dark(2) + glow(2)));
      }
      mesh.userData['preFlash'] = base;
      mesh.material = flash;
    });
  }

  /**
   * W3DSupplyDraw::updateDrawModuleSupplyStatus: of the PREFIX01..NN box sub-objects, show
   * ceil(total × remaining share) and hide the rest.
   */
  setSupplyStatus(fraction: number): void {
    const f = Math.max(0, Math.min(1, fraction));
    for (const m of this.modules) {
      const prefix = m.data.supplyBonePrefix;
      if (!prefix || !m.object) continue;
      if (m.supplyShown === f && m.supplyObject === m.object) continue;
      m.supplyShown = f;
      m.supplyObject = m.object;
      const boxes: THREE.Object3D[][] = [];
      for (let i = 1; i < 100; i++) {
        const meshes = this.subObjects(m, `${prefix}${String(i).padStart(2, '0')}`);
        if (!meshes.length) break;
        boxes.push(meshes);
      }
      const show = Math.min(boxes.length, Math.ceil(boxes.length * f));
      boxes.forEach((meshes, i) => {
        for (const mesh of meshes) mesh.visible = i < show;
      });
    }
  }

  /**
   * W3DTankDraw: treads scroll at TreadAnimationRate per frame when driving above
   * TreadDriveSpeedFraction of max speed; when turning slower than TreadPivotSpeedFraction the
   * left and right treads counter-scroll. Tread debris particles run while the tank moves.
   */
  private updateTreads(m: ModuleInstance, dt: number, u: DrawUpdate): void {
    const d = m.data;
    const moving = Math.abs(u.speed) > 0.5;
    if (d.treadDebris.length) {
      if (moving && !m.treadDebris.length && m.object) {
        for (const name of d.treadDebris) {
          const h = this.ctx.fx.createParticleSystem(name, this.root);
          if (h) m.treadDebris.push(h);
        }
      } else if (!moving && m.treadDebris.length) {
        for (const h of m.treadDebris) h.stop();
        m.treadDebris = [];
      }
    }
    if (!m.treadTextures.length || !d.treadRate) return;
    const maxSpeed = u.maxSpeed || 30;
    const ratio = Math.abs(u.speed) / maxSpeed;
    m.treadClock += dt;
    while (m.treadClock >= 1 / 30) {
      m.treadClock -= 1 / 30;
      const turning = Math.abs(u.yawRate) > 0.05;
      for (const t of m.treadTextures) {
        let delta = 0;
        if (turning && ratio < d.treadPivotFraction) {
          // TURN_NEGATIVE (right) → updateTreadPositions(-rate): left scrolls -rate, right +rate.
          const rate = u.yawRate < 0 ? -d.treadRate : d.treadRate;
          delta = t.side === 'L' ? rate : t.side === 'R' ? -rate : 0;
        } else if (moving && ratio >= d.treadDriveFraction) {
          delta = -d.treadRate;
        }
        if (delta) t.texture.offset.x = (((t.texture.offset.x + delta) % 1) + 1) % 1;
      }
    }
  }

  /**
   * W3DTruckDraw: wheels spin at TireRotationMultiplier × speed (rear wheels faster while
   * powersliding), front wheels steer; Dust runs while driving, DirtSpray while accelerating
   * below 60 units/s, PowerslideSpray while turning.
   */
  private updateTruck(m: ModuleInstance, dt: number, u: DrawUpdate): void {
    const d = m.data;
    const driving = Math.abs(u.speed) > 0.5 && !u.airborne;
    const turning = driving && Math.abs(u.yawRate) > 0.1;
    const want: Array<[keyof typeof m.truckFx, string | undefined, boolean]> = [
      ['dust', d.dust, driving],
      ['dirt', d.dirtSpray, driving && !!u.accelerating && Math.abs(u.speed) <= 60],
      ['powerslide', d.powerslideSpray, turning],
    ];
    for (const [slot, name, on] of want) {
      const h = m.truckFx[slot];
      if (on && !h && name && m.object) {
        m.truckFx[slot] = this.ctx.fx.createParticleSystem(name, this.root) ?? undefined;
      } else if (!on && h) {
        h.stop();
        m.truckFx[slot] = undefined;
      }
    }
    if (!m.wheels.length) return;
    const spin = (d.tireRotationMultiplier || 0.2) * u.speed * dt;
    m.wheelRotation += spin;
    m.rearWheelRotation += spin + (turning ? d.powerslideRotation * (d.tireRotationMultiplier || 0.2) * Math.sign(u.speed || 1) * dt * 30 : 0);
    const steer = Math.max(-0.5, Math.min(0.5, u.wheelAngle ?? u.yawRate * 0.35));
    for (const w of m.wheels) {
      const q = w.rest.clone();
      if (w.front) {
        q.multiply(new THREE.Quaternion().setFromAxisAngle(Z_AXIS, steer));
      }
      q.multiply(new THREE.Quaternion().setFromAxisAngle(Y_AXIS, w.front ? m.wheelRotation : m.rearWheelRotation));
      w.bone.quaternion.copy(q);
      w.bone.position.copy(w.restPosition);
      w.bone.position.z += u.wheelOffsets?.[w.side] ?? 0;
    }
  }

  /** Parents AttachToBoneInAnotherModule models to their host bone when it becomes available. */
  private attachPendingModules(): void {
    for (const m of this.modules) {
      if (!m.attachPending || !m.object || !m.data.attachToBone) continue;
      const bone = this.modules.filter((o) => o !== m && o.object).map((o) => this.bone(o, m.data.attachToBone!)).find((b) => b);
      if (bone) {
        bone.add(m.object);
        m.attachPending = false;
      }
    }
  }

  /**
   * W3DModelDraw::doHideShowProjectileObjects: of the launch bone's numbered sub-objects
   * (LAUNCHBONE01..NN) show one per round left in the clip — or hide the single
   * WeaponHideShowBone while the clip is empty.
   */
  private updateClipBones(m: ModuleInstance, clips: DrawUpdate['clips']): void {
    const state = m.state;
    if (!state || !clips) return;
    for (const [slot, clip] of Object.entries(clips)) {
      const single = state.weaponHideShow.get(slot);
      const feedback = m.data.projectileFeedbackSlots.has(slot);
      if (!single && !feedback) continue;
      const key = `${slot}:${clip.remaining}/${clip.max}:${m.modelName}`;
      if (m.clipKeys.get(slot) === key) continue;
      m.clipKeys.set(slot, key);
      const hide = Math.max(0, clip.max - clip.remaining);
      if (single) {
        for (const o of this.subObjects(m, single)) o.visible = hide === 0;
        continue;
      }
      const base = state.launchBone.get(slot);
      if (!base) continue;
      for (let i = 1; i <= clip.max; i++) {
        for (const o of this.subObjects(m, `${base}${String(i).padStart(2, '0')}`)) o.visible = i > hide;
      }
    }
  }

  /** A TransitionState is over once its one-shot animation has stopped (or it has no clip). */
  private transitionFinished(m: ModuleInstance): boolean {
    const state = m.state;
    if (!state) return true;
    if (!state.animations.length) return m.object !== undefined || this.clock - m.pendingSince > 1;
    const playing = m.animationName !== undefined && state.animations.includes(m.animationName);
    return (playing && m.action !== undefined && !m.action.isRunning()) || this.clock - m.pendingSince > 6;
  }

  update(dt: number, u: DrawUpdate): void {
    this.clock += dt;
    this.attachPendingModules();
    this.updateFlash(dt);
    this.built = u.built;
    for (const m of this.modules) {
      if (!m.object) {
        continue;
      }
      if (m.state?.flags.has('ADJUST_HEIGHT_BY_CONSTRUCTION_PERCENT')) {
        m.object.position.z = -(1 - Math.min(1, this.built)) * m.height;
      } else if (m.object.position.z !== 0) {
        m.object.position.z = 0;
      }
      this.updateAnimation(m, Math.abs(u.speed), u.animationDuration);
      this.updateClipBones(m, u.clips);
      if (m.mixer) {
        m.mixer.update(dt);
      }
      if (m.pending && this.transitionFinished(m)) {
        this.enterState(m, m.pending);
      }
      if (m.turret) {
        const art = m.state?.turretArtAngle ?? 0;
        m.turret.bone.quaternion.copy(m.turret.rest).multiply(new THREE.Quaternion().setFromAxisAngle(Z_AXIS, u.turretAngle + art));
      }
      if (m.turretPitch) {
        // Raising the barrel = negative rotation about the bone's Y (X forward, Z up).
        m.turretPitch.bone.quaternion.copy(m.turretPitch.rest).multiply(new THREE.Quaternion().setFromAxisAngle(Y_AXIS, -((u.turretPitch ?? 0) + (m.state?.turretArtPitch ?? 0))));
      }
      for (const r of m.recoil.values()) {
        r.kick = Math.max(0, r.kick - dt * 12);
        r.bone.position.copy(r.restPosition).addScaledVector(X_AXIS, -r.kick);
      }
      const anyNamed = new Set<THREE.Object3D>();
      for (const [slot, meshes] of m.muzzles) {
        const show = this.clock < (m.muzzleUntil.get(slot) ?? 0);
        for (const o of meshes) {
          o.visible = show;
          anyNamed.add(o);
        }
      }
      if (m.flashes.length) {
        const show = this.clock < m.flashUntil;
        for (const o of m.flashes) {
          if (!anyNamed.has(o)) o.visible = show;
        }
      }
      this.updateTreads(m, dt, u);
      this.updateTruck(m, dt, u);
    }
  }

  dispose(): void {
    for (const m of this.modules) {
      for (const p of [...m.particles, ...m.treadDebris, ...Object.values(m.truckFx)]) {
        p?.stop();
      }
      m.particles = [];
      m.treadDebris = [];
      m.truckFx = {};
      m.loadToken++;
      this.detach(m);
    }
    // Clones are per drawable (textures stay shared with the cache).
    for (const m of [...this.ghostMaterials.values(), ...this.flashMaterials.values()]) m.dispose();
    this.ghostMaterials.clear();
    this.flashMaterials.clear();
    this.root.removeFromParent();
  }
}
