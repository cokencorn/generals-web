import * as THREE from 'three';
import type { RuleBlock } from '@gw/sim/rules.ts';

/** W3DLaserDraw settings (laser designator, hacker/Black Lotus binary data stream). */
export interface LaserDef {
  texture: string | undefined;
  numBeams: number;
  innerWidth: number;
  outerWidth: number;
  innerColor: THREE.Color;
  innerAlpha: number;
  outerColor: THREE.Color;
  outerAlpha: number;
  tile: boolean;
  tilingScalar: number;
  scrollRate: number;
  segments: number;
  arcHeight: number;
}

function rgba(value: string | undefined, fallback: [number, number, number, number]): [THREE.Color, number] {
  const m = value ? /R:\s*(\d+)\s+G:\s*(\d+)\s+B:\s*(\d+)(?:\s+A:\s*(\d+))?/i.exec(value) : null;
  const [r, g, b, a] = m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] ?? 255)] : fallback;
  return [new THREE.Color(r / 255, g / 255, b / 255), a / 255];
}

/** Parses the W3DLaserDraw block of a laser object template. */
export function parseLaserDraw(draw: RuleBlock): LaserDef {
  const [innerColor, innerAlpha] = rgba(draw.get('InnerColor'), [255, 255, 255, 255]);
  const [outerColor, outerAlpha] = rgba(draw.get('OuterColor') ?? draw.get('InnerColor'), [255, 255, 255, 255]);
  const innerWidth = draw.num('InnerBeamWidth', 1);
  return {
    texture: draw.get('Texture')?.trim(),
    numBeams: Math.max(1, draw.num('NumBeams', 1)),
    innerWidth,
    outerWidth: draw.num('OuterBeamWidth', innerWidth),
    innerColor,
    innerAlpha,
    outerColor,
    outerAlpha,
    tile: draw.bool('Tile', false),
    tilingScalar: draw.num('TilingScalar', 1),
    scrollRate: draw.num('ScrollRate', 0),
    segments: Math.max(1, draw.num('Segments', 1)),
    arcHeight: draw.num('ArcHeight', 0),
  };
}

interface Beam {
  def: LaserDef;
  layers: THREE.Mesh[];
  scroll: number;
  seen: boolean;
}

/**
 * Camera-facing textured ribbons between two points (optionally arced), one layer per
 * NumBeams blending from the inner to the outer width/colour, additive like W3DLaserDraw.
 */
export class LaserBeams {
  private readonly scene: THREE.Scene;
  private readonly loadTexture: (name: string) => Promise<THREE.Texture>;
  private readonly beams = new Map<string, Beam>();
  private readonly textures = new Map<string, THREE.Texture | null>();

  constructor(scene: THREE.Scene, loadTexture: (name: string) => Promise<THREE.Texture>) {
    this.scene = scene;
    this.loadTexture = loadTexture;
  }

  private texture(name: string | undefined, material: THREE.MeshBasicMaterial): void {
    if (!name) return;
    const key = name.toLowerCase();
    const cached = this.textures.get(key);
    if (cached !== undefined) {
      material.map = cached;
      return;
    }
    void this.loadTexture(name).then(
      (t) => {
        t.wrapS = THREE.RepeatWrapping;
        this.textures.set(key, t);
        material.map = t;
        material.needsUpdate = true;
      },
      () => this.textures.set(key, null),
    );
  }

  private create(def: LaserDef): Beam {
    const layers: THREE.Mesh[] = [];
    for (let i = 0; i < def.numBeams; i++) {
      const f = def.numBeams === 1 ? 0 : i / (def.numBeams - 1);
      const material = new THREE.MeshBasicMaterial({
        color: def.innerColor.clone().lerp(def.outerColor, f),
        opacity: def.innerAlpha + (def.outerAlpha - def.innerAlpha) * f,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      });
      this.texture(def.texture, material);
      const count = def.segments + 1;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 2 * 3), 3));
      geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2 * 2), 2));
      const index: number[] = [];
      for (let s = 0; s < def.segments; s++) {
        const a = s * 2;
        index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
      geometry.setIndex(index);
      const mesh = new THREE.Mesh(geometry, material);
      mesh.frustumCulled = false;
      mesh.renderOrder = 5;
      this.scene.add(mesh);
      layers.push(mesh);
    }
    return { def, layers, scroll: 0, seen: false };
  }

  /** Shows the given beams this frame; beams not listed are removed. */
  update(dt: number, camera: THREE.Camera, active: Array<{ key: string; def: LaserDef; from: THREE.Vector3; to: THREE.Vector3 }>): void {
    for (const b of this.beams.values()) b.seen = false;
    const point = new THREE.Vector3();
    const next = new THREE.Vector3();
    const tangent = new THREE.Vector3();
    const side = new THREE.Vector3();
    const view = new THREE.Vector3();
    for (const a of active) {
      let beam = this.beams.get(a.key);
      if (!beam) {
        beam = this.create(a.def);
        this.beams.set(a.key, beam);
      }
      beam.seen = true;
      beam.scroll += a.def.scrollRate * dt;
      const length = a.from.distanceTo(a.to);
      const def = a.def;
      const at = (s: number, out: THREE.Vector3): THREE.Vector3 =>
        out.lerpVectors(a.from, a.to, s).setZ(a.from.z + (a.to.z - a.from.z) * s + def.arcHeight * 4 * s * (1 - s));
      beam.layers.forEach((mesh, i) => {
        const f = def.numBeams === 1 ? 0 : i / (def.numBeams - 1);
        const half = (def.innerWidth + (def.outerWidth - def.innerWidth) * f) / 2;
        const pos = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
        const uv = mesh.geometry.getAttribute('uv') as THREE.BufferAttribute;
        for (let s = 0; s <= def.segments; s++) {
          const t = s / def.segments;
          at(t, point);
          at(Math.min(1, t + 0.01), next);
          tangent.subVectors(next, point);
          if (tangent.lengthSq() < 1e-8) {
            at(Math.max(0, t - 0.01), next);
            tangent.subVectors(point, next);
          }
          view.subVectors(camera.position, point);
          side.crossVectors(tangent, view).normalize().multiplyScalar(half);
          pos.setXYZ(s * 2, point.x + side.x, point.y + side.y, point.z + side.z);
          pos.setXYZ(s * 2 + 1, point.x - side.x, point.y - side.y, point.z - side.z);
          const u = (def.tile ? t * length * def.tilingScalar * 0.1 : t) + beam!.scroll;
          uv.setXY(s * 2, u, 0);
          uv.setXY(s * 2 + 1, u, 1);
        }
        pos.needsUpdate = true;
        uv.needsUpdate = true;
      });
    }
    for (const [key, b] of this.beams) {
      if (b.seen) continue;
      for (const m of b.layers) {
        m.removeFromParent();
        m.geometry.dispose();
        (m.material as THREE.Material).dispose();
      }
      this.beams.delete(key);
    }
  }
}

/** W3DProjectileStreamDraw settings. */
export interface StreamDef {
  texture: string | undefined;
  width: number;
  tileFactor: number;
  scrollRate: number;
  maxSegments: number;
}

export function parseStreamDraw(draw: RuleBlock): StreamDef {
  return {
    texture: draw.get('Texture')?.trim(),
    width: draw.num('Width', 1),
    tileFactor: draw.num('TileFactor', 1),
    scrollRate: draw.num('ScrollRate', 0),
    maxSegments: draw.num('MaxSegments', 0),
  };
}

/**
 * SegmentedLineClass as the projectile stream draws it: an additive, camera-facing ribbon
 * through a list of points, the texture tiled TileFactor times per segment and scrolled.
 */
export class StreamRibbons {
  private readonly scene: THREE.Scene;
  private readonly loadTexture: (name: string) => Promise<THREE.Texture>;
  private readonly lines = new Map<string, { mesh: THREE.Mesh; scroll: number; capacity: number }>();
  private readonly textures = new Map<string, Promise<THREE.Texture | null>>();

  constructor(scene: THREE.Scene, loadTexture: (name: string) => Promise<THREE.Texture>) {
    this.scene = scene;
    this.loadTexture = loadTexture;
  }

  private material(def: StreamDef): THREE.MeshBasicMaterial {
    const material = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
    if (def.texture) {
      const key = def.texture.toLowerCase();
      let t = this.textures.get(key);
      if (!t) {
        t = this.loadTexture(def.texture).then(
          (tex) => {
            tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
            return tex;
          },
          () => null,
        );
        this.textures.set(key, t);
      }
      void t.then((tex) => {
        if (tex) {
          material.map = tex;
          material.needsUpdate = true;
        }
      });
    }
    return material;
  }

  /** Draws the given polylines this frame (keyed); polylines not listed are removed. */
  update(dt: number, camera: THREE.Camera, active: Array<{ key: string; def: StreamDef; points: THREE.Vector3[] }>): void {
    const seen = new Set<string>();
    const eye = camera.getWorldPosition(new THREE.Vector3());
    const side = new THREE.Vector3();
    const dir = new THREE.Vector3();
    const toEye = new THREE.Vector3();
    for (const a of active) {
      if (a.points.length < 2) continue;
      seen.add(a.key);
      let line = this.lines.get(a.key);
      if (!line || line.capacity < a.points.length) {
        if (line) {
          this.scene.remove(line.mesh);
          line.mesh.geometry.dispose();
        }
        const capacity = Math.max(a.points.length, 8);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(capacity * 2 * 3), 3));
        geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(capacity * 2 * 2), 2));
        const mesh = new THREE.Mesh(geometry, line?.mesh.material ?? this.material(a.def));
        mesh.frustumCulled = false;
        mesh.renderOrder = 5;
        this.scene.add(mesh);
        line = { mesh, scroll: line?.scroll ?? 0, capacity };
        this.lines.set(a.key, line);
      }
      // UV offset rate is per draw in the engine; treat it as per 30 Hz frame.
      line.scroll += a.def.scrollRate * dt;
      const geometry = line.mesh.geometry;
      const pos = geometry.getAttribute('position') as THREE.BufferAttribute;
      const uv = geometry.getAttribute('uv') as THREE.BufferAttribute;
      const n = a.points.length;
      const index: number[] = [];
      for (let i = 0; i < n; i++) {
        const p = a.points[i]!;
        const prev = a.points[Math.max(0, i - 1)]!;
        const next = a.points[Math.min(n - 1, i + 1)]!;
        dir.subVectors(next, prev).normalize();
        toEye.subVectors(eye, p).normalize();
        side.crossVectors(dir, toEye).normalize().multiplyScalar(a.def.width / 2);
        pos.setXYZ(i * 2, p.x + side.x, p.y + side.y, p.z + side.z);
        pos.setXYZ(i * 2 + 1, p.x - side.x, p.y - side.y, p.z - side.z);
        const u = i * a.def.tileFactor;
        uv.setXY(i * 2, u, line.scroll);
        uv.setXY(i * 2 + 1, u, line.scroll + 1);
        if (i < n - 1) {
          const k = i * 2;
          index.push(k, k + 1, k + 2, k + 1, k + 3, k + 2);
        }
      }
      geometry.setIndex(index);
      geometry.setDrawRange(0, index.length);
      pos.needsUpdate = true;
      uv.needsUpdate = true;
    }
    for (const [key, line] of this.lines) {
      if (!seen.has(key)) {
        this.scene.remove(line.mesh);
        line.mesh.geometry.dispose();
        this.lines.delete(key);
      }
    }
  }
}
