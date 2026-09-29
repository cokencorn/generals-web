/**
 * Deterministic math for the lockstep simulation.
 *
 * ECMAScript guarantees IEEE-754 double results for + - * / and Math.sqrt (these are not
 * "implementation-approximated"), and JS engines never fuse or reorder float ops. The
 * transcendental Math functions (sin, cos, atan2, hypot, pow, ...) differ between engines,
 * so the simulation uses these polynomial versions built only from exact operations.
 */

const PI = Math.PI;
const TWO_PI = 2 * PI;
const HALF_PI = PI / 2;

/** Wraps an angle to [-PI, PI). */
export function wrapAngle(a: number): number {
  let r = (a + PI) % TWO_PI;
  if (r < 0) {
    r += TWO_PI;
  }
  return r - PI;
}

/** sin(x) for |x| <= PI/2 via Taylor series (error < 1e-9). */
function sinKernel(x: number): number {
  const x2 = x * x;
  return x * (1 + x2 * (-1 / 6 + x2 * (1 / 120 + x2 * (-1 / 5040 + x2 * (1 / 362880 + x2 * (-1 / 39916800 + x2 * (1 / 6227020800)))))));
}

export function dsin(a: number): number {
  let x = wrapAngle(a);
  if (x > HALF_PI) {
    x = PI - x;
  } else if (x < -HALF_PI) {
    x = -PI - x;
  }
  return sinKernel(x);
}

export function dcos(a: number): number {
  return dsin(a + HALF_PI);
}

/** atan(x) for any x, via reduction to |t| <= tan(PI/8) and a Taylor series. */
function datan(x: number): number {
  const negative = x < 0;
  let v = negative ? -x : x;
  let offset = 0;
  if (v > 1) {
    v = 1 / v;
    offset = HALF_PI;
  }
  // Half-angle reduction: atan(v) = 2 * atan(v / (1 + sqrt(1 + v^2))).
  const t = v / (1 + Math.sqrt(1 + v * v));
  const t2 = t * t;
  let sum = 0;
  let term = t;
  for (let k = 0; k < 12; k++) {
    sum += (k % 2 === 0 ? term : -term) / (2 * k + 1);
    term *= t2;
  }
  let result = 2 * sum;
  if (offset) {
    result = offset - result;
  }
  return negative ? -result : result;
}

export function datan2(y: number, x: number): number {
  if (x > 0) {
    return datan(y / x);
  }
  if (x < 0) {
    return y >= 0 ? datan(y / x) + PI : datan(y / x) - PI;
  }
  if (y > 0) {
    return HALF_PI;
  }
  if (y < 0) {
    return -HALF_PI;
  }
  return 0;
}

export function dist2(ax: number, ay: number, bx: number, by: number): number {
  const dx = ax - bx;
  const dy = ay - by;
  return dx * dx + dy * dy;
}

/** Euclidean length of 2 or 3 components (sqrt is correctly rounded everywhere; Math.hypot is not). */
export function dhypot(a: number, b: number, c = 0): number {
  return Math.sqrt(a * a + b * b + c * c);
}

/** acos through datan2, so every engine agrees. */
export function dacos(c: number): number {
  const x = Math.max(-1, Math.min(1, c));
  return datan2(Math.sqrt(1 - x * x), x);
}

export function dist(ax: number, ay: number, bx: number, by: number): number {
  return Math.sqrt(dist2(ax, ay, bx, by));
}

/** Seeded PRNG (mulberry32); Math.imul keeps it exact in every engine. */
export class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Uniform in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  get seed(): number {
    return this.state;
  }
}

/** Order-dependent 32-bit hash accumulator for desync detection. */
export function hashMix(h: number, value: number): number {
  const v = Math.round(value * 16) | 0;
  return Math.imul(h ^ v, 0x01000193) >>> 0;
}
