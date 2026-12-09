/**
 * Game audio driven by the original INI data (soundeffects.ini, voice.ini, speech.ini, eva.ini, music.ini).
 *
 * WebAudio graph: sound → [per-sound gain → stereo pan] → category bus (sfx | voice | music) → master.
 * Engine semantics mirrored: default event fields, random/sequential picks, Volume/VolumeShift/PitchShift/Delay,
 * Limit + INTERRUPT, Priority voice stealing, LOOP/ALL/POSTDELAY with Attack/Decay portions, MinRange/MaxRange
 * attenuation (MilesAudioManager::getEffectiveVolume), AudioSettings category volumes, EVA throttling.
 */
import type { Rules, RulesJson } from '@gw/sim/rules.ts';
import { AC, AudioData, ST, type AudioSettingsInfo, type SoundInfo } from './data.ts';
import { AudioFiles, type FetchFile } from './files.ts';
import { EvaQueue } from './eva.ts';
import { fetchAsset } from '../data.ts';
import { MusicPlayer } from './music.ts';
import { audioDistance, PlayingSound, type AudioHandle, type Listener, type SoundHost, type Vec3 } from './sound.ts';

export type { AudioHandle } from './sound.ts';

export interface AudioOptions {
  /** URL prefix of the audio build output (audio-rules.json, manifest.json, *.webm). Default '/build/audio/'. */
  buildBase?: string;
  /** Global cap on simultaneous sounds. Default 48. */
  maxVoices?: number;
}

export interface PlayOptions {
  /** Owning object id: a VOICE event is skipped while that object is still talking (SoundManager::violatesVoice). */
  owner?: number;
}

type Volumes = { master: number; sfx: number; voice: number; music: number };

const SPEAK_DEDUPE_MS = 3000;

export class AudioSystem {
  /** Resolves once the supplementary audio rules and the file manifest are loaded (or known absent). */
  readonly ready: Promise<void>;

  private readonly data: AudioData;
  private readonly files: AudioFiles;
  private readonly maxVoices: number;
  private readonly evaQueue: EvaQueue;
  private readonly warned = new Set<string>();
  private readonly lastIndex = new Map<string, number>();
  private readonly spoken = new Map<string, number>();
  private readonly listener: Listener = { x: 0, y: 0, z: 0, yaw: Math.PI / 2 };
  private readonly volumes: Volumes = { master: 1, sfx: 1, voice: 1, music: 1 };
  private active: PlayingSound[] = [];
  private loaded = false;
  private pendingEva: Array<[string, string]> = [];
  private evaSpeech: PlayingSound | undefined;
  private musicWanted: { side: string | undefined } | null = null;

  private ctx: AudioContext | undefined;
  private host: SoundHost | undefined;
  private buses: { master: GainNode; sfx: GainNode; voice: GainNode; music: GainNode } | undefined;
  private music: MusicPlayer | undefined;

  constructor(rules: Rules, fetchFile: (path: string) => Promise<ArrayBuffer | null>, options: AudioOptions = {}) {
    const buildBase = options.buildBase ?? '/build/audio/';
    this.maxVoices = options.maxVoices ?? 48;
    this.data = new AudioData(rules);
    this.files = new AudioFiles(fetchFile as FetchFile, buildBase, (k, m) => this.warn(k, m));
    this.evaQueue = new EvaQueue(this.data);
    this.ready = Promise.all([this.loadAudioRules(buildBase), this.files.ready]).then(() => {
      this.loaded = true;
      const pending = this.pendingEva;
      this.pendingEva = [];
      for (const [name, side] of pending) {
        this.eva(name, side);
      }
    });
  }

  /** Must be called from a user gesture once (browsers block autoplay). Safe to call repeatedly. */
  unlock(): void {
    if (!this.ctx) {
      const ctx = new AudioContext();
      const bus = (): GainNode => ctx.createGain();
      const buses = { master: bus(), sfx: bus(), voice: bus(), music: bus() };
      buses.master.connect(ctx.destination);
      buses.sfx.connect(buses.master);
      buses.voice.connect(buses.master);
      buses.music.connect(buses.master);
      this.ctx = ctx;
      this.buses = buses;
      this.applyVolumes();
      const data = this.data;
      this.host = {
        ctx,
        files: this.files,
        get settings(): AudioSettingsInfo {
          return data.settings;
        },
        listener: this.listener,
        pickIndex: (info, list, random) => this.pickIndex(info, list, random),
        warn: (k, m) => this.warn(k, m),
      };
      this.music = new MusicPlayer(ctx, buses.music, this.data, this.files, (k, m) => this.warn(k, m));
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    if (this.musicWanted) {
      const side = this.musicWanted.side;
      this.musicWanted = null;
      this.playMusic(side);
    }
  }

  /** Listener = calculated microphone position and camera yaw (radians, Z-up world, game units). */
  setListener(x: number, y: number, z: number, yaw: number, zoomVolume = 1): void {
    const l = this.listener;
    if (l.x === x && l.y === y && l.z === z && l.yaw === yaw && l.zoomVolume === zoomVolume) {
      return;
    }
    l.x = x;
    l.y = y;
    l.z = z;
    l.yaw = yaw;
    l.zoomVolume = zoomVolume;
    for (const s of this.active) {
      if (s.positional) {
        s.markListenerMoved();
      }
    }
  }

  /** Fire-and-forget event. Returns a handle for looping sounds (stop/move); undefined if nothing played. */
  play(event: string | undefined, at?: Vec3, options?: PlayOptions): AudioHandle | undefined {
    if (!event || event === 'NoSound' || !this.host) {
      return undefined;
    }
    const info = this.data.sound(event);
    if (!info) {
      if (this.loaded) {
        this.warn(`event:${event}`, `audio: unknown AudioEvent ${event}`);
      }
      return undefined;
    }
    return this.start(info, at, options?.owner);
  }

  /** Short speech/dialog/EVA line by DialogEvent/AudioEvent name, not positional; the same line is not repeated within 3 s. */
  speak(event: string | undefined): void {
    if (!event || event === 'NoSound' || !this.host) {
      return;
    }
    const now = performance.now();
    const last = this.spoken.get(event);
    if (last !== undefined && now - last < SPEAK_DEDUPE_MS) {
      return;
    }
    const info = this.data.dialog(event);
    if (!info) {
      if (this.loaded) {
        this.warn(`dialog:${event}`, `audio: unknown DialogEvent ${event}`);
      }
      return;
    }
    this.spoken.set(event, now);
    this.start(info, undefined, undefined);
  }

  /** EVA announcement by EvaEvent name for a side, throttled like Eva::update (see eva.ts). */
  eva(eventName: string, side: string): void {
    if (!this.loaded) {
      this.pendingEva.push([eventName, side]);
      return;
    }
    if (!this.host) {
      return;
    }
    if (!this.evaQueue.trigger(eventName, side, performance.now())) {
      this.warn(`eva:${eventName}`, `audio: unknown EvaEvent ${eventName}`);
    }
    this.updateEva();
  }

  /** Starts shuffled battle music for a side (music.ini Game_<SIDE>_NN tracks), crossfading between tracks. */
  playMusic(side?: string): void {
    if (!this.music || !this.loaded) {
      this.musicWanted = { side };
      if (this.music) {
        void this.ready.then(() => {
          if (this.musicWanted) {
            const wanted = this.musicWanted.side;
            this.musicWanted = null;
            this.playMusic(wanted);
          }
        });
      }
      return;
    }
    this.music.play(side);
  }

  stopMusic(): void {
    this.musicWanted = null;
    this.music?.stop();
  }

  setVolumes(v: Partial<Volumes>): void {
    for (const key of ['master', 'sfx', 'voice', 'music'] as const) {
      const value = v[key];
      if (value !== undefined && Number.isFinite(value)) {
        this.volumes[key] = Math.max(0, value);
      }
    }
    this.applyVolumes();
  }

  update(_dt: number): void {
    if (!this.host) {
      return;
    }
    this.active = this.active.filter((s) => s.pump());
    this.updateEva();
    this.music?.update();
  }

  // --- Extras (dev viewer / game integration) -------------------------------------------------

  /** Number of sounds currently playing or scheduled. */
  get activeVoices(): number {
    return this.active.filter((s) => s.playing).length;
  }

  /** Names of the sounds currently playing. */
  get activeEvents(): string[] {
    return this.active.filter((s) => s.playing).map((s) => s.info.name);
  }

  get currentMusic(): string | undefined {
    return this.music?.currentTrack;
  }

  /** URLs requested so far (debugging). */
  get requestedUrls(): readonly string[] {
    return this.files.requested;
  }

  /** Whether the Opus/WebM copies are in use. */
  get compressed(): boolean {
    return this.files.compressedEnabled;
  }

  /** The loaded audio definitions (names, MiscAudio lookups, EVA side sounds). */
  get definitions(): AudioData {
    return this.data;
  }

  /** Decodes every file of the given events ahead of time; resolves to the decoded buffers' durations. */
  async preload(events: string[]): Promise<number[]> {
    await this.ready;
    const ctx = this.ctx ?? new OfflineAudioContext(1, 1, 44100);
    const jobs: Array<Promise<AudioBuffer | null>> = [];
    for (const name of events) {
      const info = this.data.sound(name) ?? this.data.dialog(name);
      if (!info) {
        continue;
      }
      const folder = info.kind === 'speech' ? 'speech' : 'sounds';
      for (const file of [...info.attack, ...info.sounds, ...info.decay]) {
        jobs.push(this.files.buffer(ctx, folder, info.kind === 'sfx' ? `${file}.wav` : file));
      }
    }
    return (await Promise.all(jobs)).map((b) => b?.duration ?? 0);
  }

  /** Stops every sound effect and speech line (not music). */
  stopAll(): void {
    for (const s of this.active) {
      s.kill();
    }
    this.active = [];
    this.evaQueue.clear();
  }

  // --- Internals ------------------------------------------------------------------------------

  private start(info: SoundInfo, at: Vec3 | undefined, owner: number | undefined): PlayingSound | undefined {
    const host = this.host;
    const buses = this.buses;
    if (!host || !buses) {
      return undefined;
    }
    if (info.sounds.length === 0 && info.attack.length === 0) {
      return undefined;
    }
    const isLoop = (info.control & AC.LOOP) !== 0;
    const positional = info.kind === 'sfx' && (info.type & ST.WORLD) !== 0 && at !== undefined;
    // Out-of-range one-shots are culled (their effective volume is 0).
    if (positional && !isLoop && (info.type & ST.GLOBAL) === 0) {
      const l = this.listener;
      const d = audioDistance(at, l);
      if (d >= info.maxRange) {
        return undefined;
      }
    }
    this.active = this.active.filter((s) => s.playing);

    // Unit voices: one line per talker (owner), or per unit type when the caller has no owner id.
    let voiceKey: string | undefined;
    if ((info.type & ST.VOICE) !== 0) {
      voiceKey = owner !== undefined ? `owner:${owner}` : `group:${voiceGroup(info.name)}`;
      const talking = this.active.find((s) => s.voiceKey === voiceKey);
      if (talking) {
        if (owner !== undefined) {
          return undefined;
        }
        talking.kill();
      }
    }

    // Limit: INTERRUPT replaces the oldest instance, otherwise the new one is dropped (doesViolateLimit).
    const same = this.active.filter((s) => s.info === info && s.playing);
    const interrupt = (info.control & AC.INTERRUPT) !== 0;
    if (info.limit > 0 && same.length >= info.limit) {
      if (!interrupt) {
        return undefined;
      }
      same[0]!.kill();
    }

    // Global voice cap: steal the oldest lowest-priority sound below ours (isPlayingLowerPriority).
    const live = this.active.filter((s) => s.playing);
    if (live.length >= this.maxVoices) {
      let victim: PlayingSound | undefined;
      for (const s of live) {
        if (s.priority < info.priority && (!victim || s.priority < victim.priority)) {
          victim = s;
        }
      }
      victim ??= interrupt ? live.find((s) => s.info === info) : undefined;
      if (!victim) {
        return undefined;
      }
      victim.kill();
    }

    const bus = info.kind === 'speech' || (info.type & ST.VOICE) !== 0 ? buses.voice : buses.sfx;
    const sound = new PlayingSound(host, info, bus, positional ? at : undefined);
    sound.voiceKey = voiceKey;
    this.active.push(sound);
    sound.pump();
    return sound;
  }

  private updateEva(): void {
    const next = this.evaQueue.update(performance.now(), this.evaSpeech?.playing ?? false);
    if (!next) {
      return;
    }
    if (!next.sound) {
      return;
    }
    const info = this.data.dialog(next.sound);
    if (!info) {
      this.warn(`eva-sound:${next.sound}`, `audio: EVA ${next.eventName}: unknown sound ${next.sound}`);
      return;
    }
    this.evaSpeech = this.start(info, undefined, undefined);
  }

  /** AudioEventRTS::generateFilename index choice: random without immediate repeats (3+ sounds), else sequential. */
  private pickIndex(info: SoundInfo, list: string[], random: boolean): number {
    const last = this.lastIndex.get(info.name) ?? -1;
    let which: number;
    if (random) {
      which = Math.floor(Math.random() * list.length);
      if (which === last && list.length > 2) {
        which = (which + 1) % list.length;
      }
    } else {
      which = (last + 1) % list.length;
    }
    this.lastIndex.set(info.name, which);
    return which;
  }

  private applyVolumes(): void {
    const buses = this.buses;
    const ctx = this.ctx;
    if (!buses || !ctx) {
      return;
    }
    for (const key of ['master', 'sfx', 'voice', 'music'] as const) {
      buses[key].gain.setTargetAtTime(this.volumes[key], ctx.currentTime, 0.02);
    }
  }

  private async loadAudioRules(buildBase: string): Promise<void> {
    try {
      const res = await fetchAsset(`${buildBase}audio-rules.json`);
      if (res.ok) {
        this.data.addRules((await res.json()) as RulesJson);
        return;
      }
    } catch {
      // fall through
    }
    this.warn('audio-rules', `audio: ${buildBase}audio-rules.json missing; only MVP rules audio is available (run build-audio.ts)`);
  }

  private warn(key: string, message: string): void {
    if (!this.warned.has(key)) {
      this.warned.add(key);
      console.warn(message);
    }
  }
}

/** Unit type of a voice event: 'CrusaderTankVoiceSelect' → 'CrusaderTank'. */
function voiceGroup(name: string): string {
  const i = name.search(/Voice/i);
  return i > 0 ? name.slice(0, i) : name;
}
