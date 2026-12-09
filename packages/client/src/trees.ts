import * as THREE from 'three';
import type { RuleBlock } from '@gw/sim/rules.ts';
import type { ThingTemplate } from '@gw/sim/templates.ts';
import type { Drawable } from './drawable/drawable.ts';
import type { FxApi } from './drawable/fx-api.ts';

/** ScriptEngine's default breeze (BreezeInfo) and W3DTreeBuffer constants. */
const BREEZE_DIRECTION = Math.PI / 3;
const BREEZE_INTENSITY = (0.07 * Math.PI) / 4;
const BREEZE_LEAN = (0.07 * Math.PI) / 4;
const BREEZE_PERIOD_FRAMES = 30 * 5;
const BREEZE_RANDOMNESS = 0.2;
const SWAY_TYPES = 10;
const ANGULAR_LIMIT = Math.PI / 2 - Math.PI / 64;
const TREE_RADIUS_APPROX = 7;

interface ToppleData {
  doTopple: boolean;
  toppleFx: string | undefined;
  bounceFx: string | undefined;
  killWhenToppled: boolean;
  sinkFrames: number;
  sinkDistance: number;
  initialVelocity: number;
  initialAccel: number;
  bounceVelocity: number;
  minimumSpeed: number;
}

interface Tree {
  drawable: Drawable;
  /** Breeze sway (W3DTreeDraw / SwayClientUpdate); ToppleUpdate props (lamp posts) don't sway. */
  sways: boolean;
  driven: boolean;
  base: THREE.Vector3;
  yaw: number;
  swayType: number;
  data: ToppleData;
  state: 'upright' | 'falling' | 'down' | 'gone';
  dirX: number;
  dirY: number;
  angle: number;
  velocity: number;
  accel: number;
  sinkLeft: number;
}

function toppleData(draw: RuleBlock): ToppleData {
  const pct = (key: string, d: number): number => {
    const v = draw.get(key);
    return v === undefined ? d : parseFloat(v) / (v.includes('%') ? 100 : 1);
  };
  return {
    doTopple: draw.bool('DoTopple', false),
    toppleFx: draw.get('ToppleFX')?.trim(),
    bounceFx: draw.get('BounceFX')?.trim(),
    killWhenToppled: draw.bool('KillWhenFinishedToppling', true),
    sinkFrames: Math.max(1, Math.ceil(draw.num('SinkTime', 10000) * 0.03)),
    sinkDistance: draw.num('SinkDistance', 20),
    initialVelocity: pct('InitialVelocityPercent', 0.2),
    initialAccel: pct('InitialAccelPercent', 0.01),
    bounceVelocity: pct('BounceVelocityPercent', 0.3),
    minimumSpeed: draw.num('MinimumToppleSpeed', 0.5),
  };
}

/**
 * W3DTreeBuffer behaviour for tree props: the breeze sways every tree (a shear proportional to
 * height, W3DTreeBuffer::updateSway + Trees.nvv), and crushers (CrusherLevel > 1) topple the
 * ones marked DoTopple: they fall away from the unit, bounce, then sink and vanish.
 * Stepped at the engine's 30 Hz.
 */
export class TreeSystem {
  private readonly trees: Tree[] = [];
  private readonly swayOffset = new Float32Array(SWAY_TYPES);
  private readonly swayStep = new Float32Array(SWAY_TYPES);
  private readonly swayFactor = new Float32Array(SWAY_TYPES);
  private readonly shear = new THREE.Matrix4();
  private readonly tmp = new THREE.Matrix4();
  private readonly quat = new THREE.Quaternion();
  private readonly tilt = new THREE.Quaternion();
  private readonly axis = new THREE.Vector3();
  private carry = 0;
  private readonly fx: () => FxApi;

  constructor(fx: () => FxApi) {
    this.fx = fx;
    const delta = BREEZE_RANDOMNESS * 0.5;
    for (let i = 0; i < SWAY_TYPES; i++) {
      this.swayStep[i] = (1 / BREEZE_PERIOD_FRAMES) * (1 - delta + Math.random() * 2 * delta);
      this.swayFactor[i] = 1 - delta + Math.random() * 2 * delta;
      this.swayOffset[i] = Math.random();
    }
  }

  /**
   * Registers a prop drawn by W3DTreeDraw, swaying via SwayClientUpdate, or toppling via
   * ToppleUpdate; returns whether it was taken (its transform will animate).
   */
  add(drawable: Drawable, t: ThingTemplate, driven = false): boolean {
    const draw = t.block.blocks('Draw').find((d) => /^W3DTreeDraw/i.test(d.value));
    const topple = t.block.modules('ToppleUpdate')[0];
    const sways = draw !== undefined || t.block.modules('SwayClientUpdate').length > 0;
    if (!sways && !topple) return false;
    const root = drawable.root;
    root.matrixAutoUpdate = false;
    this.trees.push({
      drawable,
      driven,
      base: root.position.clone(),
      yaw: root.rotation.z,
      swayType: Math.floor(Math.random() * SWAY_TYPES),
      sways,
      // ToppleUpdate's own data wins (same fields; it always topples).
      data: topple ? { ...toppleData(topple), doTopple: true } : draw ? toppleData(draw.block) : toppleData({ get: () => undefined, bool: () => false, num: (_k: string, d = 0) => d } as unknown as RuleBlock),
      state: 'upright',
      dirX: 0,
      dirY: 0,
      angle: 0,
      velocity: 0,
      accel: 0,
      sinkLeft: 0,
    });
    return true;
  }

  sync(drawable: Drawable, state: { dirX: number; dirY: number; angle: number; down: boolean; yaw?: number } | undefined): void {
    const tree = this.trees.find((t) => t.drawable === drawable);
    if (!tree || !state) return;
    tree.dirX = state.dirX;
    tree.dirY = state.dirY;
    tree.angle = state.angle;
    if (state.yaw !== undefined) tree.yaw = state.yaw;
    tree.state = state.down ? 'down' : 'falling';
  }

  remove(drawable: Drawable): void {
    const index = this.trees.findIndex((t) => t.drawable === drawable);
    if (index < 0) return;
    this.apply();
    this.trees.splice(index, 1);
    // Preserve the last toppled pose for SlowDeathBehavior's sinking remnant.
    drawable.root.matrix.decompose(drawable.root.position, drawable.root.quaternion, drawable.root.scale);
    drawable.root.matrixAutoUpdate = true;
  }

  update(dt: number, crushers: Array<{ x: number; y: number; radius: number }>): void {
    this.carry += dt;
    while (this.carry >= 1 / 30) {
      this.carry -= 1 / 30;
      this.step(crushers);
    }
    this.apply();
  }

  private step(crushers: Array<{ x: number; y: number; radius: number }>): void {
    for (let i = 0; i < SWAY_TYPES; i++) {
      this.swayOffset[i] = (this.swayOffset[i]! + this.swayStep[i]!) % 1;
    }
    for (const c of crushers) {
      const reach = c.radius + TREE_RADIUS_APPROX;
      for (const t of this.trees) {
        if (t.driven || t.state !== 'upright' || !t.data.doTopple) continue;
        const dx = t.base.x - c.x;
        const dy = t.base.y - c.y;
        if (dx * dx + dy * dy < reach * reach) this.startTopple(t, dx, dy);
      }
    }
    for (let i = this.trees.length - 1; i >= 0; i--) {
      const t = this.trees[i]!;
      if (t.driven) continue;
      if (t.state === 'falling') this.fall(t);
      else if (t.state === 'down' && t.data.killWhenToppled) {
        t.base.z -= t.data.sinkDistance / t.data.sinkFrames;
        if (--t.sinkLeft <= 0) {
          t.drawable.dispose();
          t.state = 'gone';
          this.trees.splice(i, 1);
        }
      }
    }
  }

  /** applyTopplingForce: fall away from the crusher at MinimumToppleSpeed × the initial percents. */
  private startTopple(t: Tree, dx: number, dy: number): void {
    const len = Math.hypot(dx, dy) || 1;
    t.dirX = dx / len;
    t.dirY = dy / len;
    t.velocity = t.data.minimumSpeed * t.data.initialVelocity;
    t.accel = t.data.minimumSpeed * t.data.initialAccel;
    t.state = 'falling';
    this.fx().playFxList(t.data.toppleFx, { position: t.base.clone(), radius: TREE_RADIUS_APPROX });
  }

  /** updateTopplingTree: rotate toward the ground, bounce at the limit, stop when too slow. */
  private fall(t: Tree): void {
    let v = t.velocity;
    if (t.angle + v > ANGULAR_LIMIT) v = ANGULAR_LIMIT - t.angle;
    t.angle += v;
    if (t.angle >= ANGULAR_LIMIT && t.velocity > 0) {
      t.velocity *= -t.data.bounceVelocity;
      if (Math.abs(t.velocity) < 0.01) {
        t.velocity = 0;
        t.state = 'down';
        t.sinkLeft = t.data.sinkFrames;
      } else if (Math.abs(t.velocity) >= 0.03) {
        const top = new THREE.Vector3(t.dirX, t.dirY, 0).multiplyScalar(3 * TREE_RADIUS_APPROX).add(t.base);
        this.fx().playFxList(t.data.bounceFx, { position: top, radius: TREE_RADIUS_APPROX });
      }
    } else {
      t.velocity += t.accel;
    }
  }

  /** Writes each tree's matrix: base × breeze shear × topple tilt × facing. */
  private apply(): void {
    const sx = Math.sin(BREEZE_DIRECTION);
    const sy = Math.cos(BREEZE_DIRECTION);
    for (const t of this.trees) {
      const root = t.drawable.root;
      this.quat.setFromAxisAngle(new THREE.Vector3(0, 0, 1), t.yaw);
      if (t.state !== 'upright' || !t.sways) {
        this.axis.set(-t.dirY, t.dirX, 0);
        this.tilt.setFromAxisAngle(this.axis, t.angle);
        this.quat.premultiply(this.tilt);
        this.shear.identity();
      } else {
        const phase = this.swayOffset[t.swayType]! * Math.PI * 2;
        const a = BREEZE_LEAN + BREEZE_INTENSITY * Math.cos(phase);
        const f = this.swayFactor[t.swayType]!;
        const s = Math.sin(a) * f;
        this.shear.set(1, 0, sx * s, 0, 0, 1, sy * s, 0, 0, 0, 1 + (Math.cos(a) - 1) * f, 0, 0, 0, 0, 1);
      }
      this.tmp.makeRotationFromQuaternion(this.quat);
      root.matrix.copy(this.shear).multiply(this.tmp);
      root.matrix.setPosition(t.base);
      root.matrixWorldNeedsUpdate = true;
    }
  }
}
