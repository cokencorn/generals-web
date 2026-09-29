import * as THREE from 'three';
import type { W3DHierarchy } from './types.ts';

/** Derived, cached data for an HTREE. */
export interface HierarchyInfo {
  source: W3DHierarchy;
  /** Object3D names (sanitised lowercase pivot names) — also used as animation track targets. */
  names: string[];
  /** Pivot base-pose local transforms. */
  local: { position: THREE.Vector3; quaternion: THREE.Quaternion }[];
  /** Base-pose transforms relative to the model root. */
  world: THREE.Matrix4[];
  /** Inverses of `world`, used as skeleton bone inverses. */
  boneInverses: THREE.Matrix4[];
}

/** Object3D name for a pivot: lowercase, safe for PropertyBinding track paths. */
export function pivotObjectName(name: string): string {
  return THREE.PropertyBinding.sanitizeNodeName(name.toLowerCase());
}

/** Name of the per-pivot container that holds rigid meshes and receives visibility tracks. */
export function visibilityNodeName(pivotName: string): string {
  return `${pivotName}__vis`;
}

export function buildHierarchyInfo(h: W3DHierarchy): HierarchyInfo {
  const names: string[] = [];
  const local: HierarchyInfo['local'] = [];
  const world: THREE.Matrix4[] = [];
  const boneInverses: THREE.Matrix4[] = [];
  const one = new THREE.Vector3(1, 1, 1);
  h.pivots.forEach((p, i) => {
    names.push(pivotObjectName(p.name));
    const position = new THREE.Vector3(...p.translation);
    const quaternion = new THREE.Quaternion(...p.rotation).normalize();
    local.push({ position, quaternion });
    const m = new THREE.Matrix4().compose(position, quaternion, one);
    const parent = p.parent >= 0 && p.parent < i ? world[p.parent] : undefined;
    world.push(parent ? parent.clone().multiply(m) : m);
    boneInverses.push(world[i]!.clone().invert());
  });
  return { source: h, names, local, world, boneInverses };
}
