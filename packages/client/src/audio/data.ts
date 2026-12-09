/**
 * Audio definitions from the INI rules, with the engine's defaults applied (DefaultSoundEffect /
 * DefaultDialog / DefaultMusicTrack are copied before an event's own fields, see INIAudioEventInfo.cpp).
 *
 * The MVP rules only contain the audio that objects reference; `build/audio/audio-rules.json`
 * (tools/asset-pipeline/src/build-audio.ts) adds EVA lines, music playlists, AudioSettings and MiscAudio.
 */
import { RuleBlock, Rules, type RuleNode, type RulesJson } from '@gw/sim/rules.ts';

export type SoundKind = 'sfx' | 'speech' | 'music';

/** Priority names from theAudioPriorityNames. */
const PRIORITIES = ['lowest', 'low', 'normal', 'high', 'critical'];

/** SoundType bits (AudioEventInfo.h). */
export const ST = {
  UI: 0x1,
  WORLD: 0x2,
  SHROUDED: 0x4,
  GLOBAL: 0x8,
  VOICE: 0x10,
  PLAYER: 0x20,
  ALLIES: 0x40,
  ENEMIES: 0x80,
  EVERYONE: 0x100,
} as const;

/** AudioControl bits (AudioEventInfo.h). */
export const AC = { LOOP: 0x1, RANDOM: 0x2, ALL: 0x4, POSTDELAY: 0x8, INTERRUPT: 0x10 } as const;

export interface SoundInfo {
  name: string;
  kind: SoundKind;
  /** Sound file base names (sfx), or the single Filename (speech/music). */
  sounds: string[];
  attack: string[];
  decay: string[];
  /** 0..1 */
  volume: number;
  /** Negative fraction: the played volume is randomized in [1 + volumeShift, 1]. */
  volumeShift: number;
  pitchMin: number;
  pitchMax: number;
  delayMinMs: number;
  delayMaxMs: number;
  /** Max simultaneous instances (0 = unlimited). */
  limit: number;
  loopCount: number;
  priority: number;
  type: number;
  control: number;
  minRange: number;
  maxRange: number;
}

export interface AudioSettingsInfo {
  soundVolume: number;
  sound3DVolume: number;
  speechVolume: number;
  musicVolume: number;
  relative2DVolume: number;
  globalMinRange: number;
  globalMaxRange: number;
  microphoneHeight: number;
  microphoneMaxFraction: number;
  zoomMinDistance: number;
  zoomMaxDistance: number;
  zoomVolumeAmount: number;
  fadeMs: number;
}

export interface EvaInfo {
  name: string;
  priority: number;
  timeBetweenChecksMs: number;
  expirationMs: number;
  /** lowercase side → sound (DialogEvent/AudioEvent) names */
  sides: Map<string, string[]>;
}

/** audiosettings.ini values, used when the rules don't carry AudioSettings. */
const SETTINGS_FALLBACK: RuleNode[] = [
  ['DefaultSoundVolume', '80%'],
  ['Default3DSoundVolume', '80%'],
  ['DefaultSpeechVolume', '70%'],
  ['DefaultMusicVolume', '55%'],
  ['Relative2DVolume', '-10%'],
  ['GlobalMinRange', '5000'],
  ['GlobalMaxRange', '500000'],
  ['MicrophoneDesiredHeightAboveTerrain', '50'],
  ['TimeToFadeAudio', '2000'],
];
/** default/soundeffects.ini, default/speech.ini, default/music.ini. */
const DEFAULTS: Record<SoundKind, RuleNode[]> = {
  sfx: [
    ['Volume', '100'],
    ['Priority', 'high'],
    ['Control', 'random'],
    ['Limit', '4'],
    ['MinRange', '175'],
    ['MaxRange', '800'],
    ['PitchShift', '-0 0'],
    ['Type', 'ui player'],
  ],
  speech: [
    ['Volume', '100'],
    ['Type', 'ui everyone'],
  ],
  music: [['Volume', '100']],
};
const DEFAULT_NAMES: Record<SoundKind, [string, string]> = {
  sfx: ['AudioEvent', 'DefaultSoundEffect'],
  speech: ['DialogEvent', 'DefaultDialog'],
  music: ['MusicTrack', 'DefaultMusicTrack'],
};

const percent = (v: string | undefined, fallback: number): number => {
  if (v === undefined) {
    return fallback;
  }
  const n = parseFloat(v);
  return Number.isNaN(n) ? fallback : n / 100;
};
const bits = (v: string | undefined, table: Record<string, number>): number =>
  (v ?? '')
    .toUpperCase()
    .split(/[\s,|]+/)
    .reduce((acc, word) => acc | (table[word] ?? 0), 0);
const priorityOf = (v: string | undefined): number => {
  const i = PRIORITIES.indexOf((v ?? '').trim().toLowerCase());
  return i < 0 ? 2 : i;
};
const words = (list: string[]): string[] => list.flatMap((v) => v.split(/\s+/)).filter((w) => w !== '');

/** Name lookups on one rules set: exact name first, then case-insensitive. */
class Source {
  private readonly lower = new Map<string, Map<string, string>>();
  private readonly rules: Rules;

  constructor(rules: Rules) {
    this.rules = rules;
  }

  get(type: string, name: string): RuleBlock | undefined {
    const exact = this.rules.get(type, name);
    if (exact) {
      return exact;
    }
    let index = this.lower.get(type);
    if (!index) {
      index = new Map(this.rules.names(type).map((n) => [n.toLowerCase(), n]));
      this.lower.set(type, index);
    }
    const real = index.get(name.toLowerCase());
    return real === undefined ? undefined : this.rules.get(type, real);
  }

  names(type: string): string[] {
    return this.rules.names(type);
  }
}

export class AudioData {
  private readonly sources: Source[];
  private readonly infos = new Map<string, SoundInfo | null>();
  private readonly evas = new Map<string, EvaInfo | null>();
  private settingsCache: AudioSettingsInfo | undefined;

  constructor(rules: Rules) {
    this.sources = [new Source(rules)];
  }

  /** Adds the supplementary audio rules (lower precedence than the game rules). Clears caches. */
  addRules(json: RulesJson): void {
    this.sources.push(new Source(new Rules(json)));
    this.infos.clear();
    this.evas.clear();
    this.settingsCache = undefined;
  }

  block(type: string, name: string): RuleBlock | undefined {
    for (const s of this.sources) {
      const b = s.get(type, name);
      if (b) {
        return b;
      }
    }
    return undefined;
  }

  names(type: string): string[] {
    return [...new Set(this.sources.flatMap((s) => s.names(type)))];
  }

  get settings(): AudioSettingsInfo {
    if (!this.settingsCache) {
      const b = new RuleBlock([...SETTINGS_FALLBACK, ...(this.block('AudioSettings', '')?.nodes ?? [])]);
      this.settingsCache = {
        soundVolume: percent(b.get('DefaultSoundVolume'), 0.8),
        sound3DVolume: percent(b.get('Default3DSoundVolume'), 0.8),
        speechVolume: percent(b.get('DefaultSpeechVolume'), 0.7),
        musicVolume: percent(b.get('DefaultMusicVolume'), 0.55),
        relative2DVolume: percent(b.get('Relative2DVolume'), -0.1),
        globalMinRange: b.num('GlobalMinRange', 5000),
        globalMaxRange: b.num('GlobalMaxRange', 500000),
        microphoneHeight: b.num('MicrophoneDesiredHeightAboveTerrain', 50),
        microphoneMaxFraction: percent(b.get('MicrophoneMaxPercentageBetweenGroundAndCamera'), 0.333),
        zoomMinDistance: b.num('ZoomMinDistance', 130),
        zoomMaxDistance: b.num('ZoomMaxDistance', 425),
        zoomVolumeAmount: percent(b.get('ZoomSoundVolumePercentageAmount'), 0.2),
        fadeMs: b.num('TimeToFadeAudio', 2000),
      };
    }
    return this.settingsCache;
  }

  /** MiscAudio entry (e.g. 'NoCanDoSound', 'GUIClickSound') → AudioEvent name. */
  misc(key: string): string | undefined {
    return this.block('MiscAudio', '')?.get(key);
  }

  /** AudioEvent (sound effect) by name, falling back to a DialogEvent. */
  sound(name: string): SoundInfo | undefined {
    return this.info('AudioEvent', name) ?? this.info('DialogEvent', name);
  }

  /** DialogEvent by name, falling back to an AudioEvent. */
  dialog(name: string): SoundInfo | undefined {
    return this.info('DialogEvent', name) ?? this.info('AudioEvent', name);
  }

  music(name: string): SoundInfo | undefined {
    return this.info('MusicTrack', name);
  }

  eva(name: string): EvaInfo | undefined {
    const key = name.toLowerCase();
    if (!this.evas.has(key)) {
      const b = this.block('EvaEvent', name);
      let info: EvaInfo | null = null;
      if (b) {
        const sides = new Map<string, string[]>();
        for (const { block } of b.blocks('SideSounds')) {
          const side = block.get('Side');
          const sounds = words(block.all('Sounds')).filter((s) => s.toLowerCase() !== 'nosound');
          if (side) {
            sides.set(side.toLowerCase(), sounds);
          }
        }
        info = {
          name,
          priority: b.num('Priority', 1),
          timeBetweenChecksMs: b.num('TimeBetweenChecksMS', 30000),
          expirationMs: b.num('ExpirationTimeMS', 5000),
          sides,
        };
      }
      this.evas.set(key, info);
    }
    return this.evas.get(key) ?? undefined;
  }

  private info(type: 'AudioEvent' | 'DialogEvent' | 'MusicTrack', name: string): SoundInfo | undefined {
    const key = `${type}:${name}`;
    if (!this.infos.has(key)) {
      const b = this.block(type, name);
      this.infos.set(key, b ? this.parse(type, name, b) : null);
    }
    return this.infos.get(key) ?? undefined;
  }

  private parse(type: string, name: string, own: RuleBlock): SoundInfo {
    const kind: SoundKind = type === 'AudioEvent' ? 'sfx' : type === 'DialogEvent' ? 'speech' : 'music';
    const [defType, defName] = DEFAULT_NAMES[kind];
    const defaults = this.block(defType, defName)?.nodes ?? DEFAULTS[kind];
    const b = new RuleBlock([...defaults, ...own.nodes]);
    const pitch = words(b.all('PitchShift').slice(-1)).map(Number);
    const delay = words(b.all('Delay').slice(-1)).map(Number);
    const filename = b.get('Filename');
    const sounds = kind === 'sfx' ? words(b.all('Sounds').slice(-1)) : filename && filename !== 'NoFilename' ? [filename] : [];
    return {
      name,
      kind,
      sounds,
      attack: words(b.all('Attack').slice(-1)),
      decay: words(b.all('Decay').slice(-1)),
      volume: percent(b.get('Volume'), 1),
      volumeShift: percent(b.get('VolumeShift'), 0),
      pitchMin: 1 + (pitch[0] ?? 0) / 100,
      pitchMax: 1 + (pitch[1] ?? pitch[0] ?? 0) / 100,
      delayMinMs: delay[0] ?? 0,
      delayMaxMs: delay[1] ?? delay[0] ?? 0,
      limit: b.num('Limit', 0),
      loopCount: b.num('LoopCount', 0),
      priority: priorityOf(b.get('Priority')),
      type: bits(b.get('Type'), ST),
      control: bits(b.get('Control'), AC),
      minRange: b.num('MinRange', 175),
      maxRange: b.num('MaxRange', 800),
    };
  }
}
