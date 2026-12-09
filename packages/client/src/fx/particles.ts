/**
 * Particle simulation, a line-by-line port of GameClient/System/ParticleSys.cpp.
 * Everything runs in logic frames (30 Hz); rates, damping, lifetimes and keyframes are per frame,
 * exactly like the original. The renderer interpolates between the last two simulated frames.
 */
import { effectVisibilityOwner } from './visibility.ts';
import * as THREE from 'three';
import type { Rules } from '@gw/sim/rules.ts';
import {
  MAX_KEYFRAMES,
  PRIORITY,
  SHADER_ADDITIVE,
  SHADER_ALPHA,
  SHADER_ALPHA_TEST,
  SHADER_MULTIPLY,
  TYPE_DRAWABLE,
  VEL_CYLINDRICAL,
  VEL_HEMISPHERICAL,
  VEL_ORTHO,
  VEL_OUTWARD,
  VEL_SPHERICAL,
  VOL_BOX,
  VOL_CYLINDER,
  VOL_LINE,
  VOL_POINT,
  VOL_SPHERE,
  parseParticleTemplate,
  rand,
  randReal,
  type ParticleTemplate,
} from './template.ts';

/** Engine MAX_SIZE_BONUS. */
const MAX_SIZE_BONUS = 50;

export type GroundHeightFn = (x: number, y: number) => number;

/** Scratch "ParticleInfo" filled by ParticleSystem.generateParticleInfo. */
class ParticleInfo {
  x = 0;
  y = 0;
  z = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  emitterX = 0;
  emitterY = 0;
  velDamping = 0;
  angle = 0;
  angularRate = 0;
  angularDamping = 0;
  lifetime = 0;
  size = 0;
  sizeRate = 0;
  sizeRateDamping = 0;
  readonly alphaValues = new Float32Array(MAX_KEYFRAMES);
  alphaFrames: Uint32Array = new Uint32Array(MAX_KEYFRAMES);
  colorKeys: Float32Array = new Float32Array(MAX_KEYFRAMES * 3);
  colorFrames: Uint32Array = new Uint32Array(MAX_KEYFRAMES);
  colorScale = 0;
  upTowardsEmitter = false;

  copyFrom(o: ParticleInfo): void {
    this.x = o.x;
    this.y = o.y;
    this.z = o.z;
    this.vx = o.vx;
    this.vy = o.vy;
    this.vz = o.vz;
    this.emitterX = o.emitterX;
    this.emitterY = o.emitterY;
    this.velDamping = o.velDamping;
    this.angle = o.angle;
    this.angularRate = o.angularRate;
    this.angularDamping = o.angularDamping;
    this.lifetime = o.lifetime;
    this.size = o.size;
    this.sizeRate = o.sizeRate;
    this.sizeRateDamping = o.sizeRateDamping;
    this.alphaValues.set(o.alphaValues);
    this.alphaFrames = o.alphaFrames;
    this.colorKeys = o.colorKeys;
    this.colorFrames = o.colorFrames;
    this.colorScale = o.colorScale;
    this.upTowardsEmitter = o.upTowardsEmitter;
  }
}

/** Angle between two 2D vectors as computed by the engine's angleBetween(). */
function angleBetween(ax: number, ay: number, bx: number, by: number): number {
  const la = Math.hypot(ax, ay);
  const lb = Math.hypot(bx, by);
  if (!la || !lb) {
    return 0;
  }
  const dot = ax * bx + ay * by;
  if (dot === 0) {
    return bx > 0 ? Math.PI : 0;
  }
  const theta = Math.acos(Math.max(-1, Math.min(1, dot / (la * lb))));
  return bx > 0 ? theta : -theta;
}

/** One pooled particle (Particle in ParticleSys.h). */
export class Particle {
  system: ParticleSystem | null = null;
  /** Global creation order; the particle cap removes the lowest serial first. */
  serial = 0;
  dead = false;
  x = 0;
  y = 0;
  z = 0;
  /** Position at the previous logic frame, for render interpolation. */
  px = 0;
  py = 0;
  pz = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  emitterX = 0;
  emitterY = 0;
  upTowardsEmitter = false;
  velDamping = 0;
  angle = 0;
  angularRate = 0;
  angularDamping = 0;
  lifetimeLeft = 0;
  createFrame = 0;
  size = 0;
  prevSize = 0;
  sizeRate = 0;
  sizeRateDamping = 0;
  readonly alphaValues = new Float32Array(MAX_KEYFRAMES);
  alphaFrames: Uint32Array = new Uint32Array(0);
  alpha = 0;
  alphaRate = 0;
  alphaTarget = 1;
  colorKeys: Float32Array = new Float32Array(0);
  colorFrames: Uint32Array = new Uint32Array(0);
  r = 0;
  g = 0;
  b = 0;
  rRate = 0;
  gRate = 0;
  bRate = 0;
  colorTarget = 1;
  colorScale = 0;
  personality = 0;
  /** System attached to this particle (PerParticleAttachedSystem). */
  controlled: ParticleSystem | null = null;

  init(system: ParticleSystem, info: ParticleInfo, frame: number, serial: number): void {
    this.system = system;
    this.serial = serial;
    this.dead = false;
    this.x = this.px = info.x;
    this.y = this.py = info.y;
    this.z = this.pz = info.z;
    this.vx = info.vx;
    this.vy = info.vy;
    this.vz = info.vz;
    this.emitterX = info.emitterX;
    this.emitterY = info.emitterY;
    this.upTowardsEmitter = info.upTowardsEmitter;
    this.velDamping = info.velDamping;
    this.angle = info.angle;
    this.angularRate = info.angularRate;
    this.angularDamping = info.angularDamping;
    this.lifetimeLeft = info.lifetime;
    this.createFrame = frame;
    this.size = this.prevSize = info.size;
    this.sizeRate = info.sizeRate;
    this.sizeRateDamping = info.sizeRateDamping;
    this.alphaValues.set(info.alphaValues);
    this.alphaFrames = info.alphaFrames;
    this.alpha = this.alphaValues[0]!;
    this.alphaTarget = 1;
    this.computeAlphaRate();
    this.colorKeys = info.colorKeys;
    this.colorFrames = info.colorFrames;
    this.r = this.colorKeys[0]!;
    this.g = this.colorKeys[1]!;
    this.b = this.colorKeys[2]!;
    this.colorTarget = 1;
    this.computeColorRate();
    this.colorScale = info.colorScale;
    this.controlled = null;
  }

  private computeAlphaRate(): void {
    const t = this.alphaTarget;
    const frame = t < MAX_KEYFRAMES ? this.alphaFrames[t]! : 0;
    if (frame === 0) {
      this.alphaRate = 0;
      return;
    }
    const time = frame - this.alphaFrames[t - 1]!;
    this.alphaRate = time > 0 ? (this.alphaValues[t]! - this.alphaValues[t - 1]!) / time : 0;
  }

  private computeColorRate(): void {
    const t = this.colorTarget;
    const frame = t < MAX_KEYFRAMES ? this.colorFrames[t]! : 0;
    if (frame === 0) {
      this.rRate = this.gRate = this.bRate = 0;
      return;
    }
    const time = frame - this.colorFrames[t - 1]!;
    if (time <= 0) {
      this.rRate = this.gRate = this.bRate = 0;
      return;
    }
    const k = this.colorKeys;
    this.rRate = (k[t * 3]! - k[t * 3 - 3]!) / time;
    this.gRate = (k[t * 3 + 1]! - k[t * 3 - 2]!) / time;
    this.bRate = (k[t * 3 + 2]! - k[t * 3 - 1]!) / time;
  }

  /** Particle::update. Returns false when the particle dies. */
  update(shader: number, gravity: number, drift: readonly number[], frame: number): boolean {
    this.px = this.x;
    this.py = this.y;
    this.pz = this.z;
    this.prevSize = this.size;

    // integrate acceleration (only gravity is ever applied) into velocity, then damp
    this.vz += gravity;
    this.vx *= this.velDamping;
    this.vy *= this.velDamping;
    this.vz *= this.velDamping;
    this.x += this.vx + drift[0]!;
    this.y += this.vy + drift[1]!;
    this.z += this.vz + drift[2]!;

    this.angle += this.angularRate;
    this.angularRate *= this.angularDamping;
    if (this.upTowardsEmitter) {
      this.angle = angleBetween(0, 1, this.x - this.emitterX, this.y - this.emitterY) + Math.PI;
    }

    this.size += this.sizeRate;
    this.sizeRate *= this.sizeRateDamping;

    const age = frame - this.createFrame;
    if (shader !== SHADER_ADDITIVE) {
      this.alpha += this.alphaRate;
      const t = this.alphaTarget;
      if (t < MAX_KEYFRAMES && this.alphaFrames[t]!) {
        if (age >= this.alphaFrames[t]!) {
          this.alpha = this.alphaValues[t]!;
          this.alphaTarget++;
          this.computeAlphaRate();
        }
      } else {
        this.alphaRate = 0;
      }
      if (this.alpha < 0) {
        this.alpha = 0;
      } else if (this.alpha > 1) {
        this.alpha = 1;
      }
    }

    this.r += this.rRate;
    this.g += this.gRate;
    this.b += this.bRate;
    const ct = this.colorTarget;
    if (ct < MAX_KEYFRAMES && this.colorFrames[ct]!) {
      if (age >= this.colorFrames[ct]!) {
        // the engine does not snap to the key color here, because of ColorScale
        this.colorTarget++;
        this.computeColorRate();
      }
    } else {
      this.rRate = this.gRate = this.bRate = 0;
    }
    this.r += this.colorScale;
    this.g += this.colorScale;
    this.b += this.colorScale;
    // (sic) the engine tests red when clamping green below zero
    if (this.r < 0) {
      this.r = 0;
    } else if (this.r > 1) {
      this.r = 1;
    }
    if (this.r < 0) {
      this.g = 0;
    } else if (this.g > 1) {
      this.g = 1;
    }
    if (this.b < 0) {
      this.b = 0;
    } else if (this.b > 1) {
      this.b = 1;
    }

    if (this.lifetimeLeft && --this.lifetimeLeft === 0) {
      return false;
    }
    return !this.isInvisible(shader);
  }

  private isInvisible(shader: number): boolean {
    const nextColorFrame = this.colorTarget < MAX_KEYFRAMES ? this.colorFrames[this.colorTarget]! : 0;
    switch (shader) {
      case SHADER_ADDITIVE:
        return nextColorFrame === 0 && this.r + this.g + this.b <= 0.06;
      case SHADER_ALPHA:
        return this.alpha < 0.02;
      case SHADER_ALPHA_TEST:
        return false;
      case SHADER_MULTIPLY:
        return nextColorFrame === 0 && this.r * this.g * this.b > 0.95;
      default:
        return true;
    }
  }
}

const tmpVec = new THREE.Vector3();
const tmpQuat = new THREE.Quaternion();
const tmpScale = new THREE.Vector3();
const unitScale = new THREE.Vector3(1, 1, 1);

/** A live particle system (ParticleSystem in ParticleSys.h). */
export class ParticleSystem {
  manager: ParticleManager;
  template!: ParticleTemplate;
  id = 0;
  priority = 0;
  readonly particles: Particle[] = [];
  aliveCount = 0;
  readonly localTransform = new THREE.Matrix4();
  isLocalIdentity = true;
  readonly transform = new THREE.Matrix4();
  isIdentity = true;
  burstDelayLeft = 0;
  delayLeft = 0;
  startFrame = 0;
  systemLifetimeLeft = 0;
  isForever = true;
  isStopped = false;
  isDestroyed = false;
  isFirstPos = true;
  accumulatedSizeBonus = 0;
  personalityStore = 0;
  readonly pos = new THREE.Vector3();
  readonly lastPos = new THREE.Vector3();
  /** Emission volume (copy, so UseCallersRadius can override it). */
  readonly vol = new Float32Array(6);
  slave: ParticleSystem | null = null;
  master: ParticleSystem | null = null;
  controlParticle: Particle | null = null;
  attachObject: THREE.Object3D | null = null;
  visibilityOwner: THREE.Object3D | null = null;
  private wasParented = false;
  /** Set once the manager dropped the system. */
  removed = false;
  groundHeight: GroundHeightFn | null = null;

  constructor(manager: ParticleManager) {
    this.manager = manager;
  }

  reset(template: ParticleTemplate, id: number, frame: number): void {
    this.template = template;
    this.id = id;
    this.priority = template.priority;
    this.particles.length = 0;
    this.aliveCount = 0;
    this.localTransform.identity();
    this.isLocalIdentity = true;
    this.transform.identity();
    this.isIdentity = true;
    this.burstDelayLeft = 0;
    this.delayLeft = Math.max(0, Math.trunc(rand(template.initialDelay)));
    this.startFrame = frame;
    this.systemLifetimeLeft = template.systemLifetime;
    this.isForever = template.systemLifetime === 0;
    this.isStopped = false;
    this.isDestroyed = false;
    this.isFirstPos = true;
    this.accumulatedSizeBonus = 0;
    this.personalityStore = 0;
    this.pos.set(0, 0, 0);
    this.lastPos.set(0, 0, 0);
    this.vol.set(template.vol);
    this.slave = null;
    this.master = null;
    this.controlParticle = null;
    this.attachObject = null;
    this.visibilityOwner = null;
    this.wasParented = false;
    this.removed = false;
    this.groundHeight = null;
  }

  setPosition(x: number, y: number, z: number): void {
    this.localTransform.elements[12] = x;
    this.localTransform.elements[13] = y;
    this.localTransform.elements[14] = z;
    this.isLocalIdentity = false;
  }

  /** Rotation part of the local transform (translation kept). */
  setLocalRotation(m: THREE.Matrix4): void {
    const e = this.localTransform.elements;
    const x = e[12]!;
    const y = e[13]!;
    const z = e[14]!;
    this.localTransform.extractRotation(m);
    e[12] = x;
    e[13] = y;
    e[14] = z;
    this.isLocalIdentity = false;
  }

  /** Matrix3D::Rotate_X/Y/Z post-multiply (rotation about the local axis). */
  rotateLocal(axis: 'x' | 'y' | 'z', angle: number): void {
    const r = axis === 'x' ? scratchM.makeRotationX(angle) : axis === 'y' ? scratchM.makeRotationY(angle) : scratchM.makeRotationZ(angle);
    this.localTransform.multiply(r);
    this.isLocalIdentity = false;
  }

  attachTo(obj: THREE.Object3D): void {
    this.attachObject = obj;
    this.visibilityOwner = effectVisibilityOwner(obj);
    for (let slave = this.slave; slave; slave = slave.slave) slave.visibilityOwner = this.visibilityOwner;
  }

  setEmissionRadius(radius: number): void {
    if (this.template.volumeType === VOL_SPHERE || this.template.volumeType === VOL_CYLINDER) {
      this.vol[0] = radius;
    }
  }

  destroy(): void {
    this.isDestroyed = true;
    this.slave?.destroy();
  }

  /** ParticleSystem::update. Returns false when the system is finished. */
  update(frame: number): boolean {
    const t = this.template;
    if (this.delayLeft) {
      --this.delayLeft;
      if (this.delayLeft === 0) {
        this.startFrame = frame;
      }
      return true;
    }

    let parentSet = false;
    const obj = this.attachObject;
    if (obj) {
      if (obj.parent) {
        this.wasParented = true;
      }
      if (!obj.parent && this.wasParented) {
        // attached object was removed from the scene: lose attachment and die off
        this.attachObject = null;
        this.destroy();
      } else {
        obj.updateWorldMatrix(true, false);
        obj.matrixWorld.decompose(tmpVec, tmpQuat, tmpScale);
        scratchParent.compose(tmpVec, tmpQuat, unitScale);
        this.lastPos.copy(this.pos);
        this.pos.copy(tmpVec);
        if (this.isLocalIdentity) {
          this.transform.copy(scratchParent);
        } else {
          this.transform.multiplyMatrices(scratchParent, this.localTransform);
        }
        this.isIdentity = false;
        parentSet = true;
      }
    }
    if (!parentSet) {
      if (!this.isLocalIdentity) {
        this.transform.copy(this.localTransform);
        this.isIdentity = false;
        // track explicit repositioning (handle.setPosition) for inter-frame emission
        this.lastPos.copy(this.pos);
        this.pos.set(this.transform.elements[12]!, this.transform.elements[13]!, this.transform.elements[14]!);
      } else {
        this.isIdentity = true;
      }
    }
    const control = this.controlParticle;
    if (control) {
      const e = this.transform.elements;
      e[12] = control.x;
      e[13] = control.y;
      e[14] = control.z;
      this.isIdentity = false;
      this.lastPos.copy(this.pos);
      this.pos.set(control.x, control.y, control.z);
    }

    if (!this.isDestroyed && (this.isForever || this.systemLifetimeLeft > 0) && !this.isStopped && this.master === null) {
      if (this.burstDelayLeft === 0) {
        this.emitBurst();
        this.burstDelayLeft = Math.max(0, Math.trunc(rand(t.burstDelay)));
      } else {
        this.burstDelayLeft--;
      }
    }

    this.updateParticles(frame);

    if (this.isDestroyed && this.aliveCount === 0) {
      return false;
    }
    if (!this.isForever) {
      if (this.systemLifetimeLeft) {
        this.systemLifetimeLeft--;
      }
      if (this.aliveCount > 0) {
        return true;
      }
      if (this.systemLifetimeLeft === 0) {
        return false;
      }
    }
    return true;
  }

  private emitBurst(): void {
    const t = this.template;
    if (t.type === TYPE_DRAWABLE) {
      return; // drawable particles are not supported
    }
    const count = Math.trunc(rand(t.burstCount));
    const mgr = this.manager;
    for (let i = 0; i < count; i++) {
      const info = this.generateParticleInfo(i, count, infoA);
      if (t.isEmitAboveGroundOnly) {
        const ground = this.groundHeight ?? mgr.groundHeight;
        if (ground && info.z < ground(info.x, info.y)) {
          continue;
        }
      }
      const p = mgr.createParticle(this, info);
      if (!p) {
        continue;
      }
      if (t.attachedSystem) {
        const attachedTemplate = mgr.findTemplate(t.attachedSystem);
        if (attachedTemplate) {
          const sys = mgr.createSystem(attachedTemplate, true);
          sys.groundHeight = this.groundHeight;
          sys.controlParticle = p;
          sys.visibilityOwner = this.visibilityOwner;
          p.controlled = sys;
        }
      }
      if (this.slave) {
        const merged = ParticleSystem.mergeRelated(this, this.slave);
        mgr.createParticle(this.slave, merged);
      }
    }
  }

  private updateParticles(frame: number): void {
    const t = this.template;
    const list = this.particles;
    const mgr = this.manager;
    let write = 0;
    for (let read = 0; read < list.length; read++) {
      const p = list[read]!;
      if (!p.dead && !p.update(t.shader, t.gravity, t.drift, frame)) {
        mgr.killParticle(p);
      }
      if (p.dead) {
        mgr.releaseParticle(p);
      } else {
        list[write++] = p;
      }
    }
    list.length = write;
  }

  /** ParticleSystem::computeParticlePosition into out (local space). */
  private computePosition(out: THREE.Vector3): void {
    const v = this.vol;
    switch (this.template.volumeType) {
      case VOL_CYLINDER: {
        const angle = randReal(0, 2 * Math.PI);
        const radius = this.template.isHollow ? v[0]! : randReal(0, v[0]!);
        const half = v[1]! / 2;
        out.set(radius * Math.cos(angle), radius * Math.sin(angle), randReal(-half, half));
        break;
      }
      case VOL_SPHERE: {
        const radius = this.template.isHollow ? v[0]! : randReal(0, v[0]!);
        pointOnUnitSphere(out).multiplyScalar(radius);
        break;
      }
      case VOL_BOX: {
        const hx = v[0]!;
        const hy = v[1]!;
        const hz = v[2]!;
        if (this.template.isHollow) {
          const side = Math.floor(Math.random() * 7); // GameClientRandomValue(0, 6) is inclusive
          if (side % 3 === 0) {
            out.set(randReal(-hx, hx), randReal(-hy, hy), side === 0 ? -hz : hz);
          } else if (side % 3 === 1) {
            // (sic) engine uses halfSize.y for the +x face
            out.set(side === 1 ? -hx : hy, randReal(-hy, hy), randReal(-hz, hz));
          } else {
            out.set(randReal(-hx, hx), side === 2 ? -hy : hy, randReal(-hz, hz));
          }
          // (sic) the hollow box falls through into LINE in the engine (missing break)
          this.linePosition(out);
        } else {
          out.set(randReal(-hx, hx), randReal(-hy, hy), randReal(-hz, hz));
        }
        break;
      }
      case VOL_LINE:
        this.linePosition(out);
        break;
      case VOL_POINT:
      default:
        out.set(0, 0, 0);
        break;
    }
  }

  private linePosition(out: THREE.Vector3): void {
    const v = this.vol;
    const tt = Math.random();
    out.set(v[0]! + tt * (v[3]! - v[0]!), v[1]! + tt * (v[4]! - v[1]!), v[2]! + tt * (v[5]! - v[2]!));
  }

  /** ParticleSystem::computeParticleVelocity into out (local space). */
  private computeVelocity(pos: THREE.Vector3, out: THREE.Vector3): void {
    const t = this.template;
    const vel = t.vel;
    switch (t.velocityType) {
      case VEL_ORTHO:
        out.set(rand(vel[0]), rand(vel[1]), rand(vel[2]));
        break;
      case VEL_CYLINDRICAL: {
        const radial = rand(vel[0]);
        const angle = randReal(0, 2 * Math.PI);
        out.set(radial * Math.cos(angle), radial * Math.sin(angle), rand(vel[1]));
        break;
      }
      case VEL_OUTWARD: {
        const speed = rand(vel[0]);
        const other = rand(vel[1]);
        switch (t.volumeType) {
          case VOL_CYLINDER: {
            let dx = pos.x;
            let dy = pos.y;
            const len = Math.hypot(dx, dy);
            if (len > 0) {
              dx /= len;
              dy /= len;
            }
            out.set(speed * dx, speed * dy, other);
            break;
          }
          case VOL_BOX:
          case VOL_SPHERE: {
            out.copy(pos);
            const len = out.length();
            if (len > 0) {
              out.multiplyScalar(1 / len);
            }
            out.multiplyScalar(speed);
            break;
          }
          case VOL_LINE: {
            const v = this.vol;
            scratchA.set(v[3]! - v[0]!, v[4]! - v[1]!, v[5]! - v[2]!).normalize();
            scratchB.set(0, 0, 1).cross(scratchA); // perp = up x along
            scratchC.copy(scratchA).cross(scratchB); // up = along x perp
            out.set(
              speed * scratchB.x + other * scratchC.x,
              speed * scratchB.y + other * scratchC.y,
              speed * scratchB.z + other * scratchC.z,
            );
            break;
          }
          case VOL_POINT: {
            pointOnUnitSphere(out).multiplyScalar(speed);
            break;
          }
          default:
            // (sic) unset in the engine; keep whatever was there
            out.set(0, 0, 0);
            break;
        }
        break;
      }
      case VEL_SPHERICAL:
        pointOnUnitSphere(out).multiplyScalar(rand(vel[0]));
        break;
      case VEL_HEMISPHERICAL: {
        const speed = rand(vel[0]);
        do {
          out.set(randReal(-1, 1), randReal(-1, 1), randReal(0, 1));
        } while (out.x === 0 && out.y === 0 && out.z === 0);
        out.normalize().multiplyScalar(speed);
        break;
      }
      default:
        out.set(0, 0, 0);
        break;
    }
  }

  /** ParticleSystem::generateParticleInfo. */
  generateParticleInfo(particleNum: number, particleCount: number, info: ParticleInfo): ParticleInfo {
    const t = this.template;
    this.computePosition(scratchPos);
    this.computeVelocity(scratchPos, scratchVel);
    if (!this.isIdentity) {
      if (this.isFirstPos) {
        this.lastPos.copy(this.pos);
        this.isFirstPos = false;
      }
      const k = 1 - particleNum / particleCount;
      scratchPos.applyMatrix4(this.transform);
      scratchPos.x -= k * (this.pos.x - this.lastPos.x);
      scratchPos.y -= k * (this.pos.y - this.lastPos.y);
      scratchPos.z -= k * (this.pos.z - this.lastPos.z);
      rotateVector(scratchVel, this.transform);
      const e = this.transform.elements;
      info.emitterX = e[12]!;
      info.emitterY = e[13]!;
    } else {
      info.emitterX = 0;
      info.emitterY = 0;
    }
    info.x = scratchPos.x;
    info.y = scratchPos.y;
    info.z = scratchPos.z;
    info.vx = scratchVel.x;
    info.vy = scratchVel.y;
    info.vz = scratchVel.z;
    info.velDamping = rand(t.velDamping);
    info.angularDamping = rand(t.angularDamping);
    info.angle = rand(t.angleZ);
    info.angularRate = rand(t.angularRateZ);
    info.lifetime = Math.max(0, Math.trunc(rand(t.lifetime)));
    info.size = rand(t.startSize);
    info.sizeRate = rand(t.sizeRate);
    info.sizeRateDamping = rand(t.sizeRateDamping);
    info.size += this.accumulatedSizeBonus;
    this.accumulatedSizeBonus += rand(t.startSizeRate);
    if (this.accumulatedSizeBonus) {
      this.accumulatedSizeBonus = Math.min(this.accumulatedSizeBonus, MAX_SIZE_BONUS);
    }
    for (let i = 0; i < MAX_KEYFRAMES; i++) {
      info.alphaValues[i] = rand(t.alphaKeys[i]!);
    }
    info.alphaFrames = t.alphaFrames;
    info.colorKeys = t.colorKeys;
    info.colorFrames = t.colorFrames;
    info.colorScale = rand(t.colorScale);
    info.upTowardsEmitter = t.isParticleUpTowardsEmitter;
    return info;
  }

  /** ParticleSystem::mergeRelatedParticleSystems (slave particle info from master + slave). */
  static mergeRelated(master: ParticleSystem, slave: ParticleSystem): ParticleInfo {
    const merged = infoMerge;
    merged.copyFrom(master.generateParticleInfo(1, 1, infoB));
    const info = slave.generateParticleInfo(1, 1, infoB);
    merged.lifetime = info.lifetime;
    merged.size *= info.size;
    merged.sizeRate *= info.sizeRate;
    merged.sizeRateDamping *= info.sizeRateDamping;
    merged.angle = info.angle;
    merged.angularRate = info.angularRate;
    merged.angularDamping = info.angularDamping;
    merged.alphaValues.set(info.alphaValues);
    merged.alphaFrames = info.alphaFrames;
    merged.colorKeys = info.colorKeys;
    merged.colorFrames = info.colorFrames;
    merged.colorScale = info.colorScale;
    const offset = slave.template.slavePosOffset;
    merged.x += offset[0];
    merged.y += offset[1];
    merged.z += offset[2];
    return merged;
  }
}

const scratchM = new THREE.Matrix4();
const scratchParent = new THREE.Matrix4();
const scratchPos = new THREE.Vector3();
const scratchVel = new THREE.Vector3();
const scratchA = new THREE.Vector3();
const scratchB = new THREE.Vector3();
const scratchC = new THREE.Vector3();
const infoA = new ParticleInfo();
const infoB = new ParticleInfo();
const infoMerge = new ParticleInfo();

/** Rotates v by the upper 3x3 of m without normalizing (Matrix3D::Rotate_Vector). */
function rotateVector(v: THREE.Vector3, m: THREE.Matrix4): void {
  const x = v.x;
  const y = v.y;
  const z = v.z;
  const e = m.elements;
  v.x = e[0]! * x + e[4]! * y + e[8]! * z;
  v.y = e[1]! * x + e[5]! * y + e[9]! * z;
  v.z = e[2]! * x + e[6]! * y + e[10]! * z;
}

/** ParticleSystem::computePointOnUnitSphere (cube rejection, non-uniform like the engine). */
function pointOnUnitSphere(out: THREE.Vector3): THREE.Vector3 {
  do {
    out.set(randReal(-1, 1), randReal(-1, 1), randReal(-1, 1));
  } while (out.x === 0 && out.y === 0 && out.z === 0);
  return out.normalize();
}

/** ParticleSystemManager: owns all systems, the particle pool and the particle cap. */
export class ParticleManager {
  private readonly rules: Rules;
  private readonly templates = new Map<string, ParticleTemplate | null>();
  private readonly warned = new Set<string>();
  readonly systems: ParticleSystem[] = [];
  private readonly systemPool: ParticleSystem[] = [];
  private readonly particlePool: Particle[] = [];
  private nextSystemId = 1;
  private nextSerial = 1;
  /** Current logic frame. */
  frame = 0;
  /** Live particles across all systems. */
  particleCount = 0;
  /** Engine MaxParticleCount equivalent (GameData default 2500; the web build allows more). */
  maxParticles = 6000;
  /** Fallback terrain lookup for IsEmitAboveGroundOnly. */
  groundHeight: GroundHeightFn | null = null;

  constructor(rules: Rules) {
    this.rules = rules;
  }

  findTemplate(name: string): ParticleTemplate | undefined {
    const key = name.toLowerCase();
    let t = this.templates.get(key);
    if (t === undefined) {
      const block = this.rules.get('ParticleSystem', name) ?? this.findCaseInsensitive(name);
      t = block ? parseParticleTemplate(name, block) : null;
      this.templates.set(key, t);
      if (!t && !this.warned.has(key)) {
        this.warned.add(key);
        console.warn(`[fx] unknown ParticleSystem ${name}`);
      }
    }
    return t ?? undefined;
  }

  private findCaseInsensitive(name: string): ReturnType<Rules['get']> {
    const lower = name.toLowerCase();
    const match = this.rules.names('ParticleSystem').find((n) => n.toLowerCase() === lower);
    return match ? this.rules.get('ParticleSystem', match) : undefined;
  }

  /** ParticleSystemManager::createParticleSystem (+ slave creation from the constructor). */
  createSystem(template: ParticleTemplate, createSlaves = true): ParticleSystem {
    const sys = this.systemPool.pop() ?? new ParticleSystem(this);
    sys.reset(template, this.nextSystemId++, this.frame);
    this.systems.push(sys);
    if (createSlaves && template.slaveSystem) {
      const slaveTemplate = this.findTemplate(template.slaveSystem);
      if (slaveTemplate) {
        const slave = this.createSystem(slaveTemplate, true);
        sys.slave = slave;
        slave.master = sys;
      }
    }
    return sys;
  }

  /** ParticleSystem::createParticle with the MaxParticleCount/priority rule. */
  createParticle(sys: ParticleSystem, info: ParticleInfo): Particle | null {
    const priority = sys.priority;
    if (priority !== PRIORITY.ALWAYS_RENDER) {
      const excess = this.particleCount + 1 - this.maxParticles;
      if (excess > 0 && this.removeOldestParticles(excess, priority) !== excess) {
        return null;
      }
    }
    const p = this.particlePool.pop() ?? new Particle();
    p.init(sys, info, this.frame, this.nextSerial++);
    p.personality = sys.personalityStore++;
    sys.particles.push(p);
    sys.aliveCount++;
    this.particleCount++;
    return p;
  }

  /** Removes the oldest particles of priorities strictly below `priorityCap`, lowest first. */
  private removeOldestParticles(count: number, priorityCap: number): number {
    let removed = 0;
    while (removed < count && this.particleCount > 0) {
      let victim: Particle | null = null;
      for (let prio = PRIORITY.WEAPON_EXPLOSION; prio < priorityCap && !victim; prio++) {
        for (const sys of this.systems) {
          if (sys.priority !== prio || sys.aliveCount === 0) {
            continue;
          }
          for (const p of sys.particles) {
            if (!p.dead) {
              if (!victim || p.serial < victim.serial) {
                victim = p;
              }
              break;
            }
          }
        }
      }
      if (!victim) {
        break;
      }
      this.killParticle(victim);
      removed++;
    }
    return removed;
  }

  /** Marks a particle dead (it is unlinked by its system on the next update). */
  killParticle(p: Particle): void {
    if (p.dead) {
      return;
    }
    p.dead = true;
    this.particleCount--;
    if (p.system) {
      p.system.aliveCount--;
    }
    const controlled = p.controlled;
    if (controlled) {
      controlled.controlParticle = null;
      controlled.destroy();
      p.controlled = null;
    }
  }

  releaseParticle(p: Particle): void {
    p.system = null;
    this.particlePool.push(p);
  }

  /** One logic frame: ParticleSystemManager::update. */
  step(): void {
    this.frame++;
    const systems = this.systems;
    // systems created during this loop (per-particle attached systems) update this frame too
    for (let i = 0; i < systems.length; i++) {
      const sys = systems[i]!;
      if (!sys.removed && !sys.update(this.frame)) {
        this.removeSystem(sys);
      }
    }
    let write = 0;
    for (let read = 0; read < systems.length; read++) {
      const sys = systems[read]!;
      if (sys.removed) {
        this.systemPool.push(sys);
      } else {
        systems[write++] = sys;
      }
    }
    systems.length = write;
  }

  private removeSystem(sys: ParticleSystem): void {
    sys.removed = true;
    for (const p of sys.particles) {
      if (!p.dead) {
        this.killParticle(p);
      }
      this.releaseParticle(p);
    }
    sys.particles.length = 0;
    // the engine orphans slaves here; they would then emit at the origin, so end them too
    if (sys.slave) {
      sys.slave.master = null;
      sys.slave.destroy();
      sys.slave = null;
    }
    if (sys.master) {
      sys.master.slave = null;
      sys.master = null;
    }
    if (sys.controlParticle) {
      sys.controlParticle.controlled = null;
      sys.controlParticle = null;
    }
    sys.attachObject = null;
  }

  /** Destroys every system immediately. */
  clear(): void {
    for (const sys of this.systems) {
      if (!sys.removed) {
        this.removeSystem(sys);
      }
      this.systemPool.push(sys);
    }
    this.systems.length = 0;
  }
}
