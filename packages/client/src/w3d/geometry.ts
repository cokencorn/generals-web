/**
 * Builds shareable render data (geometry + materials per material pass) for a W3D mesh.
 */
import * as THREE from 'three';
import { createMaterial, isHouseColorMeshName, materialKey, type MaterialSpec } from './materials.ts';
import { MeshFlag } from './parse.ts';
import type { HierarchyInfo } from './hierarchy.ts';
import type { TextureCache } from './textures.ts';
import type { W3DMaterialPass, W3DMesh } from './types.ts';
import { warnOnce } from './warn.ts';

export interface PassProto {
  geometry: THREE.BufferGeometry;
  /** One material per geometry group. */
  materials: THREE.Material[];
}

export interface MeshProto {
  name: string;
  skinned: boolean;
  houseColor: boolean;
  passes: PassProto[];
}

const materialCache = new Map<string, THREE.Material>();

export function isSkin(mesh: W3DMesh): boolean {
  return (mesh.attributes & MeshFlag.GEOMETRY_TYPE_MASK) === MeshFlag.GEOMETRY_TYPE_SKIN && mesh.influences !== null;
}

/** Whether a mesh produces visible geometry at all. */
export function isRenderable(mesh: W3DMesh): boolean {
  return (mesh.attributes & MeshFlag.HIDDEN) === 0 && mesh.triangleCount > 0 && mesh.vertices.length >= 3;
}

/** Picks the single id or per-element id from an id array. */
function idAt(ids: Uint32Array | null, index: number): number {
  if (!ids || ids.length === 0) {
    return 0;
  }
  return ids.length === 1 ? ids[0]! : (ids[index] ?? ids[0]!);
}

function srgbToLinear(v: number): number {
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** Positions/normals in model space for skins (vertices are stored in bone space). */
function buildBaseAttributes(mesh: W3DMesh, hierarchy: HierarchyInfo | null): Record<string, THREE.BufferAttribute> {
  const n = mesh.vertexCount;
  const positions = new Float32Array(n * 3);
  positions.set(mesh.vertices.subarray(0, n * 3));
  const normals = mesh.normals && mesh.normals.length >= n * 3 ? new Float32Array(mesh.normals.subarray(0, n * 3)) : null;
  const attrs: Record<string, THREE.BufferAttribute> = {};

  if (isSkin(mesh) && hierarchy) {
    const influences = mesh.influences!;
    const skinIndex = new Uint16Array(n * 4);
    const skinWeight = new Float32Array(n * 4);
    const v = new THREE.Vector3();
    const normalMatrix = new THREE.Matrix3();
    const maxBone = hierarchy.world.length - 1;
    for (let i = 0; i < n; i++) {
      const bone = Math.min(influences[i] ?? 0, maxBone);
      const world = hierarchy.world[bone]!;
      v.fromArray(positions, i * 3).applyMatrix4(world).toArray(positions, i * 3);
      if (normals) {
        normalMatrix.setFromMatrix4(world);
        v.fromArray(normals, i * 3).applyMatrix3(normalMatrix).normalize().toArray(normals, i * 3);
      }
      skinIndex[i * 4] = bone;
      skinWeight[i * 4] = 1;
    }
    attrs['skinIndex'] = new THREE.Uint16BufferAttribute(skinIndex, 4);
    attrs['skinWeight'] = new THREE.Float32BufferAttribute(skinWeight, 4);
  }
  attrs['position'] = new THREE.Float32BufferAttribute(positions, 3);
  if (normals) {
    attrs['normal'] = new THREE.Float32BufferAttribute(normals, 3);
  }
  return attrs;
}

function uvAttribute(mesh: W3DMesh, pass: W3DMaterialPass): THREE.BufferAttribute | null {
  const src = pass.stages[0]?.texcoords ?? mesh.passes[0]?.stages[0]?.texcoords ?? null;
  if (!src) {
    return null;
  }
  const n = mesh.vertexCount;
  const uv = new Float32Array(n * 2);
  for (let i = 0; i < n && i * 2 + 1 < src.length; i++) {
    uv[i * 2] = src[i * 2]!;
    // Engine: uv.y = 1 - V (D3D, row 0 at the top); textures are uploaded without flipY.
    uv[i * 2 + 1] = 1 - src[i * 2 + 1]!;
  }
  return new THREE.Float32BufferAttribute(uv, 2);
}

function colorAttribute(mesh: W3DMesh, dcg: Uint8Array): { attr: THREE.BufferAttribute; alpha: boolean } {
  const n = mesh.vertexCount;
  let alpha = false;
  for (let i = 0; i < n; i++) {
    if ((dcg[i * 4 + 3] ?? 255) < 255) {
      alpha = true;
      break;
    }
  }
  const size = alpha ? 4 : 3;
  const colors = new Float32Array(n * size);
  for (let i = 0; i < n; i++) {
    colors[i * size] = srgbToLinear((dcg[i * 4] ?? 255) / 255);
    colors[i * size + 1] = srgbToLinear((dcg[i * 4 + 1] ?? 255) / 255);
    colors[i * size + 2] = srgbToLinear((dcg[i * 4 + 2] ?? 255) / 255);
    if (alpha) {
      colors[i * size + 3] = (dcg[i * 4 + 3] ?? 255) / 255;
    }
  }
  return { attr: new THREE.Float32BufferAttribute(colors, size), alpha };
}

/**
 * Builds geometry/materials for every material pass of a mesh. Skins are baked into the
 * hierarchy's bind pose. Materials are shared globally by content.
 */
export async function buildMeshProto(mesh: W3DMesh, hierarchy: HierarchyInfo | null, textures: TextureCache): Promise<MeshProto> {
  const skinned = isSkin(mesh) && hierarchy !== null;
  if (isSkin(mesh) && !hierarchy) {
    warnOnce(`skin-no-htree-${mesh.fullName}`, `skin ${mesh.fullName} has no hierarchy; rendered in bone space`);
  }
  const base = buildBaseAttributes(mesh, hierarchy);
  const houseColorMesh = isHouseColorMeshName(mesh.fullName);
  const twoSided = (mesh.attributes & MeshFlag.TWO_SIDED) !== 0;
  const triCount = mesh.triangleCount;
  const passes: PassProto[] = [];
  let computedNormals: THREE.BufferAttribute | null = null;

  const passList = mesh.passes.length > 0 ? mesh.passes : [{ vertexMaterialIds: null, shaderIds: null, dcg: null, stages: [] }];
  for (let p = 0; p < passList.length; p++) {
    const pass = passList[p]!;
    const geometry = new THREE.BufferGeometry();
    for (const [name, attr] of Object.entries(base)) {
      geometry.setAttribute(name, attr);
    }
    const uv = uvAttribute(mesh, pass);
    if (uv) {
      geometry.setAttribute('uv', uv);
    }
    let vertexColors = false;
    let vertexAlpha = false;
    if (pass.dcg && pass.dcg.length >= mesh.vertexCount * 4) {
      const { attr, alpha } = colorAttribute(mesh, pass.dcg);
      geometry.setAttribute('color', attr);
      vertexColors = true;
      vertexAlpha = alpha;
    }

    // Group triangles by (vertex material, shader, texture) so per-triangle ids work.
    const stage0 = pass.stages[0];
    const keys = new Map<string, { vmat: number; shader: number; tex: number; tris: number[] }>();
    for (let t = 0; t < triCount; t++) {
      const firstVertex = mesh.triangles[t * 3]!;
      const vmat = idAt(pass.vertexMaterialIds, firstVertex);
      const shader = idAt(pass.shaderIds, t);
      const tex = stage0?.textureIds ? idAt(stage0.textureIds, t) : -1;
      const key = `${vmat}/${shader}/${tex}`;
      let group = keys.get(key);
      if (!group) {
        group = { vmat, shader, tex, tris: [] };
        keys.set(key, group);
      }
      group.tris.push(t);
    }

    const index = new Uint32Array(triCount * 3);
    const materials: THREE.Material[] = [];
    let cursor = 0;
    for (const group of keys.values()) {
      const start = cursor;
      for (const t of group.tris) {
        index[cursor++] = mesh.triangles[t * 3]!;
        index[cursor++] = mesh.triangles[t * 3 + 1]!;
        index[cursor++] = mesh.triangles[t * 3 + 2]!;
      }
      geometry.addGroup(start, cursor - start, materials.length);
      const shader = mesh.shaders[group.shader] ?? mesh.shaders[0];
      const texDef = group.tex >= 0 ? mesh.textures[group.tex] : undefined;
      const texture = texDef && shader?.texturing ? await textures.get(texDef.name, texDef.attributes) : null;
      if (texDef && texDef.frameCount > 1) {
        warnOnce('texture-anim', 'animated textures (frame count > 1) show frame 0 only');
      }
      const spec: MaterialSpec = {
        shader: shader ?? DEFAULT_SHADER,
        vertexMaterial: mesh.vertexMaterials[group.vmat] ?? mesh.vertexMaterials[0] ?? null,
        texture,
        vertexColors,
        vertexAlpha,
        twoSided,
        pass: p,
        houseColorMesh,
      };
      materials.push(sharedMaterial(spec));
    }
    geometry.setIndex(new THREE.BufferAttribute(index.length > 65535 ? index : new Uint16Array(index), 1));
    if (!geometry.getAttribute('normal')) {
      if (!computedNormals) {
        geometry.computeVertexNormals();
        computedNormals = geometry.getAttribute('normal') as THREE.BufferAttribute;
      } else {
        geometry.setAttribute('normal', computedNormals);
      }
    }
    geometry.computeBoundingSphere();
    geometry.computeBoundingBox();
    geometry.name = `${mesh.fullName}#${p}`;
    passes.push({ geometry, materials });
  }

  const houseColor = passes.some((p) => p.materials.some((m) => (m.userData as { w3dHouseColor?: boolean }).w3dHouseColor));
  return { name: mesh.fullName, skinned, houseColor, passes };
}

const DEFAULT_SHADER = {
  depthCompare: 3,
  depthMask: 1,
  destBlend: 0,
  priGradient: 1,
  secGradient: 0,
  srcBlend: 1,
  texturing: 0,
  detailColorFunc: 0,
  detailAlphaFunc: 0,
  alphaTest: 0,
  postDetailColorFunc: 0,
  postDetailAlphaFunc: 0,
};

function sharedMaterial(spec: MaterialSpec): THREE.Material {
  const probe = materialKey(spec);
  let material = materialCache.get(probe);
  if (!material) {
    material = createMaterial(spec);
    materialCache.set(probe, material);
  }
  return material;
}
