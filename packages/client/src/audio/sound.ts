/**
 * One playing instance of an AudioEvent/DialogEvent (the engine's AudioEventRTS + PlayingAudio).
 *
 * Portions play in engine order: Attack → Sounds (once, every sound for ALL, or repeated for LOOP with a
 * fresh pick and Delay per loop) → Decay. Segments are scheduled on the AudioContext clock slightly ahead
 * of time so loops are gapless; `pump()` is driven from AudioSystem.update().
 */
import { AC, ST, type AudioSettingsInfo, type SoundInfo } from './data.ts';
import type { AudioFiles, AudioFolder } from './files.ts';

export interface AudioHandle {
  stop(): void;
  setPosition(x: number, y: number, z: number): void;
  readonly playing: boolean;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** Positions passed here are already in world space, including microphone elevation. */
export function audioDistance(source: Vec3, listener: Vec3): number {
  return Math.hypot(source.x - listener.x, source.y - listener.y, source.z - listener.z);
}

export interface Listener extends Vec3 {
  yaw: number;
  zoomVolume?: number;
}

/** What a sound needs from the audio system. */
export interface SoundHost {
  readonly ctx: AudioContext;
  readonly files: AudioFiles;
  readonly settings: AudioSettingsInfo;
  readonly listener: Listener;
  /** Picks the next file index for an event, remembering the last pick per event name like the engine. */
  pickIndex(info: SoundInfo, list: string[], random: boolean): number;
  warn(key: string, message: string): void;
}

/** Schedule this far ahead of the clock (seconds). */
const LOOKAHEAD = 0.2;
/** One-shot effects that could not start within this many seconds (first-time load) are dropped. */
const MAX_START_LATENCY = 1.0;
const STOP_FADE = 0.06;

interface Segment {
  file: string;
  delay: number;
}

interface Scheduled {
  node: AudioBufferSourceNode;
  gain: GainNode;
  start: number;
  end: number;
}

type Phase = 'attack' | 'main' | 'decay' | 'done';

let nextId = 1;

export class PlayingSound implements AudioHandle {
  readonly id = nextId++;
  readonly info: SoundInfo;
  readonly positional: boolean;
  readonly requestedAt: number;
  /** Voice de-duplication key (owner id or unit-voice group). */
  voiceKey: string | undefined;

  private readonly host: SoundHost;
  private readonly out: GainNode;
  private readonly panner: StereoPannerNode | undefined;
  private readonly baseVolume: number;
  private readonly pitch: number;
  private readonly folder: AudioFolder;
  private position: Vec3 | undefined;
  private spatialDirty = true;

  private phase: Phase = 'attack';
  private next: Segment | undefined;
  private nextBuffer: AudioBuffer | null | undefined;
  private loading = false;
  private cursor: number;
  private iterations = 0;
  private allIndex = 0;
  private missing = 0;
  private started = false;
  private stopRequested = false;
  private finished = false;
  private readonly scheduled: Scheduled[] = [];

  constructor(host: SoundHost, info: SoundInfo, bus: AudioNode, position: Vec3 | undefined) {
    this.host = host;
    this.info = info;
    this.folder = info.kind === 'speech' ? 'speech' : 'sounds';
    this.position = position ? { ...position } : undefined;
    this.positional = info.kind === 'sfx' && (info.type & ST.WORLD) !== 0 && position !== undefined;
    const ctx = host.ctx;
    this.requestedAt = ctx.currentTime;
    this.cursor = ctx.currentTime;
    // generatePlayInfo: volume shift in [1 + VolumeShift, 1], pitch in [min, max].
    const shift = 1 + info.volumeShift + Math.random() * -info.volumeShift;
    this.baseVolume = info.volume * shift;
    this.pitch = info.pitchMin + Math.random() * (info.pitchMax - info.pitchMin);
    this.out = ctx.createGain();
    this.out.gain.value = this.targetGain();
    if (this.positional) {
      this.panner = ctx.createStereoPanner();
      this.panner.pan.value = this.targetPan();
      this.out.connect(this.panner).connect(bus);
    } else {
      this.out.connect(bus);
    }
    this.spatialDirty = false;
  }

  get priority(): number {
    return this.info.priority;
  }

  get playing(): boolean {
    return !this.finished;
  }

  get isLoop(): boolean {
    return (this.info.control & AC.LOOP) !== 0;
  }

  /** Current distance-attenuated gain (0 = inaudible). */
  get audibleGain(): number {
    return this.targetGain();
  }

  setPosition(x: number, y: number, z: number): void {
    if (!this.position || this.position.x !== x || this.position.y !== y || this.position.z !== z) {
      this.position = { x, y, z };
      this.spatialDirty = true;
    }
  }

  markListenerMoved(): void {
    this.spatialDirty = true;
  }

  /** Stops the sound; loops with a Decay play it before finishing. */
  stop(): void {
    if (this.finished || this.stopRequested) {
      return;
    }
    this.stopRequested = true;
    const now = this.host.ctx.currentTime;
    const hasDecay = this.isLoop && this.info.decay.length > 0 && this.started;
    this.fadeOutScheduled(now, hasDecay ? 0.1 : STOP_FADE);
    if (hasDecay) {
      this.phase = 'decay';
      this.next = undefined;
      this.nextBuffer = undefined;
      this.cursor = now;
      this.pump();
    } else {
      this.finish();
    }
  }

  /** Stops immediately without Decay (voice stealing, limits). */
  kill(): void {
    if (this.finished) {
      return;
    }
    this.stopRequested = true;
    this.fadeOutScheduled(this.host.ctx.currentTime, 0.03);
    this.finish();
  }

  /** Schedules due segments, updates spatialization, detects the end. Returns false once finished. */
  pump(): boolean {
    if (this.finished) {
      return false;
    }
    const ctx = this.host.ctx;
    const now = ctx.currentTime;
    if (this.spatialDirty) {
      this.spatialDirty = false;
      this.out.gain.setTargetAtTime(this.targetGain(), now, 0.03);
      this.panner?.pan.setTargetAtTime(this.targetPan(), now, 0.03);
    }
    for (let guard = 0; guard < 64; guard++) {
      if (!this.next) {
        this.next = this.chooseNext();
        this.nextBuffer = undefined;
        if (!this.next) {
          break;
        }
      }
      if (this.nextBuffer === undefined) {
        if (this.load(this.next)) {
          break;
        }
        continue;
      }
      if (this.nextBuffer === null) {
        // Missing file: skip it (warned by load); give up on loops made only of missing files.
        this.next = undefined;
        if (++this.missing > Math.max(4, this.info.sounds.length * 2)) {
          this.phase = 'done';
        }
        continue;
      }
      const start = Math.max(this.cursor + this.next.delay, now);
      if (start > now + LOOKAHEAD) {
        break;
      }
      if (!this.started && !this.isLoop && this.info.kind === 'sfx' && now - this.requestedAt > MAX_START_LATENCY + this.next.delay) {
        this.finish();
        return false;
      }
      this.schedule(this.nextBuffer, start);
      this.next = undefined;
      this.nextBuffer = undefined;
    }
    const lastEnd = this.scheduled.reduce((m, s) => Math.max(m, s.end), 0);
    if (this.phase === 'done' && !this.next && now >= lastEnd && !this.loading) {
      this.finish();
      return false;
    }
    // Drop finished sources.
    for (let i = this.scheduled.length - 1; i >= 0; i--) {
      if (this.scheduled[i]!.end + 0.05 < now) {
        this.scheduled[i]!.gain.disconnect();
        this.scheduled.splice(i, 1);
      }
    }
    return true;
  }

  private schedule(buffer: AudioBuffer, start: number): void {
    const ctx = this.host.ctx;
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.playbackRate.value = this.pitch;
    const gain = ctx.createGain();
    node.connect(gain).connect(this.out);
    node.start(start);
    const end = start + buffer.duration / this.pitch;
    this.scheduled.push({ node, gain, start, end });
    this.cursor = end;
    this.started = true;
  }

  /** Starts loading a segment's buffer (always asynchronous; pump() resumes when it arrives). */
  private load(segment: Segment): boolean {
    if (this.loading) {
      return true;
    }
    const file = this.info.kind === 'sfx' ? `${segment.file}.wav` : segment.file;
    this.loading = true;
    void this.host.files.buffer(this.host.ctx, this.folder, file).then((buffer) => {
      this.loading = false;
      if (this.next !== segment) {
        return;
      }
      this.nextBuffer = buffer;
      this.pump();
    });
    return true;
  }

  /** Next portion to play, or undefined when done (AudioEventRTS::advanceNextPlayPortion). */
  private chooseNext(): Segment | undefined {
    const info = this.info;
    const random = (info.control & AC.RANDOM) !== 0;
    for (;;) {
      switch (this.phase) {
        case 'attack':
          this.phase = 'main';
          if (info.attack.length > 0) {
            return { file: pick(info.attack), delay: 0 };
          }
          continue;
        case 'main': {
          if (this.stopRequested || info.sounds.length === 0) {
            this.phase = 'decay';
            continue;
          }
          const delay = (info.delayMinMs + Math.random() * (info.delayMaxMs - info.delayMinMs)) / 1000;
          const postDelay = (info.control & AC.POSTDELAY) !== 0;
          if (this.isLoop) {
            if (info.loopCount > 0 && this.iterations >= info.loopCount) {
              this.phase = 'decay';
              continue;
            }
            const first = this.iterations++ === 0;
            return { file: info.sounds[this.host.pickIndex(info, info.sounds, random)]!, delay: postDelay && first ? 0 : delay };
          }
          if ((info.control & AC.ALL) !== 0) {
            if (this.allIndex < info.sounds.length) {
              const i = this.allIndex++;
              return { file: info.sounds[i]!, delay: i === 0 && !postDelay ? delay : 0 };
            }
            this.phase = 'decay';
            continue;
          }
          if (this.iterations++ === 0) {
            return { file: info.sounds[this.host.pickIndex(info, info.sounds, random)]!, delay: postDelay ? 0 : delay };
          }
          this.phase = 'decay';
          continue;
        }
        case 'decay':
          this.phase = 'done';
          if (info.decay.length > 0 && (this.started || this.stopRequested)) {
            return { file: pick(info.decay), delay: 0 };
          }
          continue;
        case 'done':
          return undefined;
      }
    }
  }

  private fadeOutScheduled(now: number, seconds: number): void {
    for (const s of this.scheduled) {
      if (s.start > now) {
        s.node.stop();
        s.end = now;
        continue;
      }
      s.gain.gain.setValueAtTime(s.gain.gain.value, now);
      s.gain.gain.linearRampToValueAtTime(0, now + seconds);
      s.node.stop(now + seconds + 0.01);
      s.end = Math.min(s.end, now + seconds);
    }
  }

  private finish(): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.phase = 'done';
    const release = Math.max(0, ...this.scheduled.map((s) => s.end)) - this.host.ctx.currentTime;
    const out = this.out;
    const panner = this.panner;
    setTimeout(() => {
      out.disconnect();
      panner?.disconnect();
    }, Math.max(0, release * 1000) + 100);
  }

  /** MilesAudioManager::getEffectiveVolume: volume × category × (MinRange / distance) inside MaxRange. */
  private targetGain(): number {
    const s = this.host.settings;
    const info = this.info;
    let volume = this.baseVolume;
    if (info.kind === 'speech') {
      return volume * s.speechVolume;
    }
    if (!this.positional || !this.position) {
      return volume * s.soundVolume * (s.relative2DVolume < 0 ? 1 + s.relative2DVolume : 1);
    }
    volume *= (this.host.listener.zoomVolume ?? 1) * s.sound3DVolume * (s.relative2DVolume > 0 ? 1 - s.relative2DVolume : 1);
    const global = (info.type & ST.GLOBAL) !== 0;
    const min = Math.max(1, global ? s.globalMinRange : info.minRange);
    const max = global ? s.globalMaxRange : info.maxRange;
    const d = this.distance();
    if (d >= max) {
      return 0;
    }
    return d > min ? (volume * min) / d : volume;
  }

  private distance(): number {
    const l = this.host.listener;
    const p = this.position!;
    return audioDistance(p, l);
  }

  /** Stereo pan from the position relative to the camera's right vector (forward = (cos yaw, sin yaw)). */
  private targetPan(): number {
    if (!this.position) {
      return 0;
    }
    const l = this.host.listener;
    const dx = this.position.x - l.x;
    const dy = this.position.y - l.y;
    const right = dx * Math.sin(l.yaw) - dy * Math.cos(l.yaw);
    const forward = dx * Math.cos(l.yaw) + dy * Math.sin(l.yaw);
    const soften = this.info.minRange * 0.5;
    const pan = right / (Math.hypot(right, forward) + soften);
    return Math.max(-0.85, Math.min(0.85, pan));
  }
}

function pick(list: string[]): string {
  return list[Math.floor(Math.random() * list.length)]!;
}
