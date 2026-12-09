import * as THREE from 'three';
import { RuleBlock, type Rules } from '@gw/sim/rules.ts';

const normalized = (name: string): string => name.replace(/RadiusCursor$/i, '').replace(/_/g, '').toUpperCase();

/** InGameUI's command-specific ground cursor; NONE is intentionally empty (e.g. capture). */
export function radiusCursorDefinition(rules: Rules, type: string | undefined): RuleBlock | undefined {
  if (!type || type === 'NONE') return undefined;
  const key = type === 'ARTILLERYBARRAGE' ? 'ARTILLERY' : normalized(type);
  const node = rules.get('InGameUI', '')?.nodes.find((n) => n.length === 3 && normalized(n[0]) === key);
  return node?.length === 3 ? new RuleBlock(node[2]) : undefined;
}

export function radiusCursorOpacity(block: RuleBlock, seconds: number): number {
  const min = block.num('OpacityMin', 1);
  const max = block.num('OpacityMax', 1);
  const period = Math.max(0.001, block.num('OpacityThrobTime', 1000) / 1000);
  return min + (max - min) * 0.5 * (Math.sin(seconds / period * Math.PI * 2) + 1);
}

export class RadiusCursor {
  private readonly geometry = new THREE.PlaneGeometry(1, 1, 32, 32);
  private readonly material = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  private readonly mesh = new THREE.Mesh(this.geometry, this.material);
  private textureName = '';
  private lastPosition = '';

  private readonly rules: Rules;
  private readonly loadTexture: (name: string) => Promise<THREE.Texture>;
  private readonly groundHeight: (x: number, y: number) => number;

  constructor(scene: THREE.Scene, rules: Rules, loadTexture: (name: string) => Promise<THREE.Texture>, groundHeight: (x: number, y: number) => number) {
    this.rules = rules;
    this.loadTexture = loadTexture;
    this.groundHeight = groundHeight;
    this.mesh.visible = false;
    this.mesh.renderOrder = 2;
    scene.add(this.mesh);
  }

  update(type: string | undefined, radius: number, at: { x: number; y: number } | undefined, seconds: number): void {
    const block = radiusCursorDefinition(this.rules, type);
    const texture = block?.get('Texture')?.trim();
    if (!block || !texture || radius <= 0 || !at) { this.mesh.visible = false; return; }
    if (texture !== this.textureName) {
      this.textureName = texture;
      this.material.map = null;
      void this.loadTexture(`${texture}.tga`).then((map) => {
        if (this.textureName !== texture) return;
        map.wrapS = map.wrapT = THREE.ClampToEdgeWrapping;
        this.material.map = map;
        this.material.needsUpdate = true;
      });
    }
    this.mesh.visible = this.material.map !== null;
    const rgb = /R:\s*(\d+)\s+G:\s*(\d+)\s+B:\s*(\d+)/i.exec(block.get('Color') ?? '');
    this.material.color.setRGB(Number(rgb?.[1] ?? 255) / 255, Number(rgb?.[2] ?? 255) / 255, Number(rgb?.[3] ?? 255) / 255, THREE.SRGBColorSpace);
    this.material.opacity = radiusCursorOpacity(block, seconds);
    this.material.blending = /ADDITIVE/i.test(block.get('Style') ?? '') ? THREE.AdditiveBlending : THREE.NormalBlending;
    const position = `${at.x}:${at.y}:${radius}`;
    if (position !== this.lastPosition) {
      this.lastPosition = position;
      const vertices = this.geometry.attributes.position!;
      for (let i = 0; i < vertices.count; i++) {
        const x = at.x + vertices.getX(i) * radius * 2;
        const y = at.y + vertices.getY(i) * radius * 2;
        vertices.setZ(i, this.groundHeight(x, y) + 0.2);
      }
      vertices.needsUpdate = true;
      this.geometry.computeBoundingSphere();
      this.mesh.position.set(at.x, at.y, 0);
      this.mesh.scale.set(radius * 2, radius * 2, 1);
    }
  }
}
