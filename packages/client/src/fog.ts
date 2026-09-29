import * as THREE from 'three';
import type { Game, GameObject } from '@gw/sim/game.ts';
import { CELL } from '@gw/sim/map.ts';

const UNSEEN = 0;
const EXPLORED = 1;
const VISIBLE = 2;
/** Display brightness per state (explored areas stay dimmed, like the original fog). */
const LEVEL = [0, 0.55, 1];

/**
 * Fog of war / shroud for the local player. Presentation only: every client runs the same
 * deterministic sim, this merely decides what the local player gets to see.
 * Cells match height-map cells (CELL world units); vision comes from ShroudClearingRange.
 */
export class FogOfWar {
  readonly texture: THREE.DataTexture;
  private readonly game: Game;
  private readonly you: number;
  private readonly width: number;
  private readonly height: number;
  private readonly border: number;
  private readonly state: Uint8Array;
  /** Smoothed brightness 0..255 uploaded to the GPU. */
  private readonly display: Uint8Array;
  /** Blurred target brightness (0..255) the display eases toward. */
  private readonly target: Float32Array;
  private readonly scratch: Float32Array;
  private readonly radiusCache = new Map<string, number>();
  private accumulator = 1;
  /** Enemy structures the player has seen, remembered while in fog. */
  private readonly seenStructures = new Set<number>();
  enabled = true;

  constructor(game: Game, you: number) {
    this.game = game;
    this.you = you;
    this.width = game.map.width;
    this.height = game.map.height;
    this.border = game.map.border;
    this.state = new Uint8Array(this.width * this.height);
    this.display = new Uint8Array(this.width * this.height);
    this.target = new Float32Array(this.width * this.height);
    this.scratch = new Float32Array(this.width * this.height);
    // Multiplayer has no black shroud: the whole map starts explored (dimmed) and only
    // units in vision are revealed; enemy buildings appear once seen.
    this.state.fill(EXPLORED);
    this.display.fill(Math.round(LEVEL[EXPLORED]! * 255));
    this.target.fill(LEVEL[EXPLORED]! * 255);
    this.texture = new THREE.DataTexture(this.display, this.width, this.height, THREE.RedFormat, THREE.UnsignedByteType);
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.needsUpdate = true;
  }

  private shroudRadius(o: GameObject): number {
    const t = o.template;
    let r = this.radiusCache.get(t.name);
    if (r === undefined) {
      r = t.block.num('ShroudClearingRange', t.visionRange || 0);
      this.radiusCache.set(t.name, r);
    }
    // DynamicShroudClearingRangeUpdate sets the clearing range directly.
    if (o.shroudRange !== undefined) return o.shroudRange;
    // Battle plans (Search & Destroy) scale sight like Object::setShroudClearingRange.
    const scaled = t.visionRange ? r * (this.game.visionOf(o) / t.visionRange) : r;
    // Structures under construction still reveal a small area around the site.
    return o.built < 1 ? Math.min(scaled, 60) : scaled;
  }

  private cellIndex(x: number, y: number): number {
    const i = Math.floor(x / CELL) + this.border;
    const j = Math.floor(y / CELL) + this.border;
    if (i < 0 || j < 0 || i >= this.width || j >= this.height) {
      return -1;
    }
    return j * this.width + i;
  }

  /** Whether a world position is currently in the local player's vision. */
  isVisibleAt(x: number, y: number): boolean {
    if (!this.enabled) return true;
    const c = this.cellIndex(x, y);
    return c >= 0 && this.state[c] === VISIBLE;
  }

  isExploredAt(x: number, y: number): boolean {
    if (!this.enabled) return true;
    const c = this.cellIndex(x, y);
    return c >= 0 && this.state[c]! >= EXPLORED;
  }

  /**
   * Whether the local player sees an object: own and neutral-supply objects always,
   * enemy units only in vision, enemy structures once seen (as a remembered ghost).
   */
  isVisible(o: GameObject): boolean {
    if (o.owner === this.you) {
      return true;
    }
    // Stealthed enemies are invisible unless one of our detectors reveals them.
    // (A disguised bomb truck is "stealthed" too, but shows up as the vehicle it copies.)
    if (o.stealthed && !o.disguise && o.owner >= 0 && o.detectedUntil <= this.game.frame) {
      return false;
    }
    if (!this.enabled) {
      return true;
    }
    if (this.isVisibleAt(o.x, o.y)) {
      if (o.template.isStructure) {
        this.seenStructures.add(o.id);
      }
      return true;
    }
    if (o.template.isStructure || o.template.supplyBoxes > 0) {
      return this.seenStructures.has(o.id) || (o.owner < 0 && this.isExploredAt(o.x, o.y));
    }
    return false;
  }

  /** Brightness 0..1 of the fog at a world position (for the minimap). */
  brightnessAt(x: number, y: number): number {
    if (!this.enabled) return 1;
    const c = this.cellIndex(x, y);
    return c < 0 ? 0 : this.display[c]! / 255;
  }

  update(dt: number): void {
    this.accumulator += dt;
    if (this.accumulator >= 0.2) {
      this.accumulator = 0;
      this.recompute();
    }
    // Ease the displayed brightness toward the target for soft reveal/cover.
    const step = Math.max(1, Math.round(dt * 600));
    const d = this.display;
    let changed = false;
    for (let i = 0; i < d.length; i++) {
      const target = this.enabled ? Math.round(this.target[i]!) : 255;
      const v = d[i]!;
      if (v !== target) {
        d[i] = v < target ? Math.min(target, v + step) : Math.max(target, v - step);
        changed = true;
      }
    }
    if (changed) {
      this.texture.needsUpdate = true;
    }
  }

  /** 5×5 separable box blur of the per-cell levels, for soft shroud edges. */
  private blurTarget(): void {
    const w = this.width;
    const h = this.height;
    const src = this.scratch;
    const out = this.target;
    for (let i = 0; i < src.length; i++) {
      src[i] = LEVEL[this.state[i]!]! * 255;
    }
    const R = 2;
    const norm = 1 / (2 * R + 1);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        let sum = 0;
        for (let k = -R; k <= R; k++) {
          sum += src[row + Math.min(w - 1, Math.max(0, x + k))]!;
        }
        out[row + x] = sum * norm;
      }
    }
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) {
        let sum = 0;
        for (let k = -R; k <= R; k++) {
          sum += out[Math.min(h - 1, Math.max(0, y + k)) * w + x]!;
        }
        src[y * w + x] = sum * norm;
      }
    }
    out.set(src);
  }

  private recompute(): void {
    const s = this.state;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === VISIBLE) {
        s[i] = EXPLORED;
      }
    }
    for (const o of this.game.objects) {
      // Spy vision (CIA intelligence, satellite hacks) shares spied enemies' sight.
      if (o.dead || (o.owner !== this.you && !this.game.visionSharedWith(o, this.you))) {
        continue;
      }
      const radius = this.shroudRadius(o);
      if (radius <= 0) {
        continue;
      }
      const ci = Math.floor(o.x / CELL) + this.border;
      const cj = Math.floor(o.y / CELL) + this.border;
      const r = Math.ceil(radius / CELL);
      const r2 = (radius / CELL) * (radius / CELL);
      for (let dj = -r; dj <= r; dj++) {
        const j = cj + dj;
        if (j < 0 || j >= this.height) continue;
        for (let di = -r; di <= r; di++) {
          const i = ci + di;
          if (i < 0 || i >= this.width || di * di + dj * dj > r2) continue;
          s[j * this.width + i] = VISIBLE;
        }
      }
    }
    this.blurTarget();
    for (const id of this.seenStructures) {
      if (!this.game.get(id)) {
        this.seenStructures.delete(id);
      }
    }
  }
}
