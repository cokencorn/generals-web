import type { Command, GuardMode, PlayerSetup } from '@gw/protocol/index.ts';
import { dacos, dcos, datan2, dhypot, dsin, dist, dist2, hashMix, Rng, wrapAngle } from './dmath.ts';
import { CELL, groundHeight, terrainHeight, type GameMap } from './map.ts';
import { PathGrid, unitFootprint, type PathUnit, type Point } from './pathfind.ts';
import { Powers } from './powers.ts';
import { columnPaths, type GroupMember } from './group-movement.ts';
import type { RuleBlock } from './rules.ts';
import { groundHitCounts, launchProjectile, stepProjectile, touches, type Projectile } from './projectiles.ts';
import {
  FRAME_SECONDS,
  ENGINE_FRAMES_PER_TICK,
  SIM_HZ,
  TemplateStore,
  inNameSet,
  type AbilityTemplate,
  type DieMux,
  type LocomotorTemplate,
  type ThingTemplate,
  type UpgradeTemplate,
  type WeaponSet,
  type WeaponTemplate,
  type MinefieldGenTemplate,
} from './templates.ts';

export const STARTING_MONEY = 10000;
export const VALUE_PER_SUPPLY_BOX = 75;
export const SELL_PERCENTAGE = 0.5;
const MAX_QUEUE = 9;
/** Damage::IsHealthDamagingDamage: status, subdual and pilot/garrison kills don't touch health. */
const HEALTH_DAMAGING = (type: string): boolean =>
  !['STATUS', 'SUBDUAL_MISSILE', 'SUBDUAL_VEHICLE', 'SUBDUAL_BUILDING', 'SUBDUAL_UNRESISTABLE', 'KILL_PILOT', 'KILL_GARRISONED'].includes(type);
/** GameData Gravity (-64/s²) per engine frame squared. */
const GRAVITY_PER_FRAME = -64 / 900;

/** GameData SupplyBuildBorder / AllowedHeightVariationForBuilding. */
const SUPPLY_BUILD_BORDER = 20;
const ALLOWED_HEIGHT_VARIATION = 10;

/** Whether any segment of a polyline passes through the axis-aligned box [lo, hi] (Liang–Barsky). */
function pathCrossesBox(path: readonly Point[], lo: Point, hi: Point): boolean {
  for (let i = 0; i + 1 < path.length; i++) {
    const a = path[i]!;
    const b = path[i + 1]!;
    let t0 = 0;
    let t1 = 1;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const clip = (p: number, q: number): boolean => {
      if (p === 0) return q >= 0;
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
      return true;
    };
    if (clip(-dx, a.x - lo.x) && clip(dx, hi.x - a.x) && clip(-dy, a.y - lo.y) && clip(dy, hi.y - a.y)) return true;
  }
  return false;
}

/**
 * PartitionManager::geomCollidesWithGeom for footprints: oriented boxes (major/minor
 * half-extents) and circles (major = radius), by separating axes.
 */
export function geomCollides(
  ax: number, ay: number, aa: number, aBox: boolean, aMaj: number, aMin: number,
  bx: number, by: number, ba: number, bBox: boolean, bMaj: number, bMin: number,
): boolean {
  if (!aBox && !bBox) return (ax - bx) ** 2 + (ay - by) ** 2 <= (aMaj + bMaj) ** 2;
  if (!aBox || !bBox) {
    const [cx, cy, r, px, py, pa, pMaj, pMin] = aBox ? [bx, by, bMaj, ax, ay, aa, aMaj, aMin] : [ax, ay, aMaj, bx, by, ba, bMaj, bMin];
    const c = dcos(pa);
    const s = dsin(pa);
    const lx = (cx - px) * c + (cy - py) * s;
    const ly = -(cx - px) * s + (cy - py) * c;
    const qx = Math.max(-pMaj, Math.min(pMaj, lx));
    const qy = Math.max(-pMin, Math.min(pMin, ly));
    return (lx - qx) ** 2 + (ly - qy) ** 2 <= r * r;
  }
  const axes: Array<[number, number]> = [[dcos(aa), dsin(aa)], [-dsin(aa), dcos(aa)], [dcos(ba), dsin(ba)], [-dsin(ba), dcos(ba)]];
  const dx = bx - ax;
  const dy = by - ay;
  for (const [nx, ny] of axes) {
    const ra = aMaj * Math.abs(dcos(aa) * nx + dsin(aa) * ny) + aMin * Math.abs(-dsin(aa) * nx + dcos(aa) * ny);
    const rb = bMaj * Math.abs(dcos(ba) * nx + dsin(ba) * ny) + bMin * Math.abs(-dsin(ba) * nx + dcos(ba) * ny);
    if (Math.abs(dx * nx + dy * ny) > ra + rb) return false;
  }
  return true;
}

/** MinefieldBehavior MIN_HEALTH: an emptied regenerating mine keeps this much. */
const MINE_MIN_HEALTH = 0.1;
const AIR_DEFAULT_HEIGHT = 80;
/** GameData UnitReallyDamagedThreshold: MovementPenaltyDamageState REALLYDAMAGED switches to the *Damaged locomotor values. */
const REALLY_DAMAGED_RATIO = 0.35;
/** GameData BaseRegenHealthPercentPerSecond / BaseRegenDelay. */
const BASE_REGEN_PER_SECOND = 0.003;
const BASE_REGEN_DELAY_FRAMES = 3 * SIM_HZ;

/** Default/AIData.ini: human-controlled units' guard ranges and scan/chase timings. */
const GUARD_INNER = 1.8;
const GUARD_OUTER = 2.2;
const GUARD_CHASE_FRAMES = 10 * SIM_HZ;
const GUARD_SCAN_FRAMES = Math.round(0.5 * SIM_HZ);
const GUARD_RETURN_SCAN_FRAMES = SIM_HZ;

export interface GuardOrder {
  kind: 'guard';
  x: number;
  y: number;
  mode: GuardMode;
  nextScan: number;
  chaseUntil: number;
}

export interface Player {
  slot: number;
  name: string;
  faction: string;
  side: string;
  color: number;
  money: number;
  /** Lobby team (0 = none): teammates are allies (no fire, shared vision, shared victory). */
  team: number;
  /** Map start position (1-based Player_N_Start). */
  start: number;
  energyProduced: number;
  /** SabotagePowerPlantCrateCollide: no energy production until this frame. */
  powerSabotagedUntil: number;
  energyConsumed: number;
  defeated: boolean;
  /** Completed PLAYER upgrades. */
  upgrades: Set<string>;
  /** PLAYER upgrades currently being researched somewhere (can't queue twice). */
  researching: Set<string>;
  /** General's experience (skill points), rank (1..5), unspent points and owned sciences. */
  skill: number;
  rank: number;
  sciencePoints: number;
  sciences: Set<string>;
  /** TunnelTracker: everyone inside this player's tunnel network. */
  tunnel: number[];
}

export type Order =
  | { kind: 'idle' }
  | GuardOrder
  | { kind: 'move'; x: number; y: number; attackMove: boolean; speedCap?: number }
  | { kind: 'attack'; target: number; auto: boolean; secondaryLocked?: boolean; lockedSlot?: number; shotsLeft?: number; clearing?: { x: number; y: number; owner: number; range: number }; resume?: { x: number; y: number }; guard?: GuardOrder }
  /** AIAttackPositionState (force-fire ground / FIRE_WEAPON at a point), on a locked slot. */
  | { kind: 'attackPos'; x: number; y: number; lockedSlot: number; shotsLeft?: number }
  | { kind: 'construct'; target: number }
  | { kind: 'gather'; dock: number; center: number; phase: 'toDock' | 'loading' | 'toCenter' | 'unloading'; timer: number }
  | { kind: 'enter'; target: number }
  | { kind: 'unload' }
  | { kind: 'combatDrop'; x: number; y: number; target: number; next: number[]; dropping: boolean }
  | { kind: 'repair'; target: number }
  /** AIDockMachine at a RepairDockUpdate: wait, drive in, get repaired, drive out. */
  | { kind: 'dock'; target: number; phase: 'approach' | 'enter' | 'action' | 'exit'; rate: number }
  | { kind: 'hack'; phase: 'unpack' | 'hack'; timer: number }
  | { kind: 'carBomb'; target: number }
  /** Hijack / sabotage: run into the target, then apply the CrateCollide. */
  | { kind: 'infiltrate'; target: number; guard?: GuardOrder }
  | { kind: 'ability'; power: string; target: number; x: number; y: number; phase: 'approach' | 'unpack' | 'prep' | 'pack'; timer: number };

export interface QueueItem {
  /** Unit being built, or undefined for an upgrade. */
  template: ThingTemplate | undefined;
  upgrade: UpgradeTemplate | undefined;
  elapsed: number;
  frames: number;
  cost: number;
}

export interface GameObject {
  id: number;
  template: ThingTemplate;
  /** Player slot, or -1 for neutral/civilian. */
  owner: number;
  x: number;
  y: number;
  z: number;
  angle: number;
  turretAngle: number;
  turretPitch: number;
  health: number;
  previousHealth?: number;
  /** Construction progress 0..1 (1 = complete). Units are always 1. */
  built: number;
  order: Order;
  path: Point[];
  pathGoal: Point | undefined;
  repathAt: number;
  /** Where the current path starts (the path's first node), for computePointOnPath. */
  pathStart: Point | undefined;
  /** Sim frame the path was computed (repath throttling). */
  pathFrame: number;
  /** Pathfinder::adjustDestination result: the reserved goal cell's point. */
  goalPos: Point | undefined;
  /** AIUpdateInterface blocked state: frames blocked (engine frames), blocked this frame, stuck. */
  blockedFrames: number;
  blockedNow: boolean;
  stuck: boolean;
  /** calculateMaxBlockedSpeed this frame (units/s) and the bump speed limit. */
  maxBlockedSpeed: number;
  bumpLimit: number;
  /** setIgnoreCollisionTime: collisions are ignored until this sim frame. */
  ignoreCollisionsUntil: number;
  /** AI_MOVE_OUT_OF_THE_WAY temporary state: detour target, deadline, units moved away from. */
  moveAway: { x: number; y: number; until: number; from1: number; from2: number } | undefined;
  /** The movement goal from computePointOnPath (for needToRotate). */
  lookX: number;
  lookY: number;
  cooldown: number;
  clip: number;
  queue: QueueItem[];
  rally: Point | undefined;
  /** Carried boxes (gatherers) or remaining boxes (supply docks). */
  boxes: number;
  cells: number[];
  moving: boolean;
  lastFireFrame: number;
  /** Veterancy level whose Upgrade_Veterancy_* has been granted (Object::onVeterancyLevelChanged). */
  levelApplied: number;
  /** AutoDepositUpdate: next deposit frame, first deposit done (arms the one-time capture bonus). */
  depositAt: number;
  depositInit: boolean;
  captureBonusPaid: boolean;
  /** Slot of the last shot (FireOCLAfterWeaponCooldownUpdate watches one slot). */
  lastFireSlot: number;
  /** FireOCLAfterWeaponCooldownUpdate per module: consecutive shots and the first shot's frame. */
  oclCooldown: Array<{ valid: boolean; shots: number; start: number; ready: boolean }>;
  /** SpawnBehavior initialised (replacement queue seeded). */
  spawned: boolean;
  /** SpawnBehavior: live slaves, pending replacement engine frames, next update countdown (engine frames). */
  spawnIds: number[];
  spawnTimes: number[];
  spawnWait: number;
  spawnActive: boolean;
  spawnOneShot: number;
  spawnNext: number;
  /** SpawnBehavior InitialBurst: spawns still to leave through the producer's door. */
  spawnBurst: number;
  /** QueueProductionExitUpdate: engine frames until the next exit, and free exits left. */
  exitDelay: number;
  exitBurst: number;
  /** Object::setShroudClearingRange override (DynamicShroudClearingRangeUpdate); undefined = the template's. */
  shroudRange: number | undefined;
  /** DynamicShroudClearingRangeUpdate state: countdown and deadlines in engine frames, current range. */
  dshroud:
    | { state: 'notStarted' | 'growing' | 'sustaining' | 'shrinking' | 'done' | 'sleeping'; countdown: number; total: number; shrinkStart: number; growStart: number; sustain: number; doneAt: number; range: number; changeCountdown: number }
    | undefined;
  /** FireWeaponWhenDamagedBehavior: frame each of its weapons is ready again. */
  fwdReady: Map<string, number> | undefined;
  /** BuildAssistant sell list: construction percent running down from 99.9 (engine frame the sale started). */
  sell: { frame: number; percent: number } | undefined;
  /** Object::doTempWeaponBonus: a weapon bonus condition until an engine frame. */
  tempBonus: { flag: string; until: number } | undefined;
  /** WeaponBonusUpdate: next engine frame to pulse. */
  bonusPulseAt: number;
  /** RadarUpgrade applied: gives its owner radar (DisableProof keeps it through a brown-out); the dish extends until extendDoneAt (engine frame, 0 = done). */
  radar: { proof: boolean; extendDoneAt: number } | undefined;
  /** MobMemberSlavedUpdate: update countdown, catch-up crisis count, remembered victim, locomotor set. */
  mob: { wait: number; crisis: number; victim: number; set: 'normal' | 'wander' | 'panic' } | undefined;
  /** SpawnPointProductionExitUpdate occupiers, one per SpawnPointNN bone. */
  spawnPoints: number[];
  /** The SpawnBehavior object that made this slave (0 = none / orphaned). */
  spawner: number;
  /** DISABLED_HELD: may turn and fire but never move (spawn-point slaves). */
  held: boolean;
  /** Made by a rebuild hole (OBJECT_STATUS_RECONSTRUCTING): OneShot spawners don't spawn again. */
  rebuilt: boolean;
  /**
   * UndeadBody / BattleBusSlowDeathBehavior: 0 first life, 1 thrown in the air (first death),
   * 2 landed hulk (held); `hulkPenalty` is the engine frame an empty hulk kills itself.
   */
  secondLife: number;
  secondLifeModule: number;
  secondLifeGround: number;
  hulkPenalty: number;
  /**
   * AssaultTransportAIUpdate: the designated target, members (passengers taken on; `fresh` ones
   * boarded mid-assault and stay in), the player's attack-move goal / attack-object intent.
   */
  assault: { target: number; members: Array<{ id: number; fresh: boolean }>; freshNext: boolean; move: { x: number; y: number } | undefined; attackObject: boolean } | undefined;
  /** CleanupHazardUpdate: tracked hazard, scan countdown, in-range latch, and the Cleanup Area order. */
  cleanTarget: number;
  cleanScan: number;
  cleanInRange: boolean;
  cleanArea: { x: number; y: number; range: number } | undefined;
  /** OCLUpdate: frame of the next creation (0 = timer not started). */
  oclNext: number;
  /** Member of this assault transport's squad (0 = none); a player command frees it. */
  assaultOf: number;
  /** DeployStyleAIUpdate state and the frame the current pack/unpack finishes (0 = none). */
  deployState: 'move' | 'deploy' | 'attack' | 'undeploy' | 'align';
  deployUntil: number;
  /** RiderChangeContain: frame an emptied bike was scuttled (0 = not). */
  scuttledAt: number;
  /** HijackerUpdate: the vehicle this hijacker rides hidden inside (0 = none), and its last spot. */
  hijacking: number;
  /** OBJECT_STATUS_HIJACKED: stolen once, never again. */
  hijacked: boolean;
  /** Permanent weapon lock (LockWeaponCreate / SWITCH_WEAPON): the only slot auto-chosen, -1 = none. */
  weaponLock: number;
  /** GrantUpgradeCreate done (on completion). */
  granted: boolean;
  /** DemoTrapUpdate: the locked weapon slot (fuse mode) and scan countdown (engine frames). */
  demoSlot: number;
  demoScan: number;
  /** GenerateMinefieldBehavior state: laid yet, swapped to the upgraded mine, mines to swap. */
  mineGen: { generated: boolean; upgraded: boolean; mines: number[] };
  /** MinefieldBehavior state (mine objects). Frames are engine frames. */
  mine:
    | {
        remaining: number;
        regenerates: boolean;
        draining: boolean;
        nextCheck: number;
        ignoreDamage: boolean;
        producer: number;
        detonators: Array<{ id: number; x: number; y: number }>;
      }
    | undefined;
  dead: boolean;
  /** Current max health (MaxHealthUpgrade raises it). */
  maxHealth: number;
  /** Upgrades applied to this object (its OBJECT upgrades plus the owner's PLAYER upgrades). */
  upgrades: Set<string>;
  /** Weapon/armor set and weapon bonus conditions (e.g. PLAYER_UPGRADE). */
  weaponFlags: Set<string>;
  armorFlags: Set<string>;
  bonusFlags: Set<string>;
  /** Extra model-condition flags for the client (ModelConditionUpgrade). */
  modelFlags: Set<string>;
  idleSince?: number;
  locomotorUpgraded: boolean;
  commandSet: string | undefined;
  energyBonusActive: boolean;
  /** OverchargeBehavior active. */
  overcharged: boolean;
  /** PassengersFireUpgrade: passengers may shoot out of this container. */
  passengersFire: boolean;
  /** Clip and reload of the SECONDARY and TERTIARY slots (PRIMARY uses clip / cooldown). */
  slotClip: [number, number];
  slotCooldown: [number, number];
  /**
   * BattlePlanUpdate: status, current and desired plan (0 none, 1 bombardment, 2 hold the line,
   * 3 search & destroy), next ready frame; `planApplied` is the plan affecting the army.
   */
  plan: { status: 'idle' | 'unpacking' | 'active' | 'packing'; current: number; desired: number; readyAt: number; applied: number } | undefined;
  /** StealthDetectorUpdate enabled (InitiallyDisabled detectors start off). */
  detectorEnabled: boolean;
  /** SpyVisionUpdate state per module: active until (0 = off, MAX = forever), next self activation. */
  spy: Array<{ activeUntil: number; nextAt: number; started: boolean }>;
  /** SlavedUpdate: the master, and the drone's repair cycle/timer (engine frames) and wander offset. */
  slaver: number;
  producer: number;
  slave: { wait: number; repair: 'none' | 'ready' | 'extending' | 'welding' | 'retracting'; ox: number; oy: number };
  /** Id of the transport/garrison this object is inside (0 = none). */
  containedIn: number;
  waypoints?: Array<{ x: number; y: number }>;
  /** AIRappelState continues independently of the helicopter's current order. */
  rappel?: { source: number; target: number; speed: number };
  /** Ids of objects inside this container. */
  passengers: number[];
  nextExitFrame: number;
  lastEnterSound: number;
  lastExitSound: number;
  /** Neutral buildings revert to neutral when their garrison leaves. */
  neutralHome: boolean;
  lastDamageFrame: number;
  autoHealActive: boolean;
  /** Veterancy: experience and level (0 regular, 1 veteran, 2 elite, 3 heroic). */
  xp: number;
  level: number;
  /** Object that last damaged this one (kill credit). */
  lastAttacker: number;
  /** Damage past zero health of the killing blow (slow-death overkill modifier). */
  lastOverkill: number;
  /** OCL InvulnerableTime (ejected pilots): immune to damage until this frame. */
  invulnerableUntil: number;
  /** maskObject: a rebuilding GLA hole can't be targeted while its building is under way. */
  masked: boolean;
  unselectable: boolean;
  /** A building being rebuilt from its GLA hole (OBJECT_STATUS_RECONSTRUCTING). */
  rebuildSite: boolean;
  /** Frame it entered its container (tunnel heal timing). */
  containedFrame: number;
  /** HordeUpdate: in a horde (bonus), a true member (enough neighbours itself), next refresh. */
  inHorde: boolean;
  trueHorde: boolean;
  hordeCheckAt: number;
  /** PropagandaTowerBehavior: units currently inside, next scan (engine frames). */
  propagandaInside: number[];
  propagandaScanAt: number;
  /** attemptHealingFromSoleBenefactor: who may heal this object, until (engine frame). */
  healBenefactor: number;
  healBenefactorUntil: number;
  /** RebuildHoleBehavior state of a GLA hole. */
  rebuild: { template: string; worker: number; wait: number; site: number } | undefined;
  /** Created by a special power (bombs, gas clouds, pings): death behaviours run in the sim. */
  fromPower: boolean;
  /** Frame at which a LifetimeUpdate/HeightDie object expires (0 = never). */
  dieAt: number;
  /** TurretAI state when not attacking: idle → scan → hold → recenter → idle. */
  turretPhase: 'idle' | 'scan' | 'hold' | 'recenter';
  turretTimer: number;
  turretScanAngle: number;
  /** Weapon PRE_ATTACK: frame the wind-up finishes (0 = none pending). */
  preAttackUntil: number;
  /** FiringTracker: consecutive shots at `fireVictim`; spin level 0 off, 1 SLOW, 2 MEAN, 3 FAST. */
  fireVictim: number;
  consecutiveShots: number;
  spin: number;
  spinCoolAt: number;
  reloadIdleAt: number;
  /** PointDefenseLaserUpdate: tracked target (>0 object, <0 -projectile id), scan and reload timers. */
  pdTarget: number;
  pdScanIn: number;
  pdCooldown: number;
  pdInRange: boolean;
  /** FlammableUpdate: 0 normal, 1 aflame, 2 burned-out; smoldering once BurnedDelay passes. */
  flame: number;
  smoldering: boolean;
  flameLimit: number;
  lastFlameFrame: number;
  aflameEnd: number;
  burnedAt: number;
  flameDamageAt: number;
  spreadAt: number;
  /** PoisonedBehavior: per-tick amount, next tick, overall end, and the poisoner's DeathType. */
  poisonAmount: number;
  poisonAt: number;
  poisonEnd: number;
  poisonDeath: string;
  /** CountermeasuresBehavior: flares left, pending reaction volley, next volley, reload, live flare ids. */
  cmAvailable: number;
  cmReactionAt: number;
  cmNextVolleyAt: number;
  cmReloadAt: number;
  cmFlares: number[];
  /** Stunned by a shockwave: ballistic flight and tumble (per engine frame) until at rest. */
  /** PhysicsBehavior flight after a shock or throw; `stunned` (shockwaves) dies landing upside down. */
  treeTopple?: { dirX: number; dirY: number; angle: number; velocity: number; acceleration: number; down: boolean; yaw: number; yawDelta: number; yawSteps: number };
  tumble: { vx: number; vy: number; vz: number; pitch: number; roll: number; pr: number; rr: number; yr: number; stunned?: boolean } | undefined;
  /** Consecutive shots at the current target (PreAttackType = PER_ATTACK). */
  shotsAtTarget: number;
  shotTarget: number;
  /** ScatterTarget pattern points not used yet this clip. */
  scatterUnused: number[];
  /** Ground forward speed (units/s), ramped by Acceleration/Braking. */
  speed: number;
  /** Wheeled locomotor reverse/three-point-turn state. */
  groundReverse?: boolean;
  /** Aircraft velocity (units/s) — Locomotor/PhysicsBehavior motion for AIR locomotors. */
  vx: number;
  vy: number;
  vz: number;
  /** Where an idle aircraft hovers or (WINGS) circles. */
  holdX: number;
  holdY: number;
  /** JetAIUpdate state for airfield aircraft. */
  jet: JetState | undefined;
  /** The current flight leg (its start and goal), for Path::computeFlightDistToGoal. */
  flight: { sx: number; sy: number; gx: number; gy: number } | undefined;
  airAttackApproach: Point | undefined;
  /** Locomotor IS_BRAKING (HOVER sliding exactly into an explicit goal). */
  flightBraking: boolean;
  /** ParkingPlaceBehavior: occupant of each parking space, and each runway's user (0 = free). */
  parkingSpaces: number[];
  runways: number[];
  /** ParkingPlaceBehavior RunwayInfo m_nextInLineForTakeoff / m_wasInLine, per runway. */
  runwayNext: number[];
  runwayInLine: boolean[];
  /** ProductionUpdate DoorInfo per hangar door (engine frames it started opening / waiting open / closing). */
  doors: Array<{ opened: number; waitOpen: number; closed: number }>;
  /** Single-occupancy dock (supply pad): the gatherer currently using it, 0 = free. */
  dockedBy: number;
  /** DockUpdate model conditions on dock and docker: 0 none, 1 DOCKING_BEGINNING, 2 DOCKING_ACTIVE, 3 DOCKING_ENDING. */
  dockState: number;
  /** Frame the object was created. */
  bornFrame: number;
  /** Next frame each FireWeaponUpdate module fires. */
  nextPeriodicFire: number[];
  periodicClips: number[];
  healBurstDone: boolean;
  /** Stealth: allowed (innate or StealthUpgrade), currently hidden, frames until hidden. */
  stealthEnabled: boolean;
  stealthGrantedByPower?: boolean;
  autoAcquireAfter?: number;
  formation?: { id: number; x: number; y: number };
  detectorNext?: number[];
  stealthed: boolean;
  stealthDelay: number;
  /** Revealed to enemies by a detector until this frame. */
  detectedUntil: number;
  /** Hacked (DISABLED_HACKED) until this frame: no production, power, weapons or movement. */
  disabledUntil: number;
  subdualDamage?: number;
  subdualHealAt?: number;
  faerieFireUntil?: number;
  unmanned?: boolean;
  /**
   * SpectreGunshipUpdate: status, the power's centre, the player-movable reticle, the strafing
   * aim point, orbit end (engine frame), howitzer follow counter and next gattling shot.
   */
  spectre:
    | {
        status: 'inserting' | 'orbiting' | 'departing';
        cx: number; cy: number; rx: number; ry: number; gx: number; gy: number; sx: number; sy: number;
        escape: number; counter: number; gatNext: number; exitX: number; exitY: number;
      }
    | undefined;
  /** NeutronMissileUpdate flight state (velocity/heading per engine frame, goal points). */
  neutron:
    | {
        vx: number; vy: number; vz: number; dx: number; dy: number; dz: number; noTurnLeft: number;
        tx: number; ty: number; tz: number; ix: number; iy: number; iz: number; reached: boolean;
        launch: number; h0: number; exhaust: string | undefined;
      }
    | undefined;
  /** MissileLauncherBuildingUpdate door state, its timeout (engine frame) and the state after it. */
  siloState: 'closed' | 'opening' | 'open' | 'waiting' | 'closing';
  siloTimeout: number;
  siloAnimationFrames: number;
  parkingHealIds: number[];
  parkingHealAt: number;
  siloNext: 'closed' | 'opening' | 'open' | 'waiting' | 'closing';
  /** A dropped bomb's fall: vertical speed (per engine frame) and its SmartBomb target. */
  bomb: { vz: number; tx: number; ty: number } | undefined;
  /** ParachuteContain ride: the chute object, whether it opened, where it started, vertical speed and the landing spot. */
  para: { chute: number; open: boolean; startZ: number; vz: number; lx: number; ly: number } | undefined;
  /** DISABLED_EMP (EMP pulse, leaflets) until this frame — the client shows the EMP sparks. */
  empUntil: number;
  /** Sticky bomb: the object it clings to, and its offset from that object's centre. */
  stuckTo: number;
  stuckDx: number;
  stuckDy: number;
  /** Charges/bombs this unit has planted (SpecialAbilityUpdate special objects). */
  specialObjects: number[];
  /** Bomb truck disguise: the vehicle template it looks like and whose colours it wears. */
  disguise: string | undefined;
  disguiseOwner: number;
  /** RailroadBehavior: train car state (locomotive or carriage). */
  rail: RailState | undefined;
}

/** RailroadBehavior::PullInfo: where a car's puller is on the track and how fast it goes. */
export interface RailPullInfo {
  /** 1 = forward, -1 = backward (PingPong waypoints flip it). */
  direction: number;
  /** Track units per engine frame. */
  speed: number;
  trackDistance: number;
  /** towHitchPosition: the track point at `trackDistance` (the rear of the car this info describes). */
  hitch: { x: number; y: number; z: number };
  mostRecentSpecialPoint: number;
}

/** TrackPoint: a waypoint of a train track, measured along the track from its anchor. */
export interface RailTrackPoint {
  x: number;
  y: number;
  z: number;
  distanceFromPrev: number;
  distanceFromFirst: number;
  /** Id of the waypoint this segment leaves from (the anchor for the first two points). */
  handle: number;
  isTunnelOrBridge: boolean;
  isStation: boolean;
  isDisembark: boolean;
  isPingPong: boolean;
}

/** TrainTrack: built once by the locomotive and shared by every car it hitches. */
export interface RailTrack {
  points: RailTrackPoint[];
  looping: boolean;
  length: number;
}

/** RailroadBehavior per-object state (a locomotive or a carriage). */
export interface RailState {
  track: RailTrack | undefined;
  /** m_trailerID: the car this one pulls (0 = none, the caboose). */
  trailer: number;
  /** conductorPullInfo: the lead car's own drive; for pulled cars a copy of the puller's info. */
  conductor: RailPullInfo;
  /** m_pullInfo: this car's position on the track, handed to its trailer. */
  pull: RailPullInfo;
  /** m_currentPointHandle: the segment the locomotive last sniffed for stations. */
  currentPointHandle: number;
  /** Segment a carriage last clattered over (clickety-clack once per joint). */
  clackHandle: number;
  waitTimer: number;
  carriagesCreated: boolean;
  everHitched: boolean;
  trackLoaded: boolean;
  waitingInWings: boolean;
  endOfLine: boolean;
  isLocomotive: boolean;
  isLead: boolean;
  /** m_wantsToBeLeadCarraige: engine frames without being pulled; past 2 the car leads itself. */
  wantsToBeLead: number;
  disembark: boolean;
  inTunnel: boolean;
  /** Script hold at a station (never set in multiplayer). */
  held: boolean;
  state: 'APPLY_BRAKES' | 'WAIT_AT_STATION' | 'ACCELERATE' | 'COAST';
}

/** RailroadBehavior FRAMES_UNPULLED_LONG_ENOUGH_TO_UNHITCH. */
const FRAMES_UNPULLED_LONG_ENOUGH_TO_UNHITCH = 2;
/** GameData PartitionCellSize: the collision grid covers the playable area in cells this big. */
const PARTITION_CELL_SIZE = 40;
/** RailroadBehavior 0xfacade: no track point / special point yet. */
const RAIL_NO_HANDLE = 0xfacade;

/** RailroadBehavior::RailroadBehavior: a fresh car (locomotives start accelerating, carriages coast). */
function newRailState(isLocomotive: boolean): RailState {
  const pull = (): RailPullInfo => ({ direction: 1, speed: 0, trackDistance: 0, hitch: { x: 0, y: 0, z: 0 }, mostRecentSpecialPoint: RAIL_NO_HANDLE });
  return {
    track: undefined,
    trailer: 0,
    conductor: pull(),
    pull: pull(),
    currentPointHandle: RAIL_NO_HANDLE,
    clackHandle: RAIL_NO_HANDLE,
    waitTimer: 0,
    carriagesCreated: false,
    everHitched: false,
    trackLoaded: false,
    waitingInWings: true,
    endOfLine: false,
    isLocomotive,
    isLead: isLocomotive,
    wantsToBeLead: 0,
    disembark: false,
    inTunnel: false,
    held: false,
    state: isLocomotive ? 'ACCELERATE' : 'COAST',
  };
}

/** A copy of a pull info (the engine copies the struct by value). */
function copyPullInfo(p: RailPullInfo): RailPullInfo {
  return { direction: p.direction, speed: p.speed, trackDistance: p.trackDistance, hitch: { x: p.hitch.x, y: p.hitch.y, z: p.hitch.z }, mostRecentSpecialPoint: p.mostRecentSpecialPoint };
}

/** JetAIUpdate states (parked and taxiing on the ground, runway, airborne, returning). */
/** A flight or taxi path node; `z` is the precise height (PRECISE_Z_POS) when flying it. */
export interface FlightNode {
  x: number;
  y: number;
  z?: number;
}

/** JetAIUpdate states driven by the taxi locomotor. */
const GROUND_JET_PHASES: ReadonlySet<string> = new Set(['hangar', 'orient', 'reload', 'parked', 'awaitTakeoff', 'taxiOut', 'pause', 'taxiIn']);

export interface JetState {
  /** The producer airfield (ParkingPlaceBehavior) it belongs to. */
  airfield: number;
  /** Reserved parking space, -1 for none (helipad aircraft, or given up when airborne). */
  space: number;
  /**
   * JetAIStateMachine / HeliAIStateMachine state: hangar TAXI_FROM_HANGAR, orient
   * ORIENT_FOR_PARKING_PLACE, reload RELOAD_AMMO, parked (idle on the ground), awaitTakeoff
   * TAKING_OFF_AWAIT_CLEARANCE, taxiOut TAXI_TO_TAKEOFF, pause PAUSE_BEFORE_TAKEOFF, takeoff
   * TAKING_OFF, air (the normal AI states), returning RETURNING_FOR_LANDING, awaitLanding
   * LANDING_AWAIT_CLEARANCE, landing LANDING, taxiIn TAXI_FROM_LANDING, deadAirfield
   * RETURN_TO_DEAD_AIRFIELD / CIRCLING_DEAD_AIRFIELD.
   */
  phase: 'hangar' | 'orient' | 'reload' | 'parked' | 'awaitTakeoff' | 'taxiOut' | 'pause' | 'takeoff' | 'air' | 'returning' | 'awaitLanding' | 'landing' | 'taxiIn' | 'deadAirfield';
  /** Taxi waypoints, or the flight path (first node = where it started). */
  path: FlightNode[];
  /** Path::computeFlightDistToGoal m_cpopRecentStart. */
  pathIndex: number;
  /** Pause end (engine frame) / reload frames left. */
  timer: number;
  /** JetOrHeliReloadAmmoState m_reloadTime (sim frames). */
  reloadFrames: number;
  /** The order pending when the reload began (a newer one interrupts it). */
  reloadOrder: Order | undefined;
  /** A guard stint survives returning to the airfield for ammunition. */
  guardOrder?: GuardOrder;
  /** Frames spent idle in the air (ReturnToBaseIdleTime). */
  idleFrames: number;
  /** The last airborne order was an attack (returns home when its victim dies). */
  attacked: boolean;
  victim: number;
  /** Last frame the jet was attacking (attack locomotor / sneaky offset persistence). */
  lastAttackFrame: number;
  /** ALLOW_AIR_LOCO: flight allowed (false while parked or taxiing on the SET_TAXIING locomotor). */
  air: boolean;
  /** MODELCONDITION_JETAFTERBURNER (friend_enableAfterburners). */
  afterburner: boolean;
  /** JetPauseBeforeTakeoffState m_resetTimer / m_waitedForTaxiID / m_whenTransfer. */
  pauseStarted: boolean;
  waitedFor: number;
  transferAt: number;
  /** JetTakeoffOrLandingState m_landingSoundPlayed. */
  landingSound: boolean;
  /** JetAIUpdate m_enginesOn: the drawable's ambient (engine) sound plays. */
  enginesOn: boolean;
  /** CIRCLING_DEAD_AIRFIELD (vs. still flying back) and its airfield search countdown. */
  circling: boolean;
  checkAirfield: number;
  /** m_producerLocation: where its airfield stood. */
  homeX: number;
  homeY: number;
  /** m_landingPosForHelipadStuff. */
  padX: number;
  padY: number;
}

/** ParkingPlaceBehavior::PPInfo for one space (world positions; `end`/`approach` with height). */
interface AirfieldLayout {
  parking: Point;
  angle: number;
  hangar: Point;
  hangarAngle: number;
  prep: Point;
  start: Point;
  end: { x: number; y: number; z: number };
  approach: { x: number; y: number; z: number };
  runway: number;
  takeoffDist: number;
}

/** An AIR locomotor's constants in engine units: per 30 Hz frame (speeds, turn) and frame² (accelerations). */
interface AirParams {
  speed: number;
  speedDamaged: number;
  turn: number;
  turnDamaged: number;
  accel: number;
  accelDamaged: number;
  braking: number;
  lift: number;
  liftDamaged: number;
  minSpeed: number;
  preferredHeight: number;
  damping: number;
  speedLimitZ: number;
  circlingRadius: number;
  friction2D: boolean;
  extraFriction: number;
  slideFactor: number;
  closeEnough: number;
  wings: boolean;
}

/** A locomotor goal: position (z for PRECISE_Z_POS), on-path distance to it, desired speed (units/s). */
interface AirGoal {
  x: number;
  y: number;
  z: number;
  onPath: number;
  speed: number;
}

/** Locomotor instance overrides: ULTRA_ACCURATE, PRECISE_Z_POS, setMaxLift / setMaxSpeed (per second / second²). */
interface AirOptions {
  ultra?: boolean;
  preciseZ?: boolean;
  maxLift?: number;
  maxSpeed?: number;
}

export type SimEvent =
  | { t: 'fire'; id: number; weapon: WeaponTemplate; slot: 'PRIMARY' | 'SECONDARY' | 'TERTIARY'; tx: number; ty: number; tz: number; target: number }
  | { t: 'impact'; weapon: WeaponTemplate; x: number; y: number; z: number; atSource?: boolean }
  | { t: 'fx'; fx: string; x: number; y: number; z: number; owner?: number }
  | { t: 'assist'; from: number; helper: number; target: number }
  | { t: 'ejected'; id: number; x: number; y: number; z: number; owner: number; template: ThingTemplate }
  | { t: 'crate'; id: number; by: number; x: number; y: number; z: number; money: boolean }
  | { t: 'projectileDeath'; template: ThingTemplate; x: number; y: number; z: number; deathType: string }
  | {
      t: 'death';
      id: number;
      template: ThingTemplate;
      x: number;
      y: number;
      z: number;
      angle: number;
      owner: number;
      deathType: string;
      simOcl: boolean;
      /** Chosen SlowDeathBehavior (index into template.slowDeaths) and its timings in engine frames. */
      slow?: { index: number; sink: number; midpoint: number; destruction: number; picks: Record<string, { fx: number; ocl: number }> };
      /** StructureToppleUpdate: fall direction (unit vector) and the delay before it tips (engine frames). */
      topple?: { dirX: number; dirY: number; delay: number };
      treePose?: GameObject['treeTopple'];
      /** Velocity at death (units/s), for aircraft crash arcs. */
      vx: number;
      vy: number;
      vz: number;
    }
  /**
   * RadiusDecalTemplate target marker (DeliveryDecal): shown at a point for `frames` sim frames,
   * or while `whileId` lives (neutron missile) / keeps attacking (Scud Storm silo).
   */
  | { t: 'decal'; owner: number; x: number; y: number; radius: number; decal: RuleBlock; frames: number; whileId?: number; whileAttacking?: boolean }
  | { t: 'built'; id: number }
  | { t: 'produced'; id: number }
  | { t: 'upgraded'; id: number; upgrade: string }
  | { t: 'promoted'; id: number; level: number }
  | { t: 'rankup'; slot: number; rank: number }
  | { t: 'science'; slot: number; science: string }
  | { t: 'power'; slot: number; power: string; x: number; y: number; source: { x: number; y: number; z: number } }
  | { t: 'flyby'; template: string; owner: number; x0: number; y0: number; x1: number; y1: number; frames: number; count: number }
  | { t: 'beam'; x: number; y: number; radius: number }
  | { t: 'notice'; slot: number; text: string }
  | { t: 'ability'; id: number; target: number; power: string; kind: string; frames: number }
  | { t: 'captured'; id: number; from: number; to: number }
  | { t: 'cash'; x: number; y: number; amount: number }
  /** A one-shot audio event at a position (HijackDriver, ...). */
  | { t: 'sound'; event: string; x: number; y: number; z: number; owner?: number }
  /** JetAIUpdate sounds: Afterburner on/off, MiscAudio AircraftWheelScreech on touchdown, VoiceLowFuel. */
  | { t: 'jetSound'; id: number; sound: 'afterburner' | 'afterburnerOff' | 'wheelScreech' | 'lowFuel'; x: number; y: number; z: number }
  /** An ObjectCreationList's client side (debris) run from a living object. */
  | { t: 'ocl'; id: number; ocl: string }
  | { t: 'disguise'; id: number }
  | { t: 'carBomb'; id: number; fx: string | undefined }
  | { t: 'defeat'; slot: number };

interface Impact {
  frame: number;
  weapon: WeaponTemplate;
  target: number;
  x: number;
  y: number;
  z: number;
  owner: number;
  shooter: number;
  damage: number;
}

/**
 * The deterministic game simulation. Every client runs an identical instance and feeds it
 * the same commands per frame (lockstep). Nothing here may read wall-clock time, use
 * Math.random, or depend on floating-point transcendental functions.
 */
export class Game {
  readonly map: GameMap;
  readonly templates: TemplateStore;
  readonly grid: PathGrid;
  readonly players: Player[];
  readonly objects: GameObject[] = [];
  readonly rng: Rng;
  frame = 0;
  winner: number | undefined;
  readonly powers: Powers;
  /** Events produced by the last step, for presentation only (never fed back into the sim). */
  events: SimEvent[] = [];
  private readonly byId = new Map<number, GameObject>();
  private nextId = 1;
  private nextFormationId = 1;
  private impacts: Impact[] = [];
  /** Projectile objects in flight (DumbProjectileBehavior / MissileAIUpdate). */
  readonly projectiles: Projectile[] = [];
  /** Slow-death phases (MIDPOINT/FINAL weapons and logic OCLs) waiting to go off. */
  private deathPhases: Array<{ frame: number; owner: number; x: number; y: number; id: number; angle: number; level: number; weapon: string | undefined; ocl: string | undefined; template: ThingTemplate; eject?: string }> = [];
  /** Countermeasure flares in flight (id → drifting position, expiry engine frame). */
  /** Detonated nukes whose staged blasts are still going off (NeutronMissileSlowDeathBehavior). */
  private nukes: Array<{
    x: number; y: number; z: number; owner: number; start: number; blastDone: boolean[]; scorchDone: boolean[];
    oclAt: number; ocl: string | undefined; template: ThingTemplate;
  }> = [];
  readonly flares = new Map<number, { id: number; owner: number; x: number; y: number; z: number; vx: number; vy: number; dieAt: number }>();
  /** WeaponTemplate::m_historicDamage: recent hit points per weapon template. */
  private readonly historicDamage = new Map<string, Array<{ frame: number; x: number; y: number }>>();
  private nextProjectileId = 1;
  /** StructureToppleUpdate processes of structures that are falling over. */
  private readonly topples: Array<{
    x: number;
    y: number;
    facing: number;
    angle: number;
    owner: number;
    shooter: number;
    major: number;
    minor: number;
    height: number;
    startAt: number;
    integrity: number;
    decay: number;
    weapon: WeaponTemplate | undefined;
    velocity: number;
    accumulated: number;
    lastCrushed: number;
  }> = [];

  constructor(map: GameMap, templates: TemplateStore, setups: PlayerSetup[], seed: number) {
    this.map = map;
    this.templates = templates;
    this.grid = new PathGrid(map);
    this.rng = new Rng(seed);
    this.powers = new Powers(this);
    this.players = setups.map((s) => ({
      slot: s.slot,
      name: s.name,
      faction: s.faction,
      side: templates.rules.get('PlayerTemplate', s.faction)?.get('Side') ?? '',
      color: s.color,
      money: s.money ?? STARTING_MONEY,
      team: s.team ?? 0,
      start: s.start ?? s.slot + 1,
      energyProduced: 0,
      powerSabotagedUntil: 0,
      energyConsumed: 0,
      defeated: false,
      tunnel: [],
      upgrades: new Set<string>(),
      researching: new Set<string>(),
      skill: 0,
      rank: 0,
      sciencePoints: 0,
      sciences: new Set<string>(),
    }));
    for (const p of this.players) {
      const intrinsic = templates.rules.get('PlayerTemplate', p.faction)?.get('IntrinsicSciences');
      for (const sci of (intrinsic ?? '').trim().split(/\s+/).filter(Boolean)) {
        p.sciences.add(sci);
      }
      this.updateRank(p);
    }
    this.placeMapObjects();
    for (const p of this.players) {
      this.placeStartingForces(p);
    }
    this.updateEnergy();
  }

  private readonly projectileTargets = new WeakMap<Projectile, GameObject>();

  /** Flight objects share normal targeting, but are stepped only by projectile physics. */
  private projectileTarget(p: Projectile): GameObject {
    let o = this.projectileTargets.get(p);
    if (!o) {
      o = this.createObject(p.template, p.owner, p.x, p.y, 0, 1, -p.id);
      this.projectileTargets.set(p, o);
    }
    o.x = p.x; o.y = p.y; o.z = p.z;
    o.angle = datan2(p.fy, p.fx);
    o.health = p.health; o.dead = p.health <= 0;
    return o;
  }

  get(id: number): GameObject | undefined {
    if (id < 0) {
      const p = this.projectiles.find((p) => p.id === -id && p.health > 0);
      return p ? this.projectileTarget(p) : undefined;
    }
    const o = this.byId.get(id);
    return o && !o.dead ? o : undefined;
  }

  // ---------------------------------------------------------------------------------------
  // Setup
  // ---------------------------------------------------------------------------------------

  private placeMapObjects(): void {
    for (const p of this.map.objects) {
      const t = this.templates.thing(p.name);
      // Civilian cars a Terrorist can turn into car bombs are simulated (neutral) too.
      const carBombable = t !== undefined && t.kindOf.has('VEHICLE') && t.weaponSets.some((s) => s.conditions.includes('CARBOMB'));
      // Train cars (RailroadBehavior) run in the sim: locomotives drive, parked carriages get hitched.
      if (!t || (!(t.isStructure || t.supplyBoxes > 0) && !carBombable && !t.railroad && !t.flammable && !t.treeTopple)) {
        continue;
      }
      const obj = this.spawn(t, -1, p.x, p.y, p.angle, 1);
      obj.boxes = t.supplyBoxes;
    }
  }

  private placeStartingForces(player: Player): void {
    const start = this.map.objects.find((o) => o.props.waypointName === `Player_${player.start}_Start`);
    const pt = this.templates.rules.get('PlayerTemplate', player.faction);
    if (!start || !pt) {
      return;
    }
    const toCenter = datan2(this.map.playableHeight / 2 - start.y, this.map.playableWidth / 2 - start.x);
    const building = this.templates.thing(pt.get('StartingBuilding') ?? '');
    if (building) {
      this.spawn(building, player.slot, start.x, start.y, 0, 1);
    }
    for (let i = 0; i < 4; i++) {
      const unit = this.templates.thing(pt.get(`StartingUnit${i}`) ?? '');
      if (unit) {
        const r = 90 + i * 20;
        const a = toCenter + i * 0.35;
        this.spawn(unit, player.slot, start.x + dcos(a) * r, start.y + dsin(a) * r, toCenter, 1);
      }
    }
  }

  /** Initialize state without spawning modules or registering a world object. */
  private createObject(t: ThingTemplate, owner: number, x: number, y: number, angle: number, built: number, id: number): GameObject {
    const obj: GameObject = {
      id,
      template: t,
      owner,
      x,
      y,
      z: 0,
      angle,
      turretAngle: 0,
      turretPitch: t.turretElevation.natural,
      health: built >= 1 ? t.maxHealth : Math.max(1, t.maxHealth * 0.01),
      built,
      order: { kind: 'idle' },
      path: [],
      pathGoal: undefined,
      repathAt: 0,
      pathStart: undefined,
      pathFrame: -100,
      goalPos: undefined,
      blockedFrames: 0,
      blockedNow: false,
      stuck: false,
      maxBlockedSpeed: Infinity,
      bumpLimit: Infinity,
      ignoreCollisionsUntil: 0,
      moveAway: undefined,
      lookX: x,
      lookY: y,
      cooldown: 0,
      clip: t.primary?.clipSize ?? 0,
      slotClip: [t.weaponSets.find((w) => !w.conditions.length)?.secondary?.clipSize ?? 0, t.weaponSets.find((w) => !w.conditions.length)?.tertiary?.clipSize ?? 0],
      slotCooldown: [0, 0],
      passengersFire: false,
      queue: [],
      rally: undefined,
      boxes: 0,
      cells: [],
      moving: false,
      lastFireFrame: -1000,
      lastFireSlot: -1,
      levelApplied: 0,
      depositAt: this.frame + (t.autoDeposit?.frames ?? 0),
      depositInit: false,
      captureBonusPaid: false,
      oclCooldown: [],
      spawned: false,
      spawnIds: [],
      spawnTimes: [],
      spawnWait: 0,
      spawnActive: true,
      spawnOneShot: -1,
      spawnNext: 0,
      spawnBurst: t.spawn?.initialBurst ?? 0,
      exitDelay: 0,
      radar: undefined,
      tempBonus: undefined,
      sell: undefined,
      fwdReady: undefined,
      bonusPulseAt: 0,
      shroudRange: undefined,
      dshroud: t.dynamicShroud ? this.startDynamicShroud(t.dynamicShroud) : undefined,
      exitBurst: t.exitQueue?.burst ?? 0,
      mob: t.mobMember ? { wait: Math.floor(this.rng.next() * 21), crisis: 0, victim: 0, set: 'normal' } : undefined,
      spawnPoints: [],
      spawner: 0,
      held: false,
      rebuilt: false,
      demoSlot: t.demoTrap ? (t.demoTrap.defaultProximity ? t.demoTrap.proximitySlot : t.demoTrap.manualSlot) : 0,
      demoScan: 0,
      weaponLock: t.lockWeapon ?? -1,
      granted: false,
      assault: t.assaultTransport ? { target: 0, members: [], freshNext: false, move: undefined, attackObject: false } : undefined,
      assaultOf: 0,
      oclNext: 0,
      empUntil: 0,
      para: undefined,
      bomb: undefined,
      spectre: undefined,
      neutron: undefined,
      siloState: 'closed',
      siloTimeout: 0,
      siloAnimationFrames: 0,
      parkingHealIds: [],
      parkingHealAt: 0,
      siloNext: 'closed',
      cleanTarget: 0,
      cleanScan: 0,
      cleanInRange: false,
      cleanArea: undefined,
      deployState: 'move',
      deployUntil: 0,
      scuttledAt: 0,
      secondLife: 0,
      secondLifeModule: -1,
      secondLifeGround: 0,
      hulkPenalty: 0,
      hijacking: 0,
      hijacked: false,
      mineGen: { generated: false, upgraded: false, mines: [] },
      mine: t.minefield
        ? { remaining: t.minefield.virtualMines, regenerates: t.minefield.regenerates, draining: false, nextCheck: 0, ignoreDamage: false, producer: 0, detonators: [] }
        : undefined,
      dead: false,
      maxHealth: t.maxHealth,
      upgrades: new Set(),
      weaponFlags: new Set(),
      armorFlags: new Set(),
      bonusFlags: new Set(),
      modelFlags: new Set(),
      locomotorUpgraded: false,
      commandSet: t.commandSet,
      energyBonusActive: false,
      overcharged: false,
      plan: t.battlePlan ? { status: 'idle', current: 0, desired: 0, readyAt: 0, applied: 0 } : undefined,
      detectorEnabled: !t.detectorInitiallyDisabled,
      spy: t.spyVision.map(() => ({ activeUntil: 0, nextAt: 0, started: false })),
      slaver: 0,
      producer: 0,
      slave: { wait: 0, repair: 'none', ox: 0, oy: 0 },
      containedIn: 0,
      passengers: [],
      nextExitFrame: 0,
      lastEnterSound: -1,
      lastExitSound: -1,
      neutralHome: owner < 0,
      lastDamageFrame: -1000,
      autoHealActive: false,
      xp: 0,
      level: 0,
      lastAttacker: 0,
      fromPower: false,
      dieAt: 0,
      bornFrame: this.frame,
      preAttackUntil: 0,
      fireVictim: 0,
      consecutiveShots: 0,
      spin: 0,
      spinCoolAt: 0,
      reloadIdleAt: 0,
      pdTarget: 0,
      pdScanIn: 0,
      pdCooldown: 0,
      pdInRange: false,
      flame: 0,
      smoldering: false,
      flameLimit: t.flammable?.limit ?? 0,
      lastFlameFrame: 0,
      aflameEnd: 0,
      burnedAt: 0,
      flameDamageAt: 0,
      spreadAt: 0,
      poisonAmount: 0,
      poisonAt: 0,
      poisonEnd: 0,
      poisonDeath: 'NORMAL',
      cmAvailable: t.countermeasures ? t.countermeasures.volleys * t.countermeasures.volleySize : 0,
      cmReactionAt: 0,
      cmNextVolleyAt: 0,
      cmReloadAt: 0,
      cmFlares: [],
      tumble: undefined,
      lastOverkill: 0,
      invulnerableUntil: 0,
      masked: false,
      unselectable: false,
      rebuildSite: false,
      containedFrame: 0,
      inHorde: false,
      trueHorde: false,
      hordeCheckAt: 0,
      propagandaInside: [],
      propagandaScanAt: 0,
      healBenefactor: 0,
      healBenefactorUntil: 0,
      rebuild: undefined,
      shotsAtTarget: 0,
      shotTarget: 0,
      scatterUnused: [],
      speed: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      holdX: x,
      holdY: y,
      jet: undefined,
      flight: undefined,
      airAttackApproach: undefined,
      flightBraking: false,
      parkingSpaces: t.parking ? new Array<number>(t.parking.rows * t.parking.cols).fill(0) : [],
      runways: t.parking ? new Array<number>(t.parking.cols).fill(0) : [],
      runwayNext: t.parking ? new Array<number>(t.parking.cols).fill(0) : [],
      runwayInLine: t.parking ? new Array<boolean>(t.parking.cols).fill(false) : [],
      doors: t.parking ? Array.from({ length: t.parking.doors }, () => ({ opened: 0, waitOpen: 0, closed: 0 })) : [],
      dockedBy: 0,
      dockState: 0,
      turretPhase: 'idle',
      turretTimer: 0,
      turretScanAngle: 0,
      nextPeriodicFire: t.periodicWeapons.map((p) => this.frame + p.initialDelayFrames),
      periodicClips: t.periodicWeapons.map((p) => p.weapon.clipSize),
      healBurstDone: false,
      stealthEnabled: t.stealth?.innate ?? false,
      stealthed: !!t.stealth?.innate && !t.stealth.rider && t.stealth.delayFrames === 0 && built >= 1,
      stealthDelay: t.stealth?.delayFrames ?? 0,
      detectedUntil: 0,
      disabledUntil: 0,
      stuckTo: 0,
      stuckDx: 0,
      stuckDy: 0,
      specialObjects: [],
      disguise: undefined,
      disguiseOwner: -1,
      rail: t.railroad ? newRailState(t.railroad.isLocomotive) : undefined,
    };
    return obj;
  }

  /** Creates an object; structures claim their footprint on the path grid. */
  spawn(t: ThingTemplate, owner: number, x: number, y: number, angle: number, built: number): GameObject {
    const obj = this.createObject(t, owner, x, y, angle, built, this.nextId++);
    obj.z = this.groundZ(obj);
    if (t.isStructure) {
      obj.cells = this.grid.footprintCells(x, y, dcos(angle), dsin(angle), t.geometry.box, t.geometry.major, t.geometry.minor);
      this.grid.occupy(obj.cells, 1);
    }
    this.objects.push(obj);
    this.byId.set(obj.id, obj);
    // Objects inherit the owner's completed player upgrades.
    const player = this.players[owner];
    if (player) {
      for (const u of player.upgrades) {
        this.applyUpgrade(obj, u);
      }
    }
    // VeterancyGainCreate: setMinVeterancyLevel (never lowers a rank) for trainable objects.
    if (player && t.trainable) {
      for (const g of t.veterancyGain) {
        if (g.level > obj.level && (!g.science || player.sciences.has(g.science))) {
          obj.level = g.level;
          obj.xp = Math.max(obj.xp, t.experienceRequired[g.level] ?? 0);
        }
      }
    }
    // Transports that come loaded (Troop Crawler: 8 Red Guards).
    const payload = t.container?.initialPayload;
    const payloadTemplate = payload && owner >= 0 && built >= 1 ? this.templates.thing(payload.template) : undefined;
    if (payload && payloadTemplate) {
      for (let i = 0; i < payload.count; i++) {
        const p = this.spawn(payloadTemplate, owner, x, y, angle, 1);
        p.containedIn = obj.id;
        obj.passengers.push(p.id);
        this.onContaining(obj, p, true);
      }
    }
    // Player::onUnitCreated: new members join the active battle plan.
    if (owner >= 0 && this.objects.some((c) => c.plan?.applied && c.owner === owner)) this.refreshBattlePlanFlags(owner);
    return obj;
  }

  private groundZ(obj: GameObject): number {
    const ground = terrainHeight(this.map, obj.x, obj.y);
    const loco = this.locomotorOf(obj);
    if (loco?.air) return ground + (loco.preferredHeight || AIR_DEFAULT_HEIGHT);
    return loco?.hovers ? ground + loco.preferredHeight : ground;
  }

  // ---------------------------------------------------------------------------------------
  // Frame
  // ---------------------------------------------------------------------------------------

  /** Advances one simulation frame, applying the given commands first. */
  step(commands: Array<{ slot: number; cmd: Command }>): void {
    this.events = [];
    for (const { slot, cmd } of commands) {
      this.apply(slot, cmd);
    }
    this.updateEnergy();
    this.markUnitsInPathfinder();
    this.unitCollisions();
    const count = this.objects.length;
    for (let i = 0; i < count; i++) {
      const obj = this.objects[i]!;
      if (!obj.dead) {
        this.updateObject(obj);
      }
    }
    this.processImpacts();
    this.updateProjectiles();
    this.updateDeathPhases();
    this.updateCrates();
    this.updateStealth();
    this.powers.update();
    this.updateScenery();
    this.updateCrushing();
    this.updateMines();
    this.updateNukes();
    this.updateTopples();
    this.removeDead();
    if (this.frame % SIM_HZ === 0) {
      this.checkVictory();
    }
    this.frame++;
  }

  /** State hash for desync detection. */
  hash(): number {
    let h = hashMix(0x811c9dc5, this.frame);
    h = hashMix(h, this.nextFormationId);
    for (const p of this.players) {
      h = hashMix(h, p.money);
      h = hashMix(h, p.skill);
      h = hashMix(h, p.sciences.size);
    }
    for (const o of this.objects) {
      h = hashMix(h, o.id);
      h = hashMix(h, o.x);
      h = hashMix(h, o.y);
      h = hashMix(h, o.health);
      h = hashMix(h, o.built * 1000);
      h = hashMix(h, o.maxHealth);
      h = hashMix(h, o.containedIn);
      h = hashMix(h, o.stealthed ? 1 : 0);
      h = hashMix(h, o.stealthGrantedByPower ? 1 : 0);
      h = hashMix(h, o.autoAcquireAfter ?? 0);
      h = hashMix(h, o.parkingHealAt);
      h = hashMix(h, o.airAttackApproach ? 1 : 0);
      h = hashMix(h, o.airAttackApproach?.x ?? 0);
      h = hashMix(h, o.airAttackApproach?.y ?? 0);
      for (const id of o.parkingHealIds) h = hashMix(h, id);
      h = hashMix(h, o.formation?.id ?? 0);
      h = hashMix(h, o.formation?.x ?? 0);
      h = hashMix(h, o.formation?.y ?? 0);
      h = hashMix(h, o.order.kind === 'move' ? o.order.speedCap ?? 0 : 0);
      h = hashMix(h, o.owner + 2);
      h = hashMix(h, o.disabledUntil);
      h = hashMix(h, o.flame);
      h = hashMix(h, o.aflameEnd);
      h = hashMix(h, o.smoldering ? 1 : 0);
      h = hashMix(h, o.groundReverse ? 1 : 0);
      if (o.treeTopple) {
        h = hashMix(h, o.treeTopple.angle * 1000000);
        h = hashMix(h, o.treeTopple.velocity * 1000000);
        h = hashMix(h, o.treeTopple.yaw * 1000000);
      }
      h = hashMix(h, o.disguiseOwner + 2);
    }
    for (const f of this.flares.values()) {
      h = hashMix(h, f.x);
      h = hashMix(h, f.y);
    }
    for (const p of this.projectiles) {
      h = hashMix(h, p.id);
      h = hashMix(h, p.x);
      h = hashMix(h, p.y);
      h = hashMix(h, p.z);
      h = hashMix(h, p.health);
      h = hashMix(h, p.victim);
      h = hashMix(h, p.subdualDamage ?? 0);
      h = hashMix(h, p.jammed ? 1 : 0);
    }
    return h;
  }

  private updateEnergy(): void {
    for (const p of this.players) {
      p.energyProduced = 0;
      p.energyConsumed = 0;
    }
    for (const o of this.objects) {
      const p = this.players[o.owner];
      const energy = o.template.energy + (o.energyBonusActive ? o.template.energyBonus : 0);
      // Energy::getProduction is zero while the power is sabotaged.
      if (p && energy > 0 && this.frame < p.powerSabotagedUntil) continue;
      if (!p || o.dead || o.built < 1 || !energy || this.isDisabled(o, false)) {
        continue;
      }
      if (energy > 0) {
        p.energyProduced += energy;
      } else {
        p.energyConsumed -= energy;
      }
    }
  }

  /**
   * Player::hasRadar: some live RadarUpgrade object that isn't disabled (Object::setDisabled
   * removes its radar), and during a power brown-out only DisableProof radar counts.
   */
  hasRadar(slot: number): boolean {
    const p = this.players[slot];
    if (!p) return false;
    let count = 0;
    let proof = 0;
    for (const o of this.objects) {
      if (o.owner !== slot || !o.radar || o.dead || this.isDisabled(o)) continue;
      count++;
      if (o.radar.proof) proof++;
    }
    return count > 0 && (p.energyConsumed <= p.energyProduced || proof > 0);
  }

  /** Production/construction speed multiplier (halved on low power). */
  powerFactor(slot: number): number {
    const p = this.players[slot];
    return p && p.energyConsumed > p.energyProduced ? 0.5 : 1;
  }

  // ---------------------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------------------

  private owned(slot: number, ids: number[]): GameObject[] {
    return ids.map((id) => this.get(id)).filter((o): o is GameObject => o !== undefined && o.owner === slot);
  }

  private apply(slot: number, cmd: Command): void {
    if ('ids' in cmd) {
      this.assaultCommand(slot, cmd);
      if (['move', 'attack', 'stop', 'guard', 'enter', 'construct', 'gather', 'repair', 'combatDrop', 'fireWeapon', 'infiltrate', 'carBomb', 'hackInternet'].includes(cmd.t)) {
        for (const o of this.owned(slot, cmd.ids).flatMap((u) => [u, ...this.commandedBy(u)])) o.waypoints = undefined;
      }
    }
    switch (cmd.t) {
      case 'formation': {
        const units = this.owned(slot, cmd.ids).filter((o) => !o.dead && !o.containedIn && !o.held && this.locomotorOf(o));
        if (!units.length) break;
        const previous = units[0]!.formation?.id;
        const unlock = previous !== undefined && units.every((o) => o.formation?.id === previous);
        const id = this.nextFormationId++;
        const x = units.reduce((sum, o) => sum + o.x, 0) / units.length;
        const y = units.reduce((sum, o) => sum + o.y, 0) / units.length;
        for (const o of units) o.formation = unlock ? undefined : { id, x: o.x - x, y: o.y - y };
        break;
      }
      case 'waypoint': {
        const units = this.owned(slot, cmd.ids).filter((o) => this.locomotorOf(o) && !o.containedIn && !o.spectre);
        this.formationMove(units, cmd.x, cmd.y, false, true);
        break;
      }
      case 'move': {
        // setSpecialPowerOverridableDestination: an orbiting gunship moves its reticle instead.
        for (const g of this.owned(slot, cmd.ids)) if (g.spectre && g.spectre.status !== 'departing') [g.spectre.rx, g.spectre.ry] = [cmd.x, cmd.y];
        const units = this.owned(slot, cmd.ids).filter((o) => this.locomotorOf(o) && !o.spectre);
        this.formationMove(units, cmd.x, cmd.y, cmd.attackMove ?? false);
        break;
      }
      case 'attack': {
        const target = this.get(cmd.target);
        if (!target || this.allied(target.owner, slot)) {
          break;
        }
        for (const o of this.owned(slot, cmd.ids).flatMap((u) => this.commandedBy(u))) {
          if (this.weaponFor(o, target)) {
            this.setOrder(o, { kind: 'attack', target: target.id, auto: false });
          }
        }
        break;
      }
      case 'stop':
        for (const o of new Set(this.owned(slot, cmd.ids).flatMap((u) => [u, ...this.commandedBy(u)]))) {
          this.setOrder(o, { kind: 'idle' });
          this.delayAcquisitionForStealth(o);
          if (o.jet) this.jetIdleCommand(o);
        }
        break;
      case 'guard':
        for (const selected of this.owned(slot, cmd.ids)) {
          if (!this.canGuard(selected, cmd.mode)) continue;
          for (const o of new Set([selected, ...this.commandedBy(selected)])) {
            this.setOrder(o, { kind: 'guard', x: cmd.x, y: cmd.y, mode: cmd.mode, nextScan: this.frame, chaseUntil: 0 });
          }
        }
        break;
      case 'build':
        this.commandBuild(slot, cmd.id, cmd.template, cmd.x, cmd.y, cmd.angle);
        break;
      case 'construct': {
        const target = this.get(cmd.target);
        if (target && target.owner === slot && target.built < 1) {
          for (const o of this.owned(slot, cmd.ids).filter((u) => u.template.isDozer)) {
            this.setOrder(o, { kind: 'construct', target: target.id });
          }
        }
        break;
      }
      case 'train':
        this.commandTrain(slot, cmd.id, cmd.template);
        break;
      case 'upgrade':
        this.commandUpgrade(slot, cmd.id, cmd.upgrade);
        break;
      case 'cancel': {
        const [building] = this.owned(slot, [cmd.id]);
        const item = building?.queue[cmd.index];
        if (building && item) {
          building.queue.splice(cmd.index, 1);
          this.players[slot]!.money += item.cost;
          if (item.upgrade?.type === 'PLAYER') {
            this.players[slot]!.researching.delete(item.upgrade.name);
          }
        }
        break;
      }
      case 'gather': {
        const dock = this.get(cmd.target);
        if (dock && dock.template.supplyBoxes > 0) {
          for (const o of this.owned(slot, cmd.ids).filter((u) => u.template.gatherer)) {
            this.setOrder(o, { kind: 'gather', dock: dock.id, center: 0, phase: o.boxes > 0 ? 'toCenter' : 'toDock', timer: 0 });
          }
        }
        break;
      }
      case 'enter': {
        const target = this.get(cmd.target);
        if (target) {
          for (const o of this.owned(slot, cmd.ids)) {
            if (this.canEnter(o, target)) {
              this.setOrder(o, { kind: 'enter', target: target.id });
              if (target.template.chinook) this.setOrder(target, { kind: 'idle' });
            } else if (this.canGetRepairedAt(o, target)) {
              this.setOrder(o, { kind: 'dock', target: target.id, phase: 'approach', rate: 0 });
            }
          }
        }
        break;
      }
      case 'science':
        this.purchaseScience(slot, cmd.science);
        break;
      case 'powerConstruct':
        this.powers.execute(slot, cmd.id, cmd.power, cmd.x, cmd.y, 0, 0, cmd.angle);
        break;
      case 'power':
        this.powers.execute(slot, cmd.id, cmd.power, cmd.x, cmd.y, cmd.target, cmd.option ?? 0);
        break;
      case 'combatDrop': {
        const target = cmd.target === undefined ? undefined : this.get(cmd.target);
        if (cmd.target !== undefined && !target) break;
        for (const c of this.owned(slot, cmd.ids)) {
          if (!this.canCombatDrop(c, target)) continue;
          const cell = this.grid.nearestOpen(this.grid.cellOf(cmd.x, cmd.y), 30);
          const at = target ?? (cell >= 0 ? this.grid.centerOf(cell) : undefined);
          if (at) this.setOrder(c, { kind: 'combatDrop', x: at.x, y: at.y, target: target?.id ?? 0, next: [], dropping: false });
        }
        break;
      }
      case 'evacuate': {
        const c = this.get(cmd.id);
        if (c && c.owner === slot) {
          if (this.passengersOf(c).length) this.setOrder(c, { kind: 'unload' });
        }
        break;
      }
      case 'repair': {
        const target = this.get(cmd.target);
        if (target) {
          for (const o of this.owned(slot, cmd.ids).filter((u) => this.canRepair(u, target))) {
            this.setOrder(o, { kind: 'repair', target: target.id });
          }
        }
        break;
      }
      case 'rally': {
        const [building] = this.owned(slot, [cmd.id]);
        if (building) {
          building.rally = { x: cmd.x, y: cmd.y };
        }
        break;
      }
      case 'carBomb': {
        const car = this.get(cmd.target);
        for (const o of this.owned(slot, cmd.ids)) {
          if (car && o.template.carBomber && this.canCarBomb(o, car)) this.setOrder(o, { kind: 'carBomb', target: car.id });
        }
        break;
      }
      case 'fireWeapon': {
        const target = cmd.target ? this.get(cmd.target) : undefined;
        for (const o of this.owned(slot, cmd.ids)) {
          const set = this.weaponsOf(o);
          const w = [set.primary, set.secondary, set.tertiary][cmd.slot];
          if (!w || o.built < 1 || o.containedIn || o.unselectable) continue;
          if (!set.autoChoose[cmd.slot] && !this.hasWeaponCommand(o, 'FIRE_WEAPON', cmd.slot) && !this.hasWeaponCommand(o, 'SWITCH_WEAPON', cmd.slot)) continue;
          if (target) {
            if (this.canUseOn(o, w, target)) this.setOrder(o, { kind: 'attack', target: target.id, auto: false, lockedSlot: cmd.slot });
          } else if (cmd.x !== undefined && cmd.y !== undefined) {
            this.setOrder(o, { kind: 'attackPos', x: cmd.x, y: cmd.y, lockedSlot: cmd.slot });
          } else {
            // MSG_DO_WEAPON: fire the slot once where it stands (bomb truck "detonate now").
            this.setOrder(o, { kind: 'attackPos', x: o.x, y: o.y, lockedSlot: cmd.slot, shotsLeft: 1 });
          }
        }
        break;
      }
      case 'infiltrate': {
        const target = this.get(cmd.target);
        if (target) {
          for (const o of this.owned(slot, cmd.ids)) {
            if (this.canInfiltrate(o, target)) this.setOrder(o, { kind: 'infiltrate', target: target.id });
          }
        }
        break;
      }
      case 'switchWeapon':
        for (const o of this.owned(slot, cmd.ids)) {
          if (!this.hasWeaponCommand(o, 'SWITCH_WEAPON', cmd.slot)) continue;
          if (o.template.demoTrap) {
            if (o.built >= 1) o.demoSlot = cmd.slot;
          } else if ([this.weaponsOf(o).primary, this.weaponsOf(o).secondary, this.weaponsOf(o).tertiary][cmd.slot]) {
            // setWeaponLock(slot, LOCKED_PERMANENTLY): e.g. Ranger flash-bangs, Scud anthrax warheads.
            o.weaponLock = cmd.slot;
          }
        }
        break;
      case 'overcharge': {
        // OverchargeBehavior::toggle (TOGGLE_OVERCHARGE button).
        const [plant] = this.owned(slot, [cmd.id]);
        if (plant?.template.overcharge && plant.built >= 1) this.setOvercharge(plant, !plant.overcharged);
        break;
      }
      case 'hackInternet':
        for (const o of this.owned(slot, cmd.ids)) {
          if (o.template.hackInternet) this.startHack(o);
        }
        break;
      case 'selfDestruct':
        this.selfDestruct(slot, cmd.transfer === true);
        break;
      case 'sell': {
        const [building] = this.owned(slot, [cmd.id]);
        if (building && building.template.isStructure) {
          if (building.built < 1) {
            // Cancelling a construction site refunds everything at once.
            this.players[slot]!.money += building.template.buildCost;
            this.kill(building);
          } else {
            this.startSelling(building);
          }
        }
        break;
      }
    }
  }

  /** AIGroup column routes with individual offsets for short, small and queued moves. */
  private formationMove(units: GameObject[], x: number, y: number, attackMove: boolean, queued = false): void {
    units = units.filter((o) => !o.dead && !o.containedIn && !o.held);
    if (!units.length) return;
    const lockedId = units[0]!.formation?.id;
    const locked = !queued && units.length > 1 && lockedId !== undefined && units.every((o) => o.formation?.id === lockedId) && !units.some((o) => this.locomotorOf(o)?.air);
    // Damaged members may fall behind; they do not slow the entire formation.
    const groupSpeed = locked ? Math.min(Infinity, ...units.filter((o) => o.health > o.maxHealth * 0.35).map((o) => this.locomotorOf(o)?.speed ?? Infinity)) : undefined;
    // AIGroup clamps normal move targets by four cells, plus aircraft clearance.
    const margin = 40 + Math.max(0, ...units.map((o) => o.template.kindOf.has('PRODUCED_AT_HELIPAD') ? o.template.geometry.major : this.locomotorOf(o)?.air ? 100 : 0));
    x = Math.max(margin, Math.min(this.map.playableWidth - margin, x));
    y = Math.max(margin, Math.min(this.map.playableHeight - margin, y));
    const nearest = [...units].sort((a, b) => dist2(a.x, a.y, x, y) - dist2(b.x, b.y, x, y) || a.id - b.id);
    const minX = Math.min(...units.map((o) => o.x)), maxX = Math.max(...units.map((o) => o.x));
    const minY = Math.min(...units.map((o) => o.y)), maxY = Math.max(...units.map((o) => o.y));
    // GameData's 0.5 factor scales the selection rectangle around its midpoint.
    const gather = !queued && !locked && units.length > 1 &&
      x >= minX + (maxX - minX) / 4 && x <= maxX - (maxX - minX) / 4 &&
      y >= minY + (maxY - minY) / 4 && y <= maxY - (maxY - minY) / 4 &&
      !units.some((o) => this.locomotorOf(o)?.air && !o.template.kindOf.has('PRODUCED_AT_HELIPAD'));
    if (gather) {
      let helicopterIndex = 0;
      for (const o of nearest) {
        if (!attackMove) this.delayAcquisitionForStealth(o);
        let destination = { x, y };
        if (o.template.kindOf.has('PRODUCED_AT_HELIPAD')) {
          const index = helicopterIndex++;
          if (index) {
            let radius = 70, angle = 0;
            for (let h = 1; h < index; h++) {
              angle += 70 / radius;
              if (angle > Math.PI * 2) { radius += 70; angle -= Math.PI * 2; }
            }
            destination = { x: x + dsin(angle) * radius, y: y + dcos(angle) * radius };
          }
        } else {
          destination = this.grid.adjustDestination(x, y, this.pathUnit(o)) ?? destination;
          const fp = this.footprintOf(o);
          this.grid.markGoal(destination.x, destination.y, fp.r, fp.center, o.id);
        }
        this.setOrder(o, { kind: 'move', ...destination, attackMove });
      }
      return;
    }
    const infantry = units.filter((o) => o.template.kindOf.has('INFANTRY'));
    const vehicles = units.filter((o) => o.template.kindOf.has('VEHICLE') && !this.locomotorOf(o)?.air && !o.template.kindOf.has('CLIFF_JUMPER'));
    const ground = [...infantry, ...vehicles];
    const spread = dist2(Math.min(...units.map((o) => o.x)), Math.min(...units.map((o) => o.y)), Math.max(...units.map((o) => o.x)), Math.max(...units.map((o) => o.y)));
    const routes = new Map<number, Point[]>();
    if (locked) {
      const center = { x: units.reduce((sum, o) => sum + o.x, 0) / units.length, y: units.reduce((sum, o) => sum + o.y, 0) / units.length };
      const lead = [...units].sort((a, b) => dist2(a.x, a.y, center.x, center.y) - dist2(b.x, b.y, center.x, center.y) || a.id - b.id)[0]!;
      const path = [{ x: lead.x, y: lead.y }, ...this.grid.findPath(lead.x, lead.y, x, y, 40000, undefined, 6)];
      const end = path.length > 1 ? path.at(-1)! : { x, y };
      const first = path.findIndex((p) => dist2(p.x, p.y, lead.x, lead.y) > 60 ** 2);
      let last = -1;
      path.forEach((p, i) => { if (dist2(p.x, p.y, end.x, end.y) > 60 ** 2) last = i; });
      const corners = first >= 0 && first < last ? path.slice(first, last + 1) : [];
      for (const o of units) {
        const offset = o.formation!;
        routes.set(o.id, [...corners, end].map((p) => ({ x: p.x + offset.x, y: p.y + offset.y })));
      }
    } else {
      for (const o of units) o.formation = undefined;
    }
    // Default/AIData.ini overrides the engine's four-vehicle default with three.
    if (!queued && !locked && (infantry.length >= 3 || vehicles.length >= 3) && ground.length &&
      (ground.every((o) => dist2(o.x, o.y, x, y) >= 100 ** 2) || spread > 500 ** 2)) {
      const center = { x: units.reduce((sum, o) => sum + o.x, 0) / units.length, y: units.reduce((sum, o) => sum + o.y, 0) / units.length };
      const lead = [...ground].sort((a, b) => dist2(a.x, a.y, center.x, center.y) - dist2(b.x, b.y, center.x, center.y) || a.id - b.id)[0]!;
      const path = [{ x: lead.x, y: lead.y }, ...this.grid.findPath(lead.x, lead.y, x, y, 40000, undefined, 6)];
      if (path.length > 1) for (const [group, isInfantry] of [[infantry, true], [vehicles, false]] as const) {
        if (group.length < 3 || (isInfantry && group.some((o) => o.template.kindOf.has('MOB_NEXUS')))) continue;
        const members: GroupMember[] = group.map((o) => {
          const priority = this.locomotorOf(o)?.block.get('GroupMovementPriority')?.trim().toUpperCase();
          return { id: o.id, x: o.x, y: o.y, priority: priority === 'MOVES_FRONT' ? 0 : priority === 'MOVES_BACK' ? -2 : -1 };
        });
        for (const [id, route] of columnPaths(members, path, isInfantry)) routes.set(id, route);
      }
    }
    // Units not assigned a column use the nearest remaining member as their anchor.
    const anchor = nearest.find((o) => !routes.has(o.id)) ?? nearest[0]!;
    for (const o of nearest) {
      if (!attackMove) this.delayAcquisitionForStealth(o);
      const route = routes.get(o.id);
      const dx = o.x - anchor.x, dy = o.y - anchor.y;
      const geometry = o.template.geometry;
      const radius = geometry.box ? dhypot(geometry.major, geometry.minor) : geometry.major;
      const offsetScale = Math.min(1, 6 * radius / (dhypot(dx, dy) || 1));
      const destination = route?.at(-1) ?? { x: x + dx * offsetScale, y: y + dy * offsetScale };
      const tx = destination.x, ty = destination.y;
      if (queued && o.order.kind === 'move') {
        if ((o.waypoints?.length ?? 0) < 64) (o.waypoints ??= []).push({ x: tx, y: ty });
      } else {
        this.setOrder(o, { kind: 'move', x: tx, y: ty, attackMove, speedCap: groupSpeed });
        if (route) {
          const adjusted = this.grid.adjustDestination(tx, ty, this.pathUnit(o)) ?? destination;
          o.path = [...route.slice(0, -1), adjusted];
          o.pathStart = { x: o.x, y: o.y };
          o.pathGoal = destination;
          o.goalPos = adjusted;
          o.pathFrame = this.frame;
          const fp = this.footprintOf(o);
          this.grid.markGoal(adjusted.x, adjusted.y, fp.r, fp.center, o.id);
        }
      }
    }
  }

  /** AIGroup gives a retreating/stopped stealth unit time to hide before firing again. */
  private delayAcquisitionForStealth(o: GameObject): void {
    const stealth = this.stealthRules(o);
    if (!stealth || !o.stealthEnabled || !o.template.autoAcquire || o.stealthed || o.detectedUntil > this.frame || o.template.autoAcquireStealthed || o.stealthGrantedByPower) return;
    o.autoAcquireAfter = this.frame + stealth.delayFrames + Math.floor(this.rng.next() * (SIM_HZ + 1));
  }

  private setOrder(o: GameObject, order: Order): void {
    o.airAttackApproach = undefined;
    if (order.kind === 'idle' && o.waypoints?.length && !o.containedIn) {
      const next = o.waypoints.shift()!;
      order = { kind: 'move', x: next.x, y: next.y, attackMove: false };
    }
    if (o.jet) o.jet.guardOrder = undefined;
    o.order = order;
    o.idleSince = undefined;
    o.path = [];
    o.pathGoal = undefined;
    o.goalPos = undefined;
    o.stuck = false;
    o.blockedFrames = 0;
    if (order.kind === 'idle' || order.kind === 'unload') {
      // Aircraft hold (hover or circle) where they went idle.
      o.holdX = o.x;
      o.holdY = o.y;
    }
  }

  private notice(slot: number, text: string): void {
    this.events.push({ t: 'notice', slot, text });
  }

  /** Whether a player may build/train this template right now (prerequisites only). */
  prerequisitesMet(slot: number, t: ThingTemplate): boolean {
    const player = this.players[slot];
    for (const req of t.prerequisites) {
      if (req.science) {
        if (!player || !req.objects.every((sci) => player.sciences.has(sci))) {
          return false;
        }
        continue;
      }
      const ok = this.objects.some(
        (o) => !o.dead && o.owner === slot && o.built >= 1 && req.objects.includes(o.template.name),
      );
      if (!ok) {
        return false;
      }
    }
    return true;
  }

  /** Placement check used by both the sim and the client's build ghost. */
  /**
   * BuildAssistant::isLocationLegalToBuild (TERRAIN_RESTRICTIONS | NO_OBJECT_OVERLAP |
   * IGNORE_STEALTHED): the result code plus the objects that caused a failure, which the client
   * marks with a red bib like TheTerrainVisual->addFactionBib.
   */
  placementCheck(t: ThingTemplate, x: number, y: number, angle: number, builder?: GameObject, visible?: (o: GameObject) => boolean): { code: string; blockers: GameObject[] } {
    const fail = (code: string, blocker?: GameObject): { code: string; blockers: GameObject[] } => ({ code, blockers: blocker ? [blocker] : [] });
    if (x < 0 || y < 0 || x > this.map.playableWidth || y > this.map.playableHeight) return fail('RESTRICTED_TERRAIN');
    const g = t.geometry;
    const owner = builder?.owner ?? -1;
    const rel = (o: GameObject): 'allies' | 'enemies' | 'neutral' => (o.owner === owner && owner >= 0 ? 'allies' : o.owner < 0 || owner < 0 ? 'neutral' : this.isEnemy({ owner } as GameObject, o) ? 'enemies' : 'allies');
    // isLocationClearOfObjects, part 1: whatever overlaps the footprint itself.
    for (const o of this.objects) {
      if (visible && !visible(o)) continue;
      if (o.dead || o.containedIn || o.template.kindOf.has('PROJECTILE')) continue;
      if (!geomCollides(x, y, angle, g.box, g.major, g.minor, o.x, o.y, o.angle, o.template.geometry.box, o.template.geometry.major, o.template.geometry.minor)) continue;
      const r = rel(o);
      if (r !== 'allies' && o.stealthed && o.detectedUntil <= this.frame) continue;
      if (r === 'allies' && o.order.kind === 'ability') return fail('OBJECTS_IN_THE_WAY');
      const k = o.template.kindOf;
      if (k.has('SHRUBBERY') || k.has('CLEARED_BY_BUILD') || k.has('MINE') || k.has('INERT')) continue;
      if (k.has('IMMOBILE') || o.template.isStructure) return fail('OBJECTS_IN_THE_WAY', o);
      if (this.isDisabled(o)) return fail('OBJECTS_IN_THE_WAY', o);
      if (builder && r === 'enemies') return fail('OBJECTS_IN_THE_WAY', o);
    }
    // Part 2: nearby structures, each footprint grown by FactoryExtraBibWidth, and factory exit lanes.
    const myExit = t.factoryExitWidth;
    const myExtra = t.factoryExtraBibWidth;
    const myMaj = g.major + myExtra;
    const myMin = (g.box ? g.minor : g.major) + myExtra;
    const range = 2 * (g.major + g.minor);
    const c = dcos(angle);
    const s = dsin(angle);
    const myExitX = x + c * (g.major + myExit / 2);
    const myExitY = y + s * (g.major + myExit / 2);
    const myExitMin = g.box ? g.minor : g.major;
    for (const o of this.objects) {
      if (visible && !visible(o)) continue;
      if (o.dead || !o.template.isStructure) continue;
      if (dist2(o.x, o.y, x, y) > (range + this.radiusOf(o)) ** 2) continue;
      const r = rel(o);
      if (r !== 'allies' && o.stealthed && o.detectedUntil <= this.frame) continue;
      const k = o.template.kindOf;
      if (k.has('SHRUBBERY') || k.has('CLEARED_BY_BUILD')) continue;
      const og = o.template.geometry;
      const hisExtra = o.template.factoryExtraBibWidth;
      const hisExit = o.template.factoryExitWidth;
      const hisMaj = og.major + hisExtra;
      const hisMin = (og.box ? og.minor : og.major) + myExtra;
      if (geomCollides(o.x, o.y, o.angle, true, hisMaj, hisMin, x, y, angle, true, myMaj, myMin)) return fail('OBJECTS_IN_THE_WAY', o);
      if (!myExit && !hisExit && !hisExtra && !myExtra) continue;
      if (!k.has('IMMOBILE')) continue;
      const hc = dcos(o.angle);
      const hs = dsin(o.angle);
      const hisExitX = o.x + hc * (og.major + hisExit / 2);
      const hisExitY = o.y + hs * (og.major + hisExit / 2);
      const hisExitMin = og.box ? og.minor : og.major;
      if (myExit > 0 && geomCollides(o.x, o.y, o.angle, true, hisMaj, hisMin, myExitX, myExitY, angle, true, myExit / 2, myExitMin)) return fail('OBJECTS_IN_THE_WAY', o);
      if (hisExit > 0 && geomCollides(hisExitX, hisExitY, o.angle, true, hisExit / 2, hisExitMin, x, y, angle, true, myMaj, myMin)) return fail('OBJECTS_IN_THE_WAY', o);
      if (myExit > 0 && hisExit > 0 && geomCollides(hisExitX, hisExitY, o.angle, true, hisExit / 2, hisExitMin, myExitX, myExitY, angle, true, myExit / 2, myExitMin)) return fail('OBJECTS_IN_THE_WAY', o);
    }
    // KINDOF_CANNOT_BUILD_NEAR_SUPPLIES: keep SupplyBuildBorder from supply sources.
    const border = SUPPLY_BUILD_BORDER;
    if (t.kindOf.has('CANNOT_BUILD_NEAR_SUPPLIES')) {
      let closest: GameObject | undefined;
      let best = (dhypot(g.major, g.box ? g.minor : 0) + border * 2) ** 2;
      for (const o of this.objects) {
      if (visible && !visible(o)) continue;
        if (o.dead || !o.template.kindOf.has('SUPPLY_SOURCE')) continue;
        const d = dist2(o.x, o.y, x, y) - this.radiusOf(o) ** 2;
        if (d < best) {
          best = d;
          closest = o;
        }
      }
      const og = closest?.template.geometry;
      if (closest && og && geomCollides(x, y, angle, g.box, g.major, g.minor, closest.x, closest.y, closest.angle, og.box, og.major + border, og.minor + border)) {
        return fail('TOO_CLOSE_TO_SUPPLIES', closest);
      }
    }
    // TERRAIN_RESTRICTIONS: sample the footprint for cliffs / impassable cells and flatness.
    let lo = Infinity;
    let hi = -Infinity;
    const step = 10;
    const ex = g.major;
    const ey = g.box ? g.minor : g.major;
    for (let lx = -ex; lx <= ex + 1e-6; lx += step) {
      for (let ly = -ey; ly <= ey + 1e-6; ly += step) {
        if (!g.box && lx * lx + ly * ly > g.major * g.major) continue;
        const px = x + lx * c - ly * s;
        const py = y + lx * s + ly * c;
        const cell = this.grid.cellOf(px, py);
        // Nothing is built on bridges.
        if (cell < 0 || this.grid.isCliff(cell) || this.grid.isBridge(cell)) return fail('RESTRICTED_TERRAIN');
        const h = terrainHeight(this.map, px, py);
        lo = Math.min(lo, h);
        hi = Math.max(hi, h);
      }
    }
    if (hi - lo > ALLOWED_HEIGHT_VARIATION) return fail('NOT_FLAT_ENOUGH');
    return { code: 'OK', blockers: [] };
  }

  /**
   * Own units left standing on a new foundation (placement allows them) walk out to the nearest
   * open ground beside it, as the pathfinder moves them off a newly blocked footprint.
   */
  private clearFootprint(site: GameObject, builder: GameObject): void {
    const g = site.template.geometry;
    for (const u of this.objects) {
      if (u === builder || u.dead || u.containedIn || !u.template.locomotor || this.isAirborne(u)) continue;
      if (!geomCollides(site.x, site.y, site.angle, g.box, g.major, g.minor, u.x, u.y, u.angle, false, this.radiusOf(u), 0)) continue;
      const away = datan2(u.y - site.y, u.x - site.x);
      const r = this.radiusOf(site) + this.radiusOf(u) + 10;
      const cell = this.grid.nearestOpen(this.grid.cellOf(site.x + dcos(away) * r, site.y + dsin(away) * r), 12);
      if (cell < 0) continue;
      const at = this.grid.centerOf(cell);
      this.setOrder(u, { kind: 'move', x: at.x, y: at.y, attackMove: false });
    }
  }

  canPlace(t: ThingTemplate, x: number, y: number, angle: number, builder?: GameObject): boolean {
    return this.placementCheck(t, x, y, angle, builder).code === 'OK';
  }

  private commandBuild(slot: number, dozerId: number, name: string, x: number, y: number, angle: number): void {
    const [dozer] = this.owned(slot, [dozerId]);
    const t = this.templates.thing(name);
    const player = this.players[slot]!;
    if (!dozer || !dozer.template.isDozer || !t) {
      return;
    }
    const allowed = this.templates
      .commandButtons(dozer.commandSet)
      .some((b) => b.kind === 'construct' && b.object === name);
    if (!allowed || !this.prerequisitesMet(slot, t)) {
      this.notice(slot, 'Requirements not met');
      return;
    }
    const cost = this.costToBuild(t, slot);
    if (player.money < cost) {
      this.notice(slot, 'Insufficient funds');
      return;
    }
    if (!this.canPlace(t, x, y, angle, dozer)) {
      this.notice(slot, "Can't build there");
      return;
    }
    player.money -= cost;
    const site = this.spawn(t, slot, x, y, angle, 0);
    this.setOrder(dozer, { kind: 'construct', target: site.id });
    this.clearFootprint(site, dozer);
  }

  private commandTrain(slot: number, buildingId: number, name: string): void {
    const [building] = this.owned(slot, [buildingId]);
    const t = this.templates.thing(name);
    const player = this.players[slot]!;
    if (!building || !t || building.built < 1 || !building.template.canProduce) {
      return;
    }
    const allowed = this.templates
      .commandButtons(building.commandSet)
      .some((b) => b.kind === 'build' && b.object === name);
    if (!allowed || !this.prerequisitesMet(slot, t)) {
      this.notice(slot, 'Requirements not met');
      return;
    }
    if (building.queue.length >= MAX_QUEUE) {
      return;
    }
    const cost = this.costToBuild(t, slot);
    if (player.money < cost) {
      this.notice(slot, 'Insufficient funds');
      return;
    }
    player.money -= cost;
    building.queue.push({ template: t, upgrade: undefined, elapsed: 0, frames: t.buildFrames, cost });
  }

  /**
   * ThingTemplate::calcCostToBuild: BuildCost × Player::getProductionCostChangeBasedOnKindOf —
   * every active CostModifierUpgrade the player owns (captured Oil Refinery: VEHICLE −10%)
   * whose EffectKindOf the template matches multiplies by (1 + Percentage).
   */
  costToBuild(t: ThingTemplate, slot: number): number {
    let factor = 1;
    for (const m of this.costModifiers(slot)) {
      if (m.kinds.some((k) => t.kindOf.has(k))) factor *= 1 + m.percent;
    }
    return Math.trunc(t.buildCost * factor);
  }

  private costModifierCache = new Map<number, { frame: number; list: Array<{ kinds: string[]; percent: number }> }>();

  /** The player's active cost modifiers (cached per frame; the HUD asks every frame). */
  private costModifiers(slot: number): Array<{ kinds: string[]; percent: number }> {
    const cached = this.costModifierCache.get(slot);
    if (cached && cached.frame === this.frame) return cached.list;
    const list: Array<{ kinds: string[]; percent: number }> = [];
    for (const o of this.objects) {
      if (o.owner !== slot || o.dead) continue;
      for (const m of o.template.upgradeModules) {
        if (m.moduleClass !== 'CostModifierUpgrade' || !m.triggers.some((u) => o.upgrades.has(u))) continue;
        const pct = m.block.get('Percentage')?.trim() ?? '0';
        list.push({ kinds: (m.block.get('EffectKindOf') ?? '').trim().split(/\s+/).filter(Boolean), percent: parseFloat(pct) / (pct.includes('%') ? 100 : 1) });
      }
    }
    this.costModifierCache.set(slot, { frame: this.frame, list });
    return list;
  }

  // ---------------------------------------------------------------------------------------
  // Per-object behaviour
  // ---------------------------------------------------------------------------------------

  isDisabled(o: GameObject, includePower = true): boolean {
    const p = this.players[o.owner];
    if (includePower && o.template.kindOf.has('POWERED') && p && p.energyConsumed > p.energyProduced) return true;
    return o.disabledUntil > this.frame || !!o.unmanned || (!!o.subdualDamage && o.subdualDamage >= o.maxHealth);
  }

  private updateObject(o: GameObject): void {
    if (o.subdualDamage && this.frame >= (o.subdualHealAt ?? 0)) {
      o.subdualDamage = Math.max(0, o.subdualDamage - (o.template.subdual?.healAmount ?? 0));
      o.subdualHealAt = this.frame + (o.template.subdual?.healFrames ?? 1);
    }
    o.moving = false;
    if (o.sell) {
      // Being sold: nothing else happens until it is gone.
      this.updateSelling(o);
      return;
    }
    if (o.tempBonus && this.frame * ENGINE_FRAMES_PER_TICK + 1 >= o.tempBonus.until) {
      o.bonusFlags.delete(o.tempBonus.flag);
      o.tempBonus = undefined;
    }
    if (o.tumble) {
      // Stunned: physics has it; no orders, movement or firing until it comes to rest.
      this.updateTumble(o);
      return;
    }
    if (o.cooldown > 0) {
      o.cooldown--;
    }
    if (o.slotCooldown[0] > 0) o.slotCooldown[0]--;
    if (o.slotCooldown[1] > 0) o.slotCooldown[1]--;
    // Empty auto-reloading clips refill once their reload is done, per slot.
    const ws = this.weaponsOf(o);
    ([ws.primary, ws.secondary, ws.tertiary] as const).forEach((w, i) => {
      if (w && w.clipSize > 0 && w.autoReload === 'YES' && this.cooldownOf(o, i) <= 0 && this.clipOf(o, i) <= 0) this.setClip(o, i, w.clipSize);
    });
    if (o.spinCoolAt || o.reloadIdleAt) this.updateFiringTracker(o);
    if (o.flame === 1) this.updateAflame(o);
    if (o.poisonEnd) this.updatePoison(o);
    if (o.rebuild) this.updateRebuildHole(o);
    if (o.template.horde && !o.containedIn) this.updateHorde(o);
    if (o.template.propaganda && o.built >= 1) this.updatePropaganda(o);
    if (o.overcharged) this.updateOvercharge(o);
    if (o.plan && o.built >= 1) this.updateBattlePlan(o);
    if (o.slaver && o.template.slaved) this.updateSlaved(o);
    if (o.secondLifeModule >= 0) this.updateSecondLife(o);
    if (o.assault && o.owner >= 0) this.updateAssault(o);
    if (o.template.emp) {
      const e = o.template.emp;
      if (this.frame === o.bornFrame + e.fadeFrames) this.empPulse(o);
      if (this.frame >= o.bornFrame + e.lifeFrames) {
        this.kill(o, 'NORMAL');
        return;
      }
    }
    if (o.template.leaflet && this.frame >= o.bornFrame + o.template.leaflet.delayFrames) this.leafletDrop(o);
    if (o.template.grantStealth && this.updateGrantStealth(o)) return;
    if (!o.granted && o.template.grantUpgrades.length && o.owner >= 0 && o.built >= 1) this.grantCreateUpgrades(o);
    if (o.template.cleanupHazard && o.owner >= 0 && !o.containedIn) this.updateCleanup(o);
    if (o.template.container?.regenPerSec && o.passengers.length) {
      for (const id of o.passengers) {
        const p = this.get(id);
        if (p) this.heal(p, p.maxHealth * o.template.container.regenPerSec * FRAME_SECONDS);
      }
    }
    if (o.scuttledAt && this.frame >= o.scuttledAt + (o.template.container?.scuttleFrames ?? 0)) {
      this.kill(o, 'TOPPLED');
      return;
    }
    if (o.level !== o.levelApplied) this.applyVeterancyUpgrade(o);
    if (o.dshroud && o.dshroud.state !== 'sleeping') this.updateDynamicShroud(o);
    if (o.template.techBuilding) this.updateTechBuilding(o);
    if (o.template.fireWhenDamaged) this.fireWhenDamaged(o, o.template.fireWhenDamaged.continuous);
    if (o.template.weaponBonusPulse && this.frame * ENGINE_FRAMES_PER_TICK + 1 >= o.bonusPulseAt) this.pulseWeaponBonus(o);
    if (o.radar?.extendDoneAt && this.frame * ENGINE_FRAMES_PER_TICK + 1 > o.radar.extendDoneAt) {
      // RadarUpdate::update: the dish is out.
      o.radar.extendDoneAt = 0;
      o.modelFlags.delete('RADAR_EXTENDING');
      o.modelFlags.add('RADAR_UPGRADED');
    }
    if (o.template.fireOclAfterCooldown.length && o.owner >= 0) this.updateFireOclAfterCooldown(o);
    if (o.spy.length && o.built >= 1) this.updateSpyVision(o);
    if (o.template.container?.kind === 'tunnel' && o.built >= 1) this.healTunnel(o);
    if (o.template.container?.kind === 'heal' && o.passengers.length) this.healContained(o);
    if (o.template.countermeasures && !this.isDisabled(o) && o.upgrades.has(o.template.countermeasures.upgrade)) this.updateCountermeasures(o);
    if (o.template.pointDefense && o.built >= 1 && !o.containedIn) this.updatePointDefense(o);
    const t = o.template;
    if (o.dieAt && this.frame >= o.dieAt) {
      this.kill(o);
      return;
    }
    t.periodicWeapons.forEach((p, i) => {
      if (o.built < 1 || this.isDisabled(o) || (p.exclusiveDelayFrames > 0 && this.frame < o.lastFireFrame + p.exclusiveDelayFrames)) return;
      if (this.frame >= o.nextPeriodicFire[i]!) {
        // Weapon constructor suppresses initial FX while an overlapping explosion plays.
        const weapon = this.frame < o.bornFrame + (p.weapon.suspendFxFrames ?? 0)
          ? { ...p.weapon, fireFx: undefined, detonationFx: undefined }
          : p.weapon;
        this.detonate(weapon, o.owner, o.x, o.y, o.id);
        let delay = p.weapon.delayFrames;
        if (p.weapon.clipSize > 0 && --o.periodicClips[i]! <= 0) {
          o.periodicClips[i] = p.weapon.clipSize;
          delay = p.weapon.autoReload === 'YES' ? p.weapon.clipReloadFrames : Number.MAX_SAFE_INTEGER;
        }
        const rate = Math.max(0.01, this.bonusOf(o, p.weapon).rate);
        o.nextPeriodicFire[i] = this.frame + Math.max(1, Math.floor(delay / rate));
      }
    });
    if (t.firestorm) {
      this.updateFirestorm(o, t.firestorm);
    }
    this.updateHealing(o);
    if (o.rail) {
      // RailroadBehavior is a PhysicsBehavior: it keeps running while disabled and is the car's only motion.
      this.updateRailroad(o);
      return;
    }
    if (o.stuckTo) {
      this.updateStuck(o);
      return;
    }
    if (this.isDisabled(o)) {
      // OCLUpdate: a disabled creator's timer is pushed back.
      if (o.oclNext) o.oclNext++;
      return;
    }
    if (o.containedIn) {
      this.updateContained(o);
      return;
    }
    if (o.hijacking) {
      this.updateHijacker(o);
      return;
    }
    if (o.rappel) {
      this.updateRappel(o);
      return;
    }
    if (o.para) {
      this.updateParachute(o);
      return;
    }
    if (o.bomb) {
      this.updateBomb(o);
      return;
    }
    if (o.spectre) {
      this.updateSpectre(o);
      return;
    }
    if (o.neutron) {
      this.updateNeutron(o);
      return;
    }
    if (t.exitQueue) this.updateExitQueue(o);
    if (!t.isStructure && t.spawn) this.updateSpawn(o);
    if (o.mob) {
      this.updateMobMember(o);
      if (o.dead) return;
    }
    if (t.isStructure) {
      if (o.built < 1) {
        return;
      }
      if (t.spawn) this.updateSpawn(o);
      if (t.autoDeposit) this.updateAutoDeposit(o);
      if (t.missileLauncher && o.owner >= 0) this.updateMissileSilo(o);
      if (t.oclUpdate) this.updateOclTimer(o);
      if (t.parking) { this.updateAirfieldDoors(o); this.updateAirfieldHealing(o); }
      if (t.demoTrap) this.updateDemoTrap(o);
      if (o.dead) return;
      if (o.queue.length > 0) {
        this.updateProduction(o);
      }
    }
    if (o.owner < 0) {
      return;
    }
    if (o.jet && this.updateJet(o, o.jet)) {
      return;
    }
    // AI_MOVE_OUT_OF_THE_WAY runs as a temporary state over whatever the unit was doing.
    if (o.moveAway && this.updateMoveAway(o)) {
      return;
    }
    if (o.template.chinook && this.updateHelicopterBoarding(o)) return;
    switch (o.order.kind) {
      case 'idle':
        this.updateIdle(o);
        break;
      case 'move':
        this.updateMove(o, o.order);
        break;
      case 'attack':
        this.updateAttack(o, o.order);
        break;
      case 'guard':
        this.updateGuard(o, o.order);
        break;
      case 'construct':
        this.updateConstruct(o, o.order);
        break;
      case 'gather':
        this.updateGather(o, o.order);
        break;
      case 'combatDrop':
        this.updateCombatDrop(o, o.order);
        break;
      case 'unload':
        this.updateUnload(o);
        break;
      case 'enter':
        this.updateEnter(o, o.order);
        break;
      case 'repair':
        this.updateRepair(o, o.order);
        break;
      case 'dock':
        this.updateDock(o, o.order);
        break;
      case 'ability':
        this.updateAbility(o, o.order);
        break;
      case 'hack':
        this.updateHack(o, o.order);
        break;
      case 'infiltrate':
        this.updateInfiltrate(o, o.order);
        break;
      case 'attackPos':
        this.updateAttackPos(o, o.order);
        break;
      case 'carBomb':
        this.updateCarBomb(o, o.order);
        break;
    }
    this.updateTurret(o);
    if (!o.moving && !this.locomotorOf(o)?.air) {
      o.speed = 0;
      o.groundReverse = false;
    }
  }

  // ---------------------------------------------------------------------------------------
  // Unit abilities (SpecialAbilityUpdate)
  // ---------------------------------------------------------------------------------------

  /** Whether an ability may be used on this target at all (checked again every frame). */
  abilityTargetValid(o: GameObject, ab: AbilityTemplate, t: GameObject): boolean {
    if (t.dead || t.containedIn || t.id === o.id || !this.canSee(o, t)) {
      return false;
    }
    const enemy = t.owner >= 0 && !this.allied(t.owner, o.owner);
    const vehicle = t.template.kindOf.has('VEHICLE');
    switch (ab.kind) {
      case 'SPECIAL_INFANTRY_CAPTURE_BUILDING':
      case 'SPECIAL_BLACKLOTUS_CAPTURE_BUILDING':
        return (t.owner < 0 || enemy) && t.built >= 1 && t.template.kindOf.has('CAPTURABLE');
      case 'SPECIAL_HACKER_DISABLE_BUILDING':
        return enemy && t.template.isStructure && t.built >= 1;
      case 'SPECIAL_BLACKLOTUS_DISABLE_VEHICLE_HACK':
        return enemy && vehicle;
      case 'SPECIAL_BLACKLOTUS_STEAL_CASH_HACK':
        return enemy && t.template.isStructure && t.built >= 1 && (t.template.kindOf.has('COMMANDCENTER') || t.template.kindOf.has('CASH_GENERATOR') || t.template.isSupplyCenter);
      case 'SPECIAL_TANKHUNTER_TNT_ATTACK':
      case 'SPECIAL_TIMED_CHARGES':
      case 'SPECIAL_REMOTE_CHARGES':
        return enemy && (t.template.isStructure || vehicle) && !t.template.immortal;
      case 'SPECIAL_MISSILE_DEFENDER_LASER_GUIDED_MISSILES':
        return enemy && !t.template.isStructure && !t.template.immortal;
      case 'SPECIAL_DISGUISE_AS_VEHICLE':
        return vehicle && !t.template.isStructure && t.template.name !== o.template.name;
      case 'SPECIAL_BOOBY_TRAP':
        return t.template.isStructure && t.built >= 1 && !t.template.immortal && !this.boobyTrapOn(t);
      default:
        return false;
    }
  }

  /** Starts a unit ability from a special power command; false if the target is unsuitable. */
  startAbility(o: GameObject, ab: AbilityTemplate, targetId: number, x: number, y: number): boolean {
    if (Game.POSITION_ABILITIES.has(ab.kind)) {
      this.setOrder(o, { kind: 'ability', power: ab.power, target: 0, x, y, phase: 'approach', timer: 0 });
      return true;
    }
    if (ab.kind === 'SPECIAL_REMOTE_CHARGES' && !targetId) {
      // The detonate button: remote charges planted earlier all go off.
      for (const id of o.specialObjects) {
        const charge = this.get(id);
        if (charge) this.kill(charge);
      }
      o.specialObjects = [];
      return true;
    }
    const t = this.get(targetId);
    if (!t || !this.abilityTargetValid(o, ab, t)) {
      return false;
    }
    this.setOrder(o, { kind: 'ability', power: ab.power, target: t.id, x: t.x, y: t.y, phase: 'approach', timer: 0 });
    return true;
  }

  /** Approach → unpack → prepare → trigger (repeating for persistent hacks) → pack. */
  private updateAbility(o: GameObject, order: Extract<Order, { kind: 'ability' }>): void {
    const ab = o.template.abilities.find((a) => a.power === order.power);
    const t = this.get(order.target);
    if (!ab) {
      this.setOrder(o, { kind: 'idle' });
      return;
    }
    if (Game.POSITION_ABILITIES.has(ab.kind)) {
      this.updatePositionAbility(o, order, ab);
      return;
    }
    if (order.phase !== 'pack' && (!t || !this.abilityTargetValid(o, ab, t))) {
      if (order.phase === 'approach') {
        this.setOrder(o, { kind: 'idle' });
      } else {
        order.phase = 'pack';
        order.timer = ab.packFrames;
      }
      return;
    }
    switch (order.phase) {
      case 'approach': {
        const target = t!;
        const reach = this.radiusOf(target) + Math.max(ab.startRange, 6);
        if (dist2(o.x, o.y, target.x, target.y) <= reach * reach) {
          o.path = [];
          order.phase = 'unpack';
          order.timer = ab.unpackFrames;
        } else {
          this.moveToward(o, target.x, target.y, reach - 3, target.template.isUnit);
        }
        break;
      }
      case 'unpack':
        this.turnToward(o, datan2(t!.y - o.y, t!.x - o.x));
        if (--order.timer <= 0) {
          order.phase = 'prep';
          order.timer = ab.prepFrames;
        }
        break;
      case 'prep':
        this.turnToward(o, datan2(t!.y - o.y, t!.x - o.x));
        if (--order.timer <= 0) {
          this.triggerAbility(o, ab, t!);
          this.powers.markTriggered(o, ab.power, t!.x, t!.y);
          if (ab.persistentPrepFrames > 0 && this.abilityTargetValid(o, ab, t!)) {
            order.timer = ab.persistentPrepFrames;
          } else {
            order.phase = 'pack';
            order.timer = ab.packFrames;
          }
        }
        break;
      case 'pack':
        if (--order.timer <= 0) {
          if (ab.fleeRange > 0 && t) {
            const away = datan2(o.y - t.y, o.x - t.x);
            const reach = this.radiusOf(t) + ab.fleeRange;
            this.setOrder(o, { kind: 'move', x: t.x + dcos(away) * reach, y: t.y + dsin(away) * reach, attackMove: false });
          } else {
            this.setOrder(o, { kind: 'idle' });
          }
        }
        break;
    }
  }

  /** Abilities aimed at the ground (Helix napalm bomb): go there, unpack, drop the special object. */
  static readonly POSITION_ABILITIES = new Set(['SPECIAL_HELIX_NAPALM_BOMB']);

  private updatePositionAbility(o: GameObject, order: Extract<Order, { kind: 'ability' }>, ab: AbilityTemplate): void {
    switch (order.phase) {
      case 'approach':
        if (this.moveToward(o, order.x, order.y, ab.startRange + 3)) {
          order.phase = 'unpack';
          order.timer = ab.unpackFrames;
        }
        break;
      case 'unpack':
      case 'prep':
        if (--order.timer <= 0) {
          const bomb = ab.specialObject ? this.templates.thing(ab.specialObject) : undefined;
          if (bomb) {
            const b = this.spawnFromPower(bomb, o.owner, o.x, o.y);
            b.z = Math.max(b.z, o.z);
          }
          this.powers.markTriggered(o, ab.power);
          this.events.push({ t: 'ability', id: o.id, target: 0, power: ab.power, kind: ab.kind, frames: 0 });
          this.setOrder(o, { kind: 'idle' });
        }
        break;
      default:
        this.setOrder(o, { kind: 'idle' });
    }
  }

  private triggerAbility(o: GameObject, ab: AbilityTemplate, t: GameObject): void {
    switch (ab.kind) {
      case 'SPECIAL_INFANTRY_CAPTURE_BUILDING':
      case 'SPECIAL_BLACKLOTUS_CAPTURE_BUILDING':
        if (this.checkBoobyTrap(t, o) && (t.dead || o.dead)) {
          return;
        }
        if (t.passengers.length) {
          // Occupied buildings get emptied first; the capture itself needs another go.
          this.evacuate(t);
        } else {
          this.capture(t, o.owner);
        }
        break;
      case 'SPECIAL_HACKER_DISABLE_BUILDING':
      case 'SPECIAL_BLACKLOTUS_DISABLE_VEHICLE_HACK':
        t.disabledUntil = Math.max(t.disabledUntil, this.frame + ab.effectFrames);
        if (t.order.kind !== 'idle' && !t.template.isStructure) this.setOrder(t, { kind: 'idle' });
        break;
      case 'SPECIAL_BLACKLOTUS_STEAL_CASH_HACK': {
        const victim = this.players[t.owner];
        const thief = this.players[o.owner];
        if (victim && thief) {
          const cash = Math.min(ab.effectValue || 1000, victim.money);
          victim.money -= cash;
          thief.money += cash;
          this.events.push({ t: 'cash', x: t.x, y: t.y, amount: cash });
          this.notice(t.owner, `$${cash} stolen by a hacker!`);
          this.notice(o.owner, `$${cash} stolen from the enemy`);
        }
        break;
      }
      case 'SPECIAL_TANKHUNTER_TNT_ATTACK':
      case 'SPECIAL_TIMED_CHARGES':
      case 'SPECIAL_REMOTE_CHARGES':
      case 'SPECIAL_BOOBY_TRAP':
        if (this.checkBoobyTrap(t, o) && (t.dead || o.dead)) {
          return;
        }
        if (ab.kind === 'SPECIAL_BOOBY_TRAP' && this.boobyTrapOn(t)) {
          return;
        }
        this.plantCharge(o, ab, t);
        break;
      case 'SPECIAL_DISGUISE_AS_VEHICLE':
        // Copying a disguised truck copies its disguise (StealthUpdate::disguiseAsObject).
        o.disguise = t.disguise ?? t.template.name;
        o.disguiseOwner = t.disguise ? t.disguiseOwner : t.owner;
        o.stealthEnabled = true;
        o.stealthDelay = 0;
        this.events.push({ t: 'disguise', id: o.id });
        break;
      case 'SPECIAL_MISSILE_DEFENDER_LASER_GUIDED_MISSILES':
        // The laser designates; the unit then keeps firing its secondary weapon at the target.
        this.events.push({ t: 'ability', id: o.id, target: t.id, power: ab.power, kind: ab.kind, frames: ab.effectFrames });
        this.setOrder(o, { kind: 'attack', target: t.id, auto: false, secondaryLocked: true });
        return;
    }
    this.events.push({ t: 'ability', id: o.id, target: t.id, power: ab.power, kind: ab.kind, frames: ab.effectFrames });
  }

  /** Sticks a TNT/C4 charge onto the target, on the side facing the planter. */
  private plantCharge(o: GameObject, ab: AbilityTemplate, t: GameObject): void {
    const tpl = ab.specialObject ? this.templates.thing(ab.specialObject) : undefined;
    if (!tpl) {
      return;
    }
    o.specialObjects = o.specialObjects.filter((id) => this.get(id));
    // One charge per target, and a cap on how many a unit keeps planted.
    if (o.specialObjects.some((id) => this.get(id)?.stuckTo === t.id)) {
      return;
    }
    while (o.specialObjects.length >= ab.maxSpecialObjects) {
      const oldest = this.get(o.specialObjects.shift()!);
      if (oldest) {
        this.kill(oldest, 'NORMAL', true);
      }
    }
    const toward = datan2(o.y - t.y, o.x - t.x);
    const r = this.radiusOf(t) * 0.8;
    const c = this.spawnFromPower(tpl, o.owner, t.x + dcos(toward) * r, t.y + dsin(toward) * r);
    c.fromPower = true;
    c.stuckTo = t.id;
    c.stuckDx = dcos(toward) * r;
    c.stuckDy = dsin(toward) * r;
    o.specialObjects.push(c.id);
  }

  /** A sticky charge rides along with its target; it goes off early if the target dies. */
  private updateStuck(o: GameObject): void {
    const t = this.get(o.stuckTo);
    if (!t) {
      this.kill(o);
      return;
    }
    o.x = t.x + o.stuckDx;
    o.y = t.y + o.stuckDy;
    o.z = t.z + Math.min(t.template.geometry.height, 20) * 0.5;
  }

  /** The booby trap stuck on an object, if any. */
  private boobyTrapOn(t: GameObject): GameObject | undefined {
    return this.objects.find((b) => !b.dead && b.stuckTo === t.id && b.template.geometryDamage);
  }

  /**
   * Object::checkAndDetonateBoobyTrap: an enemy entering, capturing or planting on a trapped
   * building (or the building dying, `victim` undefined) sets the trap off. True if it went off.
   */
  private checkBoobyTrap(t: GameObject, victim: GameObject | undefined): boolean {
    const trap = this.boobyTrapOn(t);
    if (!trap || (victim && this.allied(victim.owner, trap.owner))) {
      return false;
    }
    const g = trap.template.geometryDamage!;
    trap.stuckTo = 0;
    this.kill(trap, 'NORMAL', true);
    this.detonate(g.weapon, trap.owner, t.x, t.y, trap.id, this.radiusOf(t), g.fx);
    return true;
  }

  /** Building capture: the structure (and its production) now belongs to `owner`. */
  capture(t: GameObject, owner: number, announce = true): void {
    const from = t.owner;
    this.cancelProduction(t);
    if (from !== owner) this.captureContainer(t, owner);
    t.owner = owner;
    if (from !== owner) {
      // Object::defect / ParkingPlaceBehavior::defectAllParkedUnits: aircraft in a
      // parking or runway sequence follow the airfield; freely flying aircraft do not.
      for (const id of [...t.parkingSpaces]) {
        const aircraft = this.get(id);
        if (!aircraft?.jet || aircraft.dead) continue;
        if (this.diesWithAirfield(aircraft)) {
          this.capture(aircraft, owner, false);
        } else if (aircraft.owner !== owner) {
          this.releaseSpace(t, aircraft);
          this.releaseRunway(t, aircraft);
          aircraft.jet.space = -1;
          if (aircraft.jet.airfield === t.id) aircraft.jet.airfield = 0;
          if (aircraft.producer === t.id) aircraft.producer = 0;
        }
      }
      // Mines retain their creator and regeneration state, but change allegiance now.
      for (const mine of this.objects) {
        if (!mine.dead && mine.mine?.producer === t.id) {
          const previousOwner = mine.owner;
          mine.owner = owner;
          this.events.push({ t: 'captured', id: mine.id, from: previousOwner, to: owner });
        }
      }
    }
    t.neutralHome = false;
    t.rally = undefined;
    this.setOrder(t, { kind: 'idle' });
    const player = this.players[owner];
    if (player) {
      for (const u of player.upgrades) this.applyUpgrade(t, u);
    }
    this.events.push({ t: 'captured', id: t.id, from, to: owner });
    // AutoDepositUpdate::awardInitialCaptureBonus: once, after its first deposit period.
    const deposit = t.template.autoDeposit;
    if (deposit) {
      t.depositAt = this.frame + deposit.frames;
      if (t.depositInit && !t.captureBonusPaid && deposit.captureBonus > 0 && this.players[owner]) {
        t.captureBonusPaid = true;
        this.players[owner]!.money += deposit.captureBonus;
        this.events.push({ t: 'cash', x: t.x, y: t.y, amount: deposit.captureBonus });
      }
    }
    if (announce) {
      this.notice(owner, t.template.isStructure ? 'Building captured' : 'Vehicle captured');
      if (from >= 0) this.notice(from, t.template.isStructure ? 'Building lost to capture' : 'Vehicle lost to capture');
    }
  }

  /** OverlordContain::onCapture transfers the add-on; TransportContain ejects its occupants. */
  private captureContainer(o: GameObject, owner: number): void {
    if (o.template.container?.overlord) {
      for (const id of [...o.passengers]) {
        const addon = this.get(id);
        if (addon?.template.kindOf.has('PORTABLE_STRUCTURE')) this.capture(addon, owner, false);
      }
    } else if (o.template.kindOf.has('VEHICLE') || o.template.kindOf.has('PORTABLE_STRUCTURE')) {
      if (o.passengers.length) this.evacuate(o);
    }
  }

  /** ProductionUpdate::cancelAndRefundAllProduction, shared by death, sale and capture. */
  private cancelProduction(o: GameObject): void {
    const player = this.players[o.owner];
    if (player) {
      for (const item of o.queue) {
        player.money += item.cost;
        if (item.upgrade?.type === 'PLAYER') player.researching.delete(item.upgrade.name);
      }
    }
    o.queue = [];
  }

  /**
   * SpawnBehavior::update, every SPAWN_UPDATE_RATE (15) engine frames: every queued slot whose
   * time has passed spawns (initially all at once; a dead slave's slot comes back after
   * SpawnReplaceDelay). OneShot spawners stop after their first batch, and never spawn when
   * rebuilt from a hole; neutral, unbuilt or sold spawners wait.
   */
  private updateSpawn(o: GameObject): void {
    const s = o.template.spawn!;
    if (s.aggregateHealth) this.aggregateSpawnStates(o);
    if (!o.spawned) {
      o.spawned = true;
      // InitialBurst: the whole population at once (a produced spawner right after birth).
      o.spawnTimes = Array.from({ length: s.count }, (_, i) => (s.initialBurst > 0 ? (o.producer ? 1 : 0) : i));
      o.spawnOneShot = s.oneShot ? s.count : -1;
      o.spawnActive = !(s.oneShot && o.rebuilt);
    }
    o.spawnWait -= ENGINE_FRAMES_PER_TICK;
    if (o.spawnWait > 0) return;
    o.spawnWait += 15;
    if (!o.spawnActive || o.owner < 0) return;
    const now = this.frame * ENGINE_FRAMES_PER_TICK + 1;
    for (let i = 0; i < o.spawnTimes.length; ) {
      if (now > o.spawnTimes[i]! && this.createSpawn(o)) o.spawnTimes.splice(i, 1);
      else i++;
    }
    if (s.oneShot && o.spawnOneShot <= 0) o.spawnActive = false;
  }

  /** SpawnBehavior::createSpawn through the spawner's exit (a free spawn point, or the door). */
  private createSpawn(o: GameObject): boolean {
    const s = o.template.spawn!;
    // QueueProductionExitUpdate::reserveDoorForExit: free while bursting, else after ExitDelay.
    if (o.template.exitQueue && o.exitBurst <= 0 && o.exitDelay > 0) return false;
    let at: Point;
    let angle = o.angle;
    let point = -1;
    let factory: GameObject | undefined;
    let budded = false;
    if (s.exitByBudding) {
      // The first InitialBurst spawns leave through the barracks that made the spawner; the
      // rest bud off the slave closest to it (or the spawner itself).
      const producer = o.spawnBurst > 0 && o.producer ? this.get(o.producer) : undefined;
      if (producer && !producer.dead && producer.template.isStructure) {
        factory = producer;
        at = this.exitPoint(producer, producer.template.exitCreate);
        angle = producer.angle;
        o.spawnBurst--;
      } else {
        const host = this.closestSlave(o, o.x, o.y);
        at = { x: (host ?? o).x, y: (host ?? o).y };
        angle = (host ?? o).angle;
        budded = true;
      }
    } else if (s.spawnPoints) {
      // SpawnPointProductionExitUpdate: one slave per SpawnPointNN bone.
      for (let i = 0; i < 16; i++) {
        const name = `spawnpoint${String(i + 1).padStart(2, '0')}`;
        if (!this.templates.bone(o.template.name, name)) break;
        const holder = this.get(o.spawnPoints[i] ?? 0);
        if (!holder || holder.dead) {
          point = i;
          break;
        }
      }
      if (point < 0) return false;
      const name = `spawnpoint${String(point + 1).padStart(2, '0')}`;
      at = this.dockPoint(o, name)!;
      angle = o.angle + (this.templates.bone(o.template.name, `${name}.yaw`)?.[0] ?? 0);
    } else {
      at = this.exitPoint(o, o.template.exitRally);
    }
    const t = this.templates.thing(s.templates[o.spawnNext % s.templates.length]!);
    if (!t) return false;
    o.spawnNext++;
    const child = this.spawn(t, o.owner, at.x, at.y, angle, 1);
    child.spawner = o.id;
    if (child.template.slaved) child.slaver = o.id;
    if (point >= 0) {
      o.spawnPoints[point] = child.id;
      child.held = true;
    }
    o.spawnIds.push(child.id);
    if (factory) {
      const rally = factory.rally ?? this.exitPoint(factory, factory.template.exitRally);
      this.setOrder(child, { kind: 'move', x: rally.x, y: rally.y, attackMove: false });
    }
    if (budded && o.template.exitQueue) {
      o.exitDelay = o.template.exitQueue.delayFrames;
      if (o.exitBurst > 0) o.exitBurst--;
    }
    if (s.oneShot) o.spawnOneShot--;
    this.startAutoGather(child, o);
    return true;
  }

  /**
   * DemoTrapUpdate::update: the detonation slot blows it at once; in proximity mode, any enemy
   * on the ground within TriggerDetonationRange sets it off (friends in range don't stop it when
   * AutoDetonationWithFriendsInvolved). It dies, and its slow death fires the charge.
   */
  private updateDemoTrap(o: GameObject): void {
    const d = o.template.demoTrap!;
    if (o.demoSlot === d.detonationSlot) {
      this.kill(o);
      return;
    }
    if (o.demoScan > 0) {
      o.demoScan -= ENGINE_FRAMES_PER_TICK;
      return;
    }
    if (o.demoSlot === d.manualSlot) return;
    o.demoScan = d.scanFrames;
    const r2 = d.range * d.range;
    for (const other of this.objects) {
      if (other === o || other.dead || other.containedIn || dist2(other.x, other.y, o.x, o.y) > r2) continue;
      if (d.ignoreKinds.some((k) => other.template.kindOf.has(k))) continue;
      if (!this.isEnemy(o, other)) {
        if (!d.friendlyDetonation) return;
        continue;
      }
      if (this.weaponsOf(other).primary?.damageType === 'DISARM') continue;
      if (this.isAirborne(other) || other.z > this.groundZ(other) + 1) continue;
      this.kill(o);
      return;
    }
  }

  /**
   * Object::onVeterancyLevelChanged: grant the Upgrade_Veterancy_<LEVEL> object upgrade (made by
   * UpgradeCenter in code, not INI) so TriggeredBy / ConflictsWith can react to rank.
   */
  private applyVeterancyUpgrade(o: GameObject): void {
    o.levelApplied = o.level;
    if (o.level > 0) this.applyUpgrade(o, `Upgrade_Veterancy_${['REGULAR', 'VETERAN', 'ELITE', 'HEROIC'][o.level] ?? 'HEROIC'}`);
  }

  /**
   * AutoDepositUpdate::update: every DepositTiming a built, non-neutral object pays its owner
   * DepositAmount (+ the first UpgradedBoost the player owns). The first period arms the
   * one-time InitialCaptureBonus.
   */
  private updateAutoDeposit(o: GameObject): void {
    const d = o.template.autoDeposit!;
    if (this.frame < o.depositAt) return;
    o.depositInit = true;
    o.depositAt = this.frame + d.frames;
    const player = this.players[o.owner];
    if (!player || d.amount <= 0) return;
    const boost = d.boosts.find((b) => player.upgrades.has(b.upgrade))?.amount ?? 0;
    player.money += d.amount + boost;
    this.events.push({ t: 'cash', x: o.x, y: o.y, amount: d.amount + boost });
  }

  /**
   * FireOCLAfterWeaponCooldownUpdate::update: shots on the watched slot on consecutive frames
   * make a burst; when it lapses (cooldown over and no new shot, or the slot changes) a burst of
   * MinShotsToCreateOCL or more leaves the OCL, lasting OCLLifetimePerSecond ms per second of
   * burst (capped). TriggeredBy / ConflictsWith pick the plain or upgraded module.
   */
  private updateFireOclAfterCooldown(o: GameObject): void {
    const player = this.players[o.owner];
    o.template.fireOclAfterCooldown.forEach((m, i) => {
      const st = (o.oclCooldown[i] ??= { valid: false, shots: 0, start: 0, ready: false });
      const has = (u: string): boolean => o.upgrades.has(u) || (player?.upgrades.has(u) ?? false);
      const upgradesOk = (m.triggers.length === 0 || m.triggers.some(has)) && !m.conflicts.some(has);
      // The current weapon is the slot last fired.
      const valid = o.lastFireSlot === m.slot && upgradesOk;
      if (valid) {
        // getPossibleNextShotFrame() < now: ready since an earlier frame, yet no shot came.
        if (o.lastFireFrame === this.frame - 1) {
          if (++st.shots === 1) st.start = this.frame;
        } else if (st.ready && st.shots > 0 && st.shots >= m.minShots) {
          this.fireCooldownOcl(o, m, st);
        }
      } else if (upgradesOk && st.shots > 0 && st.shots >= m.minShots) {
        this.fireCooldownOcl(o, m, st);
      }
      st.ready = this.cooldownOf(o, m.slot) <= 0;
      if (valid !== st.valid) {
        st.valid = valid;
        st.shots = 0;
        st.start = 0;
      }
    });
  }

  private fireCooldownOcl(o: GameObject, m: ThingTemplate['fireOclAfterCooldown'][number], st: { shots: number; start: number }): void {
    const seconds = ((this.frame - st.start) / SIM_HZ) * m.lifetimePerSecond * 0.001;
    const lifetime = Math.min(Math.floor(seconds * 30), m.maxFrames);
    this.powers.runOcl(m.ocl, o.owner, o.x, o.y, o, 'CREATE_AT_LOCATION', 1, lifetime);
    st.shots = 0;
    st.start = 0;
  }

  /**
   * DeployStyleAIUpdate::update: in range → unpack (UnpackTime) then fire; wanting to move →
   * recenter the turret if it must, pack (PackTime), then drive. A pack/unpack in progress
   * reverses mid-way, keeping the elapsed share. True when the requested action may go ahead.
   */
  private deployGate(o: GameObject, wantsMove: boolean, inRange: boolean): boolean {
    const d = o.template.deploy!;
    if (o.deployUntil && this.frame >= o.deployUntil) {
      if (o.deployState === 'deploy') this.setDeployState(o, 'attack');
      else if (o.deployState === 'undeploy') this.setDeployState(o, 'move');
    }
    const reverse = (to: 'deploy' | 'undeploy', total: number): void => {
      const left = o.deployUntil - this.frame;
      this.setDeployState(o, to);
      o.deployUntil = this.frame + Math.max(1, total - left);
    };
    if (inRange) {
      if (o.deployState === 'move') this.setDeployState(o, 'deploy');
      else if (o.deployState === 'undeploy' && o.deployUntil) reverse('deploy', d.unpackFrames);
      else if (o.deployState === 'align') this.setDeployState(o, 'attack');
    } else if (wantsMove) {
      if (o.deployState === 'attack') this.setDeployState(o, d.centerBeforePacking && o.template.hasTurret && Math.abs(wrapAngle(o.turretAngle)) > 0.01 ? 'align' : 'undeploy');
      else if (o.deployState === 'deploy' && o.deployUntil) reverse('undeploy', d.packFrames);
      else if (o.deployState === 'align' && Math.abs(wrapAngle(o.turretAngle)) <= 0.01) this.setDeployState(o, 'undeploy');
    }
    if (o.deployState !== 'move' && o.deployState !== 'attack') o.path = [];
    return wantsMove ? o.deployState === 'move' : !inRange || o.deployState === 'attack';
  }

  /**
   * AssaultTransportAIUpdate::aiDoCommand for player commands: members given orders leave the
   * squad; the transport forgets its assault, remembering an attack-move goal or attack intent,
   * and on stop calls everyone back in.
   */
  private assaultCommand(slot: number, cmd: Extract<Command, { ids: number[] }>): void {
    for (const o of this.owned(slot, cmd.ids)) {
      o.assaultOf = 0;
      // A player order ends a Cleanup Area job (the power itself arrives as a 'power' command).
      o.cleanArea = undefined;
      const a = o.assault;
      if (!a) continue;
      if (cmd.t === 'stop') this.retrieveAssault(o);
      for (const m of a.members) {
        const u = this.get(m.id);
        if (u) u.assaultOf = 0;
      }
      a.target = 0;
      a.members = [];
      a.freshNext = false;
      a.move = cmd.t === 'move' && cmd.attackMove ? { x: cmd.x, y: cmd.y } : undefined;
      a.attackObject = cmd.t === 'attack';
    }
  }

  /** AssaultTransportAIUpdate::retrieveMembers: everyone outside climbs back in. */
  private retrieveAssault(o: GameObject): void {
    for (const m of o.assault!.members) {
      const u = this.get(m.id);
      if (u && !u.dead && !u.containedIn && u.order.kind !== 'enter') this.setOrder(u, { kind: 'enter', target: o.id });
    }
  }

  /**
   * AssaultTransportAIUpdate::update: passengers become members; with a designated target (set
   * by firing the DEPLOY weapon) healthy veterans pile out and attack it, wounded ones come back
   * in to heal; without one an attack-move resumes, or an attack order recalls the squad.
   */
  private updateAssault(o: GameObject): void {
    const a = o.assault!;
    a.members = a.members.filter((m) => {
      const u = this.get(m.id);
      const keep = u !== undefined && !u.dead && u.assaultOf === o.id;
      if (!keep && u) u.assaultOf = 0;
      return keep;
    });
    for (const id of o.passengers) {
      if (a.members.length >= 8 || a.members.some((m) => m.id === id)) continue;
      const u = this.get(id);
      if (!u) continue;
      u.assaultOf = o.id;
      a.members.push({ id, fresh: a.freshNext });
    }
    a.freshNext = true;
    // isAttackPointless: attacking with only fresh members aboard.
    if (o.order.kind === 'attack' && a.members.every((m) => m.fresh)) {
      this.setOrder(o, { kind: 'idle' });
      return;
    }
    const target = this.get(a.target);
    const ratio = o.template.assaultTransport!.healRatio;
    if (target && !target.dead) {
      for (const m of a.members) {
        const u = this.get(m.id)!;
        const wounded = u.health / u.maxHealth < ratio;
        if (u.containedIn === o.id && u.health >= u.maxHealth && !m.fresh) {
          o.passengers = o.passengers.filter((id) => id !== u.id);
          this.placeOutside(o, u, datan2(target.y - o.y, target.x - o.x));
        }
        if (u.containedIn) continue;
        if (wounded) {
          if (u.order.kind !== 'enter') this.setOrder(u, { kind: 'enter', target: o.id });
        } else if (!u.moving && !(u.order.kind === 'attack' && u.order.target === target.id)) {
          this.setOrder(u, { kind: 'attack', target: target.id, auto: false });
        }
      }
    } else if (a.move && !(o.order.kind === 'move' && o.order.attackMove) && o.order.kind !== 'attack') {
      this.setOrder(o, { kind: 'move', x: a.move.x, y: a.move.y, attackMove: true });
    } else if (a.attackObject) {
      this.retrieveAssault(o);
    }
  }

  /** AssaultTransportAIUpdate::giveFinalOrders: the squad carries on the player's order alone. */
  private assaultFinalOrders(o: GameObject): void {
    const a = o.assault!;
    const target = this.get(a.target);
    for (const m of a.members) {
      const u = this.get(m.id);
      if (!u || u.dead) continue;
      u.assaultOf = 0;
      if (a.attackObject && target && !target.dead) this.setOrder(u, { kind: 'attack', target: target.id, auto: false });
      else if (a.move) this.setOrder(u, { kind: 'move', x: a.move.x, y: a.move.y, attackMove: true });
    }
  }

  /**
   * OCLUpdate::update: the first built frame starts the timer; each time it runs out the OCL is
   * made (the Drop Zone's cargo plane flies in from the nearest edge) and a new delay is drawn.
   */
  private updateOclTimer(o: GameObject): void {
    const u = o.template.oclUpdate!;
    if (o.owner < 0 || this.frame < o.oclNext) return;
    const first = o.oclNext === 0;
    this.resetOclTimer(o);
    if (!first) this.powers.runOcl(u.ocl, o.owner, o.x, o.y, o, u.atEdge ? 'CREATE_AT_EDGE_NEAR_SOURCE' : 'CREATE_AT_LOCATION', 0);
  }

  /** OCLUpdate::setNextCreationFrame (also what sabotage calls). */
  private resetOclTimer(o: GameObject): void {
    const u = o.template.oclUpdate!;
    o.oclNext = this.frame + u.minFrames + Math.floor(this.rng.next() * (u.maxFrames - u.minFrames + 1));
  }

  /**
   * EMPUpdate::doDisableAttack: vehicles, faction structures and spawners in EffectRadius are
   * DISABLED_EMP for DisabledDuration; aircraft in the sky fall (EMP_HARDENED ones shrug it off).
   */
  private empPulse(o: GameObject): void {
    const e = o.template.emp!;
    const r2 = e.radius * e.radius;
    for (const v of this.objects) {
      if (v === o || v.dead || v.containedIn) continue;
      const dz = v.z - o.z;
      if (dist2(v.x, v.y, o.x, o.y) + dz * dz > r2 + this.radiusOf(v) ** 2) continue;
      const k = v.template.kindOf;
      if (e.requiredKinds.length && !e.requiredKinds.every((x) => k.has(x))) continue;
      if (e.forbiddenKinds.some((x) => k.has(x))) continue;
      if (e.spareOwnBuildings && v.template.isStructure && v.owner === o.owner) continue;
      if (!k.has('VEHICLE') && !v.template.isStructure && !k.has('SPAWNS_ARE_THE_WEAPONS')) continue;
      if (k.has('AIRCRAFT') && this.isAirborne(v) && v.z > terrainHeight(this.map, v.x, v.y) + 10) {
        if (!k.has('EMP_HARDENED')) this.kill(v, 'NORMAL');
        continue;
      }
      if (v.template.isStructure && v.owner < 0) continue;
      if (e.spareAllies && this.allied(v.owner, o.owner)) continue;
      v.disabledUntil = Math.max(v.disabledUntil, this.frame + e.disabledFrames);
      v.empUntil = Math.max(v.empUntil, this.frame + e.disabledFrames);
    }
  }

  /**
   * GrantStealthBehavior::update: the ring grows RadiusGrowRate per engine frame; own units of
   * the listed kinds inside it that can stealth get StealthUpdate::receiveGrant (permanent).
   * At FinalRadius it scans once more and the marker goes away. True when it removed itself.
   */
  private updateGrantStealth(o: GameObject): boolean {
    const g = o.template.grantStealth!;
    const radius = Math.min(g.final, g.start + g.rate * ENGINE_FRAMES_PER_TICK * (this.frame - o.bornFrame + 1));
    const r2 = radius * radius;
    for (const u of this.objects) {
      if (u === o || u.dead || !this.allied(u.owner, o.owner) || dist2(u.x, u.y, o.x, o.y) > r2) continue;
      if (!g.kinds.some((k) => u.template.kindOf.has(k)) || !u.template.stealth) continue;
      u.stealthEnabled = true;
      u.stealthDelay = 0;
      u.stealthGrantedByPower = true;
      for (const id of u.passengers) {
        const rider = this.get(id);
        if (rider?.template.stealth) { rider.stealthEnabled = true; rider.stealthGrantedByPower = true; }
      }
    }
    if (radius < g.final) return false;
    this.kill(o, 'REMOVED', true);
    return true;
  }

  /**
   * BunkerBusterBehavior::bustTheBunker: with UpgradeRequired, a bustable container the missile
   * was aimed at (garrison, tunnel) throws everyone out, each hit by the occupant weapon's
   * damage (100); then DetonationFX and the shockwave weapon at the target.
   */
  private bustTheBunker(p: Projectile): void {
    const bb = p.template.bunkerBuster!;
    if (bb.upgrade && !this.players[p.owner]?.upgrades.has(bb.upgrade)) return;
    const target = this.get(p.victim);
    const at = target && !target.dead ? target : undefined;
    const kind = at?.template.container?.kind;
    if (at && (kind === 'garrison' || kind === 'tunnel') && !at.template.container?.overlord) {
      const ow = this.templates.weapon(bb.occupantWeapon);
      const riders = [...this.passengersOf(at)].map((id) => this.get(id)).filter((u): u is GameObject => u !== undefined && !u.dead);
      if (ow) {
        this.evacuate(at);
        for (const u of riders) this.damage(u, 100, ow.damageType, p.owner, p.shooter, ow.deathType, ow.damageStatus);
      } else {
        for (const u of riders) this.kill(u, 'NORMAL');
      }
    }
    const fx = at ?? { x: p.x, y: p.y, z: p.z };
    if (bb.fx) this.events.push({ t: 'fx', fx: bb.fx, x: fx.x, y: fx.y, z: fx.z });
    const sw = this.templates.weapon(bb.shockwave);
    if (sw) this.detonate(sw, p.owner, fx.x, fx.y, p.shooter);
  }

  /** NeutronBlastBehavior::onDie uses center distance and clears actual passengers, including tunnels. */
  private neutronBlast(blast: NonNullable<ThingTemplate['neutronBlast']>, owner: number, x: number, y: number): void {
    for (const o of [...this.objects]) {
      if (o.dead || o.containedIn || dist2(x, y, o.x, o.y) > blast.radius ** 2) continue;
      if (!blast.allies && this.allied(owner, o.owner)) continue;
      const kinds = o.template.kindOf;
      if (!blast.air && (kinds.has('AIRCRAFT') || this.isAirborneTarget(o))) continue;
      if (kinds.has('INFANTRY')) { this.kill(o); continue; }
      for (const id of [...this.passengersOf(o)]) {
        const passenger = this.get(id);
        if (passenger) this.kill(passenger);
      }
      if (!o.dead && kinds.has('VEHICLE') && !kinds.has('DRONE')) {
        if (kinds.has('CLIFF_JUMPER')) this.kill(o);
        else this.makeUnmanned(o);
      }
    }
  }

  private makeUnmanned(o: GameObject): void {
    o.unmanned = true;
    this.cancelProduction(o);
    this.captureContainer(o, -1);
    o.waypoints = undefined;
    this.setOrder(o, { kind: 'idle' });
    const from = o.owner;
    o.owner = -1;
    this.events.push({ t: 'captured', id: o.id, from, to: -1 });
  }

  /** LeafletDropBehavior::doDisableAttack: enemy infantry and vehicles in range stop fighting. */
  private leafletDrop(o: GameObject): void {
    const l = o.template.leaflet!;
    const r2 = l.radius * l.radius;
    for (const v of this.objects) {
      if (v === o || v.dead || v.containedIn || dist2(v.x, v.y, o.x, o.y) > r2) continue;
      if (!v.template.kindOf.has('INFANTRY') && !v.template.kindOf.has('VEHICLE')) continue;
      if (!this.isEnemy(o, v)) continue;
      v.disabledUntil = Math.max(v.disabledUntil, this.frame + l.disabledFrames);
      v.empUntil = Math.max(v.empUntil, this.frame + l.disabledFrames);
    }
  }

  /**
   * SpectreGunshipDeploymentUpdate::initiateIntentToDoSpecialPower: the gunship appears beyond
   * the chosen map edge (pushed out by its orbit radius), at cruise height, facing the target.
   */
  deploySpectre(source: GameObject, name: string, ex: number, ey: number, x: number, y: number): void {
    const t = this.templates.thing(name);
    if (!t?.spectre) return;
    const d = dhypot(x - ex, y - ey) || 1;
    const k = (d + t.spectre.orbitRadius) / d;
    const sx = x - (x - ex) * k;
    const sy = y - (y - ey) * k;
    const g = this.spawn(t, source.owner, sx, sy, datan2(y - sy, x - sx), 1);
    g.z = terrainHeight(this.map, x, y) + (this.locomotorOf(g)?.preferredHeight || AIR_DEFAULT_HEIGHT);
    g.spectre = { status: 'inserting', cx: x, cy: y, rx: x, ry: y, gx: x, gy: y, sx: x, sy: y, escape: 0, counter: 0, gatNext: 0, exitX: 0, exitY: 0 };
    g.modelFlags.add('JETAFTERBURNER');
  }

  /**
   * SpectreGunshipUpdate::update: fly the insertion/orbit point (perigee blended with its
   * perpendicular by OrbitInsertionSlope, at GunshipOrbitRadius); inside that radius start
   * orbiting for OrbitTime. Every HowitzerFiringRate pick the nearest visible enemy in the
   * reticle that isn't under the ship; the gattling strafes its aim point toward it by
   * StrafingIncrement per shot, and once it has sat on target for HowitzerFollowLag the howitzer
   * fires there (± RandomOffsetForHowitzer). Then it leaves along its heading and is removed off map.
   */
  private updateSpectre(o: GameObject): void {
    const s = o.spectre!;
    const d = o.template.spectre!;
    const loco = this.locomotorOf(o);
    const now = this.frame * ENGINE_FRAMES_PER_TICK + 1;
    if (s.status === 'departing') {
      if (loco) this.fly(o, loco, s.exitX, s.exitY, 10);
      if (o.x < -50 || o.y < -50 || o.x > this.map.playableWidth + 50 || o.y > this.map.playableHeight + 50) this.kill(o, 'REMOVED', true);
      return;
    }
    let px = o.x - s.cx;
    let py = o.y - s.cy;
    const dist = dhypot(px, py) || 1;
    px /= dist;
    py /= dist;
    const n1 = d.slope;
    const n2 = 1 - n1;
    const satX = s.cx + (px * n1 - py * n2) * d.orbitRadius;
    const satY = s.cy + (py * n1 + px * n2) * d.orbitRadius;
    if (loco) this.fly(o, loco, satX, satY, 5);
    // Keep the reticle inside the attack area.
    const limit = d.attackRadius - d.reticle;
    const ox = s.cx - s.rx;
    const oy = s.cy - s.ry;
    const ol = dhypot(ox, oy);
    if (ol > limit) {
      s.rx = s.cx - (ox / ol) * limit;
      s.ry = s.cy - (oy / ol) * limit;
    }
    if (s.status === 'inserting') {
      if (dist < d.orbitRadius) {
        s.status = 'orbiting';
        s.escape = now + d.orbitFrames;
        o.modelFlags.delete('JETAFTERBURNER');
        o.modelFlags.add('DOOR_1_OPENING');
      }
      return;
    }
    if (now >= s.escape) {
      s.status = 'departing';
      s.exitX = o.x + dcos(o.angle) * 99999;
      s.exitY = o.y + dsin(o.angle) * 99999;
      o.modelFlags.delete('DOOR_1_OPENING');
      o.modelFlags.add('DOOR_1_CLOSING');
      o.modelFlags.add('JETAFTERBURNER');
      return;
    }
    const gat = this.templates.thing(d.gattling);
    const gw = gat?.primary;
    let victim: GameObject | undefined;
    // Engine: frame % HowitzerFiringRate < 1, checked on both engine frames of this sim frame.
    const tick = (this.frame * ENGINE_FRAMES_PER_TICK) % d.howitzerRate < ENGINE_FRAMES_PER_TICK;
    if (tick) {
      [s.sx, s.sy] = [s.rx, s.ry];
      let best = Infinity;
      for (const e of this.objects) {
        if (e.dead || e.containedIn || !this.appearsEnemy(o, e) || !this.canSee(o, e) || e.template.immortal || e.mine) continue;
        const dd = dist2(e.x, e.y, s.rx, s.ry);
        const reach = d.reticle + this.radiusOf(e);
        if (dd > reach * reach || dd >= best) continue;
        // isFairDistanceFromShip: nothing right under the gunship.
        if (dist2(e.x, e.y, o.x, o.y) <= (d.orbitRadius * 0.75) ** 2) continue;
        best = dd;
        victim = e;
      }
      if (s.counter > d.followLag && d.howitzer) {
        const hw = this.templates.weapon(d.howitzer);
        if (hw) {
          const off = d.randomOffset;
          this.fire(o, hw, undefined, { x: s.gx + (this.rng.next() * 2 - 1) * off, y: s.gy + (this.rng.next() * 2 - 1) * off });
          this.unitSound(o, 'HowitzerFire');
        }
      }
      if (victim) [s.sx, s.sy] = [victim.x, victim.y];
    }
    // The gattling fires every DelayBetweenShots, walking its aim toward the target.
    if (gw && now >= s.gatNext) {
      s.gatNext = now + Math.max(1, Math.round(gw.delayFrames * ENGINE_FRAMES_PER_TICK));
      const dx = s.sx - s.gx;
      const dy = s.sy - s.gy;
      const dl = dhypot(dx, dy);
      if (dl < d.strafe) {
        [s.gx, s.gy] = [s.sx, s.sy];
        s.counter++;
      } else {
        s.counter = 0;
        s.gx += (dx / dl) * d.strafe;
        s.gy += (dy / dl) * d.strafe;
      }
      const hit = victim && dist2(victim.x, victim.y, s.gx, s.gy) < 10 * 10 ? victim : this.objects.find((e) => !e.dead && this.isEnemy(o, e) && dist2(e.x, e.y, s.gx, s.gy) < this.radiusOf(e) ** 2);
      this.fire(o, gw, hit, { x: s.gx, y: s.gy });
    }
  }

  /**
   * NeutronMissileUpdate::projectileFireAtObjectOrPosition + doLaunch: the missile leaves the
   * silo pointing straight up, aimed at a point TargetFromDirectlyAbove over the target.
   */
  launchNeutron(source: GameObject, w: WeaponTemplate, x: number, y: number): void {
    const t = w.projectile ? this.templates.thing(w.projectile) : undefined;
    if (!t?.neutron) return;
    // NeutronMissileUpdate::doLaunch attaches to the open silo's pristine launch bone.
    const offset = this.templates.bone(source.template.name, 'launch.primary.0') ?? [0, 0, 0];
    const c = dcos(source.angle), s = dsin(source.angle);
    const m = this.spawn(t, source.owner, source.x + offset[0] * c - offset[1] * s, source.y + offset[0] * s + offset[1] * c, source.angle, 1);
    const ground = terrainHeight(this.map, x, y);
    m.z = source.z + offset[2];
    m.neutron = {
      vx: 0, vy: 0, vz: 0, dx: 0, dy: 0, dz: 1,
      noTurnLeft: t.neutron.initialDist,
      tx: x, ty: y, tz: ground, ix: x, iy: y, iz: ground + t.neutron.targetAbove,
      reached: t.neutron.targetAbove <= 0,
      launch: this.frame * ENGINE_FRAMES_PER_TICK, h0: m.z, exhaust: w.exhaust,
    };
    // NeutronMissileUpdate DeliveryDecal: the target ring until the missile comes down.
    const nmu = t.block.modules('NeutronMissileUpdate')[0];
    const ring = nmu?.blocks('DeliveryDecal')[0]?.block;
    if (ring) this.events.push({ t: 'decal', owner: source.owner, x, y, radius: nmu!.num('DeliveryDecalRadius', 0), decal: ring, frames: 0, whileId: m.id });
    if (t.neutron.launchFx) this.events.push({ t: 'fx', fx: t.neutron.launchFx, owner: m.owner, x: m.x, y: m.y, z: m.z });
    if (t.neutron.ignitionFx) this.events.push({ t: 'fx', fx: t.neutron.ignitionFx, owner: m.owner, x: m.x, y: m.y, z: m.z });
  }

  /**
   * NeutronMissileUpdate::doAttack per engine frame: thrust RelativeSpeed along the heading
   * against ForwardDamping; no turning for the first DistanceToTravelBeforeTurning, then turn
   * (MaxTurnRate) toward the point above the target and, once there, straight down at half
   * speed. SpecialSpeedTime scripts the climb out of the silo. HeightDieUpdate ends it at
   * TargetHeight while falling; the NeutronMissileSlowDeathBehavior blasts follow.
   */
  private updateNeutron(o: GameObject): void {
    const n = o.neutron!;
    const d = o.template.neutron!;
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
      const now = this.frame * ENGINE_FRAMES_PER_TICK + sub;
      if (!n.reached) {
        const r = Math.max(4, this.radiusOf(o));
        if ((o.x - n.ix) ** 2 + (o.y - n.iy) ** 2 + (o.z - n.iz) ** 2 <= r * r) {
          n.reached = true;
          [o.x, o.y, o.z] = [n.ix, n.iy, n.iz];
          const v = dhypot(n.vx, n.vy, n.vz);
          [n.vx, n.vy, n.vz] = [0, 0, -v * 0.5];
        }
      }
      const speed = d.speed * (d.targetAbove && n.reached ? 0.5 : 1);
      if (n.noTurnLeft <= 0) {
        const [gx, gy, gz] = n.reached ? [n.tx, n.ty, n.tz] : [n.ix, n.iy, n.iz];
        let ox = gx - o.x;
        let oy = gy - o.y;
        let oz = gz - o.z;
        const ol = dhypot(ox, oy, oz) || 1;
        [ox, oy, oz] = [ox / ol, oy / ol, oz / ol];
        const c = Math.max(-1, Math.min(1, n.dx * ox + n.dy * oy + n.dz * oz));
        const angle = dacos(c);
        if (angle <= d.maxTurn) [n.dx, n.dy, n.dz] = [ox, oy, oz];
        else {
          // Rotate the heading toward the goal by MaxTurnRate (slerp on the unit sphere).
          const k = dsin(d.maxTurn) / dsin(angle);
          const j = dcos(d.maxTurn) - c * k;
          [n.dx, n.dy, n.dz] = [n.dx * j + ox * k, n.dy * j + oy * k, n.dz * j + oz * k];
        }
      }
      n.vx += speed * n.dx - d.damping * n.vx;
      n.vy += speed * n.dy - d.damping * n.vy;
      n.vz += speed * n.dz - d.damping * n.vz;
      const elapsed = now - n.launch;
      if (d.specialFrames > 0 && elapsed < d.specialFrames) {
        const frac = elapsed / d.specialFrames;
        const z = n.h0 + ((d.specialAccel * frac) ** 2 / d.specialAccel) * d.specialHeight;
        [n.vx, n.vy, n.vz] = [0, 0, z - o.z];
      }
      const px = o.x;
      const py = o.y;
      const pz = o.z;
      o.x += n.vx;
      o.y += n.vy;
      o.z += n.vz;
      if (n.noTurnLeft > 0) n.noTurnLeft -= dhypot(o.x - px, o.y - py, o.z - pz);
      o.angle = datan2(n.dy, n.dx);
      const ground = terrainHeight(this.map, o.x, o.y);
      if (elapsed >= d.dieDelay && n.vz < 0 && o.z - ground <= d.dieHeight) {
        o.z = ground;
        this.startNuke(o);
        this.kill(o, 'REMOVED', true);
        return;
      }
    }
  }

  /** NeutronMissileSlowDeathBehavior activation: FXList at ground zero and the blast schedule. */
  private startNuke(o: GameObject): void {
    const b = o.template.nukeBlast;
    if (!b) return;
    const start = this.frame * ENGINE_FRAMES_PER_TICK;
    if (b.fx) this.events.push({ t: 'fx', fx: b.fx, x: o.x, y: o.y, z: o.z });
    const lo = Math.floor(0.35 * b.destructionFrames);
    const hi = Math.floor(0.65 * b.destructionFrames);
    this.nukes.push({
      x: o.x, y: o.y, z: o.z, owner: o.owner, start,
      blastDone: b.blasts.map(() => false), scorchDone: b.blasts.map(() => false),
      oclAt: start + lo + Math.floor(this.rng.next() * (hi - lo + 1)), ocl: b.midpointOcl, template: o.template,
    });
  }

  /**
   * NeutronMissileSlowDeathBehavior::update/doBlast: each blast hits everything within
   * OuterRadius (full MaxDamage inside InnerRadius, falling off to MinDamage), EXPLOSION /
   * EXPLODED; scorch passes mark things BURNED; the MIDPOINT OCL leaves the radiation field.
   */
  private updateNukes(): void {
    if (!this.nukes.length) return;
    const now = this.frame * ENGINE_FRAMES_PER_TICK + 1;
    for (const k of this.nukes) {
      const b = k.template.nukeBlast!;
      b.blasts.forEach((bl, i) => {
        if (!k.blastDone[i] && now - k.start > bl.delay) {
          k.blastDone[i] = true;
          for (const v of this.objects) {
            if (v.dead || v.containedIn) continue;
            if (dist2(v.x, v.y, k.x, k.y) > bl.outer * bl.outer) continue;
            const dd = dhypot(v.x - k.x, v.y - k.y, v.z - k.z);
            const amount = dd <= bl.inner ? bl.max : Math.max(bl.min, bl.max * (1 - (dd - bl.inner) / (bl.outer - bl.inner + 0.01)));
            if (amount) this.damage(v, amount, 'EXPLOSION', k.owner, 0, 'EXPLODED');
          }
        }
        if (!k.scorchDone[i] && now - k.start > bl.scorchDelay) {
          k.scorchDone[i] = true;
          for (const v of this.objects) {
            if (!v.dead && dist2(v.x, v.y, k.x, k.y) <= bl.outer * bl.outer) v.modelFlags.add('BURNED');
          }
        }
      });
      if (k.ocl && now >= k.oclAt) {
        this.powers.runOcl(k.ocl, k.owner, k.x, k.y, undefined, 'CREATE_AT_LOCATION', 1);
        k.ocl = undefined;
      }
    }
    this.nukes = this.nukes.filter((k) => now - k.start <= k.template.nukeBlast!.destructionFrames || k.ocl);
  }

  /**
   * MissileLauncherBuildingUpdate::update: the doors start opening DoorOpenTime before the power
   * is ready and stand open while it is; firing waits DoorWaitOpenTime, then closes over
   * DoorCloseTime (at most half the time to the next launch). Model conditions DOOR_1_*.
   */
  private updateMissileSilo(o: GameObject): void {
    const l = o.template.missileLauncher!;
    const p = this.templates.specialPower(l.power);
    if (!p || !this.powers.available(o, l.power)) return;
    const now = this.frame * ENGINE_FRAMES_PER_TICK;
    const ready = this.powers.readyFrame(o, p) * ENGINE_FRAMES_PER_TICK;
    if (o.siloTimeout && now > o.siloTimeout) this.setSiloState(o, o.siloNext);
    if (o.siloState !== 'open' && now >= ready) this.setSiloState(o, 'open');
    else if (o.siloState === 'closed' && now >= ready - l.openFrames) this.setSiloState(o, 'opening');
  }

  /** MissileLauncherBuildingUpdate::switchToState. */
  setSiloState(o: GameObject, s: GameObject['siloState']): void {
    const l = o.template.missileLauncher!;
    const now = this.frame * ENGINE_FRAMES_PER_TICK;
    for (const f of ['DOOR_1_OPENING', 'DOOR_1_WAITING_OPEN', 'DOOR_1_WAITING_TO_CLOSE', 'DOOR_1_CLOSING']) o.modelFlags.delete(f);
    o.siloTimeout = 0;
    const fx = (name: string | undefined): void => {
      if (name) this.events.push({ t: 'fx', fx: name, x: o.x, y: o.y, z: o.z });
    };
    if (s === 'opening') {
      o.modelFlags.add('DOOR_1_OPENING');
      const power = this.templates.specialPower(l.power);
      o.siloTimeout = power ? this.powers.readyFrame(o, power) * ENGINE_FRAMES_PER_TICK - 1 : now + l.openFrames;
      o.siloNext = 'open';
      fx(l.fx.opening);
    } else if (s === 'open') {
      o.modelFlags.add('DOOR_1_WAITING_OPEN');
      fx(l.fx.open);
    } else if (s === 'waiting') {
      o.modelFlags.add('DOOR_1_WAITING_TO_CLOSE');
      o.siloTimeout = now + l.waitFrames;
      o.siloNext = 'closing';
      fx(l.fx.waiting);
    } else if (s === 'closing') {
      o.modelFlags.add('DOOR_1_CLOSING');
      const p = this.templates.specialPower(l.power);
      const delta = p ? this.powers.readyFrame(o, p) * ENGINE_FRAMES_PER_TICK - now : l.closeFrames * 2;
      o.siloTimeout = now + Math.min(l.closeFrames, Math.floor(delta / 2));
      o.siloNext = 'closed';
      fx(l.fx.closing);
    } else {
      fx(l.fx.closed);
    }
    o.siloAnimationFrames = Math.max(0, o.siloTimeout - now);
    o.siloState = s;
  }

  /** Attack nugget (OCL): the source attacks the point with NumberOfShots on the given slot. */
  orderAttackPosition(o: GameObject, x: number, y: number, slot: number, shots: number): void {
    this.setOrder(o, { kind: 'attackPos', x, y, lockedSlot: slot, shotsLeft: shots });
  }

  /** A payload bomb leaves the transport `height` above the ground and falls on its own. */
  dropBomb(o: GameObject, height: number, tx: number, ty: number): void {
    o.dieAt = 0;
    o.z = terrainHeight(this.map, o.x, o.y) + height;
    o.bomb = { vz: 0, tx, ty };
  }

  /**
   * PhysicsBehavior (gravity with AerodynamicFriction), SmartBombTargetHomingUpdate (blend the
   * position toward the target while well above ground) and HeightDieUpdate (die at
   * TargetHeight), per engine frame.
   */
  private updateBomb(o: GameObject): void {
    const d = o.template.dropBomb!;
    const b = o.bomb!;
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
      const ground = terrainHeight(this.map, o.x, o.y);
      if (d.correction !== undefined && o.z - ground > 10) {
        o.x = b.tx * (1 - d.correction) + o.x * d.correction;
        o.y = b.ty * (1 - d.correction) + o.y * d.correction;
      }
      b.vz += GRAVITY_PER_FRAME - b.vz * d.aero;
      o.z += b.vz;
      o.vz = b.vz * 30;
      if (o.z - terrainHeight(this.map, o.x, o.y) <= d.targetHeight) {
        o.bomb = undefined;
        this.kill(o);
        return;
      }
    }
  }

  /** DeliverPayload PutInContainer: the payload rides a parachute down from the drop height. */
  startParachute(o: GameObject, chuteT: ThingTemplate, z: number, landX = o.x, landY = o.y): void {
    const chute = this.spawn(chuteT, o.owner, o.x, o.y, o.angle, 1);
    // Too close to the ground to open: fudge the start up so the chute still opens.
    const ground = terrainHeight(this.map, o.x, o.y);
    chute.z = ground + Math.max(z, 2 * (chuteT.parachuteOpenDist ?? 0));
    o.z = chute.z;
    o.para = { chute: chute.id, open: false, startZ: o.z, vz: 0, lx: landX, ly: landY };
    o.modelFlags.add('FREEFALL');
    this.setOrder(o, { kind: 'idle' });
  }

  /**
   * ParachuteContain::update with its locomotors, per engine frame: free fall (Gravity) until
   * ParachuteOpenDist below the start, then the canopy opens (PARACHUTING): lift eases the fall to
   * SpeedLimitZ 15/s while it steers (60/s) to its landing spot. On the ground the rider is let
   * out and the parachute removed.
   */
  private updateParachute(o: GameObject): void {
    const p = o.para!;
    const chute = this.get(p.chute);
    const openDist = chute?.template.parachuteOpenDist ?? 25;
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
      if (!p.open && p.startZ - o.z >= openDist) {
        p.open = true;
        o.modelFlags.delete('FREEFALL');
        o.modelFlags.add('PARACHUTING');
        if (chute) chute.modelFlags.add('PARACHUTING');
      }
      p.vz += GRAVITY_PER_FRAME;
      if (p.open) {
        // Lift (100/s²) holds the descent at SpeedLimitZ.
        p.vz = Math.max(p.vz, -15 / 30);
        const dx = p.lx - o.x;
        const dy = p.ly - o.y;
        const d = dhypot(dx, dy);
        const step = Math.min(d, 60 / 30);
        if (d > 1e-3) {
          o.x += (dx / d) * step;
          o.y += (dy / d) * step;
        }
      }
      o.z += p.vz;
      const ground = terrainHeight(this.map, o.x, o.y);
      if (chute) {
        chute.x = o.x;
        chute.y = o.y;
        chute.z = o.z;
      }
      if (o.z <= ground) {
        o.z = ground;
        o.para = undefined;
        o.modelFlags.delete('FREEFALL');
        o.modelFlags.delete('PARACHUTING');
        // onRemoving: the rider comes out idle (orders given in the air are dropped).
        this.setOrder(o, { kind: 'idle' });
        // The chute is killed so its SlowDeath (collapse and sink) plays.
        if (chute) this.kill(chute);
        // Landing off the map or on impassable ground (cliff, water) is fatal.
        if (this.grid.isCliff(this.grid.cellOf(o.x, o.y))) this.kill(o);
        return;
      }
    }
  }

  /** CleanupAreaPower: drive to the point and clean hazards within MaxMoveDistanceFromLocation of it. */
  startCleanupArea(o: GameObject, x: number, y: number): void {
    o.cleanArea = { x, y, range: o.template.cleanupArea?.maxMove ?? 0 };
    o.cleanTarget = 0;
    o.cleanScan = 0;
    this.setOrder(o, { kind: 'move', x, y, attackMove: false });
  }

  /**
   * CleanupHazardUpdate::update: every ScanRate pick the closest CLEANUP_HAZARD within
   * ScanRange (of the unit, or of the Cleanup Area point widened by its roam range) and, when
   * idle, attack it with the locked cleanup weapon; an area job walks back to its point when
   * nothing is left and ends within 25 of it.
   */
  private updateCleanup(o: GameObject): void {
    const c = o.template.cleanupHazard!;
    if (o.cleanScan > 0) {
      o.cleanScan--;
      this.cleanupFire(o);
      return;
    }
    o.cleanScan = c.scanFrames;
    if (this.scanCleanup(o)) {
      this.cleanupFire(o);
    } else if (o.cleanArea && (o.order.kind === 'idle' || o.order.kind === 'attack')) {
      if (dist2(o.x, o.y, o.cleanArea.x, o.cleanArea.y) < 25 * 25) o.cleanArea = undefined;
      else this.setOrder(o, { kind: 'move', x: o.cleanArea.x, y: o.cleanArea.y, attackMove: false });
    }
  }

  private scanCleanup(o: GameObject): GameObject | undefined {
    const c = o.template.cleanupHazard!;
    const cx = o.cleanArea ? o.cleanArea.x : o.x;
    const cy = o.cleanArea ? o.cleanArea.y : o.y;
    const r = c.scanRange + (o.cleanArea?.range ?? 0);
    let best: GameObject | undefined;
    let bestD = r * r;
    for (const h of this.objects) {
      if (h.dead || !h.template.kindOf.has('CLEANUP_HAZARD')) continue;
      const d = dist2(h.x, h.y, cx, cy);
      if (d <= bestD) {
        bestD = d;
        best = h;
      }
    }
    o.cleanTarget = best?.id ?? 0;
    return best;
  }

  /** CleanupHazardUpdate::fireWhenReady: an idle cleaner attacks its hazard with the locked slot. */
  private cleanupFire(o: GameObject): void {
    const c = o.template.cleanupHazard!;
    let target = this.get(o.cleanTarget);
    if (target?.dead) target = undefined;
    const w = [this.weaponsOf(o).primary, this.weaponsOf(o).secondary, this.weaponsOf(o).tertiary][c.slot];
    if (!w) return;
    if (target) {
      const inRange = dist2(o.x, o.y, target.x, target.y) < this.rangeOf(o, w) ** 2;
      if (!inRange && o.cleanInRange && !o.cleanArea) {
        // Drifted out of range: rescan soon, don't chase this one.
        o.cleanInRange = false;
        o.cleanTarget = 0;
        o.cleanScan = Math.floor(this.rng.next() * 4);
        return;
      }
      o.cleanInRange = inRange;
    }
    if (target && (o.order.kind === 'idle' || (o.cleanArea && o.order.kind === 'move' && dist2(o.x, o.y, o.cleanArea.x, o.cleanArea.y) < (o.cleanArea.range + c.scanRange) ** 2))) {
      this.setOrder(o, { kind: 'attack', target: target.id, auto: false, lockedSlot: c.slot });
    }
  }

  /** Plays one of the object's UnitSpecificSounds (Deploy, Undeploy, ...) where it stands. */
  private unitSound(o: GameObject, key: string): void {
    const event = o.template.block.blocks('UnitSpecificSounds')[0]?.block.get(key)?.trim();
    if (event) this.events.push({ t: 'sound', event, x: o.x, y: o.y, z: o.z, owner: o.owner });
  }

  /** DeployStyleAIUpdate::setMyState: timers and the UNPACKING / DEPLOYED / PACKING conditions. */
  private setDeployState(o: GameObject, s: GameObject['deployState']): void {
    const d = o.template.deploy!;
    o.deployState = s;
    o.deployUntil = 0;
    o.modelFlags.delete('UNPACKING');
    o.modelFlags.delete('PACKING');
    if (s === 'deploy') {
      o.modelFlags.add('UNPACKING');
      o.deployUntil = this.frame + d.unpackFrames;
      this.unitSound(o, 'Deploy');
    } else if (s === 'undeploy') {
      o.modelFlags.delete('DEPLOYED');
      o.modelFlags.add('PACKING');
      o.deployUntil = this.frame + d.packFrames;
      this.unitSound(o, 'Undeploy');
    } else if (s === 'attack') {
      o.modelFlags.add('DEPLOYED');
    }
  }

  /** SpawnBehavior::onSpawnDeath: queue the replacement and forget the slave. */
  private onSpawnDeath(o: GameObject): void {
    const m = this.get(o.spawner);
    o.spawner = 0;
    if (!m || !m.template.spawn || !m.spawnIds.includes(o.id)) return;
    m.spawnTimes.push(m.template.spawn.replaceFrames + this.frame * ENGINE_FRAMES_PER_TICK + 1);
    m.spawnIds = m.spawnIds.filter((id) => id !== o.id);
    // AggregateHealth: the nexus is nothing without its mob.
    if (m.template.spawn.aggregateHealth && m.spawnIds.length === 0) this.kill(m, 'REMOVED', true);
  }

  /**
   * SpawnBehavior::computeAggregateStates: the spawner is masked (never targeted), its health is
   * the slaves' total against a full population at full health, and veterancy levels up to the
   * best of them.
   */
  private aggregateSpawnStates(o: GameObject): void {
    o.masked = true;
    let health = 0;
    let max = 0;
    let count = 0;
    for (const id of o.spawnIds) {
      const u = this.get(id);
      if (!u) continue;
      if (u.level > o.level) o.level = u.level;
      else if (u.level < o.level) u.level = o.level;
      health += u.health;
      max += u.maxHealth;
      count++;
    }
    o.health = count ? o.maxHealth * (health / ((max / count) * o.template.spawn!.count)) : 0;
  }

  /**
   * WeaponBonusUpdate::update: allies (and their passengers) within BonusRange that match the
   * kinds get doTempWeaponBonus(BonusConditionType, BonusDuration); again every BonusDelay.
   */
  private pulseWeaponBonus(o: GameObject): void {
    const w = o.template.weaponBonusPulse!;
    const now = this.frame * ENGINE_FRAMES_PER_TICK + 1;
    o.bonusPulseAt = now + w.delayFrames;
    const give = (u: GameObject): void => {
      const k = u.template.kindOf;
      if ((w.required.length && !w.required.every((x) => k.has(x))) || w.forbidden.some((x) => k.has(x))) return;
      this.tempWeaponBonus(u, w.condition, now + w.durationFrames);
    };
    for (const u of this.objects) {
      if (u.dead || u === o || u.containedIn || !this.allied(u.owner, o.owner) || u.owner < 0) continue;
      if (dist2(u.x, u.y, o.x, o.y) > w.range * w.range) continue;
      give(u);
      for (const id of this.passengersOf(u)) {
        const p = this.get(id);
        if (p) give(p);
      }
    }
  }

  /** Object::doTempWeaponBonus: replaces any other temporary bonus, and runs until `until`. */
  private tempWeaponBonus(u: GameObject, flag: string, until: number): void {
    if (u.tempBonus && u.tempBonus.flag !== flag) u.bonusFlags.delete(u.tempBonus.flag);
    u.tempBonus = { flag, until };
    u.bonusFlags.add(flag);
  }

  /**
   * StructureToppleUpdate::beginStructureTopple: fall away from the killer (±22.5°, or any way
   * without one) after Min..MaxToppleDelay.
   */
  private startTopple(o: GameObject): { dirX: number; dirY: number; delay: number } {
    const d = o.template.topple!;
    const delay = d.minDelay + Math.floor(this.rng.next() * (d.maxDelay - d.minDelay + 1));
    const attacker = this.byId.get(o.lastAttacker);
    const angle = attacker
      ? datan2(o.y - attacker.y, o.x - attacker.x) + (this.rng.next() * 2 - 1) * (Math.PI / 8)
      : this.rng.next() * Math.PI * 2;
    const dirX = dcos(angle);
    const dirY = dsin(angle);
    this.topples.push({
      x: o.x,
      y: o.y,
      facing: o.angle,
      angle,
      owner: o.owner,
      shooter: o.id,
      major: o.template.geometry.major,
      minor: o.template.geometry.box ? o.template.geometry.minor : o.template.geometry.major,
      height: o.template.geometry.height,
      startAt: this.frame * ENGINE_FRAMES_PER_TICK + 1 + delay,
      integrity: d.integrity,
      decay: d.decay,
      weapon: d.crushWeapon ? this.templates.weapon(d.crushWeapon) : undefined,
      velocity: 0,
      accumulated: 0.001,
      lastCrushed: 0,
    });
    return { dirX, dirY, delay };
  }

  /** StructureToppleUpdate::update per engine frame: tip over faster as the structure gives way. */
  private updateTopples(): void {
    for (let i = this.topples.length - 1; i >= 0; i--) {
      const t = this.topples[i]!;
      for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
        if (this.frame * ENGINE_FRAMES_PER_TICK + 1 + sub < t.startAt) continue;
        t.velocity += 0.02 * (dsin(t.accumulated) * (1 - t.integrity));
        if (t.integrity > 0) t.integrity = Math.max(0, t.integrity * t.decay);
        t.accumulated += t.velocity;
        this.crushUnderTopple(t, Math.PI / 2 - t.accumulated);
        if (t.accumulated >= Math.PI / 2) {
          this.crushUnderTopple(t, 0);
          this.topples.splice(i, 1);
          break;
        }
      }
    }
  }

  /**
   * StructureToppleUpdate::applyCrushingDamage / doDamageLine: once it is within 30° of the
   * ground, the crushing weapon goes off in 25-unit rows across the strip it is landing on.
   */
  private crushUnderTopple(t: Game['topples'][number], theta: number): void {
    if (theta > Math.PI / 6 || !t.weapon) return;
    const rel = t.facing - t.angle;
    const facingWidth = dhypot(t.major * dsin(rel), t.minor * dcos(rel)) / 2;
    const maxDistance = t.height * (1 - dsin(theta));
    const line = (j: number): void => {
      const jc = j * dcos(t.angle);
      const js = j * dsin(t.angle);
      const fire = (w: number): void => this.detonate(t.weapon!, t.owner, t.x + jc + w * dsin(t.angle), t.y + js + w * dcos(t.angle), t.shooter);
      for (let w = -facingWidth; w < facingWidth; w += 25) fire(w);
      fire(facingWidth);
    };
    let j = t.lastCrushed;
    for (; j < maxDistance; j += 25) line(j);
    line(maxDistance);
    t.lastCrushed = j;
  }

  /**
   * GameLogicDispatch MSG_SELF_DESTRUCT: with `transfer`, the first living ally takes over
   * everything (Player::transferAssetsFromThat); otherwise, or without an ally,
   * Player::killPlayer empties every container and destroys all the player's objects.
   */
  private selfDestruct(slot: number, transfer: boolean): void {
    const me = this.players[slot];
    if (!me || me.defeated) return;
    const ally = transfer ? this.players.find((p) => p.slot !== slot && !p.defeated && this.allied(p.slot, slot)) : undefined;
    const mine = this.objects.filter((o) => o.owner === slot && !o.dead);
    // m_isPlayerDead first, so RequiresLivePlayer OCLs (GLA rebuild holes) spawn nothing.
    me.defeated = true;
    if (ally) {
      ally.money += me.money;
      me.money = 0;
      for (const o of mine) o.owner = ally.slot;
    } else {
      for (const o of mine) if (o.passengers.length) this.evacuate(o);
      for (const o of this.objects.filter((x) => x.owner === slot && !x.dead)) this.kill(o);
    }
    this.events.push({ t: 'defeat', slot });
  }

  /**
   * BuildAssistant::sellObject: the building deconstructs (construction percent from 99.9 down),
   * unselectable and idle; its passengers get out, production is refunded, parked aircraft
   * and its mines are destroyed.
   */
  private startSelling(o: GameObject): void {
    if (o.sell) return;
    o.sell = { frame: this.frame * ENGINE_FRAMES_PER_TICK + 1, percent: 99.9 };
    o.unselectable = true;
    this.setOrder(o, { kind: 'idle' });
    // ProductionUpdate::cancelAndRefundAllProduction.
    this.cancelProduction(o);
    // ContainModuleInterface::onSelling (a tunnel only empties when it is the last one).
    if (o.template.container?.kind !== 'tunnel' || this.tunnelsOf(o.owner, o).length === 0) this.evacuate(o);
    for (const id of o.parkingSpaces) {
      const jet = id ? this.get(id) : undefined;
      if (jet?.jet && this.diesWithAirfield(jet)) this.kill(jet);
    }
    for (const m of this.objects) if (m.mine && m.mine.producer === o.id && !m.dead) this.kill(m, 'REMOVED', true);
  }

  /**
   * BuildAssistant::update for a sale: after FRAMES_TO_ALLOW_SCAFFOLD (1.5 s) the percent drops
   * by 100 per 3 s; at −50% the refund (RefundValue, else cost × SellPercentage) is paid and
   * the building removed without dying.
   */
  private updateSelling(o: GameObject): void {
    const sell = o.sell!;
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
      if (this.frame * ENGINE_FRAMES_PER_TICK + 1 + sub - sell.frame >= 45) sell.percent -= 100 / 90;
      if (sell.percent <= -50) {
        const player = this.players[o.owner];
        if (player) {
          const refundValue = o.template.block.num('RefundValue', 0);
          player.money += refundValue || Math.floor(this.costToBuild(o.template, o.owner) * SELL_PERCENTAGE);
        }
        this.kill(o, 'REMOVED', true);
        return;
      }
    }
  }

  /**
   * FireWeaponWhenDamagedBehavior: the weapon for the current damage state (GameData
   * thresholds 50% / 10%) goes off on the spot whenever it is ready to fire.
   */
  private fireWhenDamaged(o: GameObject, weapons: Array<string | undefined>): void {
    const ratio = o.maxHealth > 0 ? o.health / o.maxHealth : 1;
    const state = o.health <= 0 ? 3 : ratio <= 0.1 ? 2 : ratio <= 0.5 ? 1 : 0;
    const name = weapons[state];
    const w = name ? this.templates.weapon(name) : undefined;
    if (!w) return;
    o.fwdReady ??= new Map();
    if ((o.fwdReady.get(name!) ?? 0) > this.frame) return;
    o.fwdReady.set(name!, this.frame + Math.max(1, w.delayFrames));
    this.detonate(w, o.owner, o.x, o.y, o.id);
  }

  /** TechBuildingBehavior::update: CAPTURED while a player holds it, plus its PulseFX. */
  private updateTechBuilding(o: GameObject): void {
    const tb = o.template.techBuilding!;
    if (o.owner < 0) {
      o.modelFlags.delete('CAPTURED');
      return;
    }
    o.modelFlags.add('CAPTURED');
    if (tb.pulseFx && tb.pulseFrames > 0 && (this.frame * ENGINE_FRAMES_PER_TICK) % tb.pulseFrames < ENGINE_FRAMES_PER_TICK) {
      this.events.push({ t: 'fx', fx: tb.pulseFx, owner: o.owner, x: o.x, y: o.y, z: o.z });
    }
  }

  /** DynamicShroudClearingRangeUpdate constructor: the deadlines, counted down from the total time. */
  private startDynamicShroud(d: NonNullable<ThingTemplate['dynamicShroud']>): NonNullable<GameObject['dshroud']> {
    const countdown = d.shrinkDelay + d.shrinkTime;
    const growStart = countdown - d.growDelay;
    return {
      state: 'notStarted',
      countdown,
      total: Math.max(1, countdown),
      shrinkStart: countdown - d.shrinkDelay,
      growStart,
      sustain: growStart - d.growTime,
      doneAt: this.frame * ENGINE_FRAMES_PER_TICK + 1 + countdown,
      range: 0,
      changeCountdown: 0,
    };
  }

  /**
   * DynamicShroudClearingRangeUpdate::update, per engine frame: grow to the native range over
   * GrowTime, hold, shrink to FinalVision over ShrinkTime; the object's clearing range follows
   * every ChangeInterval (GrowInterval while growing).
   */
  private updateDynamicShroud(o: GameObject): void {
    const d = o.template.dynamicShroud!;
    const s = o.dshroud!;
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK && s.state !== 'sleeping'; sub++) {
      const now = this.frame * ENGINE_FRAMES_PER_TICK + 1 + sub;
      if (s.countdown <= 0 || now > s.doneAt) s.state = 'done';
      else if (s.countdown <= s.shrinkStart) s.state = 'shrinking';
      else if (s.countdown <= s.sustain) s.state = 'sustaining';
      else if (s.countdown <= s.growStart) s.state = 'growing';
      switch (s.state) {
        case 'growing':
          s.range += d.native / Math.max(1, d.growTime);
          if (s.range >= d.native) s.state = 'sustaining';
          break;
        case 'sustaining':
          s.range = d.native;
          break;
        case 'shrinking':
          s.range -= (d.native - d.finalVision) / Math.max(1, d.shrinkTime);
          break;
        case 'done':
          s.range = d.finalVision;
          break;
      }
      if (s.countdown > 0) s.countdown--;
      if (s.changeCountdown > 0) {
        s.changeCountdown--;
      } else {
        s.changeCountdown = s.state === 'growing' ? d.growInterval : d.changeInterval;
        o.shroudRange = s.range;
        if (s.state === 'done') s.state = 'sleeping';
      }
    }
  }

  /** QueueProductionExitUpdate::update, per engine frame. */
  private updateExitQueue(o: GameObject): void {
    o.exitDelay = o.exitBurst > 0 || o.exitDelay <= 0 ? 0 : Math.max(0, o.exitDelay - 2);
  }

  /** Where an object's current order is taking it, if anywhere. */
  private goalOf(o: GameObject): Point | undefined {
    const ord = o.order;
    if (ord.kind === 'move' || ord.kind === 'attackPos') return { x: ord.x, y: ord.y };
    if (ord.kind === 'attack') return this.get(ord.target);
    return undefined;
  }

  /**
   * MobMemberSlavedUpdate::update, every 16 engine frames: stragglers beyond MustCatchUpRadius
   * head for the nexus's goal (dawdling if ahead, sprinting if behind) and die when stranded
   * far too long; members on the move shuffle their pace; idle ones stop when the nexus stops
   * and otherwise attack the victim the nexus picked.
   */
  private updateMobMember(o: GameObject): void {
    const m = o.mob!;
    const d = o.template.mobMember!;
    m.wait += ENGINE_FRAMES_PER_TICK;
    if (m.wait < 16) return;
    m.wait = 0;
    const master = o.spawner ? this.get(o.spawner) : undefined;
    if (!master || master.dead) {
      this.kill(o);
      return;
    }
    if (master.order.kind === 'attack') m.victim = master.order.target;
    const primary = m.victim ? this.get(m.victim) : undefined;
    const d2 = dist2(o.x, o.y, master.x, master.y) + (o.z - master.z) ** 2;
    if (d2 > d.mustCatchUp * d.mustCatchUp) {
      if (master.moving) {
        const goal = this.goalOf(master);
        const mine = this.goalOf(o);
        const masterLeft = goal ? dhypot(goal.x - master.x, goal.y - master.y) : 0;
        const myLeft = mine ? dhypot(mine.x - o.x, mine.y - o.y) : 0;
        m.set = masterLeft > myLeft ? 'wander' : 'panic';
        if (!goal) this.mobMove(o, master.x, master.y);
        else if (!mine || dhypot(mine.x - goal.x, mine.y - goal.y) > 5 * 10) this.mobMove(o, goal.x, goal.y);
      } else {
        m.set = 'panic';
        this.mobMove(o, master.x, master.y);
      }
      if (d2 > (d.mustCatchUp * 3) ** 2) {
        m.crisis++;
        if (m.crisis > d.crisisBail) {
          this.kill(o);
          return;
        }
        if (m.crisis > d.crisisBail / 3) this.mobMove(o, master.x, master.y);
      }
      return;
    }
    m.crisis = 0;
    if (master.order.kind === 'guard') {
      if (o.order.kind !== 'guard' && !(o.order.kind === 'attack' && o.order.guard)) {
        this.setOrder(o, { ...master.order });
      }
      return;
    }
    if (o.order.kind === 'guard' || (o.order.kind === 'attack' && o.order.guard)) this.setOrder(o, { kind: 'idle' });
    if (o.moving) {
      const seed = Math.floor(this.rng.next() * 11);
      if (seed === 1) m.set = 'wander';
      else if (seed === 2) m.set = 'panic';
      else if (seed === 3) m.set = 'normal';
      return;
    }
    if (master.order.kind === 'idle' && !master.moving) {
      // The player stopped the mob: that's it.
      if (o.order.kind !== 'idle') this.setOrder(o, { kind: 'idle' });
      m.victim = 0;
      return;
    }
    if (o.order.kind !== 'attack' && primary && !primary.dead) this.setOrder(o, { kind: 'attack', target: primary.id, auto: true });
  }

  private mobMove(o: GameObject, x: number, y: number): void {
    this.setOrder(o, { kind: 'move', x, y, attackMove: false });
  }

  /** SpawnBehavior::onDie / onDelete: SpawnedRequireSpawner slaves die (or vanish) with it; others are freed. */
  private releaseSpawns(o: GameObject, quiet: boolean): void {
    const ids = o.spawnIds;
    o.spawnIds = [];
    for (const id of ids) {
      const slave = this.get(id);
      if (!slave) continue;
      slave.spawner = 0;
      if (o.template.spawn!.requireSpawner && !slave.dead) this.kill(slave, quiet ? 'REMOVED' : 'NORMAL', quiet);
    }
  }

  /** ContainModuleInterface::getClosestRider. */
  private closestRider(o: GameObject, x: number, y: number): GameObject | undefined {
    let best: GameObject | undefined;
    let bestD = Infinity;
    for (const id of this.passengersOf(o)) {
      const p = this.get(id);
      if (!p || p.dead) continue;
      const d = dist2(p.x, p.y, x, y);
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }
    return best;
  }

  /**
   * Who carries out an order given to `o`: itself, or for SPAWNS_ARE_THE_WEAPONS spawners whose
   * slaves have no free will, the slaves (SpawnBehavior::orderSlavesToAttackTarget / GoIdle).
   */
  commandedBy(o: GameObject): GameObject[] {
    if (!o.template.kindOf.has('SPAWNS_ARE_THE_WEAPONS') || !o.template.spawn || o.template.spawn.freeWill) return [o];
    return o.spawnIds.map((id) => this.get(id)).filter((u): u is GameObject => u !== undefined && !u.dead);
  }

  /** SpawnBehaviorInterface::getClosestSlave. */
  private closestSlave(o: GameObject, x: number, y: number): GameObject | undefined {
    let best: GameObject | undefined;
    let bestD = Infinity;
    for (const id of o.spawnIds) {
      const slave = this.get(id);
      if (!slave || slave.dead) continue;
      const d = dist2(slave.x, slave.y, x, y);
      if (d < bestD) {
        bestD = d;
        best = slave;
      }
    }
    return best;
  }

  private exitPoint(o: GameObject, local: { x: number; y: number }): Point {
    const c = dcos(o.angle);
    const s = dsin(o.angle);
    let x = o.x + local.x * c - local.y * s;
    let y = o.y + local.x * s + local.y * c;
    if (this.grid.blockedAt(x, y)) {
      // Push the exit outside the footprint along the local X axis.
      const reach = o.template.geometry.major + 15;
      x = o.x + reach * c;
      y = o.y + reach * s;
      const open = this.grid.nearestOpen(this.grid.cellOf(x, y));
      if (open >= 0) {
        return this.grid.centerOf(open);
      }
    }
    return { x, y };
  }

  private updateProduction(o: GameObject): void {
    const item = o.queue[0]!;
    item.elapsed += this.powerFactor(o.owner);
    if (item.elapsed < item.frames) {
      return;
    }
    if (item.template?.jet && o.template.parking && !item.template.kindOf.has('PRODUCED_AT_HELIPAD') && this.freeSpace(o) < 0) {
      // ParkingPlaceBehavior: a finished aircraft waits for a free parking space.
      item.elapsed = item.frames;
      return;
    }
    o.queue.shift();
    if (item.upgrade) {
      this.completeUpgrade(o, item.upgrade);
      return;
    }
    if (item.template?.jet && o.template.parking) {
      this.produceAircraft(o, item.template);
      return;
    }
    const exit = this.exitPoint(o, o.template.exitCreate);
    const unit = this.spawn(item.template!, o.owner, exit.x, exit.y, o.angle, 1);
    unit.producer = o.id;
    this.events.push({ t: 'produced', id: unit.id });
    if (unit.template.gatherer && !unit.template.isDozer) {
      this.startAutoGather(unit, o);
      return;
    }
    const rally = o.rally ?? this.exitPoint(o, o.template.exitRally);
    this.setOrder(unit, { kind: 'move', x: rally.x, y: rally.y, attackMove: false });
  }

  private startAutoGather(unit: GameObject, home: GameObject): void {
    if (!unit.template.gatherer) {
      return;
    }
    const dock = this.nearestDock(home.x, home.y, unit.template.gatherer.scanDistance * 2);
    if (dock) {
      this.setOrder(unit, { kind: 'gather', dock: dock.id, center: home.id, phase: 'toDock', timer: 0 });
    }
  }

  private updateIdle(o: GameObject): void {
    if (o.template.wander && this.locomotorOf(o)) {
      // WanderAIUpdate::update: GameLogicRandomValue(5, 50) on both axes (always +x/+y).
      const dx = 5 + Math.floor(this.rng.next() * 46);
      const dy = 5 + Math.floor(this.rng.next() * 46);
      this.setOrder(o, { kind: 'move', x: o.x + dx, y: o.y + dy, attackMove: false });
      return;
    }
    if (o.template.isDozer) {
      o.idleSince ??= this.frame;
      const ai = o.template.block.modules('DozerAIUpdate')[0] ?? o.template.block.modules('WorkerAIUpdate')[0];
      if (ai && this.frame - o.idleSince >= Math.ceil(ai.num('BoredTime', 0) * SIM_HZ / 1000)) {
        o.idleSince = this.frame;
        let repair: GameObject | undefined;
        let repairDistance = ai.num('BoredRange', 150) ** 2;
        for (const t of this.objects) {
          if (t.dead || t.containedIn || t.owner !== o.owner || !t.template.isStructure || t.built < 1 || t.health >= t.maxHealth) continue;
          const distance = dist2(o.x, o.y, t.x, t.y);
          if (distance < repairDistance) { repair = t; repairDistance = distance; }
        }
        if (repair && o.template.repairRate > 0) { this.setOrder(o, { kind: 'repair', target: repair.id }); return; }
        const mine = this.nearestMine(o.x, o.y, ai.num('BoredRange', 150), (t) => this.isMine(t) && !t.masked && (t.owner < 0 || this.isEnemy(o, t)) && this.canSee(o, t) && !!this.weaponFor(o, t));
        if (mine) { this.setOrder(o, { kind: 'attack', target: mine.id, auto: false }); return; }
      }
    }
    if (o.template.deploy) this.deployGate(o, false, false);
    const loco = this.locomotorOf(o);
    if (loco?.air && !o.containedIn) {
      this.holdAir(o, loco);
    }
    if (this.outOfAmmo(o)) {
      return;
    }
    const primary = this.weaponsOf(o).primary;
    const container = o.containedIn ? this.get(o.containedIn) : undefined;
    if (o.stealthed && !o.template.autoAcquireStealthed && !o.stealthGrantedByPower && !(container?.template.container?.passengersFire || container?.passengersFire)) return;
    // The strategy center's gun (AutoChooseSources NONE) is its turret's: it only works while
    // Bombardment is up, firing that slot directly.
    const bombardment = o.plan?.status === 'active' && o.plan.applied === 1;
    if (!primary || !o.template.autoAcquire || this.frame < (o.autoAcquireAfter ?? 0) || (o.plan && !bombardment) || (o.id + this.frame) % 5 !== 0) {
      return;
    }
    const lockedSlot = bombardment ? 0 : undefined;
    const target = this.acquireTarget(o, (this.autoRange(o) || 100) + (o.template.isStructure || o.held ? 0 : 20), lockedSlot);
    if (target) {
      this.setOrder(o, { kind: 'attack', target: target.id, auto: true, lockedSlot });
    }
  }

  private updateMove(o: GameObject, order: Extract<Order, { kind: 'move' }>): void {
    if (o.template.deploy && !this.deployGate(o, true, false)) return;
    const primary = this.weaponsOf(o).primary;
    if (order.attackMove && primary && (this.frame + o.id) % 5 === 0) {
      const target = this.acquireTarget(o, this.autoRange(o) + 20);
      if (target) {
        // AIAttackMoveStateMachine: engage, then carry on to the destination.
        this.setOrder(o, { kind: 'attack', target: target.id, auto: true, resume: { x: order.x, y: order.y } });
        return;
      }
    }
    if (this.moveToward(o, order.x, order.y, 4)) {
      this.setOrder(o, { kind: 'idle' });
    }
  }

  /** Only units with the corresponding original command may be ordered to guard. */
  canGuard(o: GameObject, mode: GuardMode = 'normal'): boolean {
    const command = mode === 'normal' ? 'GUARD' : mode === 'withoutPursuit' ? 'GUARD_WITHOUT_PURSUIT' : mode === 'air' ? 'GUARD_FLYING_UNITS_ONLY' : undefined;
    return !!command && !o.containedIn && !o.unselectable && !!this.locomotorOf(o) &&
      this.templates.commandButtons(o.commandSet).some((b) => b.command === command);
  }

  /** AIGuardMachine::getStdGuardRange, including sight upgrades and battle plans. */
  guardRange(o: GameObject): number {
    return this.visionOf(o) * GUARD_INNER;
  }

  private guardTargetValid(o: GameObject, t: GameObject, guard: GuardOrder): boolean {
    if (t.dead || t.containedIn || t.masked || t.mine || t.para || t.template.immortal || t.template.kindOf.has('PARACHUTE') || !this.appearsEnemy(o, t) || !this.canSee(o, t)) return false;
    if (guard.mode === 'air' && !this.isAirborneTarget(t)) return false;
    return o.template.block.bool('HijackGuard') ? this.canInfiltrate(o, t) : !!this.weaponFor(o, t);
  }

  /** Targets are measured from the guarded point, not from the pursuing unit. */
  private guardChaseValid(o: GameObject, t: GameObject, guard: GuardOrder): boolean {
    if (!this.guardTargetValid(o, t, guard)) return false;
    const d2 = dist2(guard.x, guard.y, t.x, t.y);
    if (d2 <= this.guardRange(o) ** 2) {
      guard.chaseUntil = this.frame + GUARD_CHASE_FRAMES;
      return true;
    }
    return guard.mode !== 'withoutPursuit' && d2 <= (this.visionOf(o) * GUARD_OUTER) ** 2 && this.frame < guard.chaseUntil;
  }

  private updateGuard(o: GameObject, guard: GuardOrder): void {
    if (o.jet && this.outOfAmmo(o)) {
      this.startReturn(o, o.jet);
      return;
    }
    const returning = dist2(o.x, o.y, guard.x, guard.y) > 25 ** 2;
    if (this.frame >= guard.nextScan && !this.outOfAmmo(o)) {
      guard.nextScan = this.frame + (returning ? GUARD_RETURN_SCAN_FRAMES : GUARD_SCAN_FRAMES);
      let best: GameObject | undefined;
      let bestD = this.guardRange(o) ** 2;
      for (const target of [...this.objects, ...this.projectiles.map((p) => this.projectileTarget(p))]) {
        const d = dist2(guard.x, guard.y, target.x, target.y);
        if (d < bestD && this.guardTargetValid(o, target, guard)) {
          best = target;
          bestD = d;
        }
      }
      if (best) {
        guard.chaseUntil = this.frame + GUARD_CHASE_FRAMES;
        this.setOrder(o, o.template.block.bool('HijackGuard')
          ? { kind: 'infiltrate', target: best.id, guard }
          : { kind: 'attack', target: best.id, auto: false, guard });
        return;
      }
    }
    if (returning) {
      if (o.template.deploy && !this.deployGate(o, true, false)) return;
      this.moveToward(o, guard.x, guard.y, 20);
    } else {
      o.path = [];
      if (o.template.deploy) this.deployGate(o, false, false);
      const loco = this.locomotorOf(o);
      if (loco?.air) {
        o.holdX = guard.x;
        o.holdY = guard.y;
        this.holdAir(o, loco);
      }
    }
  }

  private updateAttack(o: GameObject, order: Extract<Order, { kind: 'attack' }>): void {
    let target = this.get(order.target);
    if ((!target || target.masked) && order.clearing) {
      const c = order.clearing;
      target = this.nearestMine(c.x, c.y, c.range, (t) => t.owner === c.owner && this.isMine(t) && !t.masked && this.canSee(o, t) && !!this.weaponFor(o, t));
      if (target) order.target = target.id;
    }
    if (order.guard && (!target || !this.guardChaseValid(o, target, order.guard))) {
      this.endAttack(o, order);
      return;
    }
    // Laser-guided missiles lock the unit onto its SECONDARY weapon for this attack.
    // Laser-guided missiles and assists lock a slot (setWeaponLock) for the attack.
    const lockedSlot = order.lockedSlot ?? (order.secondaryLocked ? 1 : undefined);
    const set = this.weaponsOf(o);
    const locked = lockedSlot !== undefined ? [set.primary, set.secondary, set.tertiary][lockedSlot] : undefined;
    const weapon = target && this.canSee(o, target) && (!order.auto || this.isUnfoggedAt(o.owner, target.x, target.y)) ? (locked ?? this.weaponFor(o, target)) : undefined;
    if (!target || !weapon || order.shotsLeft === 0) {
      this.endAttack(o, order);
      return;
    }
    if (weapon.damageType === 'DISARM' && !order.clearing) {
      order.clearing = { x: target.x, y: target.y, owner: target.owner, range: weapon.continueAttackRange };
    }
    // RETURN_TO_BASE / NO clips don't refill in the field: an empty one ends the attack.
    if (weapon.clipSize > 0 && weapon.autoReload !== 'YES' && this.clipOf(o, this.slotOf(o, weapon)) <= 0) {
      this.endAttack(o, order);
      return;
    }
    const reach = this.rangeOf(o, weapon) + this.radiusOf(target);
    const d2 = dist2(o.x, o.y, target.x, target.y);
    const loco = this.locomotorOf(o);
    if (loco?.air && !o.containedIn) {
      this.attackFromAir(o, loco, weapon, target, reach, d2);
      return;
    }
    // Auto-acquired targets are dropped once they leave vision (or, for artillery spotted by
    // others, the weapon's reach), so units don't chase forever.
    const leash = Math.max(o.template.visionRange, reach) + 60;
    if (order.auto && d2 > leash * leash) {
      this.endAttack(o, order);
      return;
    }
    // LeechRangeWeapon: once the first shot is in, the target can't slip out of range.
    const leeching = weapon.leech && o.shotsAtTarget > 0;
    if (o.template.deploy) {
      const inRange = d2 <= reach * reach || leeching;
      if (!this.deployGate(o, !inRange, inRange)) return;
    }
    if (d2 > reach * reach && !leeching) {
      if (!this.locomotorOf(o) || o.containedIn || o.held) {
        this.endAttack(o, order);
        return;
      }
      this.moveToward(o, target.x, target.y, this.rangeOf(o, weapon) * 0.8, true);
      return;
    }
    // MinimumAttackRange: too close to fire, so back off to mid-band before engaging.
    if (weapon.minRange > 0 && d2 < weapon.minRange * weapon.minRange && this.locomotorOf(o) && !o.containedIn) {
      const away = datan2(o.y - target.y, o.x - target.x);
      const band = (weapon.minRange + this.rangeOf(o, weapon)) / 2;
      this.moveToward(o, target.x + dcos(away) * band, target.y + dsin(away) * band, 8, true);
      return;
    }
    o.path = [];
    const heading = datan2(target.y - o.y, target.x - o.x);
    // AIAttackAimAtTargetState: within max(AcceptableAimDelta, ~2°) of the target.
    const tolerance = Math.max(0.035, weapon.aimDelta);
    let aimed: boolean;
    if (o.template.hasTurret) {
      aimed = Math.abs(wrapAngle(heading - o.angle - o.turretAngle)) < tolerance;
    } else if (this.locomotorOf(o)) {
      this.turnToward(o, heading);
      aimed = Math.abs(wrapAngle(heading - o.angle)) < tolerance;
    } else {
      aimed = true;
    }
    if (aimed && this.cooldownOf(o, this.slotOf(o, weapon)) <= 0 && this.preAttackDone(o, weapon, target.id)) {
      this.fire(o, weapon, target);
    }
  }

  /**
   * FiringTracker::shotFired: consecutive shots at one victim (or a new one within the coast
   * window) spin gattlings up to CONTINUOUS_FIRE_MEAN, then FAST; the bonus flags speed fire.
   */
  private shotFired(o: GameObject, w: WeaponTemplate, victim: number): void {
    if (victim === o.fireVictim) {
      o.consecutiveShots++;
    } else if (this.frame < o.spinCoolAt) {
      o.consecutiveShots++;
      o.fireVictim = victim;
    } else {
      o.consecutiveShots = 1;
      o.fireVictim = victim;
    }
    o.reloadIdleAt = w.reloadWhenIdle > 0 ? this.frame + w.reloadWhenIdle : 0;
    o.spinCoolAt = w.continuousCoast ? this.frame + this.cooldownOf(o, this.slotOf(o, w)) + w.continuousCoast : 0;
    if (o.spin === 2) {
      if (o.consecutiveShots < w.continuousOne) this.spinDown(o);
      else if (o.consecutiveShots > w.continuousTwo) this.spinUp(o);
    } else if (o.spin === 3) {
      if (o.consecutiveShots < w.continuousTwo) this.spinDown(o);
    } else if (o.consecutiveShots > w.continuousOne) {
      this.spinUp(o);
    }
  }

  private spinUp(o: GameObject): void {
    if (o.spin === 3) return;
    o.spin = o.spin === 2 ? 3 : 2;
    o.bonusFlags.delete(o.spin === 3 ? 'CONTINUOUS_FIRE_MEAN' : 'CONTINUOUS_FIRE_FAST');
    o.bonusFlags.add(o.spin === 3 ? 'CONTINUOUS_FIRE_FAST' : 'CONTINUOUS_FIRE_MEAN');
  }

  /** FiringTracker::coolDown: MEAN/FAST drop straight to SLOW (barrels winding down), then stop. */
  private spinDown(o: GameObject): void {
    o.bonusFlags.delete('CONTINUOUS_FIRE_MEAN');
    o.bonusFlags.delete('CONTINUOUS_FIRE_FAST');
    if (o.spin >= 2) {
      o.spin = 1;
    } else {
      o.spin = 0;
      o.spinCoolAt = 0;
    }
    o.consecutiveShots = 0;
    o.fireVictim = 0;
  }

  /** FiringTracker::update: idle auto-reload and the spin-down clock (one step per second). */
  private updateFiringTracker(o: GameObject): void {
    if (o.reloadIdleAt && this.frame >= o.reloadIdleAt) {
      o.reloadIdleAt = 0;
      const w = this.weaponsOf(o).primary;
      if (w && w.clipSize > 0 && w.autoReload === 'YES' && o.clip < w.clipSize) {
        o.clip = w.clipSize;
        o.cooldown = 0;
      }
    }
    if (o.spinCoolAt && this.frame > o.spinCoolAt) {
      o.spinCoolAt = this.frame + SIM_HZ;
      this.spinDown(o);
    }
  }

  /** The current engine (30 Hz) frame. */
  private get engineFrame(): number {
    return this.frame * ENGINE_FRAMES_PER_TICK + 1;
  }

  /** FlammableUpdate::onDamage: flame damage within FlameDamageExpiration eats the ignition limit. */
  private flameDamaged(o: GameObject, dealt: number): void {
    const f = o.template.flammable!;
    if (this.engineFrame - f.expiration > o.lastFlameFrame) o.flameLimit = f.limit;
    o.lastFlameFrame = this.engineFrame;
    if (o.flame === 0) {
      o.flameLimit -= dealt;
      if (o.flameLimit <= 0) this.ignite(o);
    }
  }

  /** FlammableUpdate::tryToIgnite (only from the normal state). */
  private ignite(o: GameObject): void {
    const f = o.template.flammable;
    if (!f || o.flame !== 0 || o.dead) return;
    o.flame = 1;
    o.aflameEnd = this.engineFrame + f.aflame;
    o.burnedAt = f.burnedDelay ? this.engineFrame + f.burnedDelay : 0;
    o.flameDamageAt = f.damageDelay ? this.engineFrame + f.damageDelay : 0;
    o.spreadAt = f.spread ? this.engineFrame + this.spreadDelay(f.spread) : 0;
  }

  private spreadDelay(sp: { min: number; max: number }): number {
    return Math.max(1, sp.min + Math.floor(this.rng.next() * (sp.max - sp.min + 1)));
  }

  /** FlammableUpdate::update + FireSpreadUpdate: burn damage ticks, smoldering, spreading, going out. */
  private updateAflame(o: GameObject): void {
    const f = o.template.flammable!;
    while (o.flameDamageAt && this.engineFrame >= o.flameDamageAt) {
      o.flameDamageAt += Math.max(1, f.damageDelay);
      this.damage(o, f.damageAmount, 'FLAME', -1, 0, 'BURNED');
      if (o.dead) return;
    }
    if (o.burnedAt && this.engineFrame >= o.burnedAt) o.smoldering = true;
    if (o.spreadAt && this.engineFrame >= o.spreadAt && f.spread) {
      o.spreadAt = this.engineFrame + this.spreadDelay(f.spread);
      let best: GameObject | undefined;
      let bestD = f.spread.range * f.spread.range;
      for (const t of this.objects) {
        if (t === o || t.dead || t.flame !== 0 || !t.template.flammable || t.containedIn) continue;
        const d = dist2(t.x, t.y, o.x, o.y) + (t.z - o.z) * (t.z - o.z);
        if (d < bestD) {
          bestD = d;
          best = t;
        }
      }
      if (best) this.ignite(best);
    }
    if (this.engineFrame >= o.aflameEnd) {
      o.flame = o.smoldering ? 2 : 0;
      o.flameDamageAt = 0;
      o.spreadAt = 0;
    }
  }

  /** PoisonedBehavior::startPoisonedEffects: repeat the dose actually dealt. */
  private poison(o: GameObject, dealt: number, deathType: string): void {
    const p = o.template.poisoned!;
    o.poisonAmount = dealt;
    o.poisonEnd = this.engineFrame + p.duration;
    o.poisonAt = o.poisonAt ? Math.min(o.poisonAt, this.engineFrame + p.interval) : this.engineFrame + p.interval;
    o.poisonDeath = deathType;
  }

  private updatePoison(o: GameObject): void {
    const p = o.template.poisoned!;
    while (o.poisonAt && this.engineFrame >= o.poisonAt) {
      // UNRESISTABLE so the tick doesn't re-poison.
      this.damage(o, o.poisonAmount, 'UNRESISTABLE', -1, 0, o.poisonDeath);
      if (o.dead || !o.poisonAt) return;
      o.poisonAt += Math.max(1, p.interval);
    }
    if (o.poisonEnd && this.engineFrame >= o.poisonEnd) this.curePoison(o);
  }

  /** PoisonedBehavior::onHealing: any healing cures poison. */
  private curePoison(o: GameObject): void {
    o.poisonAt = 0;
    o.poisonEnd = 0;
    o.poisonAmount = 0;
  }

  /** Adds health (ActiveBody::attemptHealing) and cures poison. */
  private heal(o: GameObject, amount: number): void {
    if (amount <= 0) return;
    const before = o.health;
    o.health = Math.min(o.maxHealth, o.health + amount);
    if (o.poisonEnd) this.curePoison(o);
    if (o.mine && o.health > before) this.mineHealthChanged(o, true, 0, 'HEALING');
  }

  /**
   * CountermeasuresBehavior::reportMissileForCountermeasures: a small missile fired at an
   * upgraded aircraft is decoyed at EvasionRate (after MissileDecoyDelay), and the first one
   * triggers a flare volley after the reaction latency.
   */
  private reportMissile(victim: GameObject, p: Projectile): void {
    const cm = victim.template.countermeasures;
    if (!cm || !victim.upgrades.has(cm.upgrade) || !p.template.kindOf.has('SMALL_MISSILE')) return;
    if (victim.cmAvailable + victim.cmFlares.length <= 0) return;
    if (this.rng.next() >= cm.evasion) return;
    p.decoyAt = p.age + Math.max(1, cm.decoyDelay);
    if (!victim.cmFlares.length && !victim.cmReactionAt) victim.cmReactionAt = this.engineFrame + cm.reaction;
  }

  /** CountermeasuresBehavior::update: reaction volley, follow-up volleys, reload, flare drift. */
  private updateCountermeasures(o: GameObject): void {
    const cm = o.template.countermeasures!;
    o.cmFlares = o.cmFlares.filter((id) => this.flares.has(id));
    const now = this.engineFrame;
    if (o.cmAvailable > 0 && this.isAirborne(o)) {
      if (o.cmReactionAt && now >= o.cmReactionAt) {
        this.launchVolley(o);
        o.cmNextVolleyAt = now + cm.volleyDelay;
        o.cmReactionAt = 0;
      } else if (o.cmNextVolleyAt && now >= o.cmNextVolleyAt) {
        this.launchVolley(o);
        o.cmNextVolleyAt = o.cmAvailable > 0 ? now + cm.volleyDelay : 0;
      }
    }
    if (!o.cmAvailable && cm.reload) {
      if (!o.cmReloadAt) o.cmReloadAt = now + cm.reload;
      else if (now >= o.cmReloadAt) {
        o.cmAvailable = cm.volleys * cm.volleySize;
        o.cmReloadAt = 0;
      }
    }
  }

  /** launchVolley: VolleySize flares fanned across ±VolleyArcAngle out the back (or thrown when slow). */
  private launchVolley(o: GameObject): void {
    const cm = o.template.countermeasures!;
    const speed = Math.sqrt(o.vx * o.vx + o.vy * o.vy);
    for (let i = 0; i < cm.volleySize && o.cmAvailable > 0; i++) {
      const ratio = cm.volleySize === 1 ? 0 : (i / (cm.volleySize - 1)) * 2 - 1;
      const a = o.angle + ratio * cm.arc;
      const v = (speed < 1 ? -10 : speed / 30) * cm.velocityFactor;
      const id = this.nextId++;
      // Flare mass 5: the motive force adds v/5 to the carrier's velocity (per engine frame).
      this.flares.set(id, { id, owner: o.owner, x: o.x, y: o.y, z: o.z, vx: o.vx / 30 + (dcos(a) * v) / 5, vy: o.vy / 30 + (dsin(a) * v) / 5, dieAt: this.engineFrame + 90 });
      o.cmFlares.push(id);
      o.cmAvailable--;
    }
  }

  /** Flares drift, bleed speed (heavy 2D friction) and sink until their 3 s lifetime ends. */
  private updateFlares(): void {
    for (const [id, f] of this.flares) {
      if (this.engineFrame >= f.dieAt) {
        this.flares.delete(id);
        continue;
      }
      for (let k = 0; k < ENGINE_FRAMES_PER_TICK; k++) {
        f.x += f.vx;
        f.y += f.vy;
        f.vx *= 0.9;
        f.vy *= 0.9;
        f.z = Math.max(terrainHeight(this.map, f.x, f.y), f.z - 8 / 30);
      }
    }
  }

  /** calculateCountermeasureToDivertTo: the closest of the victim's latest volley. */
  decoyFor(victimId: number): number {
    const v = this.get(victimId);
    const cm = v?.template.countermeasures;
    if (!v || !cm) return 0;
    let best = 0;
    let bestD = Infinity;
    for (const id of v.cmFlares.slice(-Math.max(1, cm.volleySize))) {
      const f = this.flares.get(id);
      if (!f) continue;
      const d = dist2(f.x, f.y, v.x, v.y);
      if (d < bestD) {
        bestD = d;
        best = id;
      }
    }
    return best;
  }

  /** A point-defense target's position (projectile or object), if it still exists. */
  private pdTargetPos(id: number): { x: number; y: number; z: number; vx: number; vy: number } | undefined {
    if (id < 0) {
      const p = this.projectiles.find((q) => q.id === -id);
      return p && { x: p.x, y: p.y, z: p.z, vx: p.x - p.px, vy: p.y - p.py };
    }
    const o = this.get(id);
    return o && !o.dead && !o.containedIn ? { x: o.x, y: o.y, z: o.z + o.template.geometry.height / 2, vx: 0, vy: 0 } : undefined;
  }

  /**
   * PointDefenseLaserUpdate: scan every ScanRate for the closest enemy primary target kind
   * (missiles), else secondary (infantry), preferring ones already in range and predicting
   * approaching ones by velocity; fire the laser whenever reloaded and the target is in range.
   */
  private updatePointDefense(o: GameObject): void {
    if (this.isDisabled(o)) { o.pdCooldown = Math.max(0, o.pdCooldown - 1); return; }
    const pd = o.template.pointDefense!;
    const fireRange = pd.weapon.range;
    if (o.pdScanIn > 0) {
      o.pdScanIn--;
    } else {
      o.pdScanIn = pd.scanFrames;
      o.pdTarget = this.pdScan(o, pd, fireRange);
    }
    let target = this.pdTargetPos(o.pdTarget);
    if (target) {
      const inRange = dist(o.x, o.y, target.x, target.y) < fireRange;
      if (!inRange && o.pdInRange) {
        o.pdTarget = 0;
        o.pdScanIn = Math.floor(this.rng.next() * 4);
        target = undefined;
      }
      o.pdInRange = inRange;
    } else {
      o.pdTarget = 0;
    }
    if (o.pdCooldown > 0) {
      o.pdCooldown--;
      return;
    }
    if (!target || !o.pdInRange) return;
    const w = pd.weapon;
    this.events.push({ t: 'fire', id: o.id, weapon: w, slot: 'TERTIARY', tx: target.x, ty: target.y, tz: target.z, target: Math.max(0, o.pdTarget) });
    o.pdCooldown = w.delayFrames;
    // The module timer uses the unmodified weapon delay; the temporary shot itself
    // still computes source bonuses and target armor through Weapon::fireWeapon.
    const damage = w.damage * this.bonusOf(o, w).damage;
    const id = o.pdTarget;
    const victim = this.get(id);
    if (victim) this.damage(victim, damage, w.damageType, o.owner, o.id, w.deathType, w.damageStatus);
    if (!this.pdTargetPos(id)) {
      o.pdTarget = 0;
      o.pdScanIn = Math.floor(this.rng.next() * 4);
      if (!o.pdScanIn) {
        o.pdTarget = this.pdScan(o, pd, fireRange);
        o.pdScanIn = pd.scanFrames;
      }
    }
  }

  /** scanClosestTarget: closest in-range primary, else secondary, else closest predicted approach. */
  private pdScan(o: GameObject, pd: NonNullable<ThingTemplate['pointDefense']>, fireRange: number): number {
    const inRange: Array<{ id: number; d: number } | undefined> = [undefined, undefined];
    const outside: Array<{ id: number; d: number } | undefined> = [undefined, undefined];
    const antiGround = pd.weapon.antiGround;
    const consider = (id: number, kinds: Set<string>, x: number, y: number, vx: number, vy: number, airborne: boolean): void => {
      const index = pd.primary.some((k) => kinds.has(k)) ? 0 : pd.secondary.some((k) => kinds.has(k)) ? 1 : -1;
      if (index < 0 || (!airborne && !antiGround)) return;
      const d = dist(o.x, o.y, x, y);
      if (d > pd.scanRange) return;
      if (d <= fireRange) {
        if (!inRange[index] || d < inRange[index]!.d) inRange[index] = { id, d };
      } else if (!inRange[index]) {
        // Predict where it will be (velocity × factor, per engine frame).
        const pdist = dist(o.x, o.y, x + (vx / ENGINE_FRAMES_PER_TICK) * pd.velocityFactor, y + (vy / ENGINE_FRAMES_PER_TICK) * pd.velocityFactor);
        if (!outside[index] || pdist < outside[index]!.d) outside[index] = { id, d: pdist };
      }
    };
    for (const p of this.projectiles) {
      if (p.owner < 0 || this.allied(p.owner, o.owner)) continue;
      consider(-p.id, p.template.kindOf, p.x, p.y, p.x - p.px, p.y - p.py, true);
    }
    for (const t of this.objects) {
      if (t.dead || t.containedIn || !this.appearsEnemy(o, t) || !this.canSee(o, t)) continue;
      consider(t.id, t.template.kindOf, t.x, t.y, 0, 0, this.isAirborneTarget(t));
    }
    return (inRange[0] ?? inRange[1] ?? outside[0] ?? outside[1])?.id ?? 0;
  }

  /** Ends an attack: attack-move engagements resume the move, anything else goes idle. */
  /**
   * AIAttackPositionState: approach to the locked weapon's range of the point, aim, and keep
   * firing at the ground until told otherwise (or the shots run out).
   */
  private updateAttackPos(o: GameObject, order: Extract<Order, { kind: 'attackPos' }>): void {
    const set = this.weaponsOf(o);
    const w = [set.primary, set.secondary, set.tertiary][order.lockedSlot];
    if (!w || order.shotsLeft === 0 || this.outOfAmmo(o) || (w.clipSize > 0 && w.autoReload !== 'YES' && this.clipOf(o, order.lockedSlot) <= 0)) {
      this.setOrder(o, { kind: 'idle' });
      return;
    }
    const range = this.rangeOf(o, w);
    const d2 = dist2(o.x, o.y, order.x, order.y);
    const loco = this.locomotorOf(o);
    if (loco?.air && !o.containedIn) {
      this.attackFromAir(o, loco, w, order, range, d2);
      return;
    }
    const inRange = d2 <= range * range && d2 >= w.minRange * w.minRange;
    if (o.template.deploy && !this.deployGate(o, !inRange, inRange)) return;
    if (d2 > range * range) {
      if (!this.locomotorOf(o) || o.containedIn || o.held) {
        this.setOrder(o, { kind: 'idle' });
        return;
      }
      this.moveToward(o, order.x, order.y, range * 0.8, true);
      return;
    }
    if (w.minRange > 0 && d2 < w.minRange * w.minRange) {
      if (loco && !o.containedIn && !o.held) {
        const away = datan2(o.y - order.y, o.x - order.x);
        const band = (w.minRange + range) / 2;
        this.moveToward(o, order.x + dcos(away) * band, order.y + dsin(away) * band, 8, true);
      }
      return;
    }
    o.path = [];
    const heading = d2 > 1 ? datan2(order.y - o.y, order.x - o.x) : o.angle;
    const tolerance = Math.max(0.035, w.aimDelta);
    let aimed = true;
    if (o.template.hasTurret) aimed = Math.abs(wrapAngle(heading - o.angle - o.turretAngle)) < tolerance;
    else if (this.locomotorOf(o)) {
      this.turnToward(o, heading);
      aimed = Math.abs(wrapAngle(heading - o.angle)) < tolerance;
    }
    if (aimed && this.cooldownOf(o, order.lockedSlot) <= 0 && this.preAttackDone(o, w, -1)) {
      this.fire(o, w, undefined, { x: order.x, y: order.y });
    }
  }

  private endAttack(o: GameObject, order: Extract<Order, { kind: 'attack' }>): void {
    if (order.guard) {
      order.guard.nextScan = this.frame + GUARD_RETURN_SCAN_FRAMES;
      this.setOrder(o, order.guard);
      if (o.jet && this.outOfAmmo(o)) this.startReturn(o, o.jet);
    } else if (order.resume) {
      this.setOrder(o, { kind: 'move', x: order.resume.x, y: order.resume.y, attackMove: true });
    } else {
      this.setOrder(o, { kind: 'idle' });
    }
  }

  private updateTurret(o: GameObject): void {
    if (!o.template.hasTurret) {
      return;
    }
    const idle = o.template.turretIdle;
    const deploy = o.template.deploy;
    // TurretsFunctionOnlyWhenDeployed: the turret is locked until deployed; ALIGNING_TURRETS recenters it.
    if (deploy?.turretsOnlyDeployed && o.deployState !== 'attack') {
      if (o.deployState === 'align') {
        const step = o.template.turretTurnRate * FRAME_SECONDS;
        o.turretAngle = wrapAngle(o.turretAngle + Math.max(-step, Math.min(step, wrapAngle(-o.turretAngle))));
      }
      return;
    }
    const target = o.order.kind === 'attack' ? this.get(o.order.target) : o.order.kind === 'attackPos' ? { x: o.order.x, y: o.order.y, z: terrainHeight(this.map, o.order.x, o.order.y) } : undefined;
    const elevation = o.template.turretElevation;
    if (elevation.enabled && o.built >= 1) {
      let pitch = o.turretPitch;
      if (target) {
        const horizontal = dist(o.x, o.y, target.x, target.y);
        const dz = target.z - o.z - o.template.geometry.height / 2;
        const actual = datan2(dz, horizontal);
        pitch = elevation.fire > 0 ? elevation.fire : Math.max(elevation.minimum, actual);
        if (elevation.fire <= 0 && elevation.ground > 0 && (!('template' in target) || !this.isAirborneTarget(target))) {
          const weapon = 'template' in target ? this.weaponFor(o, target) : this.weaponsOf(o).primary;
          pitch = Math.max(elevation.minimum, actual + elevation.ground * dhypot(horizontal, dz) / Math.max(1, weapon ? this.rangeOf(o, weapon) : 1));
        }
      } else if (o.turretPhase !== 'hold') pitch = elevation.natural;
      const rate = elevation.rate * FRAME_SECONDS * (target ? 1 : 0.5);
      o.turretPitch += Math.max(-rate, Math.min(rate, pitch - o.turretPitch));
    }
    let desired = o.turretAngle;
    if (target) {
      desired = wrapAngle(datan2(target.y - o.y, target.x - o.x) - o.angle);
      // After an engagement the turret holds its aim for RecenterTime before recentering.
      o.turretPhase = 'hold';
      o.turretTimer = idle.recenterFrames;
    } else if (o.built >= 1) {
      switch (o.turretPhase) {
        case 'hold':
          if (--o.turretTimer <= 0) o.turretPhase = 'recenter';
          break;
        case 'recenter':
          desired = 0;
          if (Math.abs(wrapAngle(o.turretAngle)) < 0.01) this.startTurretIdle(o);
          break;
        case 'scan':
          desired = o.turretScanAngle;
          if (Math.abs(wrapAngle(desired - o.turretAngle)) < 0.01) {
            o.turretPhase = 'hold';
            o.turretTimer = idle.recenterFrames;
          }
          break;
        case 'idle':
          if (idle.scan && --o.turretTimer <= 0) {
            // TurretAIIdleScanState: a random angle in [min, max], either side of rest.
            const s = idle.scan;
            const angle = s.minAngle + this.rng.next() * (s.maxAngle - s.minAngle);
            o.turretScanAngle = wrapAngle(this.rng.next() < 0.5 ? -angle : angle);
            o.turretPhase = 'scan';
          }
          break;
      }
    }
    const diff = wrapAngle(desired - o.turretAngle);
    const step = o.template.turretTurnRate * FRAME_SECONDS;
    o.turretAngle = wrapAngle(o.turretAngle + Math.max(-step, Math.min(step, diff)));
  }

  /** TurretAIIdleState: wait a random Min..MaxIdleScanInterval before the next scan. */
  private startTurretIdle(o: GameObject): void {
    const s = o.template.turretIdle.scan;
    o.turretPhase = 'idle';
    o.turretTimer = s ? s.minFrames + Math.floor(this.rng.next() * (s.maxFrames - s.minFrames + 1)) : 0;
  }

  private updateConstruct(o: GameObject, order: Extract<Order, { kind: 'construct' }>): void {
    const site = this.get(order.target);
    if (!site || site.built >= 1) {
      this.setOrder(o, { kind: 'idle' });
      return;
    }
    // Reach past the footprint's corners (bounding circle), where the nearest free cells can sit.
    const g = site.template.geometry;
    const reach = (g.box ? Math.sqrt(g.major * g.major + g.minor * g.minor) : g.major) + 15;
    if (dist2(o.x, o.y, site.x, site.y) > reach * reach) {
      // Standing on the adjusted goal (the nearest free spot) is as close as it gets: build from there.
      const arrived = this.moveToward(o, site.x, site.y, reach - 5);
      const spot = o.pathGoal?.x === site.x && o.pathGoal.y === site.y ? o.goalPos : undefined;
      if (!arrived || !spot || dist2(o.x, o.y, spot.x, spot.y) > 10 * 10) return;
    }
    o.path = [];
    this.turnToward(o, datan2(site.y - o.y, site.x - o.x));
    const step = this.powerFactor(o.owner) / site.template.buildFrames;
    site.built = Math.min(1, site.built + step);
    site.health = Math.min(site.maxHealth, site.health + site.maxHealth * step);
    o.lastFireFrame = this.frame;
    if (site.built >= 1) {
      this.events.push({ t: 'built', id: site.id });
      // DozerAIUpdate: when done, back off five pathfind cells away from the building.
      const away = datan2(o.y - site.y, o.x - site.x);
      this.setOrder(o, { kind: 'move', x: o.x + dcos(away) * 50, y: o.y + dsin(away) * 50, attackMove: false });
    }
  }

  private updateGather(o: GameObject, order: Extract<Order, { kind: 'gather' }>): void {
    const g = o.template.gatherer!;
    switch (order.phase) {
      case 'toDock': {
        let dock = this.get(order.dock);
        if (!dock || dock.boxes <= 0) {
          dock = this.nearestDock(o.x, o.y, g.scanDistance);
          if (!dock) {
            this.setOrder(o, { kind: 'idle' });
            return;
          }
          order.dock = dock.id;
        }
        if (this.arriveAt(o, dock)) {
          // AIDockProcessDockState: the first box comes one action delay after docking.
          order.phase = 'loading';
          order.timer = g.dockFrames;
        }
        break;
      }
      case 'loading': {
        const dock = this.get(order.dock);
        if (!dock || dock.boxes <= 0) {
          order.phase = o.boxes > 0 ? 'toCenter' : 'toDock';
          return;
        }
        if (--order.timer > 0) {
          return;
        }
        // SupplyWarehouseDockUpdate::action: one box per SupplyWarehouseActionDelay.
        dock.boxes--;
        o.boxes++;
        if (dock.boxes <= 0 && dock.template.deleteWhenEmpty) {
          // destroyObject: an emptied pile simply disappears (no death effects).
          this.kill(dock, 'REMOVED', true);
        }
        if (o.boxes >= g.maxBoxes || dock.boxes <= 0) {
          order.phase = 'toCenter';
        } else {
          order.timer = g.dockFrames;
        }
        break;
      }
      case 'toCenter': {
        let center = this.get(order.center);
        if (!center || center.owner !== o.owner || !center.template.isSupplyCenter || center.built < 1) {
          center = this.nearestSupplyCenter(o);
          if (!center) {
            return;
          }
          order.center = center.id;
        }
        const pad = this.dockPoint(center, 'dockaction');
        if (!pad) {
          if (this.arriveAt(o, center)) {
            order.phase = 'unloading';
            order.timer = g.centerFrames;
          }
          break;
        }
        // Docks with bones (the USA supply pad) take one docker at a time; the rest queue at DockWaiting points.
        if (!this.claimDock(center, o)) {
          const waiting = this.waitingPoint(center, o);
          this.moveToward(o, waiting.x, waiting.y, 6);
          break;
        }
        if (this.moveToward(o, pad.x, pad.y, 2)) {
          o.x = pad.x;
          o.y = pad.y;
          order.phase = 'unloading';
          order.timer = g.centerFrames;
        }
        break;
      }
      case 'unloading': {
        if (--order.timer > 0) {
          return;
        }
        // SupplyCenterDockUpdate::action: every box at once after SupplyCenterActionDelay.
        this.players[o.owner]!.money += o.boxes * VALUE_PER_SUPPLY_BOX;
        o.boxes = 0;
        const center = this.get(order.center);
        if (center?.dockedBy === o.id) center.dockedBy = 0;
        order.phase = 'toDock';
        break;
      }
    }
  }

  /** World position of a baked logic bone of an object (rotated by its facing). */
  dockPoint(o: GameObject, bone: string): Point | undefined {
    const b = this.templates.bone(o.template.name, bone);
    if (!b) return undefined;
    const c = dcos(o.angle);
    const s = dsin(o.angle);
    return { x: o.x + b[0] * c - b[1] * s, y: o.y + b[0] * s + b[1] * c };
  }

  /** Reserves a single-occupancy dock; true if `o` holds it (a stale holder is released). */
  private claimDock(dock: GameObject, o: GameObject): boolean {
    const holder = dock.dockedBy ? this.get(dock.dockedBy) : undefined;
    const holding =
      holder &&
      !holder.dead &&
      ((holder.order.kind === 'gather' && holder.order.center === dock.id && (holder.order.phase === 'toCenter' || holder.order.phase === 'unloading')) ||
        (holder.order.kind === 'dock' && holder.order.target === dock.id));
    if (!holding || holder === o) {
      dock.dockedBy = o.id;
      return true;
    }
    return false;
  }

  /** DockWaitingNN bone for a queued docker (spread by id), or a point just outside the dock. */
  private waitingPoint(dock: GameObject, o: GameObject): Point {
    const points: Point[] = [];
    for (let i = 1; i <= 16; i++) {
      const p = this.dockPoint(dock, `dockwaiting${String(i).padStart(2, '0')}`);
      if (!p) break;
      points.push(p);
    }
    if (points.length) return points[o.id % points.length]!;
    const away = datan2(o.y - dock.y, o.x - dock.x);
    const r = this.radiusOf(dock) + 40;
    return { x: dock.x + dcos(away) * r, y: dock.y + dsin(away) * r };
  }


  /** Moves next to a structure; true once within docking distance. */
  private arriveAt(o: GameObject, target: GameObject): boolean {
    const reach = this.radiusOf(target) + 20;
    if (dist2(o.x, o.y, target.x, target.y) <= reach * reach) {
      o.path = [];
      return true;
    }
    this.moveToward(o, target.x, target.y, reach - 8);
    return false;
  }

  private nearestDock(x: number, y: number, maxDistance: number): GameObject | undefined {
    let best: GameObject | undefined;
    let bestD = maxDistance * maxDistance;
    for (const o of this.objects) {
      if (!o.dead && o.template.supplyBoxes > 0 && o.boxes > 0) {
        const d = dist2(x, y, o.x, o.y);
        if (d < bestD) {
          bestD = d;
          best = o;
        }
      }
    }
    return best;
  }

  private nearestSupplyCenter(unit: GameObject): GameObject | undefined {
    let best: GameObject | undefined;
    let bestD = Infinity;
    for (const o of this.objects) {
      if (!o.dead && o.owner === unit.owner && o.template.isSupplyCenter && o.built >= 1) {
        const d = dist2(unit.x, unit.y, o.x, o.y);
        if (d < bestD) {
          bestD = d;
          best = o;
        }
      }
    }
    return best;
  }

  // ---------------------------------------------------------------------------------------
  // Containers (transports, garrisons), repair and healing
  // ---------------------------------------------------------------------------------------

  /** ChinookAIUpdate: land for waiting passengers and ordinary evacuation. */
  private updateHelicopterBoarding(c: GameObject): boolean {
    const unloading = c.order.kind === 'unload';
    if (!unloading && c.order.kind !== 'idle') return false;
    const waiting = this.objects.some((p) => !p.dead && p.order.kind === 'enter' && p.order.target === c.id && this.canEnter(p, c));
    if (!waiting && !unloading) return false;
    const ground = terrainHeight(this.map, c.x, c.y);
    const loco = this.locomotorOf(c)!;
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) this.airStep(c, loco, { x: c.holdX, y: c.holdY, z: ground, onPath: 0, speed: 0 }, { preciseZ: true, ultra: true });
    if (c.z <= ground + 1) {
      c.z = ground;
      c.vz = 0;
      if (unloading) {
        this.updateUnload(c);
      }
    }
    return true;
  }

  canCombatDrop(c: GameObject, target?: GameObject): boolean {
    if (c.dead || c.containedIn || !c.template.chinook?.ropes || !c.passengers.some((id) => this.get(id)?.template.kindOf.has('CAN_RAPPEL'))) return false;
    // ActionManager::canEnterObject(COMBATDROP_INTO): civilian structures only.
    return !target || (!target.dead && target.built >= 1 && target.template.container?.kind === 'garrison' && target.neutralHome && this.canSee(c, target));
  }

  private updateCombatDrop(c: GameObject, order: Extract<Order, { kind: 'combatDrop' }>): void {
    const md = c.template.chinook!;
    const target = this.get(order.target);
    const x = target?.x ?? order.x;
    const y = target?.y ?? order.y;
    if (!order.dropping && dist2(c.x, c.y, x, y) > 100) {
      this.moveToward(c, x, y, 5);
      return;
    }
    const z = Math.max(this.groundZ(c), terrainHeight(this.map, x, y) + (target?.template.geometry.height ?? 0) + md.minDropHeight);
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) this.airStep(c, this.locomotorOf(c)!, { x, y, z, onPath: 0, speed: 0 }, { preciseZ: true, ultra: true });
    if (!order.dropping) {
      if (Math.abs(c.z - z) > 3 || dist2(c.x, c.y, x, y) > 100) return;
      order.dropping = true;
      c.boxes = 0; // ChinookCombatDropState loses carried supplies.
      order.next = Array.from({ length: md.ropes }, () => this.frame + Math.floor(this.rng.next() * (md.delayMax - md.delayMin + 1)));
    }
    for (let rope = 0; rope < order.next.length; rope++) {
      if (this.frame < order.next[rope]!) continue;
      const p = c.passengers.map((id) => this.get(id)).find((p) => p?.template.kindOf.has('CAN_RAPPEL'));
      if (!p) continue;
      const bone = this.templates.bone(c.template.name, `ropeend${String(rope + 1).padStart(2, '0')}`) ?? [0, (rope - (md.ropes - 1) / 2) * 5, 0];
      c.passengers = c.passengers.filter((id) => id !== p.id);
      p.containedIn = 0;
      p.x = c.x + bone[0] * dcos(c.angle) - bone[1] * dsin(c.angle);
      p.y = c.y + bone[0] * dsin(c.angle) + bone[1] * dcos(c.angle);
      p.z = c.z + bone[2];
      this.setOrder(p, { kind: 'idle' });
      p.rappel = { source: c.id, target: target?.id ?? 0, speed: md.rappelSpeed };
      p.modelFlags.add('RAPPELLING');
      order.next[rope] = this.frame + md.delayMin + Math.floor(this.rng.next() * (md.delayMax - md.delayMin + 1));
    }
    if (!c.passengers.some((id) => this.get(id)?.template.kindOf.has('CAN_RAPPEL')) && !this.objects.some((p) => !p.dead && p.rappel?.source === c.id)) this.setOrder(c, { kind: 'idle' });
  }

  /** AIRappelState: each ranger kills up to two garrison defenders; two costs its own life. */
  private updateRappel(p: GameObject): void {
    const r = p.rappel!;
    const target = this.get(r.target);
    const floor = terrainHeight(this.map, p.x, p.y) + (target?.template.geometry.height ?? 0);
    p.z = Math.max(floor, p.z - Math.min(r.speed, 160) / SIM_HZ);
    if (p.z > floor) return;
    p.rappel = undefined;
    p.modelFlags.delete('RAPPELLING');
    if (!target) { p.z = this.groundZ(p); return; }
    const enemies = target.passengers.map((id) => this.get(id)).filter((u): u is GameObject => !!u && !this.allied(p.owner, u.owner)).slice(0, 2);
    for (const enemy of enemies) this.kill(enemy, 'NORMAL');
    target.passengers = target.passengers.filter((id) => this.get(id));
    if (enemies.length === 2) { this.kill(p, 'NORMAL'); return; }
    if (!target.passengers.length && target.neutralHome) target.owner = -1;
    if (this.canEnter(p, target)) {
      p.containedIn = target.id;
      p.containedFrame = this.frame;
      target.passengers.push(p.id);
      if (target.owner < 0) target.owner = p.owner;
    } else this.placeOutside(target, p, p.angle);
  }

  /** Who is inside a container: a tunnel shows its owner's whole network. */
  passengersOf(c: GameObject): number[] {
    if (c.template.container?.kind === 'tunnel') return this.players[c.owner]?.tunnel ?? [];
    // An Overlord shows (and unloads) its bunker's occupants, not the add-on itself.
    const dest = this.containerFor(c);
    return dest !== c ? dest.passengers : c.template.container?.overlord ? [] : c.passengers;
  }

  /** GameData MaxTunnelCapacity. */
  private get maxTunnelCapacity(): number {
    return this.templates.rules.get('GameData', '')?.num('MaxTunnelCapacity', 10) ?? 10;
  }

  /** The player's finished, living tunnels (the network's entrances). */
  private tunnelsOf(owner: number, except?: GameObject): GameObject[] {
    return this.objects.filter((t) => t !== except && !t.dead && t.owner === owner && t.built >= 1 && t.template.container?.kind === 'tunnel');
  }

  usedSlots(c: GameObject): number {
    let used = 0;
    for (const id of c.passengers) {
      const p = this.byId.get(id);
      used += c.template.container?.kind === 'garrison' ? 1 : (p?.template.transportSlots ?? 1);
    }
    return used;
  }

  /** Whether `o` may board/garrison `c` now. */
  /** OverlordContain::getRedirectedContain: an Overlord carrying a bunker loads the bunker. */
  containerFor(c: GameObject): GameObject {
    if (!c.template.container?.overlord) return c;
    for (const id of c.passengers) {
      const rider = this.get(id);
      if (rider && rider.template.kindOf.has('PORTABLE_STRUCTURE') && rider.template.container) return rider;
    }
    return c;
  }

  canEnter(o: GameObject, entry: GameObject): boolean {
    if (this.canCrewVehicle(o, entry) || this.canPilotBoard(o, entry)) return true;
    const c = this.containerFor(entry);
    if (c !== entry && (o === entry || entry.built < 1 || entry.dead || entry.owner !== o.owner)) return false;
    const box = c.template.container;
    if (!box || o === c || o.containedIn || c.built < 1 || c.dead || !o.template.isUnit) {
      return false;
    }
    const friendly = c.owner === o.owner || (box.kind === 'heal' && this.allied(c.owner, o.owner)) || (box.kind === 'garrison' && c.owner < 0);
    if (!friendly || (this.locomotorOf(c)?.air && !c.template.chinook) || o.template.transportSlots <= 0) {
      return false;
    }
    if (c.sell || o.dead || o.built < 1 || (c.subdualDamage ?? 0) >= c.maxHealth) return false;
    const kinds = o.template.kindOf;
    if (box.kind === 'garrison' && (kinds.has('NO_GARRISON') || (c.health <= c.maxHealth * REALLY_DAMAGED_RATIO && !c.template.kindOf.has('GARRISONABLE_UNTIL_DESTROYED')))) return false;
    if (box.allowKinds.length && !box.allowKinds.some((k) => kinds.has(k))) {
      return false;
    }
    if (box.forbidKinds.some((k) => kinds.has(k))) {
      return false;
    }
    if (box.kind === 'heal' && (o.health >= o.maxHealth || !kinds.has('INFANTRY'))) {
      // ActionManager::canGetHealedAt: only damaged infantry.
      return false;
    }
    if (box.riders) {
      // RiderChangeContain::isValidContainerFor: listed rider types only, capacity unchecked (a new rider swaps in).
      return !c.scuttledAt && box.riders.some((r) => r.template === o.template.name);
    }
    if (box.kind === 'tunnel') {
      // TunnelTracker::isValidContainerFor: no aircraft, player-wide capacity.
      return !kinds.has('AIRCRAFT') && this.passengersOf(c).length < this.maxTunnelCapacity;
    }
    const need = box.kind === 'garrison' ? 1 : o.template.transportSlots;
    return this.usedSlots(c) + need <= box.slots;
  }

  private updateEnter(o: GameObject, order: Extract<Order, { kind: 'enter' }>): void {
    const c = this.get(order.target);
    if (!c || !this.canEnter(o, c)) {
      this.setOrder(o, { kind: 'idle' });
      return;
    }
    const reach = this.radiusOf(c) + 15;
    if (dist2(o.x, o.y, c.x, c.y) > reach * reach) {
      this.moveToward(o, c.x, c.y, reach - 5);
      return;
    }
    if (c.template.chinook && c.z > terrainHeight(this.map, c.x, c.y) + 1) return;
    if (this.canCrewVehicle(o, c)) {
      c.unmanned = false;
      this.capture(c, o.owner);
      this.kill(o, 'REMOVED', true);
      return;
    }
    if (this.canPilotBoard(o, c)) {
      // VeterancyCrateCollide (IsPilot): gainExpForLevel(pilot's level), and the pilot is spent.
      c.level = Math.min(3, c.level + o.level);
      this.events.push({ t: 'promoted', id: c.id, level: c.level });
      this.kill(o, 'REMOVED', true);
      return;
    }
    if (this.checkBoobyTrap(c, o) && (c.dead || o.dead)) {
      return;
    }
    const entry = c;
    const dest = this.containerFor(entry);
    // RiderChangeContain::onContaining: the old rider is put out instantly (no scuttle).
    if (dest.template.container?.riders && dest.passengers.length) this.evacuate(dest, true);
    o.containedIn = dest.id;
    o.containedFrame = this.frame;
    if (c.template.container?.kind === 'tunnel') this.players[c.owner]!.tunnel.push(o.id);
    else dest.passengers.push(o.id);
    this.onContaining(dest, o);
    this.setOrder(o, { kind: 'idle' });
    if (c.template.container?.kind === 'garrison' && c.owner < 0) {
      c.owner = o.owner;
    }
  }

  /**
   * VeterancyCrateCollide::isValidToExecute for a pilot: a ranked pilot and one of his own
   * trainable ground vehicles (RequiredKindOf/ForbiddenKindOf) that can still rank up.
   */
  canCrewVehicle(p: GameObject, v: GameObject): boolean {
    return !!v.unmanned && !v.dead && !p.dead && !p.containedIn && p.template.kindOf.has('INFANTRY') && p.owner >= 0;
  }

  canPilotBoard(p: GameObject, v: GameObject): boolean {
    const pv = p.template.pilotVet;
    if (!pv || p.level <= 0 || v.dead || v === p || v.owner !== p.owner || v.built < 1) return false;
    const k = v.template.kindOf;
    if ((pv.kinds.length && !pv.kinds.some((x) => k.has(x))) || pv.notKinds.some((x) => k.has(x))) return false;
    return v.template.trainable && v.level < 3 && !this.locomotorOf(v)?.air;
  }

  /** Passengers ride along; they may shoot out if the container allows it. */
  private updateContained(o: GameObject): void {
    const c = this.get(o.containedIn);
    if (!c) {
      o.containedIn = 0;
      return;
    }
    o.x = c.x;
    o.y = c.y;
    o.z = c.z;
    if (this.isDisabled(c)) return;
    if (c.template.container?.internetHack && o.template.hackInternet) {
      // InternetHackContain orders everyone inside to hack.
      if (o.order.kind !== 'hack') this.startHack(o);
      this.updateHack(o, o.order as Extract<Order, { kind: 'hack' }>);
      return;
    }
    // PassengersFireUpgrade (Helix bunker) lets passengers shoot; nested riders never do.
    const canFire = c.template.container?.passengersFire === true || c.passengersFire;
    // OverlordContain::isPassengerAllowedToFire: a carried Overlord's riders hold fire.
    const nested = c.containedIn !== 0 && c.template.container?.overlord === true;
    if (!canFire || nested) {
      return;
    }
    if (o.order.kind === 'idle') {
      this.updateIdle(o);
    } else if (o.order.kind === 'attack') {
      this.updateAttack(o, o.order);
    } else {
      this.setOrder(o, { kind: 'idle' });
    }
  }

  /**
   * ConvertToCarBombCrateCollide::isValidToExecute: a living ground vehicle (not aircraft or
   * boat) of an ally or neutral, with a CARBOMB weapon set, not already a car bomb.
   */
  canCarBomb(o: GameObject, car: GameObject): boolean {
    return (
      !car.dead &&
      car.template.kindOf.has('VEHICLE') &&
      !car.template.kindOf.has('AIRCRAFT') &&
      !car.template.kindOf.has('BOAT') &&
      (car.owner === o.owner || car.owner < 0) &&
      car.template.weaponSets.some((s) => s.conditions.includes('CARBOMB')) &&
      !car.weaponFlags.has('CARBOMB')
    );
  }

  /** CrateCollide::isValidToExecute shared checks. */
  private crateTargetValid(o: GameObject, other: GameObject, buildingPickup: boolean): boolean {
    if (other.dead || other.owner < 0 || o.containedIn) return false;
    const building = buildingPickup && other.template.isStructure;
    if (!other.template.locomotor && !building) return false;
    if (this.isAirborne(o) && !building) return false;
    return !other.template.kindOf.has('PARACHUTE');
  }

  /** Whether `o` can hijack or sabotage `target` (right-click / HIJACK_VEHICLE / SABOTAGE_BUILDING). */
  canInfiltrate(o: GameObject, target: GameObject): boolean {
    return this.canHijack(o, target) || this.sabotageFor(o, target) !== undefined;
  }

  /** ConvertToHijackedVehicleCrateCollide::isValidToExecute. */
  canHijack(o: GameObject, v: GameObject): boolean {
    const h = o.template.hijacker;
    if (!h || !this.crateTargetValid(o, v, false)) return false;
    const kinds = v.template.kindOf;
    if (h.requiredKinds.some((k) => !kinds.has(k)) || h.forbiddenKinds.some((k) => kinds.has(k))) return false;
    if (kinds.has('IMMUNE_TO_CAPTURE') || kinds.has('AIRCRAFT') || kinds.has('BOAT') || kinds.has('DRONE') || v.hijacked) return false;
    if (!this.isEnemy(o, v)) return false;
    // Don't jack transports that may carry hostile passengers.
    return !(kinds.has('TRANSPORT') && this.passengersOf(v).length > 0);
  }

  /** The Saboteur's Sabotage*CrateCollide module that applies to this building, if any. */
  private sabotageFor(o: GameObject, b: GameObject): ThingTemplate['sabotage'][number] | undefined {
    if (!o.template.sabotage.length || !this.crateTargetValid(o, b, true) || b.built < 1 || !this.isEnemy(o, b)) return undefined;
    const k = b.template.kindOf;
    return o.template.sabotage.find((m) => {
      switch (m.cls) {
        case 'SabotagePowerPlantCrateCollide':
          return k.has('FS_POWER');
        case 'SabotageSuperweaponCrateCollide':
          return k.has('FS_SUPERWEAPON') || k.has('FS_STRATEGY_CENTER');
        case 'SabotageCommandCenterCrateCollide':
          return k.has('COMMANDCENTER');
        case 'SabotageSupplyCenterCrateCollide':
          return k.has('FS_SUPPLY_CENTER');
        case 'SabotageSupplyDropzoneCrateCollide':
          return k.has('FS_SUPPLY_DROPZONE');
        case 'SabotageMilitaryFactoryCrateCollide':
          return !k.has('AIRCRAFT_CARRIER') && (k.has('FS_BARRACKS') || k.has('FS_WARFACTORY') || k.has('FS_AIRFIELD'));
        case 'SabotageFakeBuildingCrateCollide':
          return k.has('FS_FAKE');
        case 'SabotageInternetCenterCrateCollide':
          return k.has('FS_INTERNET_CENTER');
        default:
          return false;
      }
    });
  }

  /** Runs into the target; on contact the hijack / sabotage executes and the infiltrator is used up. */
  private updateInfiltrate(o: GameObject, order: Extract<Order, { kind: 'infiltrate' }>): void {
    const t = this.get(order.target);
    if (!t || !this.canInfiltrate(o, t) || (order.guard && !this.guardChaseValid(o, t, order.guard))) {
      if (order.guard) order.guard.nextScan = this.frame + GUARD_RETURN_SCAN_FRAMES;
      this.setOrder(o, order.guard ?? { kind: 'idle' });
      return;
    }
    if (!this.arriveAt(o, t)) return;
    if (this.canHijack(o, t)) this.hijack(o, t);
    else this.sabotage(o, t, this.sabotageFor(o, t)!);
  }

  /**
   * ConvertToHijackedVehicleCrateCollide::executeCrateBehavior: the vehicle joins the hijacker's
   * side at the higher of their ranks. A vehicle with a pilot to eject keeps the hijacker hidden
   * inside (HijackerUpdate) to climb out when it dies; otherwise he is spent.
   */
  private hijack(o: GameObject, v: GameObject): void {
    const from = v.owner;
    v.owner = o.owner;
    v.hijacked = true;
    v.neutralHome = false;
    this.setOrder(v, { kind: 'idle' });
    v.level = o.level = Math.max(v.level, o.level);
    this.events.push({ t: 'captured', id: v.id, from, to: o.owner });
    this.events.push({ t: 'sound', event: 'HijackDriver', x: v.x, y: v.y, z: v.z, owner: v.owner });
    if (!v.template.dies.ejectPilot.length) {
      this.kill(o, 'REMOVED', true);
      return;
    }
    o.hijacking = v.id;
    o.masked = true;
    o.unselectable = true;
    this.setOrder(o, { kind: 'idle' });
  }

  /**
   * UndeadBody::startSecondLife: full health at SecondLifeMaxHealth with the SECOND_LIFE armor,
   * then a slow death is picked as if dying. The Battle Bus's own one throws it into the air
   * (FXStartUndeath/OCLStartUndeath), hurting passengers by PercentDamageToPassengers.
   */
  private startSecondLife(o: GameObject, deathType: string): void {
    o.secondLife = 1;
    o.maxHealth = o.template.undeadMaxHealth!;
    o.health = o.maxHealth;
    o.armorFlags.add('SECOND_LIFE');
    const all = o.template.slowDeaths;
    const weights = all.map((m) => (this.dieApplies(o, m.mux, deathType) ? Math.max(m.probability, 1) : 0));
    const total = weights.reduce((a, b) => a + b, 0);
    let roll = 1 + Math.floor(this.rng.next() * Math.max(1, total));
    const index = weights.findIndex((w) => w > 0 && (roll -= w) <= 0);
    const m = all[index];
    if (!m || m.cls !== 'BattleBusSlowDeathBehavior') {
      o.secondLife = 2;
      return;
    }
    o.secondLifeModule = index;
    o.secondLifeGround = this.frame + 5;
    this.busFx(o, m.block.get('FXStartUndeath'), m.block.get('OCLStartUndeath'));
    this.setOrder(o, { kind: 'idle' });
    const ph = o.template.physics;
    if (ph) {
      const t = o.tumble ?? { vx: 0, vy: 0, vz: 0, pitch: 0, roll: 0, pr: 0, rr: 0, yr: 0 };
      t.vx = 0;
      t.vy = 0;
      t.vz += m.block.num('ThrowForce', 1) / Math.max(0.01, ph.mass);
      // PhysicsBehavior::applyRandomRotation.
      t.yr += ph.shockYaw * (this.rng.next() * 2 - 1);
      t.pr += ph.shockPitch * (this.rng.next() * 2 - 1);
      t.rr += ph.shockRoll * (this.rng.next() * 2 - 1);
      o.tumble = t;
      o.path = [];
    }
    const pct = m.block.get('PercentDamageToPassengers');
    const share = pct === undefined ? 0 : parseFloat(pct) / (pct.includes('%') ? 100 : 1);
    for (const id of [...o.passengers]) {
      const p = this.get(id);
      if (!p || share <= 0) continue;
      if (share >= 1) this.kill(p, 'NORMAL');
      else this.damage(p, p.maxHealth * share, 'UNRESISTABLE', o.owner, o.id, 'NORMAL');
    }
  }

  /** BattleBusSlowDeathBehavior::update (first death): land as a held hulk; an empty hulk dies with EXTRA_4. */
  private updateSecondLife(o: GameObject): void {
    const m = o.template.slowDeaths[o.secondLifeModule]!;
    const now = this.frame * ENGINE_FRAMES_PER_TICK + 1;
    if (o.secondLife === 1) {
      if (this.frame > o.secondLifeGround && !o.tumble && o.z <= this.groundZ(o) + 1) {
        o.secondLife = 2;
        this.busFx(o, m.block.get('FXHitGround'), m.block.get('OCLHitGround'));
        o.modelFlags.add('SECOND_LIFE');
        this.setOrder(o, { kind: 'idle' });
        o.held = true;
      }
      return;
    }
    const delay = Math.ceil((m.block.num('EmptyHulkDestructionDelay', 0) * 30) / 1000);
    if (!delay) return;
    if (o.passengers.length) o.hulkPenalty = 0;
    else if (!o.hulkPenalty) o.hulkPenalty = now + delay;
    else if (now > o.hulkPenalty) this.kill(o, 'EXTRA_4');
  }

  private busFx(o: GameObject, fx: string | undefined, ocl: string | undefined): void {
    if (fx?.trim()) this.events.push({ t: 'fx', fx: fx.trim(), owner: o.owner, x: o.x, y: o.y, z: o.z });
    if (ocl?.trim()) {
      this.events.push({ t: 'ocl', id: o.id, ocl: ocl.trim() });
      this.powers.runOcl(ocl.trim(), o.owner, o.x, o.y, o, 'CREATE_AT_LOCATION', 1);
    }
  }

  /** HijackerUpdate::update: ride along; when the vehicle is gone, climb out where it was. */
  private updateHijacker(o: GameObject): void {
    const v = this.get(o.hijacking);
    if (v && !v.dead) {
      o.x = v.x;
      o.y = v.y;
      o.z = v.z;
      v.level = o.level = Math.max(v.level, o.level);
      return;
    }
    o.hijacking = 0;
    o.masked = false;
    o.unselectable = false;
    o.z = this.groundZ(o);
    this.setOrder(o, { kind: 'idle' });
  }

  /** Sabotage*CrateCollide::executeCrateBehavior, then the Saboteur is gone. */
  private sabotage(o: GameObject, b: GameObject, m: ThingTemplate['sabotage'][number]): void {
    const victim = this.players[b.owner];
    const me = this.players[o.owner];
    switch (m.cls) {
      case 'SabotagePowerPlantCrateCollide':
        if (victim) victim.powerSabotagedUntil = this.frame + m.frames;
        break;
      case 'SabotageSuperweaponCrateCollide':
      case 'SabotageCommandCenterCrateCollide':
        this.powers.restartRecharge(b);
        break;
      case 'SabotageSupplyCenterCrateCollide':
      case 'SabotageSupplyDropzoneCrateCollide': {
        if (b.template.oclUpdate) this.resetOclTimer(b);
        const cash = Math.min(m.cash, victim?.money ?? 0);
        if (victim && me && cash > 0) {
          victim.money -= cash;
          me.money += cash;
          this.events.push({ t: 'cash', amount: cash, x: o.x, y: o.y });
          this.events.push({ t: 'cash', amount: -cash, x: b.x, y: b.y });
        }
        break;
      }
      case 'SabotageMilitaryFactoryCrateCollide':
        b.disabledUntil = Math.max(b.disabledUntil, this.frame + m.frames);
        break;
      case 'SabotageInternetCenterCrateCollide':
        // Hacked for the duration, and the hackers inside with it.
        b.disabledUntil = Math.max(b.disabledUntil, this.frame + m.frames);
        for (const id of b.passengers) {
          const h = this.get(id);
          if (h) h.disabledUntil = Math.max(h.disabledUntil, this.frame + m.frames);
        }
        break;
      case 'SabotageFakeBuildingCrateCollide':
        this.damage(b, b.maxHealth, 'UNRESISTABLE', o.owner, o.id, 'DETONATED');
        break;
    }
    this.kill(o, 'REMOVED', true);
  }

  /** The Terrorist runs to the car and climbs in: the car becomes his side's car bomb. */
  private updateCarBomb(o: GameObject, order: Extract<Order, { kind: 'carBomb' }>): void {
    const car = this.get(order.target);
    if (!car || !this.canCarBomb(o, car)) {
      this.setOrder(o, { kind: 'idle' });
      return;
    }
    if (!this.arriveAt(o, car)) {
      return;
    }
    if (this.checkBoobyTrap(car, o) && (car.dead || o.dead)) {
      return;
    }
    car.weaponFlags.add('CARBOMB');
    car.clip = this.weaponsOf(car).primary?.clipSize ?? 0;
    car.owner = o.owner;
    car.neutralHome = false;
    car.level = Math.max(car.level, o.level);
    this.setOrder(car, { kind: 'idle' });
    this.events.push({ t: 'carBomb', id: car.id, fx: o.template.carBomber?.fx });
    this.events.push({ t: 'captured', id: car.id, from: -1, to: o.owner });
    this.kill(o, 'REMOVED', true);
  }

  /** Hacker: start unpacking the laptop (duration varies by ±PackUnpackVariationFactor). */
  private startHack(o: GameObject): void {
    const h = o.template.hackInternet!;
    const variation = 1 - h.variation + this.rng.next() * 2 * h.variation;
    this.setOrder(o, { kind: 'hack', phase: 'unpack', timer: Math.max(1, Math.round(h.unpackFrames * variation)) });
  }

  /** HackInternetAIUpdate: after unpacking, earn cash (by veterancy) and a little XP each update. */
  private updateHack(o: GameObject, order: Extract<Order, { kind: 'hack' }>): void {
    const h = o.template.hackInternet;
    if (!h) {
      this.setOrder(o, { kind: 'idle' });
      return;
    }
    if (--order.timer > 0) {
      return;
    }
    if (order.phase === 'hack') {
      const player = this.players[o.owner];
      if (player) player.money += h.amounts[o.level] ?? h.amounts[0]!;
      if (h.xpPerUpdate && o.template.trainable) {
        o.xp += h.xpPerUpdate;
        const req = o.template.experienceRequired;
        while (o.level < 3 && o.xp >= (req[o.level + 1] ?? Infinity)) {
          o.level++;
          this.events.push({ t: 'promoted', id: o.id, level: o.level });
        }
      }
    }
    order.phase = 'hack';
    order.timer = o.containedIn ? h.fastDelayFrames : h.delayFrames;
  }

  /** Player unloads respect the container's exit gate, including repeated unload commands. */
  private updateUnload(entry: GameObject): void {
    const c = entry.template.container?.kind === 'tunnel' ? entry : this.containerFor(entry);
    const ids = [...this.passengersOf(c)].filter((id) => !this.get(id)?.template.kindOf.has('PORTABLE_STRUCTURE'));
    if (!ids.length) { this.setOrder(entry, { kind: 'idle' }); return; }
    if (this.engineFrame < c.nextExitFrame) return;
    const delay = c.template.container?.exitDelay ?? 0;
    for (const [i, id] of ids.entries()) {
      const p = this.get(id);
      if (!p || p.dead) continue;
      this.placeOutside(c, p, i * Math.PI * 2 / ids.length);
      if (c.template.container?.kind === 'tunnel') this.players[c.owner]!.tunnel = this.players[c.owner]!.tunnel.filter((n) => n !== id);
      else c.passengers = c.passengers.filter((n) => n !== id);
      this.onRemoving(c, p, false);
      c.nextExitFrame = this.engineFrame + delay;
      if (delay) break;
    }
    if (!this.passengersOf(c).length) {
      this.setOrder(entry, { kind: 'idle' });
      if (c.template.container?.kind === 'garrison' && c.neutralHome) c.owner = -1;
    }
  }

  /** Original OpenContain module and object sounds, with module sounds limited to once per frame. */
  private containerSound(c: GameObject, entering: boolean): void {
    const key = entering ? 'lastEnterSound' : 'lastExitSound';
    const module = entering ? c.template.container?.enterSound : c.template.container?.exitSound;
    const event = c.template.block.get(entering ? 'SoundEnter' : 'SoundExit')?.trim();
    if (module && c[key] !== this.engineFrame) this.events.push({ t: 'sound', event: module, x: c.x, y: c.y, z: c.z, owner: c.owner });
    if (event) this.events.push({ t: 'sound', event, x: c.x, y: c.y, z: c.z, owner: c.owner });
    c[key] = this.engineFrame;
  }

  /** Unloads everyone immediately for destruction, capture, or rider replacement. */
  evacuate(entry: GameObject, swapping = false): void {
    const c = entry.template.container?.kind === 'tunnel' ? entry : this.containerFor(entry);
    const tunnel = c.template.container?.kind === 'tunnel';
    const ids = [...this.passengersOf(c)].filter((id) => !this.get(id)?.template.kindOf.has('PORTABLE_STRUCTURE'));
    ids.forEach((id, i) => {
      const p = this.byId.get(id);
      if (p && !p.dead) this.placeOutside(c, p, (i / Math.max(1, ids.length)) * Math.PI * 2);
    });
    if (tunnel) this.players[c.owner]!.tunnel = [];
    else c.passengers = c.passengers.filter((id) => !ids.includes(id));
    for (const id of ids) {
      const p = this.get(id);
      if (p) this.onRemoving(c, p, swapping);
    }
    if (c.template.container?.kind === 'garrison' && c.neutralHome) {
      c.owner = -1;
    }
  }

  /**
   * RiderChangeContain::onContaining: the rider's model condition, weapon set flag and command
   * set go on the bike, which takes the rider's rank (the rider keeps none while riding).
   */
  private onContaining(c: GameObject, p: GameObject, initialPayload = false): void {
    if (!initialPayload) this.containerSound(c, true);
    if (c.template.stealth?.rider) c.stealthDelay = p.template.stealth?.delayFrames ?? 0;
    const r = c.template.container?.riders?.find((x) => x.template === p.template.name);
    if (!r) return;
    c.modelFlags.add(r.modelFlag);
    c.weaponFlags.add(r.weaponFlag);
    c.commandSet = r.commandSet;
    c.level = p.level;
    c.xp = 0;
    p.level = 0;
    p.xp = 0;
  }

  /**
   * RiderChangeContain::onRemoving: the flags come off and the rank goes back to the rider. A
   * rider leaving on his own scuttles the bike: unselectable, ScuttleStatus, dead after ScuttleDelay.
   */
  private onRemoving(c: GameObject, p: GameObject, swapping: boolean): void {
    this.containerSound(c, false);
    const box = c.template.container;
    const r = box?.riders?.find((x) => x.template === p.template.name);
    if (!box?.riders || c.dead) return;
    if (r) {
      c.modelFlags.delete(r.modelFlag);
      c.weaponFlags.delete(r.weaponFlag);
      p.level = c.level;
      c.level = 0;
      c.xp = 0;
    }
    c.commandSet = c.template.commandSet;
    if (swapping) return;
    c.scuttledAt = this.frame;
    c.unselectable = true;
    if (box.scuttleState) c.modelFlags.add(box.scuttleState);
    if (!c.moving) c.held = true;
  }

  /** Puts an unloaded passenger on open ground beside its container, `angle` around it. */
  private placeOutside(c: GameObject, p: GameObject, angle: number): void {
    const r = this.radiusOf(c) + 14;
    const cell = this.grid.nearestOpen(this.grid.cellOf(c.x + dcos(angle) * r, c.y + dsin(angle) * r), 12);
    const at = cell >= 0 ? this.grid.centerOf(cell) : { x: c.x, y: c.y };
    p.x = at.x;
    p.y = at.y;
    p.z = this.groundZ(p);
    p.containedIn = 0;
    this.setOrder(p, { kind: 'idle' });
  }

  /**
   * HealContain::update: MaxHealth / TimeForFullHeal per engine frame; once inside for the whole
   * heal time the passenger is topped up and walks out the exit (rally side of the building).
   */
  private healContained(c: GameObject): void {
    const frames = Math.max(1, c.template.container!.framesForFullHeal);
    for (const id of [...c.passengers]) {
      const u = this.get(id);
      if (!u) continue;
      if ((this.frame - u.containedFrame) * ENGINE_FRAMES_PER_TICK >= frames) {
        this.heal(u, u.maxHealth);
        c.passengers = c.passengers.filter((p) => p !== id);
        const exit = this.exitPoint(c, c.template.exitRally);
        this.placeOutside(c, u, datan2(exit.y - c.y, exit.x - c.x));
      } else {
        this.heal(u, (u.maxHealth / frames) * ENGINE_FRAMES_PER_TICK);
      }
    }
  }

  /** ActionManager::canGetRepairedAt: a damaged ground vehicle at an allied REPAIR_PAD dock. */
  canGetRepairedAt(o: GameObject, pad: GameObject): boolean {
    return (
      pad.template.repairDock !== undefined &&
      this.allied(pad.owner, o.owner) &&
      !pad.sell &&
      !pad.dead &&
      pad.built >= 1 &&
      !o.dead &&
      !o.containedIn &&
      o.template.locomotor !== undefined &&
      o.template.kindOf.has('VEHICLE') &&
      !o.template.kindOf.has('AIRCRAFT') &&
      o.health < o.maxHealth
    );
  }

  /**
   * AIDockMachine + RepairDockUpdate: one docker at a time drives DockStart → DockAction and is
   * repaired there by its missing health / TimeForFullHeal per engine frame (fixed when it
   * docks), then leaves through DockEnd; the rest wait at the DockWaiting bones.
   */
  private updateDock(o: GameObject, order: Extract<Order, { kind: 'dock' }>): void {
    const pad = this.get(order.target);
    if (!pad || pad.dead || pad.sell || !this.allied(pad.owner, o.owner)) {
      o.dockState = 0;
      this.setOrder(o, { kind: 'idle' });
      return;
    }
    const finish = (): void => {
      o.dockState = 0;
      pad.dockState = 0;
      if (pad.dockedBy === o.id) pad.dockedBy = 0;
      this.setOrder(o, { kind: 'idle' });
    };
    switch (order.phase) {
      case 'approach': {
        if (o.health >= o.maxHealth) return finish();
        if (!this.claimDock(pad, o)) {
          const waiting = this.waitingPoint(pad, o);
          this.moveToward(o, waiting.x, waiting.y, 6);
          return;
        }
        const start = this.dockPoint(pad, 'dockstart');
        if (!start) {
          if (this.arriveAt(o, pad)) order.phase = 'action';
          return;
        }
        if (this.moveToward(o, start.x, start.y, 4)) {
          order.phase = 'enter';
          o.dockState = pad.dockState = 1;
        }
        return;
      }
      case 'enter': {
        const at = this.dockPoint(pad, 'dockaction')!;
        if (this.moveToward(o, at.x, at.y, 2)) {
          o.x = at.x;
          o.y = at.y;
          order.phase = 'action';
        }
        return;
      }
      case 'action': {
        o.path = [];
        o.dockState = pad.dockState = 2;
        if (order.rate === 0) order.rate = (o.maxHealth - o.health) / pad.template.repairDock!.framesForFullHeal;
        if (o.health >= o.maxHealth) {
          o.dockState = pad.dockState = 3;
          order.phase = 'exit';
          return;
        }
        this.heal(o, order.rate * ENGINE_FRAMES_PER_TICK);
        return;
      }
      case 'exit': {
        // DockUpdate::onExitReached frees the dock for the next docker.
        const end = this.dockPoint(pad, 'dockend');
        if (!end || this.moveToward(o, end.x, end.y, 8)) finish();
        return;
      }
    }
  }

  /** ActionManager::canRepairObject: live, completed allied or neutral structures. */
  canRepair(o: GameObject, target: GameObject): boolean {
    return o.template.repairRate > 0 && !o.dead && !target.dead && !target.sell && target.built >= 1 && target.template.isStructure && target.health < target.maxHealth && (target.owner < 0 || this.allied(o.owner, target.owner));
  }

  private updateRepair(o: GameObject, order: Extract<Order, { kind: 'repair' }>): void {
    const target = this.get(order.target);
    if (!target || !this.canRepair(o, target)) {
      this.setOrder(o, { kind: 'idle' });
      return;
    }
    const reach = this.radiusOf(target) + 15;
    if (dist2(o.x, o.y, target.x, target.y) > reach * reach) {
      this.moveToward(o, target.x, target.y, reach - 5);
      return;
    }
    o.path = [];
    this.turnToward(o, datan2(target.y - o.y, target.x - o.x));
    this.heal(target, target.maxHealth * o.template.repairRate * FRAME_SECONDS);
    o.lastFireFrame = this.frame;
  }

  /** BaseRegenerateUpdate and AutoHealBehavior. */
  private updateHealing(o: GameObject): void {
    const area = o.template.autoHeal;
    if (area && !this.isDisabled(o) && area.radius > 0 && !o.healBurstDone && (area.startsActive || o.autoHealActive) && (this.frame + o.id) % area.delayFrames === 0) {
      const r2 = area.radius * area.radius;
      for (const other of this.objects) {
        if (!other.dead && other.owner === o.owner && other !== o && dist2(other.x, other.y, o.x, o.y) <= r2 && (!area.kindOf.length || area.kindOf.some((k) => other.template.kindOf.has(k)))) {
          this.heal(other, area.amount);
        }
      }
      o.healBurstDone = area.singleBurst;
    }
    if (o.health >= o.maxHealth || o.built < 1) {
      return;
    }
    const t = o.template;
    if (t.baseRegen && this.frame - o.lastDamageFrame > BASE_REGEN_DELAY_FRAMES) {
      this.heal(o, o.maxHealth * BASE_REGEN_PER_SECOND * FRAME_SECONDS);
    }
    // DefaultThingTemplate's inheritable AutoHealBehavior is a separate module
    // on every trainable object: elite/heroic heal 10 HP/s after 5s without damage.
    if (t.trainable && o.level >= 2 && !this.isDisabled(o) &&
      this.frame - o.lastDamageFrame >= 5 * SIM_HZ &&
      (this.frame - o.lastDamageFrame) % SIM_HZ === 0) {
      this.heal(o, 10);
    }
    const heal = t.autoHeal && t.autoHeal.radius === 0 ? t.autoHeal : undefined;
    // AutoHealBehavior: StartHealingDelay after damage; a draining mine's healing is stopped.
    if (
      heal && !this.isDisabled(o) &&
      (heal.startsActive || o.autoHealActive) &&
      !o.mine?.draining &&
      this.frame - o.lastDamageFrame >= heal.startDelayFrames &&
      heal.delayFrames > 0 &&
      (this.frame + o.id) % heal.delayFrames === 0
    ) {
      this.heal(o, heal.amount);
    }
  }

  // ---------------------------------------------------------------------------------------
  // Movement
  // ---------------------------------------------------------------------------------------

  /** Rotates body toward a heading; true when facing it closely enough to act. */
  private turnToward(o: GameObject, heading: number, turnScale = 1): boolean {
    const loco = this.locomotorOf(o);
    if (!loco) {
      return true;
    }
    const diff = wrapAngle(heading - o.angle);
    const damagedRate = loco.block.num('TurnRateDamaged', loco.turnRate * 180 / Math.PI);
    const rate = o.health <= o.maxHealth * 0.35 && damagedRate >= 0 ? Math.min(loco.turnRate, damagedRate * Math.PI / 180) : loco.turnRate;
    const step = rate * FRAME_SECONDS * turnScale;
    o.angle = wrapAngle(o.angle + Math.max(-step, Math.min(step, diff)));
    return Math.abs(diff) <= step + 0.15;
  }

  /** Original rotateObjAroundLocoPivot: rotate the center around the offset pivot. */
  private turnGround(o: GameObject, loco: LocomotorTemplate, goal: Point, scale: number, braking: boolean): void {
    const g = o.template.geometry;
    const offset = braking ? 0 : loco.block.num('TurnPivotOffset', 0) * (g.box ? Math.hypot(g.major, g.minor) : g.major);
    const px = o.x + dcos(o.angle) * offset, py = o.y + dsin(o.angle) * offset;
    if (offset && Math.abs(goal.x - px) < 0.1 && Math.abs(goal.y - py) < 0.1) return;
    this.turnToward(o, datan2(goal.y - py, goal.x - px), scale);
    o.x = px - dcos(o.angle) * offset;
    o.y = py - dsin(o.angle) * offset;
  }

  /**
   * Moves along a path toward (x, y). Returns true when within `tolerance`. Repaths when
   * the goal changes noticeably or periodically while chasing a moving target.
   */
  private moveToward(o: GameObject, x: number, y: number, tolerance: number, chasing = false): boolean {
    if (o.held) return dist2(o.x, o.y, x, y) <= tolerance * tolerance;
    const loco = this.locomotorOf(o);
    if (!loco || loco.speed <= 0) {
      return true;
    }
    if (loco.air) {
      return this.fly(o, loco, x, y, tolerance);
    }
    return this.driveGround(o, loco, x, y, tolerance, chasing);
  }

  // ---------------------------------------------------------------------------------------
  // Ground movement (AIUpdateInterface::doLocomotor, Path::computePointOnPath, AI collisions)
  // ---------------------------------------------------------------------------------------

  /** A mobile ground unit the pathfinder and AI collision logic know about. */
  private isGroundUnit(o: GameObject): boolean {
    if (o.dead || o.containedIn || !o.template.isUnit || o.para || o.rail || o.held) return false;
    const loco = this.locomotorOf(o);
    return loco !== undefined && !loco.air && loco.speed > 0;
  }

  /** AIUpdateInterface::isMoving: following a path (or on a move-away detour). */
  private isMovingUnit(o: GameObject): boolean {
    return o.order.kind !== 'idle' && o.path.length > 0 || o.moveAway !== undefined;
  }

  private footprintCache = new Map<ThingTemplate, { r: number; center: boolean }>();

  /** getRadiusAndCenter from the geometry's bounding circle. */
  private footprintOf(o: GameObject): { r: number; center: boolean } {
    let fp = this.footprintCache.get(o.template);
    if (!fp) {
      const g = o.template.geometry;
      fp = unitFootprint(g.box ? Math.sqrt(g.major * g.major + g.minor * g.minor) : g.major);
      this.footprintCache.set(o.template, fp);
    }
    return fp;
  }

  /** The unit as the pathfinder sees it, and how it regards others (crushable ones don't count). */
  private pathUnit(o: GameObject): PathUnit {
    const fp = this.footprintOf(o);
    return {
      id: o.id,
      r: fp.r,
      center: fp.center,
      relation: (id: number): 0 | 1 | 2 => {
        const u = this.byId.get(id);
        if (!u || u.dead || u === o || this.canCrush(o, u)) return 0;
        return this.allied(o.owner, u.owner) && o.owner >= 0 ? 1 : 2;
      },
    };
  }

  /** Pathfinder::updatePos / updateGoal for every ground unit, once per frame. */
  private markUnitsInPathfinder(): void {
    this.grid.clearUnits();
    for (const o of this.objects) {
      if (!this.isGroundUnit(o)) continue;
      const fp = this.footprintOf(o);
      this.grid.markUnit(o.x, o.y, fp.r, fp.center, o.id, this.isMovingUnit(o));
      if (o.goalPos) this.grid.markGoal(o.goalPos.x, o.goalPos.y, fp.r, fp.center, o.id);
    }
  }

  /**
   * PhysicsBehavior collisions between ground units: every overlapping pair runs
   * AIUpdateInterface::processCollision both ways. Units never shove each other; the AI
   * slows, waits, repaths or steps aside instead.
   */
  private unitCollisions(): void {
    const units = this.objects.filter((o) => this.isGroundUnit(o) && !o.template.kindOf.has('NO_COLLIDE'));
    for (let i = 0; i < units.length; i++) {
      const a = units[i]!;
      const ga = a.template.geometry;
      const ra = ga.box ? Math.sqrt(ga.major * ga.major + ga.minor * ga.minor) : ga.major;
      for (let j = i + 1; j < units.length; j++) {
        const b = units[j]!;
        const gb = b.template.geometry;
        const rb = gb.box ? Math.sqrt(gb.major * gb.major + gb.minor * gb.minor) : gb.major;
        if (Math.abs(a.x - b.x) > ra + rb || Math.abs(a.y - b.y) > ra + rb) continue;
        if (!geomCollides(a.x, a.y, a.angle, ga.box, ga.major, ga.minor, b.x, b.y, b.angle, gb.box, gb.major, gb.minor)) continue;
        this.processCollision(a, b);
        this.processCollision(b, a);
      }
    }
  }

  /** ThePartitionManager->getRelativeAngle2D: angle from the object's facing to a point. */
  private relativeAngle(o: GameObject, x: number, y: number): number {
    return wrapAngle(datan2(y - o.y, x - o.x) - o.angle);
  }

  /** AIUpdateInterface::hasHigherPathPriority: dozers, then vehicles over infantry, then whoever is in front. */
  private hasHigherPathPriority(o: GameObject, other: GameObject): boolean {
    const k = o.template.kindOf;
    const ko = other.template.kindOf;
    if (k.has('DOZER') !== ko.has('DOZER')) return k.has('DOZER');
    if (k.has('VEHICLE') && ko.has('INFANTRY')) return true;
    if (k.has('INFANTRY') && ko.has('VEHICLE')) return false;
    const ox = dcos(o.angle);
    const oy = dsin(o.angle);
    const tx = dcos(other.angle);
    const ty = dsin(other.angle);
    if (ox * tx + oy * ty <= 0) return o.id < other.id;
    const d = (ox + tx) * (other.x - o.x) + (oy + ty) * (other.y - o.y);
    if (d > 0) return false;
    if (d < 0) return true;
    return o.id < other.id;
  }

  /** AIUpdateInterface::blockedBy: is `other` in our way? */
  private blockedBy(o: GameObject, other: GameObject): boolean {
    const goal = o.goalPos ?? o.pathGoal;
    if (goal && Math.abs(goal.x - o.x) < CELL && Math.abs(goal.y - o.y) < CELL) return false;
    if (this.canCrush(o, other)) return false;
    if (!this.isGroundUnit(other)) return false;
    const otherMoving = this.isMovingUnit(other);
    const dx = o.x - other.x;
    const dy = o.y - other.y;
    const curD2 = dx * dx + dy * dy;
    const ox = dcos(o.angle);
    const oy = dsin(o.angle);
    const tx = dcos(other.angle);
    const ty = dsin(other.angle);
    const dot = ox * tx + oy * ty;
    if (o.template.kindOf.has('INFANTRY') && other.template.kindOf.has('INFANTRY') && dot <= 0.25) return false;
    if (curD2 < CELL * CELL * 0.0001) return this.hasHigherPathPriority(o, other);
    if (o.blockedFrames > 30 && dot <= 0) return false;
    const collisionAngle = this.relativeAngle(o, other.x, other.y);
    const otherAngle = this.relativeAngle(other, o.x, o.y);
    if (collisionAngle > Math.PI / 2 || collisionAngle < -Math.PI / 2) return false;
    const limit = (Math.PI / 4) * (otherMoving ? 1 : 0.75);
    if (collisionAngle > limit || collisionAngle < -limit) {
      if (dot <= 0) return false;
      if (otherMoving && (otherAngle > limit || otherAngle < -limit)) {
        const ex = dx + (ox - tx);
        const ey = dy + (oy - ty);
        if (curD2 > ex * ex + ey * ey) {
          if (this.hasHigherPathPriority(o, other)) return false;
        } else {
          return false;
        }
      } else {
        return false;
      }
    }
    return !other.dead;
  }

  /** AIUpdateInterface::calculateMaxBlockedSpeed: no faster than the blocker is moving away. */
  private maxBlockedSpeedFor(o: GameObject, other: GameObject): number {
    let vx = other.x - o.x;
    let vy = other.y - o.y;
    const len = Math.sqrt(vx * vx + vy * vy) || 1;
    vx /= len;
    vy /= len;
    const tx = dcos(other.angle);
    const ty = dsin(other.angle);
    const d = vx * tx + vy * ty;
    if (d < 0) return 0;
    const away = (this.isMovingUnit(other) ? Math.abs(other.speed) : 0) * d;
    const d2 = vx * dcos(o.angle) + vy * dsin(o.angle);
    if (d2 <= 0) return o.maxBlockedSpeed;
    return Math.min(away / d2, o.maxBlockedSpeed);
  }

  /** AIUpdateInterface::needToRotate: more than 6° off the way to our path goal. */
  private needToRotate(o: GameObject): boolean {
    if (o.path.length === 0) return false;
    return Math.abs(this.relativeAngle(o, o.lookX, o.lookY)) > Math.PI / 30;
  }

  /** The unit is busy with something it shouldn't be pushed out of (AI_BUSY / using an ability). */
  private isBusyForMoveAway(o: GameObject): boolean {
    const k = o.order.kind;
    return k === 'construct' || k === 'repair' || k === 'hack' || k === 'ability' || k === 'dock' || k === 'gather';
  }

  /**
   * AIUpdateInterface::processCollision (ground units): a moving unit that is blocked slows to
   * the blocker's pace, notes when it is stuck (so it repaths), makes infantry step aside for
   * vehicles, and in a head-on deadlock the lower-priority unit gets out of the way. Two
   * idle units on top of each other both move to a free spot.
   */
  private processCollision(o: GameObject, other: GameObject): void {
    if (this.frame < o.ignoreCollisionsUntil) return;
    const otherMoving = this.isMovingUnit(other);
    if (this.isMovingUnit(o)) {
      if (!this.blockedBy(o, other)) return;
      o.blockedNow = true;
      const maxSpeed = this.maxBlockedSpeedFor(o, other);
      if (maxSpeed < o.maxBlockedSpeed) o.maxBlockedSpeed = maxSpeed;
      if (!(other.moveAway && (other.moveAway.from1 === o.id || other.moveAway.from2 === o.id))) {
        if (other.template.kindOf.has('INFANTRY') && !o.template.kindOf.has('INFANTRY')) {
          if (!this.isBusyForMoveAway(other)) this.moveAwayFromUnit(other, o);
          return;
        }
      }
      if (o.blockedFrames === 0) o.blockedFrames = 1;
      if (!this.needToRotate(o)) {
        if (!otherMoving) {
          o.stuck = true;
          return;
        }
        if (this.blockedBy(other, o) && !this.needToRotate(other) && !this.hasHigherPathPriority(o, other)) {
          this.moveAwayFromUnit(o, other);
        }
      } else {
        o.blockedFrames = 1;
      }
      return;
    }
    if (!otherMoving && dist2(o.x, o.y, other.x, other.y) < CELL * CELL * 0.25) {
      // "Units ended up on top of each other": idle ones move to a legal spot.
      if (this.isBusyForMoveAway(o)) return;
      if (o.order.kind === 'idle') {
        const spot = this.grid.adjustDestination(o.x, o.y, this.pathUnit(o));
        if (spot && (spot.x !== o.x || spot.y !== o.y)) this.setOrder(o, { kind: 'move', x: spot.x, y: spot.y, attackMove: false });
      }
    }
  }

  /**
   * AIUpdateInterface::privateMoveAwayFromUnit / Pathfinder::getMoveAwayFromPath: step to
   * the nearest free spot whose box clears the other unit's path, as a temporary state
   * (AI_MOVE_OUT_OF_THE_WAY, up to 10 s) after which the unit carries on.
   */
  private moveAwayFromUnit(o: GameObject, unit: GameObject): void {
    if (o.dead || !this.isGroundUnit(o)) return;
    if (o.moveAway && (o.moveAway.from1 === unit.id || o.moveAway.from2 === unit.id)) {
      if (o.blockedNow) o.ignoreCollisionsUntil = this.frame + SIM_HZ * 2;
      return;
    }
    const avoid1 = unit.path.length ? [{ x: unit.x, y: unit.y }, ...unit.path] : [];
    if (!avoid1.length) return;
    const from2 = o.moveAway?.from1 ?? 0;
    const other2 = from2 ? this.get(from2) : undefined;
    const avoid2 = other2 && other2.path.length ? [{ x: other2.x, y: other2.y }, ...other2.path] : [];
    const fp = this.footprintOf(o);
    const ofp = this.footprintOf(unit);
    let half = fp.r * CELL - CELL / 4 + (fp.center ? CELL / 2 : 0);
    half += ofp.r * CELL + (ofp.center ? CELL / 2 : 0);
    const u = this.pathUnit(o);
    const spot = this.grid.findSpotNear(o.x, o.y, u, 16, (px, py) => {
      const lo = { x: px - half, y: py - half };
      const hi = { x: px + half, y: py + half };
      return !pathCrossesBox(avoid1, lo, hi) && !pathCrossesBox(avoid2, lo, hi);
    });
    if (!spot) return;
    o.moveAway = { x: spot.x, y: spot.y, until: this.frame + SIM_HZ * 10, from1: unit.id, from2 };
    o.path = [];
    o.pathGoal = undefined;
  }

  /** The AI_MOVE_OUT_OF_THE_WAY detour; true while it owns the unit. */
  private updateMoveAway(o: GameObject): boolean {
    const m = o.moveAway!;
    const loco = this.locomotorOf(o);
    if (!loco || this.frame >= m.until || !this.isGroundUnit(o)) {
      o.moveAway = undefined;
      o.path = [];
      o.pathGoal = undefined;
      return false;
    }
    if (this.driveGround(o, loco, m.x, m.y, 3, false, true)) {
      // Back to whatever it was doing (onExit: destroyPath).
      o.moveAway = undefined;
      o.path = [];
      o.pathGoal = undefined;
      o.goalPos = undefined;
      return false;
    }
    return true;
  }

  /**
   * Path::computePointOnPath: the closest point on the path; the goal is the next node when
   * it can be driven to directly (or the middle of the following segment once past halfway),
   * pulled back towards the path the further off it the unit is. Also returns the distance
   * still to go along the path.
   */
  private pointOnPath(o: GameObject, u: PathUnit): { x: number; y: number; dist: number } {
    const pts: Point[] = [o.pathStart ?? { x: o.x, y: o.y }, ...o.path];
    const last = pts[pts.length - 1]!;
    let out = { x: last.x, y: last.y };
    let closeIdx = -1;
    let closeD2 = Infinity;
    let total = 0;
    let alongToPos = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      const segLen = Math.sqrt((b.x - a.x) ** 2 + (b.y - a.y) ** 2);
      if (segLen < 1e-6) continue;
      const nx = (b.x - a.x) / segLen;
      const ny = (b.y - a.y) / segLen;
      let along = nx * (o.x - a.x) + ny * (o.y - a.y);
      let px: number;
      let py: number;
      if (along < 0) {
        along = 0;
        px = a.x;
        py = a.y;
      } else if (along > segLen) {
        if (i + 2 === pts.length) {
          along = segLen;
          px = b.x;
          py = b.y;
        } else {
          total += segLen;
          continue;
        }
      } else {
        px = a.x + along * nx;
        py = a.y + along * ny;
      }
      const d2 = (o.x - px) ** 2 + (o.y - py) ** 2;
      if (d2 < closeD2) {
        closeD2 = d2;
        closeIdx = i;
        out = { x: px, y: py };
        alongToPos = total + along;
      }
      total += segLen;
    }
    if (closeIdx >= 0 && closeIdx + 1 < pts.length) {
      const c = pts[closeIdx]!;
      const next = pts[closeIdx + 1]!;
      const segLen = Math.sqrt((next.x - c.x) ** 2 + (next.y - c.y) ** 2) || 1;
      const nx = (next.x - c.x) / segLen;
      const ny = (next.y - c.y) / segLen;
      let along = Math.max(0, nx * (o.x - c.x) + ny * (o.y - c.y));
      const to2 = (o.x - c.x) ** 2 + (o.y - c.y) ** 2;
      const offD2 = to2 - along * along;
      const offDist = offD2 <= 0 ? 0 : Math.sqrt(offD2);
      let k = Math.min(1, offDist / (3 * CELL));
      let got = false;
      if (this.grid.lineClearFor(o.x, o.y, next.x, next.y, u)) {
        out = { x: next.x, y: next.y };
        got = true;
        let tryAhead = along > segLen * 0.5;
        let veryClose = false;
        if (segLen - along < 1) {
          tryAhead = true;
          veryClose = true;
        }
        const after = pts[closeIdx + 2];
        if (tryAhead && after) {
          const tp = { x: (next.x + after.x) * 0.5, y: (next.y + after.y) * 0.5 };
          if (veryClose || this.grid.lineClearFor(o.x, o.y, tp.x, tp.y, u)) out = tp;
        }
      } else if (k > 0.5) {
        const tryDist = along + 0.5 * (segLen - along);
        const tp = { x: c.x + tryDist * nx, y: c.y + tryDist * ny };
        if (this.grid.lineClearFor(o.x, o.y, tp.x, tp.y, u)) {
          k = 0.5;
          got = true;
          out = tp;
        }
      }
      along += (1 - k) * (segLen - along);
      if (!got) {
        if (along > segLen) {
          out = { x: next.x, y: next.y };
        } else {
          out = { x: c.x + along * nx, y: c.y + along * ny };
          const n2 = pts[closeIdx + 2];
          if (Math.abs(o.x - out.x) < 1 && Math.abs(o.y - out.y) < 1 && n2) out = { x: n2.x, y: n2.y };
        }
      }
    }
    let distAlong = total - alongToPos;
    const lenDelta = Math.sqrt((out.x - o.x) ** 2 + (out.y - o.y) ** 2);
    if (lenDelta > distAlong && distAlong > 1) distAlong = lenDelta;
    return { x: out.x, y: out.y, dist: distAlong };
  }

  /**
   * AIInternalMoveToState + AIUpdateInterface::doLocomotor for a ground unit: path (with the
   * destination adjusted so units don't share goals), repath when stuck, drive towards the
   * computePointOnPath goal, capped by the blocked speed (with its bump damping).
   */
  private driveGround(o: GameObject, loco: LocomotorTemplate, x: number, y: number, tolerance: number, chasing: boolean, detour = false): boolean {
    if (o.health <= o.maxHealth * 0.35) {
      const speed = loco.block.num('SpeedDamaged', loco.speed);
      const acceleration = loco.block.num('AccelerationDamaged', loco.acceleration);
      loco = { ...loco, speed: speed < 0 ? loco.speed : Math.min(loco.speed, speed), acceleration: acceleration < 0 ? loco.acceleration : Math.min(loco.acceleration, acceleration) };
    }
    const dest = o.goalPos && o.pathGoal && o.pathGoal.x === x && o.pathGoal.y === y ? o.goalPos : { x, y };
    // Near a stand-in point (adjusted goal, path end) only counts as arrived when it keeps us within
    // `tolerance` of (x, y); otherwise stopping `tolerance` short of a point already off the goal
    // strands e.g. a dozer outside its construction reach.
    const slack = (p: Point): number => Math.max(1, tolerance - Math.sqrt(dist2(p.x, p.y, x, y)));
    if (dist2(o.x, o.y, x, y) <= tolerance * tolerance || dist2(o.x, o.y, dest.x, dest.y) <= slack(dest) ** 2) {
      o.path = [];
      o.speed = 0;
      return true;
    }
    const u = this.pathUnit(o);
    const goalMoved = !o.pathGoal || dist2(o.pathGoal.x, o.pathGoal.y, x, y) > (chasing ? 900 : 1);
    const stuck = o.stuck || o.blockedFrames > 2 * 30;
    if (o.path.length === 0 || (goalMoved && this.frame >= o.repathAt) || (stuck && this.frame >= o.repathAt)) {
      if (stuck && this.frame - o.pathFrame < 2 && o.path.length) {
        // requestPath: repathing within 3 frames spins; wait a second and cheat collisions.
        o.repathAt = this.frame + SIM_HZ;
        o.ignoreCollisionsUntil = this.frame + 2 * SIM_HZ;
        o.blockedFrames = 0;
        o.stuck = false;
      } else {
        let target = { x, y };
        if (!chasing && !detour) {
          const adj = this.grid.adjustDestination(x, y, u);
          if (adj) target = adj;
          o.goalPos = target;
        }
        o.path = this.grid.findPath(o.x, o.y, target.x, target.y, 40000, u);
        o.pathStart = { x: o.x, y: o.y };
        o.pathGoal = { x, y };
        o.pathFrame = this.frame;
        o.repathAt = this.frame + (chasing ? 10 : 0);
        o.stuck = false;
        o.blockedFrames = 0;
        if (o.path.length === 0) return true;
      }
    }
    const final = o.path[o.path.length - 1]!;
    if (dist2(o.x, o.y, final.x, final.y) <= slack(final) ** 2) {
      // Arrived at the end of the path (the goal, or as close as it could get).
      o.path = [];
      o.speed = 0;
      o.z = this.groundZ(o);
      return true;
    }
    const look = this.pointOnPath(o, u);
    o.lookX = look.x;
    o.lookY = look.y;
    // doLocomotor: blocked frames accumulate while the collision logic keeps reporting us blocked.
    if (o.blockedNow) o.blockedFrames += ENGINE_FRAMES_PER_TICK;
    else o.blockedFrames = 0;
    o.blockedNow = false;
    let blocked = o.blockedFrames > 0;
    let desired = Math.min(loco.speed, o.order.kind === 'move' ? o.order.speedCap ?? Infinity : Infinity);
    if (blocked && desired > o.maxBlockedSpeed) {
      desired = o.maxBlockedSpeed;
      if (o.bumpLimit > desired) o.bumpLimit = desired;
      o.bumpLimit *= 0.95 ** ENGINE_FRAMES_PER_TICK;
      desired = o.bumpLimit;
    } else {
      blocked = false;
      if (o.bumpLimit < Infinity) {
        if (o.bumpLimit < desired * 0.2) o.bumpLimit = desired * 0.2;
        o.bumpLimit *= 1.05 ** ENGINE_FRAMES_PER_TICK;
        if (o.bumpLimit >= loco.speed) o.bumpLimit = Infinity;
      }
      if (desired > o.bumpLimit) desired = o.bumpLimit;
    }
    o.maxBlockedSpeed = Infinity;
    // locoUpdate_moveTowardsPosition: blocked only while we'd go faster than allowed.
    if (blocked && desired > o.speed) blocked = false;
    let heading = datan2(look.y - o.y, look.x - o.x);
    const wheeled = /WHEELS|MOTORCYCLE/.test(loco.appearance);
    const relative = Math.abs(wrapAngle(heading - o.angle));
    if (wheeled && loco.canMoveBackwards) {
      if (o.speed === 0) o.groundReverse = relative > Math.PI / 2;
      if (relative < Math.PI / 2) o.groundReverse = false;
      // Short maneuvers reverse directly; longer ones back through a three-point turn.
      if (o.groundReverse && look.dist <= 5 * o.template.geometry.major) heading = wrapAngle(heading + Math.PI);
    } else o.groundReverse = false;
    const shortReverse = o.groundReverse && look.dist <= 5 * o.template.geometry.major;
    const turnGoal = shortReverse ? { x: 2 * o.x - look.x, y: 2 * o.y - look.y } : look;
    const braking = look.dist < (o.speed / 1.5) * (o.speed / Math.max(1, loco.braking));
    if (blocked) {
      // Scrub speed to what's allowed and only turn in place (rotateObjAroundLocoPivot).
      o.speed = Math.min(o.speed, desired);
      this.turnGround(o, loco, turnGoal, 1, braking);
    } else {
      const turnSpeed = Math.max(loco.minTurnSpeed, desired / 4, 0.001);
      this.turnGround(o, loco, turnGoal, wheeled ? Math.min(1, Math.abs(o.speed) / turnSpeed) : 1, braking);
      this.groundSpeed(o, loco, heading, look.x, look.y, look.dist, desired);
    }
    const step = o.speed * FRAME_SECONDS * (o.groundReverse ? -1 : 1);
    o.x += dcos(o.angle) * step;
    o.y += dsin(o.angle) * step;
    o.z = this.groundZ(o);
    o.moving = true;
    return false;
  }

  /**
   * Locomotor::moveTowardsPosition{Treads,Legs,Wheels}: treads and legs slow linearly with the
   * angle still to turn (stopping to pivot at 45°); wheels can't pivot and drop to
   * max(MinTurnSpeed, Speed/4) while turning more than 9°. Speed ramps at Acceleration and
   * brakes to stop at the goal. Returns units per second.
   */
  private groundSpeed(o: GameObject, loco: LocomotorTemplate, heading: number, goalX: number, goalY: number, pathDist?: number, maxSpeed = loco.speed): number {
    const rel = Math.abs(wrapAngle(heading - o.angle));
    const max = maxSpeed;
    let goal: number;
    if (/WHEELS|MOTORCYCLE/.test(loco.appearance)) {
      goal = rel > Math.PI / 20 ? Math.min(max, Math.max(loco.minTurnSpeed, max / 4)) : max;
    } else {
      const angleCoeff = Math.min(1, rel / (Math.PI / 4));
      goal = max * (1 - angleCoeff);
      // moveTowardsPositionTreads: within 2 cells of the goal and still turning, ease off.
      if (angleCoeff > 0.05 && (pathDist ?? dist(o.x, o.y, goalX, goalY)) < 2 * CELL) goal = Math.min(goal, o.speed * 0.6);
    }
    const braking = Math.max(1, loco.braking);
    const slowDist = (o.speed / 1.5) * (o.speed / braking);
    if ((pathDist ?? dist(o.x, o.y, goalX, goalY)) < slowDist) {
      goal = Math.min(goal, Math.max(0, o.speed - braking * FRAME_SECONDS));
    }
    o.speed = goal > o.speed ? Math.min(goal, o.speed + loco.acceleration * FRAME_SECONDS) : Math.max(goal, o.speed - braking * FRAME_SECONDS);
    return o.speed;
  }

  // ---------------------------------------------------------------------------------------
  // Airfields (ParkingPlaceBehavior) and runway aircraft (JetAIUpdate)
  // ---------------------------------------------------------------------------------------

  /** ParkingPlaceBehavior::findEmptyPPI (after purgeDead): the first free parking space, -1 when full. */
  private freeSpace(af: GameObject): number {
    return af.parkingSpaces.findIndex((id) => !id || !this.get(id) || this.get(id)!.dead);
  }

  /**
   * ParkingPlaceBehavior::buildInfo + calcPPInfo for one space (row-major; the column picks the
   * runway): the parking spot — its Runway#Park#Han hangar bone with ParkInHangars — pushed
   * ParkingOffset along the Runway#Parking# bone's facing, its orientation, the hangar aircraft
   * are created in, the runway prep/start/end, and the approach (and takeoff exit) point 0.75
   * runway lengths beyond the end at ApproachHeight. A jet that got the runway as next in line
   * starts its takeoff from the prep point.
   */
  private airfieldLayout(af: GameObject, space: number, parkingOffset = 0, id = 0): AirfieldLayout | undefined {
    const p = af.template.parking!;
    const cols = Math.max(1, p.cols);
    const row = Math.floor(space / cols) + 1;
    const col = (space % cols) + 1;
    const hangarBone = `runway${col}park${row}han`;
    const spotBone = `runway${col}parking${row}`;
    const hangar = this.dockPoint(af, hangarBone);
    const spot = this.dockPoint(af, spotBone) ?? hangar;
    const start = this.dockPoint(af, `runwaystart${col}`);
    const end = this.dockPoint(af, `runwayend${col}`);
    const prep = this.dockPoint(af, `runway${col}prep${row}`) ?? start;
    if (!spot || !start || !end || !prep) return undefined;
    const yaw = (bone: string): number => wrapAngle(af.angle + (this.templates.bone(af.template.name, `${bone}.yaw`)?.[0] ?? 0));
    const spotAngle = this.templates.bone(af.template.name, spotBone) ? yaw(spotBone) : af.angle;
    const hangarAngle = hangar ? yaw(hangarBone) : spotAngle;
    const base = p.parkInHangars && hangar ? hangar : spot;
    const parking = { x: base.x + parkingOffset * dcos(spotAngle), y: base.y + parkingOffset * dsin(spotAngle) };
    const endZ = terrainHeight(this.map, end.x, end.y);
    const approach = { x: end.x + 0.75 * (end.x - start.x), y: end.y + 0.75 * (end.y - start.y), z: endZ + p.approachHeight };
    const inLine = id !== 0 && af.runways[col - 1] === id && af.runwayInLine[col - 1] === true;
    return {
      parking,
      angle: p.parkInHangars && hangar ? hangarAngle : spotAngle,
      hangar: hangar ?? spot,
      hangarAngle,
      prep,
      start: inLine ? prep : start,
      end: { x: end.x, y: end.y, z: endZ },
      approach,
      runway: col - 1,
      takeoffDist: dhypot(start.x - end.x, start.y - end.y, terrainHeight(this.map, start.x, start.y) - endZ),
    };
  }

  /** A fresh JetAIUpdate state (m_producerLocation = the airfield's position). */
  private newJetState(af: GameObject, space: number, phase: JetState['phase'], air: boolean): JetState {
    return {
      airfield: af.id,
      space,
      phase,
      path: [],
      pathIndex: 0,
      timer: 0,
      reloadFrames: 0,
      idleFrames: 0,
      attacked: false,
      victim: 0,
      lastAttackFrame: -1000,
      air,
      afterburner: false,
      pauseStarted: false,
      waitedFor: 0,
      transferAt: 0,
      landingSound: false,
      reloadOrder: undefined,
      enginesOn: air,
      circling: false,
      checkAirfield: 0,
      homeX: af.x,
      homeY: af.y,
      padX: af.x,
      padY: af.y,
    };
  }

  /**
   * ParkingPlaceBehavior::exitObjectViaDoor. A runway aircraft reserves the first free space
   * and is created in its hangar (Runway#Park#Han, facing out of it) to taxi to the parking
   * spot (TAXI_FROM_HANGAR → ORIENT_FOR_PARKING_PLACE → RELOAD_AMMO). A PRODUCED_AT_HELIPAD one
   * needs no space: it appears on HeliPark01 with flight allowed (JetAIUpdate::getProducerLocation
   * finds no reservation) and moves to the rally point, else lifts off where it is.
   */
  private produceAircraft(af: GameObject, t: ThingTemplate): void {
    if (t.kindOf.has('PRODUCED_AT_HELIPAD')) {
      const pad = this.dockPoint(af, 'helipark01') ?? this.exitPoint(af, af.template.exitCreate);
      const heli = this.spawn(t, af.owner, pad.x, pad.y, wrapAngle(af.angle + (this.templates.bone(af.template.name, 'helipark01.yaw')?.[0] ?? 0)), 1);
      heli.z = terrainHeight(this.map, pad.x, pad.y);
      heli.producer = af.id;
      heli.jet = this.newJetState(af, -1, 'air', true);
      this.events.push({ t: 'produced', id: heli.id });
      if (af.rally) this.setOrder(heli, { kind: 'move', x: af.rally.x, y: af.rally.y, attackMove: false });
      return;
    }
    const space = this.freeSpace(af);
    const layout = this.airfieldLayout(af, Math.max(0, space), t.jet?.parkingOffset ?? 0);
    const at = layout?.hangar ?? this.exitPoint(af, af.template.exitCreate);
    const unit = this.spawn(t, af.owner, at.x, at.y, layout?.hangarAngle ?? af.angle, 1);
    unit.z = terrainHeight(this.map, unit.x, unit.y);
    unit.producer = af.id;
    unit.jet = this.newJetState(af, Math.max(0, space), layout ? 'hangar' : 'parked', false);
    if (layout) unit.jet.path = [layout.parking];
    if (space >= 0) af.parkingSpaces[space] = unit.id;
    this.events.push({ t: 'produced', id: unit.id });
  }

  /**
   * JetAIUpdate::isOutOfSpecialReloadAmmo: it has RETURN_TO_BASE weapons and every one of them
   * is empty.
   */
  outOfAmmo(o: GameObject): boolean {
    const set = this.weaponsOf(o);
    let specials = 0;
    let out = 0;
    [set.primary, set.secondary, set.tertiary].forEach((w, slot) => {
      if (!w || w.clipSize <= 0 || w.autoReload !== 'RETURN_TO_BASE') return;
      specials++;
      if (this.clipOf(o, slot) <= 0) out++;
    });
    return specials > 0 && out === specials;
  }

  /**
   * ParkingPlaceBehavior::reserveRunway: the space's runway, if free (taking it clears or keeps
   * the next-in-line mark); a jet taking off may queue as next in line — still a refusal.
   */
  private reserveRunway(af: GameObject, j: JetState, o: GameObject, landing: boolean): boolean {
    const r = j.space % Math.max(1, af.template.parking!.cols);
    const holder = af.runways[r] ? this.get(af.runways[r]!) : undefined;
    if (holder && holder.dead) af.runways[r] = 0;
    if (af.runwayNext[r] && (!this.get(af.runwayNext[r]!) || this.get(af.runwayNext[r]!)!.dead)) af.runwayNext[r] = 0;
    if (af.runways[r] === o.id) return true;
    if (!af.runways[r]) {
      af.runways[r] = o.id;
      af.runwayInLine[r] = af.runwayNext[r] === o.id;
      if (af.runwayInLine[r]) af.runwayNext[r] = 0;
      return true;
    }
    if (!landing && !af.runwayNext[r]) af.runwayNext[r] = o.id;
    return false;
  }

  /** ParkingPlaceBehavior::releaseRunway. */
  private releaseRunway(af: GameObject | undefined, o: GameObject): void {
    if (!af) return;
    for (let r = 0; r < af.runways.length; r++) {
      if (af.runways[r] === o.id) {
        af.runways[r] = 0;
        af.runwayInLine[r] = false;
      }
      if (af.runwayNext[r] === o.id) af.runwayNext[r] = 0;
    }
  }

  /** ParkingPlaceBehavior::transferRunwayReservationToNextInLineForTakeoff. */
  private transferRunway(af: GameObject | undefined, o: GameObject): void {
    if (!af) return;
    for (let r = 0; r < af.runways.length; r++) {
      if (af.runways[r] === o.id && af.runwayNext[r]) {
        af.runways[r] = af.runwayNext[r]!;
        af.runwayInLine[r] = true;
        af.runwayNext[r] = 0;
      }
    }
  }

  /** ParkingPlaceBehavior::releaseSpace. */
  private releaseSpace(af: GameObject | undefined, o: GameObject): void {
    if (af) af.parkingSpaces = af.parkingSpaces.map((id) => (id === o.id ? 0 : id));
  }

  /**
   * ProductionUpdate::updateDoors for an airfield's hangar doors, one per parking space: a door
   * opens (DOOR_n_OPENING for DoorOpeningTime) as soon as its space is reserved and is held
   * WAITING_OPEN while ParkingPlaceBehavior holds it (setHoldDoorOpen: the space is taken);
   * DoorWaitOpenTime after it stops being held it closes (DOOR_n_CLOSING for DoorCloseTime).
   * Run per engine frame.
   */
  private updateAirfieldDoors(af: GameObject): void {
    const p = af.template.parking!;
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
      const now = this.frame * ENGINE_FRAMES_PER_TICK + sub;
      for (let i = 0; i < Math.min(p.doors, af.doors.length); i++) {
        const d = af.doors[i]!;
        const id = af.parkingSpaces[i];
        const occupant = id ? this.get(id) : undefined;
        const hold = occupant !== undefined && !occupant.dead;
        const flag = (s: string): string => `DOOR_${i + 1}_${s}`;
        if (hold && !d.opened && !d.waitOpen && !d.closed) {
          d.opened = now;
          af.modelFlags.add(flag('OPENING'));
        }
        if (d.opened) {
          if (now - d.opened > p.doorOpenFrames) {
            d.opened = 0;
            d.waitOpen = now;
            af.modelFlags.delete(flag('OPENING'));
            af.modelFlags.add(flag('WAITING_OPEN'));
          }
        } else if (d.waitOpen) {
          if (now - d.waitOpen > p.doorWaitFrames && !hold) {
            d.waitOpen = 0;
            d.closed = now;
            af.modelFlags.delete(flag('WAITING_OPEN'));
            af.modelFlags.add(flag('CLOSING'));
          }
        } else if (d.closed && !hold && now - d.closed > p.doorCloseFrames) {
          d.closed = 0;
          af.modelFlags.delete(flag('CLOSING'));
        }
      }
    }
  }

  /**
   * JetOrHeliTaxiState: follows its precise ground path with the SET_TAXIING locomotor, engine
   * frames — Locomotor::moveTowardsPositionTreads with ULTRA_ACCURATE (double turn rate): the
   * more it has to turn the slower it goes (standing still from 45°), 60% speed while still
   * turning within two cells of a waypoint, Acceleration up and Braking down. True when done.
   */
  private taxi(o: GameObject, j: JetState, loco: LocomotorTemplate): boolean {
    const speed = loco.speed / 30;
    const accel = loco.acceleration / 900;
    const braking = loco.braking / 900;
    const turn = (loco.turnRate / 30) * ENGINE_FRAMES_PER_TICK;
    let forward = o.vx * dcos(o.angle) / 30 + o.vy * dsin(o.angle) / 30;
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK && j.path.length; sub++) {
      const wp = j.path[0]!;
      const dx = wp.x - o.x;
      const dy = wp.y - o.y;
      const d = dhypot(dx, dy);
      const rel = d > 0.001 ? wrapAngle(datan2(dy, dx) - o.angle) : 0;
      o.angle = wrapAngle(o.angle + Math.max(-turn, Math.min(turn, rel)));
      const coeff = Math.min(1, Math.abs(rel) / (Math.PI / 4));
      let goal = (1 - coeff) * speed;
      if (d < 20 && coeff > 0.05) goal = forward * 0.6;
      const delta = goal - forward;
      forward += delta > 0 ? Math.min(accel, delta) : Math.max(-braking, delta);
      if (d <= Math.max(forward, 1)) {
        o.x = wp.x;
        o.y = wp.y;
        j.path.shift();
        continue;
      }
      o.x += dcos(o.angle) * forward;
      o.y += dsin(o.angle) * forward;
    }
    if (!j.path.length) forward = 0;
    o.vx = dcos(o.angle) * forward * 30;
    o.vy = dsin(o.angle) * forward * 30;
    o.vz = 0;
    o.z = terrainHeight(this.map, o.x, o.y);
    o.moving = true;
    return j.path.length === 0;
  }

  /**
   * JetAIUpdate::findSuitableAirfield: the closest allied, finished, unsold airfield that can
   * reserve a space for it (helipad aircraft need none).
   */
  private findAirfield(o: GameObject): GameObject | undefined {
    let best: GameObject | undefined;
    let bestD = Infinity;
    const helipad = o.template.kindOf.has('PRODUCED_AT_HELIPAD');
    for (const af of this.objects) {
      if (af.dead || !af.template.parking || af.built < 1 || af.sell || !this.allied(af.owner, o.owner)) continue;
      if (!helipad && !af.parkingSpaces.includes(o.id) && this.freeSpace(af) < 0) continue;
      const d = dist2(o.x, o.y, af.x, af.y);
      if (d < bestD) {
        bestD = d;
        best = af;
      }
    }
    return best;
  }

  /** getPP: the jet's airfield, while it is alive, built, unsold and friendly. */
  private jetAirfield(o: GameObject, j: JetState): GameObject | undefined {
    const af = j.airfield ? this.get(j.airfield) : undefined;
    return af && !af.dead && af.template.parking && af.built >= 1 && !af.sell && this.allied(af.owner, o.owner) ? af : undefined;
  }

  /**
   * JetAIUpdate::update around its state machine (JetAIStateMachine / HeliAIStateMachine):
   * healing while parked or reloading, JETEXHAUST while moving with flight allowed, and the
   * engine ambient sound switched on while taking off, landing, taxiing, flying or moving.
   * Returns true while the airfield sequence owns the aircraft; false in the air, where normal
   * orders run.
   */
  private updateJet(o: GameObject, j: JetState): boolean {
    const loco = this.locomotorOf(o);
    if (!loco) return false;
    const af = this.jetAirfield(o, j);
    const layout = af && j.space >= 0 ? this.airfieldLayout(af, j.space, o.template.jet!.parkingOffset, o.id) : undefined;
    const owned = this.jetStep(o, j, loco, af, layout);
    if ((o.vx !== 0 || o.vy !== 0 || o.vz !== 0) && j.air) o.modelFlags.add('JETEXHAUST');
    else o.modelFlags.delete('JETEXHAUST');
    const phase = j.phase;
    const inProgress = phase !== 'air' && phase !== 'returning' && phase !== 'deadAirfield' && phase !== 'parked' && phase !== 'reload';
    j.enginesOn = o.template.kindOf.has('PRODUCED_AT_HELIPAD') || inProgress || o.z - terrainHeight(this.map, o.x, o.y) > -9 * GRAVITY_PER_FRAME || o.moving;
    return owned;
  }

  /** ParkingPlaceBehavior heals its registered parked aircraft every six engine frames. */
  private updateAirfieldHealing(af: GameObject): void {
    const patients = this.objects.filter((o) => !o.dead && o.jet?.airfield === af.id && !o.jet.air &&
      (o.jet.phase === 'parked' || o.jet.phase === 'reload') && this.jetAirfield(o, o.jet) === af);
    const ids = patients.map((o) => o.id);
    if (ids.length !== af.parkingHealIds.length || ids.some((id, i) => id !== af.parkingHealIds[i])) {
      af.parkingHealIds = ids;
      af.parkingHealAt = ids.length ? this.frame + 6 : 0;
    }
    if (ids.length && this.frame >= af.parkingHealAt) {
      af.parkingHealAt = this.frame + 6;
      for (const patient of patients) this.heal(patient, af.template.parking!.healPerSecond / 5);
    }
  }

  /** One sim frame of the JetAIStateMachine / HeliAIStateMachine states. */
  private jetStep(o: GameObject, j: JetState, loco: LocomotorTemplate, af: GameObject | undefined, layout: AirfieldLayout | undefined): boolean {
    const jt = o.template.jet!;
    const helipad = o.template.kindOf.has('PRODUCED_AT_HELIPAD');
    const taxiLoco = o.template.taxiLocomotor ?? loco;
    switch (j.phase) {
      case 'hangar':
      case 'taxiIn':
        // TAXI_FROM_HANGAR / TAXI_FROM_LANDING, then ORIENT_FOR_PARKING_PLACE.
        if (!layout || this.taxi(o, j, taxiLoco)) j.phase = layout ? 'orient' : 'parked';
        return true;
      case 'orient':
        // JetOrHeliParkOrientState: sit on the spot and turn to the parking orientation.
        if (!layout) {
          j.phase = 'parked';
          return true;
        }
        o.vx = o.vy = 0;
        o.x = layout.parking.x;
        o.y = layout.parking.y;
        o.z = terrainHeight(this.map, o.x, o.y);
        for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK && Math.abs(wrapAngle(o.angle - layout.angle)) > 0.001; sub++) {
          const turn = taxiLoco.turnRate / 30;
          o.angle = wrapAngle(o.angle + Math.max(-turn, Math.min(turn, wrapAngle(layout.angle - o.angle))));
        }
        if (Math.abs(wrapAngle(o.angle - layout.angle)) <= 0.001) this.startReload(o, j);
        return true;
      case 'reload':
      case 'parked': {
        o.vx = o.vy = o.vz = 0;
        o.z = terrainHeight(this.map, o.x, o.y);
        // A new order interrupts the reload; one pending from the landing waits for it (srj).
        const fresh = o.order.kind !== 'idle' && o.order !== j.reloadOrder;
        if (j.phase === 'reload' && !fresh) {
          this.stepReload(o, j);
          if (j.phase === 'reload') return true;
        }
        if (o.order.kind === 'idle') {
          // Helipad aircraft that are fully healed take off again on their own.
          if (helipad && !j.air && j.phase === 'parked' && o.health >= o.maxHealth) this.startTakeoff(o, j, af, layout);
          return true;
        }
        // aiDoCommand without ALLOW_AIR_LOCO: store the order and take off first.
        this.startTakeoff(o, j, af, layout);
        return true;
      }
      case 'awaitTakeoff':
        // JetAwaitingRunwayState (takeoff): wait for runway clearance.
        if (!af || !layout) {
          this.becomeAirborne(o, j, af);
          return true;
        }
        if (this.reserveRunway(af, j, o, false)) {
          j.phase = 'taxiOut';
          j.path = this.taxiPath(layout, 'out');
        }
        return true;
      case 'taxiOut':
        // TAXI_TO_TAKEOFF, then PAUSE_BEFORE_TAKEOFF.
        if (!layout || this.taxi(o, j, taxiLoco)) {
          j.phase = 'pause';
          j.pauseStarted = false;
          j.waitedFor = 0;
        }
        return true;
      case 'pause':
        this.stepTakeoffPause(o, j, af, layout, taxiLoco);
        return true;
      case 'takeoff':
        if (!jt.needsRunway || !layout) this.stepHeliTakeoffOrLanding(o, j, loco, af, false);
        else this.stepRunwayTakeoff(o, j, loco, af, layout);
        return true;
      case 'air':
        return this.stepAirborne(o, j, af);
      case 'returning':
        return this.stepReturn(o, j, loco, af, layout);
      case 'awaitLanding':
        // JetAwaitingRunwayState (landing): circle (ALLOW_CIRCLING) until the runway is ours.
        if (!af || !layout) {
          j.phase = 'returning';
          return true;
        }
        if (this.reserveRunway(af, j, o, true)) {
          this.startLanding(o, j, layout);
        } else {
          this.holdAir(o, loco);
        }
        return true;
      case 'landing':
        if (!jt.needsRunway || !layout) this.stepHeliTakeoffOrLanding(o, j, loco, af, true);
        else this.stepRunwayLanding(o, j, loco, af, layout);
        return true;
      case 'deadAirfield':
        this.stepDeadAirfield(o, j, loco);
        return true;
    }
  }

  /**
   * TAKING_OFF_AWAIT_CLEARANCE: HeliAIStateMachine goes straight to TAKING_OFF; runway jets wait
   * for the runway (the order waits as HAS_PENDING_COMMAND).
   */
  private startTakeoff(o: GameObject, j: JetState, af: GameObject | undefined, layout: AirfieldLayout | undefined): void {
    if (!o.template.jet!.needsRunway || !layout) {
      this.enterHeliTakeoffOrLanding(o, j, af, false);
      return;
    }
    j.phase = 'awaitTakeoff';
  }

  /**
   * JetOrHeliTaxiState paths. From parking: an intermediate corner (where the line out of the
   * spot along its orientation meets the perpendicular through the prep point) unless the
   * prep point is straight ahead, then the prep point and the runway start. Back to parking:
   * prep, the corner, the spot.
   */
  private taxiPath(layout: AirfieldLayout, dir: 'out' | 'in'): Point[] {
    const { parking, prep } = layout;
    let corner: Point | undefined;
    const orient = datan2(prep.y - parking.y, prep.x - parking.x);
    if (Math.abs(wrapAngle(orient - layout.angle)) > Math.PI / 128) {
      // intersectInfiniteLine2D(parking, orientation; prep, orientation + 90°).
      const a = layout.angle;
      const c = layout.angle + Math.PI / 2;
      const bx = parking.x + dcos(a);
      const by = parking.y + dsin(a);
      const dx = prep.x + dcos(c);
      const dy = prep.y + dsin(c);
      const denom = (bx - parking.x) * (dy - prep.y) - (by - parking.y) * (dx - prep.x);
      if (denom !== 0) {
        const r = ((parking.y - prep.y) * (dx - prep.x) - (parking.x - prep.x) * (dy - prep.y)) / denom;
        corner = { x: parking.x + r * (bx - parking.x), y: parking.y + r * (by - parking.y) };
      }
    }
    return dir === 'out' ? [...(corner ? [corner] : []), prep, layout.start] : [prep, ...(corner ? [corner] : []), parking];
  }

  /**
   * JetPauseBeforeTakeoffState: face down the runway; wait while any other jet holding one of
   * this airfield's runways is still taxiing to it; then TakeoffPause with afterburners lit,
   * handing the runway to the next jet in line one or two frames in.
   */
  private stepTakeoffPause(o: GameObject, j: JetState, af: GameObject | undefined, layout: AirfieldLayout | undefined, taxiLoco: LocomotorTemplate): void {
    if (!af || !layout) {
      j.phase = 'takeoff';
      return;
    }
    const heading = datan2(layout.end.y - o.y, layout.end.x - o.x);
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
      const turn = taxiLoco.turnRate / 30;
      o.angle = wrapAngle(o.angle + Math.max(-turn, Math.min(turn, wrapAngle(heading - o.angle))));
    }
    const faced = Math.abs(wrapAngle(heading - o.angle)) < 0.001;
    const waiter = af.runways.find((id) => {
      const other = id && id !== o.id ? this.get(id) : undefined;
      return other?.jet?.phase === 'taxiOut';
    });
    if (waiter) {
      if (!j.waitedFor) j.waitedFor = waiter;
      return;
    }
    const now = this.frame * ENGINE_FRAMES_PER_TICK;
    if (!j.pauseStarted) {
      j.timer = now + o.template.jet!.takeoffPauseFrames * ENGINE_FRAMES_PER_TICK;
      j.transferAt = now + (j.waitedFor ? 2 : 1);
      if (!j.waitedFor) j.waitedFor = o.id;
      j.pauseStarted = true;
    }
    if (!j.afterburner) this.enableAfterburners(o, j, true);
    if (now >= j.transferAt) this.transferRunway(af, o);
    if (now >= j.timer && faced) this.enterRunwayTakeoff(o, j, layout);
  }

  /**
   * JetAIUpdate::friend_enableAfterburners: MODELCONDITION_JETAFTERBURNER and the unit's
   * Afterburner sound (stopped again when they go off).
   */
  private enableAfterburners(o: GameObject, j: JetState, on: boolean): void {
    if (j.afterburner === on) return;
    j.afterburner = on;
    if (on) o.modelFlags.add('JETAFTERBURNER');
    else o.modelFlags.delete('JETAFTERBURNER');
    this.events.push({ t: 'jetSound', id: o.id, sound: on ? 'afterburner' : 'afterburnerOff', x: o.x, y: o.y, z: o.z });
  }

  /**
   * JetTakeoffOrLandingState (takeoff) onEnter: flight allowed, ULTRA_ACCURATE and precise
   * height along [runway end at approach height, runway exit], lift held to zero until the roll
   * builds it up.
   */
  private enterRunwayTakeoff(o: GameObject, j: JetState, layout: AirfieldLayout): void {
    j.phase = 'takeoff';
    j.air = true;
    j.path = [{ x: o.x, y: o.y, z: o.z }, { x: layout.end.x, y: layout.end.y, z: layout.approach.z }, { ...layout.approach }];
    j.pathIndex = 0;
  }

  /**
   * JetTakeoffOrLandingState::update (takeoff): pass the runway on to the next in line, lift
   * rises with the square of the share of the runway rolled (m_maxLift × (1 − dist to end /
   * runway length)², squared before clamping), and follow the path at full speed. On exit the
   * afterburners go off, the runway is released, and — unless it KeepsParkingSpaceWhenAirborne —
   * the parking space.
   */
  private stepRunwayTakeoff(o: GameObject, j: JetState, loco: LocomotorTemplate, af: GameObject | undefined, layout: AirfieldLayout): void {
    const p = this.airParams(loco);
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
      this.transferRunway(af, o);
      const d = dhypot(layout.end.x - o.x, layout.end.y - o.y, layout.end.z - o.z);
      let ratio = 1 - d / Math.max(0.001, layout.takeoffDist);
      ratio *= ratio;
      ratio = Math.max(0, Math.min(1, ratio));
      const lift = (o.health <= o.maxHealth * REALLY_DAMAGED_RATIO ? p.liftDamaged : p.lift) * ratio;
      if (this.followFlightPath(o, j, loco, { ultra: true, preciseZ: true, maxLift: lift * 900 })) {
        this.becomeAirborne(o, j, af);
        return;
      }
    }
  }

  /**
   * JetTakeoffOrLandingState (landing) onEnter: the runway is reserved; fly [approach, runway
   * end, runway start] at MinSpeed with ULTRA_ACCURATE precise height.
   */
  private startLanding(o: GameObject, j: JetState, layout: AirfieldLayout): void {
    j.phase = 'landing';
    j.air = true;
    j.landingSound = false;
    const startZ = terrainHeight(this.map, layout.start.x, layout.start.y);
    j.path = [{ x: o.x, y: o.y, z: o.z }, { ...layout.approach }, { ...layout.end }, { x: layout.start.x, y: layout.start.y, z: startZ }];
    j.pathIndex = 0;
  }

  /**
   * JetTakeoffOrLandingState::update (landing): the wheel screech (MiscAudio
   * AircraftWheelScreech) the first time it is within 0.25 of the ground; at the runway start
   * the runway is released and it taxis back to its space (TAXI_FROM_LANDING, which also
   * reloads its countermeasures at once).
   */
  private stepRunwayLanding(o: GameObject, j: JetState, loco: LocomotorTemplate, af: GameObject | undefined, layout: AirfieldLayout): void {
    const p = this.airParams(loco);
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
      if (!j.landingSound && o.z - 0.25 <= terrainHeight(this.map, o.x, o.y)) {
        j.landingSound = true;
        this.events.push({ t: 'jetSound', id: o.id, sound: 'wheelScreech', x: o.x, y: o.y, z: o.z });
      }
      if (this.followFlightPath(o, j, loco, { ultra: true, preciseZ: true, maxSpeed: p.minSpeed * 30 })) {
        this.releaseRunway(af, o);
        this.enableAfterburners(o, j, false);
        j.phase = 'taxiIn';
        j.air = false;
        j.path = this.taxiPath(layout, 'in');
        const cm = o.template.countermeasures;
        if (cm) o.cmAvailable = cm.volleys * cm.volleySize;
        return;
      }
    }
  }

  /**
   * HeliTakeoffOrLandingState::onEnter: straight up from the parking spot (helipad aircraft:
   * where they stand) to ApproachHeight above it, or down from there onto the spot (helipad
   * aircraft: the landing spot next to the airfield).
   */
  private enterHeliTakeoffOrLanding(o: GameObject, j: JetState, af: GameObject | undefined, landing: boolean): void {
    j.phase = landing ? 'landing' : 'takeoff';
    j.air = true;
    j.pathIndex = 0;
    if (!af) {
      j.path = [];
      return;
    }
    const helipad = o.template.kindOf.has('PRODUCED_AT_HELIPAD');
    const layout = !helipad && j.space >= 0 ? this.airfieldLayout(af, j.space, o.template.jet!.parkingOffset, o.id) : undefined;
    const spot = helipad ? (landing ? { x: j.padX, y: j.padY } : { x: o.x, y: o.y }) : (layout?.parking ?? { x: o.x, y: o.y });
    const ground = terrainHeight(this.map, spot.x, spot.y);
    const high = { x: spot.x, y: spot.y, z: ground + (helipad ? af.template.parking!.approachHeight : layout ? layout.approach.z - layout.end.z : af.template.parking!.approachHeight) };
    const low = { x: spot.x, y: spot.y, z: ground };
    j.path = landing ? [high, low] : [low, high];
  }

  /**
   * HeliTakeoffOrLandingState::update: explicit goal at the current path point with ULTRA_ACCURATE
   * precise height, next point once within 3 (3D). Takeoff ends airborne (releasing the space
   * unless it keeps it); landing ends with flight disallowed, reloading.
   */
  private stepHeliTakeoffOrLanding(o: GameObject, j: JetState, loco: LocomotorTemplate, af: GameObject | undefined, landing: boolean): void {
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
      const wp = j.path[j.pathIndex];
      if (!wp) break;
      const wz = wp.z ?? o.z;
      this.airStep(o, loco, { x: wp.x, y: wp.y, z: wz, onPath: 0, speed: Infinity }, { ultra: true, preciseZ: true });
      if (dhypot(o.x - wp.x, o.y - wp.y, o.z - wz) <= 3) j.pathIndex++;
    }
    if (j.pathIndex < j.path.length) return;
    if (landing) {
      j.air = false;
      o.vx = o.vy = o.vz = 0;
      this.startReload(o, j);
    } else {
      this.becomeAirborne(o, j, af);
    }
  }

  /**
   * TAKING_OFF done (AI_IDLE): flight stays allowed, the runway is released and the space too
   * unless KeepsParkingSpaceWhenAirborne; a pending order runs now, else it holds over here.
   */
  private becomeAirborne(o: GameObject, j: JetState, af: GameObject | undefined): void {
    j.phase = 'air';
    j.air = true;
    j.idleFrames = 0;
    j.attacked = false;
    j.victim = 0;
    this.enableAfterburners(o, j, false);
    this.releaseRunway(af, o);
    if (!o.template.jet!.keepsParkingSpace) {
      this.releaseSpace(af, o);
      j.space = -1;
    }
    o.holdX = o.x;
    o.holdY = o.y;
  }

  /**
   * Airborne JetAIUpdate::update: out of RETURN_TO_BASE ammo and idle → RETURNING_FOR_LANDING;
   * after ReturnToBaseIdleTime idle → return; runway jets also head home as soon as their
   * victim dies (notifyVictimIsDead). Normal orders run otherwise.
   */
  private stepAirborne(o: GameObject, j: JetState, af: GameObject | undefined): boolean {
    const jt = o.template.jet!;
    void af;
    if (o.order.kind === 'attack') {
      j.attacked = true;
      j.victim = o.order.target;
      j.idleFrames = 0;
      j.lastAttackFrame = this.frame;
      return false;
    }
    if (o.order.kind !== 'idle') {
      j.idleFrames = 0;
      j.attacked = false;
      j.victim = 0;
      return false;
    }
    if (this.outOfAmmo(o)) {
      this.startReturn(o, j);
      return true;
    }
    j.idleFrames++;
    const victim = j.victim ? this.get(j.victim) : undefined;
    const victimDied = j.attacked && j.victim !== 0 && (!victim || victim.dead);
    const timedOut = jt.returnToBaseIdleFrames > 0 && j.idleFrames > jt.returnToBaseIdleFrames;
    if ((victimDied && jt.needsRunway) || timedOut) {
      this.startReturn(o, j);
      return true;
    }
    return false;
  }

  /** RETURNING_FOR_LANDING. */
  private startReturn(o: GameObject, j: JetState): void {
    const guard = o.order.kind === 'guard' ? o.order : o.order.kind === 'attack' ? o.order.guard : undefined;
    j.phase = 'returning';
    j.attacked = false;
    j.victim = 0;
    j.idleFrames = 0;
    this.setOrder(o, { kind: 'idle' });
    j.guardOrder = guard;
  }

  /**
   * AICMD_IDLE (a stop order) for an airborne runway jet (isAirborneTarget, not a helipad
   * aircraft) sends it home: RETURNING_FOR_LANDING.
   */
  jetIdleCommand(o: GameObject): void {
    const j = o.jet;
    if (!j || j.phase !== 'air' || o.template.kindOf.has('PRODUCED_AT_HELIPAD')) return;
    const loco = this.locomotorOf(o);
    const targetingHeight = loco ? loco.block.num('AirborneTargetingHeight', 1e9) : 1e9;
    if (o.z - terrainHeight(this.map, o.x, o.y) > targetingHeight) this.startReturn(o, j);
  }

  /**
   * JetOrHeliReturnForLandingState: a dead home airfield is replaced by the closest suitable one
   * (else RETURN_TO_DEAD_AIRFIELD); fly to the runway approach point (NeedsRunway) or the
   * parking spot / helipad landing spot, then LANDING_AWAIT_CLEARANCE. A new order cancels the
   * return.
   */
  private stepReturn(o: GameObject, j: JetState, loco: LocomotorTemplate, af: GameObject | undefined, layout: AirfieldLayout | undefined): boolean {
    if (o.order.kind !== 'idle') {
      j.phase = 'air';
      return false;
    }
    const helipad = o.template.kindOf.has('PRODUCED_AT_HELIPAD');
    if (af && !helipad && !layout && j.space < 0 && this.freeSpace(af) >= 0) {
      // reserveSpace at the home airfield (the space was given up on takeoff).
      this.adoptAirfield(o, j, af);
      return true;
    }
    if (!af || (!helipad && !layout)) {
      const other = this.findAirfield(o);
      if (!other) {
        if (!this.outOfAmmo(o) && !j.airfield) {
          j.phase = 'air';
          return false;
        }
        j.phase = 'deadAirfield';
        j.circling = false;
        return true;
      }
      this.adoptAirfield(o, j, other);
      return true;
    }
    if (!helipad && af.parkingSpaces[j.space] !== o.id) af.parkingSpaces[j.space] = o.id;
    const goal = helipad ? { x: j.padX, y: j.padY } : o.template.jet!.needsRunway ? layout!.approach : layout!.parking;
    if (this.fly(o, loco, goal.x, goal.y, 0)) {
      if (o.template.jet!.needsRunway && !helipad) {
        j.phase = 'awaitLanding';
        o.holdX = o.x;
        o.holdY = o.y;
      } else {
        // HeliAIStateMachine: LANDING_AWAIT_CLEARANCE and ORIENT succeed at once; LANDING.
        this.enterHeliTakeoffOrLanding(o, j, af, true);
      }
    }
    return true;
  }

  /**
   * JetAIUpdate::doLandingCommand / setProducer: take a space at a new airfield (helipad
   * aircraft land on a free spot next to it, JetAIUpdate m_landingPosForHelipadStuff).
   */
  private adoptAirfield(o: GameObject, j: JetState, af: GameObject): void {
    const old = this.get(j.airfield);
    if (old && old !== af) this.releaseSpace(old, o);
    j.airfield = af.id;
    o.producer = af.id;
    j.homeX = af.x;
    j.homeY = af.y;
    if (o.template.kindOf.has('PRODUCED_AT_HELIPAD')) {
      const open = this.grid.nearestOpen(this.grid.cellOf(af.x, af.y));
      const spot = open >= 0 ? this.grid.centerOf(open) : { x: af.x, y: af.y };
      j.padX = spot.x;
      j.padY = spot.y;
      j.space = -1;
      return;
    }
    const held = af.parkingSpaces.indexOf(o.id);
    j.space = held >= 0 ? held : this.freeSpace(af);
    if (j.space >= 0) af.parkingSpaces[j.space] = o.id;
  }

  /**
   * RETURN_TO_DEAD_AIRFIELD then CIRCLING_DEAD_AIRFIELD: fly back to where the airfield was and
   * circle there — VoiceLowFuel when the circling starts — losing OutOfAmmoDamagePerSecond of
   * max health per second, checking for a new airfield every second.
   */
  private stepDeadAirfield(o: GameObject, j: JetState, loco: LocomotorTemplate): void {
    if (!j.circling) {
      if (this.fly(o, loco, j.homeX, j.homeY, 0)) {
        j.circling = true;
        j.checkAirfield = SIM_HZ;
        o.holdX = o.x;
        o.holdY = o.y;
        this.events.push({ t: 'jetSound', id: o.id, sound: 'lowFuel', x: o.x, y: o.y, z: o.z });
      }
      return;
    }
    this.holdAir(o, loco);
    const rate = o.template.jet!.outOfAmmoDamagePerSecond;
    if (rate > 0) this.damage(o, o.maxHealth * rate * FRAME_SECONDS, 'UNRESISTABLE', -1, 0, 'NORMAL');
    if (o.dead || --j.checkAirfield > 0) return;
    j.checkAirfield = SIM_HZ;
    const other = this.findAirfield(o);
    if (other) {
      this.adoptAirfield(o, j, other);
      j.phase = 'returning';
    }
  }

  /**
   * JetOrHeliReloadAmmoState::onEnter: the special return locomotor is dropped and the reload
   * takes the longest of each weapon's ClipReloadTime × its empty share (at least a frame).
   */
  private startReload(o: GameObject, j: JetState): void {
    j.phase = 'reload';
    j.air = false;
    o.vx = o.vy = o.vz = 0;
    const set = this.weaponsOf(o);
    let frames = 0;
    [set.primary, set.secondary, set.tertiary].forEach((w, slot) => {
      if (!w) return;
      let rt = Math.max(1, Math.floor(w.clipReloadFrames / Math.max(0.01, this.bonusOf(o, w).rate)));
      if (w.clipSize > 0) rt = Math.floor((rt * (w.clipSize - Math.max(0, this.clipOf(o, slot)))) / w.clipSize);
      frames = Math.max(frames, rt);
    });
    j.reloadFrames = Math.max(1, frames);
    j.timer = j.reloadFrames;
    j.reloadOrder = o.order;
  }

  /**
   * JetOrHeliReloadAmmoState::update: every clip refills in proportion to the time spent
   * (setClipPercentFull); done (AI_IDLE) once all are full.
   */
  private stepReload(o: GameObject, j: JetState): void {
    j.timer = Math.max(0, j.timer - 1);
    const set = this.weaponsOf(o);
    let done = true;
    [set.primary, set.secondary, set.tertiary].forEach((w, slot) => {
      if (!w || w.clipSize <= 0) return;
      const full = j.timer === 0 ? w.clipSize : Math.floor((w.clipSize * (j.reloadFrames - j.timer)) / j.reloadFrames);
      if (full > this.clipOf(o, slot)) this.setClip(o, slot, full);
      if (this.clipOf(o, slot) !== w.clipSize) done = false;
    });
    if (done) {
      j.phase = 'parked';
      if (j.guardOrder && o.order === j.reloadOrder) this.setOrder(o, j.guardOrder);
    }
  }

  /**
   * ParkingPlaceBehavior::killAllParkedUnits: everything in the airfield's spaces dies with it,
   * except aircraft in the air that aren't taking off or landing.
   */
  private diesWithAirfield(o: GameObject): boolean {
    const j = o.jet;
    if (!j) return false;
    const takeoffOrLanding = j.phase !== 'air' && j.phase !== 'returning' && j.phase !== 'deadAirfield' && j.phase !== 'parked' && j.phase !== 'reload';
    const above = o.z > terrainHeight(this.map, o.x, o.y) + 0.001;
    return !(above && !takeoffOrLanding);
  }

  // ---------------------------------------------------------------------------------------
  // Aircraft motion: Locomotor (AIR surfaces) + PhysicsBehavior, per 30 Hz engine frame
  // ---------------------------------------------------------------------------------------

  /** A locomotor's flight constants in engine units (per 30 Hz frame, per frame²). */
  private airParams(loco: LocomotorTemplate): AirParams {
    let p = this.airParamCache.get(loco.name);
    if (p) return p;
    const b = loco.block;
    const damaged = (key: string, normal: number, scale: number): number => {
      const v = b.num(key, -1);
      return v < 0 ? normal : v * scale;
    };
    const speed = loco.speed / 30;
    const turn = loco.turnRate / 30;
    const accel = loco.acceleration / 900;
    const lift = loco.lift / 900;
    p = {
      speed,
      speedDamaged: damaged('SpeedDamaged', speed, 1 / 30),
      turn,
      turnDamaged: damaged('TurnRateDamaged', turn, Math.PI / 180 / 30),
      accel,
      accelDamaged: damaged('AccelerationDamaged', accel, 1 / 900),
      braking: loco.braking / 900,
      lift,
      liftDamaged: damaged('LiftDamaged', lift, 1 / 900),
      minSpeed: loco.minSpeed / 30,
      preferredHeight: loco.preferredHeight,
      damping: b.num('PreferredHeightDamping', 1),
      speedLimitZ: b.num('SpeedLimitZ', 999999 * 30) / 30,
      circlingRadius: loco.circlingRadius,
      friction2D: b.bool('Apply2DFrictionWhenAirborne', false),
      extraFriction: b.num('Extra2DFriction', 0) / 30,
      slideFactor: b.num('UltraAccurateSlideIntoPlaceFactor', 0),
      closeEnough: b.num('CloseEnoughDist', 1),
      wings: loco.appearance === 'WINGS',
    };
    this.airParamCache.set(loco.name, p);
    return p;
  }

  /**
   * One engine frame of an AIR locomotor under AIUpdateInterface::doLocomotor, then
   * PhysicsBehavior::update. With a goal: Locomotor::locoUpdate_moveTowardsPosition →
   * moveTowardsPositionOther (WINGS/HOVER) and handleBehaviorZ; HOVER brakes into an explicit
   * goal (IS_BRAKING: it slides straight at it, physics only moving it vertically). Without:
   * locoUpdate_maintainCurrentPosition — maintainCurrentPositionWings circles the hold point,
   * maintainCurrentPositionHover brakes. Physics: gravity, lateral 2D friction (plus 0.5 extra
   * when ULTRA_ACCURATE), integration, and the ground stops it. Velocities are kept per second.
   */
  private airStep(o: GameObject, loco: LocomotorTemplate, goal: AirGoal | undefined, opt: AirOptions = {}): void {
    const p = this.airParams(loco);
    const damaged = o.health <= o.maxHealth * REALLY_DAMAGED_RATIO;
    const ultra = opt.ultra === true;
    const maxSpeed = Math.min(damaged ? p.speedDamaged : p.speed, opt.maxSpeed !== undefined ? opt.maxSpeed / 30 : Infinity);
    const accel = damaged ? p.accelDamaged : p.accel;
    const turnRate = (damaged ? p.turnDamaged : p.turn) * (ultra ? 2 : 1);
    const lift = Math.min(damaged ? p.liftDamaged : p.lift, opt.maxLift !== undefined ? opt.maxLift / 900 : Infinity);
    let vx = o.vx / 30;
    let vy = o.vy / 30;
    let vz = o.vz / 30;
    let ax = 0;
    let ay = 0;
    let zGoal = o.z;
    let braking = false;
    const ground = terrainHeight(this.map, o.x, o.y);
    if (goal) {
      let onPath = goal.onPath;
      const d = dhypot(goal.x - o.x, goal.y - o.y);
      if (onPath > 10 && onPath > ((maxSpeed / p.braking) * maxSpeed) / 2) o.flightBraking = false;
      if (d > onPath) {
        if (d > 2 * onPath) o.flightBraking = true;
        onPath = d;
      }
      if (p.wings) o.flightBraking = false;
      braking = o.flightBraking;
      [ax, ay] = this.airMoveOther(o, p, goal.x, goal.y, onPath, Math.min(goal.speed / 30, maxSpeed), accel, turnRate, ultra, vx, vy);
      zGoal = goal.z;
    } else {
      o.flightBraking = false;
      const c = dcos(o.angle);
      const s = dsin(o.angle);
      if (p.wings) {
        if (o.z - ground > 0) {
          let r = p.circlingRadius || p.minSpeed / Math.max(1e-6, turnRate);
          let aim = Math.PI - Math.PI / 8;
          if (r < 0) {
            r = -r;
            aim = -aim;
          }
          const dx = o.holdX - o.x;
          const dy = o.holdY - o.y;
          const toward = (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001 ? o.angle : datan2(dy, dx)) + aim;
          [ax, ay] = this.airMoveOther(o, p, o.holdX + dcos(toward) * r, o.holdY + dsin(toward) * r, 0, p.minSpeed, accel, turnRate, ultra, vx, vy);
        }
      } else {
        const minSpeed = Math.max(1e-10, p.minSpeed);
        const delta = minSpeed - (vx * c + vy * s);
        if (Math.abs(delta) > minSpeed) {
          let a = delta > 0 ? accel : -p.braking;
          if (Math.abs(a) > Math.abs(delta)) a = delta;
          ax = a * c;
          ay = a * s;
        }
      }
    }
    // handleBehaviorZ, SURFACE_RELATIVE_HEIGHT.
    let az = 0;
    if (p.preferredHeight !== 0 || opt.preciseZ) {
      let preferred = opt.preciseZ ? zGoal : ground + p.preferredHeight;
      preferred = o.z + (preferred - o.z) * p.damping;
      az = this.calcLift(p, lift, vz, o.z, preferred, ultra);
    }
    // PhysicsBehavior::applyGravitationalForces / applyFrictionalForces (always motive: no forward friction).
    az += GRAVITY_PER_FRAME;
    if (p.friction2D || o.z - ground <= -9 * GRAVITY_PER_FRAME) {
      const c = dcos(o.angle);
      const s = dsin(o.angle);
      const lateral = vx * -s + vy * c;
      const lf = Math.min(0.99, Math.max(0.01, 0.15 + p.extraFriction + (ultra ? 0.5 : 0)));
      ax += lf * lateral * s;
      ay -= lf * lateral * c;
    }
    vx += ax;
    vy += ay;
    vz += az;
    if (Math.abs(vx) < 0.001) vx = 0;
    if (Math.abs(vy) < 0.001) vy = 0;
    if (Math.abs(vz) < 0.001) vz = 0;
    if (braking && goal) {
      // IS_BRAKING: exact movement toward the goal at the forward speed (at least MIN_VEL).
      const dx = goal.x - o.x;
      const dy = goal.y - o.y;
      const d = dhypot(dx, dy);
      if (d > 0.001) {
        const step = Math.min(d, Math.max(10 / 30, Math.abs(vx * dcos(o.angle) + vy * dsin(o.angle))));
        o.x += (dx / d) * step;
        o.y += (dy / d) * step;
      }
    } else {
      o.x += vx;
      o.y += vy;
    }
    o.z += vz;
    const floor = terrainHeight(this.map, o.x, o.y);
    if (o.z <= floor) {
      vz += floor - o.z;
      if (vz > 0) vz = 0;
      o.z = floor;
    }
    o.vx = vx * 30;
    o.vy = vy * 30;
    o.vz = vz * 30;
    o.moving = true;
  }

  /**
   * Locomotor::moveTowardsPositionOther: turn toward the goal at TurnRate (ULTRA_ACCURATE slides
   * the last bit instead), aim for the desired speed — MinSpeed inside calcSlowDownDist — and
   * return the motive acceleration along the facing it had at the start of the frame.
   */
  private airMoveOther(o: GameObject, p: AirParams, gx: number, gy: number, onPath: number, desired: number, accel: number, turnRate: number, ultra: boolean, vx: number, vy: number): [number, number] {
    let fx = dcos(o.angle);
    let fy = dsin(o.angle);
    const actual = vx * fx + vy * fy;
    const dx = gx - o.x;
    const dy = gy - o.y;
    if (ultra && Math.abs(dy) <= desired * p.slideFactor && Math.abs(dx) <= desired * p.slideFactor) {
      const d = dhypot(dx, dy);
      if (d > 0) {
        fx = dx / d;
        fy = dy / d;
      }
    } else if (Math.abs(dx) > 1e-6 || Math.abs(dy) > 1e-6) {
      const amount = wrapAngle(datan2(dy, dx) - o.angle);
      o.angle = wrapAngle(o.angle + Math.max(-turnRate, Math.min(turnRate, amount)));
    }
    let goalSpeed = desired;
    // calcSlowDownDist(actual, MinSpeed, Braking).
    const excess = actual - p.minSpeed;
    const slowDown = excess <= 0 ? 0 : ((excess * excess) / Math.abs(p.braking)) * 0.5 * 1.05;
    if (onPath < slowDown) goalSpeed = p.minSpeed;
    const delta = goalSpeed - actual;
    if (delta === 0) return [0, 0];
    let a = delta > 0 ? accel : -p.braking;
    if (Math.abs(a) > Math.abs(delta)) a = delta;
    return [a * fx, a * fy];
  }

  /**
   * Locomotor::calcLiftToUseAtPt: the lift that brings it to `preferred` with zero vertical speed
   * (a = 2(dz − v) for t = 1), or the most it may use when it can't stop in time; clamped to
   * [0, Lift] (ULTRA_ACCURATE: [−Lift, 3 × Lift], braking with twice the net lift).
   */
  private calcLift(p: AirParams, gross: number, vz: number, z: number, preferred: number, ultra: boolean): number {
    const net = Math.max(0, gross + GRAVITY_PER_FRAME);
    const maxAccel = ultra ? (vz < 0 ? 2 * net : -2 * net) : vz < 0 ? net : GRAVITY_PER_FRAME;
    let desired = 0;
    if (Math.abs(maxAccel) > 0.001) {
      const dz = preferred - z;
      const brakeDist = (vz * vz) / Math.abs(maxAccel);
      if (Math.abs(brakeDist) > Math.abs(dz)) desired = maxAccel;
      else if (Math.abs(vz) > p.speedLimitZ) desired = p.speedLimitZ - vz;
      else desired = 2 * (dz - vz);
    }
    let use = desired - GRAVITY_PER_FRAME;
    if (ultra) {
      if (use > 3 * gross) use = 3 * gross;
      else if (use < -gross) use = -gross;
    } else {
      if (use > gross) use = gross;
      else if (use < 0) use = 0;
    }
    return use;
  }

  /**
   * AIFollowPathState along the jet's flight path (Path::computeFlightDistToGoal: the goal is the
   * first node not yet passed, the distance the sum of the remaining nodes' projections on
   * their segments). One engine frame; true once under CloseEnoughDist.
   */
  private followFlightPath(o: GameObject, j: JetState, loco: LocomotorTemplate, opt: AirOptions): boolean {
    const path = j.path;
    let cur = Math.min(j.pathIndex, path.length - 1);
    let goal = path[cur]!;
    let distance = 0;
    let useNext = true;
    for (let next = cur + 1; next < path.length; cur = next, next++) {
      const a = path[cur]!;
      const b = path[next]!;
      if (useNext) goal = b;
      const len = dhypot(b.x - a.x, b.y - a.y) || 1;
      const dot = ((b.x - o.x) * (b.x - a.x) + (b.y - o.y) * (b.y - a.y)) / len;
      if (dot >= 0) {
        distance += dot;
        useNext = false;
      } else if (useNext) {
        j.pathIndex = next;
      }
    }
    if (distance < this.airParams(loco).closeEnough) return true;
    this.airStep(o, loco, { x: goal.x, y: goal.y, z: goal.z ?? o.z, onPath: distance, speed: Infinity }, opt);
    return false;
  }

  /**
   * Flies toward (x, y) on a two-node flight path from where this leg began, engine frames
   * (AIUpdateInterface::doLocomotor, POSITION_ON_PATH). True once the along-path distance
   * (Path::computeFlightDistToGoal) is within `tolerance` or CloseEnoughDist — WINGS, which can't
   * stop, arrive by passing abeam of the goal.
   */
  private fly(o: GameObject, loco: LocomotorTemplate, x: number, y: number, tolerance: number, speedCap = Infinity): boolean {
    if (!o.flight || o.flight.gx !== x || o.flight.gy !== y) o.flight = { sx: o.x, sy: o.y, gx: x, gy: y };
    const leg = o.flight;
    const reach = Math.max(tolerance, this.airParams(loco).closeEnough);
    const onPath = (): number => {
      const len = dhypot(leg.gx - leg.sx, leg.gy - leg.sy);
      if (len < 0.001) return dhypot(x - o.x, y - o.y);
      const dot = ((x - o.x) * (leg.gx - leg.sx) + (y - o.y) * (leg.gy - leg.sy)) / len;
      return Math.max(0, dot);
    };
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
      if (onPath() < reach) return true;
      this.airStep(o, loco, { x, y, z: 0, onPath: onPath(), speed: speedCap });
    }
    return onPath() < reach;
  }

  /** Locomotor::locoUpdate_maintainCurrentPosition around (holdX, holdY), in engine-frame steps. */
  private holdAir(o: GameObject, loco: LocomotorTemplate): void {
    o.flight = undefined;
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) this.airStep(o, loco, undefined);
    if (loco.appearance !== 'WINGS') o.moving = o.vx !== 0 || o.vy !== 0;
  }

  /** Pushes overlapping ground units apart (deterministic pair order). */
  /** Object::canCrushOrSquish: enemies (or neutrals) that squish, or are softer than our CrusherLevel. */
  private canCrush(a: GameObject, b: GameObject): boolean {
    const level = a.template.crusherLevel;
    if (!level || (a.owner >= 0 && this.allied(a.owner, b.owner)) || this.isDisabled(a)) return false;
    return b.template.squishable || level > b.template.crushableLevel;
  }

  /** Whether a point lies inside an object's footprint (box oriented by its facing). */
  private inFootprint(o: GameObject, x: number, y: number, pad: number): boolean {
    const g = o.template.geometry;
    const dx = x - o.x;
    const dy = y - o.y;
    if (!g.box) return dx * dx + dy * dy <= (g.major + pad) * (g.major + pad);
    const c = dcos(o.angle);
    const s = dsin(o.angle);
    return Math.abs(dx * c + dy * s) <= g.major + pad && Math.abs(-dx * s + dy * c) <= g.minor + pad;
  }

  /**
   * SquishCollide (infantry under a crusher moving toward them) and
   * PhysicsBehavior::checkForOverlapCollision (crushables die once the crusher is past their
   * centre): DAMAGE_CRUSH, DEATH_CRUSHED.
   */
  private updateScenery(): void {
    // Collision callbacks and ToppleUpdate run at the original engine's 30 Hz.
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) for (const tree of this.objects) {
      const t = tree.template;
      if (tree.dead || (!t.treeTopple && !t.collideWeapon)) continue;
      for (const other of this.objects) {
        if (other === tree || other.dead || other.containedIn || !other.template.isUnit || this.isAirborne(other)) continue;
        if (!this.inFootprint(other, tree.x, tree.y, this.radiusOf(tree))) continue;
        if (t.collideWeapon && (!t.collideWeapon.requiresFlame || tree.flame === 1)) this.fire(tree, t.collideWeapon.weapon, other);
        if (t.treeTopple && !tree.treeTopple && other.template.crusherLevel > 1 && other.moving) {
          const dx = tree.x - other.x, dy = tree.y - other.y;
          const length = Math.hypot(dx, dy) || 1;
          const speed = Math.max(0.01, Math.hypot(other.vx, other.vy) / 30);
          const heading = datan2(dy, dx);
          const left = wrapAngle(heading + Math.PI / 2 - tree.angle);
          const right = wrapAngle(heading - Math.PI / 2 - tree.angle);
          const yawSteps = Math.max(1, Math.floor((Math.PI / 2 - Math.PI / 64) / (speed * t.treeTopple.velocity * 2)));
          tree.treeTopple = { dirX: dx / length, dirY: dy / length, angle: 0, velocity: speed * t.treeTopple.velocity, acceleration: speed * t.treeTopple.acceleration, down: false, yaw: tree.angle, yawDelta: (Math.abs(left) < Math.abs(right) ? left : right) / yawSteps, yawSteps };
          tree.modelFlags.add('TOPPLED');
          if (t.treeTopple.fx) this.events.push({ t: 'fx', fx: t.treeTopple.fx, owner: tree.owner, x: tree.x, y: tree.y, z: tree.z });
          const stump = this.templates.thing(t.treeTopple.stump ?? '');
          if (stump) {
            const o = this.spawn(stump, -1, tree.x, tree.y, tree.angle, 1);
            if (tree.smoldering) o.modelFlags.add('BURNED');
          }
        }
      }
      const fall = tree.treeTopple;
      if (!fall || fall.down || !t.treeTopple) continue;
      if (fall.yawSteps > 0) { tree.angle = wrapAngle(tree.angle + fall.yawDelta); fall.yaw = tree.angle; fall.yawSteps--; }
      const limit = Math.PI / 2 - Math.PI / 64;
      fall.angle += Math.min(fall.velocity, limit - fall.angle);
      if (fall.angle >= limit && fall.velocity > 0) {
        fall.velocity *= -t.treeTopple.bounce;
        if (Math.abs(fall.velocity) < 0.01) {
          fall.velocity = 0;
          fall.down = true;
          if (t.treeTopple.kill) this.kill(tree, 'TOPPLED');
        } else if (Math.abs(fall.velocity) >= 0.03 && t.treeTopple.bounceFx) {
          this.events.push({ t: 'fx', fx: t.treeTopple.bounceFx, owner: tree.owner, x: tree.x, y: tree.y, z: tree.z });
        }
      } else fall.velocity += fall.acceleration;
    }
  }

  private updateCrushing(): void {
    for (const c of this.objects) {
      if (c.dead || c.containedIn || !c.moving || !c.template.crusherLevel) continue;
      const direction = c.groundReverse ? -1 : 1;
      const dirX = dcos(c.angle) * direction;
      const dirY = dsin(c.angle) * direction;
      const reach = this.radiusOf(c) + 20;
      for (const v of this.objects) {
        if (v === c || v.dead || v.containedIn || Math.abs(v.x - c.x) > reach || Math.abs(v.y - c.y) > reach) continue;
        if (v.template.treeTopple || !this.canCrush(c, v) || this.isAirborne(v)) continue;
        const dx = v.x - c.x;
        const dy = v.y - c.y;
        if (v.template.squishable) {
          // A 1-unit crush radius: the tank has to actually drive over them, heading their way.
          if (this.inFootprint(c, v.x, v.y, 1) && dx * dirX + dy * dirY > 0) {
            this.damage(v, 1e9, 'CRUSH', c.owner, c.id, 'CRUSHED');
          }
        } else if (this.inFootprint(c, v.x, v.y, this.radiusOf(v)) && dx * dirX + dy * dirY < 0) {
          this.damage(v, 1e9, 'CRUSH', c.owner, c.id, 'CRUSHED');
        }
      }
    }
  }

  private nudge(o: GameObject, dx: number, dy: number): void {
    const nx = o.x + dx;
    const ny = o.y + dy;
    if (!this.grid.blockedAt(nx, ny)) {
      o.x = nx;
      o.y = ny;
      o.z = this.groundZ(o);
    }
  }

  // ---------------------------------------------------------------------------------------
  // Railroads (RailroadBehavior: a locomotive pulling its carriages along a waypoint track)
  // ---------------------------------------------------------------------------------------

  /** Map waypoints with their links (TerrainLogic::addWaypoint / addWaypointLink), built on first use. */
  private railWaypoints: Array<{ id: number; name: string; x: number; y: number; z: number; links: number[] }> | undefined;
  /** GEOMETRY_SPHERE templates (their z extent reaches below the position). */
  private readonly sphereGeometry = new Map<ThingTemplate, boolean>();
  private readonly airParamCache = new Map<string, AirParams>();

  /** RailroadBehavior::update for both engine frames of this sim frame. */
  private updateRailroad(o: GameObject): void {
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK && !o.dead; sub++) {
      this.railroadFrame(o);
    }
  }

  /**
   * RailroadBehavior::update (one engine frame): the locomotive loads its track and makes its
   * train on the first frame and runs the conductor; the lead car moves along the track and
   * pulls the rest; a car nobody pulled for a few frames takes the lead (coasting).
   */
  private railroadFrame(o: GameObject): void {
    const r = o.rail!;
    const md = o.template.railroad!;
    if (!r.trackLoaded && r.isLocomotive) {
      r.track = this.loadTrackData(o);
      if (r.track) this.createCarriages(o);
      r.trackLoaded = true;
    }
    const track = r.track;
    if (!track) return;
    if (r.isLocomotive) this.conductTrain(o, r, md);
    if (r.wantsToBeLead > FRAMES_UNPULLED_LONG_ENOUGH_TO_UNHITCH) {
      // Nobody pulled me for a while: I have lost my puller.
      r.isLead = true;
    }
    if (r.isLead) {
      const c = r.conductor;
      if (r.state === 'COAST') c.speed *= md.friction;
      c.trackDistance += c.speed;
      // Only a looping track wraps; otherwise the train leaves by running past its end.
      if (track.looping && track.length > 0) {
        while (c.trackDistance > track.length) c.trackDistance -= track.length;
        while (c.trackDistance < 0) c.trackDistance += track.length;
      }
      this.findPosByPathDistance(o, c.hitch, c.trackDistance, track.length, false);
      this.updatePositionTrackDistance(o, c, r.pull);
      const trailer = r.trailer ? this.get(r.trailer) : undefined;
      if (trailer) {
        if (trailer.rail) this.getPulled(trailer, r.pull);
      } else {
        // Forget the trailer: I am the caboose now.
        r.trailer = 0;
        if (r.endOfLine) this.kill(o, 'REMOVED', true);
      }
      if (!o.dead) this.railroadCollisions(o);
    } else if (r.wantsToBeLead <= FRAMES_UNPULLED_LONG_ENOUGH_TO_UNHITCH) {
      // Like every young carriage, I aspire to lead; getPulled resets this every frame.
      r.wantsToBeLead++;
    }
    // Drawable OVER_WATER (smoke off) while the car runs below the ground in a tunnel.
    if (o.z < groundHeight(this.map, o.x, o.y) - 3) o.modelFlags.add('OVER_WATER');
    else o.modelFlags.delete('OVER_WATER');
  }

  /** RailroadBehavior::update, IsLocomotive part: the conductor's brake / wait / accelerate states. */
  private conductTrain(o: GameObject, r: RailState, md: NonNullable<ThingTemplate['railroad']>): void {
    const c = r.conductor;
    if (r.state === 'APPLY_BRAKES') {
      c.speed *= md.braking;
      if (Math.abs(c.speed) < 0.1) {
        c.speed = 0;
        r.waitTimer = md.waitAtStationFrames;
        r.state = 'WAIT_AT_STATION';
        this.makeAWallOutOfThisTrain(o, true);
        if (r.disembark) {
          this.disembarkTrain(o);
          r.disembark = false;
        }
      }
    } else if (r.state === 'WAIT_AT_STATION') {
      r.waitTimer--;
      if (r.waitTimer <= 0 && !r.held) {
        r.state = 'ACCELERATE';
        c.speed = 0.05 * c.direction;
        this.makeAWallOutOfThisTrain(o, false);
      } else if (r.waitTimer === Math.floor(md.waitAtStationFrames / 4)) {
        this.railSound(o, md.whistleSound);
      }
    } else if (r.state === 'ACCELERATE') {
      // Push-start, then the acceleration multiplier, up to SpeedMax either way.
      c.speed += 0.02 * c.direction;
      c.speed *= md.acceleration;
      if (c.speed > md.speedMax) c.speed = md.speedMax;
      else if (c.speed < -md.speedMax) c.speed = -md.speedMax;
    }
  }

  /** A train sound event at a car (clickety-clack, whistle, impacts). */
  private railSound(o: { x: number; y: number; z: number; owner?: number }, event: string | undefined): void {
    if (event) this.events.push({ t: 'sound', event, x: o.x, y: o.y, z: o.z, owner: o.owner });
  }

  /**
   * The map's waypoints in TerrainLogic order (each new waypoint is pushed on the list head, so
   * the last one placed comes first) with their links in WaypointsList order (Waypoint::getLink).
   */
  private waypointGraph(): Array<{ id: number; name: string; x: number; y: number; z: number; links: number[] }> {
    if (this.railWaypoints) return this.railWaypoints;
    const list: Array<{ id: number; name: string; x: number; y: number; z: number; links: number[]; biDirectional: boolean }> = [];
    for (const p of this.map.objects) {
      const id = p.props['waypointID'];
      if (typeof id !== 'number') continue;
      // TerrainLogic::addWaypoint snaps the waypoint down to the terrain.
      list.unshift({
        id,
        name: String(p.props['waypointName'] ?? ''),
        x: p.x,
        y: p.y,
        z: groundHeight(this.map, p.x, p.y),
        links: [],
        biDirectional: p.props['waypointPathBiDirectional'] === true,
      });
    }
    const byId = new Map<number, (typeof list)[number]>();
    // addWaypointLink finds the first waypoint of each id on the list.
    for (const w of list) if (!byId.has(w.id)) byId.set(w.id, w);
    for (const [from, to] of this.map.waypointLinks) {
      const a = byId.get(from);
      const b = byId.get(to);
      if (!a || !b || a === b || a.links.includes(b.id)) continue;
      a.links.push(b.id);
      if (a.biDirectional && !b.links.includes(a.id)) b.links.push(a.id);
    }
    this.railWaypoints = list;
    return list;
  }

  /**
   * RailroadBehavior::loadTrackData: the waypoint nearest the locomotive anchors the track, which
   * follows each waypoint's first link until it runs out (a line) or comes back to the anchor (a loop).
   * Waypoint names ending in Tunnel / Station / Disembark / PingPong mark special segments.
   */
  private loadTrackData(o: GameObject): RailTrack | undefined {
    const waypoints = this.waypointGraph();
    let anchor: (typeof waypoints)[number] | undefined;
    let closest = 99999.9;
    for (const w of waypoints) {
      const d = Math.sqrt((o.x - w.x) ** 2 + (o.y - w.y) ** 2 + (o.z - w.z) ** 2);
      if (closest > d) {
        closest = d;
        anchor = w;
      }
    }
    if (!anchor) return undefined;
    const byId = new Map<number, (typeof waypoints)[number]>();
    for (const w of waypoints) if (!byId.has(w.id)) byId.set(w.id, w);
    const track: RailTrack = { points: [], looping: false, length: 0 };
    track.points.push({
      x: anchor.x,
      y: anchor.y,
      z: anchor.z,
      distanceFromPrev: 0,
      distanceFromFirst: 0,
      handle: anchor.id,
      isTunnelOrBridge: anchor.name.endsWith('Tunnel'),
      isStation: anchor.name.endsWith('Station'),
      isDisembark: anchor.name.endsWith('Disembark'),
      isPingPong: false,
    });
    let scanner = anchor;
    // The engine walks until a dead end or the anchor; a path looping elsewhere would never end.
    for (let guard = 0; guard <= waypoints.length; guard++) {
      const next = scanner.links.length ? byId.get(scanner.links[0]!) : undefined;
      if (!next) break;
      const dist = Math.sqrt((scanner.x - next.x) ** 2 + (scanner.y - next.y) ** 2 + (scanner.z - next.z) ** 2);
      track.length += dist;
      track.points.push({
        x: next.x,
        y: next.y,
        z: next.z,
        distanceFromPrev: dist,
        distanceFromFirst: track.length,
        handle: scanner.id,
        isTunnelOrBridge: next.name.endsWith('Tunnel'),
        isStation: next.name.endsWith('Station'),
        isDisembark: scanner.name.endsWith('Disembark'),
        isPingPong: scanner.name.endsWith('PingPong'),
      });
      scanner = next;
      if (scanner === anchor) {
        track.looping = true;
        break;
      }
    }
    return track;
  }

  /** PartitionFilterIsValidCarriage + getClosestObject(FROM_CENTER_2D): a free allied railroad car near a hitch. */
  private closestFreeCarriage(self: GameObject, x: number, y: number, maxRadius: number): GameObject | undefined {
    let best: GameObject | undefined;
    let bestD2 = maxRadius * maxRadius;
    for (const c of this.objects) {
      if (c === self || c.dead || c.containedIn || !c.rail || c.rail.everHitched) continue;
      // Must be our ally (neutral cars belong to the same civilian team).
      if (!(c.owner === self.owner || (c.owner >= 0 && self.owner >= 0 && this.allied(c.owner, self.owner)))) continue;
      const d2 = (c.x - x) ** 2 + (c.y - y) ** 2;
      if (d2 <= bestD2 && (!best || d2 < bestD2)) {
        best = c;
        bestD2 = d2;
      }
    }
    return best;
  }

  /** A new carriage for `loco`'s train (the engine makes it at the origin; it is placed by the next pull). */
  private spawnCarriage(t: ThingTemplate, loco: GameObject): GameObject {
    return this.spawn(t, loco.owner, loco.x, loco.y, loco.angle, 1);
  }

  /**
   * RailroadBehavior::createCarriages: hitch a car the map artist parked behind the locomotive
   * (then the cars behind it), or else build the CarriageTemplateName list in order.
   */
  private createCarriages(loco: GameObject): void {
    const r = loco.rail!;
    const md = loco.template.railroad!;
    if (!r.isLocomotive) return;
    const maxRadius = loco.template.geometry.major * 2;
    const hitchX = loco.x - dcos(loco.angle) * maxRadius;
    const hitchY = loco.y - dsin(loco.angle) * maxRadius;
    const close = (r.trailer ? this.get(r.trailer) : undefined) ?? this.closestFreeCarriage(loco, hitchX, hitchY, maxRadius);
    const list = md.carriages;
    const first = list.length ? this.templates.thing(list[0]!) : undefined;
    if (first) {
      const car = close ?? this.spawnCarriage(first, loco);
      r.trailer = car.id;
      if (car.rail) {
        if (close) this.hitchNewCarriageByProximity(car, loco, r.track!);
        else this.hitchNewCarriageByTemplate(car, loco, list, 1, r.track!);
      }
    }
    r.carriagesCreated = true;
  }

  /** RailroadBehavior::hitchNewCarriagebyTemplate: join the train, then make the next car of the list. */
  private hitchNewCarriageByTemplate(car: GameObject, loco: GameObject, list: string[], index: number, track: RailTrack): void {
    const r = car.rail!;
    if (r.isLocomotive || loco.dead) return;
    r.track = track;
    r.everHitched = true;
    const t = index < list.length ? this.templates.thing(list[index]!) : undefined;
    if (!t) return;
    const next = this.spawnCarriage(t, loco);
    r.trailer = next.id;
    if (next.rail) this.hitchNewCarriageByTemplate(next, loco, list, index + 1, track);
  }

  /** RailroadBehavior::hitchNewCarriagebyProximity: join the train, then hitch the free car behind me. */
  private hitchNewCarriageByProximity(car: GameObject, loco: GameObject, track: RailTrack): void {
    const r = car.rail!;
    if (r.isLocomotive || loco.dead) return;
    r.track = track;
    r.everHitched = true;
    const maxRadius = car.template.geometry.major * 2;
    const hitchX = car.x - dcos(car.angle) * maxRadius;
    const hitchY = car.y - dsin(car.angle) * maxRadius;
    const close = (r.trailer ? this.get(r.trailer) : undefined) ?? this.closestFreeCarriage(car, hitchX, hitchY, maxRadius);
    if (!close) return;
    r.trailer = close.id;
    if (close.rail) this.hitchNewCarriageByProximity(close, car, track);
  }

  /** RailroadBehavior::getPulled: follow the car in front, and pull the one behind. */
  private getPulled(car: GameObject, info: RailPullInfo): void {
    const r = car.rail!;
    // Enforce my status as a pullee, not a puller.
    r.wantsToBeLead = 0;
    if (!r.track) return;
    // Remember my puller's drive: should it stop pulling, I take over as the lead carriage.
    r.conductor = copyPullInfo(info);
    this.updatePositionTrackDistance(car, info, r.pull);
    const trailer = r.trailer ? this.get(r.trailer) : undefined;
    if (trailer) {
      if (trailer.rail) this.getPulled(trailer, r.pull);
    } else {
      r.trailer = 0;
      if (r.endOfLine) this.kill(car, 'REMOVED', true);
    }
  }

  /**
   * RailroadBehavior::updatePositionTrackDistance: the car's rear sits one car length behind its
   * puller's rear on the track, and it turns about its old rear hitch to face the puller's tow
   * hitch. It stays level, snapped to the ground under that hitch except inside tunnels.
   */
  private updatePositionTrackDistance(o: GameObject, puller: RailPullInfo, my: RailPullInfo): void {
    const r = o.rail!;
    const track = r.track;
    if (!track) return;
    const hitchRadius = o.template.geometry.major;
    my.trackDistance = puller.trackDistance - hitchRadius * 2;
    my.speed = puller.speed;
    my.direction = puller.direction;
    this.findPosByPathDistance(o, my.hitch, my.trackDistance, track.length, false);
    const car = { x: 0, y: 0, z: 0 };
    this.findPosByPathDistance(o, car, my.trackDistance, track.length, true);
    const turnX = o.x - dcos(o.angle) * hitchRadius;
    const turnY = o.y - dsin(o.angle) * hitchRadius;
    const desired = datan2(puller.hitch.y - turnY, puller.hitch.x - turnX);
    // Rotating about the old rear hitch and moving it onto the track: the centre ends up one
    // hitch radius ahead of the track point, facing the puller.
    o.angle = desired;
    o.x = car.x + dcos(desired) * hitchRadius;
    o.y = car.y + dsin(desired) * hitchRadius;
    if (!r.inTunnel) o.z = groundHeight(this.map, turnX, turnY);
  }

  /**
   * RailroadBehavior::FindPosByPathDistance: the track point `dist` along the track (wrapped on a
   * loop, clamped on a line). With `setState` the car notes a tunnel segment, the locomotive sniffs
   * each new segment for stations, disembark and ping-pong points, and the rails clatter.
   */
  private findPosByPathDistance(o: GameObject, pos: { x: number; y: number; z: number }, dist: number, length: number, setState: boolean): void {
    const r = o.rail!;
    const track = r.track;
    if (!track) return;
    r.waitingInWings = false;
    let actual = dist;
    if (track.looping) {
      if (length > 0) {
        while (actual < 0) actual += length;
        while (actual > length) actual -= length;
      }
    } else {
      if (dist < 0) r.waitingInWings = true;
      else if (dist >= length) r.endOfLine = true;
      actual = Math.max(Math.min(length, dist), 0);
    }
    pos.x = 0;
    pos.y = 0;
    pos.z = 0;
    const points = track.points;
    for (let i = 0; i < points.length; i++) {
      const p = points[i]!;
      if (!(p.distanceFromFirst < actual)) continue;
      const next = points[i + 1];
      if (next && next.distanceFromFirst > actual) {
        if (setState) this.sniffTrack(o, r, p);
        // Between this point and the next.
        const difference = actual - p.distanceFromFirst;
        let dx = next.x - p.x;
        let dy = next.y - p.y;
        let dz = next.z - p.z;
        const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (len > 0) {
          dx /= len;
          dy /= len;
          dz /= len;
        }
        pos.x = p.x + dx * difference;
        pos.y = p.y + dy * difference;
        pos.z = p.z + dz * difference;
        return;
      }
      pos.x = p.x;
      pos.y = p.y;
      pos.z = p.z;
    }
  }

  /** FindPosByPathDistance setState part for the segment starting at `p`. */
  private sniffTrack(o: GameObject, r: RailState, p: RailTrackPoint): void {
    const handle = p.handle;
    const edge = r.currentPointHandle !== handle;
    r.inTunnel = p.isTunnelOrBridge;
    if (r.isLocomotive && edge) {
      // The locomotive sniffs the track to smell the next station.
      r.currentPointHandle = handle;
      if (p.isStation) {
        r.state = 'APPLY_BRAKES';
        r.disembark = false;
      } else if (p.isDisembark) {
        r.state = 'APPLY_BRAKES';
        r.disembark = true;
      } else if (p.isPingPong && r.conductor.mostRecentSpecialPoint !== handle) {
        r.conductor.mostRecentSpecialPoint = handle;
        r.state = 'APPLY_BRAKES';
        r.disembark = false;
        r.conductor.direction = -r.conductor.direction;
      }
    }
    // Clickety-clack over a join in the tracks (carriages keep their own joint so each clacks once).
    const joint = r.isLocomotive ? edge : r.clackHandle !== handle;
    r.clackHandle = handle;
    if (joint && !r.inTunnel) this.railSound(o, o.template.railroad!.clicketyClackSound);
  }

  /** RailroadBehavior::makeAWallOutOfThisTrain: stopped at a station, the whole train blocks pathing. */
  private makeAWallOutOfThisTrain(o: GameObject, on: boolean): void {
    for (let car: GameObject | undefined = o, guard = 0; car && guard < 256; guard++) {
      const g = car.template.geometry;
      if (on && !car.cells.length) {
        car.cells = this.grid.footprintCells(car.x, car.y, dcos(car.angle), dsin(car.angle), g.box, g.major, g.minor);
        this.grid.occupy(car.cells, 1);
      } else if (!on && car.cells.length) {
        this.grid.occupy(car.cells, -1);
        car.cells = [];
      }
      car = car.rail?.trailer ? this.get(car.rail.trailer) : undefined;
    }
  }

  /** RailroadBehavior::disembark: everyone gets off, all down the train. */
  private disembarkTrain(o: GameObject): void {
    for (let car: GameObject | undefined = o, guard = 0; car && guard < 256; guard++) {
      if (car.passengers.length) this.evacuate(car);
      car = car.rail?.trailer ? this.get(car.rail.trailer) : undefined;
    }
  }

  /** RailroadBehavior::isRailroad: only a running train's ends (lead or caboose) count as a railroad. */
  private isRailroad(o: GameObject): boolean {
    const r = o.rail;
    if (!r?.track || r.waitingInWings || r.endOfLine) return false;
    return r.isLead || r.trailer === 0;
  }

  /**
   * PartitionManager contact pass for a train: after the lead car moved its train, every car
   * collides with what its geometry overlaps (PartitionData::collidesWith) and runs onCollide.
   */
  private railroadCollisions(lead: GameObject): void {
    // The partition grid (PartitionCellSize 40) only covers the playable area: shapes touch no
    // cells beyond it, so cars running off the map (Alpine Assault's hidden yard) never collide.
    const gridW = Math.ceil(this.map.playableWidth / PARTITION_CELL_SIZE) * PARTITION_CELL_SIZE;
    const gridH = Math.ceil(this.map.playableHeight / PARTITION_CELL_SIZE) * PARTITION_CELL_SIZE;
    for (let car: GameObject | undefined = lead, guard = 0; car && !car.dead && guard < 256; guard++) {
      const r: RailState = car.rail!;
      const reach = this.boundingRadius(car.template.geometry);
      const inGrid = car.x + reach >= 0 && car.x - reach < gridW && car.y + reach >= 0 && car.y - reach < gridH;
      if (inGrid && !r.waitingInWings && !r.endOfLine && !car.template.kindOf.has('NO_COLLIDE')) {
        const count = this.objects.length;
        for (let i = 0; i < count && !car.dead; i++) {
          const other = this.objects[i]!;
          if (other === car || other.dead || other.containedIn) continue;
          const oReach = this.boundingRadius(other.template.geometry);
          if (Math.abs(other.x - car.x) > reach + oReach || Math.abs(other.y - car.y) > reach + oReach) continue;
          // Both shapes must share a cell: their bounds overlap inside the grid.
          const x0 = Math.max(car.x - reach, other.x - oReach, 0);
          const x1 = Math.min(car.x + reach, other.x + oReach, gridW);
          const y0 = Math.max(car.y - reach, other.y - oReach, 0);
          const y1 = Math.min(car.y + reach, other.y + oReach, gridH);
          if (x0 > x1 || y0 > y1) continue;
          if (this.railGeomCollides(car, other)) this.railroadCollide(car, other);
        }
      }
      car = r.trailer ? this.get(r.trailer) : undefined;
    }
  }

  private isSphereGeometry(t: ThingTemplate): boolean {
    let sphere = this.sphereGeometry.get(t);
    if (sphere === undefined) {
      sphere = /sphere/i.test(t.block.get('Geometry') ?? '');
      this.sphereGeometry.set(t, sphere);
    }
    return sphere;
  }

  /**
   * PartitionData::collidesWith: the z ranges overlap, then 2D shapes — circles by distance,
   * anything with a box by testing each rectangle's corners inside the other (circles count as
   * squares), after the "close enough" centre preflight.
   */
  private railGeomCollides(a: GameObject, b: GameObject): boolean {
    if (a.template.kindOf.has('NO_COLLIDE') || b.template.kindOf.has('NO_COLLIDE')) return false;
    const ga = a.template.geometry;
    const gb = b.template.geometry;
    const aSphere = this.isSphereGeometry(a.template);
    const bSphere = this.isSphereGeometry(b.template);
    const aTop = a.z + (aSphere ? ga.major : ga.height);
    const aBot = a.z - (aSphere ? ga.major : 0);
    const bTop = b.z + (bSphere ? gb.major : gb.height);
    const bBot = b.z - (bSphere ? gb.major : 0);
    if (!(aTop >= bBot && aBot <= bTop)) return false;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    if (aSphere && bSphere) {
      const dz = b.z - a.z;
      return dx * dx + dy * dy + dz * dz <= (ga.major + gb.major) ** 2;
    }
    if (!ga.box && !gb.box) return dx * dx + dy * dy <= (ga.major + gb.major) ** 2;
    const aMinor = ga.box ? ga.minor : ga.major;
    const bMinor = gb.box ? gb.minor : gb.major;
    if (!aSphere && !bSphere) {
      const minRadius = Math.min(ga.major, aMinor, gb.major, bMinor);
      if (minRadius * minRadius > dx * dx + dy * dy) return true;
    }
    return (
      this.cornersInRect(a.x, a.y, a.angle, ga.major, aMinor, b.x, b.y, b.angle, gb.major, bMinor) ||
      this.cornersInRect(b.x, b.y, b.angle, gb.major, bMinor, a.x, a.y, a.angle, ga.major, aMinor)
    );
  }

  /** rectToFourPoints + testRotatedPointsAgainstRect: whether a corner of rect A lies inside rect B. */
  private cornersInRect(ax: number, ay: number, aa: number, aMaj: number, aMin: number, bx: number, by: number, ba: number, bMaj: number, bMin: number): boolean {
    const c = dcos(aa);
    const s = dsin(aa);
    const exc = aMaj * c;
    const eyc = aMin * c;
    const exs = aMaj * s;
    const eys = aMin * s;
    const bc = dcos(-ba);
    const bs = dsin(-ba);
    const corners = [
      [ax - exc - eys, ay + eyc - exs],
      [ax + exc - eys, ay + eyc + exs],
      [ax - exc + eys, ay - eyc - exs],
      [ax + exc + eys, ay - eyc + exs],
    ] as const;
    for (const [px, py] of corners) {
      const lx = px - bx;
      const ly = py - by;
      if (Math.abs(lx * bc - ly * bs) <= bMaj && Math.abs(lx * bs + ly * bc) <= bMin) return true;
    }
    return false;
  }

  /**
   * RailroadBehavior::onCollide: a running train kills stranded trains it runs into, flattens
   * faction buildings and demo traps on the rails, shoves vehicles aside, and the locomotive
   * kills (at KillSpeedMin or faster) or batters and throws whatever with physics is in its way.
   * Everybody may board a train standing at a station.
   */
  private railroadCollide(o: GameObject, other: GameObject): void {
    const r = o.rail!;
    const md = o.template.railroad!;
    if (r.waitingInWings || r.endOfLine) return;
    if (other.rail && this.isRailroad(other)) {
      if (r.isLocomotive) {
        // I just rear-ended a stranded train.
        this.kill(other);
      } else if (r.isLead) {
        // I just coasted into some other carriage, and I am dead too.
        this.kill(other);
        this.kill(o);
      }
      return;
    }
    const kinds = other.template.kindOf;
    if (kinds.has('STRUCTURE')) {
      // Civilian buildings (tunnels, stations) are left alone, faction buildings are flattened.
      if (kinds.has('FS_POWER') || kinds.has('FS_FACTORY') || kinds.has('FS_BASE_DEFENSE') || kinds.has('FS_TECHNOLOGY') || kinds.has('REBUILD_HOLE')) {
        this.railImpactSound(o, other);
        this.kill(other);
        return;
      }
      if (other.template.demoTrap) {
        // A finished trap detonates on me.
        if (other.built >= 1) this.kill(o);
        this.railImpactSound(o, other);
        this.kill(other);
        return;
      }
    }
    const phys = other.template.physics;
    if (!phys) return;
    // They can grab on safely while I stand at a station.
    if (r.state === 'WAIT_AT_STATION' && r.pull.speed < md.runningGarrisonSpeedMax && other.order.kind === 'enter' && other.order.target === o.id) return;
    if (other.containedIn === o.id) return;
    const infantry = kinds.has('INFANTRY');
    const dirX = dcos(o.angle);
    const dirY = dsin(o.angle);
    // Alert all the players of recent disaster (TrainWhistle has Limit 1: one at a time).
    this.railSound(o, md.whistleSound);
    let nx = other.x - o.x;
    let ny = other.y - o.y;
    let nz = other.z - o.z;
    const dist = Math.sqrt(nx * nx + ny * ny + nz * nz);
    let overlap = o.template.geometry.major + other.template.geometry.major - dist + 1;
    if (dist > 0) {
      nx /= dist;
      ny /= dist;
      nz /= dist;
    }
    if (!infantry) {
      // Vehicles are shoved just outside of me.
      overlap /= 4;
      other.x += nx * overlap;
      other.y += ny * overlap;
      other.z += nz * overlap;
    }
    // Carriages, a waiting or crawling train let those trying to board pass through unhindered.
    if (r.state === 'WAIT_AT_STATION' || (r.state === 'COAST' && r.pull.speed < md.runningGarrisonSpeedMax) || !r.isLocomotive) return;
    let dx = other.x - o.x;
    let dy = other.y - o.y;
    let dz = other.z - o.z;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len > 0) {
      dx /= len;
      dy /= len;
      dz /= len;
    }
    const dot = dx * dirX + dy * dirY;
    // The faster I go, the harder I slam.
    const slam = Math.min(1.4, r.pull.speed * 0.66);
    dx *= slam;
    dy *= slam;
    if (r.pull.speed >= md.killSpeedMin) {
      // Absolute death to be hit by a train, no survival.
      this.kill(other);
      return;
    }
    this.railImpactSound(o, other);
    this.damage(other, r.pull.speed * 10, 'CRUSH', o.owner, o.id, 'CRUSHED');
    if (other.dead) return;
    // Lift them off the ground and throw them (PhysicsBehavior velocity, per engine frame).
    other.z = Math.max(other.z, groundHeight(this.map, other.x, other.y) + 2);
    const lo = 0.05;
    const hi = r.pull.speed / 10;
    dz = lo + (hi - lo) * this.rng.next();
    dx *= dot;
    dy *= dot;
    dz *= dot;
    const t = other.tumble ?? { vx: 0, vy: 0, vz: 0, pitch: 0, roll: 0, pr: 0, rr: 0, yr: 0 };
    // Don't hurl infantry clear across the map.
    if (!(infantry && Math.sqrt(t.vx * t.vx + t.vy * t.vy + t.vz * t.vz) > 5)) {
      t.vx += dx;
      t.vy += dy;
      t.vz += dz;
    }
    const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
    // Spin them away from my centre line: cross(myDir, up) · delta.
    const deviation = dl > 0 ? (dirY * dx - dirX * dy) / dl : 0;
    if (dot > 0) t.yr = deviation * -0.06 * r.pull.speed;
    other.tumble = t;
    other.path = [];
  }

  /** RailroadBehavior::playImpactSound: the train's default bounce sound for the victim's kind. */
  private railImpactSound(o: GameObject, victim: GameObject): void {
    const md = o.template.railroad!;
    const k = victim.template.kindOf;
    const sound = k.has('INFANTRY') ? md.meatySound : k.has('HUGE_VEHICLE') || k.has('STRUCTURE') ? md.bigMetalSound : k.has('VEHICLE') ? md.smallMetalSound : undefined;
    this.railSound(victim, sound);
  }

  // ---------------------------------------------------------------------------------------
  // Veterancy, general's rank and sciences
  // ---------------------------------------------------------------------------------------

  /** Credits the killer (and its player) with the victim's experience value. */
  private awardExperience(victim: GameObject): void {
    const killer = this.byId.get(victim.lastAttacker);
    if (!killer || killer.dead || !this.isEnemy(killer, victim)) {
      return;
    }
    const value = victim.template.experienceValue[Math.min(victim.level, victim.template.experienceValue.length - 1)] ?? 0;
    if (value <= 0) {
      return;
    }
    if (killer.template.trainable) {
      killer.xp += value;
      const req = killer.template.experienceRequired;
      while (killer.level < 3 && killer.xp >= (req[killer.level + 1] ?? Infinity)) {
        killer.level++;
        this.events.push({ t: 'promoted', id: killer.id, level: killer.level });
      }
    }
    const player = this.players[killer.owner];
    if (player) {
      player.skill += value;
      this.updateRank(player);
      const bounty = this.cashBounty(killer.owner);
      if (bounty > 0 && victim.template.buildCost > 0) {
        player.money += Math.floor(victim.template.buildCost * bounty);
      }
    }
  }

  /** Best CashBountyPower fraction the player has unlocked (GLA general's power). */
  private cashBounty(slot: number): number {
    const player = this.players[slot];
    let best = 0;
    for (const o of this.objects) {
      if (o.owner !== slot || o.dead || o.built < 1) continue;
      for (const m of o.template.powerModules) {
        if (m.moduleClass !== 'CashBountyPower') continue;
        const p = this.templates.specialPower(m.power);
        if (p && (!p.requiredScience || player?.sciences.has(p.requiredScience))) {
          best = Math.max(best, m.block.num('Bounty', 0));
        }
      }
    }
    return best;
  }

  /** Objects created by special powers (payloads, markers, reinforcements). */
  spawnFromPower(t: ThingTemplate, owner: number, x: number, y: number): GameObject {
    const o = this.spawn(t, owner, x, y, 0, 1);
    o.fromPower = !t.isUnit;
    if (t.lifetime) {
      const [min, max] = t.lifetime;
      o.dieAt = this.frame + Math.max(1, min + Math.floor(this.rng.next() * (max - min + 1)));
    }
    if (t.heightDie) {
      // Dropped bombs: they fall for a moment, then hit the ground.
      o.dieAt = this.frame + Math.round(SIM_HZ * 1.2);
      o.z += 120;
    }
    return o;
  }

  /** A weapon going off at a location (power payloads, death weapons). */
  detonate(w: WeaponTemplate, owner: number, x: number, y: number, shooter: number, extraRadius = 0, fx?: string): void {
    const shown = extraRadius || fx ? { ...w, radius: Math.max(w.radius, w.secondaryRadius) + extraRadius, detonationFx: fx ?? w.detonationFx } : w;
    // Weapons going off in place (fields, death weapons) show their FireFX there too.
    this.events.push({ t: 'impact', weapon: shown, x, y, z: terrainHeight(this.map, x, y), atSource: true });
    const source = this.byId.get(shooter);
    const damageBonus = source ? this.bonusOf(source, w).damage : 1;
    this.splash(w, x, y, w.damage * damageBonus, w.secondaryDamage * damageBonus, extraRadius, owner, shooter, 8);
    this.weaponOcls(w, owner, x, y);
    const blast = w.projectile ? this.templates.thing(w.projectile)?.neutronBlast : undefined;
    if (blast) this.neutronBlast(blast, owner, x, y);
  }

  /** FireOCL / ProjectileDetonationOCL: fire fields, poison pools, radiation, fire walls. */
  private weaponOcls(w: WeaponTemplate, owner: number, x: number, y: number): void {
    for (const ocl of [w.fireOcl, w.detonationOcl]) {
      if (ocl) this.powers.runOcl(ocl, owner, x, y, undefined, 'CREATE_AT_LOCATION', 1);
    }
  }

  /** Firestorm ring: after a delay the radius grows over TransitionTime, then (optionally) shrinks back. */
  private updateFirestorm(o: GameObject, f: NonNullable<ThingTemplate['firestorm']>): void {
    const age = this.frame - o.bornFrame - f.delayFrames;
    if (age < 0 || age % f.damageEveryFrames !== 0) {
      return;
    }
    const grow = Math.min(1, age / f.transitionFrames);
    const shrink = f.reverse && age > f.transitionFrames ? Math.min(1, (age - f.transitionFrames) / f.transitionFrames) : 0;
    const radius = f.initialRadius + (f.finalRadius - f.initialRadius) * (grow - shrink);
    for (const v of this.objects) {
      if (v.dead || v.containedIn || v.id === o.id) continue;
      const r = radius + this.radiusOf(v);
      if (dist2(v.x, v.y, o.x, o.y) <= r * r) {
        this.damage(v, f.damage, 'FLAME', o.owner, o.id, 'BURNED');
      }
    }
  }

  /**
   * Area damage: PrimaryDamage within PrimaryDamageRadius of an object's edge, SecondaryDamage
   * out to SecondaryDamageRadius; `extra` widens both rings (booby traps: the trapped building).
   */
  /**
   * Object::attemptDamage shockwave: ground objects with physics are thrown away from the blast
   * (tapering toward the radius edge, lifted by an equal upward push), tumbled and stunned.
   */
  private applyShock(o: GameObject, w: WeaponTemplate, x: number, y: number): void {
    const sw = w.shockWave;
    const ph = o.template.physics;
    if (!sw || !ph || o.dead || o.containedIn || this.isAirborne(o) || o.template.kindOf.has('PROJECTILE') || o.template.isStructure) return;
    let dx = o.x - x;
    let dy = o.y - y;
    let d = Math.sqrt(dx * dx + dy * dy);
    if (d < 1e-4) {
      dx = 0;
      dy = 0;
    }
    const taper = 1 - Math.min(1, d / sw.radius) * (1 - sw.taper);
    const lateral = sw.amount * taper;
    if (d < 1e-4) d = 1;
    const resist = 1 - Math.min(1, Math.max(0, ph.shockResistance));
    // Force / mass → velocity change (per engine frame).
    const k = (resist * lateral) / Math.max(0.01, ph.mass);
    const t = o.tumble ?? { vx: 0, vy: 0, vz: 0, pitch: 0, roll: 0, pr: 0, rr: 0, yr: 0 };
    t.vx += (dx / d) * k;
    t.vy += (dy / d) * k;
    t.vz += k;
    t.yr += ph.shockYaw * (this.rng.next() * 2 - 1);
    t.pr += ph.shockPitch * (this.rng.next() * 2 - 1);
    t.rr += ph.shockRoll * (this.rng.next() * 2 - 1);
    t.stunned = true;
    o.tumble = t;
    o.path = [];
  }

  /** PhysicsBehavior::update for a stunned object: gravity, bounce, friction, landing checks. */
  private updateTumble(o: GameObject): void {
    const t = o.tumble!;
    const GRAVITY = -64 / 900;
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
      const ground = terrainHeight(this.map, o.x, o.y);
      const onGround = o.z <= ground + 0.5;
      if (onGround) {
        // Ground friction (0.15 lateral) and pitch/roll/yaw damping.
        t.vx *= 0.85;
        t.vy *= 0.85;
        t.pr *= 0.85;
        t.rr *= 0.85;
        t.yr *= 0.85;
      }
      t.vz += GRAVITY;
      // Airborne it sails over anything; on the ground, obstacles stop the slide.
      const nx = Math.max(0, Math.min(this.map.playableWidth - 1, o.x + t.vx));
      const ny = Math.max(0, Math.min(this.map.playableHeight - 1, o.y + t.vy));
      if (o.z > ground + 5 || !this.grid.blockedAt(nx, ny)) {
        o.x = nx;
        o.y = ny;
      } else {
        t.vx = t.vy = 0;
      }
      o.z += t.vz;
      // PitchRollYawFactor 2.
      o.angle = wrapAngle(o.angle + t.yr * 2);
      t.pitch += t.pr * 2;
      t.roll += t.rr * 2;
      const g2 = terrainHeight(this.map, o.x, o.y);
      if (o.z <= g2) {
        o.z = g2;
        if (t.vz < 0) {
          // handleBounce: ground stiffness 0.8 soaks up the fall; land flat, or upside down.
          t.vz += Math.abs(t.vz) * 0.8;
          t.pr *= 0.7;
          t.rr *= 0.7;
          t.yr *= 0.7;
          const upright = dcos(t.pitch) * dcos(t.roll) >= 0;
          t.pitch = 0;
          t.roll = upright ? 0 : Math.PI;
          if (!upright && t.stunned) {
            // testStunnedUnitForDestruction: a stunned unit landed upside down.
            this.kill(o, 'NORMAL');
            return;
          }
          if (!t.stunned) t.roll = 0;
          if (t.vz < 0) t.vz = 0;
        }
      }
    }
    const rest = 0.5;
    if (o.z <= terrainHeight(this.map, o.x, o.y) + 0.5 && Math.abs(t.vx) < rest && Math.abs(t.vy) < rest && Math.abs(t.vz) < rest) {
      o.tumble = undefined;
      o.z = terrainHeight(this.map, o.x, o.y);
    }
  }

  private splash(w: WeaponTemplate, x: number, y: number, primary: number, secondary: number, extra: number, owner: number, shooter: number, minRadius = 0, primaryVictim = 0, z = terrainHeight(this.map, x, y)): void {
    if (primaryVictim < 0) {
      const target = this.get(primaryVictim);
      if (target) this.damage(target, primary, w.damageType, owner, shooter, w.deathType, w.damageStatus);
    }
    const inner = Math.max(w.radius, minRadius) + extra;
    const outer = Math.max(inner, w.secondaryRadius > 0 ? w.secondaryRadius + extra : 0);
    for (const p of [...this.projectiles]) {
      if (-p.id === primaryVictim || p.health <= 0) continue;
      const allied = this.allied(owner, p.owner);
      if (w.radiusAffects.has('NOT_AIRBORNE') && p.z - terrainHeight(this.map, p.x, p.y) > -9 * GRAVITY_PER_FRAME) continue;
      if (!w.radiusAffects.has(allied ? 'ALLIES' : owner < 0 || p.owner < 0 ? 'NEUTRALS' : 'ENEMIES')) continue;
      const d = Math.hypot(p.x - x, p.y - y, p.z - z);
      const radius = p.template.geometry.major;
      const damage = d <= inner + radius ? primary : d <= outer + radius ? secondary : 0;
      if (damage > 0) this.damage(this.projectileTarget(p), damage, w.damageType, owner, shooter, w.deathType, w.damageStatus);
    }
    // Death weapons run after their source has been marked dead; it still supplies the
    // template for NOT_SIMILAR (terrorists must not set off their fellow terrorists).
    const source = this.byId.get(shooter);
    const affects = w.radiusAffects;
    for (const o of this.objects) {
      if (o.dead || o.containedIn) continue;
      // HazardFieldCoreWeapon de-duplicates fields. A smaller puddle must not erase an
      // Anthrax/contamination field (upstream issue 55). Dedicated cleanup keeps its damage.
      if (w.damageType === 'HAZARD_CLEANUP' && source?.template.kindOf.has('CLEANUP_HAZARD') && o.template.kindOf.has('CLEANUP_HAZARD')) {
        const radius = (t: ThingTemplate): number => Math.max(0, ...t.periodicWeapons.filter((p) => p.weapon.damageType !== 'HAZARD_CLEANUP').map((p) => Math.max(p.weapon.radius, p.weapon.secondaryRadius)));
        if (radius(source.template) < radius(o.template)) continue;
      }
      // WeaponTemplate::dealDamageInternal: a direct target bypasses the radius filters.
      if (o.id !== primaryVictim) {
        if (o.id === shooter && !affects.has('SELF')) continue;
        const allied = this.allied(owner, o.owner);
        if (affects.has('NOT_SIMILAR') && allied && source?.template.name === o.template.name) continue;
        // Thing::isSignificantlyAboveTerrain uses three frames of falling under gravity;
        // this also protects hovering drones and airborne infantry from ground hazards.
        if (affects.has('NOT_AIRBORNE') && o.z - terrainHeight(this.map, o.x, o.y) > -9 * GRAVITY_PER_FRAME) continue;
        const relation = allied ? 'ALLIES' : owner < 0 || o.owner < 0 ? 'NEUTRALS' : 'ENEMIES';
        if (!affects.has(relation)) continue;
      }
      const edge = this.radiusOf(o);
      const d2 = dist2(o.x, o.y, x, y);
      const ri = inner + edge;
      const ro = outer + edge;
      if (d2 <= ri * ri) {
        this.damage(o, primary, w.damageType, owner, shooter, w.deathType, w.damageStatus);
        if (w.shockWave) this.applyShock(o, w, x, y);
      } else if (secondary > 0 && d2 <= ro * ro) {
        this.damage(o, secondary, w.damageType, owner, shooter, w.deathType, w.damageStatus);
        if (w.shockWave) this.applyShock(o, w, x, y);
      }
    }
  }

  /** The same original clearing radius drives rendering and automatic target acquisition. */
  shroudRadius(o: GameObject): number {
    if (o.shroudRange !== undefined) return o.shroudRange;
    const t = o.template;
    const radius = t.block.num('ShroudClearingRange', t.visionRange || 0);
    const scaled = t.visionRange ? radius * this.visionOf(o) / t.visionRange : radius;
    return o.built < 1 ? Math.min(scaled, 60) : scaled;
  }

  /** PartitionFilterFogged: human automatic targeting requires shared, currently clear sight. */
  isUnfoggedAt(viewer: number, x: number, y: number): boolean {
    const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
    for (const o of this.objects) {
      if (o.dead || o.containedIn || o.hijacking || (o.owner !== viewer && !this.visionSharedWith(o, viewer))) continue;
      const radius = this.shroudRadius(o) / CELL;
      if (radius <= 0) continue;
      const dx = Math.floor(o.x / CELL) - cx, dy = Math.floor(o.y / CELL) - cy;
      if (dx * dx + dy * dy <= radius * radius) return true;
    }
    return false;
  }

  /** Whether `by`'s side can see (and so target) `o`: stealthed enemies need a detector. */
  canSee(by: GameObject, o: GameObject): boolean {
    return !!o.disguise || !this.isConcealedFrom(o, by.owner);
  }

  /** Concealment is shared by targeting, the world, radar, and object-attached effects. */
  isConcealedFrom(o: GameObject, viewer: number): boolean {
    return o.stealthed && !this.allied(o.owner, viewer) && o.owner !== viewer && o.detectedUntil <= this.frame;
  }

  /** GarrisonContain hides a building's occupation when every occupant has STEALTH_GARRISON. */
  hidesGarrison(o: GameObject, viewer: number): boolean {
    if (this.allied(o.owner, viewer) || o.template.container?.kind !== 'garrison' || !o.neutralHome || !o.passengers.length) return false;
    return o.passengers.every((id) => {
      const p = this.get(id);
      return p?.template.kindOf.has('STEALTH_GARRISON') && p.detectedUntil <= this.frame;
    });
  }

  apparentOwner(o: GameObject, viewer: number): number {
    if (this.hidesGarrison(o, viewer)) return -1;
    return o.disguise ? o.disguiseOwner : o.owner;
  }

  stealthRules(o: GameObject): ThingTemplate['stealth'] {
    if (!o.template.stealth?.rider) return o.template.stealth;
    return this.get(o.passengers[0] ?? 0)?.template.stealth;
  }

  /** StealthUpdate and all StealthDetectorUpdate modules, with their original filters. */
  private updateStealth(): void {
    for (const o of this.objects) {
      const st = this.stealthRules(o);
      const rider = o.template.stealth?.rider ? this.get(o.passengers[0] ?? 0) : undefined;
      const container = this.get(o.containedIn);
      if (o.dead || !st || !(rider ? rider.stealthEnabled : o.stealthEnabled) || (o.containedIn && container?.template.container?.kind !== 'garrison') || o.built < 1) {
        o.stealthed = false;
        continue;
      }
      const fired = this.frame - o.lastFireFrame <= 1;
      const firingSlot = ['FIRING_PRIMARY', 'FIRING_SECONDARY', 'FIRING_TERTIARY'][o.lastFireSlot ?? 0]!;
      const breaks =
        (st.forbidden.has('MOVING') && o.moving && o.speed > st.moveThreshold) ||
        (st.forbidden.has('ATTACKING') && (o.order.kind === 'attack' || o.order.kind === 'attackPos')) ||
        ((st.forbidden.has(firingSlot) || st.forbidden.has('FIRING_WEAPON') || st.forbidden.has('ATTACKING')) && fired) ||
        (st.forbidden.has('USING_ABILITY') && o.order.kind === 'ability' && (o.order.phase === 'prep' || o.order.phase === 'pack')) ||
        (st.forbidden.has('TAKING_DAMAGE') && this.frame - o.lastDamageFrame <= 1);
      if (breaks) {
        o.stealthed = false;
        o.stealthDelay = st.delayFrames;
      } else if (o.stealthDelay > 0) {
        o.stealthDelay--;
      } else o.stealthed = true;
    }
    for (const d of this.objects) {
      if (!d.detectorEnabled || d.dead || d.sell || d.built < 1 || d.owner < 0 || this.isDisabled(d)) continue;
      const container = this.get(d.containedIn);
      const next = d.detectorNext ??= [];
      d.template.detectors.forEach((detector, i) => {
        if (this.frame < (next[i] ?? 0)) return;
        next[i] = this.frame + detector.rate;
        if (container && (this.isDisabled(container) || (container.template.container?.kind === 'garrison' ? !detector.garrisoned : !detector.contained))) return;
        const range = detector.range || this.visionOf(d);
        for (const o of this.objects) {
          const hiddenGarrison = o.template.kindOf.has('STEALTH_GARRISON') && this.get(o.containedIn)?.template.container?.kind === 'garrison';
          if (o.dead || (!o.stealthed && !o.disguise && !hiddenGarrison) || this.allied(d.owner, o.owner) || d.owner === o.owner) continue;
          if (!detector.required.every((k) => o.template.kindOf.has(k)) || detector.forbidden.some((k) => o.template.kindOf.has(k))) continue;
          if (dist2(d.x, d.y, o.x, o.y) <= range * range) o.detectedUntil = Math.max(o.detectedUntil, this.frame + detector.rate + 1);
        }
      });
    }
    this.updateDisguises();
  }

  /**
   * Disguises drop for good when a detector reveals the truck or it closes within
   * RevealDistanceFromTarget of the victim it is attacking.
   */
  private updateDisguises(): void {
    for (const o of this.objects) {
      if (!o.disguise || o.dead) continue;
      const reveal = o.template.stealth?.disguise?.revealDistance ?? 0;
      const victim = o.order.kind === 'attack' ? this.get(o.order.target) : undefined;
      const close = reveal > 0 && victim !== undefined && dist2(o.x, o.y, victim.x, victim.y) <= reveal * reveal;
      if (close || o.detectedUntil > this.frame) {
        o.disguise = undefined;
        o.disguiseOwner = -1;
        o.stealthEnabled = false;
        o.stealthed = false;
        this.events.push({ t: 'disguise', id: o.id });
      }
    }
  }

  /** Particle cannon beam damage at a point. */
  beamDamage(owner: number, source: number, x: number, y: number, radius: number, amount: number, type: string): void {
    for (const o of this.objects) {
      if (o.dead || o.containedIn) continue;
      const rr = radius + this.radiusOf(o);
      if (dist2(o.x, o.y, x, y) <= rr * rr) {
        this.damage(o, amount, type, owner, source, 'BURNED');
      }
    }
  }

  /** Applies every rank the player's skill has reached (points and granted sciences). */
  private updateRank(p: Player): void {
    for (const r of this.templates.ranks()) {
      if (r.level > p.rank && p.skill >= r.skillPointsNeeded) {
        p.rank = r.level;
        p.sciencePoints += r.purchasePoints;
        for (const sci of r.sciencesGranted) {
          p.sciences.add(sci);
        }
        if (r.level > 1) {
          this.events.push({ t: 'rankup', slot: p.slot, rank: r.level });
        }
      }
    }
  }

  /** Science purchase buttons available to this player (PurchaseScienceCommandSetRankN). */
  scienceButtons(slot: number): Array<{ rank: number; science: string; image: string | undefined; label: string | undefined }> {
    const p = this.players[slot];
    const pt = p ? this.templates.rules.get('PlayerTemplate', p.faction) : undefined;
    const out: Array<{ rank: number; science: string; image: string | undefined; label: string | undefined }> = [];
    for (const rank of [1, 3, 8]) {
      const setName = pt?.get(`PurchaseScienceCommandSetRank${rank}`);
      const set = setName ? this.templates.rules.get('CommandSet', setName) : undefined;
      for (const n of set?.nodes ?? []) {
        const b = n.length === 2 ? this.templates.rules.get('CommandButton', n[1]) : undefined;
        const sci = b?.get('Science');
        if (sci) {
          out.push({ rank, science: sci.trim().split(/\s+/)[0]!, image: b?.get('ButtonImage'), label: b?.get('TextLabel') });
        }
      }
    }
    return out;
  }

  canPurchaseScience(slot: number, name: string): boolean {
    const p = this.players[slot];
    const sci = this.templates.science(name);
    if (!p || !sci || p.sciences.has(name) || p.sciencePoints < sci.cost) {
      return false;
    }
    return sci.prerequisites.every((req) => p.sciences.has(req)) && this.scienceButtons(slot).some((b) => b.science === name);
  }

  private purchaseScience(slot: number, name: string): void {
    if (!this.canPurchaseScience(slot, name)) {
      return;
    }
    const p = this.players[slot]!;
    p.sciencePoints -= this.templates.science(name)!.cost;
    p.sciences.add(name);
    this.events.push({ t: 'science', slot, science: name });
  }

  // ---------------------------------------------------------------------------------------
  // Upgrades and effective stats
  // ---------------------------------------------------------------------------------------

  locomotorOf(o: GameObject): LocomotorTemplate | undefined {
    const jt = o.template.jet;
    if (jt?.attackLocomotor && o.jet && this.frame - o.jet.lastAttackFrame <= jt.attackLocomotorFrames) {
      return jt.attackLocomotor;
    }
    if (o.mob && o.mob.set !== 'normal') {
      const set = o.mob.set === 'wander' ? o.template.wanderLocomotor : o.template.panicLocomotor;
      if (set) return set;
    }
    return o.locomotorUpgraded && o.template.upgradedLocomotor ? o.template.upgradedLocomotor : o.template.locomotor;
  }

  /** Best weapon set for the object's current conditions (most matching conditions wins). */
  weaponsOf(o: GameObject, clearing = false): WeaponSet {
    let best: WeaponSet = {
      conditions: [],
      primary: o.template.primary,
      secondary: o.template.secondary,
      tertiary: undefined,
      autoChoose: [true, true, true],
      preferred: [[], [], []],
      shareReload: false,
    };
    let bestCount = -1;
    for (const set of o.template.weaponSets) {
      if (set.conditions.every((c) => o.weaponFlags.has(c) || (c === 'MINE_CLEARING_DETAIL' && o.template.isDozer && (clearing || !['construct', 'repair', 'gather'].includes(o.order.kind)))) && set.conditions.length > bestCount) {
        best = set;
        bestCount = set.conditions.length;
      }
    }
    return best;
  }

  armorOf(o: GameObject): Map<string, number> {
    let best = o.template.armor;
    let bestCount = -1;
    for (const set of o.template.armorSets) {
      if (set.conditions.every((c) => o.armorFlags.has(c)) && set.conditions.length > bestCount) {
        best = set.armor;
        bestCount = set.conditions.length;
      }
    }
    return best;
  }

  /** Weapon bonus multipliers active for this object (WeaponBonus + WeaponBonusUpgrade). */
  bonusOf(o: GameObject, w: WeaponTemplate): { damage: number; range: number; rate: number } {
    let damage = 1;
    let range = 1;
    let rate = 1;
    const global = this.templates.weaponBonusTable();
    const apply = (flag: string): void => {
      for (const b of [global.get(flag), w.bonuses.get(flag)]) {
        if (b) {
          // WeaponBonus::appendBonuses adds increments from every active condition.
          damage += b.damage - 1;
          range += b.range - 1;
          rate += b.rate - 1;
        }
      }
    };
    // Source flags are a bitset: a container cannot apply the same condition twice.
    const flags = new Set(o.bonusFlags);
    if (o.level > 0) flags.add(['', 'VETERAN', 'ELITE', 'HERO'][o.level]!);
    const home = o.containedIn ? this.byId.get(o.containedIn) : undefined;
    if (home?.template.container?.kind === 'garrison') flags.add('GARRISONED');
    for (const flag of flags) apply(flag);
    // Original bug #56: at fast veterancy rates, salvage lowers damage while the
    // one-frame firing floor prevents any compensating rate increase. Keep upgraded
    // ground guns at least as effective as the unmodified gun under the same bonuses.
    if (o.template.name === 'GLAVehicleQuadCannon' && (w.name === 'QuadCannonGunUpgradeOne' || w.name === 'QuadCannonGunUpgradeTwo')) {
      const base = this.templates.weapon('QuadCannonGun');
      if (base && w.damage > 0) {
        const original = this.bonusOf(o, base);
        const basePeriod = Math.max(1, Math.floor(base.delayFrames / Math.max(0.01, original.rate)));
        const period = Math.max(1, Math.floor(w.delayFrames / Math.max(0.01, rate)));
        damage = Math.max(damage, base.damage * original.damage * period / (basePeriod * w.damage));
      }
    }
    return { damage, range, rate };
  }

  rangeOf(o: GameObject, w: WeaponTemplate): number {
    return w.range * this.bonusOf(o, w).range;
  }

  /** Upgrade module classes the simulation implements. */
  static readonly SUPPORTED_UPGRADE_MODULES = new Set([
    'WeaponSetUpgrade',
    'ArmorUpgrade',
    'WeaponBonusUpgrade',
    'MaxHealthUpgrade',
    'LocomotorSetUpgrade',
    'CommandSetUpgrade',
    'UnpauseSpecialPowerUpgrade',
    'PowerPlantUpgrade',
    'ObjectCreationUpgrade',
    'PassengersFireUpgrade',
    'ModelConditionUpgrade',
    'ExperienceScalarUpgrade',
    'RadarUpgrade',
    'AutoHealBehavior',
    'StealthUpgrade',
    'GenerateMinefieldBehavior',
    'ReplaceObjectUpgrade',
    'CostModifierUpgrade',
    'GrantScienceUpgrade',
  ]);

  /** Whether researching this upgrade would do something the sim supports. */
  upgradeSupported(o: GameObject, name: string): boolean {
    const up = this.templates.upgrade(name);
    if (!up) {
      return false;
    }
    if (up.type === 'PLAYER') {
      return true;
    }
    return o.template.upgradeModules.some((m) => m.triggers.includes(name) && Game.SUPPORTED_UPGRADE_MODULES.has(m.moduleClass));
  }

  /** Marks an upgrade on an object and activates the behaviour modules it triggers. */
  applyUpgrade(o: GameObject, name: string): void {
    if (o.upgrades.has(name)) {
      return;
    }
    o.upgrades.add(name);
    for (const m of o.template.upgradeModules) {
      if (!m.triggers.includes(name)) {
        continue;
      }
      const triggered = m.requiresAll ? m.triggers.every((t) => o.upgrades.has(t)) : true;
      if (!triggered || m.conflicts.some((c) => o.upgrades.has(c))) {
        continue;
      }
      switch (m.moduleClass) {
        case 'WeaponSetUpgrade':
          o.weaponFlags.add('PLAYER_UPGRADE');
          // The new weapon set arrives loaded.
          o.clip = this.weaponsOf(o).primary?.clipSize ?? o.clip;
          break;
        case 'ArmorUpgrade':
          o.armorFlags.add('PLAYER_UPGRADE');
          break;
        case 'WeaponBonusUpgrade':
          o.bonusFlags.add('PLAYER_UPGRADE');
          break;
        case 'MaxHealthUpgrade': {
          const add = m.block.num('AddMaxHealth');
          const change = (m.block.get('ChangeType') ?? 'SAME_CURRENTHEALTH').toUpperCase();
          const before = o.maxHealth;
          o.maxHealth += add;
          if (change.includes('ADD_CURRENT_HEALTH_TOO')) {
            o.health += add;
          } else if (change.includes('PRESERVE_RATIO') && before > 0) {
            o.health *= o.maxHealth / before;
          }
          break;
        }
        case 'LocomotorSetUpgrade':
          o.locomotorUpgraded = true;
          break;
        case 'CommandSetUpgrade':
          o.commandSet = m.block.get('CommandSet') ?? o.commandSet;
          break;
        case 'PowerPlantUpgrade':
          o.energyBonusActive = true;
          break;
        case 'PassengersFireUpgrade':
          o.passengersFire = true;
          break;
        case 'ObjectCreationUpgrade':
          // Drones (and add-ons): made by the OCL and slaved to this object.
          for (const made of this.powers.runDeathOcl(m.block.get('UpgradeObject')?.trim(), o)) {
            made.producer = o.id;
            if (made.template.slaved) {
              made.slaver = o.id;
              made.z = o.z + 10;
            }
          }
          break;
        case 'AutoHealBehavior':
          o.autoHealActive = true;
          break;
        case 'GrantScienceUpgrade': {
          // Player::grantScience (the MOAB replaces the Daisy Cutter for the Air Force general).
          const sci = m.block.get('GrantScience')?.trim();
          const player = this.players[o.owner];
          if (sci && player) player.sciences.add(sci);
          break;
        }
        case 'RadarUpgrade':
          // RadarUpgrade::upgradeImplementation: Player::addRadar, and RadarUpdate::extendRadar.
          o.radar = { proof: m.block.bool('DisableProof', false), extendDoneAt: 0 };
          if (o.template.radarExtendFrames !== undefined) {
            o.radar.extendDoneAt = this.frame * ENGINE_FRAMES_PER_TICK + 1 + o.template.radarExtendFrames;
            o.modelFlags.add('RADAR_EXTENDING');
          }
          break;
        case 'StealthUpgrade':
          o.stealthEnabled = true;
          break;
        case 'GenerateMinefieldBehavior':
          if (!o.template.minefieldGen[0]?.onDeath) this.placeMines(o);
          break;
        case 'ModelConditionUpgrade': {
          const flag = m.block.get('ConditionFlag');
          if (flag) {
            o.modelFlags.add(flag.trim().toUpperCase());
          }
          break;
        }
      }
    }
    this.upgradeMinefield(o);
    const replace = o.template.replaceUpgrades.find((r) => r.trigger === name);
    if (replace) this.replaceObject(o, replace.object);
  }

  /** GrantUpgradeCreate::onBuildComplete: the owner gets the upgrade (Upgrade_AmericaRadar...). */
  private grantCreateUpgrades(o: GameObject): void {
    o.granted = true;
    const player = this.players[o.owner];
    if (!player) return;
    for (const name of o.template.grantUpgrades) {
      if (player.upgrades.has(name)) continue;
      player.upgrades.add(name);
      for (const other of this.objects) if (!other.dead && other.owner === o.owner) this.applyUpgrade(other, name);
    }
  }

  /**
   * ReplaceObjectUpgrade::upgradeImplementation: the object vanishes and a finished `name` takes
   * its place and facing (a fake GLA building becoming the real one), keeping its health ratio.
   */
  private replaceObject(o: GameObject, name: string): void {
    const t = this.templates.thing(name);
    if (!t || o.dead) return;
    const ratio = o.health / Math.max(1, o.maxHealth);
    const { owner, x, y, angle } = o;
    this.kill(o, 'REMOVED', true);
    const made = this.spawn(t, owner, x, y, angle, 1);
    made.health = Math.max(1, made.maxHealth * ratio);
    this.events.push({ t: 'built', id: made.id });
  }

  /**
   * GenerateMinefieldBehavior::update: once the object has Upgrade_ChinaEMPMines (the engine
   * checks that name literally), an Upgradable field is removed and laid again with UpgradedMineName.
   */
  private upgradeMinefield(o: GameObject): void {
    const gen = o.template.minefieldGen[0];
    if (!gen?.upgradable || !o.mineGen.generated || o.mineGen.upgraded || !o.upgrades.has('Upgrade_ChinaEMPMines')) return;
    o.mineGen.upgraded = true;
    for (const id of o.mineGen.mines) {
      const m = this.get(id);
      if (m && !m.dead) this.kill(m, 'REMOVED', true);
    }
    o.mineGen.mines = [];
    o.mineGen.generated = false;
    this.placeMines(o);
  }

  /** GenerateMinefieldBehavior::placeMines: rings (SmartBorder), one border, or a random fill. */
  private placeMines(o: GameObject): void {
    const gen = o.template.minefieldGen[0];
    if (!gen || o.mineGen.generated) return;
    o.mineGen.generated = true;
    const mt = this.templates.thing(o.mineGen.upgraded && gen.upgradedMine ? gen.upgradedMine : gen.mine);
    if (!mt) return;
    const mineR = this.boundingRadius(mt.geometry);
    let box = o.template.geometry.box;
    let major = o.template.geometry.major;
    let minor = o.template.geometry.minor;
    const circular = (): void => {
      major = minor = dhypot(major, box ? minor : 0);
      box = false;
    };
    if (gen.smartBorder) {
      if (!gen.smartBorderSkipInterior) {
        major = minor = mt.geometry.major;
        box = mt.geometry.box;
        this.placeMineAt(o, gen, mt, o.x, o.y);
      }
      if (gen.alwaysCircular) circular();
      major += mineR;
      minor += mineR;
      do {
        if (box && !gen.alwaysCircular) this.placeMinesAroundRect(o, gen, mt, major, minor);
        else this.placeMinesAroundCircle(o, gen, mt, major);
        major += mineR * 2;
        minor += mineR * 2;
      } while ((box ? dhypot(major, minor) : major) < gen.distance);
    } else if (gen.borderOnly) {
      major += gen.distance;
      minor += gen.distance;
      if (box && !gen.alwaysCircular) this.placeMinesAroundRect(o, gen, mt, major, minor);
      else this.placeMinesAroundCircle(o, gen, mt, major);
    } else {
      major += gen.distance;
      minor += gen.distance;
      if (gen.alwaysCircular) circular();
      this.placeMinesInFootprint(o, gen, mt, box, major, minor);
    }
  }

  private boundingRadius(g: ThingTemplate['geometry']): number {
    return g.box ? dhypot(g.major, g.minor) : g.major;
  }

  private placeMinesAlongLine(o: GameObject, gen: MinefieldGenTemplate, mt: ThingTemplate, ax: number, ay: number, bx: number, by: number): void {
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.sqrt(dx * dx + dy * dy);
    const mineR = this.boundingRadius(mt.geometry);
    const count = Math.max(1, Math.ceil(len / (mineR * 2)));
    const inc = len / count;
    // skipOneAtStart: each side's first mine is the previous side's last.
    for (let place = inc; place <= len + 1e-4; place += inc) {
      this.placeMineAt(o, gen, mt, ax + (place * dx) / len, ay + (place * dy) / len);
    }
  }

  private placeMinesAroundRect(o: GameObject, gen: MinefieldGenTemplate, mt: ThingTemplate, major: number, minor: number): void {
    const c = dcos(o.angle);
    const s = dsin(o.angle);
    const corner = (mx: number, my: number): [number, number] => [o.x + mx * c - my * s, o.y + mx * s + my * c];
    const pts = [corner(major, minor), corner(-major, minor), corner(-major, -minor), corner(major, -minor)];
    for (let i = 0; i < 4; i++) {
      const a = pts[i]!;
      const b = pts[(i + 1) % 4]!;
      this.placeMinesAlongLine(o, gen, mt, a[0], a[1], b[0], b[1]);
    }
  }

  private placeMinesAroundCircle(o: GameObject, gen: MinefieldGenTemplate, mt: ThingTemplate, radius: number): void {
    const count = Math.max(1, Math.ceil((2 * Math.PI * radius) / (this.boundingRadius(mt.geometry) * 2)));
    const inc = (2 * Math.PI) / count;
    for (let i = 0; i < count; i++) {
      this.placeMineAt(o, gen, mt, o.x + radius * dcos(i * inc), o.y + radius * dsin(i * inc));
    }
  }

  /** placeMinesInFootprint: MinesPerSquareFoot × area random points, spaced a mine apart, outside the object. */
  private placeMinesInFootprint(o: GameObject, gen: MinefieldGenTemplate, mt: ThingTemplate, box: boolean, major: number, minor: number): void {
    const area = box ? 4 * major * minor : Math.PI * major * major;
    const count = Math.max(1, Math.ceil(gen.density * area));
    const minD2 = (this.boundingRadius(mt.geometry) * 2) ** 2;
    const made: GameObject[] = [];
    for (let i = 0; i < count; i++) {
      let x = o.x;
      let y = o.y;
      for (let retry = 100; retry > 0; retry--) {
        if (box) {
          const lx = (this.rng.next() * 2 - 1) * major;
          const ly = (this.rng.next() * 2 - 1) * minor;
          x = o.x + lx * dcos(o.angle) - ly * dsin(o.angle);
          y = o.y + lx * dsin(o.angle) + ly * dcos(o.angle);
        } else {
          const a = this.rng.next() * Math.PI * 2;
          const r = Math.sqrt(this.rng.next()) * major;
          x = o.x + r * dcos(a);
          y = o.y + r * dsin(a);
        }
        if (!made.some((m) => dist2(m.x, m.y, x, y) < minD2)) break;
      }
      if (this.inFootprint(o, x, y, 0)) continue;
      const mine = this.placeMineAt(o, gen, mt, x, y);
      if (mine) made.push(mine);
    }
  }

  /** placeMineAt: not on cliffs, nor where the mine would sit mostly under a structure. */
  private placeMineAt(o: GameObject, gen: MinefieldGenTemplate, mt: ThingTemplate, x: number, y: number): GameObject | undefined {
    const mineR = this.boundingRadius(mt.geometry);
    if (gen.jitter > 0) {
      x += (this.rng.next() * 2 - 1) * mineR * gen.jitter;
      y += (this.rng.next() * 2 - 1) * mineR * gen.jitter;
    }
    const cell = this.grid.cellOf(x, y);
    if (cell < 0 || this.grid.isCliff(cell)) return undefined;
    const angle = (this.rng.next() * 2 - 1) * Math.PI;
    const clear = mineR * gen.skipUnderStructure;
    for (const s of this.objects) {
      if (!s.dead && s.template.isStructure && this.inFootprint(s, x, y, clear)) return undefined;
    }
    const mine = this.spawn(mt, o.owner, x, y, angle, 1);
    if (mine.mine) mine.mine.producer = o.id;
    if (gen.upgradable) o.mineGen.mines.push(mine.id);
    return mine;
  }

  /**
   * MinefieldBehavior::update + onCollide for every mine: creator-death check and drain, then
   * each ground unit touching the mine (moved more than RepeatDetonateMoveThresh since its last
   * detonation) sets off one virtual mine at the nearest point of the mine's footprint.
   */
  private updateMines(): void {
    let movers: GameObject[] | undefined;
    const now = this.frame * ENGINE_FRAMES_PER_TICK + 1;
    for (const o of this.objects) {
      const st = o.mine;
      if (!st || o.dead) continue;
      const d = o.template.minefield!;
      if (st.regenerates && d.stopsRegenAfterCreatorDies && now >= st.nextCheck) {
        st.nextCheck = now + d.creatorDeathCheckFrames;
        const producer = st.producer ? this.get(st.producer) : undefined;
        if (st.producer && (!producer || producer.dead)) {
          st.regenerates = false;
          st.draining = true;
        }
      }
      if (st.draining) {
        this.damage(o, ((o.maxHealth * d.drainPerSecond) / 30) * ENGINE_FRAMES_PER_TICK, 'UNRESISTABLE', o.owner, o.id, 'NORMAL');
        if (o.dead) continue;
      }
      if (st.remaining <= 0) continue;
      movers ??= this.objects.filter((u) => !u.dead && !u.containedIn && !u.template.isStructure && !u.mine && u.template.locomotor !== undefined && !this.isAirborne(u));
      const r = o.template.geometry.major;
      for (const u of movers) {
        if (u.dead) continue;
        const reach = r + this.radiusOf(u);
        if (dist2(u.x, u.y, o.x, o.y) >= reach * reach) continue;
        this.mineCollide(o, u);
        if (o.dead || st.remaining <= 0) break;
      }
    }
  }

  private mineCollide(o: GameObject, u: GameObject): void {
    const st = o.mine!;
    const d = o.template.minefield!;
    if (u.order.kind === 'attack' && this.get(u.order.target) && this.weaponsOf(u).primary?.damageType === 'DISARM') return;
    if (!d.workersDetonate && u.template.kindOf.has('INFANTRY') && u.template.kindOf.has('DOZER')) return;
    const rel = u.owner === o.owner ? 'allies' : u.owner < 0 || o.owner < 0 ? 'neutral' : this.isEnemy(o, u) ? 'enemies' : 'allies';
    if (!d.detonatedBy[rel]) return;
    const seen = st.detonators.find((x) => x.id === u.id);
    if (seen) {
      if (dist2(u.x, u.y, seen.x, seen.y) <= d.repeatDetonateMoveThresh ** 2) return;
      seen.x = u.x;
      seen.y = u.y;
    } else {
      st.detonators.push({ id: u.id, x: u.x, y: u.y });
    }
    // GeometryInfo::clipPointToFootprint.
    let x = u.x;
    let y = u.y;
    const r = o.template.geometry.major;
    const dd = Math.sqrt(dist2(x, y, o.x, o.y));
    if (dd > r) {
      x = o.x + ((x - o.x) * r) / dd;
      y = o.y + ((y - o.y) * r) / dd;
    }
    this.mineDetonateOnce(o, x, y);
  }

  /** MinefieldBehavior::detonateOnce: fire the weapon, spend a charge, and show it in the health. */
  private mineDetonateOnce(o: GameObject, x: number, y: number): void {
    const st = o.mine!;
    const d = o.template.minefield!;
    const w = this.templates.weapon(d.weapon);
    if (w) this.detonate(w, o.owner, x, y, o.id);
    if (st.remaining > 0) st.remaining--;
    if (!st.regenerates && st.remaining === 0) {
      this.kill(o, 'REMOVED', true);
      return;
    }
    const desired = Math.max(MINE_MIN_HEALTH, (st.remaining / d.virtualMines) * o.maxHealth);
    if (o.health > desired) {
      st.ignoreDamage = true;
      this.damage(o, o.health - desired, 'UNRESISTABLE', o.owner, o.id, 'NONE');
      st.ignoreDamage = false;
    }
    o.masked = st.remaining === 0;
    if (o.masked) o.modelFlags.add('RUBBLE'); else o.modelFlags.delete('RUBBLE');
  }

  /**
   * MinefieldBehavior::onDamage / onHealing: health tracks the charges left. Healing restores
   * charges; damage from anything but the drain sets the lost ones off in place. A regenerating
   * field never dies: an emptied one lingers masked at a sliver of health.
   */
  private mineHealthChanged(o: GameObject, healing: boolean, source: number, type: string): void {
    const st = o.mine!;
    if (st.ignoreDamage) return;
    const d = o.template.minefield!;
    for (;;) {
      const f = (d.virtualMines * o.health) / o.maxHealth;
      const expected = Math.min(d.virtualMines, healing ? Math.floor(f) : Math.ceil(f));
      if (st.remaining < expected) st.remaining = expected;
      else if (st.remaining > expected) {
        if (st.draining && source === o.id && type === 'UNRESISTABLE') st.remaining--;
        else this.mineDetonateOnce(o, o.x, o.y);
        if (o.dead) return;
      } else break;
    }
    if (st.remaining === 0 && st.regenerates && o.health < MINE_MIN_HEALTH) o.health = MINE_MIN_HEALTH;
    o.masked = st.remaining === 0;
    if (o.masked) o.modelFlags.add('RUBBLE'); else o.modelFlags.delete('RUBBLE');
  }

  private commandUpgrade(slot: number, id: number, name: string): void {
    const [o] = this.owned(slot, [id]);
    const up = this.templates.upgrade(name);
    const player = this.players[slot]!;
    if (!o || !up || o.built < 1) {
      return;
    }
    const offered = this.templates.commandButtons(o.commandSet).some((b) => b.kind === 'upgrade' && b.upgrade === name);
    if (!offered || !this.upgradeSupported(o, name)) {
      return;
    }
    const owned = up.type === 'PLAYER' ? player.upgrades.has(name) || player.researching.has(name) : o.upgrades.has(name) || o.queue.some((q) => q.upgrade?.name === name);
    if (owned || o.queue.length >= MAX_QUEUE) {
      return;
    }
    if (player.money < up.buildCost) {
      this.notice(slot, 'Insufficient funds');
      return;
    }
    player.money -= up.buildCost;
    if (up.type === 'PLAYER') {
      player.researching.add(name);
    }
    o.queue.push({ template: undefined, upgrade: up, elapsed: 0, frames: up.buildFrames, cost: up.buildCost });
  }

  private completeUpgrade(o: GameObject, up: UpgradeTemplate): void {
    const player = this.players[o.owner];
    if (up.type === 'PLAYER' && player) {
      player.researching.delete(up.name);
      player.upgrades.add(up.name);
      for (const other of this.objects) {
        if (!other.dead && other.owner === o.owner) {
          this.applyUpgrade(other, up.name);
        }
      }
    } else {
      this.applyUpgrade(o, up.name);
    }
    this.events.push({ t: 'upgraded', id: o.id, upgrade: up.name });
  }

  // ---------------------------------------------------------------------------------------
  // Combat
  // ---------------------------------------------------------------------------------------

  radiusOf(o: GameObject): number {
    const g = o.template.geometry;
    return g.box ? Math.max(g.major, g.minor) : g.major;
  }

  isEnemy(a: GameObject, b: GameObject): boolean {
    const owner = this.hidesGarrison(b, a.owner) ? -1 : b.owner;
    return a.owner >= 0 && owner >= 0 && a.owner !== owner && !this.allied(a.owner, owner);
  }

  /** Disguise changes automatic targeting and cursors, not damage or mine ownership. */
  appearsEnemy(a: GameObject, b: GameObject): boolean {
    const owner = this.apparentOwner(b, a.owner);
    return a.owner >= 0 && owner >= 0 && a.owner !== owner && !this.allied(a.owner, owner);
  }

  /** Lobby teammates (the same non-zero team). */
  allied(a: number, b: number): boolean {
    const ta = this.players[a]?.team ?? 0;
    return a === b || (ta !== 0 && ta === (this.players[b]?.team ?? 0));
  }

  /** Whether a player is on the winning side once the match is decided. */
  hasWon(slot: number): boolean {
    return this.winner !== undefined && this.allied(this.winner, slot);
  }

  private isAirborne(o: GameObject): boolean {
    return this.locomotorOf(o)?.air === true;
  }

  /**
   * OBJECT_STATUS_AIRBORNE_TARGET (AIUpdateInterface::doLocomotor): higher above the terrain
   * than the current locomotor's AirborneTargetingHeight. Parked and taxiing jets use their
   * taxi locomotor and landed helicopters sit on the ground, so ground weapons hit them.
   */
  private isAirborneTarget(o: GameObject): boolean {
    let loco = this.locomotorOf(o);
    if (!loco?.air && !loco?.hovers) return false;
    const phase = o.jet?.phase;
    if (phase && GROUND_JET_PHASES.has(phase) && o.template.taxiLocomotor) loco = o.template.taxiLocomotor;
    return o.z - terrainHeight(this.map, o.x, o.y) > loco.airborneTargetingHeight;
  }

  /** The weapon an object would use against a target, if any can hit it. */
  /**
   * Aircraft attacks. WINGS keep flying at the target (they can't stop): firing when aimed and
   * outside MinimumAttackRange makes the pass-over / turn-around runs. HOVER stops in range and
   * turns in place to aim.
   */
  private attackFromAir(o: GameObject, loco: LocomotorTemplate, weapon: WeaponTemplate, target: GameObject | Point, reach: number, d2: number): void {
    // Weapon::computeApproachTarget: leave the minimum range before aiming.
    // Airborne units cross to the opposite side when that avoids a 180° turn.
    if (!o.airAttackApproach && weapon.minRange > 0 && d2 < weapon.minRange * weapon.minRange) {
      let away = d2 > 0.001 ? datan2(o.y - target.y, o.x - target.x) : o.angle;
      if (Math.abs(wrapAngle(o.angle - away - Math.PI)) < Math.PI / 2) away = wrapAngle(away + Math.PI);
      const band = (this.rangeOf(o, weapon) + weapon.minRange) / 2 + this.radiusOf(o) + ('id' in target ? this.radiusOf(target) : 0);
      o.airAttackApproach = {
        x: Math.max(10, Math.min(this.map.playableWidth - 10, target.x + dcos(away) * band)),
        y: Math.max(10, Math.min(this.map.playableHeight - 10, target.y + dsin(away) * band)),
      };
      o.flight = undefined;
    }
    if (o.airAttackApproach) {
      const p = o.airAttackApproach;
      if (this.fly(o, loco, p.x, p.y, 0)) {
        o.airAttackApproach = undefined;
        o.flight = undefined;
      }
      return;
    }
    const heading = datan2(target.y - o.y, target.x - o.x);
    const inRange = d2 <= reach * reach && d2 >= weapon.minRange * weapon.minRange;
    let aimed: boolean;
    if (loco.appearance === 'WINGS') {
      // AIAttackAimAtTargetState uses POSITION_EXPLICIT, not a flight path.
      // A path stops updating once we pass its endpoint, which strands an
      // aircraft that reaches the victim before it has finished aiming.
      o.flight = undefined;
      for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
        this.airStep(o, loco, { x: target.x, y: target.y, z: 0, onPath: 0, speed: Infinity });
      }
      // AIAttackAimAtTargetState: within max(AcceptableAimDelta, ~2°) of the victim.
      aimed = Math.abs(wrapAngle(heading - o.angle)) < Math.max(0.035, weapon.aimDelta);
    } else if (d2 > reach * reach) {
      this.fly(o, loco, target.x, target.y, this.rangeOf(o, weapon) * 0.8);
      aimed = false;
    } else {
      o.holdX = o.x;
      o.holdY = o.y;
      this.holdAir(o, loco);
      aimed = o.template.hasTurret ? Math.abs(wrapAngle(heading - o.angle - o.turretAngle)) < 0.2 : this.turnToward(o, heading);
    }
    const victim = 'id' in target ? target : undefined;
    if (inRange && aimed && this.cooldownOf(o, this.slotOf(o, weapon)) <= 0 && this.preAttackDone(o, weapon, victim?.id ?? -1)) {
      this.fire(o, weapon, victim, target);
    }
  }

  /**
   * Weapon::preFireWeapon / getPreAttackDelay: a weapon with PreAttackDelay winds up before
   * firing — every shot (PER_SHOT), on the first round of a clip (PER_CLIP) or the first shot
   * at a target (PER_ATTACK). True once it may fire.
   */
  private preAttackDone(o: GameObject, w: WeaponTemplate, targetId: number): boolean {
    if (o.shotTarget !== targetId) {
      o.shotTarget = targetId;
      o.shotsAtTarget = 0;
      o.preAttackUntil = 0;
    }
    if (w.preAttackFrames <= 0) return true;
    if (o.preAttackUntil > 0) {
      if (this.frame < o.preAttackUntil) return false;
      o.preAttackUntil = 0;
      return true;
    }
    const needed =
      w.preAttackType === 'PER_CLIP' ? w.clipSize <= 0 || this.clipOf(o, this.slotOf(o, w)) >= w.clipSize : w.preAttackType === 'PER_ATTACK' ? o.shotsAtTarget === 0 : true;
    if (!needed) return true;
    // WeaponTemplate::getPreAttackDelay uses PRE_ATTACK, not RATE_OF_FIRE.
    // Shipped rules do not supply PRE_ATTACK bonuses.
    o.preAttackUntil = this.frame + w.preAttackFrames;
    return false;
  }

  /** Slot index (0 PRIMARY, 1 SECONDARY, 2 TERTIARY) of a weapon in the current set. */
  slotOf(o: GameObject, w: WeaponTemplate): number {
    const set = this.weaponsOf(o);
    return w === set.primary ? 0 : w === set.secondary ? 1 : w === set.tertiary ? 2 : 0;
  }

  cooldownOf(o: GameObject, slot: number): number {
    return slot === 0 ? o.cooldown : o.slotCooldown[slot - 1]!;
  }

  private setCooldown(o: GameObject, slot: number, v: number): void {
    if (slot === 0) o.cooldown = v;
    else o.slotCooldown[slot - 1] = v;
  }

  clipOf(o: GameObject, slot: number): number {
    return slot === 0 ? o.clip : o.slotClip[slot - 1]!;
  }

  private setClip(o: GameObject, slot: number, v: number): void {
    if (slot === 0) o.clip = v;
    else o.slotClip[slot - 1] = v;
  }

  /**
   * WeaponSet::chooseBestWeaponForTarget (PREFER_MOST_DAMAGE): of the slots that may be chosen
   * automatically, can hit the victim (anti mask, pitch, estimated damage > 0) and aren't out of
   * ammo for good, prefer a ready one with the most estimated damage (TERTIARY first on ties);
   * PreferredAgainst slots always win. With nothing ready, the best unready one.
   */
  weaponFor(o: GameObject, target: GameObject): WeaponTemplate | undefined {
    const set = this.weaponsOf(o, this.isMine(target));
    const slots = [set.primary, set.secondary, set.tertiary];
    // A locked slot is the only choice (WeaponSet::chooseBestWeaponForTarget keeps the lock).
    if (o.weaponLock >= 0 && slots[o.weaponLock]) {
      const w = slots[o.weaponLock]!;
      return this.weaponTargetsKind(w, target) && w.damage > 0 && this.withinPitch(o, w, target) && this.canHurt(w, target) ? w : undefined;
    }
    let best: WeaponTemplate | undefined;
    let bestDamage = -1;
    let backup: WeaponTemplate | undefined;
    let backupDamage = -1;
    for (let i = 2; i >= 0; i--) {
      const w = slots[i];
      if (!w || !set.autoChoose[i]) continue;
      if (w.clipSize > 0 && w.autoReload !== 'YES' && this.clipOf(o, i) <= 0) continue;
      if (!this.weaponTargetsKind(w, target) || w.damage <= 0) continue;
      if (!this.withinPitch(o, w, target) || !this.canHurt(w, target)) continue;
      let damage = this.estimateDamage(w, target);
      let ready = this.cooldownOf(o, i) <= 0;
      const preferred = set.preferred[i]!;
      if (preferred.length && preferred.some((k) => target.template.kindOf.has(k))) {
        damage = 1e10;
        ready = !(w.clipSize > 0 && w.autoReload !== 'YES' && this.clipOf(o, i) <= 0);
      }
      if (ready) {
        if (damage >= bestDamage) {
          bestDamage = damage;
          best = w;
        }
      } else if (damage >= backupDamage) {
        backupDamage = damage;
        backup = w;
      }
    }
    return best ?? backup;
  }

  /** Internal launchers (SCUD Storm, etc.) cannot be unlocked through forged player commands. */
  private hasWeaponCommand(o: GameObject, command: string, slot: number): boolean {
    return this.templates.commandButtons(o.commandSet).some((b) => b.command === command && b.weaponSlot === slot);
  }

  /** A player force-attack keeps an explicit weapon switch (e.g. Ranger flashbangs). */
  forceFireSlot(o: GameObject, target?: GameObject): number | undefined {
    if (o.containedIn || o.unselectable) return undefined;
    if (target) {
      const w = this.weaponFor(o, target);
      return w ? this.slotOf(o, w) : undefined;
    }
    const set = this.weaponsOf(o);
    const slots = [set.primary, set.secondary, set.tertiary];
    const available = (slot: number): boolean => {
      const w = slots[slot];
      return !!w && w.antiGround && w.damage > 0 && (w.clipSize <= 0 || w.autoReload === 'YES' || this.clipOf(o, slot) > 0);
    };
    if (o.weaponLock >= 0) return available(o.weaponLock) ? o.weaponLock : undefined;
    const slot = slots.findIndex((_, i) => set.autoChoose[i] && available(i));
    return slot >= 0 ? slot : undefined;
  }

  /**
   * Weapon::processRequestAssistance: same-type batteries of ours within RequestAssistRange whose
   * weapon is ready lock their assisting slot and fire AssistingClipSize shots at our victim.
   */
  private requestAssistance(o: GameObject, w: WeaponTemplate, target: GameObject): void {
    const r2 = w.requestAssist * w.requestAssist;
    for (const h of this.objects) {
      const a = h.template.assist;
      if (!a || h === o || h.dead || h.owner !== o.owner || h.template !== o.template || h.built < 1 || this.isDisabled(h)) continue;
      if (dist2(h.x, h.y, o.x, o.y) > r2) continue;
      // isFreeToAssist: its current weapon is ready to fire.
      const current = h.order.kind === 'attack' ? (h.order.lockedSlot ?? 0) : 0;
      if (this.cooldownOf(h, current) > 0) continue;
      this.setOrder(h, { kind: 'attack', target: target.id, auto: true, lockedSlot: a.slot, shotsLeft: a.clip });
      this.events.push({ t: 'assist', from: o.id, helper: h.id, target: target.id });
    }
  }

  /** WeaponSet::getVictimAntiMask: missile kinds take precedence over flight/ground state. */
  private weaponTargetsKind(w: WeaponTemplate, target: GameObject): boolean {
    const kinds = target.template.kindOf;
    if (kinds.has('SMALL_MISSILE')) return !!w.antiSmallMissile;
    if (kinds.has('BALLISTIC_MISSILE')) return !!w.antiBallisticMissile;
    if (kinds.has('PROJECTILE')) return !!w.antiProjectile;
    if (this.isMine(target)) return w.antiMine || w.antiGround;
    if (!this.isAirborneTarget(target)) return w.antiGround;
    if (kinds.has('VEHICLE')) return w.antiAir;
    if (kinds.has('INFANTRY')) return !!w.antiAirInfantry;
    if (kinds.has('PARACHUTE')) return !!w.antiParachute;
    return false;
  }

  /** Whether a specific weapon can engage the target (anti mask, pitch, armor). */
  private canUseOn(o: GameObject, w: WeaponTemplate, target: GameObject): boolean {
    return this.weaponTargetsKind(w, target) && w.damage > 0 && this.withinPitch(o, w, target) && this.canHurt(w, target);
  }

  /** Weapon::estimateWeaponDamage: damage after the victim's armor. */
  private estimateDamage(w: WeaponTemplate, target: GameObject): number {
    if (w.damageType === 'DISARM') return this.isMine(target) && !target.masked ? 1 : 0;
    if (w.damageType === 'UNRESISTABLE') return w.damage;
    const armor = this.armorOf(target);
    return w.damage * (armor.get(w.damageType) ?? armor.get('DEFAULT') ?? 1);
  }

  /** Whether a garrison holds anyone that clear-building attacks can reach. */
  private occupiedGarrison(o: GameObject): boolean {
    const c = o.template.container;
    return c?.kind === 'garrison' && !c.immuneToClear && this.objects.some((x) => x.containedIn === o.id && !x.dead);
  }

  /**
   * Weapon::estimateWeaponDamage > 0: armor must let some damage through, except flame vs
   * shrubbery and AllowAttackGarrisonedBldgs vs occupied garrisons; snipers need someone home.
   */
  private nearestMine(x: number, y: number, range: number, eligible: (t: GameObject) => boolean): GameObject | undefined {
    let best: GameObject | undefined;
    let distance = range * range;
    for (const t of this.objects) {
      if (t.dead || t.containedIn || !this.isMine(t)) continue;
      const d = dist2(x, y, t.x, t.y);
      if (d <= distance && eligible(t)) { best = t; distance = d; }
    }
    return best;
  }

  private isMine(o: GameObject): boolean {
    return ['MINE', 'BOOBY_TRAP', 'DEMOTRAP'].some((k) => o.template.kindOf.has(k));
  }

  private canHurt(w: WeaponTemplate, target: GameObject): boolean {
    if (w.damageType === 'DISARM') return this.isMine(target) && !target.masked;
    if (w.damageType.startsWith('SUBDUAL_') && !target.template.subdual) return false;
    if (w.damageType === 'KILL_GARRISONED' && (!target.passengers.length || target.template.container?.immuneToClear)) return false;
    if (w.damageType === 'FLAME' && target.template.kindOf.has('SHRUBBERY')) return true;
    if (w.damageType === 'SNIPER' && target.template.isStructure && target.template.container) {
      if (!this.objects.some((x) => x.containedIn === target.id && !x.dead)) return false;
    }
    if (w.allowGarrison && this.occupiedGarrison(target)) return true;
    if (w.damageType === 'UNRESISTABLE' || w.damageType === 'SUBDUAL_UNRESISTABLE') return true;
    const armor = this.armorOf(target);
    return (armor.get(w.damageType) ?? armor.get('DEFAULT') ?? 1) > 0;
  }

  /**
   * Weapon::isWithinTargetPitch: the pitch span from our centre to the victim's bottom..top
   * must overlap the weapon's Min/MaxTargetPitch (small height differences always pass).
   */
  private withinPitch(o: GameObject, w: WeaponTemplate, target: GameObject): boolean {
    if (w.minPitch <= -Math.PI / 2 && w.maxPitch >= Math.PI / 2) return true;
    if (Math.abs(target.z - o.z) < 10) return true;
    const cz = o.z + o.template.geometry.height / 2;
    const dxy = dist(o.x, o.y, target.x, target.y);
    const top = datan2(target.z + target.template.geometry.height - cz, dxy);
    const bottom = datan2(target.z - cz, dxy);
    return (
      (bottom >= w.minPitch && bottom <= w.maxPitch) ||
      (top >= w.minPitch && top <= w.maxPitch) ||
      (bottom <= w.minPitch && top >= w.maxPitch)
    );
  }

  /** Longest range among the slots the object picks automatically. */
  private autoRange(o: GameObject): number {
    const set = this.weaponsOf(o);
    let r = 0;
    [set.primary, set.secondary, set.tertiary].forEach((w, i) => {
      if (w && set.autoChoose[i]) r = Math.max(r, this.rangeOf(o, w));
    });
    return r || (set.primary ? this.rangeOf(o, set.primary) : 0);
  }

  private acquireTarget(o: GameObject, range: number, lockedSlot?: number): GameObject | undefined {
    const set = this.weaponsOf(o);
    const lockedWeapon = lockedSlot !== undefined ? [set.primary, set.secondary, set.tertiary][lockedSlot] : undefined;
    let best: GameObject | undefined;
    let bestD = range * range;
    // Cheap box reject first (structures can be big: their radius is subtracted below).
    const box = range + 250;
    const intercepts = [lockedWeapon ?? set.primary, ...(!lockedWeapon ? [set.secondary, set.tertiary] : [])].some((w) => w && (w.antiSmallMissile || w.antiBallisticMissile || w.antiProjectile));
    const candidates = intercepts ? [...this.objects, ...this.projectiles.map((p) => this.projectileTarget(p))] : this.objects;
    for (const t of candidates) {
      if (Math.abs(t.x - o.x) > box || Math.abs(t.y - o.y) > box) continue;
      // Mines carry OBJECT_STATUS_NO_ATTACK_FROM_AI; paratroopers are inside their (unattackable) chute.
      if (t.dead || t.containedIn || t.masked || t.mine || t.para || t.template.kindOf.has('PARACHUTE') || !this.appearsEnemy(o, t) || t.template.immortal || !this.canSee(o, t)) {
        continue;
      }
      const armedContainer = t.template.container && (this.weaponsOf(t).primary || ((t.template.container.passengersFire || t.passengersFire) && t.passengers.some((id) => {
        const passenger = this.get(id);
        return passenger && !passenger.dead && this.weaponsOf(passenger).primary;
      })));
      if (t.template.isStructure && !o.template.autoAttackBuildings && !t.template.kindOf.has('FS_BASE_DEFENSE') && !armedContainer) continue;
      const w = lockedWeapon ?? this.weaponFor(o, t);
      if (!w || (lockedWeapon && !this.canUseOn(o, lockedWeapon, t))) continue;
      const d = dist2(o.x, o.y, t.x, t.y) - this.radiusOf(t) * this.radiusOf(t);
      // Prefer units over structures by weighting structure distance.
      const score = t.template.isStructure ? d * 1.5 + 100 : d;
      if (score < bestD && this.isUnfoggedAt(o.owner, t.x, t.y)) {
        bestD = score;
        best = t;
      }
    }
    return best;
  }

  /** Fires at an object, or with `target` undefined at the ground point `at` (attack position). */
  private fire(o: GameObject, w: WeaponTemplate, target: GameObject | undefined, at?: { x: number; y: number }): void {
    if ((target?.faerieFireUntil ?? 0) > this.frame) o.bonusFlags.add('TARGET_FAERIE_FIRE');
    else o.bonusFlags.delete('TARGET_FAERIE_FIRE');
    o.lastFireFrame = this.frame;
    const tx = target ? target.x : at!.x;
    const ty = target ? target.y : at!.y;
    const tz = target ? target.z : terrainHeight(this.map, tx, ty);
    if (w.suicide) {
      // Bomb trucks, terrorists: the "weapon" is dying on the spot; the death weapon blows.
      this.events.push({ t: 'fire', id: o.id, weapon: w, slot: 'PRIMARY', tx, ty, tz, target: target?.id ?? 0 });
      if (w.suicideBlast) {
        // DamageDealtAtSelfPosition: the car bomb's own charge goes off where it stands.
        this.detonate(w, o.owner, o.x, o.y, o.id);
      }
      this.kill(o, w.deathType);
      return;
    }
    const bonus = this.bonusOf(o, w);
    const baseDelay = w.delayMaxFrames !== undefined && w.delayMaxFrames > w.delayFrames
      ? w.delayFrames + Math.floor(this.rng.next() * (w.delayMaxFrames - w.delayFrames + 1))
      : w.delayFrames;
    const delay = Math.max(1, Math.floor(baseDelay / Math.max(0.01, bonus.rate)));
    const weapons = this.weaponsOf(o);
    const index = this.slotOf(o, w);
    let reload = delay;
    if (w.clipSize > 0) {
      const left = this.clipOf(o, index) - 1;
      // Empty clips stay empty while reloading (launchers show their missiles missing);
      // RETURN_TO_BASE / NO clips stay empty until rearmed — or for good.
      this.setClip(o, index, Math.max(0, left));
      if (left <= 0 && w.autoReload === 'YES') reload = Math.max(Math.floor(w.clipReloadFrames / Math.max(0.01, bonus.rate)), delay);
    }
    this.setCooldown(o, index, reload);
    // ShareWeaponReloadTime: every slot waits out the same reload.
    if (weapons.shareReload) for (let i = 0; i < 3; i++) this.setCooldown(o, i, Math.max(this.cooldownOf(o, i), reload));
    const slot = (['PRIMARY', 'SECONDARY', 'TERTIARY'] as const)[index]!;
    if (w.requestAssist > 0 && target) this.requestAssistance(o, w, target);
    // DAMAGE_DEPLOY (Troop Crawler): the shot designates the assault target.
    if (w.damageType === 'DEPLOY' && o.assault && target) o.assault.target = target.id;
    const order = o.order;
    if ((order.kind === 'attack' || order.kind === 'attackPos') && order.shotsLeft !== undefined) order.shotsLeft--;
    o.shotsAtTarget++;
    o.lastFireSlot = index;
    this.shotFired(o, w, target?.id ?? 0);
    // JetAIUpdate sneaky offset: attackers aim beside an attacking jet (and a while after); the
    // shot lands on that point instead of tracking the jet.
    const sneaky = target?.template.jet?.sneakyOffset && target.jet && this.frame - target.jet.lastAttackFrame <= target.template.jet.attackersMissFrames;
    let aimX = sneaky ? target!.x + dcos(target!.angle) * target!.template.jet!.sneakyOffset : tx;
    let aimY = sneaky ? target!.y + dsin(target!.angle) * target!.template.jet!.sneakyOffset : ty;
    let tracked = !sneaky && target !== undefined;
    // Weapon scatter: a fixed ScatterTarget pattern (each point once per clip), or a random point
    // within ScatterRadius (+ ScatterRadiusVsInfantry against infantry). Scattered shots hit the
    // ground there and only do splash damage.
    const vsInfantry = target?.template.kindOf.has('INFANTRY') ? w.scatterVsInfantry : 0;
    if (w.scatterTargets.length && w.scatterTargetScalar) {
      if (!o.scatterUnused.length) o.scatterUnused = w.scatterTargets.map((_, i) => i);
      const pick = Math.floor(this.rng.next() * o.scatterUnused.length);
      const index = o.scatterUnused[pick]!;
      o.scatterUnused[pick] = o.scatterUnused[o.scatterUnused.length - 1]!;
      o.scatterUnused.pop();
      const [sx, sy] = w.scatterTargets[index]!;
      aimX += sx * w.scatterTargetScalar;
      aimY += sy * w.scatterTargetScalar;
      tracked = false;
    } else if (w.scatterRadius > 0 || vsInfantry > 0) {
      const r = this.rng.next() * (w.scatterRadius + vsInfantry);
      const a = this.rng.next() * Math.PI * 2;
      aimX += dcos(a) * r;
      aimY += dsin(a) * r;
      tracked = false;
    }
    const aimZ = tracked ? target!.z : terrainHeight(this.map, aimX, aimY);
    this.events.push({ t: 'fire', id: o.id, weapon: w, slot, tx: aimX, ty: aimY, tz: aimZ, target: tracked ? target!.id : 0 });
    const impact: Impact = {
      frame: this.frame,
      weapon: w,
      target: tracked ? target!.id : 0,
      x: aimX,
      y: aimY,
      z: aimZ,
      owner: o.owner,
      shooter: o.id,
      damage: w.damage * bonus.damage,
    };
    const projectile = w.projectile ? this.templates.thing(w.projectile) : undefined;
    if (projectile?.flight) {
      this.launch(o, w, slot, projectile, tracked ? target : undefined, [aimX, aimY, aimZ], impact.damage);
    } else if (w.speed === Infinity) {
      this.applyImpact(impact);
    } else {
      impact.frame = this.frame + Math.max(1, Math.ceil((dist(o.x, o.y, aimX, aimY) / w.speed) * SIM_HZ));
      this.impacts.push(impact);
    }
  }

  /**
   * Weapon::positionProjectileForLaunch: the projectile starts at the weapon's launch bone
   * (barrels in turn), rotated with the chassis and, for turret bones, the turret.
   */
  private launch(o: GameObject, w: WeaponTemplate, slot: string, t: ThingTemplate, victim: GameObject | undefined, aim: [number, number, number], damage: number): void {
    const name = o.template.name;
    const key = slot.toLowerCase();
    const barrels: Array<{ at: [number, number, number]; turret: boolean; dir?: [number, number, number] }> = [];
    for (let i = 0; ; i++) {
      const plain = this.templates.bone(name, `launch.${key}.${i}`);
      const onTurret = plain ? undefined : this.templates.bone(name, `launchturret.${key}.${i}`);
      if (!plain && !onTurret) break;
      barrels.push({ at: (plain ?? onTurret)!, turret: !plain, dir: this.templates.bone(name, `${plain ? 'launch' : 'launchturret'}.${key}.${i}.dir`) });
    }
    const facing = o.angle + (o.template.hasTurret ? o.turretAngle : 0);
    let dir3: [number, number, number] | undefined;
    let launch: [number, number, number];
    if (barrels.length) {
      const b = barrels[Math.floor((o.shotsAtTarget - 1) / w.shotsPerBarrel) % barrels.length]!;
      let [bx, by] = b.at;
      const bz = b.at[2];
      if (b.turret) {
        const pivot = this.templates.bone(name, 'turretpivot') ?? [0, 0, 0];
        const c = dcos(o.turretAngle);
        const s = dsin(o.turretAngle);
        const lx = bx - pivot[0];
        const ly = by - pivot[1];
        bx = pivot[0] + lx * c - ly * s;
        by = pivot[1] + lx * s + ly * c;
      }
      const c = dcos(o.angle);
      const s = dsin(o.angle);
      launch = [o.x + bx * c - by * s, o.y + bx * s + by * c, o.z + bz];
      // A launch bone that points well off the horizontal (Scud Storm tubes point up) sets the
      // missile's initial heading (MissileAIUpdate takes the bone transform).
      if (b.dir && Math.abs(b.dir[2]) > 0.5) {
        const yaw = o.angle + (b.turret ? o.turretAngle : 0);
        const [dx, dy, dz] = b.dir;
        dir3 = [dx * dcos(yaw) - dy * dsin(yaw), dx * dsin(yaw) + dy * dcos(yaw), dz];
      }
    } else {
      launch = [o.x, o.y, o.z + o.template.geometry.height * 0.7];
    }
    const container = o.containedIn ? this.get(o.containedIn) : undefined;
    if (container) {
      // Garrisoned shooters fire from the building's rim.
      launch = [o.x, o.y, container.z + container.template.geometry.height * 0.8];
    }
    const p = launchProjectile(this.nextProjectileId++, t, w, o.owner, o.id, o.containedIn, launch, facing, victim, aim, damage, this.map, dir3);
    if (p) {
      this.projectiles.push(p);
      if (victim) this.reportMissile(victim, p);
    }
  }

  /** Objects plus countermeasure flares, as missile goals. */
  private readonly projectileWorld = {
    map: undefined as unknown as GameMap,
    objects: [] as GameObject[],
    get: (id: number): import('./projectiles.ts').ProjectileTarget | undefined => {
      const o = this.get(id);
      if (o) return o;
      const f = this.flares.get(id);
      const t = f ? this.templates.thing('CountermeasureFlare') : undefined;
      return f && t ? { id, owner: f.owner, x: f.x, y: f.y, z: f.z, angle: 0, dead: false, containedIn: 0, template: t } : undefined;
    },
    decoyFor: (victim: number): number => this.decoyFor(victim),
  };

  /** Engine-frame projectile flight, with collisions and detonation. */
  private updateProjectiles(): void {
    if (this.flares.size) this.updateFlares();
    if (!this.projectiles.length) return;
    this.projectileWorld.map = this.map;
    this.projectileWorld.objects = this.objects;
    for (const p of this.projectiles) {
      p.px = p.x;
      p.py = p.y;
      p.pz = p.z;
    }
    for (let sub = 0; sub < ENGINE_FRAMES_PER_TICK; sub++) {
      for (const p of [...this.projectiles]) {
        if (!this.projectiles.includes(p)) continue;
        let result = stepProjectile(p, this.projectileWorld);
        if (result === 'fly') result = this.projectileCollision(p);
        else if (result === 'detonate' && p.victim) {
          const target = this.get(p.victim);
          if (target && touches(p, target)) p.hit = target.id;
        }
        if (result === 'fly') continue;
        const index = this.projectiles.indexOf(p);
        if (index >= 0) this.projectiles.splice(index, 1);
        if (result === 'detonate') this.detonateProjectile(p);
      }
    }
  }

  /** shouldProjectileCollideWith against everything the projectile touches, then the ground. */
  private projectileCollision(p: Projectile): 'fly' | 'detonate' | 'vanish' {
    if (!p.armed) return 'fly';
    for (const o of this.objects) {
      if (o.dead || o.containedIn || o.id === p.shooter || o.id === p.shooterContainer) continue;
      if (Math.abs(o.x - p.x) > 80 || Math.abs(o.y - p.y) > 80 || !touches(p, o)) continue;
      if (o.id === p.victim || this.projectileCollides(p, o)) {
        p.hit = o.id;
        if (this.garrisonHitKill(p, o)) return 'vanish';
        return 'detonate';
      }
    }
    if (p.victim < 0) {
      const target = this.get(p.victim);
      if (target && touches(p, target)) { p.hit = target.id; return 'detonate'; }
    }
    if (p.z <= terrainHeight(this.map, p.x, p.y) && groundHitCounts(p)) return 'detonate';
    return 'fly';
  }

  /**
   * GarrisonHitKill: flame/flashbang projectiles striking an occupied garrison kill up to
   * GarrisonHitKillCount matching occupants instead of exploding (FX at the building's centre).
   */
  private garrisonHitKill(p: Projectile, building: GameObject): boolean {
    const g = p.template.garrisonHitKill;
    if (!g || !this.occupiedGarrison(building)) return false;
    let killed = 0;
    for (const x of this.objects) {
      if (killed >= g.count) break;
      if (x.containedIn !== building.id || x.dead) continue;
      const kinds = x.template.kindOf;
      if (g.required.some((k) => !kinds.has(k)) || g.forbidden.some((k) => kinds.has(k))) continue;
      this.kill(x, 'NORMAL');
      killed++;
    }
    if (!killed) return false;
    if (g.fx) this.events.push({ t: 'fx', fx: g.fx, owner: building.owner, x: building.x, y: building.y, z: building.z + building.template.geometry.height / 2 });
    return true;
  }

  /** WeaponTemplate::shouldProjectileCollideWith's ProjectileCollidesWith mask. */
  private projectileCollides(p: Projectile, o: GameObject): boolean {
    const c = p.weapon.collide;
    if (o.template.jet?.sneakyOffset && o.jet && this.frame - o.jet.lastAttackFrame <= o.template.jet.attackersMissFrames) return false;
    // Planes resting on an airfield: shots meant for a plane holding a space there pass the
    // airfield's collision geometry (WeaponTemplate::shouldProjectileCollideWith).
    if (p.victim && o.template.kindOf.has('FS_AIRFIELD') && o.parkingSpaces.includes(p.victim)) return false;
    if (o.owner >= 0 && this.allied(o.owner, p.owner) && c.has('ALLIES')) return true;
    if (o.owner >= 0 && p.owner >= 0 && !this.allied(o.owner, p.owner) && c.has('ENEMIES')) return true;
    if (o.template.isStructure) {
      if (o.owner === p.owner ? c.has('CONTROLLED_STRUCTURES') : c.has('STRUCTURES')) return true;
    }
    if (o.template.kindOf.has('SHRUBBERY') && c.has('SHRUBBERY')) return true;
    return false;
  }

  /**
   * dealDamageInternal's historic bonus: when enough hits of this weapon land close together
   * in time (Inferno shells, napalm), the bonus weapon fires there (a firestorm) and the
   * record starts over.
   */
  private historicBonus(w: WeaponTemplate, owner: number, shooter: number, x: number, y: number): void {
    const h = w.historic;
    if (!h || h.weapon === w.name) return;
    const list = (this.historicDamage.get(w.name) ?? []).filter((e) => this.frame - e.frame <= h.frames);
    const r2 = h.radius * h.radius;
    const near = list.filter((e) => dist2(e.x, e.y, x, y) < r2).length;
    if (near >= h.count - 1) {
      const bonus = this.templates.weapon(h.weapon);
      if (bonus) this.detonate(bonus, owner, x, y, shooter);
      this.historicDamage.set(w.name, []);
    } else {
      list.push({ frame: this.frame, x, y });
      this.historicDamage.set(w.name, list);
    }
  }

  /** WeaponStore::handleProjectileDetonation at the projectile's position. */
  private detonateProjectile(p: Projectile): void {
    const w = p.weapon;
    // DumbProjectileBehavior::detonate / MissileAIUpdate::detonate: only DetonateCallsKill /
    // DieOnDetonate die DETONATED; other missiles kill themselves (NORMAL), other shells just vanish.
    const flight = p.template.flight;
    const deathType = flight?.kind === 'dumb' ? (flight.detonateCallsKill ? 'DETONATED' : undefined) : w.dieOnDetonate ? 'DETONATED' : 'NORMAL';
    if (deathType) this.events.push({ t: 'projectileDeath', template: p.template, x: p.x, y: p.y, z: p.z, deathType });
    // A missile's FireWeaponWhenDeadBehavior (Scud Storm damage) goes off however it ends.
    if (deathType) this.projectileDeathWeapons(p, deathType);
    if (p.noDamage) {
      // A decoyed missile blows up harmlessly on its flare (or wherever it ends).
      this.events.push({ t: 'impact', weapon: w, x: p.x, y: p.y, z: p.z });
      return;
    }
    this.historicBonus(w, p.owner, p.shooter, p.x, p.y);
    if (p.template.bunkerBuster) this.bustTheBunker(p);
    if (deathType && p.template.neutronBlast) this.neutronBlast(p.template.neutronBlast, p.owner, p.x, p.y);
    const ground = terrainHeight(this.map, p.x, p.y);
    this.events.push({ t: 'impact', weapon: w, x: p.x, y: p.y, z: Math.max(p.z, ground) });
    this.weaponOcls(w, p.owner, p.x, p.y);
    if (w.radius > 0 || w.secondaryRadius > 0) {
      const scale = w.damage > 0 ? p.damage / w.damage : 1;
      this.splash(w, p.x, p.y, p.damage, w.secondaryDamage * scale, 0, p.owner, p.shooter, 0, p.hit, p.z);
    } else {
      // No radius: only a direct hit on the object it struck does damage.
      const hit = this.get(p.hit);
      if (hit) this.damage(hit, p.damage, w.damageType, p.owner, p.shooter, w.deathType, w.damageStatus);
    }
  }

  private processImpacts(): void {
    if (this.impacts.length === 0) {
      return;
    }
    const due = this.impacts.filter((i) => i.frame <= this.frame);
    this.impacts = this.impacts.filter((i) => i.frame > this.frame);
    for (const impact of due) {
      this.applyImpact(impact);
    }
  }

  private applyImpact(impact: Impact): void {
    const target = this.get(impact.target);
    if (target) {
      impact.x = target.x;
      impact.y = target.y;
      impact.z = target.z;
    }
    const w = impact.weapon;
    this.historicBonus(w, impact.owner, impact.shooter, impact.x, impact.y);
    this.events.push({ t: 'impact', weapon: w, x: impact.x, y: impact.y, z: impact.z });
    this.weaponOcls(w, impact.owner, impact.x, impact.y);
    if (w.radius > 0 || w.secondaryRadius > 0) {
      // Bonuses scale both rings alike.
      const scale = w.damage > 0 ? impact.damage / w.damage : 1;
      this.splash(w, impact.x, impact.y, impact.damage, w.secondaryDamage * scale, 0, impact.owner, impact.shooter, 0, impact.target, impact.z);
    } else if (target) {
      this.damage(target, impact.damage, w.damageType, impact.owner, impact.shooter, w.deathType, w.damageStatus);
    }
  }

  private damage(o: GameObject, amount: number, type: string, attackerOwner: number, attacker: number, deathType: string, status?: string): void {
    if (o.id < 0) {
      const p = this.projectiles.find((p) => p.id === -o.id);
      if (!p || p.health <= 0 || p.template.immortal) return;
      const armor = this.armorOf(o);
      const dealt = amount * (type === 'UNRESISTABLE' || type === 'SUBDUAL_UNRESISTABLE' ? 1 : armor.get(type) ?? armor.get('DEFAULT') ?? 1);
      if (type.startsWith('SUBDUAL_')) {
        if (!p.template.subdual) return;
        p.subdualDamage = Math.min(p.template.subdual.cap, (p.subdualDamage ?? 0) + dealt);
        if (p.subdualDamage >= p.template.maxHealth && !p.jammed && p.template.flight?.kind === 'missile') {
          const target = p.tracking ? this.get(p.victim) : undefined;
          const scatter = p.template.flight.jamScatter ?? 75;
          p.gx = (target?.x ?? p.gx) + (this.rng.next() * 2 - 1) * scatter;
          p.gy = (target?.y ?? p.gy) + (this.rng.next() * 2 - 1) * scatter;
          p.gz = terrainHeight(this.map, p.gx, p.gy);
          p.ex = p.gx; p.ey = p.gy; p.ez = p.gz;
          p.tracking = false;
          p.victim = 0;
          p.jammed = true;
        }
        return;
      }
      if (!HEALTH_DAMAGING(type)) return;
      p.health -= dealt;
      o.health = p.health;
      if (p.health <= 0) {
        o.dead = true;
        this.projectiles.splice(this.projectiles.indexOf(p), 1);
        this.events.push({ t: 'projectileDeath', template: p.template, x: p.x, y: p.y, z: p.z, deathType });
        this.projectileDeathWeapons(p, deathType);
      }
      return;
    }
    if (o.template.immortal || o.dead) {
      return;
    }
    if (o.template.highlander && type !== 'UNRESISTABLE') amount = Math.min(amount, Math.max(0, o.health - 1));
    // DISARM bypasses armor and removes traps without firing their death weapons.
    if (type === 'DISARM') {
      if (!this.isMine(o) || o.masked) return;
      if (o.mine?.regenerates) {
        o.health = MINE_MIN_HEALTH;
        o.lastDamageFrame = this.frame;
        o.mine.remaining = 0;
        o.masked = true;
        o.modelFlags.add('RUBBLE');
      } else this.kill(o, 'REMOVED', true);
      return;
    }
    // HiveStructureBody::attemptDamage: listed types hit the slave (or rider) nearest the shooter.
    const hive = o.template.hive;
    const shooter = hive && inNameSet(hive.propagate, type) ? this.get(attacker) : undefined;
    if (hive && shooter) {
      const slave = o.template.spawn ? this.closestSlave(o, shooter.x, shooter.y) : this.closestRider(o, shooter.x, shooter.y);
      if (slave) {
        this.damage(slave, amount, type, attackerOwner, attacker, deathType, status);
        return;
      }
      if (inNameSet(hive.swallow, type)) return;
    }
    o.lastDamageFrame = this.frame;
    if (attacker) {
      o.lastAttacker = attacker;
    }
    // UndeadBody::attemptDamage: a lethal first-life hit leaves 1 HP and starts the second life.
    let secondLife = false;
    if (o.template.undeadMaxHealth !== undefined && o.secondLife === 0 && type !== 'UNRESISTABLE' && amount >= o.health && HEALTH_DAMAGING(type)) {
      amount = Math.min(amount, o.health - 1);
      secondLife = true;
    }
    const armor = this.armorOf(o);
    // ArmorTemplate::adjustDamage: UNRESISTABLE bypasses armor entirely.
    const coefficient = type === 'UNRESISTABLE' || type === 'SUBDUAL_UNRESISTABLE' ? 1 : (armor.get(type) ?? armor.get('DEFAULT') ?? 1);
    // Hold the Line (BodyModule damage scalar) on battle-plan members.
    const planBp = type === 'HEALING' || !HEALTH_DAMAGING(type) ? undefined : this.planTemplateOf(o.owner);
    const planScalar = planBp && this.planMember(o, planBp) ? this.activeBattlePlans(o.owner).armor : 1;
    const dealt = Math.max(0, amount * coefficient * planScalar);
    if (o.invulnerableUntil > this.frame) return;
    if (type === 'HEALING') { this.heal(o, dealt); return; }
    if (type === 'STATUS') {
      if (status === 'FAERIE_FIRE') o.faerieFireUntil = Math.max(o.faerieFireUntil ?? 0, this.frame + Math.ceil(dealt * SIM_HZ / 1000));
      return;
    }
    if (type.startsWith('SUBDUAL_')) {
      if (!o.template.subdual) return;
      o.subdualDamage = Math.min(o.template.subdual.cap, (o.subdualDamage ?? 0) + dealt);
      o.subdualHealAt = this.frame + o.template.subdual.healFrames;
      return;
    }
    if (type === 'KILL_GARRISONED') {
      if (o.template.container?.kind === 'garrison' && !o.template.container.immuneToClear) {
        for (const id of [...o.passengers].slice(0, Math.floor(amount))) {
          const victim = this.get(id);
          if (victim) { victim.lastAttacker = attacker; this.kill(victim, deathType); }
        }
        o.passengers = o.passengers.filter((id) => this.get(id));
        if (!o.passengers.length && o.neutralHome) o.owner = -1;
      }
      return;
    }
    if (type === 'KILL_PILOT') {
      if (o.template.kindOf.has('VEHICLE')) {
        if (o.template.container?.riders) {
          if (o.moving) this.kill(o, deathType);
          else {
            const riders = [...o.passengers];
            this.evacuate(o);
            for (const id of riders) { const rider = this.get(id); if (rider) this.kill(rider, deathType); }
          }
        } else {
          this.makeUnmanned(o);
        }
      }
      return;
    }
    o.previousHealth = o.health;
    const oldHealth = o.health;
    o.health -= dealt;
    if (o.health > 0 && oldHealth > o.maxHealth * REALLY_DAMAGED_RATIO && o.health <= o.maxHealth * REALLY_DAMAGED_RATIO && o.template.container?.kind === 'garrison' && !o.template.kindOf.has('GARRISONABLE_UNTIL_DESTROYED')) this.evacuate(o);
    if (o.mine && dealt > 0) {
      this.mineHealthChanged(o, false, attacker, type);
      if (o.dead) return;
    }
    if (o.health <= 0) {
      o.lastOverkill = -o.health;
      this.kill(o, deathType);
      return;
    }
    if (secondLife) this.startSecondLife(o, deathType);
    const fwd = o.template.fireWhenDamaged;
    if (fwd && dealt >= fwd.amount && inNameSet(fwd.types, type)) this.fireWhenDamaged(o, fwd.reaction);
    if ((type === 'FLAME' || type === 'PARTICLE_BEAM') && o.template.flammable) this.flameDamaged(o, dealt);
    if (type === 'POISON' && o.template.poisoned) this.poison(o, dealt, deathType);
    // Retaliate when idle.
    const source = this.get(attacker);
    if (source && attackerOwner !== o.owner && o.order.kind === 'idle' && this.weaponFor(o, source)) {
      this.setOrder(o, { kind: 'attack', target: source.id, auto: true });
    }
  }

  /**
   * FireWeaponWhenDeadBehavior on a projectile object (Scud Storm missiles): as for objects, with
   * its upgrade triggers checked against the owner's upgrades.
   */
  private projectileDeathWeapons(p: Projectile, deathType: string): void {
    const ups = this.players[p.owner]?.upgrades ?? new Set<string>();
    for (const dw of p.template.deathWeapons) {
      const active = dw.startsActive
        ? !dw.conflictsWith.some((u) => ups.has(u))
        : dw.triggeredBy.length > 0 && dw.triggeredBy.every((u) => ups.has(u)) && !dw.conflictsWith.some((u) => ups.has(u));
      const t = dw.deathTypes;
      if (active && (t.all ? !t.minus.has(deathType) : t.plus.has(deathType))) {
        this.detonate(dw.weapon, p.owner, p.x, p.y, p.shooter);
      }
    }
  }

  /** FireWeaponWhenDeadBehavior: active modules whose DeathTypes match fire where the object died. */
  private fireDeathWeapons(o: GameObject, deathType: string): void {
    for (const dw of o.template.deathWeapons) {
      const active = dw.startsActive
        ? !dw.conflictsWith.some((u) => o.upgrades.has(u))
        : dw.triggeredBy.length > 0 && dw.triggeredBy.every((u) => o.upgrades.has(u)) && !dw.conflictsWith.some((u) => o.upgrades.has(u));
      const t = dw.deathTypes;
      const matches = t.all ? !t.minus.has(deathType) : t.plus.has(deathType);
      if (active && matches) {
        this.detonate(dw.weapon, o.owner, o.x, o.y, o.id);
      }
    }
  }

  /** Kills an object; `quiet` skips its death weapons (charges removed without going off). */
  kill(o: GameObject, deathType = 'NORMAL', quiet = false): void {
    if (o.dead) {
      return;
    }
    this.cancelProduction(o);
    if (o.passengers.length && o.template.container?.riders) {
      // RiderChangeContain::onRemoving on a dead bike deletes the rider (bike OCLs show his death).
      for (const id of o.passengers) {
        const p = this.get(id);
        if (p) {
          p.containedIn = 0;
          this.kill(p, 'REMOVED', true);
        }
      }
      o.passengers = [];
    }
    if (o.passengers.length) {
      const share = o.template.container?.damageToPassengers ?? 0;
      const doomed = o.passengers.filter((id) => {
        const p = this.byId.get(id);
        return p !== undefined && share > 0 && p.health <= p.maxHealth * share;
      });
      for (const id of o.passengers) {
        const p = this.byId.get(id);
        if (p && !doomed.includes(id)) {
          p.health -= p.maxHealth * share;
        }
      }
      this.evacuate(o);
      for (const id of doomed) {
        const p = this.byId.get(id);
        if (p) this.kill(p, deathType);
      }
    }
    if (o.containedIn) {
      const c = this.byId.get(o.containedIn);
      if (c?.template.container?.kind === 'tunnel') {
        const player = this.players[c.owner];
        if (player) player.tunnel = player.tunnel.filter((id) => id !== o.id);
      } else if (c) {
        c.passengers = c.passengers.filter((id) => id !== o.id);
      }
      o.containedIn = 0;
    }
    if (o.template.container?.kind === 'tunnel' && o.built >= 1) this.onTunnelDestroyed(o);
    // PropagandaTowerBehavior::removeAllInfluence.
    for (const id of o.propagandaInside) {
      const u = this.get(id);
      u?.bonusFlags.delete('ENTHUSIASTIC');
      u?.bonusFlags.delete('SUBLIMINAL');
    }
    o.propagandaInside = [];
    if (o.spawner) this.onSpawnDeath(o);
    if (o.template.leaflet) this.leafletDrop(o);
    if (o.assault) this.assaultFinalOrders(o);
    if (o.template.minefieldGen[0]?.onDeath && o.owner >= 0) this.placeMines(o);
    if (o.spawnIds.length) this.releaseSpawns(o, quiet);
    if (o.para) {
      // ParachuteContain: an emptied chute dies too.
      const chute = this.get(o.para.chute);
      o.para = undefined;
      if (chute) this.kill(chute);
    }
    this.awardExperience(o);
    if (o.health > 0) o.previousHealth = o.health;
    o.dead = true;
    o.health = 0;
    if (o.template.parking) {
      // ParkingPlaceBehavior::onDie: everything parked or taxiing dies with the airfield.
      for (const id of o.parkingSpaces) {
        const jet = id ? this.get(id) : undefined;
        if (jet?.jet && this.diesWithAirfield(jet)) this.kill(jet);
      }
    }
    if (o.template.isStructure) {
      // A trapped building blows its booby trap when it dies (after it is marked dead, so the
      // blast can't kill it a second time).
      this.checkBoobyTrap(o, undefined);
    }
    if (!quiet) {
      if (o.template.neutronBlast && deathType !== 'REMOVED') this.neutronBlast(o.template.neutronBlast, o.owner, o.x, o.y);
      this.fireDeathWeapons(o, deathType);
    }
    const slow = quiet || deathType === 'REMOVED' ? undefined : this.onDie(o, deathType);
    const topple = quiet || deathType === 'REMOVED' || !o.template.topple ? undefined : this.startTopple(o);
    this.events.push({ t: 'death', id: o.id, template: o.template, x: o.x, y: o.y, z: o.z, angle: o.angle, owner: o.owner, deathType, simOcl: o.fromPower, slow, topple, treePose: o.treeTopple ? { ...o.treeTopple } : undefined, vx: o.vx, vy: o.vy, vz: o.vz });
  }

  /**
   * TunnelTracker::onTunnelDestroyed: occupants move to another tunnel; with the last one gone
   * everyone inside is destroyed.
   */
  private onTunnelDestroyed(t: GameObject): void {
    const player = this.players[t.owner];
    if (!player) return;
    const others = this.tunnelsOf(t.owner, t);
    if (!others.length) {
      const inside = [...player.tunnel];
      player.tunnel = [];
      for (const id of inside) {
        const u = this.get(id);
        if (u) {
          u.containedIn = 0;
          this.kill(u, 'NORMAL', true);
        }
      }
      return;
    }
    for (const id of player.tunnel) {
      const u = this.get(id);
      if (u && u.containedIn === t.id) u.containedIn = others[0]!.id;
    }
  }

  /**
   * TunnelTracker::healObjects, run by every tunnel each frame (so N tunnels heal N times as
   * fast, as in the original): MaxHealth / TimeForFullHeal per engine frame, full once inside
   * for the whole heal time.
   */
  private healTunnel(t: GameObject): void {
    const frames = Math.max(1, t.template.container!.framesForFullHeal);
    for (const id of this.players[t.owner]?.tunnel ?? []) {
      const u = this.get(id);
      if (!u || u.health >= u.maxHealth) continue;
      if ((this.frame - u.containedFrame) * ENGINE_FRAMES_PER_TICK >= frames) this.heal(u, u.maxHealth);
      else this.heal(u, (u.maxHealth / frames) * ENGINE_FRAMES_PER_TICK);
    }
  }

  /**
   * HordeUpdate: infantry re-check every frame, vehicles every UpdateRate. Count-1 matching
   * allies with HordeUpdate within Radius (bounding spheres) make a true member; otherwise a
   * true member among those within RubOffRadius rubs off. Then evaluateMoraleBonus: HORDE while
   * in a horde, NATIONALISM (+FANATICISM) with the upgrade unless this horde disallows it.
   */
  private updateHorde(o: GameObject): void {
    const h = o.template.horde!;
    if (o.template.kindOf.has('INFANTRY') || this.frame > o.hordeCheckAt) {
      o.hordeCheckAt = this.frame + h.updateFrames;
      const near: GameObject[] = [];
      const ro = this.radiusOf(o);
      const box = h.radius + ro + 100;
      for (const t of this.objects) {
        if (!t.template.horde || Math.abs(t.x - o.x) > box || Math.abs(t.y - o.y) > box) continue;
        if (t === o || t.dead || t.containedIn) continue;
        if (h.exactMatch && t.template !== o.template) continue;
        if (h.kindOf.length && !h.kindOf.some((k) => t.template.kindOf.has(k))) continue;
        if (h.alliesOnly && !this.allied(t.owner, o.owner)) continue;
        const reach = h.radius + ro + this.radiusOf(t);
        if (dist2(t.x, t.y, o.x, o.y) + (t.z - o.z) * (t.z - o.z) > reach * reach) continue;
        near.push(t);
      }
      if (near.length >= h.count - 1) {
        o.inHorde = true;
        o.trueHorde = true;
      } else {
        o.trueHorde = false;
        const rub = h.rubOff * h.rubOff;
        o.inHorde = near.some((t) => t.trueHorde && dist2(t.x, t.y, o.x, o.y) <= rub);
      }
    }
    const player = this.players[o.owner];
    const allowed = !o.inHorde || h.allowedNationalism;
    const nationalism = allowed && player?.upgrades.has('Upgrade_Nationalism') === true;
    const fanaticism = allowed && player?.upgrades.has('Upgrade_Fanaticism') === true;
    const set = (flag: string, on: boolean): void => {
      if (on) o.bonusFlags.add(flag);
      else o.bonusFlags.delete(flag);
    };
    set('HORDE', o.inHorde);
    set('NATIONALISM', nationalism);
    set('FANATICISM', nationalism && fanaticism);
  }

  /** SpyVisionUpdate::activateSpyVision (CIA intelligence power). */
  activateSpyVision(o: GameObject, frames: number): void {
    o.template.spyVision.forEach((m, i) => {
      if (!m.selfPowered) o.spy[i]!.activeUntil = frames > 0 ? this.frame + frames : Number.MAX_SAFE_INTEGER;
    });
  }

  /**
   * SpyVisionUpdate::update: self-powered modules (Satellite Hack) start after their upgrade —
   * permanent when there's no interval, else wait an interval, then spy for the duration, repeat.
   */
  private updateSpyVision(o: GameObject): void {
    o.template.spyVision.forEach((m, i) => {
      const st = o.spy[i]!;
      if (!m.selfPowered) return;
      if (m.needsUpgrade && m.trigger && !o.upgrades.has(m.trigger)) return;
      if (!st.started) {
        st.started = true;
        if (m.interval === 0) {
          st.activeUntil = Number.MAX_SAFE_INTEGER;
          return;
        }
        st.nextAt = this.frame + m.interval;
        return;
      }
      if (st.activeUntil && st.activeUntil <= this.frame) {
        st.activeUntil = 0;
        st.nextAt = this.frame + m.interval;
      } else if (!st.activeUntil && m.interval && this.frame >= st.nextAt) {
        st.activeUntil = m.duration ? this.frame + m.duration : Number.MAX_SAFE_INTEGER;
      }
    });
  }

  /** Player::setUnitsVisionSpied: whether an enemy object's sight is shared with `viewer`. */
  visionSharedWith(o: GameObject, viewer: number): boolean {
    if (o.owner < 0 || o.owner === viewer || o.dead) return false;
    // Teammates share vision.
    if (this.allied(o.owner, viewer)) return true;
    const spied = this.spiedKinds(viewer);
    return spied.all || [...spied.kinds].some((k) => o.template.kindOf.has(k));
  }

  private spyCache = new Map<number, { frame: number; all: boolean; kinds: Set<string> }>();

  /** The viewer's active spy vision: everything, or these KindOfs (cached per frame). */
  private spiedKinds(viewer: number): { all: boolean; kinds: Set<string> } {
    const hit = this.spyCache.get(viewer);
    if (hit && hit.frame === this.frame) return hit;
    const out = { frame: this.frame, all: false, kinds: new Set<string>() };
    for (const s of this.objects) {
      if (s.owner !== viewer || s.dead || !s.spy.length) continue;
      s.spy.forEach((st, i) => {
        if (st.activeUntil <= this.frame) return;
        const kinds = s.template.spyVision[i]!.kinds;
        if (!kinds.length) out.all = true;
        for (const k of kinds) out.kinds.add(k);
      });
    }
    this.spyCache.set(viewer, out);
    return out;
  }

  /**
   * SlavedUpdate::update (every SLAVED_UPDATE_RATE engine frames, every frame while repairing):
   * repair a badly hurt master first, else fly at its target (spotting it for the master), else
   * scout ahead of its move, else repair any damage, else guard it with a wandering offset.
   */
  private updateSlaved(o: GameObject): void {
    const s = o.template.slaved!;
    const st = o.slave;
    for (let k = 0; k < ENGINE_FRAMES_PER_TICK; k++) {
      if (st.wait > 0) st.wait--;
      if (st.repair === 'none') {
        if (st.wait > 0) continue;
        st.wait = 7;
      }
      const master = this.get(o.slaver);
      if (!master || master.dead) {
        // Masterless drones are unmanned: they sit still.
        o.disabledUntil = Number.MAX_SAFE_INTEGER;
        this.setOrder(o, { kind: 'idle' });
        o.slaver = 0;
        return;
      }
      master.bonusFlags.delete('DRONE_SPOTTING');
      const target = master.order.kind === 'attack' ? this.get(master.order.target) : undefined;
      const pct = s.repairRate > 0 ? Math.floor((master.health / master.maxHealth) * 100) : 100;
      if (pct <= s.repairBelow) {
        this.slaveRepair(o, master);
        continue;
      }
      if (s.attackRange && target && !target.dead) {
        st.repair = 'none';
        let ax = target.x;
        let ay = target.y;
        const d = dist(o.x, o.y, target.x, target.y);
        if (d > s.attackRange) {
          const mx = target.x - master.x;
          const my = target.y - master.y;
          const ml = Math.sqrt(mx * mx + my * my) || 1;
          ax = master.x + (mx / ml) * s.attackRange;
          ay = master.y + (my / ml) * s.attackRange;
        }
        if (s.attackWander) {
          const a = this.rng.next() * Math.PI * 2;
          st.ox = s.attackWander * dcos(a);
          st.oy = s.attackWander * dsin(a);
          ax += st.ox;
          ay += st.oy;
        }
        this.setOrder(o, { kind: 'move', x: ax, y: ay, attackMove: true });
        if (d < s.spottingDist) master.bonusFlags.add('DRONE_SPOTTING');
        continue;
      }
      if (s.scoutRange && master.order.kind === 'move') {
        const dx = master.order.x - master.x;
        const dy = master.order.y - master.y;
        if (dx * dx + dy * dy > (s.guardMax * 0.5) ** 2) {
          st.repair = 'none';
          const l = Math.sqrt(dx * dx + dy * dy) || 1;
          const far = dist(o.x, o.y, master.order.x, master.order.y) > s.scoutRange;
          let sx = far ? master.x + (dx / l) * s.scoutRange : master.order.x;
          let sy = far ? master.y + (dy / l) * s.scoutRange : master.order.y;
          if (s.scoutWander) {
            const a = this.rng.next() * Math.PI * 2;
            sx += s.scoutWander * dcos(a);
            sy += s.scoutWander * dsin(a);
          }
          this.setOrder(o, { kind: 'move', x: sx, y: sy, attackMove: false });
          continue;
        }
      }
      if (pct < 100) {
        this.slaveRepair(o, master);
        continue;
      }
      if (s.guardMax) {
        const px = master.x + st.ox;
        const py = master.y + st.oy;
        const idleFar = o.order.kind === 'idle' && dist2(o.x, o.y, px, py) > 20 * 20;
        const stray = dist2(o.x, o.y, master.x, master.y) > (2 * s.guardMax) ** 2;
        if (idleFar || stray) {
          st.repair = 'none';
          let gx = master.x;
          let gy = master.y;
          if (s.guardWander) {
            const a = this.rng.next() * Math.PI * 2;
            st.ox = s.guardMax * dcos(a);
            st.oy = s.guardMax * dsin(a);
            gx += st.ox;
            gy += st.oy;
          }
          this.setOrder(o, { kind: 'move', x: gx, y: gy, attackMove: false });
        }
      }
    }
  }

  /** SlavedUpdate::doRepairLogic: hover over the master and weld in bursts (RepairRatePerSecond HP/s). */
  private slaveRepair(o: GameObject, master: GameObject): void {
    const s = o.template.slaved!;
    const st = o.slave;
    const close = dist2(o.x, o.y, master.x, master.y) < 12 * 12;
    if (!close) {
      this.setOrder(o, { kind: 'move', x: master.x, y: master.y, attackMove: false });
      if (st.wait === 0) st.repair = 'ready';
      return;
    }
    const pick = (lo: number, hi: number): number => lo + Math.floor(this.rng.next() * (hi - lo + 1));
    if (st.repair === 'none') {
      // setRepairState(READY) straight away once over the master.
      st.repair = 'ready';
      st.wait = pick(s.readyMin, s.readyMax);
    } else if (st.wait === 0) {
      if (st.repair === 'retracting') {
        st.repair = 'ready';
        st.wait = pick(s.readyMin, s.readyMax);
      } else if (st.repair === 'ready') {
        st.repair = 'extending';
        st.wait = 5;
      } else if (st.repair === 'extending') {
        st.repair = 'welding';
        st.wait = pick(s.weldMin, s.weldMax);
      } else if (st.repair === 'welding') {
        st.repair = 'retracting';
        st.wait = 5;
      }
    }
    if (st.repair === 'welding') this.heal(master, s.repairRate / 30);
  }

  private planCache = new Map<number, { frame: number; value: ReturnType<Game['computeBattlePlans']> }>();

  /** A player's plans now affecting its army (cached per frame; plans change between frames). */
  activeBattlePlans(owner: number): ReturnType<Game['computeBattlePlans']> {
    const hit = this.planCache.get(owner);
    if (hit && hit.frame === this.frame) return hit.value;
    const value = this.computeBattlePlans(owner);
    this.planCache.set(owner, { frame: this.frame, value });
    return value;
  }

  private computeBattlePlans(owner: number): { bombardment: boolean; holdTheLine: boolean; searchAndDestroy: boolean; armor: number; sight: number } {
    const out = { bombardment: false, holdTheLine: false, searchAndDestroy: false, armor: 1, sight: 1 };
    for (const c of this.objects) {
      if (c.dead || c.owner !== owner || !c.plan || !c.plan.applied || c.plan.status !== 'active') continue;
      const bp = c.template.battlePlan!;
      if (c.plan.applied === 1) out.bombardment = true;
      if (c.plan.applied === 2) {
        out.holdTheLine = true;
        out.armor *= bp.armorScalar;
      }
      if (c.plan.applied === 3) {
        out.searchAndDestroy = true;
        out.sight *= bp.sightScalar;
      }
    }
    return out;
  }

  /** Whether a unit takes part in its player's battle plans (ValidMemberKindOf / InvalidMemberKindOf). */
  private planMember(o: GameObject, bp: NonNullable<ThingTemplate['battlePlan']>): boolean {
    const k = o.template.kindOf;
    return bp.validKinds.some((v) => k.has(v)) && !bp.invalidKinds.some((v) => k.has(v));
  }

  /** Vision range with Search & Destroy (units) and the strategy center's own scalar. */
  visionOf(o: GameObject): number {
    let r = o.template.visionRange;
    if (o.plan?.status === 'active' && o.plan.applied === 3) r *= o.template.battlePlan!.centerSightScalar;
    const bp = this.planTemplateOf(o.owner);
    if (bp && this.planMember(o, bp)) r *= this.activeBattlePlans(o.owner).sight;
    return r;
  }

  private planTemplateOf(owner: number): ThingTemplate['battlePlan'] {
    return this.objects.find((c) => !c.dead && c.owner === owner && c.plan)?.template.battlePlan;
  }

  /** Strategy center plan button: remember the plan; the update packs/unpacks toward it. */
  chooseBattlePlan(o: GameObject, plan: number): void {
    if (o.plan) o.plan.desired = plan;
  }

  /**
   * BattlePlanUpdate::update/setStatus/setBattlePlan: unpack the chosen plan (DOOR_n_OPENING for
   * its animation time), make it active, pack it up (DOOR_n_CLOSING) when another is chosen —
   * the bombardment gun recentres first — paralysing the army while the plan is removed.
   */
  private updateBattlePlan(c: GameObject): void {
    const p = c.plan!;
    const bp = c.template.battlePlan!;
    if (this.frame < p.readyAt) return;
    switch (p.status) {
      case 'idle':
        if (p.desired) {
          p.current = p.desired;
          p.status = 'unpacking';
          p.readyAt = this.frame + bp.animFrames[p.current - 1]!;
        }
        break;
      case 'unpacking':
        p.status = 'active';
        this.applyBattlePlan(c, p.current);
        break;
      case 'active':
        if (p.current !== p.desired) {
          if (p.current === 1 && Math.abs(wrapAngle(c.turretAngle)) > 0.05) {
            // Recentre the bombardment gun before packing.
            this.setOrder(c, { kind: 'idle' });
            c.turretAngle -= Math.sign(wrapAngle(c.turretAngle)) * Math.min(Math.abs(wrapAngle(c.turretAngle)), 0.2);
            break;
          }
          p.status = 'packing';
          this.applyBattlePlan(c, 0);
          p.readyAt = this.frame + bp.animFrames[p.current - 1]!;
        }
        break;
      case 'packing':
        p.status = 'idle';
        p.current = 0;
        p.readyAt = this.frame + bp.idleFrames;
        break;
    }
  }

  /** setBattlePlan: strategy-center side effects of leaving the old plan and entering the new. */
  private applyBattlePlan(c: GameObject, plan: number): void {
    const p = c.plan!;
    const bp = c.template.battlePlan!;
    if (p.applied === 2 && bp.centerHealthScalar !== 1) {
      const ratio = c.health / c.maxHealth;
      c.maxHealth /= bp.centerHealthScalar;
      c.health = c.maxHealth * ratio;
    }
    if (p.applied === 3 && bp.centerDetects) c.detectorEnabled = false;
    if (plan === 0) {
      // Troops are paralysed while the plan changes.
      for (const u of this.objects) {
        if (!u.dead && u.owner === c.owner && this.planMember(u, bp)) u.disabledUntil = Math.max(u.disabledUntil, this.frame + bp.paralyzeFrames);
      }
    }
    if (plan === 2 && bp.centerHealthScalar) {
      const ratio = c.health / c.maxHealth;
      c.maxHealth *= bp.centerHealthScalar;
      c.health = c.maxHealth * ratio;
    }
    if (plan === 3 && bp.centerDetects) c.detectorEnabled = true;
    p.applied = plan;
    this.planCache.delete(c.owner);
    this.refreshBattlePlanFlags(c.owner);
  }

  /** Player::applyBattlePlanBonusesForObject: the BATTLEPLAN_* weapon bonus flags on members. */
  private refreshBattlePlanFlags(owner: number): void {
    const bp = this.planTemplateOf(owner);
    if (!bp) return;
    const plans = this.activeBattlePlans(owner);
    for (const u of this.objects) {
      if (u.dead || u.owner !== owner || !this.planMember(u, bp)) continue;
      const set = (flag: string, on: boolean): void => {
        if (on) u.bonusFlags.add(flag);
        else u.bonusFlags.delete(flag);
      };
      set('BATTLEPLAN_BOMBARDMENT', plans.bombardment);
      set('BATTLEPLAN_HOLDTHELINE', plans.holdTheLine);
      set('BATTLEPLAN_SEARCHANDDESTROY', plans.searchAndDestroy);
    }
  }

  /** OverchargeBehavior::enable: extends the rods and adds the plant's EnergyBonus. */
  private setOvercharge(o: GameObject, on: boolean): void {
    o.overcharged = on;
    o.energyBonusActive = on;
  }

  /** OverchargeBehavior::update: PENALTY damage of a share of max health per second while on. */
  private updateOvercharge(o: GameObject): void {
    const oc = o.template.overcharge!;
    this.damage(o, ((o.maxHealth * oc.drainPerSecond) / 30) * ENGINE_FRAMES_PER_TICK, 'PENALTY', -1, 0, 'NORMAL');
    if (!o.dead && o.health < o.maxHealth * oc.minHealth) this.setOvercharge(o, false);
  }

  /** Object::attemptHealingFromSoleBenefactor: non-stacking healers (propaganda, ambulance). */
  private healFromSoleBenefactor(o: GameObject, amount: number, source: GameObject, durationEngineFrames: number): void {
    if (this.engineFrame > o.healBenefactorUntil || o.healBenefactor === source.id) {
      o.healBenefactor = source.id;
      o.healBenefactorUntil = this.engineFrame + durationEngineFrames;
      this.heal(o, amount);
    }
  }

  /**
   * PropagandaTowerBehavior::update: every DelayBetweenUpdates, pulse and re-scan allied
   * non-structures in range (those gone lose the bonus); every frame, those inside with a damage
   * weapon are ENTHUSIASTIC (SUBLIMINAL with the upgrade) and heal a share of max health per
   * second from this tower alone. Disabled towers (other than held) give nothing.
   */
  private updatePropaganda(t: GameObject): void {
    const p = t.template.propaganda!;
    const clear = (id: number): void => {
      const u = this.get(id);
      u?.bonusFlags.delete('ENTHUSIASTIC');
      u?.bonusFlags.delete('SUBLIMINAL');
    };
    const riding = t.containedIn ? this.get(t.containedIn) : undefined;
    if (this.isDisabled(t) || (riding && riding.containedIn)) {
      t.propagandaInside.forEach(clear);
      t.propagandaInside = [];
      return;
    }
    const upgraded = p.upgrade ? this.players[t.owner]?.upgrades.has(p.upgrade) === true : false;
    if (this.engineFrame >= t.propagandaScanAt) {
      t.propagandaScanAt = this.engineFrame + Math.max(1, p.scanFrames);
      const fx = upgraded ? p.upgradedPulseFx : p.pulseFx;
      if (fx && !(t.stealthed && riding === undefined)) this.events.push({ t: 'fx', fx, owner: t.owner, x: t.x, y: t.y, z: t.z });
      const inside: number[] = [];
      const r2 = p.radius * p.radius;
      for (const u of this.objects) {
        if (u.dead || !this.allied(u.owner, t.owner) || u.template.isStructure || (u === t && !p.affectsSelf)) continue;
        if (dist2(u.x, u.y, t.x, t.y) > r2) continue;
        inside.push(u.id);
      }
      for (const id of t.propagandaInside) if (!inside.includes(id)) clear(id);
      t.propagandaInside = inside;
    }
    const pct = upgraded ? p.upgradedHeal : p.heal;
    for (const id of t.propagandaInside) {
      const u = this.get(id);
      if (!u || u.dead || !u.template.isUnit) continue;
      const w = this.weaponsOf(u);
      if ((w.primary && w.primary.damage > 0) || (w.secondary && w.secondary.damage > 0)) {
        u.bonusFlags.add('ENTHUSIASTIC');
        if (upgraded) u.bonusFlags.add('SUBLIMINAL');
      }
      // Convert per-engine-frame healing to the simulation tick.
      this.healFromSoleBenefactor(u, ((pct / 30) * u.maxHealth) * ENGINE_FRAMES_PER_TICK, t, Math.max(1, p.scanFrames));
    }
  }

  /** DieMuxData::isDieApplicable. */
  private dieApplies(o: GameObject, mux: DieMux, deathType: string): boolean {
    if (!inNameSet(mux.deathTypes, deathType)) return false;
    if (!inNameSet(mux.veterancy, ['REGULAR', 'VETERAN', 'ELITE', 'HEROIC'][o.level] ?? 'REGULAR')) return false;
    const status = (s: string): boolean => (s === 'UNDER_CONSTRUCTION' ? o.built < 1 : s === 'RECONSTRUCTING' ? o.rebuildSite : false);
    if (mux.exempt.some(status)) return false;
    if (mux.required.length && !mux.required.every(status)) return false;
    return true;
  }

  /**
   * The logic side of onDie: death OCLs that make real objects (survivors, fields), pilot
   * ejection, crate drops, GLA rebuild holes, and the slow death (chosen here so its phase
   * weapons go off on time; the client plays the same choice).
   */
  private onDie(o: GameObject, deathType: string): NonNullable<Extract<SimEvent, { t: 'death' }>['slow']> | undefined {
    const d = o.template.dies;
    for (const m of d.createObject) {
      if (!this.dieApplies(o, m.mux, deathType)) continue;
      let made: GameObject[];
      if (o.fromPower) {
        const count = this.objects.length;
        this.powers.runOcl(m.ocl, o.owner, o.x, o.y, undefined, 'CREATE_AT_LOCATION', 1, 0, o.angle);
        made = this.objects.slice(count);
      } else made = this.powers.runDeathOcl(m.ocl, o);
      const replacement = made[0];
      if (m.transferHealth && replacement) {
        replacement.subdualDamage = o.subdualDamage;
        replacement.subdualHealAt = o.subdualHealAt;
        const lost = o.maxHealth - (o.previousHealth ?? o.maxHealth);
        if (lost > 0) this.damage(replacement, lost, 'UNRESISTABLE', this.get(o.lastAttacker)?.owner ?? -1, o.lastAttacker, deathType);
        for (const attacker of this.objects) {
          if (attacker.order.kind === 'attack' && attacker.order.target === o.id) attacker.order.target = replacement.id;
        }
      }
    }
    for (const m of d.ejectPilot) {
      if (!this.dieApplies(o, m.mux, deathType)) continue;
      const airborne = o.z > terrainHeight(this.map, o.x, o.y) + 10;
      const pilots = this.powers.runDeathOcl(airborne ? m.air : m.ground, o);
      for (const p of pilots) p.z = terrainHeight(this.map, p.x, p.y);
      if (pilots.length) this.events.push({ t: 'ejected', id: o.id, x: o.x, y: o.y, z: o.z, owner: o.owner, template: o.template });
    }
    for (const m of d.crates) {
      if (this.dieApplies(o, m.mux, deathType)) this.dropCrates(o, m.crates);
    }
    if (d.rebuildHole && this.dieApplies(o, d.rebuildHole.mux, deathType) && !o.rebuildSite) this.openRebuildHole(o, d.rebuildHole);
    // UpgradeDie: the producer loses the upgrade that made this (the drone can be rebought).
    const producer = o.producer ? this.get(o.producer) : undefined;
    for (const up of o.template.upgradeDies) producer?.upgrades.delete(up);
    return this.beginSlowDeath(o, deathType);
  }

  /** Picks one applicable SlowDeathBehavior (weighted, with the overkill bonus) and schedules its phases. */
  private beginSlowDeath(o: GameObject, deathType: string): NonNullable<Extract<SimEvent, { t: 'death' }>['slow']> | undefined {
    const all = o.template.slowDeaths;
    const weights = all.map((m) =>
      this.dieApplies(o, m.mux, deathType) ? Math.max(m.probability + Math.floor((o.lastOverkill / Math.max(1, o.maxHealth)) * 100 * m.overkillBonus / 100), 1) : 0,
    );
    const total = weights.reduce((a, b) => a + b, 0);
    if (total <= 0) return undefined;
    let roll = 1 + Math.floor(this.rng.next() * total);
    let index = 0;
    for (; index < all.length; index++) {
      roll -= weights[index]!;
      if (weights[index]! > 0 && roll <= 0) break;
    }
    const m = all[index]!;
    const ef = (ms: number): number => Math.ceil((ms * 30) / 1000);
    const pick = (lo: number, hi: number): number => lo + Math.floor(this.rng.next() * (hi - lo + 1));
    const sink = ef(m.sinkDelay) + pick(0, ef(m.sinkVariance));
    const destruction = ef(m.destructionDelay) + pick(0, ef(m.destructionVariance));
    const midpoint = pick(Math.floor(0.35 * destruction), Math.floor(0.65 * destruction));
    const picks: Record<string, { fx: number; ocl: number }> = {};
    for (const [phase, at] of [['INITIAL', 0], ['MIDPOINT', midpoint], ['FINAL', destruction]] as const) {
      const fx = m.fx[phase]?.length ? pick(0, m.fx[phase]!.length - 1) : -1;
      const ocl = m.ocl[phase]?.length ? pick(0, m.ocl[phase]!.length - 1) : -1;
      picks[phase] = { fx, ocl };
      const weapons = m.weapons[phase] ?? [];
      const weapon = weapons.length ? weapons[pick(0, weapons.length - 1)] : undefined;
      // Sticky charges already detonate through their death weapon.
      const sticky = o.template.stickyBomb;
      if ((weapon && !sticky) || ocl >= 0) {
        this.deathPhases.push({ frame: this.frame + Math.ceil(at / ENGINE_FRAMES_PER_TICK), owner: o.owner, x: o.x, y: o.y, id: o.id, angle: o.angle, level: o.level, weapon: sticky ? undefined : weapon, ocl: ocl >= 0 ? m.ocl[phase]![ocl] : undefined, template: o.template });
      }
    }
    // HelicopterSlowDeathBehavior: a veteran-or-better crew bails out when the blades fly off.
    const ejectOcl = m.cls === 'HelicopterSlowDeathBehavior' ? m.block.get('OCLEjectPilot')?.trim() : undefined;
    if (ejectOcl && o.level > 0 && o.z > terrainHeight(this.map, o.x, o.y) + 10) {
      const lo = m.block.num('MinBladeFlyOffDelay', 1500);
      const hi = m.block.num('MaxBladeFlyOffDelay', lo);
      const ms = lo + this.rng.next() * (hi - lo);
      this.deathPhases.push({ frame: this.frame + Math.ceil((ms * SIM_HZ) / 1000), owner: o.owner, x: o.x, y: o.y, id: o.id, angle: o.angle, level: o.level, weapon: undefined, ocl: undefined, template: o.template, eject: ejectOcl });
    }
    return { index, sink, midpoint, destruction, picks };
  }

  /** Slow-death phase weapons and logic OCLs coming due. */
  private updateDeathPhases(): void {
    if (!this.deathPhases.length) return;
    const due = this.deathPhases.filter((p) => p.frame <= this.frame);
    if (!due.length) return;
    this.deathPhases = this.deathPhases.filter((p) => p.frame > this.frame);
    for (const p of due) {
      const w = p.weapon ? this.templates.weapon(p.weapon) : undefined;
      if (w) this.detonate(w, p.owner, p.x, p.y, 0);
      if (p.ocl) {
        const ghost = { ...this.ghostOf(p), template: p.template } as GameObject;
        this.powers.runDeathOcl(p.ocl, ghost);
      }
      if (p.eject) {
        const ghost = { ...this.ghostOf(p), template: p.template } as GameObject;
        const pilots = this.powers.runDeathOcl(p.eject, ghost);
        if (pilots.length) this.events.push({ t: 'ejected', id: p.id, x: p.x, y: p.y, z: ghost.z, owner: p.owner, template: p.template });
      }
    }
  }

  /** A stand-in for a removed object at its death spot (OCLs anchored to it). */
  private ghostOf(p: { id: number; owner: number; x: number; y: number; angle: number; level: number }): Partial<GameObject> {
    return { id: p.id, owner: p.owner, x: p.x, y: p.y, z: terrainHeight(this.map, p.x, p.y), angle: p.angle, level: p.level, xp: 0 };
  }

  /** CreateCrateDie: each CrateData that passes its chance and killer tests drops a crate. */
  private dropCrates(o: GameObject, names: string[]): void {
    const killer = this.get(o.lastAttacker);
    if (killer && this.allied(killer.owner, o.owner)) return;
    for (const name of names) {
      const c = this.templates.rules.get('CrateData', name);
      if (!c) continue;
      if (!(this.rng.next() < c.num('CreationChance', 1))) continue;
      const vet = c.get('VeterancyLevel')?.trim().toUpperCase();
      if (vet && vet !== (['REGULAR', 'VETERAN', 'ELITE', 'HEROIC'][o.level] ?? '')) continue;
      const kinds = (c.get('KilledByType') ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean);
      if (kinds.length && (!killer || !kinds.some((k) => killer.template.kindOf.has(k)))) continue;
      const science = c.get('KillerScience')?.trim();
      if (science && (!killer || !this.players[killer.owner]?.sciences.has(science))) continue;
      let roll = this.rng.next();
      let crateName: string | undefined;
      for (const entry of c.all('CrateObject')) {
        const [n, chance] = entry.trim().split(/\s+/);
        roll -= Number(chance ?? 1);
        if (roll < 0) {
          crateName = n;
          break;
        }
      }
      const t = crateName ? this.templates.thing(crateName) : undefined;
      if (!t) continue;
      const a = this.rng.next() * Math.PI * 2;
      const r = this.rng.next() * 5;
      const crate = this.spawn(t, c.bool('OwnedByMaker', false) ? o.owner : -1, o.x + dcos(a) * r, o.y + dsin(a) * r, 0, 1);
      if (t.lifetime) crate.dieAt = this.frame + t.lifetime[0] + Math.floor(this.rng.next() * (t.lifetime[1] - t.lifetime[0] + 1));
    }
  }

  /** CrateCollide: the first eligible unit touching a crate collects it. */
  private updateCrates(): void {
    for (const crate of this.objects) {
      const c = crate.template.crate;
      if (!c || crate.dead || crate.para) continue;
      for (const u of this.objects) {
        if (u.dead || u.containedIn || u.para || u.owner < 0 || u === crate) continue;
        const building = c.kind === 'money' && c.buildingPickup && u.template.isStructure;
        if (!building && (!u.template.isUnit || this.isAirborne(u))) continue;
        const reach = this.radiusOf(crate) + this.radiusOf(u);
        if (dist2(u.x, u.y, crate.x, crate.y) > reach * reach) continue;
        if (u.template.kindOf.has('PROJECTILE') || u.template.kindOf.has('PARACHUTE')) continue;
        if (!this.collectCrate(crate, u)) continue;
        this.events.push({ t: 'crate', id: crate.id, by: u.id, x: crate.x, y: crate.y, z: crate.z, money: crate.template.crate?.kind === 'money' });
        this.kill(crate, 'REMOVED', true);
        break;
      }
    }
  }

  /** SalvageCrateCollide / MoneyCrateCollide::executeCrateBehavior. */
  private collectCrate(crate: GameObject, u: GameObject): boolean {
    const c = crate.template.crate!;
    const player = this.players[u.owner];
    if (!player) return false;
    if (c.kind === 'money') {
      const boost = c.boostUpgrade && player.upgrades.has(c.boostUpgrade) ? c.boost : 0;
      player.money += c.amount + boost;
      this.events.push({ t: 'cash', x: crate.x, y: crate.y, amount: c.amount + boost });
      return true;
    }
    if (!u.template.kindOf.has('SALVAGER')) return false;
    if (c.science && !player.sciences.has(c.science)) return false;
    const kinds = u.template.kindOf;
    if (kinds.has('ARMOR_SALVAGER') && !u.armorFlags.has('CRATE_UPGRADE_TWO')) {
      if (u.armorFlags.has('CRATE_UPGRADE_ONE')) {
        u.armorFlags.delete('CRATE_UPGRADE_ONE');
        u.armorFlags.add('CRATE_UPGRADE_TWO');
      } else {
        u.armorFlags.add('CRATE_UPGRADE_ONE');
      }
    } else if (kinds.has('WEAPON_SALVAGER') && !u.weaponFlags.has('CRATEUPGRADE_TWO') && this.rng.next() < c.weaponChance) {
      if (u.weaponFlags.has('CRATEUPGRADE_ONE')) {
        u.weaponFlags.delete('CRATEUPGRADE_ONE');
        u.weaponFlags.add('CRATEUPGRADE_TWO');
      } else {
        u.weaponFlags.add('CRATEUPGRADE_ONE');
      }
      u.clip = this.weaponsOf(u).primary?.clipSize ?? u.clip;
    } else if (u.template.trainable && u.level < 3 && this.rng.next() < c.levelChance) {
      // gainExpForLevel(1)
      u.level++;
      u.xp = Math.max(u.xp, u.template.experienceRequired[u.level] ?? u.xp);
      this.events.push({ t: 'promoted', id: u.id, level: u.level });
    } else {
      const money = c.minMoney === c.maxMoney ? c.minMoney : c.minMoney + Math.floor(this.rng.next() * (c.maxMoney - c.minMoney + 1));
      if (money > 0) {
        player.money += money;
        this.events.push({ t: 'cash', x: crate.x, y: crate.y, amount: money });
      }
    }
    return true;
  }

  /** RebuildHoleExposeDie: a live GLA player's building leaves a hole that rebuilds itself. */
  private openRebuildHole(o: GameObject, h: NonNullable<ThingTemplate['dies']['rebuildHole']>): void {
    const player = this.players[o.owner];
    const t = this.templates.thing(h.hole);
    if (!player || player.defeated || o.built < 1 || !t) return;
    const hole = this.spawn(t, o.owner, o.x, o.y, o.angle, 1);
    hole.maxHealth = h.maxHealth;
    hole.health = h.maxHealth;
    hole.rebuild = { template: o.template.name, worker: 0, wait: t.rebuildHoleBehavior?.respawnFrames ?? 0, site: 0 };
    // RebuildHoleExposeDie TransferAttackers: attackers of the building now attack the hole.
    for (const a of this.objects) {
      if (a.order.kind === 'attack' && a.order.target === o.id) a.order.target = hole.id;
    }
  }

  /**
   * RebuildHoleBehavior::update: after WorkerRespawnDelay a worker walks out and rebuilds the
   * building for free (the hole is masked meanwhile); a lost worker or site restarts the wait;
   * the hole regenerates and vanishes when the building is done.
   */
  private updateRebuildHole(hole: GameObject): void {
    const r = hole.rebuild!;
    const b = hole.template.rebuildHoleBehavior;
    if (!b) return;
    let worker = r.worker ? this.get(r.worker) : undefined;
    let site = r.site ? this.get(r.site) : undefined;
    const restart = (): void => {
      if (worker) this.kill(worker, 'REMOVED', true);
      worker = undefined;
      r.worker = 0;
      r.wait = b.respawnFrames;
      hole.masked = false;
    };
    if (r.worker && !worker) restart();
    if (r.site && !site) {
      restart();
      r.site = 0;
    }
    if (!worker && r.wait > 0 && --r.wait === 0) {
      const wt = this.templates.thing(b.worker);
      const bt = this.templates.thing(r.template);
      if (wt && bt) {
        worker = this.spawn(wt, hole.owner, hole.x, hole.y, hole.angle, 1);
        worker.unselectable = true;
        r.worker = worker.id;
        if (!site) {
          site = this.spawn(bt, hole.owner, hole.x, hole.y, hole.angle, 0);
          site.rebuilt = true;
          site.rebuildSite = true;
          r.site = site.id;
        }
        for (const a of this.objects) {
          if (a.order.kind === 'attack' && a.order.target === hole.id) a.order.target = site.id;
        }
        this.setOrder(worker, { kind: 'construct', target: site.id });
        hole.masked = true;
      }
    }
    if (hole.health < hole.maxHealth) this.heal(hole, (b.regen / SIM_HZ) * hole.maxHealth);
    if (site && site.built >= 1) {
      site.rebuildSite = false;
      if (worker) this.kill(worker, 'REMOVED', true);
      this.kill(hole, 'REMOVED', true);
    }
  }

  private removeDead(): void {
    let write = 0;
    for (let read = 0; read < this.objects.length; read++) {
      const o = this.objects[read]!;
      if (o.dead) {
        if (o.cells.length) {
          this.grid.occupy(o.cells, -1);
        }
        this.byId.delete(o.id);
      } else {
        this.objects[write++] = o;
      }
    }
    this.objects.length = write;
  }

  private checkVictory(): void {
    for (const p of this.players) {
      if (p.defeated) {
        continue;
      }
      const alive = this.objects.some((o) => o.owner === p.slot && !o.dead && o.template.countsForVictory);
      if (!alive) {
        p.defeated = true;
        this.events.push({ t: 'defeat', slot: p.slot });
      }
    }
    const remaining = this.players.filter((p) => !p.defeated);
    // Decided once everyone left standing is on one side (a lone player, or one team).
    if (this.winner === undefined && remaining.length > 0 && this.players.length > 1 && remaining.every((p) => this.allied(p.slot, remaining[0]!.slot))) {
      this.winner = remaining[0]!.slot;
    }
  }
}
