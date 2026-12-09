import * as THREE from 'three';
import type { ThingTemplate } from '@gw/sim/templates.ts';

/** ThingTemplate Shadow / ShadowTexture / ShadowSize / ShadowOffset. */
export interface ShadowInfo {
  type: string;
  texture: string;
  sizeX: number;
  sizeY: number;
  offsetX: number;
  offsetY: number;
}

const cache = new WeakMap<ThingTemplate, ShadowInfo>();

/** The template's shadow settings (the engine default for an unset `Shadow` is SHADOW_NONE). */
export function shadowInfo(t: ThingTemplate): ShadowInfo {
  let info = cache.get(t);
  if (!info) {
    const b = t.block;
    const texture = b.get('ShadowTexture')?.trim();
    info = {
      type: (b.get('Shadow') ?? 'SHADOW_NONE').trim().toUpperCase(),
      texture: `${texture && texture.length > 1 ? texture : 'shadow'}.tga`,
      sizeX: b.num('ShadowSizeX', 0),
      sizeY: b.num('ShadowSizeY', 0),
      offsetX: b.num('ShadowOffsetX', 0),
      offsetY: b.num('ShadowOffsetY', 0),
    };
    cache.set(t, info);
  }
  return info;
}

interface Decal {
  mesh: THREE.Mesh;
  info: ShadowInfo;
  sourceMaterial: THREE.MeshBasicMaterial;
}

/**
 * W3DProjectedShadowManager SHADOW_DECAL: a premade shadow texture laid on the ground under the
 * object, stretched over ShadowSizeX × ShadowSizeY (else the object's footprint), turned with
 * it and drawn multiplicatively (dest × texel) — the infantry and tree blob shadows.
 */
export class ShadowDecals {
  private readonly scene: THREE.Scene;
  private readonly loadTexture: (name: string) => Promise<THREE.Texture>;
  private readonly groundHeight: (x: number, y: number) => number;
  private readonly decals = new Map<number | string | THREE.Object3D, Decal>();
  private readonly materials = new Map<string, THREE.MeshBasicMaterial>();
  private readonly plane = new THREE.PlaneGeometry(1, 1);

  constructor(scene: THREE.Scene, loadTexture: (name: string) => Promise<THREE.Texture>, groundHeight: (x: number, y: number) => number) {
    this.scene = scene;
    this.loadTexture = loadTexture;
    this.groundHeight = groundHeight;
  }

  /**
   * SHADOW_DECAL draws multiplicatively; SHADOW_ALPHA_DECAL (horde marks) alpha-blended;
   * SHADOW_ADDITIVE_DECAL (radius decal grids) added.
   */
  private material(name: string, alpha: boolean | 'additive' = false): THREE.MeshBasicMaterial {
    const key = `${alpha === 'additive' ? 'x' : alpha ? 'a' : 'm'}:${name.toLowerCase()}`;
    let m = this.materials.get(key);
    if (!m) {
      m = alpha === 'additive'
        ? new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 })
        : alpha
        ? new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 })
        : new THREE.MeshBasicMaterial({
            transparent: true,
            depthWrite: false,
            blending: THREE.CustomBlending,
            blendEquation: THREE.AddEquation,
            blendSrc: THREE.DstColorFactor,
            blendDst: THREE.ZeroFactor,
            // Original D3D shadow multiplication changes RGB only. Preserve the canvas
            // alpha so transparent texture edges cannot expose a rectangular backdrop.
            blendSrcAlpha: THREE.ZeroFactor,
            blendDstAlpha: THREE.OneFactor,
            polygonOffset: true,
            polygonOffsetFactor: -2,
            polygonOffsetUnits: -2,
          });
      const mat = m;
      mat.visible = false;
      void this.loadTexture(name).then(
        (t) => {
          t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
          mat.map = t;
          mat.visible = true;
          mat.needsUpdate = true;
          for (const decal of this.decals.values()) {
            if (decal.sourceMaterial !== mat || decal.mesh.material === mat) continue;
            const instance = decal.mesh.material as THREE.MeshBasicMaterial;
            instance.map = t;
            instance.visible = true;
            instance.needsUpdate = true;
          }
        },
        () => undefined,
      );
      this.materials.set(key, m);
    }
    return m;
  }

  /** Adds a decal shadow for a key (object id or prop). `footprint` is used when no size is set. */
  add(key: number | string | THREE.Object3D, info: ShadowInfo, footprint: number, alpha: boolean | 'additive' = info.type === 'SHADOW_ADDITIVE_DECAL' ? 'additive' : info.type === 'SHADOW_ALPHA_DECAL'): void {
    if (this.decals.has(key)) return;
    const mesh = new THREE.Mesh(this.plane, this.material(info.texture, alpha));
    mesh.scale.set(info.sizeX || footprint, info.sizeY || info.sizeX || footprint, 1);
    mesh.renderOrder = 1;
    mesh.frustumCulled = true;
    this.scene.add(mesh);
    this.decals.set(key, { mesh, info, sourceMaterial: mesh.material });
  }

  remove(key: number | string | THREE.Object3D): void {
    const d = this.decals.get(key);
    if (!d) return;
    this.scene.remove(d.mesh);
    if (d.mesh.material !== d.sourceMaterial) (d.mesh.material as THREE.MeshBasicMaterial).dispose();
    this.decals.delete(key);
  }

  /** Places a decal under its object (x, y, facing), resting on the terrain. */
  has(key: number | string | THREE.Object3D): boolean {
    return this.decals.has(key);
  }

  /**
   * RadiusDecal opacity and tint belong to each instance, even when textures are shared.
   */
  setLook(key: number | string | THREE.Object3D, opacity: number, color?: THREE.ColorRepresentation): void {
    const d = this.decals.get(key);
    if (!d) return;
    if (d.mesh.material === d.sourceMaterial) d.mesh.material = d.sourceMaterial.clone();
    const mat = d.mesh.material as THREE.MeshBasicMaterial;
    mat.opacity = opacity;
    if (color !== undefined) mat.color.set(color);
  }

  place(key: number | string | THREE.Object3D, x: number, y: number, angle: number, visible: boolean): void {
    const d = this.decals.get(key);
    if (!d) return;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const px = x + d.info.offsetX * c - d.info.offsetY * s;
    const py = y + d.info.offsetX * s + d.info.offsetY * c;
    d.mesh.position.set(px, py, this.groundHeight(px, py) + 0.15);
    d.mesh.rotation.set(0, 0, angle);
    d.mesh.visible = visible;
  }

  keys(): IterableIterator<number | string | THREE.Object3D> {
    return this.decals.keys();
  }
}
