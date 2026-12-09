/**
 * Batched particle rendering: one instanced draw call per (texture, shader) for billboards and one
 * per (texture, shader) for streak ribbons. Mirrors W3DParticleSys.cpp: quads of `size` width,
 * rotated by the particle angle in view space (or on the XY plane when IsGroundAligned), texture ×
 * vertex color, blended with the W3D sprite shader presets.
 *
 * Colors are produced in gamma space and written without further conversion: the scene renders
 * straight to the sRGB canvas, so blending happens in gamma space like the original D3D8 renderer.
 */
import * as THREE from 'three';
import { effectsVisible } from './visibility.ts';
import type { ParticleManager, ParticleSystem } from './particles.ts';
import { SHADER_ADDITIVE, SHADER_ALPHA, SHADER_ALPHA_TEST, SHADER_MULTIPLY, TYPE_STREAK } from './template.ts';

/** W3D alpha test reference (0x60). */
const ALPHA_TEST_REF = 0x60 / 255;

const COMMON_FRAGMENT = /* glsl */ `
uniform sampler2D map;
varying vec2 vUv;
varying vec4 vColor;
vec3 toGamma(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
void main() {
  vec4 tex = texture2D(map, vUv);
#if DECODE == 1
  tex.rgb = toGamma(tex.rgb);
#endif
  vec4 color = clamp(vColor, 0.0, 1.0);
  vec3 rgb = tex.rgb * color.rgb;
#if MODE == 1
  gl_FragColor = vec4(rgb, 1.0);
#elif MODE == 2
  gl_FragColor = vec4(rgb, tex.a * color.a);
#elif MODE == 3
  if (tex.a * color.a < ${ALPHA_TEST_REF.toFixed(4)}) discard;
  gl_FragColor = vec4(rgb, 1.0);
#else
  gl_FragColor = vec4(rgb, 1.0);
#endif
}
`;

const SPRITE_VERTEX = /* glsl */ `
attribute vec4 iPosSize;
attribute vec4 iColor;
attribute vec2 iRot;
varying vec2 vUv;
varying vec4 vColor;
void main() {
  float c = cos(iRot.x);
  float s = sin(iRot.x);
  vec2 off = vec2(position.x * c - position.y * s, position.x * s + position.y * c) * iPosSize.w;
  vUv = vec2(position.x + 0.5, 0.5 - position.y);
  vColor = iColor;
  vec4 mv;
  if (iRot.y > 0.5) {
    mv = modelViewMatrix * vec4(iPosSize.xyz + vec3(off, 0.0), 1.0);
  } else {
    mv = modelViewMatrix * vec4(iPosSize.xyz, 1.0);
    mv.xy += off;
    // Depth-only pull toward the camera by half the size: big smoke billboards otherwise cut hard
    // lines where they intersect the terrain. The projected footprint is unchanged.
    vec4 clip = projectionMatrix * mv;
    vec4 pulled = projectionMatrix * vec4(mv.xy, mv.z + min(iPosSize.w * 0.5, -mv.z * 0.5), 1.0);
    clip.z = pulled.z / pulled.w * clip.w;
    gl_Position = clip;
    return;
  }
  gl_Position = projectionMatrix * mv;
}
`;

const RIBBON_VERTEX = /* glsl */ `
attribute vec4 iP0;
attribute vec4 iP1;
attribute vec4 iC0;
attribute vec4 iC1;
varying vec2 vUv;
varying vec4 vColor;
void main() {
  float t = position.x;
  vec3 p = mix(iP0.xyz, iP1.xyz, t);
  float w = mix(iP0.w, iP1.w, t);
  vec3 dir = iP1.xyz - iP0.xyz;
  vec3 side = cross(dir, cameraPosition - p);
  float len = length(side);
  side = len > 1e-6 ? side / len : vec3(0.0, 0.0, 1.0);
  p += side * position.y * w;
  vUv = vec2(position.y + 0.5, t);
  vColor = mix(iC0, iC1, t);
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}
`;

function makeMaterial(vertexShader: string, texture: THREE.Texture, shader: number): THREE.ShaderMaterial {
  const mode = shader === SHADER_ADDITIVE ? 1 : shader === SHADER_ALPHA ? 2 : shader === SHADER_ALPHA_TEST ? 3 : 4;
  const material = new THREE.ShaderMaterial({
    uniforms: { map: { value: texture } },
    vertexShader,
    fragmentShader: COMMON_FRAGMENT,
    defines: { MODE: mode, DECODE: texture.colorSpace === THREE.SRGBColorSpace ? 1 : 0 },
    depthTest: true,
    depthWrite: mode === 3,
    transparent: mode !== 3,
    side: THREE.DoubleSide,
  });
  if (mode === 3) {
    material.blending = THREE.NoBlending;
  } else {
    material.blending = THREE.CustomBlending;
    material.blendEquation = THREE.AddEquation;
    if (mode === 1) {
      material.blendSrc = THREE.OneFactor;
      material.blendDst = THREE.OneFactor;
    } else if (mode === 2) {
      material.blendSrc = THREE.SrcAlphaFactor;
      material.blendDst = THREE.OneMinusSrcAlphaFactor;
    } else {
      material.blendSrc = THREE.ZeroFactor;
      material.blendDst = THREE.SrcColorFactor;
    }
  }
  return material;
}

/** Draw order of the shader groups (the engine draws in system creation order; batching can't). */
function renderOrderFor(shader: number): number {
  switch (shader) {
    case SHADER_ALPHA_TEST:
      return 10;
    case SHADER_MULTIPLY:
      return 11;
    case SHADER_ALPHA:
      return 12;
    default:
      return 13;
  }
}

/** Growable instanced batch: fixed base geometry + packed per-instance float attributes. */
class InstanceBatch {
  readonly mesh: THREE.Mesh;
  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly layout: Array<{ name: string; size: number }>;
  arrays: Float32Array[] = [];
  private attributes: THREE.InstancedBufferAttribute[] = [];
  capacity = 0;
  count = 0;

  constructor(base: THREE.BufferGeometry, layout: Array<{ name: string; size: number }>, material: THREE.Material, renderOrder: number) {
    this.geometry = new THREE.InstancedBufferGeometry();
    // own copies of the tiny base buffers so disposing this geometry never touches other batches
    this.geometry.setIndex(base.index ? base.index.clone() : null);
    this.geometry.setAttribute('position', base.getAttribute('position').clone());
    this.layout = layout;
    this.grow(256);
    this.mesh = new THREE.Mesh(this.geometry, material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = renderOrder;
    this.mesh.matrixAutoUpdate = false;
  }

  /** Ensures room for `needed` instances (reallocates only when the batch grows). */
  reserve(needed: number): void {
    if (needed > this.capacity) {
      let cap = this.capacity;
      while (cap < needed) {
        cap *= 2;
      }
      this.grow(cap);
    }
  }

  private grow(capacity: number): void {
    const old = this.arrays;
    this.arrays = [];
    this.attributes = [];
    this.layout.forEach((entry, i) => {
      const array = new Float32Array(capacity * entry.size);
      const prev = old[i];
      if (prev) {
        array.set(prev);
      }
      const attr = new THREE.InstancedBufferAttribute(array, entry.size);
      attr.setUsage(THREE.DynamicDrawUsage);
      this.geometry.setAttribute(entry.name, attr);
      this.arrays.push(array);
      this.attributes.push(attr);
    });
    this.capacity = capacity;
    // attribute objects changed: three rebuilds the VAO for the new buffers
    this.geometry.dispose();
  }

  commit(): void {
    this.geometry.instanceCount = this.count;
    this.mesh.visible = this.count > 0;
    if (this.count === 0) {
      return;
    }
    this.layout.forEach((entry, i) => {
      const attr = this.attributes[i]!;
      attr.clearUpdateRanges();
      attr.addUpdateRange(0, this.count * entry.size);
      attr.needsUpdate = true;
    });
  }

  dispose(): void {
    this.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.mesh.removeFromParent();
  }
}

const SPRITE_LAYOUT = [
  { name: 'iPosSize', size: 4 },
  { name: 'iColor', size: 4 },
  { name: 'iRot', size: 2 },
];
const RIBBON_LAYOUT = [
  { name: 'iP0', size: 4 },
  { name: 'iP1', size: 4 },
  { name: 'iC0', size: 4 },
  { name: 'iC1', size: 4 },
];

let spriteBase: THREE.BufferGeometry | null = null;
let ribbonBase: THREE.BufferGeometry | null = null;

function getSpriteBase(): THREE.BufferGeometry {
  spriteBase ??= new THREE.PlaneGeometry(1, 1);
  return spriteBase;
}

/** Unit ribbon: x = 0..1 along the segment, y = -0.5..0.5 across. */
function getRibbonBase(): THREE.BufferGeometry {
  if (!ribbonBase) {
    ribbonBase = new THREE.BufferGeometry();
    ribbonBase.setAttribute('position', new THREE.Float32BufferAttribute([0, -0.5, 0, 1, -0.5, 0, 1, 0.5, 0, 0, 0.5, 0], 3));
    ribbonBase.setIndex([0, 1, 2, 0, 2, 3]);
  }
  return ribbonBase;
}

/** Soft radial glow used when a particle texture is missing. */
function makeFallbackTexture(): THREE.Texture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  return tex;
}

/** Lazily loaded particle textures; entries stay `null` until the texture arrives. */
export class TextureStore {
  private readonly load: (name: string) => Promise<THREE.Texture>;
  private readonly entries = new Map<string, THREE.Texture | null>();
  private fallback: THREE.Texture | null = null;

  constructor(load: (name: string) => Promise<THREE.Texture>) {
    this.load = load;
  }

  /** The texture, or null while loading (first call starts the load). */
  get(name: string): THREE.Texture | null {
    const key = name.toLowerCase();
    const entry = this.entries.get(key);
    if (entry !== undefined) {
      return entry;
    }
    this.entries.set(key, null);
    void this.load(name).then(
      (tex) => {
        this.entries.set(key, this.prepare(tex, name));
      },
      () => {
        this.entries.set(key, this.getFallback(name));
      },
    );
    return null;
  }

  private prepare(tex: THREE.Texture, name: string): THREE.Texture {
    if (tex.name === '<missing>') {
      return this.getFallback(name);
    }
    if (tex.wrapS !== THREE.ClampToEdgeWrapping || tex.wrapT !== THREE.ClampToEdgeWrapping) {
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.needsUpdate = true;
    }
    return tex;
  }

  private getFallback(name: string): THREE.Texture {
    console.warn(`[fx] particle texture ${name} missing, using a soft glow`);
    this.fallback ??= makeFallbackTexture();
    return this.fallback;
  }
}

/** Ribbon instance writer shared by streaks and tracers. */
export class RibbonWriter {
  batch: InstanceBatch;

  constructor(batch: InstanceBatch) {
    this.batch = batch;
  }

  push(
    x0: number, y0: number, z0: number, w0: number, r0: number, g0: number, b0: number, a0: number,
    x1: number, y1: number, z1: number, w1: number, r1: number, g1: number, b1: number, a1: number,
  ): void {
    const batch = this.batch;
    batch.reserve(batch.count + 1);
    const i = batch.count++ * 4;
    const [p0, p1, c0, c1] = batch.arrays as [Float32Array, Float32Array, Float32Array, Float32Array];
    p0[i] = x0;
    p0[i + 1] = y0;
    p0[i + 2] = z0;
    p0[i + 3] = w0;
    p1[i] = x1;
    p1[i + 1] = y1;
    p1[i + 2] = z1;
    p1[i + 3] = w1;
    c0[i] = r0;
    c0[i + 1] = g0;
    c0[i + 2] = b0;
    c0[i + 3] = a0;
    c1[i] = r1;
    c1[i + 1] = g1;
    c1[i + 2] = b1;
    c1[i + 3] = a1;
  }
}

/** Collects all live particles into per-(texture, shader) batches each frame. */
export class ParticleRenderer {
  private readonly scene: THREE.Scene;
  readonly textures: TextureStore;
  private readonly group = new THREE.Group();
  private readonly spriteBatches = new Map<string, InstanceBatch>();
  private readonly ribbonBatches = new Map<string, InstanceBatch>();
  private readonly active: InstanceBatch[] = [];
  /** Number of particles written last frame. */
  drawnParticles = 0;

  constructor(scene: THREE.Scene, textures: TextureStore) {
    this.scene = scene;
    this.textures = textures;
    this.group.name = 'fx-particles';
    this.group.matrixAutoUpdate = false;
    scene.add(this.group);
  }

  get drawCalls(): number {
    let n = 0;
    for (const b of this.active) {
      if (b.count > 0) {
        n++;
      }
    }
    return n;
  }

  private batch(map: Map<string, InstanceBatch>, ribbon: boolean, texture: THREE.Texture, shader: number): InstanceBatch {
    const key = `${texture.uuid}|${shader}`;
    let b = map.get(key);
    if (!b) {
      const material = makeMaterial(ribbon ? RIBBON_VERTEX : SPRITE_VERTEX, texture, shader);
      b = new InstanceBatch(ribbon ? getRibbonBase() : getSpriteBase(), ribbon ? RIBBON_LAYOUT : SPRITE_LAYOUT, material, renderOrderFor(shader));
      b.mesh.name = `fx:${texture.name}:${shader}${ribbon ? ':streak' : ''}`;
      map.set(key, b);
      this.active.push(b);
      this.group.add(b.mesh);
    }
    return b;
  }

  /** Ribbon batch for arbitrary textures (tracers). */
  ribbonWriter(texture: THREE.Texture, shader: number): RibbonWriter {
    return new RibbonWriter(this.batch(this.ribbonBatches, true, texture, shader));
  }

  begin(): void {
    for (const b of this.active) {
      b.count = 0;
    }
    this.drawnParticles = 0;
  }

  /** Writes all systems; `alpha` interpolates between the previous and current logic frame. */
  writeSystems(manager: ParticleManager, alpha: number): void {
    for (const sys of manager.systems) {
      if (sys.aliveCount === 0 || sys.removed || !effectsVisible(sys.visibilityOwner ?? sys.master?.visibilityOwner ?? null)) {
        continue;
      }
      const t = sys.template;
      if (t.isSmudge || !t.particleName || t.shader < SHADER_ADDITIVE || t.shader > SHADER_MULTIPLY) {
        continue;
      }
      const texture = this.textures.get(t.particleName);
      if (!texture) {
        continue; // still loading
      }
      if (t.type === TYPE_STREAK) {
        this.writeStreak(sys, texture, alpha);
      } else {
        this.writeSprites(sys, texture, alpha);
      }
    }
  }

  private writeSprites(sys: ParticleSystem, texture: THREE.Texture, alpha: number): void {
    const t = sys.template;
    const b = this.batch(this.spriteBatches, false, texture, t.shader);
    b.reserve(b.count + sys.aliveCount);
    const [ps, col, rot] = b.arrays as [Float32Array, Float32Array, Float32Array];
    const ground = t.isGroundAligned ? 1 : 0;
    const additive = t.shader === SHADER_ADDITIVE;
    let n = b.count;
    for (const p of sys.particles) {
      if (p.dead) {
        continue;
      }
      const i4 = n * 4;
      ps[i4] = p.px + (p.x - p.px) * alpha;
      ps[i4 + 1] = p.py + (p.y - p.py) * alpha;
      ps[i4 + 2] = p.pz + (p.z - p.pz) * alpha;
      ps[i4 + 3] = p.prevSize + (p.size - p.prevSize) * alpha;
      col[i4] = p.r;
      col[i4 + 1] = p.g;
      col[i4 + 2] = p.b;
      col[i4 + 3] = additive ? 1 : p.alpha;
      rot[n * 2] = p.angle;
      rot[n * 2 + 1] = ground;
      n++;
    }
    this.drawnParticles += n - b.count;
    b.count = n;
  }

  private writeStreak(sys: ParticleSystem, texture: THREE.Texture, alpha: number): void {
    if (sys.aliveCount < 2) {
      return;
    }
    const t = sys.template;
    const b = this.batch(this.ribbonBatches, true, texture, t.shader);
    b.reserve(b.count + sys.aliveCount);
    const [p0, p1, c0, c1] = b.arrays as [Float32Array, Float32Array, Float32Array, Float32Array];
    const additive = t.shader === SHADER_ADDITIVE;
    let prev = null as (typeof sys.particles)[number] | null;
    let first = true;
    let n = b.count;
    let px = 0;
    let py = 0;
    let pz = 0;
    let pw = 0;
    for (const p of sys.particles) {
      if (p.dead) {
        continue;
      }
      const x = p.px + (p.x - p.px) * alpha;
      const y = p.py + (p.y - p.py) * alpha;
      const z = p.pz + (p.z - p.pz) * alpha;
      const w = p.prevSize + (p.size - p.prevSize) * alpha;
      if (prev) {
        const i = n * 4;
        p0[i] = px;
        p0[i + 1] = py;
        p0[i + 2] = pz;
        p0[i + 3] = pw;
        p1[i] = x;
        p1[i + 1] = y;
        p1[i + 2] = z;
        p1[i + 3] = w;
        // the oldest point is forced to transparent black (W3DParticleSys: "eliminates the scissor edge")
        if (first) {
          c0[i] = c0[i + 1] = c0[i + 2] = c0[i + 3] = 0;
          first = false;
        } else {
          c0[i] = prev.r;
          c0[i + 1] = prev.g;
          c0[i + 2] = prev.b;
          c0[i + 3] = additive ? 1 : prev.alpha;
        }
        c1[i] = p.r;
        c1[i + 1] = p.g;
        c1[i + 2] = p.b;
        c1[i + 3] = additive ? 1 : p.alpha;
        n++;
      }
      prev = p;
      px = x;
      py = y;
      pz = z;
      pw = w;
    }
    this.drawnParticles += sys.aliveCount;
    b.count = n;
  }

  end(): void {
    for (const b of this.active) {
      b.commit();
    }
  }

  dispose(): void {
    for (const b of this.active) {
      b.dispose();
    }
    this.active.length = 0;
    this.spriteBatches.clear();
    this.ribbonBatches.clear();
    this.scene.remove(this.group);
  }
}
