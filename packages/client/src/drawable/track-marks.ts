import * as THREE from 'three';

const MAX_SEGMENTS = 3000;
const SEGMENT_LENGTH = 6;
const FADE_SECONDS = 18;

interface Emitter {
  last: THREE.Vector2 | undefined;
}

/**
 * Tread marks left by tracked vehicles (W3DTankDraw `TrackMarks`): short ground-aligned
 * quads laid every few units of travel, fading out over time. One instanced draw call per
 * texture; the oldest segments are recycled.
 */
export class TrackMarks {
  private readonly scene: THREE.Scene;
  private readonly loadTexture: (name: string) => Promise<THREE.Texture>;
  private readonly groundHeight: (x: number, y: number) => number;
  private readonly layers = new Map<string, { mesh: THREE.InstancedMesh; born: Float32Array; alpha: THREE.InstancedBufferAttribute; next: number }>();
  private readonly emitters = new Map<number, Emitter>();
  private clock = 0;
  private readonly dummy = new THREE.Object3D();

  constructor(scene: THREE.Scene, loadTexture: (name: string) => Promise<THREE.Texture>, groundHeight: (x: number, y: number) => number) {
    this.scene = scene;
    this.loadTexture = loadTexture;
    this.groundHeight = groundHeight;
  }

  private layer(texture: string): { mesh: THREE.InstancedMesh; born: Float32Array; alpha: THREE.InstancedBufferAttribute; next: number } {
    let layer = this.layers.get(texture);
    if (layer) {
      return layer;
    }
    const geometry = new THREE.PlaneGeometry(1, 1);
    const alpha = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SEGMENTS), 1);
    geometry.setAttribute('aAlpha', alpha);
    const material = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, color: 0x6b5a40, polygonOffset: true, polygonOffsetFactor: -2 });
    material.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aAlpha;\nvarying float vAlpha;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvAlpha = aAlpha;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vAlpha;')
        .replace('#include <opaque_fragment>', 'diffuseColor.a *= vAlpha;\n#include <opaque_fragment>');
    };
    void this.loadTexture(texture).then((t) => {
      material.map = t;
      material.color.set(0xffffff);
      material.needsUpdate = true;
    });
    const mesh = new THREE.InstancedMesh(geometry, material, MAX_SEGMENTS);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.renderOrder = 1;
    this.scene.add(mesh);
    layer = { mesh, born: new Float32Array(MAX_SEGMENTS).fill(-1e9), alpha, next: 0 };
    this.layers.set(texture, layer);
    return layer;
  }

  /** Called every frame for each tracked vehicle while it moves. */
  track(id: number, texture: string, x: number, y: number, heading: number, width: number): void {
    let e = this.emitters.get(id);
    if (!e) {
      e = { last: undefined };
      this.emitters.set(id, e);
    }
    const here = new THREE.Vector2(x, y);
    if (e.last && e.last.distanceTo(here) < SEGMENT_LENGTH) {
      return;
    }
    const from = e.last ?? here;
    e.last = here;
    const layer = this.layer(texture);
    const i = layer.next;
    layer.next = (layer.next + 1) % MAX_SEGMENTS;
    layer.mesh.count = Math.min(MAX_SEGMENTS, Math.max(layer.mesh.count, i + 1));
    const mid = from.clone().add(here).multiplyScalar(0.5);
    this.dummy.position.set(mid.x, mid.y, this.groundHeight(mid.x, mid.y) + 0.15);
    this.dummy.rotation.set(0, 0, heading + Math.PI / 2);
    this.dummy.scale.set(width, Math.max(SEGMENT_LENGTH, from.distanceTo(here)) + 1, 1);
    this.dummy.updateMatrix();
    layer.mesh.setMatrixAt(i, this.dummy.matrix);
    layer.mesh.instanceMatrix.needsUpdate = true;
    layer.born[i] = this.clock;
  }

  forget(id: number): void {
    this.emitters.delete(id);
  }

  update(dt: number): void {
    this.clock += dt;
    for (const layer of this.layers.values()) {
      const a = layer.alpha.array as Float32Array;
      for (let i = 0; i < layer.mesh.count; i++) {
        const age = this.clock - layer.born[i]!;
        a[i] = Math.max(0, 0.75 * (1 - age / FADE_SECONDS));
      }
      layer.alpha.needsUpdate = true;
    }
  }
}
