import * as THREE from 'three';
import { bridgeAt, type GameMap, type MapBridge } from '@gw/sim/map.ts';
import type { W3DAssetManager } from './w3d/index.ts';

/**
 * W3DBridgeBuffer: each map bridge is its model's BRIDGE_LEFT end, as many BRIDGE_SPAN
 * sections as fit, and BRIDGE_RIGHT, stretched along the line between the two bridge points
 * (W3DBridge::getIndicesNVertices / getModelVertices). A model without span sections is one
 * fixed piece scaled to the whole length.
 */
export async function buildBridges(map: GameMap, assets: W3DAssetManager): Promise<THREE.Group> {
  const group = new THREE.Group();
  group.name = 'bridges';
  await Promise.all(
    map.bridges.map(async (b) => {
      try {
        const bridge = await buildBridge(b, assets);
        if (bridge) group.add(bridge);
      } catch (error) {
        console.warn(`bridge ${b.template}: ${(error as Error).message}`);
      }
    }),
  );
  group.updateMatrixWorld(true);
  group.matrixAutoUpdate = false;
  return group;
}

/** Meshes of one section (a part can have several passes), keyed by BRIDGE_LEFT/SPAN/RIGHT. */
function sectionMeshes(root: THREE.Object3D, model: string, section: string): THREE.Mesh[] {
  const prefix = `${model}.${section}`.toLowerCase();
  const out: THREE.Mesh[] = [];
  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh && o.name.toLowerCase().startsWith(prefix)) out.push(o as THREE.Mesh);
  });
  return out;
}

async function buildBridge(b: MapBridge, assets: W3DAssetManager): Promise<THREE.Object3D | undefined> {
  const root = await assets.loadModel(b.model);
  root.updateMatrixWorld(true);
  const left = sectionMeshes(root, b.model, 'BRIDGE_LEFT');
  if (!left.length) return undefined;
  const span = b.sectional ? sectionMeshes(root, b.model, 'BRIDGE_SPAN') : [];
  const right = b.sectional ? sectionMeshes(root, b.model, 'BRIDGE_RIGHT') : [];
  const sectional = b.sectional && span.length > 0 && right.length > 0;

  const start = new THREE.Vector3(b.from.x, b.from.y, b.fromZ);
  const vec = new THREE.Vector3(b.to.x, b.to.y, b.toZ).sub(start);
  const desiredLength = vec.length();
  const normal = new THREE.Vector3(-vec.y, vec.x, 0).normalize().multiplyScalar(b.scale);
  // Rotated about Y for the height difference, exactly as the engine builds it.
  const deltaZ = (b.toZ - b.fromZ) / desiredLength;
  const vecZ = new THREE.Vector3(-deltaZ, 0, Math.sqrt(Math.max(0, 1 - deltaZ * deltaZ))).multiplyScalar(b.scale);
  const modelLength = Math.max(1, b.rightMaxX - b.leftMinX);
  const spanLength = b.rightMinX - b.leftMaxX;
  let numSpans = 1;
  if (sectional) {
    const spannable = desiredLength - (modelLength - spanLength);
    numSpans = Math.max(0, Math.floor((spannable + spanLength / 2) / spanLength));
  }
  const bridgeLength = sectional ? modelLength + (numSpans - 1) * spanLength : modelLength;
  vec.divideScalar(bridgeLength);
  const xOffset = -b.leftMinX;

  // W3DBridge draws every section with the roads.ini Texture (snow variants reuse a model).
  const texture = b.texture ? await assets.loadTexture(b.texture).catch(() => null) : null;
  const materials = new Map<THREE.Material, THREE.Material>();
  const retexture = (m: THREE.Material): THREE.Material => {
    if (!texture || !(m as THREE.MeshStandardMaterial).map) return m;
    let copy = materials.get(m);
    if (!copy) {
      copy = m.clone();
      (copy as THREE.MeshStandardMaterial).map = texture;
      materials.set(m, copy);
    }
    return copy;
  };
  const out = new THREE.Group();
  out.name = `bridge:${b.template}`;
  const place = (meshes: THREE.Mesh[], offset: number): void => {
    for (const m of meshes) {
      const mesh = transformMesh(m, root, offset, vec, normal, vecZ, start);
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map(retexture) : retexture(mesh.material);
      out.add(mesh);
    }
  };
  place(left, xOffset);
  if (sectional) {
    for (let i = 0; i < numSpans; i++) place(span, xOffset + i * spanLength);
    place(right, xOffset + (numSpans - 1) * spanLength);
  }
  return out;
}

/**
 * W3DBridge::getModelVertices: a model-space vertex (after its sub-object transform) goes to
 * start + (x + xOffset)·vec + y·normal + z·vecZ.
 */
function transformMesh(
  mesh: THREE.Mesh,
  root: THREE.Object3D,
  xOffset: number,
  vec: THREE.Vector3,
  normal: THREE.Vector3,
  vecZ: THREE.Vector3,
  start: THREE.Vector3,
): THREE.Mesh {
  const toModel = new THREE.Matrix4().copy(root.matrixWorld).invert().multiply(mesh.matrixWorld);
  const normalToModel = new THREE.Matrix3().getNormalMatrix(toModel);
  const geometry = mesh.geometry.clone();
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute;
  const nrm = geometry.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const v = new THREE.Vector3();
  const out = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(toModel);
    out
      .copy(start)
      .addScaledVector(vec, v.x + xOffset)
      .addScaledVector(normal, v.y)
      .addScaledVector(vecZ, v.z);
    pos.setXYZ(i, out.x, out.y, out.z);
    if (nrm) {
      v.fromBufferAttribute(nrm, i).applyMatrix3(normalToModel);
      out.set(0, 0, 0).addScaledVector(vec, v.x).addScaledVector(normal, v.y).addScaledVector(vecZ, v.z).normalize();
      nrm.setXYZ(i, out.x, out.y, out.z);
    }
  }
  pos.needsUpdate = true;
  if (nrm) nrm.needsUpdate = true;
  geometry.computeBoundingSphere();
  geometry.computeBoundingBox();
  const result = new THREE.Mesh(geometry, mesh.material);
  result.castShadow = true;
  result.receiveShadow = true;
  result.renderOrder = mesh.renderOrder;
  return result;
}

/**
 * Nearest point where a ray meets a bridge deck (so clicks on a bridge land on it, not on the
 * river below), or null.
 */
export function raycastBridges(map: GameMap, ray: THREE.Ray): THREE.Vector3 | null {
  let best: THREE.Vector3 | null = null;
  let bestD = Infinity;
  const plane = new THREE.Plane();
  const hit = new THREE.Vector3();
  for (const b of map.bridges) {
    const from = new THREE.Vector3(b.from.x, b.from.y, b.fromZ);
    const along = new THREE.Vector3(b.dirX * b.length, b.dirY * b.length, b.toZ - b.fromZ);
    const across = new THREE.Vector3(-b.dirY, b.dirX, 0);
    plane.setFromNormalAndCoplanarPoint(along.clone().cross(across).normalize(), from);
    if (!ray.intersectPlane(plane, hit) || bridgeAt(map, hit.x, hit.y) !== b) continue;
    const d = hit.distanceToSquared(ray.origin);
    if (d < bestD) {
      bestD = d;
      best = hit.clone();
    }
  }
  return best;
}
