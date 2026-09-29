/**
 * W3D (Westwood 3D) model / animation loader for three.js.
 *
 * Coordinates are kept in game space (Z up, game units). Models are rebuilt per loadModel call
 * from cached parse results; geometry, materials and textures are shared between instances.
 */
import * as THREE from 'three';
import { buildClip } from './animation.ts';
import { buildMeshProto, isRenderable, type MeshProto } from './geometry.ts';
import { buildHierarchyInfo, visibilityNodeName, type HierarchyInfo } from './hierarchy.ts';
import { teamVariant } from './materials.ts';
import { parseW3D } from './parse.ts';
import { TextureCache, type FetchFile } from './textures.ts';
import type { W3DAnimation, W3DFile, W3DHierarchy, W3DHLod, W3DMesh } from './types.ts';
import { warnOnce } from './warn.ts';

export type { FetchFile } from './textures.ts';

interface ModelPart {
  proto: MeshProto;
  boneIndex: number;
}

interface ModelTemplate {
  name: string;
  hierarchy: HierarchyInfo | null;
  parts: ModelPart[];
}

/** userData keys set on objects produced by loadModel. */
interface PivotUserData {
  w3dName: string;
  w3dPivot: number;
}

let missingGeometry: THREE.BoxGeometry | null = null;
let missingMaterial: THREE.MeshBasicMaterial | null = null;

function missingModel(name: string): THREE.Object3D {
  missingGeometry ??= new THREE.BoxGeometry(10, 10, 10).translate(0, 0, 5);
  missingMaterial ??= new THREE.MeshBasicMaterial({ color: 0xff00ff });
  const root = new THREE.Object3D();
  root.name = name.toLowerCase();
  root.userData['w3dName'] = name;
  root.userData['w3dMissing'] = true;
  root.add(new THREE.Mesh(missingGeometry, missingMaterial));
  return root;
}

export class W3DAssetManager {
  private readonly fetchFile: FetchFile;
  private readonly textures: TextureCache;
  private readonly files = new Map<string, Promise<W3DFile | null>>();
  private readonly meshes = new Map<string, W3DMesh>();
  private readonly hierarchies = new Map<string, W3DHierarchy>();
  private readonly hierarchyInfos = new Map<W3DHierarchy, HierarchyInfo>();
  private readonly hlods = new Map<string, W3DHLod>();
  private readonly boxes = new Set<string>();
  private readonly animations = new Map<string, W3DAnimation>();
  private readonly protos = new Map<string, Promise<MeshProto>>();
  private readonly templates = new Map<string, Promise<ModelTemplate | null>>();
  private readonly clips = new Map<string, Promise<THREE.AnimationClip | null>>();

  constructor(fetchFile: FetchFile) {
    this.fetchFile = fetchFile;
    this.textures = new TextureCache(fetchFile);
  }

  /**
   * Model by W3D name as used in INI `Model = AVLeopard` (case-insensitive). Returns a fresh
   * instance each call; unknown models resolve to a small magenta box.
   */
  async loadModel(name: string): Promise<THREE.Object3D> {
    const key = name.toLowerCase();
    let template = this.templates.get(key);
    if (!template) {
      template = this.buildTemplate(name).catch((err: unknown) => {
        console.error(`[w3d] model ${name} failed`, err);
        return null;
      });
      this.templates.set(key, template);
    }
    const t = await template;
    return t ? instantiate(t) : missingModel(name);
  }

  /** Shared texture by game texture name (e.g. `EXSmoke01.tga`); DDS first, then TGA. Never rejects. */
  loadTexture(name: string): Promise<THREE.Texture> {
    return this.textures.get(name);
  }

  /**
   * Animation by INI name 'SKELETON.ANIMNAME' (file art/w3d/<animname>.w3d). Tracks target the
   * pivot Object3D names produced by loadModel.
   */
  loadAnimation(name: string): Promise<THREE.AnimationClip | null> {
    const key = name.toLowerCase();
    let clip = this.clips.get(key);
    if (!clip) {
      clip = this.buildAnimation(name).catch((err: unknown) => {
        console.error(`[w3d] animation ${name} failed`, err);
        return null;
      });
      this.clips.set(key, clip);
    }
    return clip;
  }

  // -------------------------------------------------------------------------------------------

  private loadFile(baseName: string): Promise<W3DFile | null> {
    const path = `art/w3d/${baseName.toLowerCase()}.w3d`;
    let file = this.files.get(path);
    if (!file) {
      file = this.fetchFile(path).then((buffer) => {
        if (!buffer) {
          return null;
        }
        const parsed = parseW3D(buffer);
        this.register(parsed);
        return parsed;
      });
      this.files.set(path, file);
    }
    return file;
  }

  private register(file: W3DFile): void {
    for (const mesh of file.meshes) {
      this.meshes.set(mesh.fullName.toLowerCase(), mesh);
      if (!this.meshes.has(mesh.meshName.toLowerCase()) && !mesh.containerName) {
        this.meshes.set(mesh.meshName.toLowerCase(), mesh);
      }
    }
    for (const h of file.hierarchies) {
      this.hierarchies.set(h.name.toLowerCase(), h);
    }
    for (const h of file.hlods) {
      this.hlods.set(h.name.toLowerCase(), h);
    }
    for (const b of file.boxes) {
      this.boxes.add(b.name.toLowerCase());
    }
    for (const a of file.animations) {
      this.animations.set(`${a.hierarchyName}.${a.name}`.toLowerCase(), a);
    }
  }

  private async getHierarchy(name: string): Promise<HierarchyInfo | null> {
    const key = name.toLowerCase();
    if (!this.hierarchies.has(key)) {
      await this.loadFile(key);
    }
    const h = this.hierarchies.get(key);
    if (!h) {
      warnOnce(`htree-${key}`, `hierarchy ${name} not found`);
      return null;
    }
    let info = this.hierarchyInfos.get(h);
    if (!info) {
      info = buildHierarchyInfo(h);
      this.hierarchyInfos.set(h, info);
    }
    return info;
  }

  /** Finds a mesh by sub-object name, loading the container's file when needed. */
  private async findMesh(fullName: string): Promise<W3DMesh | null> {
    const key = fullName.toLowerCase();
    if (!this.meshes.has(key)) {
      const dot = key.indexOf('.');
      await this.loadFile(dot > 0 ? key.slice(0, dot) : key);
    }
    return this.meshes.get(key) ?? null;
  }

  private getProto(mesh: W3DMesh, hierarchy: HierarchyInfo | null): Promise<MeshProto> {
    const key = `${mesh.fullName.toLowerCase()}|${hierarchy?.source.name.toLowerCase() ?? ''}`;
    let proto = this.protos.get(key);
    if (!proto) {
      proto = buildMeshProto(mesh, hierarchy, this.textures);
      this.protos.set(key, proto);
    }
    return proto;
  }

  private async buildTemplate(name: string): Promise<ModelTemplate | null> {
    const key = name.toLowerCase();
    if (!this.hlods.has(key) && !this.meshes.has(key)) {
      // "CONTAINER.MESH" (e.g. a tree's ModelName) names one mesh inside the container's file.
      const dot = key.indexOf('.');
      await this.loadFile(dot > 0 ? key.slice(0, dot) : key);
    }
    const hlod = this.hlods.get(key);
    if (hlod) {
      return this.templateFromHLod(name, hlod);
    }
    const mesh = this.meshes.get(key) ?? this.meshes.get(`${key}.${key}`);
    if (mesh) {
      const hierarchy = mesh.containerName && this.hierarchies.has(mesh.containerName.toLowerCase()) ? await this.getHierarchy(mesh.containerName) : null;
      const parts = isRenderable(mesh) ? [{ proto: await this.getProto(mesh, hierarchy), boneIndex: 0 }] : [];
      return { name, hierarchy, parts };
    }
    warnOnce(`model-${key}`, `model ${name} not found`);
    return null;
  }

  private async templateFromHLod(name: string, hlod: W3DHLod): Promise<ModelTemplate> {
    const hierarchy = hlod.hierarchyName ? await this.getHierarchy(hlod.hierarchyName) : null;
    if (hlod.aggregates.length > 0 || hlod.proxies.length > 0) {
      warnOnce('hlod-aggregate', 'HLOD aggregate/proxy arrays ignored');
    }
    // LOD arrays are ordered lowest → highest detail; use the top LOD.
    const lod = hlod.lods[hlod.lods.length - 1] ?? [];
    const parts = await Promise.all(
      lod.map(async (sub): Promise<ModelPart | null> => {
        const subKey = sub.name.toLowerCase();
        if (this.boxes.has(subKey)) {
          return null; // collision / pick boxes are not rendered
        }
        const mesh = await this.findMesh(sub.name);
        if (!mesh) {
          if (!this.boxes.has(subKey)) {
            warnOnce(`sub-${subKey}`, `sub-object ${sub.name} of ${hlod.name} not found`);
          }
          return null;
        }
        if (!isRenderable(mesh)) {
          return null;
        }
        return { proto: await this.getProto(mesh, hierarchy), boneIndex: sub.boneIndex };
      }),
    );
    return { name, hierarchy, parts: parts.filter((p): p is ModelPart => p !== null) };
  }

  private async buildAnimation(name: string): Promise<THREE.AnimationClip | null> {
    const dot = name.indexOf('.');
    const skeleton = dot > 0 ? name.slice(0, dot) : '';
    const animName = dot > 0 ? name.slice(dot + 1) : name;
    const file = await this.loadFile(animName);
    const wanted = animName.toLowerCase();
    const anim =
      this.animations.get(name.toLowerCase()) ??
      file?.animations.find((a) => a.name.toLowerCase() === wanted) ??
      (file?.animations.length === 1 ? file.animations[0] : undefined);
    if (!anim) {
      warnOnce(`anim-${name.toLowerCase()}`, `animation ${name} not found`);
      return null;
    }
    const hierarchy = await this.getHierarchy(anim.hierarchyName || skeleton);
    if (!hierarchy) {
      return null;
    }
    return buildClip(name, anim, hierarchy);
  }
}

/** Builds a scene-graph instance from a cached template. */
function instantiate(t: ModelTemplate): THREE.Object3D {
  const root = new THREE.Object3D();
  root.name = t.name.toLowerCase();
  root.userData['w3dName'] = t.name;

  const bones: THREE.Bone[] = [];
  const containers: THREE.Object3D[] = [];
  const pivots = t.hierarchy?.source.pivots ?? [];
  pivots.forEach((pivot, i) => {
    const bone = new THREE.Bone();
    const info = t.hierarchy!;
    bone.name = info.names[i]!;
    const data: PivotUserData = { w3dName: pivot.name, w3dPivot: i };
    Object.assign(bone.userData, data);
    bone.position.copy(info.local[i]!.position);
    bone.quaternion.copy(info.local[i]!.quaternion);
    const parent = pivot.parent >= 0 && pivot.parent < i ? bones[pivot.parent] : undefined;
    (parent ?? root).add(bone);
    bones.push(bone);
    const container = new THREE.Object3D();
    container.name = visibilityNodeName(bone.name);
    bone.add(container);
    containers.push(container);
  });

  let skeleton: THREE.Skeleton | null = null;
  const identity = new THREE.Matrix4();
  for (const part of t.parts) {
    for (const pass of part.proto.passes) {
      const materials = pass.materials.length === 1 ? pass.materials[0]! : pass.materials;
      let mesh: THREE.Mesh;
      if (part.proto.skinned && t.hierarchy) {
        skeleton ??= new THREE.Skeleton(bones, t.hierarchy.boneInverses);
        const skinned = new THREE.SkinnedMesh(pass.geometry, materials);
        root.add(skinned);
        skinned.bind(skeleton, identity);
        skinned.frustumCulled = false;
        mesh = skinned;
      } else {
        mesh = new THREE.Mesh(pass.geometry, materials);
        (containers[part.boneIndex] ?? containers[0] ?? root).add(mesh);
      }
      mesh.name = part.proto.name.toLowerCase();
      mesh.userData['w3dName'] = part.proto.name;
      mesh.userData['w3dHouseColor'] = part.proto.houseColor;
    }
  }
  return root;
}

/**
 * Tints house-colour materials (HOUSECOLOR* meshes and ZHCA* textures, see materials.ts).
 * Variant materials are shared per colour.
 */
export function setTeamColor(root: THREE.Object3D, color: THREE.Color): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.userData['w3dHouseColor']) {
      return;
    }
    let base = mesh.userData['w3dBaseMaterial'] as THREE.Material | THREE.Material[] | undefined;
    if (!base) {
      base = mesh.material;
      mesh.userData['w3dBaseMaterial'] = base;
    }
    mesh.material = Array.isArray(base) ? base.map((m) => teamVariant(m, color)) : teamVariant(base, color);
  });
}

/** Finds a bone/pivot Object3D by engine bone name (case-insensitive), e.g. 'Turret'. */
export function findBone(root: THREE.Object3D, name: string): THREE.Object3D | undefined {
  const wanted = name.toLowerCase();
  let found: THREE.Object3D | undefined;
  root.traverse((obj) => {
    if (found || obj.userData['w3dPivot'] === undefined) {
      return;
    }
    if (String(obj.userData['w3dName']).toLowerCase() === wanted) {
      found = obj;
    }
  });
  return found;
}
