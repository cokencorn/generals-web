/**
 * Non-particle FXList pieces: bullet tracers (W3DTracerDraw), terrain scorch marks
 * (BaseHeightMap scorches) and light pulses (W3DDynamicLight via W3DDisplay::createLightPulse).
 * All timing is in logic frames (30 Hz), like the engine.
 */
import * as THREE from 'three';
import type { ParticleRenderer } from './renderer.ts';
import { SHADER_ADDITIVE } from './template.ts';

interface Tracer {
  x: number;
  y: number;
  z: number;
  px: number;
  py: number;
  pz: number;
  dx: number;
  dy: number;
  dz: number;
  speed: number;
  length: number;
  width: number;
  r: number;
  g: number;
  b: number;
  opacity: number;
  framesLeft: number;
}

/** Soft line texture: bright core across the width, fading at the two ends along the length. */
function makeTracerTexture(): THREE.Texture {
  const w = 16;
  const h = 64;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const along = y / (h - 1);
    const lengthFade = Math.min(1, along * 4) * Math.min(1, (1 - along) * 8);
    for (let x = 0; x < w; x++) {
      const across = 1 - Math.abs((x + 0.5) / w - 0.5) * 2;
      const v = Math.round(255 * Math.pow(across, 1.5) * lengthFade);
      const i = (y * w + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = v;
      data[i + 3] = v;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** Tracer drawables: a Length×Width line flying Speed units per frame, fading until expiry. */
export class TracerSystem {
  private readonly tracers: Tracer[] = [];
  private readonly pool: Tracer[] = [];
  private texture: THREE.Texture | null = null;

  get count(): number {
    return this.tracers.length;
  }

  /** TracerFXNugget::doFXPos. `speed` is in units per frame. */
  spawn(from: THREE.Vector3, to: THREE.Vector3, speed: number, length: number, width: number, color: THREE.Color, decayAt: number): void {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist <= 0) {
      return;
    }
    const travel = dist - length;
    const frames = travel >= 0 && speed > 0 ? travel / speed : 1;
    const t = this.pool.pop() ?? ({} as Tracer);
    t.x = t.px = from.x;
    t.y = t.py = from.y;
    t.z = t.pz = from.z;
    t.dx = dx / dist;
    t.dy = dy / dist;
    t.dz = dz / dist;
    t.speed = speed;
    t.length = length;
    t.width = width;
    t.r = color.r;
    t.g = color.g;
    t.b = color.b;
    t.opacity = 1;
    t.framesLeft = Math.max(1, Math.ceil(frames * decayAt));
    this.tracers.push(t);
  }

  step(): void {
    let write = 0;
    const list = this.tracers;
    for (let i = 0; i < list.length; i++) {
      const t = list[i]!;
      t.opacity -= t.opacity / t.framesLeft;
      t.px = t.x;
      t.py = t.y;
      t.pz = t.z;
      t.x += t.dx * t.speed;
      t.y += t.dy * t.speed;
      t.z += t.dz * t.speed;
      if (--t.framesLeft <= 0) {
        this.pool.push(t);
      } else {
        list[write++] = t;
      }
    }
    list.length = write;
  }

  write(renderer: ParticleRenderer, alpha: number): void {
    if (this.tracers.length === 0) {
      return;
    }
    this.texture ??= makeTracerTexture();
    const writer = renderer.ribbonWriter(this.texture, SHADER_ADDITIVE);
    for (const t of this.tracers) {
      const x = t.px + (t.x - t.px) * alpha;
      const y = t.py + (t.y - t.py) * alpha;
      const z = t.pz + (t.z - t.pz) * alpha;
      const o = t.opacity;
      writer.push(
        x, y, z, t.width, t.r * o, t.g * o, t.b * o, 1,
        x + t.dx * t.length, y + t.dy * t.length, z + t.dz * t.length, t.width, t.r * o, t.g * o, t.b * o, 1,
      );
    }
  }
}

const SCORCH_VERTEX = /* glsl */ `
attribute vec4 iPosRad;
attribute vec2 iUvOffset;
varying vec2 vUv;
void main() {
  vUv = (iUvOffset + 0.5 + position.xy) / 4.0;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(iPosRad.xyz + vec3(position.xy * 2.0 * iPosRad.w, 0.0), 1.0);
}
`;

const SCORCH_FRAGMENT = /* glsl */ `
uniform sampler2D map;
varying vec2 vUv;
vec3 toGamma(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
void main() {
  vec4 tex = texture2D(map, vUv);
#if DECODE == 1
  tex.rgb = toGamma(tex.rgb);
#endif
  gl_FragColor = tex;
}
`;

/** MAX_SCORCH_MARKS in BaseHeightMap.h. */
const MAX_SCORCHES = 500;
/** SCORCH_PER_ROW: the scorch atlas (EXScorch01) is a grid spaced 1.5 cells apart. */
const SCORCH_PER_ROW = 3;

/** Permanent terrain scorch marks from EXScorch01.tga (oldest replaced once 500 exist). */
export class ScorchSystem {
  private readonly scene: THREE.Scene;
  private readonly loadTexture: (name: string) => Promise<THREE.Texture>;
  private mesh: THREE.Mesh | null = null;
  private geometry: THREE.InstancedBufferGeometry | null = null;
  private posRad = new Float32Array(MAX_SCORCHES * 4);
  private uvOffset = new Float32Array(MAX_SCORCHES * 2);
  private count = 0;
  private next = 0;
  private loading = false;

  constructor(scene: THREE.Scene, loadTexture: (name: string) => Promise<THREE.Texture>) {
    this.scene = scene;
    this.loadTexture = loadTexture;
  }

  /** TheGameClient->addScorch: type 0..3 (SCORCH_1..4); anything else uses cell 0. */
  add(x: number, y: number, z: number, radius: number, type: number): void {
    if (radius <= 0) {
      return;
    }
    const cell = type >= 0 && type < 4 ? type : 0;
    const i = this.next;
    this.next = (this.next + 1) % MAX_SCORCHES;
    this.count = Math.min(MAX_SCORCHES, this.count + 1);
    this.posRad[i * 4] = x;
    this.posRad[i * 4 + 1] = y;
    this.posRad[i * 4 + 2] = z + 0.15;
    this.posRad[i * 4 + 3] = radius;
    this.uvOffset[i * 2] = (cell % SCORCH_PER_ROW) * 1.5;
    this.uvOffset[i * 2 + 1] = Math.floor(cell / SCORCH_PER_ROW) * 1.5;
    this.ensureMesh();
    if (this.geometry) {
      this.geometry.instanceCount = this.count;
      this.geometry.getAttribute('iPosRad').needsUpdate = true;
      this.geometry.getAttribute('iUvOffset').needsUpdate = true;
    }
  }

  private ensureMesh(): void {
    if (this.mesh || this.loading) {
      return;
    }
    this.loading = true;
    void this.loadTexture('EXScorch01.tga').then((texture) => {
      texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
      texture.needsUpdate = true;
      const base = new THREE.PlaneGeometry(1, 1);
      const geometry = new THREE.InstancedBufferGeometry();
      geometry.setIndex(base.index);
      geometry.setAttribute('position', base.getAttribute('position'));
      geometry.setAttribute('iPosRad', new THREE.InstancedBufferAttribute(this.posRad, 4).setUsage(THREE.DynamicDrawUsage));
      geometry.setAttribute('iUvOffset', new THREE.InstancedBufferAttribute(this.uvOffset, 2).setUsage(THREE.DynamicDrawUsage));
      geometry.instanceCount = this.count;
      const material = new THREE.ShaderMaterial({
        uniforms: { map: { value: texture } },
        vertexShader: SCORCH_VERTEX,
        fragmentShader: SCORCH_FRAGMENT,
        defines: { DECODE: texture.colorSpace === THREE.SRGBColorSpace ? 1 : 0 },
        transparent: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = 'fx-scorches';
      mesh.frustumCulled = false;
      mesh.renderOrder = 5;
      this.geometry = geometry;
      this.mesh = mesh;
      this.scene.add(mesh);
    });
  }

  clear(): void {
    this.count = 0;
    this.next = 0;
    if (this.geometry) {
      this.geometry.instanceCount = 0;
    }
  }
}

interface Pulse {
  light: THREE.PointLight;
  x: number;
  y: number;
  z: number;
  color: THREE.Color;
  radius: number;
  increase: number;
  decrease: number;
  age: number;
  active: boolean;
}

/**
 * Light pulses from a fixed pool of point lights (always in the scene so the light count, and with
 * it every lit shader, never changes). W3D lights attenuate linearly from 1 to 1+Radius.
 */
export class LightPulseSystem {
  private readonly pulses: Pulse[] = [];
  /** Peak PointLight intensity multiplier (tune to the scene's lighting). */
  intensity = 4;

  constructor(scene: THREE.Scene, poolSize = 4) {
    for (let i = 0; i < poolSize; i++) {
      const light = new THREE.PointLight(0xffffff, 0, 1, 0);
      light.name = `fx-light-${i}`;
      scene.add(light);
      this.pulses.push({ light, x: 0, y: 0, z: 0, color: new THREE.Color(), radius: 0, increase: 0, decrease: 0, age: 0, active: false });
    }
  }

  /** createLightPulse(pos, color, 1, radius, increaseFrames, decayFrames). */
  spawn(pos: THREE.Vector3, r: number, g: number, b: number, radius: number, increaseFrames: number, decreaseFrames: number): void {
    // W3DDisplay::createLightPulse skips pulses under 2 pathfind cells (they "won't make any visual difference")
    if (1 + radius < 2 * 10 + 1) {
      return;
    }
    let slot = this.pulses.find((p) => !p.active);
    if (!slot) {
      // replace the pulse closest to its end
      slot = this.pulses.reduce((a, p) => (this.remaining(p) < this.remaining(a) ? p : a));
    }
    slot.active = true;
    slot.x = pos.x;
    slot.y = pos.y;
    slot.z = pos.z;
    slot.color.setRGB(r, g, b, THREE.SRGBColorSpace);
    slot.radius = radius;
    slot.increase = increaseFrames;
    slot.decrease = decreaseFrames;
    slot.age = 0;
    slot.light.position.set(pos.x, pos.y, pos.z + 5);
    slot.light.color.copy(slot.color);
    slot.light.distance = 1 + radius;
  }

  private remaining(p: Pulse): number {
    return p.active ? p.increase + p.decrease - p.age : -1;
  }

  /** Advances by `frames` logic frames (fractional for smooth fades). */
  update(frames: number): void {
    for (const p of this.pulses) {
      if (!p.active) {
        continue;
      }
      p.age += frames;
      let level: number;
      if (p.age < p.increase) {
        level = p.age / p.increase;
      } else if (p.age < p.increase + p.decrease) {
        level = 1 - (p.age - p.increase) / Math.max(1, p.decrease);
      } else {
        level = 0;
        p.active = false;
      }
      p.light.intensity = level * this.intensity;
    }
  }
}
