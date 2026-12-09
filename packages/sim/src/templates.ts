import { Rules, RuleBlock, parseCoord, parseNumber } from './rules.ts';

/** Original engine logic rate. Fast weapons require individual 30 Hz ticks. */
export const SIM_HZ = 30;
/** Engine-frame units advanced by one simulation tick. */
export const ENGINE_FRAMES_PER_TICK = 30 / SIM_HZ;
export const FRAME_SECONDS = 1 / SIM_HZ;

/** Milliseconds → whole simulation frames (at least 1 when positive). */
export function msToFrames(ms: number): number {
  return ms > 0 ? Math.max(1, Math.ceil((ms / 1000) * SIM_HZ)) : 0;
}

export interface WeaponTemplate {
  name: string;
  damage: number;
  radius: number;
  /** RadiusDamageAffects: relationship filters and SELF / NOT_SIMILAR / NOT_AIRBORNE. */
  radiusAffects: Set<string>;
  /** Outer splash ring: SecondaryDamage out to SecondaryDamageRadius. */
  /** ScatterRadius (+ ScatterRadiusVsInfantry vs infantry): shots land at a random point that far off. */
  scatterRadius: number;
  scatterVsInfantry: number;
  /** ScatterTarget pattern (× ScatterTargetScalar), each point used once per clip. */
  scatterTargets: Array<[number, number]>;
  scatterTargetScalar: number;
  /** AcceptableAimDelta (radians; the engine never aims tighter than ~2°). */
  aimDelta: number;
  /** PreAttackDelay before firing: every shot, once per clip, or once per target. */
  preAttackFrames: number;
  preAttackType: 'PER_SHOT' | 'PER_ATTACK' | 'PER_CLIP';
  /** RadiusDamageAffects includes SUICIDE: firing kills the shooter (its death weapon does the damage). */
  /** FireOCL (created where the weapon fires) and ProjectileDetonationOCL (where it lands). */
  fireOcl: string | undefined;
  detonationOcl: string | undefined;
  /** DieOnDetonate: a missile carrying it dies DETONATED when it goes off (else it hides and kills itself NORMAL). */
  dieOnDetonate: boolean;
  suicide: boolean;
  /** Suicide weapons that also hit others (car bomb): the blast is dealt at the shooter's position. */
  suicideBlast: boolean;
  secondaryDamage: number;
  secondaryRadius: number;
  range: number;
  minRange: number;
  damageType: string;
  damageStatus: string | undefined;
  /** Units per second; Infinity for instant-hit weapons. */
  speed: number;
  delayFrames: number;
  delayMaxFrames?: number;
  /** Initial suppression of weapon FX after the weapon is created. */
  suspendFxFrames?: number;
  clipSize: number;
  /** ShowsAmmoPips: the clip is shown as pips next to the health bar. */
  showsAmmoPips: boolean;
  clipReloadFrames: number;
  /** AutoReloadsClip: YES (reload in the field), NO, or RETURN_TO_BASE (jets rearm at the airfield). */
  autoReload: 'YES' | 'NO' | 'RETURN_TO_BASE';
  antiGround: boolean;
  antiMine: boolean;
  continueAttackRange: number;
  antiAir: boolean;
  antiAirInfantry?: boolean;
  antiParachute?: boolean;
  antiSmallMissile?: boolean;
  antiBallisticMissile?: boolean;
  antiProjectile?: boolean;
  projectile: string | undefined;
  fireFx: string | undefined;
  detonationFx: string | undefined;
  fireSound: string | undefined;
  deathType: string;
  recoil: number;
  /** WeaponBonus lines: condition (e.g. PLAYER_UPGRADE) → multipliers. */
  bonuses: Map<string, { damage: number; range: number; rate: number }>;
  /** ProjectileExhaust particle system trailing the projectile. */
  exhaust: string | undefined;
  /** RequestAssistRange: firing asks same-type AssistedTargeting allies in range to join in. */
  requestAssist: number;
  /** ShockWaveAmount/Radius/TaperOff: victims are thrown away from the blast and stunned. */
  shockWave: { amount: number; radius: number; taper: number } | undefined;
  /** ProjectileStreamName: a W3DProjectileStreamDraw ribbon through this weapon's projectiles. */
  streamName: string | undefined;
  /** AllowAttackGarrisonedBldgs: may target occupied garrisons even when it can't hurt the building. */
  allowGarrison: boolean;
  /** LaserName / LaserBoneName: a beam object drawn from this bone to the target on each shot. */
  laserName: string | undefined;
  laserBone: string | undefined;
  /** HistoricBonus: this many hits within Radius and Time (sim frames) fire HistoricBonusWeapon. */
  historic: { count: number; frames: number; radius: number; weapon: string } | undefined;
  /** Min/MaxTargetPitch (radians): barrels can't elevate/depress beyond these. */
  minPitch: number;
  maxPitch: number;
  /** ShotsPerBarrel: shots from one barrel before moving to the next. */
  shotsPerBarrel: number;
  /** LeechRangeWeapon: once it has fired at a target, range no longer limits the attack. */
  leech: boolean;
  /** VeterancyFireFX / VeterancyProjectileExhaust: per level (VETERAN, ELITE, HEROIC). */
  veterancyFireFx: Map<string, string>;
  veterancyExhaust: Map<string, string>;
  /** FiringTracker: ContinuousFireOne/Two shots step up to MEAN/FAST; Coast (sim frames) before spin-down. */
  continuousOne: number;
  continuousTwo: number;
  continuousCoast: number;
  /** AutoReloadWhenIdle (sim frames): refill a part-used clip after this long without firing. */
  reloadWhenIdle: number;
  /** FireSoundLoopTime (ms): the fire sound loops while shots keep coming within this. */
  fireSoundLoop: number;
  /** MinWeaponSpeed / ScaleWeaponSpeed: dumb projectiles scale speed with range (units/s). */
  minSpeed: number;
  scaleSpeed: boolean;
  /** ProjectileCollidesWith: what a projectile detonates on besides its intended victim. */
  collide: Set<string>;
}

export interface LocomotorTemplate {
  name: string;
  /** Units per second. */
  speed: number;
  /** Radians per second. */
  turnRate: number;
  air: boolean;
  /**
   * A non-AIR locomotor held PreferredHeight above the ground (ZAxisBehavior
   * SURFACE_RELATIVE_HEIGHT, e.g. the Spy Drone): Locomotor::handleBehaviorZ applies it whatever
   * the Surfaces.
   */
  hovers: boolean;
  preferredHeight: number;
  /** Aircraft motion (Locomotor.cpp), per second: MinSpeed, Acceleration, Braking, Lift. */
  minSpeed: number;
  acceleration: number;
  braking: number;
  lift: number;
  /** Appearance: WINGS (can't stop, orbits), HOVER (brakes to a halt), TREADS, WHEELS, ... */
  appearance: string;
  circlingRadius: number;
  /** Height above terrain from which the unit counts as an air target (INT_MAX = never). */
  airborneTargetingHeight: number;
  /** Wheeled vehicles slow to max(MinTurnSpeed, Speed/4) while turning (they can't pivot). */
  minTurnSpeed: number;
  canMoveBackwards?: boolean;
  /** Raw INI block (visual attitude parameters for the client). */
  block: RuleBlock;
}

/**
 * How a projectile object flies, in the engine's 30 Hz frames (distances per frame).
 * dumb: DumbProjectileBehavior, a Bezier arc over the highest terrain along the shot.
 * missile: MissileAIUpdate, a THRUST locomotor homing on its victim.
 */
export type ProjectileFlight =
  | {
      kind: 'dumb';
      firstHeight: number;
      secondHeight: number;
      firstIndent: number;
      secondIndent: number;
      lifespan: number;
      adjustPerFrame: number;
      /** DetonateCallsKill: a detonation kills it with DEATH_DETONATED (else it is just removed, no death FX). */
      detonateCallsKill: boolean;
    }
  | {
      kind: 'missile';
      follow: boolean;
      fuel: number;
      ignition: number;
      initialVelocity: number;
      noTurnDistance: number;
      diveDistance: number;
      lockDistance: number;
      useWeaponSpeed: boolean;
      detonateOnNoFuel: boolean;
      killSelfDelay: number;
      jamScatter?: number;
    };

/** JetAIUpdate: runway aircraft (and Comanche-style helicopters) that live at an airfield. */
export interface JetTemplate {
  needsRunway: boolean;
  keepsParkingSpace: boolean;
  takeoffPauseFrames: number;
  returnToBaseIdleFrames: number;
  /** Fraction of max health lost per second when out of ammo with no airfield. */
  outOfAmmoDamagePerSecond: number;
  parkingOffset: number;
  /** Lifts the drawable while taxiing (visual only). */
  minHeight: number;
  /** Attackers aim this far along the jet's facing while it attacks (and AttackersMissPersistTime after). */
  sneakyOffset: number;
  attackersMissFrames: number;
  /** AttackLocomotorType (e.g. SET_SUPERSONIC) used while attacking and AttackLocomotorPersistTime after. */
  attackLocomotor: LocomotorTemplate | undefined;
  attackLocomotorFrames: number;
}

/** ParkingPlaceBehavior: an airfield's parking spaces, runways and healing. */
export interface ParkingTemplate {
  rows: number;
  cols: number;
  approachHeight: number;
  hasRunways: boolean;
  parkInHangars: boolean;
  healPerSecond: number;
  /**
   * The airfield's ProductionUpdate hangar doors (one per parking space): NumDoorAnimations and
   * DoorOpeningTime / DoorWaitOpenTime / DoorCloseTime in engine (30 Hz) frames.
   */
  doors: number;
  doorOpenFrames: number;
  doorWaitFrames: number;
  doorCloseFrames: number;
}

export interface Geometry {
  box: boolean;
  /** Half-extent along local X (box) or radius (cylinder). */
  major: number;
  /** Half-extent along local Y (box). */
  minor: number;
  height: number;
}

export interface Prerequisite {
  /** Any one of these objects satisfies the requirement. */
  objects: string[];
  /** True if the requirement is a general's science (not available in the MVP). */
  science: boolean;
}

export interface WeaponSet {
  /** Conditions that must all be set on the object (empty = default set). */
  conditions: string[];
  primary: WeaponTemplate | undefined;
  secondary: WeaponTemplate | undefined;
  tertiary: WeaponTemplate | undefined;
  /** AutoChooseSources per slot: false when the slot is `NONE` (only used when locked, e.g. assists). */
  autoChoose: [boolean, boolean, boolean];
  /** PreferredAgainst KindOfs per slot: always chosen against these. */
  preferred: [string[], string[], string[]];
  /** ShareWeaponReloadTime: firing any slot reloads them all. */
  shareReload: boolean;
}

export interface ArmorSet {
  conditions: string[];
  armor: Map<string, number>;
}

/** A behaviour module activated by upgrades (`TriggeredBy = ...`). */
export interface UpgradeModule {
  moduleClass: string;
  triggers: string[];
  conflicts: string[];
  requiresAll: boolean;
  block: RuleBlock;
}

export interface UpgradeTemplate {
  name: string;
  /** PLAYER upgrades apply to everything the player owns; OBJECT upgrades to one object. */
  type: 'PLAYER' | 'OBJECT';
  buildFrames: number;
  buildCost: number;
  buttonImage: string | undefined;
  displayName: string | undefined;
}

export interface ContainerTemplate {
  /**
   * tunnel: GLA TunnelContain — one shared network per player (TunnelTracker).
   * heal: HealContain (barracks) — damaged infantry go in, heal, and walk out when full.
   */
  kind: 'transport' | 'garrison' | 'tunnel' | 'heal';
  slots: number;
  /** TransportContain exit spacing, in original 30 Hz engine frames. */
  exitDelay?: number;
  enterSound?: string;
  exitSound?: string;
  allowKinds: string[];
  forbidKinds: string[];
  passengersFire: boolean;
  /** Fraction of passengers' max health dealt to them when the container dies. */
  damageToPassengers: number;
  initialPayload: { template: string; count: number } | undefined;
  /** InternetHackContain (Internet Center): hackers inside hack for cash, faster. */
  internetHack: boolean;
  /** GarrisonContain ImmuneToClearBuildingAttacks: flame/flashbang clears don't reach inside. */
  immuneToClear: boolean;
  /** TunnelContain / HealContain TimeForFullHeal (engine frames). */
  framesForFullHeal: number;
  /** OverlordContain: carries one PORTABLE_STRUCTURE rider whose own container takes the passengers. */
  overlord: boolean;
  /**
   * RiderChangeContain (Combat Bike): the rider's type sets model/weapon flags and the command
   * set; a new rider swaps the old one out; a bike left empty scuttles after ScuttleDelay.
   */
  riders?: Array<{ template: string; modelFlag: string; weaponFlag: string; commandSet: string }>;
  /** OpenContain HealthRegen%PerSec: passengers heal this fraction of max health per second. */
  regenPerSec?: number;
  scuttleFrames?: number;
  scuttleState?: string;
}

/** HackInternetAIUpdate: unpack, then earn cash (by veterancy) every CashUpdateDelay. */
export interface HackInternetTemplate {
  unpackFrames: number;
  variation: number;
  delayFrames: number;
  fastDelayFrames: number;
  /** Cash per update at regular / veteran / elite / heroic. */
  amounts: number[];
  xpPerUpdate: number;
}

export interface AutoHealTemplate {
  amount: number;
  delayFrames: number;
  startsActive: boolean;
  /** 0 = heal self; otherwise heal own objects within this radius. */
  radius: number;
  kindOf: string[];
  singleBurst: boolean;
  /** StartHealingDelay: no healing until this long after the last damage. */
  startDelayFrames: number;
}

/** GenerateMinefieldBehavior: mines laid around the object when triggered (or on death). */
export interface MinefieldGenTemplate {
  mine: string;
  upgradedMine: string | undefined;
  onDeath: boolean;
  borderOnly: boolean;
  smartBorder: boolean;
  smartBorderSkipInterior: boolean;
  alwaysCircular: boolean;
  upgradable: boolean;
  distance: number;
  density: number;
  jitter: number;
  skipUnderStructure: number;
}

/** MinefieldBehavior: one mine object holding NumVirtualMines charges. Frames are engine frames. */
export interface MinefieldTemplate {
  weapon: string | undefined;
  detonatedBy: { allies: boolean; enemies: boolean; neutral: boolean };
  virtualMines: number;
  regenerates: boolean;
  stopsRegenAfterCreatorDies: boolean;
  workersDetonate: boolean;
  creatorDeathCheckFrames: number;
  repeatDetonateMoveThresh: number;
  drainPerSecond: number;
}

export interface SpecialPowerTemplate {
  name: string;
  reloadFrames: number;
  requiredScience: string | undefined;
  /** Shared across all of the player's sources (general's powers). */
  shared: boolean;
  shortcut: boolean;
  publicTimer: boolean;
  radiusCursor: number;
  viewRange?: number;
  viewFrames?: number;
}

/** A behaviour module that executes a special power (`SpecialPowerTemplate = X`). */
export interface PowerModule {
  power: string;
  moduleClass: string;
  block: RuleBlock;
}

/** `ALL -X`, `NONE +X` or a bare list of names (DeathTypes, VeterancyLevels). */
export interface NameSet {
  all: boolean;
  plus: Set<string>;
  minus: Set<string>;
}

/** Weapon::dealDamageInternal WEAPON_KILLS_SELF: whether firing it in range puts the shooter in its own blast. */
function killsSelf(b: RuleBlock): boolean {
  if (!/\bSUICIDE\b/i.test(b.get('RadiusDamageAffects') ?? '')) return false;
  const radius = Math.max(b.num('PrimaryDamageRadius', 0), b.num('SecondaryDamageRadius', 0));
  return radius <= 0 || b.num('AttackRange', 0) <= radius;
}

/** PRIMARY / SECONDARY / TERTIARY → 0 / 1 / 2. */
export function slotIndex(v: string | undefined): number {
  const s = (v ?? '').trim().toUpperCase();
  return s === 'SECONDARY' ? 1 : s === 'TERTIARY' ? 2 : 0;
}

export function parseNameSet(v: string | undefined): NameSet {
  const tokens = (v ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean);
  const set: NameSet = { all: tokens.length === 0, plus: new Set(), minus: new Set() };
  for (const t of tokens) {
    if (t === 'ALL') set.all = true;
    else if (t === 'NONE') set.all = false;
    else if (t.startsWith('-')) set.minus.add(t.slice(1));
    else set.plus.add(t.startsWith('+') ? t.slice(1) : t);
  }
  return set;
}

export function inNameSet(set: NameSet, name: string): boolean {
  return set.all ? !set.minus.has(name) : set.plus.has(name);
}

/** DieMuxData: which deaths a die module (or slow death) applies to. */
export interface DieMux {
  deathTypes: NameSet;
  veterancy: NameSet;
  exempt: string[];
  required: string[];
}

function dieMux(m: RuleBlock): DieMux {
  const list = (v: string | undefined): string[] => (v ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean);
  return { deathTypes: parseNameSet(m.get('DeathTypes')), veterancy: parseNameSet(m.get('VeterancyLevels')), exempt: list(m.get('ExemptStatus')), required: list(m.get('RequiredStatus')) };
}

/** SlowDeathBehavior (durations in ms, rates per engine frame). */
export const SLOW_DEATH_CLASSES = ['SlowDeathBehavior', 'HelicopterSlowDeathBehavior', 'JetSlowDeathBehavior', 'BattleBusSlowDeathBehavior', 'NeutronMissileSlowDeathBehavior'];

export interface SlowDeathTemplate {
  /** Module class (the subclasses carry their own crash choreography, drawn by the client). */
  cls: string;
  /** The raw module (subclass fields: OCLEjectPilot, blade delays, jet crash FX...). */
  block: RuleBlock;
  mux: DieMux;
  probability: number;
  overkillBonus: number;
  sinkDelay: number;
  sinkVariance: number;
  sinkRate: number;
  destructionDelay: number;
  destructionVariance: number;
  /** Per phase (INITIAL, MIDPOINT, FINAL): one entry is picked at random. */
  fx: Record<string, string[]>;
  ocl: Record<string, string[]>;
  weapons: Record<string, string[]>;
  fling: { force: number; variance: number; pitch: number; pitchVariance: number } | undefined;
}

/** Death modules with logic effects (the client plays FXListDie and debris itself). */
export interface DieTemplates {
  createObject: Array<{ mux: DieMux; ocl: string; transferHealth: boolean }>;
  ejectPilot: Array<{ mux: DieMux; air: string | undefined; ground: string | undefined }>;
  crates: Array<{ mux: DieMux; crates: string[] }>;
  rebuildHole: { mux: DieMux; hole: string; maxHealth: number } | undefined;
}

/**
 * Whether an object created by a death OCL has game logic (units, structures, damage fields);
 * hulks, debris and pure effects are client-side presentation.
 */
export function isLogicSpawn(t: ThingTemplate): boolean {
  if (t.kindOf.has('HULK')) return false;
  return (
    t.isUnit ||
    t.isStructure ||
    t.kindOf.has('PORTABLE_STRUCTURE') ||
    t.container !== undefined ||
    t.block.modules('FireWeaponUpdate').length > 0 ||
    t.crate !== undefined
  );
}

/** A weapon fired where the object dies (FireWeaponWhenDeadBehavior). */
export interface DeathWeapon {
  weapon: WeaponTemplate;
  /** DeathTypes filter: `ALL -X` or `NONE +X`. */
  deathTypes: { all: boolean; plus: Set<string>; minus: Set<string> };
  startsActive: boolean;
  triggeredBy: string[];
  conflictsWith: string[];
}

/** SpecialAbilityUpdate: a unit ability (capture, TNT, hacks, charges) run as approach → unpack → prepare → trigger → pack. */
export interface AbilityTemplate {
  power: string;
  /** SpecialPower Enum, e.g. SPECIAL_INFANTRY_CAPTURE_BUILDING. */
  kind: string;
  startRange: number;
  unpackFrames: number;
  prepFrames: number;
  /** Repeats the effect every N frames while staying on target (hacker); 0 = one-shot. */
  persistentPrepFrames: number;
  packFrames: number;
  effectFrames: number;
  effectValue: number;
  specialObject: string | undefined;
  maxSpecialObjects: number;
  fleeRange: number;
  /** UnpauseSpecialPowerUpgrade: ability locked until this upgrade is owned. */
  unpauseUpgrade: string | undefined;
}

export interface ScienceTemplate {
  name: string;
  prerequisites: string[];
  cost: number;
  displayName: string | undefined;
  description: string | undefined;
}

export interface RankTemplate {
  level: number;
  skillPointsNeeded: number;
  purchasePoints: number;
  sciencesGranted: string[];
}

export interface GathererTemplate {
  maxBoxes: number;
  dockFrames: number;
  centerFrames: number;
  scanDistance: number;
}

export interface ThingTemplate {
  name: string;
  side: string;
  kindOf: Set<string>;
  buildCost: number;
  buildFrames: number;
  maxHealth: number;
  subdual: { cap: number; healFrames: number; healAmount: number } | undefined;
  immortal: boolean;
  highlander: boolean;
  treeTopple?: { velocity: number; acceleration: number; bounce: number; kill: boolean; stump?: string; fx?: string; bounceFx?: string };
  collideWeapon?: { weapon: WeaponTemplate; requiresFlame: boolean };
  armor: Map<string, number>;
  primary: WeaponTemplate | undefined;
  secondary: WeaponTemplate | undefined;
  locomotor: LocomotorTemplate | undefined;
  /** SET_TAXIING: ground locomotor for jets/helicopters parked at an airfield. */
  taxiLocomotor: LocomotorTemplate | undefined;
  jet: JetTemplate | undefined;
  parking: ParkingTemplate | undefined;
  /** SET_NORMAL_UPGRADED locomotor (LocomotorSetUpgrade), if any. */
  upgradedLocomotor: LocomotorTemplate | undefined;
  weaponSets: WeaponSet[];
  armorSets: ArmorSet[];
  upgradeModules: UpgradeModule[];
  /** Extra energy once a PowerPlantUpgrade is active. */
  energyBonus: number;
  geometry: Geometry;
  energy: number;
  commandSet: string | undefined;
  prerequisites: Prerequisite[];
  visionRange: number;
  isStructure: boolean;
  isUnit: boolean;
  isDozer: boolean;
  gatherer: GathererTemplate | undefined;
  /** ChinookAIUpdate passenger flight and rappel parameters. */
  chinook: { ropes: number; delayMin: number; delayMax: number; rappelSpeed: number; minDropHeight: number } | undefined;
  supplyBoxes: number;
  /** SupplyWarehouseDockUpdate DeleteWhenEmpty: the pile vanishes with its last box. */
  deleteWhenEmpty: boolean;
  isSupplyCenter: boolean;
  canProduce: boolean;
  /** SpawnBehavior: slaves made (and, unless OneShot, replaced) by this object. Frames are engine frames. */
  spawn:
    | {
        templates: string[];
        count: number;
        replaceFrames: number;
        oneShot: boolean;
        /** SpawnedRequireSpawner: slaves die with (or are deleted with) the spawner. */
        requireSpawner: boolean;
        /** SlavesHaveFreeWill = No: the spawner's attack/stop orders go to the slaves. */
        freeWill: boolean;
        /** SpawnPointProductionExitUpdate: slaves stand HELD on the SpawnPointNN bones. */
        spawnPoints: boolean;
        /** InitialBurst: this many of the first spawns leave through the producer's door. */
        initialBurst: number;
        /** ExitByBudding: later spawns appear on the slave closest to the spawner. */
        exitByBudding: boolean;
        /** AggregateHealth: the spawner's health is its slaves' (it is masked, and gone with the last one). */
        aggregateHealth: boolean;
      }
    | undefined;
  /** QueueProductionExitUpdate: ExitDelay between exits (engine frames), after InitialBurst free ones. */
  exitQueue: { delayFrames: number; burst: number } | undefined;
  /** MobMemberSlavedUpdate: keeps up with its mob nexus (radii in units, bail time in updates). */
  mobMember: { mustCatchUp: number; noNeedToCatchUp: number; squirrelliness: number; crisisBail: number } | undefined;
  /** DynamicShroudClearingRangeUpdate (engine frames): vision grows, holds, then shrinks to FinalVision. */
  dynamicShroud:
    | { changeInterval: number; growInterval: number; shrinkDelay: number; shrinkTime: number; growDelay: number; growTime: number; finalVision: number; native: number }
    | undefined;
  /** VeterancyCrateCollide with IsPilot (USA pilot): boarding an own vehicle hands it the pilot's rank. */
  pilotVet: { kinds: string[]; notKinds: string[] } | undefined;
  /** WeaponBonusUpdate (Frenzy markers): every BonusDelay, allies in BonusRange get a temporary weapon bonus. Frames are engine frames. */
  weaponBonusPulse: { required: string[]; forbidden: string[]; durationFrames: number; delayFrames: number; range: number; condition: string } | undefined;
  /** StructureToppleUpdate (logic part): delay range (engine frames), integrity/decay and the crushing weapon. */
  topple: { minDelay: number; maxDelay: number; integrity: number; decay: number; crushWeapon: string | undefined } | undefined;
  /**
   * FireWeaponWhenDamagedBehavior (StartsActive ones): Reaction* weapons fire when a hit of at
   * least DamageAmount lands, Continuous* ones keep firing, per damage state
   * (0 pristine, 1 damaged, 2 really damaged, 3 rubble).
   */
  fireWhenDamaged: { reaction: Array<string | undefined>; continuous: Array<string | undefined>; types: NameSet; amount: number } | undefined;
  /** WanderAIUpdate (burning infantry, fire walls): whenever idle, walk off somewhere close by. */
  wander: boolean;
  /** TechBuildingBehavior: CAPTURED while a player owns it, pulsing PulseFX every PulseFXRate (engine frames). */
  techBuilding: { pulseFx: string | undefined; pulseFrames: number } | undefined;
  /** RadarUpdate RadarExtendTime (engine frames): the dish animates out after a RadarUpgrade. */
  radarExtendFrames: number | undefined;
  /** SET_WANDER / SET_PANIC locomotors (mob members dawdle or sprint to keep up). */
  wanderLocomotor: LocomotorTemplate | undefined;
  panicLocomotor: LocomotorTemplate | undefined;
  /** HiveStructureBody: damage types passed to the slave nearest the shooter, and swallowed without one. */
  hive: { propagate: NameSet; swallow: NameSet } | undefined;
  exitCreate: { x: number; y: number };
  exitRally: { x: number; y: number };
  hasTurret: boolean;
  turretTurnRate: number;
  turretElevation: { enabled: boolean; rate: number; natural: number; fire: number; minimum: number; ground: number };
  /** TurretAI idle behaviour: RecenterTime hold, and optional idle scanning (angles in radians). */
  turretIdle: { recenterFrames: number; scan: { minAngle: number; maxAngle: number; minFrames: number; maxFrames: number } | undefined };
  autoAcquire: boolean;
  autoAcquireStealthed?: boolean;
  autoAttackBuildings?: boolean;
  countsForVictory: boolean;
  container: ContainerTemplate | undefined;
  hackInternet: HackInternetTemplate | undefined;
  /** ConvertToHijackedVehicleCrateCollide (+ HijackerUpdate): steal enemy vehicles, riding hidden inside. */
  hijacker: { requiredKinds: string[]; forbiddenKinds: string[]; parachute: string | undefined } | undefined;
  /** Sabotage*CrateCollide modules (Saboteur): walk into an enemy building to sabotage it. Frames are sim frames. */
  sabotage: Array<{ cls: string; frames: number; cash: number }>;
  /** ConvertToCarBombCrateCollide: this unit (Terrorist) can turn civilian cars into car bombs. */
  carBomber: { fx: string | undefined } | undefined;
  /** Slots this object takes inside a transport. */
  transportSlots: number;
  /** Dozer/worker repair rate as a fraction of max health per second. */
  repairRate: number;
  /** BaseRegenerateUpdate: slow self-repair when undamaged for a while. */
  baseRegen: boolean;
  autoHeal: AutoHealTemplate | undefined;
  minefieldGen: MinefieldGenTemplate[];
  minefield: MinefieldTemplate | undefined;
  /** DemoTrapUpdate: weapon slots pick the fuse (detonate now / proximity / manual). */
  demoTrap:
    | { detonationSlot: number; proximitySlot: number; manualSlot: number; defaultProximity: boolean; range: number; ignoreKinds: string[]; friendlyDetonation: boolean; scanFrames: number }
    | undefined;
  /** XP a killer gains, per this object's veterancy level (REGULAR..HEROIC). */
  experienceValue: number[];
  /** XP needed to reach each level (REGULAR..HEROIC). */
  experienceRequired: number[];
  trainable: boolean;
  /** LockWeaponCreate: the slot locked (LOCKED_PERMANENTLY) at creation; SWITCH_WEAPON buttons move it. */
  lockWeapon: number | undefined;
  /** GrantUpgradeCreate: player upgrades granted once built (radar). */
  grantUpgrades: string[];
  /** ReplaceObjectUpgrade: upgrade → object that replaces this one (fake buildings becoming real). */
  replaceUpgrades: Array<{ trigger: string; object: string }>;
  /** VeterancyGainCreate: made at least at `level` (1 veteran .. 3 heroic) when the owner has `science` (or always). */
  veterancyGain: Array<{ level: number; science: string | undefined }>;
  /** LifetimeUpdate / DeletionUpdate lifetime range in frames. */
  lifetime: [number, number] | undefined;
  /** FireWeaponWhenDeadBehavior weapon (only honoured when StartsActive). */
  /** FireWeaponWhenDeadBehavior modules (and sticky bombs' FINAL SlowDeath weapon). */
  deathWeapons: DeathWeapon[];
  /** FireWeaponUpdate: fires this weapon at its own location periodically. */
  periodicWeapons: Array<{ weapon: WeaponTemplate; initialDelayFrames: number; exclusiveDelayFrames: number }>;
  /** FirestormDynamicGeometryInfoUpdate: a fire ring that grows (and shrinks) and burns what's inside. */
  firestorm:
    | { delayFrames: number; transitionFrames: number; initialRadius: number; finalRadius: number; reverse: boolean; damageEveryFrames: number; damage: number }
    | undefined;
  /** HeightDieUpdate: dropped bombs die when they reach the ground. */
  heightDie: boolean;
  /** Dropped bombs (HeightDieUpdate + PhysicsBehavior): TargetHeight, per-frame AerodynamicFriction, SmartBomb CourseCorrectionScalar. */
  dropBomb: { targetHeight: number; aero: number; correction: number | undefined } | undefined;
  /** CreateObjectDie creation lists. */
  deathOcls: string[];
  powerModules: PowerModule[];
  abilities: AbilityTemplate[];
  /** StickyBombUpdate: attaches to its target and goes off with its SlowDeath weapon. */
  stickyBomb: boolean;
  /** Booby traps: StickyBombUpdate GeometryBasedDamageWeapon/FX, sized by the trapped object. */
  geometryDamage: { weapon: WeaponTemplate; fx: string | undefined } | undefined;
  /** DumbProjectileBehavior or MissileAIUpdate of a projectile object. */
  flight: ProjectileFlight | undefined;
  /** FlammableUpdate (+ FireSpreadUpdate): flame damage past a limit sets it aflame. Engine (30 Hz) frames. */
  flammable:
    | {
        limit: number;
        expiration: number;
        aflame: number;
        burnedDelay: number;
        damageDelay: number;
        damageAmount: number;
        spread: { min: number; max: number; range: number } | undefined;
      }
    | undefined;
  /** PoisonedBehavior: POISON damage repeats every interval for the duration (engine frames). */
  poisoned: { interval: number; duration: number } | undefined;
  /** CountermeasuresBehavior (engine frames): flare volleys that decoy incoming small missiles. */
  countermeasures:
    | {
        upgrade: string;
        flare: string;
        volleySize: number;
        arc: number;
        velocityFactor: number;
        volleyDelay: number;
        volleys: number;
        reload: number;
        evasion: number;
        reaction: number;
        decoyDelay: number;
      }
    | undefined;
  /** PhysicsBehavior shock response: Mass, ShockResistance and the random tumble rates. */
  physics: { mass: number; shockResistance: number; shockYaw: number; shockPitch: number; shockRoll: number } | undefined;
  /**
   * RailroadBehavior (RailroadBehaviorModuleData): train cars. A locomotive reads the waypoint
   * track and makes (or hitches) its carriages. Speeds are track units per engine frame; the
   * station wait is in engine frames.
   */
  railroad:
    | {
        isLocomotive: boolean;
        pathPrefix: string;
        carriages: string[];
        runningGarrisonSpeedMax: number;
        killSpeedMin: number;
        speedMax: number;
        acceleration: number;
        braking: number;
        friction: number;
        waitAtStationFrames: number;
        runningSound: string | undefined;
        clicketyClackSound: string | undefined;
        whistleSound: string | undefined;
        bigMetalSound: string | undefined;
        smallMetalSound: string | undefined;
        meatySound: string | undefined;
        crashFx: string | undefined;
      }
    | undefined;
  /** SlowDeathBehavior modules, in module order. */
  slowDeaths: SlowDeathTemplate[];
  /** EMPUpdate (EMP pulse / MOAB spheroids): at StartFadeTime disable vehicles & structures, down aircraft. Sim frames. */
  emp: { lifeFrames: number; fadeFrames: number; disabledFrames: number; radius: number; spareOwnBuildings: boolean; spareAllies: boolean; requiredKinds: string[]; forbiddenKinds: string[] } | undefined;
  /** ParachuteContain: fall this far before the canopy opens. */
  parachuteOpenDist: number | undefined;
  /** FactoryExitWidth / FactoryExtraBibWidth: placement space kept clear for exits and around the footprint. */
  factoryExitWidth: number;
  factoryExtraBibWidth: number;
  /** PlacementViewAngle (radians): the angle a building floats at under the cursor when placing. */
  placementViewAngle: number;
  /** NeutronMissileUpdate + HeightDieUpdate (the nuke's flight); distances in units, times engine frames. */
  /** NeutronBlastBehavior: kills infantry and crews without destroying vehicle hulls. */
  neutronBlast: { radius: number; air: boolean; allies: boolean } | undefined;
  neutron:
    | {
        initialDist: number; maxTurn: number; damping: number; speed: number; targetAbove: number;
        specialAccel: number; specialFrames: number; specialHeight: number; launchFx: string | undefined; ignitionFx: string | undefined;
        dieHeight: number; dieDelay: number;
      }
    | undefined;
  /** NeutronMissileSlowDeathBehavior: FXList at ground zero, then the staged blasts (engine-frame delays). */
  nukeBlast:
    | { fx: string | undefined; destructionFrames: number; midpointOcl: string | undefined; blasts: Array<{ delay: number; scorchDelay: number; inner: number; outer: number; max: number; min: number }> }
    | undefined;
  /** MissileLauncherBuildingUpdate (nuke silo doors), engine frames. */
  missileLauncher: { power: string; openFrames: number; waitFrames: number; closeFrames: number; fx: Record<string, string | undefined> } | undefined;
  /** SpectreGunshipUpdate (all times engine frames). */
  spectre:
    | { gattling: string; howitzer: string | undefined; orbitFrames: number; howitzerRate: number; followLag: number; attackRadius: number; reticle: number; orbitRadius: number; slope: number; strafe: number; randomOffset: number }
    | undefined;
  /** SpectreGunshipDeploymentUpdate (Command Center): the power that calls in the gunship. */
  spectreDeploy: { power: string; gunship: string; createLoc: string } | undefined;
  /** BunkerBusterBehavior (Stealth Fighter missile): with the upgrade, busting a garrison/tunnel throws everyone out hurt. */
  bunkerBuster: { upgrade: string | undefined; fx: string | undefined; shockwave: string | undefined; occupantWeapon: string | undefined } | undefined;
  /** GrantStealthBehavior (GPS Scrambler marker): a ring growing RadiusGrowRate per engine frame grants stealth. */
  grantStealth: { start: number; final: number; rate: number; kinds: string[] } | undefined;
  /** LeafletDropBehavior: after Delay, keeps disabling enemy infantry/vehicles in AffectRadius (and once more on death). */
  leaflet: { delayFrames: number; disabledFrames: number; radius: number } | undefined;
  /** CleanupHazardUpdate (Ambulance): scan for CLEANUP_HAZARD objects and shoot them with WeaponSlot. Sim frames. */
  cleanupHazard: { slot: number; scanFrames: number; scanRange: number } | undefined;
  /** CleanupAreaPower: the ability's power, and how far from the target point it may roam while cleaning. */
  cleanupArea: { power: string; maxMove: number } | undefined;
  /** OCLUpdate (Supply Drop Zone): an OCL every MinDelay..MaxDelay (sim frames), from the nearest map edge. */
  oclUpdate: { ocl: string; minFrames: number; maxFrames: number; atEdge: boolean } | undefined;
  /** AssaultTransportAIUpdate (Troop Crawler): passengers below this health ratio come back in to heal. */
  assaultTransport: { healRatio: number } | undefined;
  /** DeployStyleAIUpdate (Nuke Cannon, Sentry Drone): unpack before firing, pack before moving. Sim frames. */
  deploy: { unpackFrames: number; packFrames: number; turretsOnlyDeployed: boolean; centerBeforePacking: boolean } | undefined;
  /** FireOCLAfterWeaponCooldownUpdate: a burst of MinShots on WeaponSlot leaves an OCL (toxin puddle) lasting by the burst. */
  fireOclAfterCooldown: Array<{ slot: number; ocl: string; minShots: number; lifetimePerSecond: number; maxFrames: number; triggers: string[]; conflicts: string[] }>;
  /** AutoDepositUpdate (Black Market, oil derrick): cash every DepositTiming (sim frames). */
  autoDeposit: { frames: number; amount: number; captureBonus: number; actualMoney: boolean; boosts: Array<{ upgrade: string; amount: number }> } | undefined;
  /** UndeadBody SecondLifeMaxHealth: the first lethal hit starts a second life instead (Battle Bus). */
  undeadMaxHealth: number | undefined;
  dies: DieTemplates;
  /** RebuildHoleBehavior (on GLA holes): worker respawn (sim frames) and regen (fraction/s). */
  rebuildHoleBehavior: { worker: string; respawnFrames: number; regen: number } | undefined;
  /** Crate pickup (…CrateCollide) of a crate object. */
  crate:
    | { kind: 'salvage'; science: string | undefined; weaponChance: number; levelChance: number; minMoney: number; maxMoney: number }
    | { kind: 'money'; amount: number; boostUpgrade: string | undefined; boost: number; buildingPickup: boolean }
    | undefined;
  /** HordeUpdate: enough like allies close by grant the HORDE weapon bonus (sim frames). */
  horde:
    | { updateFrames: number; kindOf: string[]; count: number; radius: number; rubOff: number; alliesOnly: boolean; exactMatch: boolean; allowedNationalism: boolean }
    | undefined;
  /** PropagandaTowerBehavior (speaker towers): ENTHUSIASTIC/SUBLIMINAL and healing nearby allies. */
  propaganda:
    | { radius: number; scanFrames: number; heal: number; upgradedHeal: number; upgrade: string | undefined; pulseFx: string | undefined; upgradedPulseFx: string | undefined; affectsSelf: boolean }
    | undefined;
  /** OverchargeBehavior (China power plant): toggled power bonus that drains health. */
  overcharge: { drainPerSecond: number; minHealth: number } | undefined;
  /** BattlePlanUpdate (USA strategy center); frames are sim frames. */
  battlePlan:
    | {
        power: string;
        animFrames: [number, number, number];
        idleFrames: number;
        validKinds: string[];
        invalidKinds: string[];
        paralyzeFrames: number;
        armorScalar: number;
        sightScalar: number;
        centerSightScalar: number;
        centerDetects: boolean;
        centerHealthScalar: number;
      }
    | undefined;
  /** StealthDetectorUpdate InitiallyDisabled (strategy center until Search & Destroy). */
  detectorInitiallyDisabled: boolean;
  /** RepairDockUpdate (war factory, arms dealer): engine frames to repair a docker from its damage at dock time. */
  repairDock: { framesForFullHeal: number } | undefined;
  /** SlavedUpdate (drones, ranged from their master); frames are engine frames. */
  slaved:
    | {
        guardMax: number;
        guardWander: number;
        attackRange: number;
        attackWander: number;
        scoutRange: number;
        scoutWander: number;
        repairMinAlt: number;
        repairMaxAlt: number;
        repairRate: number;
        repairBelow: number;
        readyMin: number;
        readyMax: number;
        weldMin: number;
        weldMax: number;
        spottingDist: number;
      }
    | undefined;
  /** UpgradeDie: upgrades removed from the producer (drone lost → can be rebought). */
  upgradeDies: string[];
  /** SpyVisionUpdate modules: share enemies' sight (SpyOnKindof, else all) while active. Sim frames. */
  spyVision: Array<{ kinds: string[]; needsUpgrade: boolean; trigger: string | undefined; selfPowered: boolean; duration: number; interval: number }>;
  /** SpyVisionSpecialPower (CIA intelligence): activates the SpyVisionUpdate. */
  spyPower: { power: string; base: number; bonus: number; max: number } | undefined;
  /** AssistedTargetingUpdate (Patriot): assisting clip size and weapon slot, feedback lasers. */
  assist: { clip: number; slot: number; laserFrom: string | undefined; laserTo: string | undefined } | undefined;
  /** CrusherLevel / CrushableLevel (255 = uncrushable); SquishCollide infantry die under crushers. */
  crusherLevel: number;
  crushableLevel: number;
  squishable: boolean;
  /** GarrisonHitKill* (Dumb/MissileAI): hitting an occupied garrison kills up to `count` inside. */
  garrisonHitKill: { required: string[]; forbidden: string[]; count: number; fx: string | undefined } | undefined;
  /** Body InitialHealth (projectiles can be shot down). */
  initialHealth: number;
  /** PointDefenseLaserUpdate: shoots incoming missiles (then infantry) with its own weapon. */
  pointDefense:
    | { weapon: WeaponTemplate; primary: string[]; secondary: string[]; scanFrames: number; scanRange: number; velocityFactor: number }
    | undefined;
  /** StealthUpdate: becomes invisible to enemies unless a forbidden condition applies. */
  stealth: { delayFrames: number; forbidden: Set<string>; innate: boolean; rider: boolean; moveThreshold: number; opacityMin: number; opacityMax: number; pulseFrames: number; disguise: { revealDistance: number } | undefined } | undefined;
  /** Every StealthDetectorUpdate, including mine-only detectors and contained scouts. */
  detectors: Array<{ range: number; rate: number; required: string[]; forbidden: string[]; garrisoned: boolean; contained: boolean }>;
  /** Raw INI block for anything the sim does not model yet (and for the client). */
  block: RuleBlock;
}

export type ButtonKind = 'build' | 'construct' | 'upgrade' | 'power' | 'other';

export interface CommandButtonInfo {
  name: string;
  /** Position in the command set (1..14: odd = top row, even = bottom row of the 2×7 grid). */
  slot: number;
  kind: ButtonKind;
  /** Raw INI command (STOP, ATTACK_MOVE, SELL, ...). */
  command: string;
  object: string | undefined;
  /** Upgrade name for PLAYER_UPGRADE / OBJECT_UPGRADE buttons. */
  upgrade: string | undefined;
  /** Special power for SPECIAL_POWER buttons, and whether it needs a target position/object. */
  power: string | undefined;
  targeting: 'none' | 'position' | 'object';
  /** OPTION_ONE/TWO/THREE (battle plans): 1..3, else 0. */
  option: number;
  /** WeaponSlot for FIRE_WEAPON / SWITCH_WEAPON: 0 primary, 1 secondary, 2 tertiary. */
  weaponSlot: number;
  image: string | undefined;
  label: string | undefined;
  /** CSF label of the long tooltip text. */
  description: string | undefined;
  /** Mouse.ini cursor while targeting this command, and when the target is invalid. */
  cursor: string | undefined;
  invalidCursor: string | undefined;
  radiusCursorType: string | undefined;
}

/** Compiles INI objects/weapons/locomotors into flat templates on demand (cached). */
export class TemplateStore {
  readonly rules: Rules;
  private readonly things = new Map<string, ThingTemplate | null>();
  private readonly weapons = new Map<string, WeaponTemplate | undefined>();
  private readonly upgrades = new Map<string, UpgradeTemplate | undefined>();
  private readonly sciences = new Map<string, ScienceTemplate | undefined>();
  private readonly powers = new Map<string, SpecialPowerTemplate | undefined>();
  private rankTable: RankTemplate[] | undefined;
  private globalBonuses: Map<string, { damage: number; range: number; rate: number }> | undefined;

  /** Baked pristine bone positions (object space) for dock/airfield logic, keyed by object name. */
  private readonly boneTable: Record<string, Record<string, [number, number, number]>>;

  constructor(rules: Rules, bones: Record<string, Record<string, [number, number, number]>> = {}) {
    this.rules = rules;
    this.boneTable = bones;
  }

  /** Object-space position of a logic bone (lowercase name), if the object's model has it. */
  bone(object: string, name: string): [number, number, number] | undefined {
    return this.boneTable[object]?.[name.toLowerCase()];
  }

  thing(name: string): ThingTemplate | undefined {
    let t = this.things.get(name);
    if (t === undefined) {
      const block = this.rules.get('Object', name);
      t = block ? this.compileThing(name, block) : null;
      this.things.set(name, t);
    }
    return t ?? undefined;
  }

  weapon(name: string | undefined): WeaponTemplate | undefined {
    if (!name || /^none$/i.test(name)) {
      return undefined;
    }
    if (!this.weapons.has(name)) {
      const b = this.rules.get('Weapon', name);
      const w = b ? compileWeapon(name, b) : undefined;
      this.weapons.set(name, w);
    }
    return this.weapons.get(name);
  }

  upgrade(name: string | undefined): UpgradeTemplate | undefined {
    if (!name) {
      return undefined;
    }
    if (!this.upgrades.has(name)) {
      const b = this.rules.get('Upgrade', name);
      this.upgrades.set(
        name,
        b
          ? {
              name,
              type: /object/i.test(b.get('Type') ?? '') ? 'OBJECT' : 'PLAYER',
              buildFrames: Math.max(1, Math.round(b.num('BuildTime', 1) * SIM_HZ)),
              buildCost: b.num('BuildCost'),
              buttonImage: b.get('ButtonImage'),
              displayName: b.get('DisplayName'),
            }
          : undefined,
      );
    }
    return this.upgrades.get(name);
  }

  science(name: string | undefined): ScienceTemplate | undefined {
    if (!name) {
      return undefined;
    }
    if (!this.sciences.has(name)) {
      const b = this.rules.get('Science', name);
      this.sciences.set(
        name,
        b
          ? {
              name,
              prerequisites: (b.get('PrerequisiteSciences') ?? '').trim().split(/\s+/).filter((x) => x && !/^none$/i.test(x)),
              cost: b.num('SciencePurchasePointCost', 1),
              displayName: b.get('DisplayName'),
              description: b.get('Description'),
            }
          : undefined,
      );
    }
    return this.sciences.get(name);
  }

  specialPower(name: string | undefined): SpecialPowerTemplate | undefined {
    if (!name) {
      return undefined;
    }
    if (!this.powers.has(name)) {
      const b = this.rules.get('SpecialPower', name);
      this.powers.set(
        name,
        b
          ? {
              name,
              reloadFrames: msToFrames(b.num('ReloadTime', 60000)),
              requiredScience: b.get('RequiredScience')?.trim(),
              shared: b.bool('SharedSyncedTimer', false),
              shortcut: b.bool('ShortcutPower', false),
              publicTimer: b.bool('PublicTimer', false),
              radiusCursor: b.num('RadiusCursorRadius', 0),
              viewRange: b.num('ViewObjectRange', 0),
              viewFrames: msToFrames(b.num('ViewObjectDuration', 0)),
            }
          : undefined,
      );
    }
    return this.powers.get(name);
  }

  /** Player ranks (rank.ini), ascending. */
  ranks(): RankTemplate[] {
    this.rankTable ??= this.rules
      .names('Rank')
      .map((n) => {
        const b = this.rules.get('Rank', n)!;
        return {
          level: Number(n) || 0,
          skillPointsNeeded: b.num('SkillPointsNeeded'),
          purchasePoints: b.num('SciencePurchasePointsGranted'),
          sciencesGranted: (b.get('SciencesGranted') ?? '').trim().split(/\s+/).filter(Boolean),
        };
      })
      .filter((r) => r.level > 0)
      .sort((a, b) => a.level - b.level);
    return this.rankTable;
  }

  /** GameData WeaponBonus table (veterancy, garrison, horde...) applying to every weapon. */
  weaponBonusTable(): Map<string, { damage: number; range: number; rate: number }> {
    this.globalBonuses ??= weaponBonuses(this.rules.get('GameData', '') ?? new RuleBlock([]));
    return this.globalBonuses;
  }

  private locomotor(name: string | undefined): LocomotorTemplate | undefined {
    const loco = name ? this.rules.get('Locomotor', name) : undefined;
    if (!loco || !name) {
      return undefined;
    }
    const appearance = (loco.get('Appearance') ?? 'OTHER').trim().toUpperCase();
    const speed = loco.num('Speed');
    const air = /\bAIR\b/i.test(loco.get('Surfaces') ?? '');
    return {
      name,
      speed,
      turnRate: (loco.num('TurnRate', 180) * Math.PI) / 180,
      air,
      hovers: !air && loco.num('PreferredHeight', 0) > 0 && (loco.get('ZAxisBehavior') ?? '').trim().toUpperCase() === 'SURFACE_RELATIVE_HEIGHT',
      preferredHeight: loco.num('PreferredHeight', 0),
      // Locomotor::validate forces WINGS to keep moving.
      minSpeed: Math.max(loco.num('MinSpeed', 0), appearance === 'WINGS' ? 0.3 : 0),
      acceleration: loco.num('Acceleration', 99999),
      braking: loco.num('Braking', 99999),
      lift: loco.num('Lift', 0),
      appearance,
      circlingRadius: loco.num('CirclingRadius', 0),
      airborneTargetingHeight: loco.num('AirborneTargetingHeight', 2147483647),
      minTurnSpeed: loco.num('MinTurnSpeed', 99999),
      canMoveBackwards: loco.bool('CanMoveBackwards', false),
      block: loco,
    };
  }

  private armorTable(name: string | undefined): Map<string, number> {
    const armor = new Map<string, number>();
    const armorBlock = name ? this.rules.get('Armor', name) : undefined;
    for (const line of armorBlock?.all('Armor') ?? []) {
      const [type, value] = line.trim().split(/\s+/);
      if (type && value) {
        armor.set(type.toUpperCase(), parseNumber(value));
      }
    }
    return armor;
  }

  /** Buttons of a command set, in slot order. */
  commandButtons(setName: string | undefined): CommandButtonInfo[] {
    const set = setName ? this.rules.get('CommandSet', setName) : undefined;
    if (!set) {
      return [];
    }
    return set.nodes
      .filter((n) => n.length === 2 && /^\d+$/.test(n[0]))
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map((n) => {
        const b = this.rules.get('CommandButton', n[1]);
        const command = b?.get('Command') ?? '';
        const kind: ButtonKind =
          command === 'UNIT_BUILD'
            ? 'build'
            : command === 'DOZER_CONSTRUCT'
              ? 'construct'
              : command === 'PLAYER_UPGRADE' || command === 'OBJECT_UPGRADE'
                ? 'upgrade'
                : ['SPECIAL_POWER', 'SPECIAL_POWER_FROM_SHORTCUT', 'SPECIAL_POWER_CONSTRUCT', 'SPECIAL_POWER_CONSTRUCT_FROM_SHORTCUT'].includes(command)
                  ? 'power'
                  : 'other';
        const options = b?.get('Options') ?? '';
        return {
          name: n[1],
          slot: Number(n[0]),
          kind,
          command,
          object: b?.get('Object'),
          upgrade: b?.get('Upgrade'),
          power: b?.get('SpecialPower'),
          targeting: /NEED_TARGET_POS/.test(options) ? 'position' : /NEED_TARGET_(ENEMY|NEUTRAL|ALLY)_OBJECT/.test(options) ? 'object' : 'none',
          option: /OPTION_ONE/.test(options) ? 1 : /OPTION_TWO/.test(options) ? 2 : /OPTION_THREE/.test(options) ? 3 : 0,
          weaponSlot: slotIndex(b?.get('WeaponSlot')),
          image: b?.get('ButtonImage'),
          label: b?.get('TextLabel'),
          description: b?.get('DescriptLabel'),
          cursor: b?.get('CursorName')?.trim(),
          invalidCursor: b?.get('InvalidCursorName')?.trim(),
          radiusCursorType: b?.get('RadiusCursorType')?.trim(),
        };
      });
  }

  private deathWeapons(b: RuleBlock): DeathWeapon[] {
    const list = (v: string | undefined): string[] => (v ?? '').trim().split(/\s+/).filter(Boolean);
    const out: DeathWeapon[] = [];
    for (const m of b.modules('FireWeaponWhenDeadBehavior')) {
      const weapon = this.weapon(m.get('DeathWeapon')?.trim());
      if (!weapon) continue;
      const tokens = list(m.get('DeathTypes')).map((t) => t.toUpperCase());
      out.push({
        weapon,
        deathTypes: {
          all: tokens.length === 0 || tokens[0] === 'ALL',
          plus: new Set(tokens.filter((t) => t.startsWith('+')).map((t) => t.slice(1))),
          minus: new Set(tokens.filter((t) => t.startsWith('-')).map((t) => t.slice(1))),
        },
        startsActive: m.bool('StartsActive', false),
        triggeredBy: list(m.get('TriggeredBy')),
        conflictsWith: list(m.get('ConflictsWith')),
      });
    }
    if (!out.length && b.modules('StickyBombUpdate').length) {
      // Sticky bombs/charges: `Weapon = FINAL TNTDetonationWeapon` in their SlowDeathBehavior.
      const final = b.modules('SlowDeathBehavior').flatMap((x) => x.all('Weapon')).find((w) => /^\s*FINAL\b/i.test(w));
      const weapon = this.weapon(final?.trim().split(/\s+/)[1]);
      if (weapon) out.push({ weapon, deathTypes: { all: true, plus: new Set(), minus: new Set() }, startsActive: true, triggeredBy: [], conflictsWith: [] });
    }
    return out;
  }

  /** Compiles a SpecialAbilityUpdate module (plus its UnpauseSpecialPowerUpgrade, if any). */
  private ability(m: PowerModule, all: PowerModule[]): AbilityTemplate {
    const b = m.block;
    return {
      power: m.power,
      kind: (this.rules.get('SpecialPower', m.power)?.get('Enum') ?? '').trim(),
      startRange: b.num('StartAbilityRange', 0),
      unpackFrames: msToFrames(b.num('UnpackTime', 0)),
      prepFrames: msToFrames(b.num('PreparationTime', 0)),
      persistentPrepFrames: msToFrames(b.num('PersistentPrepTime', 0)),
      packFrames: msToFrames(b.num('PackTime', 0)),
      effectFrames: msToFrames(b.num('EffectDuration', 0)),
      effectValue: b.num('EffectValue', 0),
      specialObject: b.get('SpecialObject')?.trim(),
      maxSpecialObjects: b.num('MaxSpecialObjects', 1),
      fleeRange: b.num('FleeRangeAfterCompletion', 0),
      unpauseUpgrade: all.find((x) => x.moduleClass === 'UnpauseSpecialPowerUpgrade' && x.power === m.power)?.block.get('TriggeredBy')?.trim(),
    };
  }

  private compileThing(name: string, b: RuleBlock): ThingTemplate {
    const kindOf = new Set((b.get('KindOf') ?? '').split(/\s+/).filter(Boolean));
    const body = b.blocks('Body')[0];
    const bodyClass = body?.value.split(/\s+/)[0] ?? 'InactiveBody';
    const maxHealth = body ? body.block.num('MaxHealth', 1) : 0;

    const conditionsOf = (value: string | undefined): string[] =>
      (value ?? 'None').trim().split(/\s+/).map((c) => c.toUpperCase()).filter((c) => c && c !== 'NONE');
    const armorSets: ArmorSet[] = b.blocks('ArmorSet').map((s) => ({
      conditions: conditionsOf(s.block.get('Conditions')),
      armor: this.armorTable(s.block.get('Armor')),
    }));
    const armor = armorSets.find((s) => s.conditions.length === 0)?.armor ?? new Map<string, number>();

    const weaponSets: WeaponSet[] = b.blocks('WeaponSet').map((s) => {
      const slot = (slotName: string): WeaponTemplate | undefined => {
        const line = s.block.all('Weapon').find((w) => w.trim().toUpperCase().startsWith(slotName));
        return this.weapon(line?.trim().split(/\s+/)[1]);
      };
      const perSlot = (key: string, name: string): string[] | undefined =>
        s.block
          .all(key)
          .map((l) => l.trim().toUpperCase().split(/\s+/))
          .find((t) => t[0] === name)
          ?.slice(1);
      const auto = (name: string): boolean => {
        const src = perSlot('AutoChooseSources', name);
        return !src || !(src.length === 1 && src[0] === 'NONE');
      };
      return {
        conditions: conditionsOf(s.block.get('Conditions')),
        primary: slot('PRIMARY'),
        secondary: slot('SECONDARY'),
        tertiary: slot('TERTIARY'),
        autoChoose: [auto('PRIMARY'), auto('SECONDARY'), auto('TERTIARY')],
        preferred: [perSlot('PreferredAgainst', 'PRIMARY') ?? [], perSlot('PreferredAgainst', 'SECONDARY') ?? [], perSlot('PreferredAgainst', 'TERTIARY') ?? []],
        shareReload: s.block.bool('ShareWeaponReloadTime', false),
      };
    });
    const defaultWeapons = weaponSets.find((s) => s.conditions.length === 0);

    const locoName = (set: RegExp): string | undefined => b.all('Locomotor').find((l) => set.test(l))?.trim().split(/\s+/)[1];
    const locomotor = this.locomotor(locoName(/SET_NORMAL\s/i) ?? locoName(/SET_NORMAL$/i));
    const upgradedLocomotor = this.locomotor(locoName(/SET_NORMAL_UPGRADED/i));
    const taxiLocomotor = this.locomotor(locoName(/SET_TAXIING/i));
    const jetBlock = b.modules('JetAIUpdate')[0];
    const chinook = b.modules('ChinookAIUpdate')[0];
    const parkingBlock = b.modules('ParkingPlaceBehavior')[0];

    const upgradeModules: UpgradeModule[] = b.nodes
      .filter((n): n is [string, string, never] => n.length === 3 && /^behavior$/i.test(n[0]))
      .map((n) => ({ moduleClass: n[1].split(/\s+/)[0] ?? '', block: new RuleBlock(n[2]) }))
      .filter((m) => m.block.get('TriggeredBy'))
      .map((m) => ({
        moduleClass: m.moduleClass,
        triggers: (m.block.get('TriggeredBy') ?? '').trim().split(/\s+/).filter(Boolean),
        conflicts: (m.block.get('ConflictsWith') ?? '').trim().split(/\s+/).filter(Boolean),
        requiresAll: m.block.bool('RequiresAllTriggers', false),
        block: m.block,
      }));

    const aiBlocks = b.nodes.filter((n) => n.length === 3 && /^behavior$/i.test(n[0]) && /AIUpdate/i.test(n[1]));
    const ai = aiBlocks[0] ? new RuleBlock(aiBlocks[0][2] as never) : undefined;
    const turret = ai?.blocks('Turret')[0]?.block;

    const gatherBlock =
      b.modules('ChinookAIUpdate')[0] ?? b.modules('SupplyTruckAIUpdate')[0] ?? b.modules('WorkerAIUpdate')[0];
    const exit =
      b.modules('DefaultProductionExitUpdate')[0] ??
      b.modules('SupplyCenterProductionExitUpdate')[0] ??
      b.modules('QueueProductionExitUpdate')[0];
    const spawn = b.modules('SpawnBehavior')[0];

    const prerequisites: Prerequisite[] = [];
    for (const p of b.blocks('Prerequisites')) {
      for (const n of p.block.nodes) {
        if (n.length === 2) {
          prerequisites.push({ objects: n[1].trim().split(/\s+/), science: /science/i.test(n[0]) });
        }
      }
    }

    const isStructure = kindOf.has('STRUCTURE');
    const isUnit = !isStructure && (kindOf.has('INFANTRY') || kindOf.has('VEHICLE') || kindOf.has('AIRCRAFT'));

    const powerModules: PowerModule[] = b.nodes
        .filter((n): n is [string, string, never] => n.length === 3 && /^behavior$/i.test(n[0]))
        .map((n) => ({ moduleClass: n[1].split(/\s+/)[0] ?? '', block: new RuleBlock(n[2]) }))
        .filter((m) => m.block.get('SpecialPowerTemplate'))
        .map((m) => ({ power: m.block.get('SpecialPowerTemplate')!.trim(), moduleClass: m.moduleClass, block: m.block }));
    return {
      name,
      side: b.get('Side') ?? '',
      kindOf,
      buildCost: b.num('BuildCost'),
      buildFrames: Math.max(1, Math.round(b.num('BuildTime', 1) * SIM_HZ)),
      maxHealth,
      subdual: body && body.block.num('SubdualDamageCap') > 0 ? { cap: body.block.num('SubdualDamageCap'), healFrames: Math.max(1, msToFrames(body.block.num('SubdualDamageHealRate'))), healAmount: body.block.num('SubdualDamageHealAmount') } : undefined,
      // Inactive bodies (fields, firestorms) cannot be damaged, only expire.
      immortal: /ImmortalBody|InactiveBody/i.test(bodyClass),
      highlander: bodyClass === 'HighlanderBody',
      treeTopple: (() => {
        const m = b.modules('ToppleUpdate')[0];
        return m ? { velocity: m.num('InitialVelocityPercent', 0.2), acceleration: m.num('InitialAccelPercent', 0.01), bounce: m.num('BounceVelocityPercent', 0.3), kill: m.bool('KillWhenFinishedToppling', true), stump: m.get('StumpName'), fx: m.get('ToppleFX'), bounceFx: m.get('BounceFX') } : undefined;
      })(),
      collideWeapon: (() => {
        const m = b.modules('FireWeaponCollide')[0];
        const weapon = this.weapon(m?.get('CollideWeapon'));
        return weapon ? { weapon, requiresFlame: /\bAFLAME\b/.test(m?.get('RequiredStatus') ?? '') } : undefined;
      })(),
      armor,
      primary: defaultWeapons?.primary,
      secondary: defaultWeapons?.secondary,
      locomotor,
      upgradedLocomotor,
      taxiLocomotor,
      jet: jetBlock
        ? {
            needsRunway: jetBlock.bool('NeedsRunway', true),
            keepsParkingSpace: jetBlock.bool('KeepsParkingSpaceWhenAirborne', true),
            takeoffPauseFrames: msToFrames(jetBlock.num('TakeoffPause', 0)),
            returnToBaseIdleFrames: msToFrames(jetBlock.num('ReturnToBaseIdleTime', 0)),
            outOfAmmoDamagePerSecond: jetBlock.num('OutOfAmmoDamagePerSecond', 0) / 100,
            parkingOffset: jetBlock.num('ParkingOffset', 0),
            minHeight: jetBlock.num('MinHeight', 0),
            sneakyOffset: jetBlock.num('SneakyOffsetWhenAttacking', 0),
            attackersMissFrames: msToFrames(jetBlock.num('AttackersMissPersistTime', 0)),
            attackLocomotor: (() => {
              const set = jetBlock.get('AttackLocomotorType')?.trim();
              return set && !/^SET_NORMAL$/i.test(set) ? this.locomotor(locoName(new RegExp(`${set}\\b`, 'i'))) : undefined;
            })(),
            attackLocomotorFrames: msToFrames(jetBlock.num('AttackLocomotorPersistTime', 0)),
          }
        : undefined,
      parking: parkingBlock
        ? {
            rows: parkingBlock.num('NumRows', 0),
            cols: parkingBlock.num('NumCols', 0),
            approachHeight: parkingBlock.num('ApproachHeight', 0),
            hasRunways: parkingBlock.bool('HasRunways', false),
            parkInHangars: parkingBlock.bool('ParkInHangars', false),
            healPerSecond: parkingBlock.num('HealAmountPerSecond', 0),
            doors: b.modules('ProductionUpdate')[0]?.num('NumDoorAnimations', 0) ?? 0,
            doorOpenFrames: engineFrames(b.modules('ProductionUpdate')[0]?.num('DoorOpeningTime', 0) ?? 0),
            doorWaitFrames: engineFrames(b.modules('ProductionUpdate')[0]?.num('DoorWaitOpenTime', 0) ?? 0),
            doorCloseFrames: engineFrames(b.modules('ProductionUpdate')[0]?.num('DoorCloseTime', 0) ?? 0),
          }
        : undefined,
      weaponSets,
      armorSets,
      upgradeModules,
      energyBonus: b.num('EnergyBonus'),
      geometry: {
        box: /box/i.test(b.get('Geometry') ?? ''),
        major: b.num('GeometryMajorRadius', 1),
        minor: b.num('GeometryMinorRadius', 1),
        height: b.num('GeometryHeight', 1),
      },
      energy: b.num('EnergyProduction'),
      commandSet: b.get('CommandSet'),
      prerequisites,
      visionRange: b.num('VisionRange', 0),
      isStructure,
      isUnit,
      isDozer: kindOf.has('DOZER'),
      chinook: chinook ? {
        ropes: chinook.num('NumRopes', 0),
        delayMin: msToFrames(chinook.num('PerRopeDelayMin', 1000)),
        delayMax: msToFrames(chinook.num('PerRopeDelayMax', 1000)),
        rappelSpeed: chinook.num('RappelSpeed', 30),
        minDropHeight: chinook.num('MinDropHeight', 40),
      } : undefined,
      gatherer: gatherBlock
        ? {
            maxBoxes: gatherBlock.num('MaxBoxes', 1),
            dockFrames: msToFrames(gatherBlock.num('SupplyWarehouseActionDelay', 500)),
            centerFrames: msToFrames(gatherBlock.num('SupplyCenterActionDelay', 500)),
            scanDistance: gatherBlock.num('SupplyWarehouseScanDistance', 700),
          }
        : undefined,
      supplyBoxes: b.modules('SupplyWarehouseDockUpdate')[0]?.num('StartingBoxes', 0) ?? 0,
      deleteWhenEmpty: b.modules('SupplyWarehouseDockUpdate')[0]?.bool('DeleteWhenEmpty', false) ?? false,
      isSupplyCenter: b.modules('SupplyCenterDockUpdate').length > 0,
      canProduce: b.modules('ProductionUpdate').length > 0,
      spawn: spawn?.get('SpawnTemplateName')
        ? {
            templates: spawn.all('SpawnTemplateName').map((n) => n.trim()),
            count: spawn.num('SpawnNumber', 1),
            replaceFrames: engineFrames(spawn.num('SpawnReplaceDelay', 0)),
            oneShot: spawn.bool('OneShot', false),
            requireSpawner: spawn.bool('SpawnedRequireSpawner', false),
            freeWill: spawn.bool('SlavesHaveFreeWill', false),
            spawnPoints: b.modules('SpawnPointProductionExitUpdate').length > 0,
            initialBurst: spawn.num('InitialBurst', 0),
            exitByBudding: spawn.bool('ExitByBudding', false),
            aggregateHealth: spawn.bool('AggregateHealth', false),
          }
        : undefined,
      exitQueue: (() => {
        const q = b.modules('QueueProductionExitUpdate')[0];
        return q ? { delayFrames: engineFrames(q.num('ExitDelay', 0)), burst: q.num('InitialBurst', 0) } : undefined;
      })(),
      mobMember: (() => {
        const m = b.modules('MobMemberSlavedUpdate')[0];
        return m
          ? {
              mustCatchUp: m.num('MustCatchUpRadius', 0),
              noNeedToCatchUp: m.num('NoNeedToCatchUpRadius', 0),
              squirrelliness: Math.min(1, Math.max(0, m.num('Squirrelliness', 0))),
              crisisBail: m.num('CatchUpCrisisBailTime', 999999),
            }
          : undefined;
      })(),
      dynamicShroud: (() => {
        const m = b.modules('DynamicShroudClearingRangeUpdate')[0];
        if (!m) return undefined;
        const f = (k: string): number => engineFrames(m.num(k, 0));
        return {
          changeInterval: f('ChangeInterval'),
          growInterval: f('GrowInterval'),
          shrinkDelay: f('ShrinkDelay'),
          shrinkTime: f('ShrinkTime'),
          growDelay: f('GrowDelay'),
          growTime: f('GrowTime'),
          finalVision: m.num('FinalVision', 0),
          native: b.num('ShroudClearingRange', b.num('VisionRange', 0)),
        };
      })(),
      pilotVet: (() => {
        const m = b.modules('VeterancyCrateCollide').find((x) => x.bool('IsPilot', false));
        const list = (k: string): string[] => (m?.get(k) ?? '').trim().split(/\s+/).filter(Boolean);
        return m ? { kinds: list('RequiredKindOf'), notKinds: list('ForbiddenKindOf') } : undefined;
      })(),
      weaponBonusPulse: (() => {
        const m = b.modules('WeaponBonusUpdate')[0];
        if (!m) return undefined;
        const list = (k: string): string[] => (m.get(k) ?? '').trim().split(/\s+/).filter(Boolean);
        return {
          required: list('RequiredAffectKindOf'),
          forbidden: list('ForbiddenAffectKindOf'),
          durationFrames: engineFrames(m.num('BonusDuration', 0)),
          delayFrames: Math.max(1, engineFrames(m.num('BonusDelay', 0))),
          range: m.num('BonusRange', 0),
          condition: (m.get('BonusConditionType') ?? '').trim().toUpperCase(),
        };
      })(),
      topple: (() => {
        const m = b.modules('StructureToppleUpdate')[0];
        return m
          ? {
              minDelay: engineFrames(m.num('MinToppleDelay', 0)),
              maxDelay: engineFrames(m.num('MaxToppleDelay', 0)),
              integrity: m.num('StructuralIntegrity', 0),
              decay: m.num('StructuralDecay', 1),
              crushWeapon: m.get('CrushingWeaponName')?.trim(),
            }
          : undefined;
      })(),
      wander: b.modules('WanderAIUpdate').length > 0,
      fireWhenDamaged: (() => {
        const m = b.modules('FireWeaponWhenDamagedBehavior').find((x) => x.bool('StartsActive', false));
        if (!m) return undefined;
        const states = ['Pristine', 'Damaged', 'ReallyDamaged', 'Rubble'];
        return {
          reaction: states.map((st) => m.get(`ReactionWeapon${st}`)?.trim()),
          continuous: states.map((st) => m.get(`ContinuousWeapon${st}`)?.trim()),
          types: parseNameSet(m.get('DamageTypes') ?? 'ALL'),
          amount: m.num('DamageAmount', 0),
        };
      })(),
      techBuilding: (() => {
        const m = b.modules('TechBuildingBehavior')[0];
        return m ? { pulseFx: m.get('PulseFX')?.trim(), pulseFrames: engineFrames(m.num('PulseFXRate', 0)) } : undefined;
      })(),
      radarExtendFrames: b.modules('RadarUpdate')[0] ? engineFrames(b.modules('RadarUpdate')[0]!.num('RadarExtendTime', 0)) : undefined,
      wanderLocomotor: this.locomotor(locoName(/SET_WANDER\b/i)),
      panicLocomotor: this.locomotor(locoName(/SET_PANIC\b/i)),
      hive:
        body && bodyClass === 'HiveStructureBody'
          ? {
              propagate: parseNameSet(body.block.get('PropagateDamageTypesToSlavesWhenExisting') ?? 'NONE'),
              swallow: parseNameSet(body.block.get('SwallowDamageTypesIfSlavesNotExisting') ?? 'NONE'),
            }
          : undefined,
      exitCreate: parseCoord(exit?.get('UnitCreatePoint')),
      exitRally: parseCoord(exit?.get('NaturalRallyPoint') ?? 'X:40 Y:0 Z:0'),
      hasTurret: turret !== undefined,
      turretTurnRate: ((turret?.num('TurretTurnRate', 90) ?? 90) * Math.PI) / 180,
      turretElevation: {
        enabled: turret?.bool('AllowsPitch', false) ?? false,
        rate: (turret?.num('TurretPitchRate', 90) ?? 90) * Math.PI / 180,
        natural: (turret?.num('NaturalTurretPitch', 0) ?? 0) * Math.PI / 180,
        fire: (turret?.num('FirePitch', 0) ?? 0) * Math.PI / 180,
        minimum: (turret?.num('MinPhysicalPitch', 0) ?? 0) * Math.PI / 180,
        ground: (turret?.num('GroundUnitPitch', 0) ?? 0) * Math.PI / 180,
      },
      turretIdle: {
        recenterFrames: msToFrames(turret?.num('RecenterTime', 2000) ?? 2000),
        scan:
          turret && (turret.num('MinIdleScanAngle', 0) || turret.num('MaxIdleScanAngle', 0)) && turret.get('MinIdleScanInterval')
            ? {
                minAngle: (turret.num('MinIdleScanAngle', 0) * Math.PI) / 180,
                maxAngle: (turret.num('MaxIdleScanAngle', 0) * Math.PI) / 180,
                minFrames: Math.max(1, msToFrames(turret.num('MinIdleScanInterval', 1000))),
                maxFrames: Math.max(1, msToFrames(turret.num('MaxIdleScanInterval', 1000))),
              }
            : undefined,
      },
      autoAcquire: ai?.bool('AutoAcquireEnemiesWhenIdle', false) ?? false,
      autoAcquireStealthed: /\bStealthed\b/i.test(ai?.get('AutoAcquireEnemiesWhenIdle') ?? ''),
      autoAttackBuildings: /\bATTACK_BUILDINGS\b/i.test(ai?.get('AutoAcquireEnemiesWhenIdle') ?? ''),
      countsForVictory: isUnit || (isStructure && kindOf.has('MP_COUNT_FOR_VICTORY')),
      container: compileContainer(b),
      hijacker: (() => {
        const m = b.modules('ConvertToHijackedVehicleCrateCollide')[0];
        if (!m) return undefined;
        const kinds = (k: string): string[] => (m.get(k) ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean);
        return { requiredKinds: kinds('RequiredKindOf'), forbiddenKinds: kinds('ForbiddenKindOf'), parachute: b.modules('HijackerUpdate')[0]?.get('ParachuteName')?.trim() };
      })(),
      sabotage: b
        .modulesOfClasses([
          'SabotagePowerPlantCrateCollide',
          'SabotageSuperweaponCrateCollide',
          'SabotageCommandCenterCrateCollide',
          'SabotageSupplyCenterCrateCollide',
          'SabotageSupplyDropzoneCrateCollide',
          'SabotageMilitaryFactoryCrateCollide',
          'SabotageFakeBuildingCrateCollide',
          'SabotageInternetCenterCrateCollide',
        ])
        .map(({ cls, block }) => ({
          cls,
          frames: msToFrames(block.num('SabotagePowerDuration', block.num('SabotageDuration', 0))),
          cash: block.num('StealCashAmount', 0),
        })),
      carBomber: b.modules('ConvertToCarBombCrateCollide')[0] ? { fx: b.modules('ConvertToCarBombCrateCollide')[0]!.get('FXList')?.trim() } : undefined,
      hackInternet: (() => {
        const m = b.modules('HackInternetAIUpdate')[0];
        if (!m) return undefined;
        const regular = m.num('RegularCashAmount', 1);
        const veteran = m.num('VeteranCashAmount', 0) || regular;
        const elite = m.num('EliteCashAmount', 0) || veteran;
        return {
          unpackFrames: msToFrames(m.num('UnpackTime', 0)),
          variation: m.num('PackUnpackVariationFactor', 0),
          delayFrames: Math.max(1, msToFrames(m.num('CashUpdateDelay', 2000))),
          fastDelayFrames: Math.max(1, msToFrames(m.num('CashUpdateDelayFast', m.num('CashUpdateDelay', 2000)))),
          amounts: [regular, veteran, elite, m.num('HeroicCashAmount', 0) || elite],
          xpPerUpdate: m.num('XpPerCashUpdate', 0),
        };
      })(),
      experienceValue: numberList(b.get('ExperienceValue'), [0, 0, 0, 0]),
      experienceRequired: numberList(b.get('ExperienceRequired'), [0, 1e9, 1e9, 1e9]),
      trainable: b.bool('IsTrainable', false),
      lockWeapon: b.modules('LockWeaponCreate')[0] ? slotIndex(b.modules('LockWeaponCreate')[0]!.get('SlotToLock')) : undefined,
      grantUpgrades: b.modules('GrantUpgradeCreate').map((m) => (m.get('UpgradeToGrant') ?? '').trim()).filter(Boolean),
      replaceUpgrades: b
        .modules('ReplaceObjectUpgrade')
        .map((m) => ({ trigger: (m.get('TriggeredBy') ?? '').trim().split(/\s+/)[0] ?? '', object: (m.get('ReplaceObject') ?? '').trim() }))
        .filter((r) => r.trigger && r.object),
      veterancyGain: b.modules('VeterancyGainCreate').map((m) => ({
        level: Math.max(0, ['REGULAR', 'VETERAN', 'ELITE', 'HEROIC'].indexOf((m.get('StartingLevel') ?? 'REGULAR').trim().toUpperCase())),
        science: m.get('ScienceRequired')?.trim(),
      })),
      lifetime: (() => {
        const m = b.modules('LifetimeUpdate')[0] ?? b.modules('DeletionUpdate')[0];
        return m ? [msToFrames(m.num('MinLifetime', 0)), msToFrames(m.num('MaxLifetime', m.num('MinLifetime', 0)))] : undefined;
      })(),
      deathWeapons: this.deathWeapons(b),
      periodicWeapons: b
        .modules('FireWeaponUpdate')
        .map((m) => ({ weapon: this.weapon(m.get('Weapon')), initialDelayFrames: msToFrames(m.num('InitialDelay', 0)), exclusiveDelayFrames: msToFrames(m.num('ExclusiveWeaponDelay', 0)) }))
        .filter((p): p is { weapon: WeaponTemplate; initialDelayFrames: number; exclusiveDelayFrames: number } => p.weapon !== undefined),
      firestorm: (() => {
        const m = b.modules('FirestormDynamicGeometryInfoUpdate')[0];
        return m
          ? {
              delayFrames: msToFrames(m.num('InitialDelay', 0)),
              transitionFrames: Math.max(1, msToFrames(m.num('TransitionTime', 1000))),
              initialRadius: m.num('InitialMajorRadius', 1),
              finalRadius: m.num('FinalMajorRadius', 1),
              reverse: m.bool('ReverseAtTransitionTime', false),
              damageEveryFrames: Math.max(1, msToFrames(m.num('DelayBetweenDamageFrames', 500))),
              damage: m.num('DamageAmount', 0),
            }
          : undefined;
      })(),
      heightDie: b.modules('HeightDieUpdate').length > 0,
      dropBomb: (() => {
        const hd = b.modules('HeightDieUpdate')[0];
        const ph = b.modules('PhysicsBehavior')[0];
        if (!hd || !ph) return undefined;
        const smart = b.modules('SmartBombTargetHomingUpdate')[0];
        return {
          targetHeight: hd.num('TargetHeight', 0),
          aero: ph.num('AerodynamicFriction', 0) / 30,
          correction: smart ? Math.min(1, Math.max(0, smart.num('CourseCorrectionScalar', 0.99))) : undefined,
        };
      })(),
      stealth: (() => {
        const m = b.modules('StealthUpdate')[0];
        return m
          ? {
              delayFrames: msToFrames(m.num('StealthDelay', 0xffffffff / 30 * 1000)),
              rider: m.bool('UseRiderStealth', false),
              moveThreshold: m.num('MoveThresholdSpeed', 0),
              opacityMin: m.num('FriendlyOpacityMin', 0.5),
              opacityMax: m.num('FriendlyOpacityMax', 1),
              pulseFrames: Math.max(1, msToFrames(m.num('PulseFrequency', 1000))),
              forbidden: new Set((m.get('StealthForbiddenConditions') ?? '').trim().split(/\s+/).map((c) => c.toUpperCase()).filter((c) => c && c !== 'NONE')),
              // Disguise units (bomb truck) only hide once they have disguised.
              innate: m.bool('InnateStealth', true) && !m.bool('DisguisesAsTeam', false),
              disguise: m.bool('DisguisesAsTeam', false) ? { revealDistance: m.num('RevealDistanceFromTarget', 0) } : undefined,
            }
          : undefined;
      })(),
      detectors: b.modules('StealthDetectorUpdate').map((m) => ({
        range: m.num('DetectionRange', 0),
        rate: Math.max(1, msToFrames(m.num('DetectionRate', 1000 / 30))),
        required: (m.get('ExtraRequiredKindOf') ?? '').trim().split(/\s+/).filter(Boolean),
        forbidden: (m.get('ExtraForbiddenKindOf') ?? '').trim().split(/\s+/).filter(Boolean),
        garrisoned: m.bool('CanDetectWhileGarrisoned', false),
        contained: m.bool('CanDetectWhileContained', false),
      })),
      deathOcls: b.modules('CreateObjectDie').map((m) => m.get('CreationList')).filter((x): x is string => !!x),
      powerModules,
      abilities: powerModules.filter((m) => m.moduleClass === 'SpecialAbilityUpdate').map((m) => this.ability(m, powerModules)),
      stickyBomb: b.modules('StickyBombUpdate').length > 0,
      flight: projectileFlight(b),
      initialHealth: body ? body.block.num('InitialHealth', maxHealth) : 0,
      garrisonHitKill: (() => {
        const m = b.modules('DumbProjectileBehavior')[0] ?? b.modules('MissileAIUpdate')[0];
        const count = m?.num('GarrisonHitKillCount', 0) ?? 0;
        if (!m || count <= 0) return undefined;
        const kinds = (v: string | undefined): string[] => (v ?? '').trim().toUpperCase().split(/\s+/).filter((k) => k && k !== 'NONE');
        return { required: kinds(m.get('GarrisonHitKillRequiredKindOf')), forbidden: kinds(m.get('GarrisonHitKillForbiddenKindOf')), count, fx: m.get('GarrisonHitKillFX')?.trim() };
      })(),
      countermeasures: (() => {
        const m = b.modules('CountermeasuresBehavior')[0];
        if (!m) return undefined;
        const pct = (v: string | undefined): number => (v ? parseFloat(v) / (v.includes('%') ? 100 : 1) : 0);
        return {
          upgrade: (m.get('TriggeredBy') ?? '').trim(),
          flare: (m.get('FlareTemplateName') ?? '').trim(),
          volleySize: m.num('VolleySize', 0),
          arc: (m.num('VolleyArcAngle', 0) * Math.PI) / 180,
          velocityFactor: m.num('VolleyVelocityFactor', 1),
          volleyDelay: engineFrames(m.num('DelayBetweenVolleys', 0)),
          volleys: m.num('NumberOfVolleys', 0),
          reload: engineFrames(m.num('ReloadTime', 0)),
          evasion: pct(m.get('EvasionRate')),
          reaction: engineFrames(m.num('ReactionLaunchLatency', 0)),
          decoyDelay: engineFrames(m.num('MissileDecoyDelay', 0)),
        };
      })(),
      railroad: (() => {
        const m = b.modules('RailroadBehavior')[0];
        if (!m) return undefined;
        const text = (k: string): string | undefined => m.get(k)?.trim() || undefined;
        return {
          isLocomotive: m.bool('IsLocomotive', false),
          pathPrefix: text('PathPrefixName') ?? '',
          carriages: m.all('CarriageTemplateName').map((v) => v.trim()).filter(Boolean),
          runningGarrisonSpeedMax: m.num('RunningGarrisonSpeedMax', 1),
          killSpeedMin: m.num('KillSpeedMin', 1),
          speedMax: m.num('SpeedMax', 4),
          acceleration: m.num('Acceleration', 1.01),
          braking: m.num('Braking', 0.99),
          friction: m.num('Friction', 0.97),
          // parseDurationUnsignedInt; the module default is 150 frames.
          waitAtStationFrames: m.get('WaitAtStationTime') !== undefined ? engineFrames(m.num('WaitAtStationTime', 0)) : 150,
          runningSound: text('RunningSound'),
          clicketyClackSound: text('ClicketyClackSound'),
          whistleSound: text('WhistleSound'),
          bigMetalSound: text('BigMetalBounceSound'),
          smallMetalSound: text('SmallMetalBounceSound'),
          meatySound: text('MeatyBounceSound'),
          crashFx: text('CrashFXTemplateName'),
        };
      })(),
      physics: (() => {
        const m = b.modules('PhysicsBehavior')[0];
        return m
          ? {
              mass: m.num('Mass', 1),
              shockResistance: m.num('ShockResistance', 0),
              shockYaw: m.num('ShockMaxYaw', 0.05),
              shockPitch: m.num('ShockMaxPitch', 0.025),
              shockRoll: m.num('ShockMaxRoll', 0.025),
            }
          : undefined;
      })(),
      // SlowDeathBehavior and its subclasses all take part in the same weighted pick.
      emp: (() => {
        const m = b.modules('EMPUpdate')[0];
        if (!m) return undefined;
        return {
          lifeFrames: msToFrames(m.num('Lifetime', 0)),
          fadeFrames: msToFrames(m.num('StartFadeTime', 0)),
          disabledFrames: msToFrames(m.num('DisabledDuration', 0)),
          radius: m.num('EffectRadius', 200),
          spareOwnBuildings: m.bool('DoesNotAffectMyOwnBuildings', false),
          spareAllies: /\bALLIES\b/i.test(m.get('DoesNotAffect') ?? ''),
          requiredKinds: (m.get('VictimRequiredKindOf') ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean),
          forbiddenKinds: (m.get('VictimForbiddenKindOf') ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean),
        };
      })(),
      parachuteOpenDist: b.modules('ParachuteContain')[0]?.num('ParachuteOpenDist', 0),
      factoryExitWidth: b.num('FactoryExitWidth', 0),
      factoryExtraBibWidth: b.num('FactoryExtraBibWidth', 0),
      placementViewAngle: (b.num('PlacementViewAngle', 0) * Math.PI) / 180,
      neutronBlast: (() => {
        const m = b.modules('NeutronBlastBehavior')[0];
        return m ? { radius: m.num('BlastRadius', 10), air: m.bool('AffectAirborne', true), allies: m.bool('AffectAllies', true) } : undefined;
      })(),
      neutron: (() => {
        const m = b.modules('NeutronMissileUpdate')[0];
        if (!m) return undefined;
        const hd = b.modules('HeightDieUpdate')[0];
        return {
          initialDist: m.num('DistanceToTravelBeforeTurning', 0),
          maxTurn: ((m.num('MaxTurnRate', 0) * Math.PI) / 180) / 30,
          damping: m.num('ForwardDamping', 0),
          speed: m.num('RelativeSpeed', 1),
          targetAbove: m.num('TargetFromDirectlyAbove', 0),
          specialAccel: Math.max(0.01, m.num('SpecialAccelFactor', 1)),
          specialFrames: engineFrames(m.num('SpecialSpeedTime', 0)),
          specialHeight: m.num('SpecialSpeedHeight', 0),
          launchFx: m.get('LaunchFX')?.trim(),
          ignitionFx: m.get('IgnitionFX')?.trim(),
          dieHeight: hd?.num('TargetHeight', 0) ?? 0,
          dieDelay: engineFrames(hd?.num('InitialDelay', 0) ?? 0),
        };
      })(),
      nukeBlast: (() => {
        const m = b.modules('NeutronMissileSlowDeathBehavior')[0];
        if (!m) return undefined;
        const blasts = [];
        for (let i = 1; i <= 9; i++) {
          if (!m.bool(`Blast${i}Enabled`, false)) continue;
          blasts.push({
            delay: engineFrames(m.num(`Blast${i}Delay`, 0)),
            scorchDelay: engineFrames(m.num(`Blast${i}ScorchDelay`, 0)),
            inner: m.num(`Blast${i}InnerRadius`, 0),
            outer: m.num(`Blast${i}OuterRadius`, 0),
            max: m.num(`Blast${i}MaxDamage`, 0),
            min: m.num(`Blast${i}MinDamage`, 0),
          });
        }
        const ocl = m.all('OCL').map((v) => v.trim().split(/\s+/)).find((p) => p[0]?.toUpperCase() === 'MIDPOINT')?.[1];
        return { fx: m.get('FXList')?.trim(), destructionFrames: engineFrames(m.num('DestructionDelay', 0)), midpointOcl: ocl, blasts };
      })(),
      missileLauncher: (() => {
        const m = b.modules('MissileLauncherBuildingUpdate')[0];
        if (!m) return undefined;
        return {
          power: (m.get('SpecialPowerTemplate') ?? '').trim(),
          openFrames: engineFrames(m.num('DoorOpenTime', 0)),
          waitFrames: engineFrames(m.num('DoorWaitOpenTime', 0)),
          closeFrames: engineFrames(m.num('DoorCloseTime', 0)),
          fx: {
            opening: m.get('DoorOpeningFX')?.trim(),
            open: m.get('DoorOpenFX')?.trim(),
            waiting: m.get('DoorWaitingToCloseFX')?.trim(),
            closing: m.get('DoorClosingFX')?.trim(),
            closed: m.get('DoorClosedFX')?.trim(),
          },
        };
      })(),
      spectre: (() => {
        const m = b.modules('SpectreGunshipUpdate')[0];
        if (!m) return undefined;
        return {
          gattling: (m.get('GattlingTemplateName') ?? '').trim(),
          howitzer: m.get('HowitzerWeaponTemplate')?.trim(),
          orbitFrames: engineFrames(m.num('OrbitTime', 0)),
          howitzerRate: Math.max(1, engineFrames(m.num('HowitzerFiringRate', 333))),
          followLag: engineFrames(m.num('HowitzerFollowLag', 0)),
          attackRadius: m.num('AttackAreaRadius', 200),
          reticle: m.num('TargetingReticleRadius', 25),
          orbitRadius: m.num('GunshipOrbitRadius', 250),
          slope: Math.min(0.8, Math.max(0.5, m.num('OrbitInsertionSlope', 0.7))),
          strafe: m.num('StrafingIncrement', 20),
          randomOffset: m.num('RandomOffsetForHowitzer', 20),
        };
      })(),
      spectreDeploy: (() => {
        const m = b.modules('SpectreGunshipDeploymentUpdate')[0];
        if (!m) return undefined;
        return { power: (m.get('SpecialPowerTemplate') ?? '').trim(), gunship: (m.get('GunshipTemplateName') ?? '').trim(), createLoc: (m.get('CreateLocation') ?? 'CREATE_AT_EDGE_FARTHEST_FROM_TARGET').trim().toUpperCase() };
      })(),
      bunkerBuster: (() => {
        const m = b.modules('BunkerBusterBehavior')[0];
        if (!m) return undefined;
        return {
          upgrade: m.get('UpgradeRequired')?.trim(),
          fx: m.get('DetonationFX')?.trim(),
          shockwave: m.get('ShockwaveWeaponTemplate')?.trim(),
          occupantWeapon: m.get('OccupantDamageWeaponTemplate')?.trim(),
        };
      })(),
      grantStealth: (() => {
        const m = b.modules('GrantStealthBehavior')[0];
        if (!m) return undefined;
        return {
          start: m.num('StartRadius', 0),
          final: m.num('FinalRadius', 200),
          rate: m.num('RadiusGrowRate', 10),
          kinds: (m.get('KindOf') ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean),
        };
      })(),
      leaflet: b.modules('LeafletDropBehavior')[0]
        ? {
            delayFrames: msToFrames(b.modules('LeafletDropBehavior')[0]!.num('Delay', 0)),
            disabledFrames: msToFrames(b.modules('LeafletDropBehavior')[0]!.num('DisabledDuration', 0)),
            radius: b.modules('LeafletDropBehavior')[0]!.num('AffectRadius', 60),
          }
        : undefined,
      cleanupHazard: b.modules('CleanupHazardUpdate')[0]
        ? {
            slot: slotIndex(b.modules('CleanupHazardUpdate')[0]!.get('WeaponSlot')),
            scanFrames: Math.max(1, msToFrames(b.modules('CleanupHazardUpdate')[0]!.num('ScanRate', 0))),
            scanRange: b.modules('CleanupHazardUpdate')[0]!.num('ScanRange', 0),
          }
        : undefined,
      cleanupArea: b.modules('CleanupAreaPower')[0]
        ? { power: (b.modules('CleanupAreaPower')[0]!.get('SpecialPowerTemplate') ?? '').trim(), maxMove: b.modules('CleanupAreaPower')[0]!.num('MaxMoveDistanceFromLocation', 0) }
        : undefined,
      oclUpdate: (() => {
        const m = b.modules('OCLUpdate').find((u) => u.get('OCL'));
        if (!m) return undefined;
        return { ocl: m.get('OCL')!.trim(), minFrames: msToFrames(m.num('MinDelay', 0)), maxFrames: msToFrames(m.num('MaxDelay', 0)), atEdge: m.bool('CreateAtEdge', false) };
      })(),
      assaultTransport: b.modules('AssaultTransportAIUpdate')[0]
        ? { healRatio: b.modules('AssaultTransportAIUpdate')[0]!.num('MembersGetHealedAtLifeRatio', 0.5) }
        : undefined,
      deploy: (() => {
        const m = b.modules('DeployStyleAIUpdate')[0];
        if (!m) return undefined;
        return {
          unpackFrames: Math.max(1, Math.ceil(engineFrames(m.num('UnpackTime', 0)) / ENGINE_FRAMES_PER_TICK)),
          packFrames: Math.max(1, Math.ceil(engineFrames(m.num('PackTime', 0)) / ENGINE_FRAMES_PER_TICK)),
          turretsOnlyDeployed: m.bool('TurretsFunctionOnlyWhenDeployed', false),
          centerBeforePacking: m.bool('TurretsMustCenterBeforePacking', false),
        };
      })(),
      fireOclAfterCooldown: b.modules('FireOCLAfterWeaponCooldownUpdate').map((m) => ({
        slot: slotIndex(m.get('WeaponSlot')),
        ocl: (m.get('OCL') ?? '').trim(),
        minShots: m.num('MinShotsToCreateOCL', 0),
        lifetimePerSecond: m.num('OCLLifetimePerSecond', 1000),
        maxFrames: engineFrames(m.num('OCLLifetimeMaxCap', 1000)),
        triggers: (m.get('TriggeredBy') ?? '').trim().split(/\s+/).filter(Boolean),
        conflicts: (m.get('ConflictsWith') ?? '').trim().split(/\s+/).filter(Boolean),
      })),
      autoDeposit: (() => {
        const m = b.modules('AutoDepositUpdate').find((d) => d.bool('ActualMoney', true));
        if (!m) return undefined;
        return {
          frames: Math.max(1, msToFrames(m.num('DepositTiming', 0))),
          amount: m.num('DepositAmount', 0),
          captureBonus: m.num('InitialCaptureBonus', 0),
          actualMoney: true,
          boosts: m.all('UpgradedBoost').map((v) => {
            const up = /UpgradeType:\s*(\S+)/i.exec(v)?.[1] ?? '';
            return { upgrade: up, amount: Number(/Boost:\s*(-?\d+)/i.exec(v)?.[1] ?? 0) };
          }),
        };
      })(),
      undeadMaxHealth: body && bodyClass === 'UndeadBody' ? body.block.num('SecondLifeMaxHealth', 1) : undefined,
      slowDeaths: b.modulesOfClasses(SLOW_DEATH_CLASSES).map(({ cls, block: m }) => {
        const phased = (key: string): Record<string, string[]> => {
          const out: Record<string, string[]> = { INITIAL: [], MIDPOINT: [], FINAL: [] };
          for (const v of m.all(key)) {
            const [phase, name] = v.trim().split(/\s+/);
            if (phase && name) (out[phase.toUpperCase()] ??= []).push(name);
          }
          return out;
        };
        const fling = m.num('FlingForce', 0);
        return {
          cls,
          block: m,
          mux: dieMux(m),
          probability: m.num('ProbabilityModifier', 10),
          overkillBonus: m.num('ModifierBonusPerOverkillPercent', 0),
          sinkDelay: m.num('SinkDelay', 0),
          sinkVariance: m.num('SinkDelayVariance', 0),
          sinkRate: m.num('SinkRate', 0),
          destructionDelay: m.num('DestructionDelay', 0),
          destructionVariance: m.num('DestructionDelayVariance', 0),
          fx: phased('FX'),
          ocl: phased('OCL'),
          weapons: phased('Weapon'),
          fling: fling > 0 ? { force: fling, variance: m.num('FlingForceVariance', 0), pitch: m.num('FlingPitch', 0), pitchVariance: m.num('FlingPitchVariance', 0) } : undefined,
        };
      }),
      dies: {
        createObject: b.modules('CreateObjectDie').flatMap((m) => {
          const ocl = m.get('CreationList')?.trim();
          return ocl ? [{ mux: dieMux(m), ocl, transferHealth: m.bool('TransferPreviousHealth', false) }] : [];
        }),
        ejectPilot: b.modules('EjectPilotDie').map((m) => ({ mux: dieMux(m), air: m.get('AirCreationList')?.trim(), ground: m.get('GroundCreationList')?.trim() })),
        crates: b.modules('CreateCrateDie').map((m) => ({ mux: dieMux(m), crates: m.all('CrateData').flatMap((v) => v.trim().split(/\s+/)) })),
        rebuildHole: (() => {
          const m = b.modules('RebuildHoleExposeDie')[0];
          const hole = m?.get('HoleName')?.trim();
          return m && hole ? { mux: dieMux(m), hole, maxHealth: m.num('HoleMaxHealth', 100) } : undefined;
        })(),
      },
      rebuildHoleBehavior: (() => {
        const m = b.modules('RebuildHoleBehavior')[0];
        if (!m) return undefined;
        const pct = m.get('HoleHealthRegen%PerSecond');
        return {
          worker: (m.get('WorkerObjectName') ?? '').trim(),
          respawnFrames: msToFrames(m.num('WorkerRespawnDelay', 0)),
          regen: pct ? parseFloat(pct) / (pct.includes('%') ? 100 : 1) : 0,
        };
      })(),
      crate: (() => {
        const sal = b.modules('SalvageCrateCollide')[0];
        const pct = (m: RuleBlock, k: string, d: number): number => {
          const v = m.get(k);
          return v === undefined ? d : parseFloat(v) / (v.includes('%') ? 100 : 1);
        };
        if (sal) {
          return {
            kind: 'salvage' as const,
            science: sal.get('PickupScience')?.trim(),
            weaponChance: pct(sal, 'WeaponChance', 1),
            levelChance: pct(sal, 'LevelChance', 0.25),
            minMoney: sal.num('MinMoney', 0),
            maxMoney: sal.num('MaxMoney', 0),
          };
        }
        const money = b.modules('MoneyCrateCollide')[0];
        if (money) {
          const boost = money.get('UpgradedBoost') ?? '';
          return {
            kind: 'money' as const,
            amount: money.num('MoneyProvided', 0),
            boostUpgrade: /UpgradeType:\s*(\S+)/i.exec(boost)?.[1],
            boost: Number(/Boost:\s*(\d+)/i.exec(boost)?.[1] ?? 0),
            buildingPickup: money.bool('BuildingPickup', false),
          };
        }
        return undefined;
      })(),
      propaganda: (() => {
        const m = b.modules('PropagandaTowerBehavior')[0];
        if (!m) return undefined;
        const pct = (k: string): number => {
          const v = m.get(k);
          return v === undefined ? 0 : parseFloat(v) / (v.includes('%') ? 100 : 1);
        };
        return {
          radius: m.num('Radius', 0),
          scanFrames: Math.ceil((m.num('DelayBetweenUpdates', 0) * 30) / 1000),
          heal: pct('HealPercentEachSecond'),
          upgradedHeal: pct('UpgradedHealPercentEachSecond'),
          upgrade: m.get('UpgradeRequired')?.trim(),
          pulseFx: m.get('PulseFX')?.trim(),
          upgradedPulseFx: m.get('UpgradedPulseFX')?.trim(),
          affectsSelf: m.bool('AffectsSelf', false),
        };
      })(),
      overcharge: (() => {
        const m = b.modules('OverchargeBehavior')[0];
        if (!m) return undefined;
        const pct = (k: string, d: number): number => {
          const v = m.get(k);
          return v === undefined ? d : parseFloat(v) / (v.includes('%') ? 100 : 1);
        };
        return { drainPerSecond: pct('HealthPercentToDrainPerSecond', 0), minHealth: pct('NotAllowedWhenHealthBelowPercent', 0) };
      })(),
      battlePlan: (() => {
        const m = b.modules('BattlePlanUpdate')[0];
        if (!m) return undefined;
        const kinds = (k: string): string[] => (m.get(k) ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean);
        return {
          power: (m.get('SpecialPowerTemplate') ?? '').trim(),
          animFrames: [msToFrames(m.num('BombardmentPlanAnimationTime', 0)), msToFrames(m.num('HoldTheLinePlanAnimationTime', 0)), msToFrames(m.num('SearchAndDestroyPlanAnimationTime', 0))],
          idleFrames: msToFrames(m.num('TransitionIdleTime', 0)),
          validKinds: kinds('ValidMemberKindOf'),
          invalidKinds: kinds('InvalidMemberKindOf'),
          paralyzeFrames: msToFrames(m.num('BattlePlanChangeParalyzeTime', 0)),
          armorScalar: m.num('HoldTheLinePlanArmorDamageScalar', 1),
          sightScalar: m.num('SearchAndDestroyPlanSightRangeScalar', 1),
          centerSightScalar: m.num('StrategyCenterSearchAndDestroySightRangeScalar', 1),
          centerDetects: m.bool('StrategyCenterSearchAndDestroyDetectsStealth', false),
          centerHealthScalar: m.num('StrategyCenterHoldTheLineMaxHealthScalar', 1),
        };
      })(),
      detectorInitiallyDisabled: b.modules('StealthDetectorUpdate').some((d) => !d.get('ExtraRequiredKindOf') && d.bool('InitiallyDisabled', false)),
      repairDock: b.modules('RepairDockUpdate')[0] ? { framesForFullHeal: Math.max(1, engineFrames(b.modules('RepairDockUpdate')[0]!.num('TimeForFullHeal', 1))) } : undefined,
      slaved: (() => {
        const m = b.modules('SlavedUpdate')[0];
        if (!m) return undefined;
        const ef = (k: string): number => Math.ceil((m.num(k, 0) * 30) / 1000);
        return {
          guardMax: m.num('GuardMaxRange', 0),
          guardWander: m.num('GuardWanderRange', 0),
          attackRange: m.num('AttackRange', 0),
          attackWander: m.num('AttackWanderRange', 0),
          scoutRange: m.num('ScoutRange', 0),
          scoutWander: m.num('ScoutWanderRange', 0),
          repairMinAlt: m.num('RepairMinAltitude', 0),
          repairMaxAlt: m.num('RepairMaxAltitude', 0),
          repairRate: m.num('RepairRatePerSecond', 0),
          repairBelow: m.num('RepairWhenBelowHealth%', 0),
          readyMin: ef('RepairMinReadyTime'),
          readyMax: ef('RepairMaxReadyTime'),
          weldMin: ef('RepairMinWeldTime'),
          weldMax: ef('RepairMaxWeldTime'),
          spottingDist: m.num('DistToTargetToGrantRangeBonus', 0),
        };
      })(),
      upgradeDies: b.modules('UpgradeDie').map((m) => (m.get('UpgradeToRemove') ?? '').trim().split(/\s+/)[0] ?? '').filter(Boolean),
      spyVision: b.modules('SpyVisionUpdate').map((m) => ({
        kinds: (m.get('SpyOnKindof') ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean),
        needsUpgrade: m.bool('NeedsUpgrade', false),
        trigger: m.get('TriggeredBy')?.trim(),
        selfPowered: m.bool('SelfPowered', false),
        duration: msToFrames(m.num('SelfPoweredDuration', 0)),
        interval: msToFrames(m.num('SelfPoweredInterval', 0)),
      })),
      spyPower: (() => {
        const m = b.modules('SpyVisionSpecialPower')[0];
        return m
          ? {
              power: (m.get('SpecialPowerTemplate') ?? '').trim(),
              base: msToFrames(m.num('BaseDuration', 0)),
              bonus: msToFrames(m.num('BonusDurationPerCaptured', 0)),
              max: msToFrames(m.num('MaxDuration', 0)),
            }
          : undefined;
      })(),
      assist: (() => {
        const m = b.modules('AssistedTargetingUpdate')[0];
        if (!m) return undefined;
        const slot = (m.get('AssistingWeaponSlot') ?? 'PRIMARY').trim().toUpperCase();
        return {
          clip: m.num('AssistingClipSize', 1),
          slot: slot === 'SECONDARY' ? 1 : slot === 'TERTIARY' ? 2 : 0,
          laserFrom: m.get('LaserFromAssisted')?.trim(),
          laserTo: m.get('LaserToTarget')?.trim(),
        };
      })(),
      horde: (() => {
        const m = b.modules('HordeUpdate')[0];
        if (!m || !/HORDE/i.test(m.get('Action') ?? 'HORDE')) return undefined;
        return {
          updateFrames: msToFrames(m.num('UpdateRate', 1000)),
          kindOf: (m.get('KindOf') ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean),
          count: m.num('Count', 2),
          radius: m.num('Radius', 0),
          rubOff: m.num('RubOffRadius', 20),
          alliesOnly: m.bool('AlliesOnly', true),
          exactMatch: m.bool('ExactMatch', false),
          allowedNationalism: m.bool('AllowedNationalism', true),
        };
      })(),
      crusherLevel: b.num('CrusherLevel', 0),
      crushableLevel: b.num('CrushableLevel', 255),
      squishable: b.modules('SquishCollide').length > 0,
      flammable: (() => {
        const m = b.modules('FlammableUpdate')[0];
        if (!m) return undefined;
        const sp = b.modules('FireSpreadUpdate')[0];
        return {
          limit: m.num('FlameDamageLimit', 20),
          expiration: engineFrames(m.num('FlameDamageExpiration', 2000)),
          aflame: engineFrames(m.num('AflameDuration', 0)),
          burnedDelay: engineFrames(m.num('BurnedDelay', 0)),
          damageDelay: engineFrames(m.num('AflameDamageDelay', 0)),
          damageAmount: m.num('AflameDamageAmount', 0),
          spread: sp ? { min: engineFrames(sp.num('MinSpreadDelay', 0)), max: engineFrames(sp.num('MaxSpreadDelay', 0)), range: sp.num('SpreadTryRange', 0) } : undefined,
        };
      })(),
      poisoned: (() => {
        const m = b.modules('PoisonedBehavior')[0];
        return m ? { interval: engineFrames(m.num('PoisonDamageInterval', 0)), duration: engineFrames(m.num('PoisonDuration', 0)) } : undefined;
      })(),
      pointDefense: (() => {
        const m = b.modules('PointDefenseLaserUpdate')[0];
        const weapon = m ? this.weapon(m.get('WeaponTemplate')?.trim()) : undefined;
        if (!m || !weapon) return undefined;
        const kinds = (v: string | undefined): string[] => (v ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean);
        return {
          weapon,
          primary: kinds(m.get('PrimaryTargetTypes')),
          secondary: kinds(m.get('SecondaryTargetTypes')),
          scanFrames: msToFrames(m.num('ScanRate', 0)),
          scanRange: m.num('ScanRange', 0),
          velocityFactor: m.num('PredictTargetVelocityFactor', 0),
        };
      })(),
      geometryDamage: (() => {
        const m = b.modules('StickyBombUpdate')[0];
        const weapon = this.weapon(m?.get('GeometryBasedDamageWeapon')?.trim());
        return weapon ? { weapon, fx: m?.get('GeometryBasedDamageFX')?.trim() } : undefined;
      })(),
      transportSlots: b.num('TransportSlotCount', 0),
      repairRate: (b.modules('DozerAIUpdate')[0] ?? b.modules('WorkerAIUpdate')[0])?.num('RepairHealthPercentPerSecond', 0) ?? 0,
      baseRegen: b.modules('BaseRegenerateUpdate').length > 0,
      autoHeal: (() => {
        const m = b.modules('AutoHealBehavior')[0];
        return m
          ? {
              amount: m.num('HealingAmount', 0),
              delayFrames: Math.max(1, msToFrames(m.num('HealingDelay', 1000))),
              startsActive: m.bool('StartsActive', false),
              radius: m.num('Radius', 0),
              kindOf: (m.get('KindOf') ?? '').trim().split(/\s+/).filter(Boolean),
              singleBurst: m.bool('SingleBurst', false),
              startDelayFrames: msToFrames(m.num('StartHealingDelay', 0)),
            }
          : undefined;
      })(),
      minefieldGen: b.modules('GenerateMinefieldBehavior').map((m) => {
        const gd = this.rules.get('GameData', '');
        const pct = (k: string, d: number): number => {
          const v = m.get(k);
          return v === undefined ? d : parseFloat(v) / (v.includes('%') ? 100 : 1);
        };
        return {
          mine: (m.get('MineName') ?? '').trim(),
          upgradedMine: m.get('UpgradedMineName')?.trim(),
          onDeath: m.bool('GenerateOnlyOnDeath', false),
          borderOnly: m.bool('BorderOnly', true),
          smartBorder: m.bool('SmartBorder', false),
          smartBorderSkipInterior: m.bool('SmartBorderSkipInterior', true),
          alwaysCircular: m.bool('AlwaysCircular', false),
          upgradable: m.bool('Upgradable', false),
          distance: m.num('DistanceAroundObject', gd?.num('StandardMinefieldDistance', 40) ?? 40),
          density: m.num('MinesPerSquareFoot', gd?.num('StandardMinefieldDensity', 0.004) ?? 0.004),
          jitter: pct('RandomJitter', 0),
          skipUnderStructure: pct('SkipIfThisMuchUnderStructure', 0.33),
        };
      }),
      demoTrap: (() => {
        const m = b.modules('DemoTrapUpdate')[0];
        if (!m) return undefined;
        return {
          detonationSlot: slotIndex(m.get('DetonationWeaponSlot')),
          proximitySlot: slotIndex(m.get('ProximityModeWeaponSlot')),
          manualSlot: slotIndex(m.get('ManualModeWeaponSlot')),
          defaultProximity: m.bool('DefaultProximityMode', false),
          range: m.num('TriggerDetonationRange', 0),
          ignoreKinds: (m.get('IgnoreTargetTypes') ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean),
          friendlyDetonation: m.bool('AutoDetonationWithFriendsInvolved', false),
          scanFrames: engineFrames(m.num('ScanRate', 0)),
        };
      })(),
      minefield: (() => {
        const m = b.modules('MinefieldBehavior')[0];
        if (!m) return undefined;
        const by = (m.get('DetonatedBy') ?? 'ENEMIES NEUTRAL').toUpperCase();
        const pct = m.get('DegenPercentPerSecondAfterCreatorDies');
        return {
          weapon: m.get('DetonationWeapon')?.trim(),
          detonatedBy: { allies: /\bALLIES\b/.test(by), enemies: /\bENEMIES\b/.test(by), neutral: /\bNEUTRAL\b/.test(by) },
          virtualMines: Math.max(1, m.num('NumVirtualMines', 1)),
          regenerates: m.bool('Regenerates', false),
          stopsRegenAfterCreatorDies: m.bool('StopsRegenAfterCreatorDies', true),
          workersDetonate: m.bool('WorkersDetonate', false),
          creatorDeathCheckFrames: Math.max(1, engineFrames(m.num('CreatorDeathCheckRate', 1000))),
          repeatDetonateMoveThresh: m.num('RepeatDetonateMoveThresh', 1),
          drainPerSecond: pct === undefined ? 0 : parseFloat(pct) / (pct.includes('%') ? 100 : 1),
        };
      })(),
      block: b,
    };
  }
}

function compileWeapon(name: string, b: RuleBlock): WeaponTemplate {
  const speed = b.num('WeaponSpeed', 999999);
  const projectile = b.get('ProjectileObject');
  const explicitAnti = ['AntiGround', 'AntiAirborneVehicle', 'AntiAirborneInfantry'].some((k) => b.get(k) !== undefined);
  return {
    name,
    damage: b.num('PrimaryDamage'),
    radius: b.num('PrimaryDamageRadius'),
    radiusAffects: new Set((b.get('RadiusDamageAffects') ?? 'ALLIES ENEMIES NEUTRALS').trim().toUpperCase().split(/\s+/)),
    secondaryDamage: b.num('SecondaryDamage'),
    scatterRadius: b.num('ScatterRadius', 0),
    scatterVsInfantry: b.num('ScatterRadiusVsInfantry', 0),
    scatterTargets: b.all('ScatterTarget').map((v) => {
      const c = parseCoord(v);
      return [c.x, c.y] as [number, number];
    }),
    scatterTargetScalar: b.num('ScatterTargetScalar', 0),
    aimDelta: (b.num('AcceptableAimDelta', 0) * Math.PI) / 180,
    preAttackFrames: msToFrames(b.num('PreAttackDelay', 0)),
    preAttackType: ((b.get('PreAttackType') ?? 'PER_SHOT').trim().toUpperCase() as 'PER_SHOT' | 'PER_ATTACK' | 'PER_CLIP'),
    // WEAPON_KILLS_SELF only kills a shooter caught in its own blast (or a radius-less weapon):
    // always true for terrorists / bomb trucks, never for the Nuke Cannon (range 350, blast 60).
    dieOnDetonate: b.bool('DieOnDetonate', false),
    suicide: killsSelf(b),
    suicideBlast: killsSelf(b) && /\b(ENEMIES|ALLIES|NEUTRALS)\b/i.test(b.get('RadiusDamageAffects') ?? ''),
    fireOcl: b.get('FireOCL')?.trim(),
    detonationOcl: b.get('ProjectileDetonationOCL')?.trim(),
    secondaryRadius: b.num('SecondaryDamageRadius'),
    range: b.num('AttackRange', 100),
    minRange: b.num('MinimumAttackRange'),
    damageType: (b.get('DamageType') ?? 'EXPLOSION').trim().toUpperCase(),
    damageStatus: b.get('DamageStatusType')?.trim().toUpperCase(),
    speed: speed >= 99999 ? Infinity : speed,
    delayFrames: msToFrames(b.num('DelayBetweenShots', 1000)),
    suspendFxFrames: msToFrames(b.num('SuspendFXDelay', 0)),
    delayMaxFrames: /Max:\s*([\d.]+)/i.test(b.get('DelayBetweenShots') ?? '') ? msToFrames(Number(/Max:\s*([\d.]+)/i.exec(b.get('DelayBetweenShots')!)![1])) : undefined,
    clipSize: b.num('ClipSize'),
    showsAmmoPips: b.bool('ShowsAmmoPips', false),
    clipReloadFrames: msToFrames(b.num('ClipReloadTime')),
    autoReload: ((b.get('AutoReloadsClip') ?? 'YES').trim().toUpperCase() as 'YES' | 'NO' | 'RETURN_TO_BASE'),
    // WeaponTemplate: m_antiMask starts as WEAPON_ANTI_GROUND; only `AntiGround = No` clears it.
    antiGround: b.bool('AntiGround', true),
    antiMine: b.bool('AntiMine', false),
    continueAttackRange: b.num('ContinueAttackRange'),
    antiAir: b.bool('AntiAirborneVehicle', false),
    antiAirInfantry: b.bool('AntiAirborneInfantry', false),
    antiParachute: b.bool('AntiParachute', false),
    antiSmallMissile: b.bool('AntiSmallMissile', false),
    antiBallisticMissile: b.bool('AntiBallisticMissile', false),
    antiProjectile: b.bool('AntiProjectile', false),
    projectile: projectile && !/^none$/i.test(projectile) ? projectile : undefined,
    fireFx: b.get('FireFX'),
    detonationFx: b.get('ProjectileDetonationFX'),
    fireSound: b.get('FireSound'),
    deathType: (b.get('DeathType') ?? 'NORMAL').trim().toUpperCase(),
    recoil: b.num('WeaponRecoil', 0),
    bonuses: weaponBonuses(b),
    exhaust: b.get('ProjectileExhaust')?.trim(),
    minSpeed: b.num('MinWeaponSpeed', 999999),
    allowGarrison: b.bool('AllowAttackGarrisonedBldgs', false),
    streamName: b.get('ProjectileStreamName')?.trim(),
    requestAssist: b.num('RequestAssistRange', 0),
    shockWave: b.num('ShockWaveAmount', 0) > 0 && b.num('ShockWaveRadius', 0) > 0 ? { amount: b.num('ShockWaveAmount'), radius: b.num('ShockWaveRadius'), taper: b.num('ShockWaveTaperOff', 0) } : undefined,
    laserName: b.get('LaserName')?.trim(),
    laserBone: b.get('LaserBoneName')?.trim(),
    historic:
      b.num('HistoricBonusCount', 0) > 0 && b.get('HistoricBonusWeapon')
        ? {
            count: b.num('HistoricBonusCount'),
            frames: msToFrames(b.num('HistoricBonusTime', 0)),
            radius: b.num('HistoricBonusRadius', 0),
            weapon: b.get('HistoricBonusWeapon')!.trim(),
          }
        : undefined,
    minPitch: (b.num('MinTargetPitch', -90) * Math.PI) / 180,
    maxPitch: (b.num('MaxTargetPitch', 90) * Math.PI) / 180,
    shotsPerBarrel: Math.max(1, b.num('ShotsPerBarrel', 1)),
    leech: b.bool('LeechRangeWeapon', false),
    veterancyFireFx: levelTable(b.all('VeterancyFireFX')),
    veterancyExhaust: levelTable(b.all('VeterancyProjectileExhaust')),
    continuousOne: b.num('ContinuousFireOne', 0),
    continuousTwo: b.num('ContinuousFireTwo', 0),
    continuousCoast: msToFrames(b.num('ContinuousFireCoast', 0)),
    reloadWhenIdle: msToFrames(b.num('AutoReloadWhenIdle', 0)),
    fireSoundLoop: b.num('FireSoundLoopTime', 0),
    scaleSpeed: b.bool('ScaleWeaponSpeed', false),
    collide: new Set((b.get('ProjectileCollidesWith') ?? 'STRUCTURES').trim().toUpperCase().split(/\s+/)),
  };
}

/** `VeterancyFireFX = HEROIC FX_Name` lines keyed by level. */
function levelTable(lines: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of lines) {
    const [level, value] = line.trim().split(/\s+/);
    if (level && value) out.set(level.toUpperCase(), value);
  }
  return out;
}

/** Engine frames (30 Hz) of an INI duration in ms. */
const engineFrames = (ms: number): number => Math.ceil((ms * 30) / 1000);

function projectileFlight(b: RuleBlock): ProjectileFlight | undefined {
  const pct = (m: RuleBlock, key: string): number => {
    const v = m.get(key);
    return v === undefined ? 0 : parseFloat(v) / (v.includes('%') ? 100 : 1);
  };
  const dumb = b.modules('DumbProjectileBehavior')[0];
  if (dumb) {
    return {
      kind: 'dumb',
      firstHeight: dumb.num('FirstHeight', 0),
      secondHeight: dumb.num('SecondHeight', 0),
      firstIndent: pct(dumb, 'FirstPercentIndent'),
      secondIndent: pct(dumb, 'SecondPercentIndent'),
      lifespan: engineFrames(dumb.num('MaxLifespan', 10000)),
      adjustPerFrame: dumb.num('FlightPathAdjustDistPerSecond', 0) / 30,
      detonateCallsKill: dumb.bool('DetonateCallsKill', false),
    };
  }
  const missile = b.modules('MissileAIUpdate')[0];
  if (missile) {
    return {
      kind: 'missile',
      follow: missile.bool('TryToFollowTarget', true),
      fuel: engineFrames(missile.num('FuelLifetime', 0)),
      ignition: engineFrames(missile.num('IgnitionDelay', 0)),
      initialVelocity: missile.num('InitialVelocity', 0) / 30,
      noTurnDistance: missile.num('DistanceToTravelBeforeTurning', 0),
      diveDistance: missile.num('DistanceToTargetBeforeDiving', 0),
      lockDistance: missile.num('DistanceToTargetForLock', 75),
      useWeaponSpeed: missile.bool('UseWeaponSpeed', false),
      detonateOnNoFuel: missile.bool('DetonateOnNoFuel', false),
      // The default is 3 frames (not ms): just long enough for the contrail to catch up.
      jamScatter: missile.num('DistanceScatterWhenJammed', 75),
      killSelfDelay: missile.get('KillSelfDelay') === undefined ? 3 : engineFrames(missile.num('KillSelfDelay')),
    };
  }
  return undefined;
}

/** Parses `WeaponBonus = PLAYER_UPGRADE DAMAGE 125%` lines into per-condition multipliers. */
function weaponBonuses(b: RuleBlock): Map<string, { damage: number; range: number; rate: number }> {
  const out = new Map<string, { damage: number; range: number; rate: number }>();
  for (const line of b.all('WeaponBonus')) {
    const [condition, field, value] = line.trim().split(/\s+/);
    if (!condition || !field || !value) {
      continue;
    }
    const entry = out.get(condition.toUpperCase()) ?? { damage: 1, range: 1, rate: 1 };
    const factor = parseNumber(value);
    if (/^DAMAGE$/i.test(field)) entry.damage = factor;
    else if (/^RANGE$/i.test(field)) entry.range = factor;
    else if (/^RATE_OF_FIRE$/i.test(field)) entry.rate = factor;
    out.set(condition.toUpperCase(), entry);
  }
  return out;
}

/** TransportContain / GarrisonContain behaviour data. */
function compileContainer(b: RuleBlock): ContainerTemplate | undefined {
  const internet = b.modules('InternetHackContain')[0];
  const riderChange = b.modules('RiderChangeContain')[0];
  const transport = b.modules('TransportContain')[0] ?? b.modules('OverlordContain')[0] ?? b.modules('HelixContain')[0] ?? riderChange ?? internet;
  const overlord = b.modules('OverlordContain').length > 0;
  const garrison = b.modules('GarrisonContain')[0];
  const tunnel = b.modules('TunnelContain')[0];
  const heal = b.modules('HealContain')[0];
  if (heal) {
    return {
      kind: 'heal',
      slots: heal.num('ContainMax', 10),
      allowKinds: (heal.get('AllowInsideKindOf') ?? 'INFANTRY').trim().split(/\s+/).filter(Boolean).map((k) => k.toUpperCase()),
      forbidKinds: [],
      passengersFire: false,
      damageToPassengers: 0,
      initialPayload: undefined,
      internetHack: false,
      immuneToClear: true,
      framesForFullHeal: engineFrames(heal.num('TimeForFullHeal', 0)),
      overlord: false,
    };
  }
  if (tunnel) {
    return {
      kind: 'tunnel',
      // GameData MaxTunnelCapacity is applied by the game (player-wide).
      slots: 10,
      allowKinds: [],
      forbidKinds: ['AIRCRAFT'],
      passengersFire: false,
      damageToPassengers: 0,
      initialPayload: undefined,
      internetHack: false,
      immuneToClear: true,
      framesForFullHeal: Math.ceil((tunnel.num('TimeForFullHeal', 1000) * 30) / 1000),
      overlord: false,
    };
  }
  const m = transport ?? garrison;
  if (!m) {
    return undefined;
  }
  const kinds = (key: string): string[] => (m.get(key) ?? '').trim().split(/\s+/).filter(Boolean).map((k) => k.toUpperCase());
  const payload = m.get('InitialPayload')?.trim().split(/\s+/);
  return {
    kind: transport ? 'transport' : 'garrison',
    slots: transport ? m.num('Slots', 1) : m.num('ContainMax', 10),
    exitDelay: engineFrames(m.num('ExitDelay', 0)),
    enterSound: m.get('EnterSound')?.trim(),
    exitSound: m.get('ExitSound')?.trim(),
    allowKinds: garrison && !transport ? ['INFANTRY'] : kinds('AllowInsideKindOf'),
    forbidKinds: kinds('ForbidInsideKindOf'),
    passengersFire: garrison && !transport ? true : m.bool('PassengersAllowedToFire', false),
    damageToPassengers: transport ? m.num('DamagePercentToUnits', 1) : 0,
    initialPayload: payload?.[0]
      ? { template: payload[0], count: Number(payload[1] ?? 1) || 1 }
      : m.get('PayloadTemplateName')
        ? { template: m.get('PayloadTemplateName')!.trim(), count: 1 }
        : undefined,
    internetHack: internet !== undefined,
    immuneToClear: garrison && !transport ? garrison.bool('ImmuneToClearBuildingAttacks', false) : true,
    framesForFullHeal: 0,
    overlord,
    regenPerSec: (() => {
      const v = m.get('HealthRegen%PerSec');
      return v === undefined ? 0 : parseFloat(v) / 100;
    })(),
    ...(riderChange
      ? {
          riders: [1, 2, 3, 4, 5, 6, 7, 8].flatMap((i) => {
            const [template, modelFlag, weaponFlag, , commandSet] = (riderChange.get(`Rider${i}`) ?? '').trim().split(/\s+/);
            return template && modelFlag && weaponFlag && commandSet ? [{ template, modelFlag: modelFlag.toUpperCase(), weaponFlag: weaponFlag.toUpperCase(), commandSet }] : [];
          }),
          scuttleFrames: Math.ceil((riderChange.num('ScuttleDelay', 0) * SIM_HZ) / 1000),
          scuttleState: riderChange.get('ScuttleStatus')?.trim().toUpperCase(),
        }
      : {}),
  };
}

function numberList(value: string | undefined, fallback: number[]): number[] {
  const nums = (value ?? '').trim().split(/\s+/).filter(Boolean).map(Number).filter((n) => !Number.isNaN(n));
  return nums.length ? nums : fallback;
}
