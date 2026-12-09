/**
 * Bakes the "pristine" (state animation pose) positions of logic-relevant bones for the sim, which cannot
 * load models itself: dock points (DockStart / DockAction / DockEnd / DockWaitingNN) and
 * airfield layout bones (Runway*, Parking*, ...), in object space; and projectile launch points
 * (Weapon::positionProjectileForLaunch) of the default condition state's WeaponLaunchBone /
 * WeaponFireFXBone, one per barrel: `launch.<slot>.<n>`, or `launchturret.<slot>.<n>` when the
 * bone rides the turret (then `turretpivot` is the turret bone).
 *   build/bones.json – { objectName: { boneName(lowercase): [x, y, z] } }
 *
 * Usage: node tools/asset-pipeline/src/build-bones.ts
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { RuleBlock } from '../../../packages/sim/src/rules.ts';
import { parseDrawModules, bestState } from '../../../packages/client/src/drawable/draw-module.ts';
import { parseW3D } from '../../../packages/client/src/w3d/parse.ts';
import { AnimChannel, type W3DAnimation, type W3DFile, type W3DHierarchy } from '../../../packages/client/src/w3d/types.ts';

const ASSETS = join(homedir(), 'Documents/generals-assets');
const VFS = join(ASSETS, 'vfs');
const BUILD = join(ASSETS, 'build');
type Node = [string, string] | [string, string, Node[]];
const rules = JSON.parse(readFileSync(join(BUILD, 'mvp-rules.json'), 'utf8')) as Record<string, Record<string, Node[]>>;

/** Behaviour modules whose logic reads bones from the object's model. */
const BONE_MODULES = /DockUpdate$|^ParkingPlaceBehavior$|^FlightDeckBehavior$|^SpawnPointProductionExitUpdate$/i;
const BONE_NAMES = /^(dock|runway|parking|heli|tower|landing|spawnpoint)/i;
/**
 * Bones whose facing the logic also needs: `<bone>.yaw` = [yaw, 0, 0]. SpawnPointProductionExitUpdate
 * orients spawns; ParkingPlaceBehavior::buildInfo reads the parking and hangar bones' Z rotation
 * (parking orientation, and the hangar facing new aircraft are created with).
 */
const YAW_BONES = /^spawnpoint|^runway\d+park(ing)?\d+(han)?$|^helipark/i;

const files = new Map<string, W3DFile | null>();
function w3d(name: string): W3DFile | null {
  const key = name.toLowerCase();
  if (!files.has(key)) {
    const path = [join(VFS, 'art/w3d', `${key}.w3d`)].find((p) => existsSync(p));
    let file: W3DFile | null = null;
    try {
      file = path ? parseW3D(new Uint8Array(readFileSync(path)).buffer) : null;
    } catch {
      file = null;
    }
    files.set(key, file);
  }
  return files.get(key)!;
}

function hierarchyOf(model: string): W3DHierarchy | undefined {
  const file = w3d(model);
  if (!file) return undefined;
  if (file.hierarchies[0]) return file.hierarchies[0];
  const name = file.hlods[0]?.hierarchyName;
  return name ? w3d(name)?.hierarchies[0] : undefined;
}

type V3 = [number, number, number];
type Q = [number, number, number, number];
const rotate = (q: Q, v: V3): V3 => {
  const [x, y, z, w] = q;
  const [vx, vy, vz] = v;
  const ix = w * vx + y * vz - z * vy;
  const iy = w * vy + z * vx - x * vz;
  const iz = w * vz + x * vy - y * vx;
  const iw = -x * vx - y * vy - z * vz;
  return [ix * w + iw * -x + iy * -z - iz * -y, iy * w + iw * -y + iz * -x - ix * -z, iz * w + iw * -z + ix * -y - iy * -x];
};
const mul = (a: Q, b: Q): Q => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];

/** Pivot names that are `name` or one of its ancestors' descendants (lowercase). */
function descendsFrom(h: W3DHierarchy, bone: string, ancestor: string): boolean {
  let i = h.pivots.findIndex((p) => p.name.toLowerCase() === bone);
  while (i >= 0) {
    if (h.pivots[i]!.name.toLowerCase() === ancestor) return true;
    const parent = h.pivots[i]!.parent;
    i = parent >= 0 && parent < i ? parent : -1;
  }
  return false;
}

/** Object-space position of every pivot (parent * T * R chain, like HTreeClass base pose). */
function pivotPositions(h: W3DHierarchy, yaws?: Map<string, number>, dirs?: Map<string, V3>, anim?: W3DAnimation, finalFrame = false): Map<string, V3> {
  const world: Array<{ p: V3; q: Q }> = [];
  const out = new Map<string, V3>();
  const frame = finalFrame && anim ? Math.max(0, anim.numFrames - 1) : 0;
  // An animation's pristine frame (HAnim: base translation + base rotation * channel offset; rotation base * channel).
  const offset = new Map<number, V3>();
  const turn = new Map<number, Q>();
  for (const ch of anim?.channels ?? []) {
    if (ch.type === AnimChannel.Q && ch.vectorLen === 4) turn.set(ch.pivot, [ch.data[frame * 4]!, ch.data[frame * 4 + 1]!, ch.data[frame * 4 + 2]!, ch.data[frame * 4 + 3]!]);
    else if (ch.type <= AnimChannel.Z) {
      const v = offset.get(ch.pivot) ?? [0, 0, 0];
      v[ch.type] = ch.data[frame]!;
      offset.set(ch.pivot, v);
    }
  }
  h.pivots.forEach((pivot, i) => {
    const parent = pivot.parent >= 0 && pivot.parent < i ? world[pivot.parent]! : { p: [0, 0, 0] as V3, q: [0, 0, 0, 1] as Q };
    const baseQ = pivot.rotation as Q;
    const off = offset.get(i);
    const local: V3 = off ? (() => { const r = rotate(baseQ, off); return [pivot.translation[0]! + r[0], pivot.translation[1]! + r[1], pivot.translation[2]! + r[2]] as V3; })() : (pivot.translation as V3);
    const t = rotate(parent.q, local);
    const p: V3 = [parent.p[0] + t[0], parent.p[1] + t[1], parent.p[2] + t[2]];
    const q = mul(parent.q, turn.has(i) ? mul(baseQ, turn.get(i)!) : baseQ);
    world.push({ p, q });
    out.set(pivot.name.toLowerCase(), p);
    yaws?.set(pivot.name.toLowerCase(), Math.atan2(2 * (q[3] * q[2] + q[0] * q[1]), 1 - 2 * (q[1] * q[1] + q[2] * q[2])));
    dirs?.set(pivot.name.toLowerCase(), rotate(q, [1, 0, 0]));
  });
  return out;
}

const field = (nodes: Node[] | undefined, key: string): string | undefined =>
  nodes?.findLast((n) => n.length === 2 && n[0].toLowerCase() === key.toLowerCase())?.[1];

interface DefaultState {
  model: string;
  anim: string | undefined;
  finalFrame: boolean;
  /** slot (lowercase) → bone name (lowercase) */
  launch: Map<string, string>;
  turret: string | undefined;
}

/** The first W3D draw module's default condition state: model, weapon launch bones, turret. */
function defaultState(object: Node[]): DefaultState | undefined {
  for (const n of object) {
    if (n.length !== 3 || n[0] !== 'Draw' || !/^W3D/i.test(n[1])) continue;
    // `DefaultConditionState`, or the equivalent `ConditionState = NONE`.
    const def = n[2].find(
      (c): c is [string, string, Node[]] =>
        c.length === 3 && (/^DefaultConditionState$/i.test(c[0]) || (/^ConditionState$/i.test(c[0]) && /^\s*(none)?\s*$/i.test(c[1]))),
    );
    const model = field(def?.[2], 'Model')?.trim().split(/\s+/)[0];
    if (!model || /^none$/i.test(model)) continue;
    const launch = new Map<string, string>();
    // Module-level lines are defaults; the state's own lines override them.
    for (const nodes of [n[2], def?.[2] ?? []]) {
      for (const key of ['WeaponFireFXBone', 'WeaponLaunchBone']) {
        for (const line of nodes.filter((x) => x.length === 2 && x[0].toLowerCase() === key.toLowerCase())) {
          const [slot, bone] = String(line[1]).trim().split(/\s+/);
          if (slot && bone && !/^none$/i.test(bone)) launch.set(slot.toLowerCase(), bone.toLowerCase());
        }
      }
    }
    const turret = field(def?.[2], 'Turret') ?? field(n[2], 'Turret');
    const firstAnim = (nodes: Node[] | undefined) => nodes?.find((x) => x.length === 2 && /^(IdleAnimation|Animation)$/i.test(x[0]))?.[1].trim().split(/\s+/)[0];
    const finalFrame = /PRISTINE_BONE_POS_IN_FINAL_FRAME/i.test(field(def?.[2], 'Flags') ?? '');
    return { model, anim: firstAnim(def?.[2]), finalFrame, launch, turret: turret?.trim().toLowerCase() };
  }
  return undefined;
}

/** Launch bones of one slot: the exact name, else numbered barrels (`<name>01`, `<name>02`...). */
function barrels(positions: Map<string, V3>, bone: string): string[] {
  if (positions.has(bone)) return [bone];
  return [...positions.keys()].filter((k) => k.startsWith(bone) && /^\d+$/.test(k.slice(bone.length))).sort();
}

function animationOf(name: string | undefined): W3DAnimation | undefined {
  if (!name) return undefined;
  const short = name.split('.').pop()!;
  const file = w3d(short) ?? w3d(name.split('.')[0]!);
  return file?.animations.find((a) => a.name.toLowerCase() === short.toLowerCase()) ?? file?.animations[0];
}

const out: Record<string, Record<string, V3>> = {};
for (const [name, object] of Object.entries(rules.Object ?? {})) {
  const needsBones = object.some((n) => n.length === 3 && /^Behavior$/i.test(n[0]) && BONE_MODULES.test(n[1].split(/\s+/)[0] ?? ''));
  const hasWeapons = object.some((n) => n.length === 3 && (/^WeaponSet$/i.test(n[0]) || (n[0] === 'Behavior' && /^MissileLauncherBuildingUpdate\b/i.test(n[1]))));
  const state = needsBones || hasWeapons ? defaultState(object) : undefined;
  const h = state ? hierarchyOf(state.model) : undefined;
  if (!h || !state) continue;
  const round = (p: V3): V3 => p.map((v) => Math.round(v * 100) / 100) as V3;
  const yaws = new Map<string, number>();
  const dirs = new Map<string, V3>();
  const positions = pivotPositions(h, yaws, dirs, animationOf(state.anim), state.finalFrame);
  const bones: Record<string, V3> = {};
  if (needsBones) {
    for (const [bone, p] of positions) {
      if (BONE_NAMES.test(bone)) bones[bone] = round(p);
      if (YAW_BONES.test(bone)) bones[`${bone}.yaw`] = round([yaws.get(bone) ?? 0, 0, 0]);
    }
  }
  const module = parseDrawModules(new RuleBlock(object)).find((m) => bestState(m, new Set())?.model?.toLowerCase() === state.model.toLowerCase());
  for (const [slot, letter] of [['PRIMARY', 'A'], ['SECONDARY', 'B'], ['TERTIARY', 'C']]) {
    const firing = module && bestState(module, new Set(['ATTACKING', `USING_WEAPON_${letter}`, `FIRING_${letter}`, 'DOOR_1_WAITING_OPEN']));
    const bone = (firing?.launchBone.get(slot!) ?? firing?.fireFxBone.get(slot!) ?? state.launch.get(slot!.toLowerCase()))?.toLowerCase();
    if (!bone) continue;
    const firingH = firing?.model ? hierarchyOf(firing.model) : undefined;
    const usedH = firingH ?? h;
    const fireDirs = new Map<string, V3>();
    const firePositions = firing ? pivotPositions(usedH, undefined, fireDirs, animationOf(firing.animations[0]), firing.flags.has('PRISTINE_BONE_POS_IN_FINAL_FRAME')) : positions;
    const turret = firing?.turret?.toLowerCase() ?? state.turret;
    barrels(firePositions, bone).forEach((b, i) => {
      const onTurret = !!turret && firePositions.has(turret) && descendsFrom(usedH, b, turret);
      const key = `${onTurret ? 'launchturret' : 'launch'}.${slot!.toLowerCase()}.${i}`;
      bones[key] = round(firePositions.get(b)!);
      bones[`${key}.dir`] = round(fireDirs.get(b) ?? dirs.get(b) ?? [1, 0, 0]);
      if (onTurret) bones.turretpivot = round(firePositions.get(turret!)!);
    });
  }
  if (Object.keys(bones).length) out[name] = bones;
}
writeFileSync(join(BUILD, 'bones.json'), JSON.stringify(out));
console.log(`${Object.keys(out).length} objects with logic bones → ${join(BUILD, 'bones.json')}`);
console.log('AmericaVehicleTomahawk', JSON.stringify(out.AmericaVehicleTomahawk));
console.log('AmericaTankCrusader', JSON.stringify(out.AmericaTankCrusader));
console.log('ChinaInfantryTankHunter', JSON.stringify(out.ChinaInfantryTankHunter));
