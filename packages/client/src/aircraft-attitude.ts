import type { LocomotorTemplate } from '@gw/sim/templates.ts';

/** Locomotor attitude parameters (Drawable::calcPhysicsXformHoverOrWings), per 30 Hz frame. */
interface AttitudeParams {
  pitchStiffness: number;
  rollStiffness: number;
  pitchDamping: number;
  rollDamping: number;
  forwardVelocityPitch: number;
  lateralVelocityRoll: number;
  forwardAccelPitch: number;
  lateralAccelRoll: number;
  uniformAxialDamping: number;
  pitchByZVel: number;
  accelPitchLimit: number;
  decelPitchLimit: number;
  rudderDegree: number;
  rudderRate: number;
  elevatorDegree: number;
  elevatorRate: number;
}

const DEG = Math.PI / 180;
const cache = new WeakMap<LocomotorTemplate, AttitudeParams>();

function params(loco: LocomotorTemplate): AttitudeParams {
  let p = cache.get(loco);
  if (!p) {
    const b = loco.block;
    p = {
      pitchStiffness: b.num('PitchStiffness', 0.1),
      rollStiffness: b.num('RollStiffness', 0.1),
      pitchDamping: b.num('PitchDamping', 0.9),
      rollDamping: b.num('RollDamping', 0.9),
      forwardVelocityPitch: b.num('ForwardVelocityPitchFactor', 0),
      lateralVelocityRoll: b.num('LateralVelocityRollFactor', 0),
      forwardAccelPitch: b.num('ForwardAccelerationPitchFactor', 0),
      lateralAccelRoll: b.num('LateralAccelerationRollFactor', 0),
      uniformAxialDamping: b.num('UniformAxialDamping', 1),
      pitchByZVel: b.num('PitchInDirectionOfZVelFactor', 0),
      accelPitchLimit: b.num('AccelerationPitchLimit', 15) * DEG,
      decelPitchLimit: b.num('DecelerationPitchLimit', 15) * DEG,
      rudderDegree: b.num('RudderCorrectionDegree', 0),
      rudderRate: b.num('RudderCorrectionRate', 0),
      elevatorDegree: b.num('ElevatorCorrectionDegree', 0),
      elevatorRate: b.num('ElevatorCorrectionRate', 0),
    };
    cache.set(loco, p);
  }
  return p;
}

/**
 * Spring-damped pitch/roll of hovering and winged aircraft. Velocity pitches and rolls the body
 * (forward flight noses a helicopter down; sideways drift in a turn banks a jet), acceleration
 * adds a separate clamped spring, and Rudder/Elevator corrections add the idle wobble.
 * Stepped at the engine's 30 Hz regardless of the render rate.
 */
export class AircraftAttitude {
  pitch = 0;
  roll = 0;
  yaw = 0;
  private pitchRate = 0;
  private rollRate = 0;
  private accPitch = 0;
  private accRoll = 0;
  private accPitchRate = 0;
  private accRollRate = 0;
  private yawMod = 0;
  private pitchMod = 0;
  private carry = 0;

  /**
   * @param vel  velocity in units/s (x, y, z)
   * @param accel acceleration in units/s² (x, y)
   * @param facing body heading (radians)
   */
  update(dt: number, loco: LocomotorTemplate, vel: [number, number, number], accel: [number, number], facing: number, motive: boolean): void {
    const p = params(loco);
    this.carry += dt;
    const dirX = Math.cos(facing);
    const dirY = Math.sin(facing);
    // Per-frame (30 Hz) velocity and per-frame² acceleration, as the engine sees them.
    const vx = vel[0] / 30;
    const vy = vel[1] / 30;
    const vz = vel[2] / 30;
    const ax = accel[0] / 900;
    const ay = accel[1] / 900;
    while (this.carry >= 1 / 30) {
      this.carry -= 1 / 30;
      this.pitchRate += -p.pitchStiffness * this.pitch - p.pitchDamping * this.pitchRate;
      this.rollRate += -p.rollStiffness * this.roll - p.rollDamping * this.rollRate;
      this.pitch += this.pitchRate * p.uniformAxialDamping;
      this.roll += this.rollRate * p.uniformAxialDamping;
      this.accPitchRate += -p.pitchStiffness * this.accPitch - p.pitchDamping * this.accPitchRate;
      this.accPitch += this.accPitchRate;
      this.accRollRate += -p.rollStiffness * this.accRoll - p.rollDamping * this.accRollRate;
      this.accRoll += this.accRollRate;
      if (motive) {
        if (p.pitchByZVel && Math.abs(vz) > 0.001) {
          this.pitch -= p.pitchByZVel * Math.atan2(vz, Math.hypot(vx, vy));
        }
        this.pitch -= p.forwardVelocityPitch * (dirX * vx + dirY * vy);
        this.roll -= p.lateralVelocityRoll * (-dirY * vx + dirX * vy);
        this.accPitchRate -= p.forwardAccelPitch * (dirX * ax + dirY * ay);
        this.accRollRate -= p.lateralAccelRoll * (-dirY * ax + dirX * ay);
      }
      this.accPitch = Math.max(-p.accelPitchLimit, Math.min(p.decelPitchLimit, this.accPitch));
      this.accRoll = Math.max(-p.accelPitchLimit, Math.min(p.decelPitchLimit, this.accRoll));
      this.yawMod += p.rudderRate;
      this.pitchMod += p.elevatorRate;
    }
    this.yaw = p.rudderDegree * Math.sin(this.yawMod);
    this.pitch = Number.isFinite(this.pitch) ? this.pitch : 0;
    this.roll = Number.isFinite(this.roll) ? this.roll : 0;
  }

  /** Total pitch including the acceleration spring and elevator wobble. */
  get totalPitch(): number {
    return this.pitch + this.accPitch;
  }

  get totalRoll(): number {
    return this.roll + this.accRoll;
  }

  /** Elevator correction (idle nose bob), added on top of the pitch. */
  elevator(loco: LocomotorTemplate): number {
    const p = params(loco);
    return p.elevatorDegree * Math.cos(this.pitchMod);
  }
}

/** Ground vehicle suspension parameters (Drawable::calcPhysicsXformTreads/Wheels), per 30 Hz frame. */
interface GroundParams {
  pitchStiffness: number;
  rollStiffness: number;
  pitchDamping: number;
  rollDamping: number;
  forwardAccelPitch: number;
  lateralAccelRoll: number;
  uniformAxialDamping: number;
  accelPitchLimit: number;
  decelPitchLimit: number;
  /** BounceAmount (deg/s → rad per frame): random wheel bumps scaled by speed. */
  bounceKick: number;
  hasSuspension: boolean;
  wheelTurnAngle: number;
}

const groundCache = new WeakMap<LocomotorTemplate, GroundParams>();

function groundParams(loco: LocomotorTemplate): GroundParams {
  let p = groundCache.get(loco);
  if (!p) {
    const b = loco.block;
    p = {
      pitchStiffness: b.num('PitchStiffness', 0.1),
      rollStiffness: b.num('RollStiffness', 0.1),
      pitchDamping: b.num('PitchDamping', 0.9),
      rollDamping: b.num('RollDamping', 0.9),
      forwardAccelPitch: b.num('ForwardAccelerationPitchFactor', 0),
      lateralAccelRoll: b.num('LateralAccelerationRollFactor', 0),
      uniformAxialDamping: b.num('UniformAxialDamping', 1),
      accelPitchLimit: b.num('AccelerationPitchLimit', 15) * DEG,
      decelPitchLimit: b.num('DecelerationPitchLimit', 15) * DEG,
      bounceKick: (b.num('BounceAmount', 0) * DEG) / 30,
      hasSuspension: b.bool('HasSuspension', false),
      wheelTurnAngle: b.num('FrontWheelTurnAngle', 0) * DEG,
    };
    groundCache.set(loco, p);
  }
  return p;
}

/**
 * Chassis attitude of treaded and wheeled vehicles: a spring pulls pitch/roll toward the
 * terrain's slope (pitching up only at half rate), a second clamped spring adds squat/dive and
 * body roll from acceleration, and wheeled vehicles get random speed-scaled bumps plus smoothed
 * front-wheel steering. Stepped at 30 Hz like the engine.
 */
export class GroundAttitude {
  pitch = 0;
  roll = 0;
  wheelAngle = 0;
  readonly suspension = new WheelSuspension();
  private pitchRate = 0;
  private rollRate = 0;
  private accPitch = 0;
  private accRoll = 0;
  private accPitchRate = 0;
  private accRollRate = 0;
  private carry = 0;

  /**
   * @param groundPitch/groundRoll terrain slope along/across the facing (radians)
   * @param accel acceleration in units/s² (x, y)
   * @param turning -1 right, 0 straight, 1 left
   */
  update(
    dt: number,
    loco: LocomotorTemplate,
    wheels: boolean,
    groundPitch: number,
    groundRoll: number,
    accel: [number, number],
    facing: number,
    motive: boolean,
    speed: number,
    maxSpeed: number,
    turning: number,
    reversing: boolean,
    geometry?: { major: number; minor: number; clearance: number },
  ): void {
    const p = groundParams(loco);
    const dirX = Math.cos(facing);
    const dirY = Math.sin(facing);
    const ax = accel[0] / 900;
    const ay = accel[1] / 900;
    this.carry += dt;
    while (this.carry >= 1 / 30) {
      this.carry -= 1 / 30;
      if (wheels && geometry && geometry.clearance > 3) {
        this.suspension.update(this.totalPitch - groundPitch, this.totalRoll - groundRoll, geometry.major, geometry.minor, p.hasSuspension, loco.block.num('MaximumWheelExtension', 0), geometry.clearance);
        continue;
      }
      if (wheels && maxSpeed > 0 && speed > maxSpeed / 10) {
        const factor = speed / maxSpeed;
        if (Math.abs(this.pitchRate) < (factor * p.bounceKick) / 4 && Math.abs(this.rollRate) < (factor * p.bounceKick) / 8) {
          const r = Math.floor(Math.random() * 4);
          this.pitchRate += (r === 1 || r === 3 ? 1 : -1) * p.bounceKick * factor;
          this.rollRate += (r >= 2 ? 1 : -1) * ((p.bounceKick * factor) / 2);
        }
      }
      this.pitchRate += -p.pitchStiffness * (this.pitch - groundPitch) - p.pitchDamping * this.pitchRate;
      if (this.pitchRate > 0) this.pitchRate *= 0.5;
      this.rollRate += -p.rollStiffness * (this.roll - groundRoll) - p.rollDamping * this.rollRate;
      this.pitch += this.pitchRate * p.uniformAxialDamping;
      this.roll += this.rollRate * p.uniformAxialDamping;
      this.accPitchRate += -p.pitchStiffness * this.accPitch - p.pitchDamping * this.accPitchRate;
      this.accPitch += this.accPitchRate;
      this.accRollRate += -p.rollStiffness * this.accRoll - p.rollDamping * this.accRollRate;
      this.accRoll += this.accRollRate;
      if (motive) {
        this.accPitchRate -= p.forwardAccelPitch * (dirX * ax + dirY * ay);
        this.accRollRate -= p.lateralAccelRoll * (-dirY * ax + dirX * ay);
      }
      this.accPitch = Math.max(-p.accelPitchLimit, Math.min(p.decelPitchLimit, this.accPitch));
      this.accRoll = Math.max(-p.accelPitchLimit, Math.min(p.decelPitchLimit, this.accRoll));
      if (wheels && geometry) this.suspension.update(this.totalPitch - groundPitch, this.totalRoll - groundRoll, geometry.major, geometry.minor, p.hasSuspension, loco.block.num('MaximumWheelExtension', 0), 0);
      if (p.hasSuspension || wheels) {
        let target = turning < 0 ? -p.wheelTurnAngle : turning > 0 ? p.wheelTurnAngle : 0;
        if (reversing) target = -target;
        // WHEEL_SMOOTHNESS 10: ease a tenth of the way per frame.
        this.wheelAngle += (target - this.wheelAngle) / 10;
      }
    }
  }

  get totalPitch(): number {
    return this.pitch + this.accPitch;
  }

  get totalRoll(): number {
    return this.roll + this.accRoll;
  }
}

/** Drawable::calcPhysicsXformWheels, evaluated once per original 30 Hz frame. */
export class WheelSuspension {
  offsets = { frontLeft: 0, frontRight: 0, rearLeft: 0, rearRight: 0 };
  lift = 0;

  update(pitch: number, roll: number, length: number, width: number, enabled: boolean, extension: number, clearance: number): void {
    const ph = length * Math.sin(pitch), rh = width * Math.sin(roll);
    if (clearance > 3) {
      if (enabled) {
        const target = clearance > -extension ? extension : 0;
        this.offsets.rearLeft += (target - this.offsets.rearLeft) / 2;
        this.offsets.rearRight += (target - this.offsets.rearRight) / 2;
      }
      this.lift = (Math.abs(ph) + Math.abs(rh)) / 4;
      return;
    }
    if (enabled) {
      const front = ph < 0 ? 0.75 * ph : 0.25 * ph;
      const rear = ph < 0 ? -0.25 * ph : -0.75 * ph;
      const left = rh > 0 ? 0.25 * rh : 0.75 * rh;
      const right = rh > 0 ? -0.75 * rh : -0.25 * rh;
      const next = { frontLeft: front + left, frontRight: front + right, rearLeft: rear + left, rearRight: rear + right };
      for (const key of Object.keys(next) as Array<keyof typeof next>) {
        const value = next[key], previous = this.offsets[key];
        // Original compression clamp is commented out; only extension is limited.
        this.offsets[key] = Math.max(extension, value < previous ? (value + previous) / 2 : value);
      }
    }
    const tilt = Math.abs(pitch);
    const divisor = tilt > Math.PI / 8 ? (Math.PI / 2 + tilt - Math.PI / 8) / tilt : 4;
    this.lift = (Math.abs(ph) + Math.abs(rh)) / divisor;
  }
}
