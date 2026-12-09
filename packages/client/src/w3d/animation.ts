/**
 * W3D hierarchy animation → THREE.AnimationClip.
 *
 * HTreeClass::Anim_Update: pivot = parent * base * T(anim translation) * R(anim rotation), i.e. the
 * animated local transform is position = baseT + baseR·t, rotation = baseR·q. Raw animations snap to nearest frames (HTreeClass raw overload); compressed transforms interpolate.
 */
import * as THREE from 'three';
import { visibilityNodeName, type HierarchyInfo } from './hierarchy.ts';
import { AnimChannel, type W3DAnimation } from './types.ts';

const timing = new WeakMap<THREE.AnimationClip, { frames: number; rate: number }>();

/** W3DModelDraw uses frame count / FPS for distance-based playback multipliers. */
export function naturalAnimationDuration(clip: THREE.AnimationClip): number {
  const info = timing.get(clip);
  return info ? info.frames / info.rate : clip.duration;
}

/** W3DModelDraw chooses inclusive integer frame indices, never a fractional random pose. */
export function randomAnimationStart(clip: THREE.AnimationClip, random: number): number {
  const info = timing.get(clip);
  return info ? Math.min(info.frames - 1, Math.floor(Math.max(0, random) * info.frames)) / info.rate : random * clip.duration;
}

/** Original maintain-frame remapping truncates after multiplying by the new frame count. */
export function maintainedAnimationStart(clip: THREE.AnimationClip, fraction: number): number {
  const info = timing.get(clip);
  // Clamp the original expression at frame zero so a transition at its first frame cannot
  // start backwards (the legacy expression can produce -1 at exactly zero).
  return info ? Math.max(0, Math.min(info.frames - 1, Math.trunc(fraction * info.frames - 1))) / info.rate : fraction * clip.duration;
}

export function buildClip(name: string, anim: W3DAnimation, hierarchy: HierarchyInfo): THREE.AnimationClip {
  const frames = Math.max(anim.numFrames, 1);
  const rate = anim.frameRate > 0 ? anim.frameRate : 30;
  const times = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    times[f] = (anim.raw ? Math.max(0, f - 0.5) : f) / rate;
  }

  interface PivotChannels {
    x?: Float32Array;
    y?: Float32Array;
    z?: Float32Array;
    q?: Float32Array;
  }
  const perPivot = new Map<number, PivotChannels>();
  for (const ch of anim.channels) {
    // Pivot 0 is the root transform, driven by the object, never by the animation.
    if (ch.pivot === 0 || ch.pivot >= hierarchy.names.length) {
      continue;
    }
    const entry = perPivot.get(ch.pivot) ?? {};
    if (ch.type === AnimChannel.X) {
      entry.x = ch.data;
    } else if (ch.type === AnimChannel.Y) {
      entry.y = ch.data;
    } else if (ch.type === AnimChannel.Z) {
      entry.z = ch.data;
    } else if (ch.type === AnimChannel.Q && ch.vectorLen === 4) {
      entry.q = ch.data;
    }
    perPivot.set(ch.pivot, entry);
  }

  const tracks: THREE.KeyframeTrack[] = [];
  const t = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const out = new THREE.Quaternion();
  for (const [pivot, ch] of perPivot) {
    const base = hierarchy.local[pivot]!;
    const node = hierarchy.names[pivot]!;
    if (ch.x || ch.y || ch.z) {
      const values = new Float32Array(frames * 3);
      for (let f = 0; f < frames; f++) {
        t.set(ch.x?.[f] ?? 0, ch.y?.[f] ?? 0, ch.z?.[f] ?? 0).applyQuaternion(base.quaternion).add(base.position);
        t.toArray(values, f * 3);
      }
      tracks.push(new THREE.VectorKeyframeTrack(`${node}.position`, times, values, anim.raw ? THREE.InterpolateDiscrete : THREE.InterpolateLinear));
    }
    if (ch.q) {
      const values = new Float32Array(frames * 4);
      for (let f = 0; f < frames; f++) {
        q.fromArray(ch.q, f * 4);
        out.multiplyQuaternions(base.quaternion, q).normalize();
        out.toArray(values, f * 4);
      }
      tracks.push(new THREE.QuaternionKeyframeTrack(`${node}.quaternion`, times, values, anim.raw ? THREE.InterpolateDiscrete : THREE.InterpolateLinear));
    }
  }

  for (const vis of anim.visibility) {
    if (vis.pivot >= hierarchy.names.length) {
      continue;
    }
    const keyTimes: number[] = [];
    const keyValues: boolean[] = [];
    for (let f = 0; f < frames; f++) {
      const value = (vis.data[f] ?? 1) !== 0;
      if (f === 0 || value !== keyValues[keyValues.length - 1]) {
        keyTimes.push(times[f]!);
        keyValues.push(value);
      }
    }
    tracks.push(new THREE.BooleanKeyframeTrack(`${visibilityNodeName(hierarchy.names[vis.pivot]!)}.visible`, keyTimes, keyValues));
  }

  // Animatable3DObjClass wraps/clamps at NumFrames - 1, not NumFrames.
  // A single-frame clip is static; use a positive duration to avoid zero-length repeat loops.
  const clip = new THREE.AnimationClip(name, Math.max(1, frames - 1) / rate, tracks);
  timing.set(clip, { frames, rate });
  return clip;
}
