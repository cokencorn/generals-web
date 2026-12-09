import { SIM_HZ, ENGINE_FRAMES_PER_TICK } from '@gw/sim/templates.ts';
import * as THREE from 'three';
import type { Game, GameObject, SimEvent } from '@gw/sim/game.ts';
import { terrainHeight } from '@gw/sim/map.ts';
import type { RuleBlock } from '@gw/sim/rules.ts';
import { parseCoord } from '@gw/sim/rules.ts';
import type { LocomotorTemplate, ThingTemplate, WeaponTemplate } from '@gw/sim/templates.ts';
import type { W3DAssetManager } from './w3d/index.ts';
import { drawInfoOf, type DrawInfo } from './draw-info.ts';
import { Effects } from './effects.ts';
import { Drawable, type DrawContext } from './drawable/drawable.ts';
import { parseDrawModules, simpleDrawModule, simpleState, type DrawModuleData } from './drawable/draw-module.ts';
import { NULL_FX, type FxApi, type ParticleHandleLike } from './drawable/fx-api.ts';
import { Remnants } from './drawable/remnants.ts';
import { AircraftAttitude, GroundAttitude } from './aircraft-attitude.ts';
import { TreeSystem } from './trees.ts';
import { ShadowDecals, shadowInfo } from './shadow-decals.ts';
import { radiusDecalLook } from './radius-decal.ts';
import { LaserBeams, parseLaserDraw, parseStreamDraw, StreamRibbons, type LaserDef, type StreamDef } from './laser-beams.ts';
import { TrackMarks } from './drawable/track-marks.ts';
import { installStencilHooks, occludeeRef, OccludedColorPass, OCCLUDER_REF, setStencilRole } from './behind-building.ts';
import type { FogOfWar } from './fog.ts';

/** GameData UnitDamagedThreshold / UnitReallyDamagedThreshold. */
const DAMAGED = 0.5;
const REALLY_DAMAGED = 0.1;
/** Extra radius when frustum-culling props, so shadows they cast into view stay. */
const PROP_CULL_SLACK = 150;
/** Extra radius when frustum-culling objects (shadows, tall FX attached to them). */
const VIEW_CULL_SLACK = 80;
/** How long FIRING_A stays set after a shot (seconds). */
const FIRING_WINDOW = 0.3;

type DamageLevel = 0 | 1 | 2;

interface ObjectView {
  drawable: Drawable;
  /** Visible to the player (fog, containment); the root may still be hidden when off-screen. */
  shown?: boolean;
  template: ThingTemplate;
  prev: { x: number; y: number; z: number; angle: number; turret: number; pitch: number };
  lastBuilt: number;
  building: number;
  lastFire: Map<string, number>;
  damage: DamageLevel;
  appliedDamage: DamageLevel | -1;
  damageParticles: ParticleHandleLike[];
  /** SlavedUpdate RepairWeldingSys sparks while the drone welds its master. */
  weldSparks?: ParticleHandleLike;
  /** Ground chassis attitude and the render motion it is derived from. */
  ground?: GroundAttitude;
  lastPos?: [number, number];
  lastVel?: [number, number];
  lastYaw?: number;
  /** AnimationSteeringUpdate (Combat Bike lean): current transition flag and when it may change (s). */
  steer?: { flag: string; next: number };
  /** The nuke's exhaust trail has been attached. */
  neutronExhaust?: boolean;
  wheelAngle?: number;
  /** Render speed last frame (truck dirt spray while accelerating). */
  lastSpeed?: number;
  /** Aircraft attitude springs and the sim velocity they last saw. */
  attitude?: AircraftAttitude;
  lastVelocity?: [number, number, number];
  lastVelocityFrame?: number;
  accel?: [number, number];
  /** Particle systems for the object's whole life (firestorms). */
  ambientParticles: Array<{ stop(): void }>;
  flags: Set<string>;
  /** W3DTankDraw TrackMarks texture, if this object leaves tread marks. */
  trackTexture: string | undefined;
  /** Its meshes carry the behind-building stencil hooks (reset whenever a model loads). */
  stencilHooked?: boolean;
}

interface Flyby {
  drawable: Drawable;
  from: THREE.Vector3;
  dir: THREE.Vector3;
  speed: number;
  age: number;
  life: number;
}

interface Beam {
  mesh: THREE.Mesh;
  age: number;
}

const PROJECTILE_FORWARD = new THREE.Vector3(1, 0, 0);
const DISABLED_TINT: [number, number, number] = [-0.5, -0.5, -0.5];

/** A sim projectile's drawable; `offset` eases the muzzle (animated bone) into the sim path. */
interface ProjectileView {
  drawable: Drawable;
  offset: THREE.Vector3;
}

interface Projectile {
  drawable: Drawable;
  from: THREE.Vector3;
  to: THREE.Vector3;
  age: number;
  duration: number;
  arc: number;
}

/**
 * Renders the simulation through Drawables (condition-state models, animations, turrets,
 * treads, wheels), the FX engine (FireFX, detonations, damage smoke), visible projectiles,
 * death sequences and debris (Remnants), static props, and the map's lighting with shadows.
 * Positions are interpolated between the previous and current sim frames.
 */
export class WorldView {
  readonly scene: THREE.Scene;
  readonly fallbackEffects: Effects;
  readonly sun: THREE.DirectionalLight;
  private fx: FxApi = NULL_FX;
  private readonly game: Game;
  private readonly assets: W3DAssetManager;
  private readonly views = new Map<number, ObjectView>();
  private readonly lasers: LaserBeams;
  private readonly laserDefs = new Map<string, LaserDef | null>();
  /** Weapon lasers (LaserName): one short-lived beam per shot, alive for the beam object's lifetime. */
  private readonly weaponBeams: Array<{ key: string; def: LaserDef; from: THREE.Vector3; to: THREE.Vector3; left: number }> = [];
  private beamSerial = 0;
  /** Set by the game client: laser ribbons face this camera, and objects outside its view are culled. */
  camera: THREE.Camera | undefined;
  private readonly moveHints: Array<{ drawable: Drawable; age: number }> = [];
  private readonly trees: TreeSystem;
  private rallyMarker: Drawable | undefined;
  /** Binary-shower particle systems on hacked (disabled) objects. */
  private readonly hackFx = new Map<number, { stop(): void }>();
  private readonly drawInfoCache = new Map<string, DrawInfo>();
  private readonly drawCache = new Map<string, DrawModuleData[]>();
  /** The building being placed (InGameUI m_placeIcon[0]). */
  private ghost: { drawable: Drawable; template: ThingTemplate } | undefined;
  private readonly teamColors = new Map<number, THREE.Color>();
  /** Behind-building markers: the player-colour fill pass, drawn after the scene. */
  occludedPass!: OccludedColorPass;
  /** GlobalData UseBehindBuildingMarker and DefaultOcclusionDelay (engine frames). */
  private readonly behindBuildingMarkers: boolean;
  private readonly defaultOcclusionDelay: number;
  /** ThingTemplate OcclusionDelay per template, in engine frames. */
  private readonly occlusionDelays = new Map<ThingTemplate, number>();
  private readonly projectiles: Projectile[] = [];
  private readonly projectileViews = new Map<number, ProjectileView>();
  /** Countermeasure flares (their draw is just particle systems on the flare). */
  private readonly flareViews = new Map<number, Drawable>();
  /** ProjectileStreamUpdate per shooter: its last 20 projectile ids (0 = break on a new target). */
  private readonly streams = new Map<number, { def: StreamDef; ids: number[]; target: string }>();
  private readonly streamDefs = new Map<string, StreamDef | null>();
  private readonly ribbons: StreamRibbons;
  private readonly shadowDecals: ShadowDecals;
  /** Muzzle positions of this frame's shots, per shooter, claimed by the sim projectiles they launched. */
  private readonly pendingMuzzles = new Map<number, THREE.Vector3[]>();
  private readonly flybys: Flyby[] = [];
  private beam: Beam | undefined;
  private readonly remnants: Remnants;
  private readonly trackMarks: TrackMarks;
  private readonly ctx: DrawContext;
  private clock = 0;
  private fog: FogOfWar | undefined;
  /** Local player's slot (for friendly stealth translucency). */
  localPlayer = -1;
  private readonly props: Drawable[] = [];
  private propCheck = 0;
  private decalSweep = 0;
  /** RadiusDecal target markers (DeliveryDecal) currently shown. */
  private readonly deliveryDecals: Array<{ key: string; block: RuleBlock; owner: number; until: number; whileId?: number; whileAttacking?: boolean }> = [];
  private decalSerial = 0;
  /** FloatUpdate props (boats): ride the water surface and rock gently. */
  private readonly floaters: Array<{ drawable: Drawable; yaw: number; enabled: boolean }> = [];
  /** Current horde decal key per object id. */
  private readonly hordeKeys = new Map<number, string>();
  private readonly propInfo = new WeakMap<Drawable, { sphere: THREE.Sphere; explored: boolean }>();
  private readonly frustum = new THREE.Frustum();
  private readonly viewFrustum = new THREE.Frustum();
  private readonly cullMatrix = new THREE.Matrix4();
  private readonly cullSphere = new THREE.Sphere();
  private readonly tmpA = new THREE.Vector3();
  private readonly tmpB = new THREE.Vector3();
  private readonly groundHeight: (x: number, y: number) => number;

  constructor(scene: THREE.Scene, game: Game, assets: W3DAssetManager) {
    this.scene = scene;
    this.game = game;
    // TIME_OF_DAY_NIGHT (4) and WEATHER_SNOWY (1) put every model in its NIGHT / SNOW states.
    const global: string[] = [];
    if (game.map.timeOfDay === 4) global.push('NIGHT');
    if (game.map.weather === 1) global.push('SNOW');
    Drawable.globalConditions = new Set(global);
    this.assets = assets;
    this.fallbackEffects = new Effects(scene);
    this.groundHeight = (x, y) => terrainHeight(game.map, x, y);
    for (const p of game.players) {
      this.teamColors.set(p.slot, new THREE.Color(p.color));
    }
    const gameData = game.templates.rules.get('GameData', '');
    this.behindBuildingMarkers = gameData?.bool('UseBehindBuildingMarker', true) ?? true;
    this.defaultOcclusionDelay = Math.round(((gameData?.num('DefaultOcclusionDelay', 3000) ?? 3000) * 30) / 1000);
    // GlobalData m_occludedLuminanceScale (not set by the INI).
    this.occludedPass = new OccludedColorPass(this.teamColors, 0.5);
    this.ctx = { assets, fx: NULL_FX };
    this.remnants = new Remnants(scene, this.ctx, game.templates, this.groundHeight, this.teamColors);
    this.trackMarks = new TrackMarks(scene, (name) => assets.loadTexture(name), this.groundHeight);
    this.lasers = new LaserBeams(scene, (name) => assets.loadTexture(name));
    this.ribbons = new StreamRibbons(scene, (name) => assets.loadTexture(name));
    this.shadowDecals = new ShadowDecals(scene, (name) => assets.loadTexture(name), this.groundHeight);
    this.trees = new TreeSystem(() => this.fx);

    // Map object lighting (GlobalLighting chunk). three.js Lambert divides by PI, the
    // original fixed-function pipeline did not, so intensities are scaled by PI.
    const lights = game.map.lighting.objects;
    const ambient = lights[0]?.ambient ?? [0.4, 0.4, 0.4];
    scene.add(new THREE.AmbientLight(new THREE.Color().setRGB(...ambient), Math.PI));
    this.sun = new THREE.DirectionalLight(0xffffff, Math.PI);
    lights.forEach((l, i) => {
      if (l.diffuse.every((c) => c === 0)) {
        return;
      }
      const light = i === 0 ? this.sun : new THREE.DirectionalLight(0xffffff, Math.PI);
      light.color.setRGB(...l.diffuse);
      const toLight = new THREE.Vector3(-l.direction[0], -l.direction[1], -l.direction[2]).normalize();
      if (i === 0) {
        // Map suns are often very low; like the original's shadow projection, keep the
        // azimuth but raise the elevation so shadows stay short and readable.
        const horizontal = Math.hypot(toLight.x, toLight.y) || 1;
        const elevation = Math.max(Math.asin(toLight.z), THREE.MathUtils.degToRad(52));
        toLight.set((toLight.x / horizontal) * Math.cos(elevation), (toLight.y / horizontal) * Math.cos(elevation), Math.sin(elevation));
      }
      light.position.copy(toLight).multiplyScalar(800);
      scene.add(light);
      if (i > 0) {
        scene.add(light.target);
      }
    });
    if (!this.sun.parent) {
      this.sun.position.set(-500, 300, 1000);
      scene.add(this.sun);
    }
    scene.add(this.sun.target);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(4096, 4096);
    const cam = this.sun.shadow.camera;
    cam.left = -700;
    cam.right = 700;
    cam.top = 700;
    cam.bottom = -700;
    cam.near = 10;
    cam.far = 3000;
    cam.updateProjectionMatrix();
    this.sun.shadow.bias = -0.0006;
    this.sun.shadow.normalBias = 0.6;
  }

  /** Local player's fog of war: hides unseen enemies, effects and unexplored scenery. */
  setFog(fog: FogOfWar): void {
    this.fog = fog;
  }

  /** Whether a world point is in the local player's current vision. */
  private seen(x: number, y: number): boolean {
    return !this.fog || this.fog.isVisibleAt(x, y);
  }

  /** Whether an object's view is currently shown (fog of war). */
  isShown(id: number): boolean {
    return this.views.get(id)?.shown ?? false;
  }

  /** Plugs in the FX engine once it is available. */
  setFx(fx: FxApi): void {
    this.fx = fx;
    this.ctx.fx = fx;
  }

  /** Keeps the shadow frustum centred on what the camera looks at. */
  followShadows(target: THREE.Vector3): void {
    const offset = this.sun.position.clone().sub(this.sun.target.position);
    const texel = 1400 / this.sun.shadow.mapSize.x;
    const cx = Math.round(target.x / texel) * texel;
    const cy = Math.round(target.y / texel) * texel;
    this.sun.target.position.set(cx, cy, target.z);
    this.sun.position.copy(this.sun.target.position).add(offset);
  }

  drawInfo(t: ThingTemplate): DrawInfo {
    let info = this.drawInfoCache.get(t.name);
    if (!info) {
      info = drawInfoOf(t.block);
      this.drawInfoCache.set(t.name, info);
    }
    return info;
  }

  private drawModules(t: ThingTemplate): DrawModuleData[] {
    let d = this.drawCache.get(t.name);
    if (!d) {
      d = parseDrawModules(t.block);
      this.drawCache.set(t.name, d);
    }
    return d;
  }

  /** Static decoration (trees, bushes, lamps, civilian props) placed on the map but not simulated. */
  async addProps(): Promise<void> {
    const simulated = new Set(this.game.objects.map((o) => `${o.template.name}@${Math.round(o.x)},${Math.round(o.y)}`));
    const jobs: Array<Promise<void>> = [];
    for (const p of this.game.map.objects) {
      const t = this.game.templates.thing(p.name);
      // Train cars are sim objects (they move off their map spot on the first frame).
      if (!t || t.railroad || simulated.has(`${p.name}@${Math.round(p.x)},${Math.round(p.y)}`) || !this.drawInfo(t).model) {
        continue;
      }
      const drawable = new Drawable(this.ctx, this.drawModules(t), undefined);
      drawable.root.position.set(p.x, p.y, this.groundHeight(p.x, p.y));
      drawable.root.userData['effectsVisible'] = !this.fog || this.fog.isExploredAt(p.x, p.y);
      drawable.root.rotation.z = p.angle;
      this.applyShadowMode(drawable, t, drawable.root);
      this.shadowDecals.place(drawable.root, p.x, p.y, p.angle, true);
      this.scene.add(drawable.root);
      this.props.push(drawable);
      const float = t.block.modules('FloatUpdate')[0];
      if (float) this.floaters.push({ drawable, yaw: p.angle, enabled: float.bool('Enabled', false) });
      const animated = this.trees.add(drawable, t) || float !== undefined;
      jobs.push(
        new Promise((resolve) => {
          drawable.onModelChanged = () => {
            this.settleProp(drawable, animated);
            resolve();
          };
          drawable.setConditions(new Set());
          setTimeout(resolve, 8000);
        }),
      );
    }
    await Promise.all(jobs);
  }

  /**
   * A prop's transform never changes (swaying/toppling trees excepted), so its world matrices
   * are computed once and three.js skips the subtree in updateMatrixWorld; its bounding sphere
   * drives whole-prop frustum culling.
   */
  private settleProp(drawable: Drawable, animated: boolean): void {
    const root = drawable.root;
    root.updateMatrixWorld(true);
    const sphere = new THREE.Box3().setFromObject(root).getBoundingSphere(new THREE.Sphere());
    this.propInfo.set(drawable, { sphere, explored: this.propInfo.get(drawable)?.explored ?? true });
    if (!animated) {
      root.matrixAutoUpdate = false;
      root.matrixWorldAutoUpdate = false;
    }
  }

  /**
   * Hides props outside the view (with slack for the shadows they cast into it) or unexplored,
   * so the render and shadow passes skip their whole subtrees.
   */
  cullProps(camera: THREE.Camera): void {
    camera.updateMatrixWorld();
    this.cullMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.cullMatrix);
    const probe = this.cullSphere;
    for (const p of this.props) {
      const info = this.propInfo.get(p);
      if (!info) continue;
      probe.center.copy(info.sphere.center);
      probe.radius = info.sphere.radius + PROP_CULL_SLACK;
      p.root.visible = info.explored && this.frustum.intersectsSphere(probe);
      p.root.userData['effectsVisible'] = info.explored;
    }
  }

  /** Preloads the default model of every template the players can build. */
  async preload(templates: ThingTemplate[]): Promise<void> {
    await Promise.all(
      templates.map(async (t) => {
        const info = this.drawInfo(t);
        if (info.model) {
          await this.assets.loadModel(info.model);
        }
      }),
    );
  }

  private createView(o: GameObject): ObjectView {
    // A disguised bomb truck is drawn as the vehicle it copied, in that vehicle's colours.
    const looks = (o.disguise && this.game.templates.thing(o.disguise)) || o.template;
    const drawable = new Drawable(this.ctx, this.drawModules(looks), this.teamColors.get(o.disguise ? o.disguiseOwner : o.owner));
    this.applyShadowMode(drawable, looks, o.id);
    drawable.root.name = `obj${o.id}`;
    drawable.root.userData['id'] = o.id;
    drawable.root.userData['effectsVisible'] = !o.containedIn && !o.hijacking && (!this.fog || this.fog.isVisible(o));
    drawable.root.userData['radius'] = this.game.radiusOf(o);
    drawable.root.position.set(o.x, o.y, o.z);
    drawable.root.rotation.z = o.angle;
    this.scene.add(drawable.root);
    const view: ObjectView = {
      drawable,
      template: o.template,
      prev: { x: o.x, y: o.y, z: o.z, angle: o.angle, turret: o.turretAngle, pitch: o.turretPitch },
      lastBuilt: o.built,
      building: 0,
      lastFire: new Map(),
      damage: 0,
      appliedDamage: -1,
      damageParticles: [],
      ambientParticles: [],
      flags: new Set(),
      trackTexture: this.drawModules(o.template).find((m) => m.trackMarks)?.trackMarks,
    };
    this.views.set(o.id, view);
    if (o.template.treeTopple || o.template.kindOf.has('SHRUBBERY')) this.trees.add(drawable, o.template, true);
    drawable.onModelChanged = () => {
      view.stencilHooked = false;
    };
    this.attachFirestorm(o, view);
    return view;
  }

  /**
   * SubObjectsUpgrade: every triggered module (all triggers with RequiresAllTriggers, else any;
   * none of its conflicts) shows and hides its sub-objects, later modules winning.
   */
  private subObjectUpgrades(o: GameObject): Array<[string, boolean]> {
    const out = new Map<string, boolean>();
    for (const m of o.template.block.modules('SubObjectsUpgrade')) {
      const triggers = (m.get('TriggeredBy') ?? '').trim().split(/\s+/).filter(Boolean);
      const conflicts = (m.get('ConflictsWith') ?? '').trim().split(/\s+/).filter(Boolean);
      const on = m.bool('RequiresAllTriggers', false) ? triggers.every((t) => o.upgrades.has(t)) : triggers.some((t) => o.upgrades.has(t));
      if (!on || conflicts.some((c) => o.upgrades.has(c))) continue;
      for (const n of (m.get('HideSubObjects') ?? '').trim().split(/\s+/).filter(Boolean)) out.set(n, false);
      for (const n of (m.get('ShowSubObjects') ?? '').trim().split(/\s+/).filter(Boolean)) out.set(n, true);
    }
    return [...out];
  }

  /**
   * RTS3DScene::Visibility_Check's occlusion bookkeeping: visible structures are
   * potential occluders; visible scoring units (SCORE / SCORE_CREATE / SCORE_DESTROY /
   * MP_COUNT_FOR_VICTORY) are potential occludees once Object::m_safeOcclusionFrame (creation +
   * OcclusionDelay) has passed. The frame is clamped past DefaultOcclusionDelay, so everything
   * placed at game start qualifies at once.
   */
  private updateOcclusionRole(o: GameObject, v: ObjectView, visible: boolean): void {
    const root = v.drawable.root;
    let ref = 0;
    if (visible && this.behindBuildingMarkers && o.owner >= 0) {
      const k = o.template.kindOf;
      if (k.has('STRUCTURE')) {
        ref = OCCLUDER_REF;
      } else if (k.has('SCORE') || k.has('SCORE_CREATE') || k.has('SCORE_DESTROY') || k.has('MP_COUNT_FOR_VICTORY')) {
        let delay = this.occlusionDelays.get(o.template);
        if (delay === undefined) {
          const ms = o.template.block.get('OcclusionDelay');
          delay = ms === undefined ? this.defaultOcclusionDelay : Math.round((o.template.block.num('OcclusionDelay', 0) * 30) / 1000);
          this.occlusionDelays.set(o.template, delay);
        }
        const now = Math.max(this.game.frame * ENGINE_FRAMES_PER_TICK, this.defaultOcclusionDelay + 1);
        if (o.bornFrame * ENGINE_FRAMES_PER_TICK + delay <= now) {
          ref = occludeeRef(o.owner);
          this.occludedPass.mark(o.owner);
        }
      }
    }
    if (ref !== 0 && !v.stencilHooked) {
      installStencilHooks(root, o.template.kindOf.has('STRUCTURE'));
      v.stencilHooked = true;
    }
    if (root.userData['stencilRef'] !== ref) setStencilRole(root, ref);
  }

  private readonly riderBones = new Map<string, string | null>();

  /** AttachToBoneInContainer: follow the carrier's bone (turret included); visible with it. */
  private attachRider(o: GameObject, v: ObjectView): void {
    let bone = this.riderBones.get(o.template.name);
    if (bone === undefined) {
      const draw = o.template.block.blocks('Draw').find((d) => /^W3DDependencyModelDraw/i.test(d.value));
      bone = draw?.block.get('AttachToBoneInContainer')?.trim() ?? null;
      this.riderBones.set(o.template.name, bone);
    }
    const carrier = this.views.get(o.containedIn);
    if (!bone || !carrier) return;
    const root = v.drawable.root;
    const b = carrier.drawable.findBone(bone);
    const m = b ? (b.updateWorldMatrix(true, false), b.matrixWorld) : (carrier.drawable.root.updateWorldMatrix(true, false), carrier.drawable.root.matrixWorld);
    m.decompose(root.position, root.quaternion, root.scale);
    root.scale.set(1, 1, 1);
    root.visible = carrier.drawable.root.visible;
    root.userData['effectsVisible'] = carrier.drawable.root.userData['effectsVisible'];
  }

  /** Drone welding sparks at RepairWeldingFXBone while its repair state is welding. */
  private updateWeldSparks(o: GameObject, v: ObjectView): void {
    const welding = o.slave.repair === 'welding' && this.isShown(o.id);
    if (welding && !v.weldSparks) {
      const m = o.template.block.modules('SlavedUpdate')[0];
      const sys = m?.get('RepairWeldingSys')?.trim();
      const bone = m?.get('RepairWeldingFXBone')?.trim();
      const at = bone ? v.drawable.findBone(bone) : undefined;
      if (sys) v.weldSparks = this.fx.createParticleSystem(sys, at ?? v.drawable.root, { groundHeight: this.groundHeight }) ?? undefined;
    } else if (!welding && v.weldSparks) {
      v.weldSparks.stop();
      v.weldSparks = undefined;
    }
  }

  /**
   * HordeUpdate terrain decal (SHADOW_ALPHA_DECAL): EXHorde / EXHordeB for vehicles, the _UP
   * version with Nationalism, EXHordeC_UP with Fanaticism; vehicles get 3.5 × their radius.
   */
  private updateHordeDecal(o: GameObject, x: number, y: number, angle: number, visible: boolean): void {
    const vehicle = !o.template.kindOf.has('INFANTRY');
    const fan = o.bonusFlags.has('FANATICISM');
    const nat = o.bonusFlags.has('NATIONALISM');
    const texture = fan ? 'EXHordeC_UP' : vehicle ? (nat ? 'EXHordeB_UP' : 'EXHordeB') : nat ? 'EXHorde_UP' : 'EXHorde';
    const key = `horde${o.id}:${texture}`;
    // One horde decal per object: drop the previous one when the texture changes or it leaves.
    const prev = this.hordeKeys.get(o.id);
    if (prev !== undefined && (prev !== key || !o.inHorde)) {
      this.shadowDecals.remove(prev);
      this.hordeKeys.delete(o.id);
    }
    if (!o.inHorde || o.template.kindOf.has('PORTABLE_STRUCTURE')) return;
    this.hordeKeys.set(o.id, key);
    if (!this.shadowDecals.has(key)) {
      const info = { ...shadowInfo(o.template), texture: `${texture}.tga` };
      if (vehicle) info.sizeX = info.sizeY = 3.5 * o.template.geometry.major;
      this.shadowDecals.add(key, info, Math.max(8, o.template.geometry.major * 2), true);
    }
    this.shadowDecals.place(key, x, y, angle, visible);
  }

  /** Shadow = SHADOW_VOLUME casts a shadow-map shadow; SHADOW_DECAL lays a ground decal; else none. */
  private applyShadowMode(drawable: Drawable, t: ThingTemplate, key: number | THREE.Object3D): void {
    const info = shadowInfo(t);
    drawable.castsShadow = info.type === 'SHADOW_VOLUME';
    if (info.type.includes('DECAL')) this.shadowDecals.add(key, info, Math.max(8, t.geometry.major * 2));
  }

  /** FirestormDynamicGeometryInfoUpdate carries its own particle systems and FX list. */
  private attachFirestorm(o: GameObject, view: ObjectView): void {
    const m = o.template.block.modules('FirestormDynamicGeometryInfoUpdate')[0];
    if (!m || !this.seen(o.x, o.y)) {
      return;
    }
    for (let i = 1; i <= 16; i++) {
      const name = m.get(`ParticleSystem${i}`)?.trim();
      if (!name) continue;
      const handle = this.fx.createParticleSystem(name, view.drawable.root, { groundHeight: this.groundHeight });
      if (handle) view.ambientParticles.push(handle);
    }
    const fxName = m.get('FXList')?.trim();
    if (fxName) {
      this.fx.playFxList(fxName, { position: view.drawable.root.position.clone(), radius: m.num('FinalMajorRadius', 50), groundHeight: this.groundHeight });
    }
  }

  /** Snapshot positions before a sim frame (interpolation start points). */
  snapshot(): void {
    for (const o of this.game.objects) {
      const v = this.views.get(o.id);
      if (v) {
        v.prev.x = o.x;
        v.prev.y = o.y;
        v.prev.z = o.z;
        v.prev.angle = o.angle;
        v.prev.turret = o.turretAngle;
        v.prev.pitch = o.turretPitch;
      }
      if (v && o.built < 1) {
        // Remember whether a dozer is actively working (progress advanced this frame).
        v.building = o.built > v.lastBuilt ? 3 : Math.max(0, v.building - 1);
        v.lastBuilt = o.built;
      }
    }
  }

  handleEvents(events: SimEvent[]): void {
    for (const e of events) {
      if (e.t === 'death') {
        const view = this.views.get(e.id);
        if (view) {
          this.stopViewFx(view);
          if (e.treePose) this.trees.sync(view.drawable, e.treePose);
          this.trees.remove(view.drawable);
          this.trackMarks.forget(e.id);
          this.views.delete(e.id);
          // KeepObjectDie rubble stays on the map even when nobody watched it die.
          const keeps = ['KeepObjectDie', 'StructureCollapseUpdate', 'StructureToppleUpdate'].some((m) => e.template.block.modules(m).length > 0);
          if (e.deathType === 'REMOVED' || (!keeps && (document.hidden || !view.shown || !this.seen(e.x, e.y)))) {
            view.drawable.dispose();
          } else {
            // The remnant manages its own drawable from here: undo the view's off-screen culling.
            view.drawable.root.matrixWorldAutoUpdate = true;
            view.drawable.root.visible = true;
            this.remnants.adoptDeath(view.drawable, e.template, e.owner, e.deathType, e.simOcl, e.slow, new THREE.Vector3(e.vx, e.vy, e.vz), e.topple, view.flags);
          }
        }
        continue;
      }
      if (document.hidden) {
        continue;
      }
      if (e.t === 'ocl') {
        const view = this.views.get(e.id);
        const o = this.game.get(e.id);
        if (view && o && this.seen(o.x, o.y)) this.remnants.runOcl(e.ocl, view.drawable.root, o.owner, true);
        continue;
      }
      if (e.t === 'decal') {
        this.addDeliveryDecal(e);
        continue;
      }
      if (e.t === 'fx') {
        this.fx.playFxList(e.fx, { owner: e.owner, position: new THREE.Vector3(e.x, e.y, e.z), groundHeight: this.groundHeight, soundOnly: !this.seen(e.x, e.y) });
        continue;
      }
      if (e.t === 'assist') {
        // AssistedTargetingUpdate feedback lasers: requester → helper, helper → target.
        const from = this.views.get(e.from);
        const helper = this.views.get(e.helper);
        const target = this.views.get(e.target);
        const a = this.game.get(e.helper)?.template.assist;
        if (from && helper && a && this.seen(helper.drawable.root.position.x, helper.drawable.root.position.y)) {
          const lift = (v: ObjectView): THREE.Vector3 => v.drawable.root.position.clone().setZ(v.drawable.root.position.z + 15);
          if (a.laserFrom) this.fireLaser(from, a.laserFrom, undefined, lift(from), lift(helper));
          if (a.laserTo && target) this.fireLaser(helper, a.laserTo, undefined, lift(helper), lift(target));
        }
        continue;
      }
      if (e.t === 'projectileDeath') {
        if (this.seen(e.x, e.y)) this.projectileDeathFx(e.template, e.deathType, new THREE.Vector3(e.x, e.y, e.z));
        continue;
      }
      if (e.t === 'carBomb') {
        const view = this.views.get(e.id);
        if (view && e.fx && this.seen(view.drawable.root.position.x, view.drawable.root.position.y)) {
          this.fx.playFxList(e.fx, { owner: this.game.get(e.id)?.owner, position: view.drawable.root.position.clone(), object: view.drawable.root, groundHeight: this.groundHeight });
        }
        continue;
      }
      if (e.t === 'disguise') {
        const o = this.game.get(e.id);
        const view = this.views.get(e.id);
        const stealth = o?.template.block.modules('StealthUpdate')[0];
        const fxName = (o?.disguise ? stealth?.get('DisguiseFX') : stealth?.get('DisguiseRevealFX'))?.trim();
        if (o && view && fxName && this.seen(o.x, o.y)) {
          this.fx.playFxList(fxName, { position: view.drawable.root.position.clone(), radius: this.game.radiusOf(o), groundHeight: this.groundHeight });
        }
        if (view) {
          this.stopViewFx(view);
          view.drawable.dispose();
          this.views.delete(e.id);
        }
        continue;
      }
      if (e.t === 'captured') {
        // New owner, new house colour: rebuild the view on the next update.
        const view = this.views.get(e.id);
        if (view) {
          this.stopViewFx(view);
          view.drawable.dispose();
          this.views.delete(e.id);
        }
        continue;
      }
      if (e.t === 'ability') {
        this.onAbility(e.id, e.target, e.power, e.frames);
        continue;
      }
      if (e.t === 'flyby') {
        this.startFlyby(e.template, e.owner, e.x0, e.y0, e.x1, e.y1, e.frames, e.count);
        continue;
      }
      if (e.t === 'beam') {
        this.showBeam(e.x, e.y, e.radius);
        continue;
      }
      if (e.t === 'fire') {
        const shooter = this.game.get(e.id);
        if (shooter && !this.seen(shooter.x, shooter.y) && !this.seen(e.tx, e.ty)) {
          continue;
        }
        this.onFire(e.id, e.weapon, e.slot, new THREE.Vector3(e.tx, e.ty, e.tz));
      } else if (e.t === 'impact') {
        const soundOnly = !this.seen(e.x, e.y);
        const at = new THREE.Vector3(e.x, e.y, e.z);
        if (e.atSource && e.weapon.fireFx) {
          this.fx.playFxList(e.weapon.fireFx, { position: at, radius: e.weapon.radius, groundHeight: this.groundHeight, soundOnly });
        }
        if (e.weapon.detonationFx) {
          this.fx.playFxList(e.weapon.detonationFx, { position: at, radius: e.weapon.radius, groundHeight: this.groundHeight, soundOnly });
        } else if (!soundOnly && this.fx === NULL_FX && (e.weapon.radius > 0 || e.weapon.speed !== Infinity)) {
          this.fallbackEffects.explosion(at, Math.max(8, e.weapon.radius * 1.5));
        }
      }
    }
  }

  private onFire(id: number, weapon: WeaponTemplate, slot: string, target: THREE.Vector3): void {
    const shooter = this.game.get(id);
    const view = this.views.get(id);
    if (!shooter || !view) {
      return;
    }
    view.lastFire.set(slot, this.clock);
    view.drawable.fired(slot, weapon.recoil);
    const muzzle = view.drawable.weaponMuzzle(slot);
    const from = muzzle?.position ?? new THREE.Vector3(shooter.x, shooter.y, shooter.z + Math.min(shooter.template.geometry.height * 0.7, 20));
    const direction = muzzle?.direction ?? target.clone().sub(from).normalize();
    const aim = target.clone();
    aim.z += 5;
    if (weapon.laserName) {
      this.fireLaser(view, weapon.laserName, weapon.laserBone, from, target);
    }
    const levelName = ['', 'VETERAN', 'ELITE', 'HEROIC'][shooter.level] ?? '';
    const fireFx = weapon.veterancyFireFx.get(levelName) ?? weapon.fireFx;
    if (fireFx) {
      this.fx.playFxList(fireFx, { position: from, direction, target: aim, object: view.drawable.root, groundHeight: this.groundHeight });
    }
    if (this.fx === NULL_FX) {
      this.fallbackEffects.flash(from, shooter.template.kindOf.has('INFANTRY') ? 5 : 12);
      if (weapon.speed === Infinity) {
        this.fallbackEffects.tracer(from, aim);
      }
    }
    const flies = weapon.projectile ? this.game.templates.thing(weapon.projectile)?.flight : undefined;
    if (flies) {
      const list = this.pendingMuzzles.get(id) ?? [];
      list.push(from.clone());
      this.pendingMuzzles.set(id, list);
    } else if (weapon.speed !== Infinity) {
      this.launchProjectile(weapon, from, aim);
    }
  }

  private launchProjectile(weapon: WeaponTemplate, from: THREE.Vector3, to: THREE.Vector3): void {
    const duration = Math.max(0.05, from.distanceTo(to) / weapon.speed);
    const t = weapon.projectile ? this.game.templates.thing(weapon.projectile) : undefined;
    if (!t) {
      if (this.fx === NULL_FX) {
        this.fallbackEffects.projectile(from, to, duration);
      }
      return;
    }
    const drawable = new Drawable(this.ctx, this.drawModules(t), undefined);
    drawable.root.position.copy(from);
    drawable.root.userData['effectsVisible'] = this.seen(from.x, from.y);
    drawable.setConditions(new Set(['MOVING']));
    this.scene.add(drawable.root);
    if (weapon.exhaust) {
      this.fx.createParticleSystem(weapon.exhaust, drawable.root, { groundHeight: this.groundHeight });
    }
    // Missiles fly straight; shells get a slight ballistic arc.
    const arc = t.block.modules('MissileAIUpdate').length ? 0 : from.distanceTo(to) * 0.06;
    this.projectiles.push({ drawable, from, to, age: 0, duration, arc });
  }

  private updateProjectiles(dt: number): void {
    const pos = new THREE.Vector3();
    const ahead = new THREE.Vector3();
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i]!;
      p.age += dt;
      const t = Math.min(1, p.age / p.duration);
      pos.lerpVectors(p.from, p.to, t);
      pos.z += Math.sin(t * Math.PI) * p.arc;
      const t2 = Math.min(1, t + 0.02);
      ahead.lerpVectors(p.from, p.to, t2);
      ahead.z += Math.sin(t2 * Math.PI) * p.arc;
      p.drawable.root.position.copy(pos);
      p.drawable.root.visible = this.seen(pos.x, pos.y);
      p.drawable.root.userData['effectsVisible'] = p.drawable.root.visible;
      if (ahead.distanceToSquared(pos) > 1e-6) {
        const dir = ahead.sub(pos).normalize();
        p.drawable.root.quaternion.setFromUnitVectors(new THREE.Vector3(1, 0, 0), dir);
      }
      p.drawable.update(dt, { speed: 0, yawRate: 0, turretAngle: 0, built: 1 });
      if (t >= 1) {
        p.drawable.dispose();
        this.projectiles.splice(i, 1);
      }
    }
  }

  /** Draws the sim's projectiles (shells, missiles) at their interpolated flight positions. */
  private updateSimProjectiles(alpha: number, dt: number): void {
    const live = new Set<number>();
    const pos = new THREE.Vector3();
    const dir = new THREE.Vector3();
    for (const p of this.game.projectiles) {
      live.add(p.id);
      let v = this.projectileViews.get(p.id);
      if (!v) {
        const drawable = new Drawable(this.ctx, this.drawModules(p.template), undefined);
        drawable.root.userData['effectsVisible'] = this.seen(p.px, p.py);
        drawable.setConditions(new Set(['MOVING']));
        const start = new THREE.Vector3(p.px, p.py, p.pz);
        drawable.root.position.copy(start);
        this.scene.add(drawable.root);
        const level = ['', 'VETERAN', 'ELITE', 'HEROIC'][this.game.get(p.shooter)?.level ?? 0] ?? '';
        const exhaust = p.weapon.veterancyExhaust.get(level) ?? p.weapon.exhaust;
        if (exhaust) {
          this.fx.createParticleSystem(exhaust, drawable.root, { groundHeight: this.groundHeight });
        }
        // BoneFXUpdate pristine particle systems (flame/toxin stream trails), attached at the bone.
        for (const m of p.template.block.modules('BoneFXUpdate')) {
          for (let i = 1; i <= 8; i++) {
            const entry = m.get(`PristineParticleSystem${i}`);
            const psys = entry ? /PSys:\s*(\S+)/i.exec(entry)?.[1] : undefined;
            if (!psys) continue;
            const bone = /bone:\s*(\S+)/i.exec(entry!)?.[1];
            const at = bone && !/^null$/i.test(bone) ? drawable.findBone(bone) : undefined;
            this.fx.createParticleSystem(psys, at ?? drawable.root, { groundHeight: this.groundHeight });
          }
        }
        const ignition = p.template.block.modules('MissileAIUpdate')[0]?.get('IgnitionFX')?.trim();
        if (ignition && this.seen(p.px, p.py)) {
          this.fx.playFxList(ignition, { position: start, object: drawable.root, groundHeight: this.groundHeight });
        }
        const muzzle = this.pendingMuzzles.get(p.shooter)?.shift();
        const offset = muzzle ? muzzle.sub(start) : new THREE.Vector3();
        if (offset.lengthSq() > 40 * 40) offset.set(0, 0, 0);
        v = { drawable, offset };
        this.projectileViews.set(p.id, v);
        if (p.weapon.streamName) this.addToStream(p.shooter, p.weapon.streamName, p.id, p.victim ? `o${p.victim}` : `${Math.round(p.gx)},${Math.round(p.gy)}`);
      }
      pos.set(p.px + (p.x - p.px) * alpha, p.py + (p.y - p.py) * alpha, p.pz + (p.z - p.pz) * alpha).add(v.offset);
      v.offset.multiplyScalar(Math.exp(-dt * 12));
      const root = v.drawable.root;
      root.position.copy(pos);
      root.visible = this.seen(pos.x, pos.y);
      root.userData['effectsVisible'] = root.visible;
      v.drawable.setConditions(new Set(p.jammed ? ['MOVING', 'JAMMED'] : ['MOVING']));
      dir.set(p.fx, p.fy, p.fz);
      if (dir.lengthSq() > 1e-6) root.quaternion.setFromUnitVectors(PROJECTILE_FORWARD, dir.normalize());
      v.drawable.update(dt, { speed: 0, yawRate: 0, turretAngle: 0, built: 1 });
    }
    for (const [id, v] of this.projectileViews) {
      if (!live.has(id)) {
        v.drawable.dispose();
        this.projectileViews.delete(id);
      }
    }
    const flareTemplate = this.game.flares.size ? this.game.templates.thing('CountermeasureFlare') : undefined;
    for (const f of this.game.flares.values()) {
      let d = this.flareViews.get(f.id);
      if (!d && flareTemplate) {
        d = new Drawable(this.ctx, this.drawModules(flareTemplate), undefined);
        this.scene.add(d.root);
        this.flareViews.set(f.id, d);
      }
      if (!d) continue;
      d.root.position.set(f.x, f.y, f.z);
      d.root.visible = this.seen(f.x, f.y);
      d.root.userData['effectsVisible'] = d.root.visible;
      d.update(dt, { speed: 0, yawRate: 0, turretAngle: 0, built: 1 });
    }
    for (const [id, d] of this.flareViews) {
      if (!this.game.flares.has(id)) {
        d.dispose();
        this.flareViews.delete(id);
      }
    }
    this.pendingMuzzles.clear();
    this.updateStreams(dt);
  }

  /** ProjectileStreamUpdate::addProjectile: a new target starts a new line. */
  private addToStream(shooter: number, name: string, id: number, target: string): void {
    let def = this.streamDefs.get(name);
    if (def === undefined) {
      const draw = this.game.templates.thing(name)?.block.blocks('Draw').find((d) => /^W3DProjectileStreamDraw/i.test(d.value));
      def = draw ? parseStreamDraw(draw.block) : null;
      this.streamDefs.set(name, def);
    }
    if (!def) return;
    let st = this.streams.get(shooter);
    if (!st) {
      st = { def, ids: [], target };
      this.streams.set(shooter, st);
    }
    if (st.target !== target) {
      st.ids.push(0);
      st.target = target;
    }
    st.ids.push(id);
    if (st.ids.length > 20) st.ids.splice(0, st.ids.length - 20);
  }

  /** W3DProjectileStreamDraw: lines through runs of live projectiles (last MaxSegments points). */
  private updateStreams(dt: number): void {
    if (!this.camera) return;
    const active: Array<{ key: string; def: StreamDef; points: THREE.Vector3[] }> = [];
    for (const [shooter, st] of this.streams) {
      // cullFrontOfList: drop leading ids that no longer exist.
      while (st.ids.length && !this.projectileViews.has(st.ids[0]!)) st.ids.shift();
      if (!st.ids.length) {
        if (!this.game.get(shooter)) this.streams.delete(shooter);
        continue;
      }
      const owner = this.game.get(shooter);
      const roof = owner?.template.kindOf.has('VEHICLE') ? owner : undefined;
      const all = st.def.maxSegments ? st.ids.slice(-st.def.maxSegments) : st.ids;
      let run: THREE.Vector3[] = [];
      let n = 0;
      const flush = (): void => {
        if (run.length > 1 && this.seen(run[0]!.x, run[0]!.y)) active.push({ key: `${shooter}:${n++}`, def: st.def, points: run });
        run = [];
      };
      for (const id of all) {
        const view = id ? this.projectileViews.get(id) : undefined;
        if (!view) {
          flush();
          continue;
        }
        const p = view.drawable.root.position.clone();
        if (roof) {
          // The stream skims along the vehicle's roof near it.
          const top = roof.z + roof.template.geometry.height + 0.5;
          if (Math.hypot(roof.x - p.x, roof.y - p.y) <= roof.template.geometry.major * 1.5) p.z = Math.max(p.z, top);
        }
        run.push(p);
      }
      flush();
    }
    this.ribbons.update(dt, this.camera, active);
  }

  /** Special-power aircraft crossing the map (A10, B52, cargo plane...), purely visual. */
  private startFlyby(name: string, owner: number, x0: number, y0: number, x1: number, y1: number, frames: number, count: number): void {
    const t = this.game.templates.thing(name);
    if (!t) {
      return;
    }
    // Our camera sits lower than the original; keep flybys inside the view.
    const height = Math.min(t.locomotor?.preferredHeight || 150, 100);
    const from = new THREE.Vector3(x0, y0, this.groundHeight(x0, y0) + height);
    const to = new THREE.Vector3(x1, y1, this.groundHeight(x1, y1) + height);
    const dir = to.clone().sub(from);
    const distance = Math.max(1, dir.length());
    dir.normalize();
    const seconds = Math.max(0.5, frames / SIM_HZ);
    const speed = distance / seconds;
    for (let i = 0; i < Math.max(1, count); i++) {
      const drawable = new Drawable(this.ctx, this.drawModules(t), this.teamColors.get(owner));
      const side = new THREE.Vector3(-dir.y, dir.x, 0).multiplyScalar((i - (count - 1) / 2) * 35);
      const start = from.clone().add(side).addScaledVector(dir, -i * 25);
      drawable.root.position.copy(start);
      drawable.root.rotation.z = Math.atan2(dir.y, dir.x);
      drawable.setConditions(new Set(['MOVING']));
      this.scene.add(drawable.root);
      // Fly through the target and on for as long again, then vanish.
      this.flybys.push({ drawable, from: start, dir, speed, age: 0, life: seconds * 2 + 1 });
    }
  }

  private updateFlybys(dt: number): void {
    for (let i = this.flybys.length - 1; i >= 0; i--) {
      const f = this.flybys[i]!;
      f.age += dt;
      f.drawable.root.position.copy(f.from).addScaledVector(f.dir, f.speed * f.age);
      f.drawable.root.visible = this.seen(f.drawable.root.position.x, f.drawable.root.position.y);
      f.drawable.root.userData['effectsVisible'] = f.drawable.root.visible;
      f.drawable.update(dt, { speed: f.speed, yawRate: 0, turretAngle: 0, built: 1 });
      if (f.age >= f.life) {
        f.drawable.dispose();
        this.flybys.splice(i, 1);
      }
    }
  }

  /** Particle cannon beam: a blinding column from orbit plus the INI ground-hit FX. */
  private showBeam(x: number, y: number, radius: number): void {
    const ground = this.groundHeight(x, y);
    if (!this.beam) {
      const geometry = new THREE.CylinderGeometry(1, 1, 1, 16, 1, true);
      geometry.rotateX(Math.PI / 2);
      const material = new THREE.MeshBasicMaterial({ color: 0x9fd8ff, transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending, depthWrite: false });
      const mesh = new THREE.Mesh(geometry, material);
      this.scene.add(mesh);
      this.beam = { mesh, age: 0 };
    }
    const beam = this.beam;
    beam.age = 0;
    beam.mesh.scale.set(radius * 0.35, radius * 0.35, 900);
    beam.mesh.position.set(x, y, ground + 450);
    if (this.seen(x, y)) {
      this.fx.playFxList('FX_ParticleUplinkCannon_BeamHitsGround', { position: new THREE.Vector3(x, y, ground), radius, groundHeight: this.groundHeight });
    }
  }

  private updateBeam(dt: number): void {
    if (!this.beam) {
      return;
    }
    this.beam.age += dt;
    const material = this.beam.mesh.material as THREE.MeshBasicMaterial;
    material.opacity = Math.max(0, 0.85 - this.beam.age * 2);
    this.beam.mesh.visible = this.seen(this.beam.mesh.position.x, this.beam.mesh.position.y);
    if (this.beam.age > 0.6) {
      this.scene.remove(this.beam.mesh);
      this.beam = undefined;
    }
  }

  /** Model-condition flags for a sim object this frame. */
  private conditionsOf(o: GameObject, v: ObjectView): Set<string> {
    const flags = v.flags;
    flags.clear();
    const t = o.template;
    if (o.maxHealth > 0 && !t.immortal) {
      // A site under construction only has the health it has built up so far; compare
      // against that, or every fresh foundation would count as "really damaged".
      const expected = o.built < 1 ? o.maxHealth * Math.max(o.built, 0.01) : o.maxHealth;
      const ratio = Math.min(1, o.health / expected);
      v.damage = ratio <= REALLY_DAMAGED ? 2 : ratio <= DAMAGED ? 1 : 0;
      if (v.damage === 2) flags.add('REALLYDAMAGED');
      else if (v.damage === 1) flags.add('DAMAGED');
    }
    if (o.moving) {
      flags.add('MOVING');
    }
    // HealContain is a plain OpenContain: no LOADED state.
    if (o.template.container?.kind !== 'heal' && !this.game.hidesGarrison(o, this.localPlayer) && this.game.passengersOf(o).length) {
      flags.add(o.template.container?.kind === 'garrison' ? 'GARRISONED' : 'LOADED');
    }
    const steer = this.views.get(o.id)?.steer?.flag;
    if (steer) flags.add(steer);
    // MinefieldBehavior: an emptied mine shows RUBBLE until it regenerates a charge.
    if (o.mine && o.mine.remaining === 0) flags.add('RUBBLE');
    // DockUpdate: DOCKING while a docker is inside, with BEGINNING / ACTIVE / ENDING stages.
    if (o.dockState) {
      flags.add('DOCKING');
      flags.add(o.dockState === 1 ? 'DOCKING_BEGINNING' : o.dockState === 2 ? 'DOCKING_ACTIVE' : 'DOCKING_ENDING');
    }
    if (o.weaponFlags.has('PLAYER_UPGRADE')) {
      flags.add('WEAPONSET_PLAYER_UPGRADE');
    }
    // Salvage crates: weapon set and armor set upgrades show as model states.
    if (o.weaponFlags.has('CRATEUPGRADE_ONE')) flags.add('WEAPONSET_CRATEUPGRADE_ONE');
    if (o.weaponFlags.has('CRATEUPGRADE_TWO')) flags.add('WEAPONSET_CRATEUPGRADE_TWO');
    if (o.armorFlags.has('CRATE_UPGRADE_ONE')) flags.add('ARMORSET_CRATEUPGRADE_ONE');
    if (o.armorFlags.has('CRATE_UPGRADE_TWO')) flags.add('ARMORSET_CRATEUPGRADE_TWO');
    for (const f of o.modelFlags) {
      flags.add(f);
    }
    // DozerAIUpdate: a new foundation is only AWAITING_CONSTRUCTION; once work starts it is
    // PARTIALLY_CONSTRUCTED, plus ACTIVELY_BEING_CONSTRUCTED while a builder is at it.
    if (o.sell) {
      // BuildAssistant::sellObject: deconstructing (PARTIALLY + ACTIVELY), then SOLD below 0%.
      if (o.sell.percent > 0) {
        flags.add('PARTIALLY_CONSTRUCTED');
        flags.add('ACTIVELY_BEING_CONSTRUCTED');
      } else {
        flags.add('SOLD');
      }
    } else if (o.built < 1) {
      if (o.built <= 0) {
        flags.add('AWAITING_CONSTRUCTION');
      } else {
        flags.add('PARTIALLY_CONSTRUCTED');
        if (v.building > 0) flags.add('ACTIVELY_BEING_CONSTRUCTED');
      }
    }
    // WeaponSet::getModelConditionForWeaponSlot: PREATTACK_x during a wind-up, RELOADING_x while
    // a clip refills (both also set USING_WEAPON_x).
    const target = o.order.kind === 'attack' ? this.game.get(o.order.target) : undefined;
    const set = this.game.weaponsOf(o);
    const locked = o.order.kind === 'attack' ? (o.order.lockedSlot ?? (o.order.secondaryLocked ? 1 : undefined)) : undefined;
    const current = locked !== undefined ? [set.primary, set.secondary, set.tertiary][locked] : target ? this.game.weaponFor(o, target) : set.primary;
    const slotIndex = current ? this.game.slotOf(o, current) : 0;
    const letter = 'ABC'[slotIndex]!;
    // Shockwave stun (Object::attemptDamage): STUNNED_FLAILING while thrown.
    if (o.tumble) flags.add('STUNNED_FLAILING');
    // BattlePlanUpdate: DOOR_n_OPENING while unpacking, _WAITING_TO_CLOSE active, _CLOSING packing.
    if (o.plan && o.plan.current) {
      const door = `DOOR_${o.plan.current}`;
      if (o.plan.status === 'unpacking') flags.add(`${door}_OPENING`);
      else if (o.plan.status === 'active') flags.add(`${door}_WAITING_TO_CLOSE`);
      else if (o.plan.status === 'packing') flags.add(`${door}_CLOSING`);
    }
    // PowerPlantUpdate: rods out while control rods / overcharge are on.
    if (o.energyBonusActive && o.template.block.modules('PowerPlantUpdate').length) flags.add('POWER_PLANT_UPGRADED');
    // FlammableUpdate: AFLAME while burning, SMOLDERING once BurnedDelay has passed.
    if (o.flame === 1) flags.add('AFLAME');
    if (o.smoldering) flags.add('SMOLDERING');
    // FiringTracker spin: gattling barrels wind up (MEAN, FAST) and down (SLOW).
    if (o.spin > 0) flags.add(['', 'CONTINUOUS_FIRE_SLOW', 'CONTINUOUS_FIRE_MEAN', 'CONTINUOUS_FIRE_FAST'][o.spin]!);
    if (o.preAttackUntil > this.game.frame) {
      flags.add(`PREATTACK_${letter}`);
      flags.add(`USING_WEAPON_${letter}`);
    } else if (current && current.clipSize > 0 && this.game.clipOf(o, slotIndex) <= 0 && this.game.cooldownOf(o, slotIndex) > 0 && current.autoReload === 'YES') {
      flags.add(`RELOADING_${letter}`);
      flags.add(`USING_WEAPON_${letter}`);
    }
    if (o.order.kind === 'attack') {
      flags.add('ATTACKING');
      for (const [slot, suffix] of [['PRIMARY', 'A'], ['SECONDARY', 'B']] as const) {
        const last = v.lastFire.get(slot);
        if (last === undefined) {
          continue;
        }
        flags.add(`USING_WEAPON_${suffix}`);
        flags.add(this.clock - last < FIRING_WINDOW ? `FIRING_${suffix}` : `BETWEEN_FIRING_SHOTS_${suffix}`);
      }
    }
    if (o.order.kind === 'construct' && !o.moving && this.clock - (v.lastFire.get('BUILD') ?? -1) < 1) {
      flags.add('ACTIVELY_CONSTRUCTING');
    }
    if (o.template.gatherer && o.boxes > 0) {
      flags.add('CARRYING');
    }
    if (o.order.kind === 'hack') {
      flags.add(o.order.phase === 'unpack' ? 'UNPACKING' : 'FIRING_A');
    }
    if (o.order.kind === 'ability') {
      // SpecialAbilityUpdate: unpack, then raise the flag (capture) or type/aim (hacks, charges), pack.
      const { phase, power } = o.order;
      const kind = o.template.abilities.find((a) => a.power === power)?.kind;
      if (phase === 'unpack') flags.add('UNPACKING');
      else if (phase === 'pack') flags.add('PACKING');
      else if (phase === 'prep') flags.add(kind === 'SPECIAL_INFANTRY_CAPTURE_BUILDING' ? 'RAISING_FLAG' : 'FIRING_A');
    }
    if (o.mob && flags.has('WEAPONSET_PLAYER_UPGRADE')) {
      // MobMemberSlavedUpdate: an armed mob shows only its AK (B) firing states.
      for (const f of ['RELOADING_A', 'BETWEEN_FIRING_SHOTS_A', 'PREATTACK_A', 'FIRING_A', 'USING_WEAPON_A']) flags.delete(f);
    }
    return flags;
  }

  /** A weapon's laser beam object: drawn from LaserBoneName to the target for its LifetimeUpdate. */
  private fireLaser(view: { drawable: Drawable }, laserName: string, boneName: string | undefined, fallback: THREE.Vector3, target: THREE.Vector3): void {
    const def = this.laserDef(laserName);
    if (!def) return;
    const bone = boneName ? view.drawable.findBone(boneName) : undefined;
    const from = bone ? bone.getWorldPosition(new THREE.Vector3()) : fallback.clone();
    const life = this.game.templates.thing(laserName)?.block.modules('LifetimeUpdate')[0]?.num('MinLifetime', 100) ?? 100;
    this.weaponBeams.push({ key: `beam${this.beamSerial++}`, def, from, to: target.clone(), left: Math.max(0.05, life / 1000) });
  }

  /** InstantDeathBehavior FX of a projectile dying (DETONATED, LASERED...), matched by DeathTypes. */
  private projectileDeathFx(template: ThingTemplate, deathType: string, at: THREE.Vector3): void {
    for (const m of template.block.modules('InstantDeathBehavior')) {
      const tokens = (m.get('DeathTypes') ?? 'ALL').trim().toUpperCase().split(/\s+/);
      const all = tokens[0] === 'ALL';
      const matches = all ? !tokens.includes(`-${deathType}`) : tokens.includes(`+${deathType}`);
      if (!matches) continue;
      const fx = m.get('FX')?.trim();
      if (fx) this.fx.playFxList(fx, { position: at, groundHeight: this.groundHeight });
    }
  }

  /** The W3DLaserDraw of an ability's SpecialObject (LaserBeam, BinaryDataStream), cached. */
  private laserDef(name: string): LaserDef | null {
    let def = this.laserDefs.get(name);
    if (def === undefined) {
      const draw = this.game.templates.thing(name)?.block.blocks('Draw').find((d) => /^W3DLaserDraw/i.test(d.value));
      def = draw ? parseLaserDraw(draw.block) : null;
      this.laserDefs.set(name, def);
    }
    return def;
  }

  /**
   * Laser designators and hacker data streams: drawn from the unit's attach bone to its target
   * while it prepares the ability (and while a Missile Defender fires laser-guided missiles).
   */
  private updateLasers(dt: number): void {
    if (!this.camera) return;
    const active: Array<{ key: string; def: LaserDef; from: THREE.Vector3; to: THREE.Vector3 }> = [];
    for (const o of this.game.objects) {
      const order = o.order;
      const power = order.kind === 'ability' && order.phase === 'prep' ? order.power : order.kind === 'attack' && order.secondaryLocked ? o.template.abilities[0]?.power : undefined;
      const target = order.kind === 'ability' || order.kind === 'attack' ? this.views.get(order.target) : undefined;
      const view = this.views.get(o.id);
      if (!power || !target || !view || !this.isShown(o.id)) continue;
      const module = o.template.powerModules.find((m) => m.moduleClass === 'SpecialAbilityUpdate' && m.power === power);
      const special = module?.block.get('SpecialObject')?.trim();
      const def = special ? this.laserDef(special) : null;
      if (!def) continue;
      const boneName = module?.block.get('SpecialObjectAttachToBone')?.trim();
      const bone = boneName ? view.drawable.findBone(boneName) : undefined;
      const from = bone ? bone.getWorldPosition(new THREE.Vector3()) : view.drawable.root.position.clone().setZ(view.drawable.root.position.z + 10);
      const t = this.game.get(order.kind === 'ability' || order.kind === 'attack' ? order.target : 0);
      const to = target.drawable.root.position.clone();
      to.z += Math.min(t?.template.geometry.height ?? 10, 30) * 0.5;
      active.push({ key: `${o.id}`, def, from, to });
    }
    for (let i = this.weaponBeams.length - 1; i >= 0; i--) {
      const b = this.weaponBeams[i]!;
      b.left -= dt;
      if (b.left <= 0) this.weaponBeams.splice(i, 1);
      else active.push(b);
    }
    this.lasers.update(dt, this.camera, active);
  }

  /** Hack effects: the INI's DisableFXParticleSystem (binary shower), kept while the victim stays disabled. */
  private onAbility(sourceId: number, targetId: number, power: string, frames: number): void {
    if (frames <= 0 || this.hackFx.has(targetId)) {
      return;
    }
    const source = this.game.get(sourceId);
    const module = source?.template.powerModules.find((m) => m.moduleClass === 'SpecialAbilityUpdate' && m.power === power);
    const psys = module?.block.get('DisableFXParticleSystem')?.trim();
    const target = this.views.get(targetId);
    if (psys && target) {
      this.hackFx.set(targetId, this.fx.createParticleSystem(psys, target.drawable.root, { groundHeight: this.groundHeight }) ?? { stop: () => {} });
    }
  }

  private updateHackFx(): void {
    for (const [id, handle] of this.hackFx) {
      const o = this.game.get(id);
      if (!o || !this.game.isDisabled(o) || !this.views.has(id)) {
        handle.stop();
        this.hackFx.delete(id);
      }
    }
  }

  /** TransitionDamageFX: particle systems and FX lists when crossing damage thresholds. */
  private updateDamageFx(o: GameObject, v: ObjectView): void {
    if (v.damage === v.appliedDamage || !v.drawable.ready) {
      return;
    }
    // Transition FX lists only play when getting worse, not for objects created damaged.
    const worse = v.damage > v.appliedDamage && v.appliedDamage >= 0;
    v.appliedDamage = v.damage;
    this.stopDamageFx(v);
    if (v.damage === 0) {
      return;
    }
    const prefix = v.damage === 2 ? 'ReallyDamaged' : 'Damaged';
    for (const m of o.template.block.modules('TransitionDamageFX')) {
      for (const node of m.nodes) {
        if (node.length !== 2 || !node[0].startsWith(prefix)) {
          continue;
        }
        const value = node[1];
        if (/ParticleSystem\d*$/i.test(node[0])) {
          const psys = /PSys:\s*(\S+)/i.exec(value)?.[1];
          const boneName = /Bone:\s*(\S+)/i.exec(value)?.[1];
          const random = /RandomBone:\s*Yes/i.test(value);
          if (!psys) continue;
          let attach: THREE.Object3D = v.drawable.root;
          if (boneName && !/^none$/i.test(boneName)) {
            const bones = v.drawable.bonesWithPrefix(boneName);
            const chosen = random ? bones[Math.floor(Math.random() * bones.length)] : v.drawable.findBone(boneName) ?? bones[0];
            attach = chosen ?? attach;
          }
          const handle = this.fx.createParticleSystem(psys, attach, { groundHeight: this.groundHeight });
          if (handle) v.damageParticles.push(handle);
        } else if (/FXList\d*$/i.test(node[0]) && worse) {
          const fxName = /FXList:\s*(\S+)/i.exec(value)?.[1];
          const loc = parseCoord(value);
          const at = new THREE.Vector3(loc.x, loc.y, loc.z).applyMatrix4(v.drawable.root.matrixWorld);
          this.fx.playFxList(fxName, { position: at, object: v.drawable.root, radius: this.game.radiusOf(o), groundHeight: this.groundHeight });
        }
      }
    }
  }

  /** Stops every particle system a view owns (it is going away). */
  private stopViewFx(v: ObjectView): void {
    v.weldSparks?.stop();
    v.weldSparks = undefined;
    this.stopDamageFx(v);
    for (const p of v.ambientParticles) p.stop();
    v.ambientParticles = [];
  }

  private stopDamageFx(v: ObjectView): void {
    for (const p of v.damageParticles) p.stop();
    v.damageParticles = [];
  }

  /** Model-condition flags last applied to an object's drawable (DAMAGED, REALLYDAMAGED, ...). */
  flagsOf(id: number): ReadonlySet<string> | undefined {
    return this.views.get(id)?.flags;
  }

  /**
   * A one-state draw module for UI models that are not objects (move hint, rally flag),
   * built like W3DModelDraw would from `Model = X` / `Animation = X.X`.
   */
  private static markerModule(model: string, mode: 'ONCE' | 'LOOP'): DrawModuleData {
    const anim = `${model}.${model}`;
    return simpleDrawModule({
      tag: 'Marker',
      okToChangeColor: true,
      states: [
        simpleState({
          model,
          animations: [anim],
          anims: [{ name: anim, idle: false, distance: 0 }],
          mode,
          flags: new Set(mode === 'LOOP' ? ['START_FRAME_FIRST'] : []),
        }),
      ],
    });
  }


  /**
   * InGameUI move hint: the GameData MoveHintName model (SCMoveHint) plays its animation once
   * where a move/attack-move order lands, for 40 client frames.
   */
  moveHint(x: number, y: number): void {
    const drawable = new Drawable(this.ctx, [WorldView.markerModule('SCMoveHint', 'ONCE')], undefined);
    drawable.root.position.set(x, y, this.groundHeight(x, y));
    drawable.setConditions(new Set());
    this.scene.add(drawable.root);
    this.moveHints.push({ drawable, age: 0 });
  }

  /** ControlBar::showRallyPoint: the looping SCMRally flag, in the local player's colour. */
  showRallyPoint(at: { x: number; y: number } | undefined): void {
    if (!at) {
      this.rallyMarker?.dispose();
      this.rallyMarker = undefined;
      return;
    }
    if (!this.rallyMarker) {
      this.rallyMarker = new Drawable(this.ctx, [WorldView.markerModule('SCMRally', 'LOOP')], this.teamColors.get(this.localPlayer));
      this.rallyMarker.setConditions(new Set());
      this.scene.add(this.rallyMarker.root);
    }
    this.rallyMarker.root.position.set(at.x, at.y, this.groundHeight(at.x, at.y));
  }

  private updateMarkers(dt: number): void {
    const still = { speed: 0, yawRate: 0, turretAngle: 0, built: 1 };
    for (let i = this.moveHints.length - 1; i >= 0; i--) {
      const h = this.moveHints[i]!;
      h.age += dt;
      if (h.age > 40 / 30) {
        h.drawable.dispose();
        this.moveHints.splice(i, 1);
      } else {
        h.drawable.update(dt, still);
      }
    }
    this.rallyMarker?.update(dt, still);
  }

  /**
   * Aircraft attitude (pitch, roll, rudder wobble) from the sim's velocity and its change, and
   * JetAIUpdate MinHeight lifting taxiing jets. Euler order ZYX = yaw, then pitch, then roll.
   */
  private applyAttitude(o: GameObject, v: ObjectView, dt: number, angle: number): void {
    const loco = this.game.locomotorOf(o);
    const root = v.drawable.root;
    if (loco && !loco.air && !o.containedIn && /TREADS|WHEELS|MOTORCYCLE/.test(loco.appearance)) {
      this.applyGroundAttitude(o, v, dt, angle, loco);
      return;
    }
    if (!loco?.air || o.containedIn) {
      if (root.rotation.x || root.rotation.y) root.rotation.set(0, 0, angle);
      return;
    }
    if (o.jet) {
      // JetAIUpdate::update: below MinHeight above the ground (parked, taxiing, rolling down the
      // runway) the drawable's instance matrix lifts it to MinHeight so the wheels sit on the ground.
      const minHeight = o.template.jet?.minHeight ?? 0;
      const above = root.position.z - this.groundHeight(root.position.x, root.position.y);
      if (above < minHeight) root.position.z += minHeight - Math.max(0, above);
    }
    if (o.jet && !o.jet.air) {
      // Parked/taxiing on the SET_TAXIING locomotor (no flight allowed): level.
      root.rotation.set(0, 0, angle);
      v.attitude = undefined;
      return;
    }
    v.attitude ??= new AircraftAttitude();
    const vel: [number, number, number] = [o.vx, o.vy, o.vz];
    const last = v.lastVelocity ?? vel;
    const frame = this.game.frame;
    if (v.lastVelocityFrame !== frame) {
      // Acceleration from the sim's velocity change over one simulation step.
      v.accel = [(vel[0] - last[0]) * SIM_HZ, (vel[1] - last[1]) * SIM_HZ];
      v.lastVelocity = vel;
      v.lastVelocityFrame = frame;
    }
    const motive = Math.hypot(o.vx, o.vy) > 1 || o.order.kind !== 'idle';
    v.attitude.update(dt, loco, vel, v.accel ?? [0, 0], angle, motive);
    const a = v.attitude;
    root.rotation.set(-a.totalRoll, a.totalPitch + a.elevator(loco), angle + a.yaw, 'ZYX');
  }

  /** Moving units heavy enough to flatten trees (CrusherLevel > 1), with their crush radius. */
  private crushers(): Array<{ x: number; y: number; radius: number }> {
    const out: Array<{ x: number; y: number; radius: number }> = [];
    for (const o of this.game.objects) {
      if (!o.moving || o.containedIn || o.template.block.num('CrusherLevel', 0) <= 1) continue;
      const g = o.template.geometry;
      out.push({ x: o.x, y: o.y, radius: g.box ? Math.min(g.major, g.minor) : g.major });
    }
    return out;
  }

  /**
   * Treads/wheels chassis attitude on the terrain slope (Drawable::calcPhysicsXformTreads/Wheels);
   * the front-wheel steering angle goes to the truck draw module.
   */
  private applyGroundAttitude(o: GameObject, v: ObjectView, dt: number, angle: number, loco: LocomotorTemplate): void {
    const root = v.drawable.root;
    const x = root.position.x;
    const y = root.position.y;
    const d = 5;
    // Terrain normal from central differences.
    const nx = -(this.groundHeight(x + d, y) - this.groundHeight(x - d, y)) / (2 * d);
    const ny = -(this.groundHeight(x, y + d) - this.groundHeight(x, y - d)) / (2 * d);
    const nl = Math.hypot(nx, ny, 1);
    const dirX = Math.cos(angle);
    const dirY = Math.sin(angle);
    const groundPitch = ((nx * dirX + ny * dirY) / nl) * (Math.PI / 2);
    const groundRoll = ((nx * -dirY + ny * dirX) / nl) * (Math.PI / 2);
    // Velocity/acceleration from the interpolated render position (ground units have no sim velocity).
    const vel: [number, number] = dt > 0 && v.lastPos ? [(x - v.lastPos[0]) / dt, (y - v.lastPos[1]) / dt] : [0, 0];
    const accel: [number, number] = dt > 0 && v.lastVel ? [(vel[0] - v.lastVel[0]) / dt, (vel[1] - v.lastVel[1]) / dt] : [0, 0];
    v.lastPos = [x, y];
    v.lastVel = vel;
    const speed = Math.hypot(vel[0], vel[1]);
    const yawRate = v.lastYaw !== undefined && dt > 0 ? Math.atan2(Math.sin(angle - v.lastYaw), Math.cos(angle - v.lastYaw)) / dt : 0;
    v.lastYaw = angle;
    const reversing = vel[0] * dirX + vel[1] * dirY < -1;
    v.ground ??= new GroundAttitude();
    const wheels = /WHEELS|MOTORCYCLE/.test(loco.appearance);
    const turning = Math.abs(yawRate) > 0.1 ? Math.sign(yawRate) : 0;
    v.ground.update(dt, loco, wheels, groundPitch, groundRoll, accel, angle, o.moving || speed > 1, speed, loco.speed, turning, reversing, { ...o.template.geometry, clearance: root.position.z - this.groundHeight(x, y) });
    this.updateSteering(o, v, turning);
    // Engine: Rotate_Y(pitch), Rotate_X(-roll) on the chassis (a slope rising ahead gives negative pitch: nose up).
    root.rotation.set(-v.ground.totalRoll, v.ground.totalPitch, angle, 'ZYX');
    if (wheels) root.position.z += v.ground.suspension.lift;
    v.wheelAngle = v.ground.wheelAngle;
  }

  /**
   * SpectreGunshipUpdate AttackAreaDecal / TargetingReticleDecal: the attack area and the movable
   * reticle, shown only to the owner (OnlyVisibleToOwningPlayer) until the gunship departs, their
   * opacity throbbing between OpacityMin and OpacityMax over OpacityThrobTime.
   */
  /**
   * DynamicShroudClearingRangeUpdate grid: 30 GridDecalTemplate radius decals (radius 100) ring
   * the object while its vision is starting and growing, spreading outward, snapped to a 23-unit
   * lattice and fading as the range fills in; they are gone once it holds.
   */
  private updateShroudGrid(o: GameObject, x: number, y: number): void {
    const s = o.dshroud!;
    const d = o.template.dynamicShroud!;
    const tmpl = o.template.block.modules('DynamicShroudClearingRangeUpdate')[0]?.blocks('GridDecalTemplate')[0]?.block;
    const ownerOnly = tmpl?.bool('OnlyVisibleToOwningPlayer', true) ?? true;
    const show = !!tmpl && (s.state === 'notStarted' || s.state === 'growing') && (!ownerOnly || o.owner === this.localPlayer) && !o.dead;
    const COUNT = 30;
    if (!show) {
      if (this.shadowDecals.has(`dgrid${o.id}:0`)) for (let i = 0; i < COUNT; i++) this.shadowDecals.remove(`dgrid${o.id}:${i}`);
      return;
    }
    const texture = `${tmpl.get('Texture')?.trim() ?? 'EXGrid'}.tga`;
    const additive = /ADDITIVE/i.test(tmpl.get('Style') ?? '');
    const { opacity: throb, color } = radiusDecalLook(tmpl, this.game.players[o.owner]?.color ?? 0xffffff, this.game.frame);
    const fade = d.native > 0 ? Math.max(0, 1 - s.range / d.native) : 1;
    const radius = s.range + (s.total - s.countdown) * 2;
    for (let i = 0; i < COUNT; i++) {
      const key = `dgrid${o.id}:${i}`;
      if (!this.shadowDecals.has(key)) {
        this.shadowDecals.add(key, { type: 'SHADOW_ALPHA_DECAL', texture, sizeX: 200, sizeY: 200, offsetX: 0, offsetY: 0 }, 200, additive ? 'additive' : true);
      }
      const a = (i / COUNT) * Math.PI * 2;
      let px = x + Math.sin(a) * radius;
      let py = y + Math.cos(a) * radius;
      px -= Math.trunc(px) % 23;
      py -= Math.trunc(py) % 23;
      this.shadowDecals.setLook(key, throb * fade, color);
      this.shadowDecals.place(key, px, py, 0, true);
    }
  }

  private updateSpectreDecals(o: GameObject): void {
    const s = o.spectre!;
    const d = o.template.spectre!;
    const m = o.template.block.modules('SpectreGunshipUpdate')[0];
    const show = s.status !== 'departing' && o.owner === this.localPlayer && !o.dead;
    const decals: Array<[string, string, number, number, number]> = [
      [`spectreArea${o.id}`, 'AttackAreaDecal', d.attackRadius, s.cx, s.cy],
      [`spectreReticle${o.id}`, 'TargetingReticleDecal', d.reticle, s.rx, s.ry],
    ];
    for (const [key, block, radius, x, y] of decals) {
      if (!show) {
        this.shadowDecals.remove(key);
        continue;
      }
      const b = m?.blocks(block)[0]?.block;
      const texture = `${b?.get('Texture')?.trim() ?? 'SCCSpecTarg'}.tga`;
      if (!this.shadowDecals.has(key)) {
        this.shadowDecals.add(key, { type: 'SHADOW_ALPHA_DECAL', texture, sizeX: radius * 2, sizeY: radius * 2, offsetX: 0, offsetY: 0 }, radius * 2, true);
      }
      const { opacity, color } = radiusDecalLook(b, this.game.players[o.owner]?.color ?? 0xffffff, this.game.frame);
      this.shadowDecals.setLook(key, opacity, color);
      this.shadowDecals.place(key, x, y, 0, true);
    }
  }

  /** NeutronMissileUpdate: the model points along its heading, trailing the weapon's ProjectileExhaust. */
  private poseNeutron(o: GameObject, v: ObjectView): void {
    const n = o.neutron!;
    const root = v.drawable.root;
    const horiz = Math.hypot(n.dx, n.dy);
    root.rotation.set(0, -Math.atan2(n.dz, horiz), Math.atan2(n.dy, n.dx), 'ZYX');
    if (n.exhaust && !v.neutronExhaust) {
      v.neutronExhaust = true;
      this.fx.createParticleSystem(n.exhaust, root, { groundHeight: this.groundHeight });
    }
  }

  /**
   * InGameUI::placeBuildAvailable: the building floating at the cursor is a normal drawable of
   * the template (every draw module, house colour, no state particles) at placementOpacity 0.45.
   */
  showPlacementGhost(t: ThingTemplate, owner: number): void {
    this.hidePlacementGhost();
    const drawable = new Drawable({ ...this.ctx, fx: NULL_FX }, this.drawModules(t), this.teamColors.get(owner));
    drawable.castsShadow = false;
    drawable.setConditions(new Set());
    drawable.setOpacity(0.45);
    drawable.root.visible = false;
    this.scene.add(drawable.root);
    this.ghost = { drawable, template: t };
  }

  hidePlacementGhost(): void {
    if (!this.ghost) return;
    this.scene.remove(this.ghost.drawable.root);
    this.ghost.drawable.dispose();
    this.ghost = undefined;
    this.setPlacementBibs(undefined, []);
  }

  /**
   * InGameUI::handleBuildPlacements: position/angle at the cursor; an illegal spot tints the
   * ghost red (illegalBuildColor) and lays a red bib under it and under whatever is in the way.
   */
  poseGhost(x: number, y: number, angle: number, legal: boolean, blockers: GameObject[]): void {
    const g = this.ghost;
    if (!g) return;
    const root = g.drawable.root;
    root.visible = true;
    root.position.set(x, y, this.groundHeight(x, y));
    root.rotation.set(0, 0, angle);
    g.drawable.setTint(legal ? null : [1, 0, 0], true);
    this.setPlacementBibs(legal ? undefined : { template: g.template, x, y, angle }, blockers);
  }

  /** W3DTerrainVisual::addFactionBib(highlight): TBRedBib over footprint + exit lane + extra bib width. */
  private setPlacementBibs(ghost: { template: ThingTemplate; x: number; y: number; angle: number } | undefined, blockers: GameObject[]): void {
    for (const k of [...this.shadowDecals.keys()]) if (typeof k === 'string' && k.startsWith('bib:')) this.shadowDecals.remove(k);
    const bib = (key: string, t: ThingTemplate, x: number, y: number, angle: number): void => {
      const g = t.geometry;
      const extra = t.factoryExtraBibWidth;
      const exit = t.factoryExitWidth;
      const minor = g.box ? g.minor : g.major;
      this.shadowDecals.add(key, { type: 'SHADOW_ALPHA_DECAL', texture: 'TBRedBib.tga', sizeX: 2 * (g.major + extra) + exit, sizeY: 2 * (minor + extra), offsetX: exit / 2, offsetY: 0 }, g.major * 2, true);
      this.shadowDecals.place(key, x, y, angle, true);
    };
    if (ghost) bib('bib:ghost', ghost.template, ghost.x, ghost.y, ghost.angle);
    for (const b of blockers) if (this.isShown(b.id)) bib(`bib:${b.id}`, b.template, b.x, b.y, b.angle);
  }

  /**
   * EMPUpdate: the spheroid grows from StartScale toward a TargetScaleMin..Max (5% of the gap per
   * 30 Hz frame). The target is a GameLogic random in the engine; here a stable per-object pick.
   */
  private scaleEmpSpheroid(o: GameObject, v: ObjectView, alpha: number): void {
    const m = o.template.block.modules('EMPUpdate')[0];
    if (!m) return;
    const start = m.num('StartScale', 1);
    const lo = m.num('TargetScaleMin', 1);
    const hi = m.num('TargetScaleMax', 1);
    const target = lo + (hi - lo) * (((o.id * 2654435761) >>> 0) / 4294967296);
    const frames = Math.max(0, (this.game.frame - o.bornFrame - 1 + alpha) * ENGINE_FRAMES_PER_TICK);
    const scale = target + (start - target) * Math.pow(0.95, frames);
    v.drawable.root.scale.setScalar(scale);
  }

  /**
   * AnimationSteeringUpdate: CENTER_TO_LEFT/RIGHT while turning, then LEFT/RIGHT_TO_CENTER once
   * the turn ends, each held at least MinTransitionTime; cleared when driving straight again.
   */
  private updateSteering(o: GameObject, v: ObjectView, turning: number): void {
    const m = o.template.block.modules('AnimationSteeringUpdate')[0];
    if (!m) return;
    const now = this.clock;
    const st = (v.steer ??= { flag: '', next: 0 });
    if (now < st.next) return;
    const hold = m.num('MinTransitionTime', 0) / 1000;
    switch (st.flag) {
      case '':
        if (turning !== 0) {
          st.flag = turning < 0 ? 'CENTER_TO_RIGHT' : 'CENTER_TO_LEFT';
          st.next = now + hold;
        }
        break;
      case 'CENTER_TO_RIGHT':
        if (turning >= 0) {
          st.flag = 'RIGHT_TO_CENTER';
          st.next = now + hold;
        }
        break;
      case 'CENTER_TO_LEFT':
        if (turning <= 0) {
          st.flag = 'LEFT_TO_CENTER';
          st.next = now + hold;
        }
        break;
      default:
        if (turning === 0) st.flag = '';
    }
  }

  /** Newly selected objects flash white. */
  flashSelected(ids: number[]): void {
    for (const id of ids) {
      this.views.get(id)?.drawable.flashAsSelected();
    }
  }

  private inView(x: number, y: number, z: number, radius: number): boolean {
    if (!this.camera) return true;
    this.cullSphere.center.set(x, y, z);
    this.cullSphere.radius = radius;
    return this.viewFrustum.intersectsSphere(this.cullSphere);
  }

  /** Syncs views with the sim and interpolates transforms. */
  update(alpha: number, dt: number): void {
    if (this.camera) {
      this.camera.updateMatrixWorld();
      this.viewFrustum.setFromProjectionMatrix(this.cullMatrix.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse));
    }
    this.ghost?.drawable.update(dt, { speed: 0, yawRate: 0, turretAngle: 0, built: 1 });
    this.occludedPass.reset();
    this.clock += dt;
    const alive = new Set<number>();
    for (const o of this.game.objects) {
      alive.add(o.id);
      const v = this.views.get(o.id) ?? this.createView(o);
      const x = v.prev.x + (o.x - v.prev.x) * alpha;
      const y = v.prev.y + (o.y - v.prev.y) * alpha;
      const z = v.prev.z + (o.z - v.prev.z) * alpha;
      const root = v.drawable.root;
      // ParachuteContain hides an unopened chute.
      const packed = o.template.kindOf.has('PARACHUTE') && !o.modelFlags.has('PARACHUTING');
      v.shown = !o.containedIn && !o.hijacking && !packed && (!this.fog || this.fog.isVisible(o));
      // Off-screen objects skip the render/shadow traversal and their matrix updates.
      const onScreen = this.inView(x, y, z, o.template.geometry.major * 2 + VIEW_CULL_SLACK);
      root.visible = v.shown && onScreen;
      root.userData['effectsVisible'] = v.shown;
      root.matrixWorldAutoUpdate = onScreen;
      this.updateOcclusionRole(o, v, root.visible);
      const speed = dt > 0 ? Math.hypot(x - root.position.x, y - root.position.y) / dt : 0;
      const angle = lerpAngle(v.prev.angle, o.angle, alpha);
      const yawRate = dt > 0 ? wrap(angle - root.rotation.z) / dt : 0;
      root.position.set(x, y, z);
      root.rotation.z = angle;
      if (o.tumble) {
        // Shockwave tumble: the sim's pitch/roll (PhysicsBehavior yaw/pitch/roll rates).
        root.rotation.set(-o.tumble.roll, o.tumble.pitch, angle, 'ZYX');
      } else {
        this.applyAttitude(o, v, dt, angle);
      }
      if (o.template.emp) this.scaleEmpSpheroid(o, v, alpha);
      if (o.neutron) this.poseNeutron(o, v);
      if (o.spectre) this.updateSpectreDecals(o);
      if (o.dshroud) this.updateShroudGrid(o, x, y);
      // W3DDependencyModelDraw riders (Overlord/Helix add-ons, Avenger turret) sit on a bone of
      // their carrier's model and are drawn with it.
      if (o.containedIn) this.attachRider(o, v);
      this.shadowDecals.place(o.id, x, y, angle, v.shown && z < this.groundHeight(x, y) + 30);
      if (o.template.horde) this.updateHordeDecal(o, x, y, angle, v.shown);
      if (o.template.slaved) this.updateWeldSparks(o, v);
      if (o.upgrades.size) v.drawable.setSubObjectOverrides(this.subObjectUpgrades(o));
      if (o.order.kind === 'construct' && o.lastFireFrame === this.game.frame - 1) {
        v.lastFire.set('BUILD', this.clock);
      }
      v.drawable.setConditions(this.conditionsOf(o, v));
      // getShouldAnimate: hacked/EMP'd objects freeze (helipad aircraft keep their rotors turning).
      v.drawable.setAnimationsPaused(this.game.isDisabled(o, false) && !o.template.kindOf.has('PRODUCED_AT_HELIPAD'), this.game.isDisabled(o) && !this.game.isDisabled(o, false));
      // TINT_STATUS_DISABLED: DARK_GRAY_DISABLED_COLOR while disabled (EMP, hacked, unmanned).
      v.drawable.setTint(this.game.isDisabled(o) ? DISABLED_TINT : null);
      if (o.template.supplyBoxes > 0) {
        v.drawable.setSupplyStatus(o.boxes / o.template.supplyBoxes);
      }
      // Own stealthed units pulse between the INI's FriendlyOpacityMin/Max.
      const stealth = this.game.stealthRules(o);
      const friendlyStealth = o.stealthed && this.game.allied(o.owner, this.localPlayer) && stealth;
      v.drawable.setOpacity(friendlyStealth ? stealth.opacityMin + (stealth.opacityMax - stealth.opacityMin) * (0.5 + 0.5 * Math.sin(this.clock * Math.PI * 2 * SIM_HZ / stealth.pulseFrames)) : 1);
      if (v.shown && o.moving && v.trackTexture) {
        this.trackMarks.track(o.id, v.trackTexture, x, y, angle, o.template.geometry.minor * 1.7);
      }
      const accelerating = speed > (v.lastSpeed ?? 0) + 0.5;
      v.lastSpeed = speed;
      const primary = this.game.weaponsOf(o).primary;
      const clips = primary && primary.clipSize > 0 ? { PRIMARY: { remaining: Math.max(0, o.clip), max: primary.clipSize } } : undefined;
      v.drawable.update(dt, { animationDuration: o.siloAnimationFrames > 0 ? Math.ceil(o.siloAnimationFrames * 1000 / 30) / 1000 : undefined, clips, speed: Math.min(speed, 200) * (o.groundReverse ? -1 : 1), maxSpeed: this.game.locomotorOf(o)?.speed, accelerating, airborne: z > this.groundHeight(x, y) + 3, wheelAngle: v.wheelAngle, wheelOffsets: v.ground?.suspension.offsets, yawRate, turretAngle: lerpAngle(v.prev.turret, o.turretAngle, alpha), turretPitch: lerpAngle(v.prev.pitch, o.turretPitch, alpha), built: o.sell ? Math.max(0, o.sell.percent / 100) : o.built });
      this.updateDamageFx(o, v);
      if (o.treeTopple) this.trees.sync(v.drawable, o.treeTopple);
    }
    this.hangParachutes();
    for (const [id, v] of this.views) {
      if (!alive.has(id)) {
        this.stopViewFx(v);
        this.trees.remove(v.drawable);
        v.drawable.dispose();
        this.views.delete(id);
      }
    }
    // Stale decals of objects that are gone: swept twice a second, not every frame.
    this.decalSweep -= dt;
    for (const key of this.decalSweep <= 0 ? [...this.shadowDecals.keys()] : []) {
      if (typeof key === 'number' && !this.views.has(key)) this.shadowDecals.remove(key);
      // Spectre area/reticle decals of a gunship that is gone (shot down mid-orbit).
      const spectre = typeof key === 'string' ? /^spectre(?:Area|Reticle)(\d+)$/.exec(key) : null;
      if (spectre && !this.views.has(Number(spectre[1]))) this.shadowDecals.remove(key);
      const grid = typeof key === 'string' ? /^dgrid(\d+):/.exec(key) : null;
      if (grid && !this.views.has(Number(grid[1]))) this.shadowDecals.remove(key);
      if (typeof key === 'string' && key.startsWith('horde') && !this.views.has(Number(key.slice(5, key.indexOf(':'))))) {
        this.shadowDecals.remove(key);
        this.hordeKeys.delete(Number(key.slice(5, key.indexOf(':'))));
      }
    }
    if (this.decalSweep <= 0) this.decalSweep = 0.5;
    this.propCheck -= dt;
    if (this.fog && this.propCheck <= 0) {
      this.propCheck = 0.5;
      for (const p of this.props) {
        const info = this.propInfo.get(p);
        if (info) info.explored = this.fog.isExploredAt(p.root.position.x, p.root.position.y);
      }
    }
    this.updateFloaters();
    this.updateDeliveryDecals();
    this.updateHackFx();
    this.trees.update(dt, this.crushers());
    this.updateMarkers(dt);
    this.updateLasers(dt);
    this.updateProjectiles(dt);
    this.updateSimProjectiles(alpha, dt);
    this.updateFlybys(dt);
    this.updateBeam(dt);
    this.remnants.update(dt);
    this.trackMarks.update(dt);
    this.fallbackEffects.update(dt);
  }

  /**
   * ParachuteContain::positionRider: the rider's PARA_MAN bone hangs from the chute's PARA_ATTCH
   * bone. The sim moves both as one point at the rider, so the chute is lifted to meet him (a
   * rider without PARA_MAN hangs by the top of his geometry).
   */
  private hangParachutes(): void {
    for (const o of this.game.objects) {
      if (!o.para) continue;
      const rider = this.views.get(o.id)?.drawable;
      const chute = this.views.get(o.para.chute)?.drawable;
      if (!rider || !chute) continue;
      rider.root.updateMatrixWorld(true);
      chute.root.position.copy(rider.root.position);
      chute.root.rotation.set(0, 0, rider.root.rotation.z);
      chute.root.updateMatrixWorld(true);
      const man = rider.findBone('PARA_MAN');
      const attach = chute.findBone('PARA_ATTCH');
      const lift = man ? man.getWorldPosition(this.tmpA).sub(rider.root.position) : this.tmpA.set(0, 0, o.template.geometry.height);
      if (attach) lift.sub(attach.getWorldPosition(this.tmpB).sub(chute.root.position));
      chute.root.position.add(lift);
    }
  }

  /**
   * RadiusDecalTemplate::createRadiusDecal for a delivery: only the owning player sees it
   * (OnlyVisibleToOwningPlayer, the default), sized 2 × radius, alpha-blended or additive.
   */
  private addDeliveryDecal(e: Extract<SimEvent, { t: 'decal' }>): void {
    if (e.decal.bool('OnlyVisibleToOwningPlayer', true) && e.owner !== this.localPlayer) return;
    const texture = e.decal.get('Texture')?.trim();
    if (!texture || e.radius <= 0) return;
    const key = `deliv${this.decalSerial++}`;
    const additive = /ADDITIVE/i.test(e.decal.get('Style') ?? '');
    this.shadowDecals.add(key, { type: 'SHADOW_ALPHA_DECAL', texture: `${texture}.tga`, sizeX: e.radius * 2, sizeY: e.radius * 2, offsetX: 0, offsetY: 0 }, e.radius * 2, additive ? 'additive' : true);
    this.shadowDecals.place(key, e.x, e.y, 0, true);
    this.deliveryDecals.push({ key, block: e.decal, owner: e.owner, until: e.frames > 0 ? this.game.frame + e.frames : Infinity, whileId: e.whileId, whileAttacking: e.whileAttacking });
  }

  /** RadiusDecal::update: the opacity throbs between OpacityMin and OpacityMax, tinted by Color. */
  private updateDeliveryDecals(): void {
    for (let i = this.deliveryDecals.length - 1; i >= 0; i--) {
      const d = this.deliveryDecals[i]!;
      const holder = d.whileId !== undefined ? this.game.get(d.whileId) : undefined;
      const gone =
        this.game.frame >= d.until ||
        (d.whileId !== undefined && !holder) ||
        (d.whileAttacking === true && holder !== undefined && holder.order.kind !== 'attackPos');
      if (gone) {
        this.shadowDecals.remove(d.key);
        this.deliveryDecals.splice(i, 1);
        continue;
      }
      const { opacity, color } = radiusDecalLook(d.block, this.game.players[d.owner]?.color ?? 0xffffff, this.game.frame);
      this.shadowDecals.setLook(d.key, opacity, color);
    }
  }

  /**
   * FloatUpdate::update: at the water height when Enabled, rocking by sin(frame·0.0291)·0.05
   * about Y and sin(frame·0.0515)·0.05 about X (frame = engine frame).
   */
  private updateFloaters(): void {
    if (!this.floaters.length) return;
    const frame = this.clock * 30;
    for (const f of this.floaters) {
      const root = f.drawable.root;
      if (f.enabled) {
        const area = this.game.map.water.find((w) => insideWater(root.position.x, root.position.y, w.points));
        if (area) root.position.z = area.points[0]?.z ?? root.position.z;
      }
      root.rotation.set(Math.sin(frame * 0.0515) * 0.05, Math.sin(frame * 0.0291) * 0.05, f.yaw, 'ZYX');
    }
  }

  /** Current interpolated render position of an object. */
  positionOf(id: number): THREE.Vector3 | undefined {
    return this.views.get(id)?.drawable.root.position;
  }

  get stats(): { views: number; projectiles: number; remnants: number } {
    return { views: this.views.size, projectiles: this.projectiles.length, remnants: this.remnants.count };
  }
}

function wrap(a: number): number {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

function lerpAngle(a: number, b: number, t: number): number {
  return a + wrap(b - a) * t;
}

/** Point-in-polygon test for a water area (world X/Y). */
function insideWater(x: number, y: number, pts: Array<{ x: number; y: number }>): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i]!;
    const b = pts[j]!;
    if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
