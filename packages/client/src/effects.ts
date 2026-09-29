import * as THREE from 'three';

/** Soft round glow texture shared by all effect sprites. */
function glowTexture(): THREE.Texture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.35, 'rgba(255,230,160,0.8)');
  g.addColorStop(1, 'rgba(255,120,20,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

interface Effect {
  object: THREE.Object3D;
  age: number;
  life: number;
  update(t: number): void;
}

/**
 * Lightweight combat effects: muzzle flashes, tracers, projectiles and explosions.
 * Placeholder for the original FXList/ParticleSystem data, which is a later milestone.
 */
export class Effects {
  private readonly scene: THREE.Scene;
  private readonly active: Effect[] = [];
  private readonly glow = glowTexture();
  private readonly tracerMaterial = new THREE.LineBasicMaterial({ color: 0xffe9a0, transparent: true, opacity: 0.9 });

  constructor(scene: THREE.Scene) {
    this.scene = scene;
  }

  private sprite(color: number, additive = true): THREE.Sprite {
    const material = new THREE.SpriteMaterial({
      map: this.glow,
      color,
      transparent: true,
      depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    return new THREE.Sprite(material);
  }

  flash(at: THREE.Vector3, size = 8): void {
    const s = this.sprite(0xfff0c0);
    s.position.copy(at);
    this.add(s, 0.08, (t) => {
      s.scale.setScalar(size * (1 - t * 0.5));
      s.material.opacity = 1 - t;
    });
  }

  tracer(from: THREE.Vector3, to: THREE.Vector3): void {
    const geometry = new THREE.BufferGeometry().setFromPoints([from, to]);
    const line = new THREE.Line(geometry, this.tracerMaterial.clone());
    this.add(line, 0.06, (t) => {
      (line.material as THREE.LineBasicMaterial).opacity = 0.9 * (1 - t);
    }, () => geometry.dispose());
  }

  projectile(from: THREE.Vector3, to: THREE.Vector3, seconds: number, color = 0xffd080): void {
    const s = this.sprite(color);
    s.scale.setScalar(5);
    const arc = from.distanceTo(to) * 0.08;
    this.add(s, Math.max(0.05, seconds), (t) => {
      s.position.lerpVectors(from, to, t);
      s.position.z += Math.sin(t * Math.PI) * arc;
    });
  }

  explosion(at: THREE.Vector3, size: number): void {
    const core = this.sprite(0xffc070);
    core.position.copy(at);
    core.position.z += size * 0.3;
    this.add(core, 0.5, (t) => {
      core.scale.setScalar(size * (0.6 + t * 1.6));
      core.material.opacity = 1 - t;
    });
    const smoke = this.sprite(0x3a342c, false);
    smoke.position.copy(at);
    this.add(smoke, 1.6, (t) => {
      smoke.position.z = at.z + size * 0.4 + t * size;
      smoke.scale.setScalar(size * (0.8 + t * 1.5));
      smoke.material.opacity = 0.55 * (1 - t);
    });
  }

  private add(object: THREE.Object3D, life: number, update: (t: number) => void, dispose?: () => void): void {
    this.scene.add(object);
    update(0);
    this.active.push({
      object,
      age: 0,
      life,
      update: (t) => {
        update(t);
        if (t >= 1) {
          dispose?.();
        }
      },
    });
  }

  update(dt: number): void {
    for (let i = this.active.length - 1; i >= 0; i--) {
      const e = this.active[i]!;
      e.age += dt;
      const t = Math.min(1, e.age / e.life);
      e.update(t);
      if (t >= 1) {
        this.scene.remove(e.object);
        const mat = (e.object as THREE.Sprite).material as THREE.Material | undefined;
        mat?.dispose();
        this.active.splice(i, 1);
      }
    }
  }
}
