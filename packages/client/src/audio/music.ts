/**
 * In-game music: a shuffled playlist of the side's `Game_<SIDE>_NN` MusicTracks (music.ini), streamed
 * through an HTMLAudioElement (MP3s are too big to decode whole) and crossfaded over TimeToFadeAudio.
 */
import type { AudioData } from './data.ts';
import type { AudioFiles } from './files.ts';

interface Track {
  name: string;
  el: HTMLAudioElement;
  node: MediaElementAudioSourceNode;
  gain: GainNode;
  url: string;
  leaving: boolean;
}

const SIDE_PREFIX: Record<string, string> = { america: 'USA', usa: 'USA', china: 'CHI', gla: 'GLA' };

export class MusicPlayer {
  private readonly ctx: AudioContext;
  private readonly bus: AudioNode;
  private readonly data: AudioData;
  private readonly files: AudioFiles;
  private readonly warn: (key: string, message: string) => void;
  private playlist: string[] = [];
  private index = 0;
  private current: Track | undefined;
  private starting = false;
  private generation = 0;
  private preload: { name: string; url: Promise<string | null> } | undefined;

  constructor(ctx: AudioContext, bus: AudioNode, data: AudioData, files: AudioFiles, warn: (key: string, message: string) => void) {
    this.ctx = ctx;
    this.bus = bus;
    this.data = data;
    this.files = files;
    this.warn = warn;
  }

  get currentTrack(): string | undefined {
    return this.current?.name;
  }

  /** Tracks for a side ('America' | 'China' | 'GLA' | general sides); all battle tracks otherwise. */
  tracksFor(side: string | undefined): string[] {
    const names = this.data.names('MusicTrack').filter((n) => /^Game_(USA|CHI|GLA)_\d+$/i.test(n));
    const lower = side?.toLowerCase() ?? '';
    const key = Object.keys(SIDE_PREFIX).find((k) => lower === k || lower.startsWith(k));
    const prefix = key ? SIDE_PREFIX[key] : undefined;
    const own = prefix ? names.filter((n) => n.toUpperCase().startsWith(`GAME_${prefix}_`)) : [];
    return own.length > 0 ? own : names;
  }

  play(side: string | undefined): void {
    const tracks = shuffle(this.tracksFor(side));
    if (tracks.length === 0) {
      this.warn('music:none', 'audio: no MusicTrack definitions (is build/audio/audio-rules.json present?)');
      return;
    }
    this.generation++;
    this.playlist = tracks;
    this.index = 0;
    this.preload = undefined;
    this.fadeOutCurrent();
    void this.startNext();
  }

  stop(): void {
    this.generation++;
    this.playlist = [];
    this.preload = undefined;
    this.fadeOutCurrent();
  }

  update(): void {
    const t = this.current;
    if (!t || t.leaving || this.starting || this.playlist.length === 0) {
      return;
    }
    const fade = this.data.settings.fadeMs / 1000;
    const remaining = t.el.duration - t.el.currentTime;
    if (t.el.ended || (Number.isFinite(remaining) && remaining < fade)) {
      this.fadeOutCurrent();
      void this.startNext();
    }
  }

  private async startNext(): Promise<void> {
    const generation = this.generation;
    const name = this.playlist[this.index % this.playlist.length]!;
    this.index++;
    this.starting = true;
    const url = await (this.preload?.name === name ? this.preload.url : this.fetchUrl(name));
    this.starting = false;
    if (generation !== this.generation) {
      if (url) URL.revokeObjectURL(url);
      return;
    }
    if (!url) {
      // Skip unplayable tracks, but don't spin when none are playable.
      if (this.index < this.playlist.length * 2) {
        void this.startNext();
      }
      return;
    }
    const info = this.data.music(name);
    const el = new Audio(url);
    el.preload = 'auto';
    const node = this.ctx.createMediaElementSource(el);
    const gain = this.ctx.createGain();
    node.connect(gain).connect(this.bus);
    const now = this.ctx.currentTime;
    const target = (info?.volume ?? 1) * this.data.settings.musicVolume;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(target, now + this.data.settings.fadeMs / 1000);
    this.current = { name, el, node, gain, url, leaving: false };
    el.play().catch((e: unknown) => this.warn(`music:play:${name}`, `audio: music ${name} did not start: ${String(e)}`));
    const upcoming = this.playlist[this.index % this.playlist.length];
    if (upcoming && upcoming !== name) {
      this.preload = { name: upcoming, url: this.fetchUrl(upcoming) };
    }
  }

  private async fetchUrl(name: string): Promise<string | null> {
    const file = this.data.music(name)?.sounds[0];
    const bytes = file ? await this.files.bytes('tracks', file) : null;
    if (!bytes) {
      this.warn(`music:${name}`, `audio: music track ${name} (${file ?? 'no Filename'}) not found`);
      return null;
    }
    return URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' }));
  }

  private fadeOutCurrent(): void {
    const t = this.current;
    this.current = undefined;
    if (!t || t.leaving) {
      return;
    }
    t.leaving = true;
    const now = this.ctx.currentTime;
    const fade = this.data.settings.fadeMs / 1000;
    t.gain.gain.cancelScheduledValues(now);
    t.gain.gain.setValueAtTime(t.gain.gain.value, now);
    t.gain.gain.linearRampToValueAtTime(0, now + fade);
    setTimeout(() => {
      t.el.pause();
      t.node.disconnect();
      t.gain.disconnect();
      URL.revokeObjectURL(t.url);
    }, fade * 1000 + 100);
  }
}

function shuffle<T>(list: T[]): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
