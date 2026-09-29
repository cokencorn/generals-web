/**
 * Bakes audio data for the client:
 *   build/audio/audio-rules.json – every audio definition (AudioEvent, DialogEvent, MusicTrack, EvaEvent,
 *                                   AudioSettings, MiscAudio) in the mvp-rules node format. The MVP rules only
 *                                   hold what objects reference; EVA lines, music playlists and defaults live here.
 *   build/audio/manifest.json    – resolved file per sound name (localized folder first, like the engine's
 *                                   adjustForLocalization) and which ones have a compressed copy.
 *   build/audio/<path>.webm      – Opus/WebM transcodes (needs ffmpeg with libopus).
 *
 * By default only the files the MVP can play are transcoded (MVP AudioEvents/DialogEvents, MiscAudio, EVA lines).
 * Usage: node tools/asset-pipeline/src/build-audio.ts [--all] [--no-encode] [--jobs=N]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { homedir, cpus } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { loadRules } from './rules.ts';
import type { IniEntry } from './ini.ts';

const ASSETS = join(homedir(), 'Documents/generals-assets');
const AUDIO = join(ASSETS, 'vfs/data/audio');
const OUT = join(ASSETS, 'build/audio');
const AUDIO_TYPES = ['AudioEvent', 'DialogEvent', 'MusicTrack', 'EvaEvent', 'AudioSettings', 'MiscAudio'];

const args = process.argv.slice(2);
const ALL = args.includes('--all');
const ENCODE = !args.includes('--no-encode');
const JOBS = Number(args.find((a) => a.startsWith('--jobs='))?.slice(7) ?? Math.max(2, cpus().length - 1));

type Node = [string, string] | [string, string, Node[]];
const toJson = (entry: IniEntry): Node[] =>
  (entry.children ?? []).map((c): Node => (c.children ? [c.key, c.value, toJson(c)] : [c.key, c.value]));
const field = (nodes: Node[] | undefined, key: string): string | undefined =>
  nodes?.findLast((n) => n.length === 2 && n[0].toLowerCase() === key.toLowerCase())?.[1];
const fields = (nodes: Node[] | undefined, key: string): string[] =>
  (nodes ?? []).filter((n) => n.length === 2 && n[0].toLowerCase() === key.toLowerCase()).map((n) => n[1]);

// --- Rules ------------------------------------------------------------------------------------

const registry = loadRules(join(ASSETS, 'vfs/data/ini'));
const audioRules: Record<string, Record<string, Node[]>> = {};
for (const type of AUDIO_TYPES) {
  const defs = registry.get(type);
  audioRules[type] = Object.fromEntries([...(defs?.values() ?? [])].map((d) => [d.name, toJson(d.entry)]));
}

// --- File index (engine lookup: <folder>/english/<file> first, then <folder>/<file>) --------------

/** folder → lowercase file name → path relative to data/audio. */
function indexFolder(folder: string): Map<string, string> {
  const index = new Map<string, string>();
  const root = join(AUDIO, folder);
  for (const sub of [root, join(root, 'english')]) {
    if (!existsSync(sub)) {
      continue;
    }
    for (const f of readdirSync(sub, { withFileTypes: true })) {
      if (f.isFile()) {
        // Localized entries are read second, so they replace the generic copy.
        index.set(f.name.toLowerCase(), relative(AUDIO, join(sub, f.name)));
      }
    }
  }
  return index;
}
const folders = { sounds: indexFolder('sounds'), speech: indexFolder('speech'), tracks: indexFolder('tracks') };

// --- Which files the MVP can play ---------------------------------------------------------------

const mvp = JSON.parse(readFileSync(join(ASSETS, 'build/mvp-rules.json'), 'utf8')) as Record<string, Record<string, Node[]>>;
const wanted = new Set<string>();
const addSoundEvent = (name: string | undefined): void => {
  const nodes = name ? (audioRules.AudioEvent?.[name] ?? undefined) : undefined;
  for (const key of ['Sounds', 'SoundsNight', 'SoundsEvening', 'SoundsMorning', 'Attack', 'Decay']) {
    for (const list of fields(nodes, key)) {
      for (const s of list.split(/\s+/).filter(Boolean)) {
        const path = folders.sounds.get(`${s.toLowerCase()}.wav`);
        if (path) wanted.add(path);
      }
    }
  }
};
const addDialog = (name: string | undefined): void => {
  const file = field(name ? audioRules.DialogEvent?.[name] : undefined, 'Filename');
  const path = file ? folders.speech.get(file.toLowerCase()) : undefined;
  if (path) {
    wanted.add(path);
  } else if (name && audioRules.AudioEvent?.[name]) {
    addSoundEvent(name);
  }
};
if (ALL) {
  for (const index of [folders.sounds, folders.speech]) {
    for (const [name, path] of index) if (name.endsWith('.wav')) wanted.add(path);
  }
} else {
  for (const name of Object.keys(mvp.AudioEvent ?? {})) addSoundEvent(name);
  for (const name of Object.keys(mvp.DialogEvent ?? {})) addDialog(name);
  for (const [, value] of (audioRules.MiscAudio?.[''] ?? []) as Node[]) addSoundEvent(value);
  for (const eva of Object.values(audioRules.EvaEvent ?? {})) {
    for (const side of eva.filter((n): n is [string, string, Node[]] => n.length === 3)) {
      for (const s of fields(side[2], 'Sounds').flatMap((v) => v.split(/\s+/))) addDialog(s);
    }
  }
}

// --- Transcode --------------------------------------------------------------------------------

const webmOf = (path: string): string => join(OUT, path.replace(/\.wav$/i, '.webm'));
function hasLibopus(): boolean {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  return r.status === 0 && /libopus/.test(r.stdout);
}
function channelsOf(file: string): number {
  const b = readFileSync(file).subarray(0, 64);
  for (let off = 12; off + 12 < b.length; ) {
    if (b.toString('ascii', off, off + 4) === 'fmt ') return b.readUInt16LE(off + 10);
    off += 8 + b.readUInt32LE(off + 4);
  }
  return 1;
}
function encode(path: string): Promise<boolean> {
  const src = join(AUDIO, path);
  const dst = webmOf(path);
  mkdirSync(dirname(dst), { recursive: true });
  const bitrate = channelsOf(src) > 1 ? '80k' : '48k';
  return new Promise((resolve) => {
    const p = spawn('ffmpeg', ['-y', '-v', 'error', '-i', src, '-c:a', 'libopus', '-b:a', bitrate, '-vbr', 'on', '-application', 'audio', dst]);
    p.on('close', (code) => resolve(code === 0));
    p.on('error', () => resolve(false));
  });
}

mkdirSync(OUT, { recursive: true });
let encoded = 0;
let failed = 0;
if (ENCODE && hasLibopus()) {
  const todo = [...wanted].filter((p) => {
    const dst = webmOf(p);
    return !existsSync(dst) || statSync(dst).mtimeMs < statSync(join(AUDIO, p)).mtimeMs;
  });
  console.log(`transcoding ${todo.length} of ${wanted.size} files with ${JOBS} jobs`);
  let next = 0;
  await Promise.all(
    Array.from({ length: JOBS }, async () => {
      while (next < todo.length) {
        const path = todo[next++]!;
        if (await encode(path)) encoded++;
        else failed++;
        if ((encoded + failed) % 200 === 0) console.log(`  ${encoded + failed}/${todo.length}`);
      }
    }),
  );
} else if (ENCODE) {
  console.warn('ffmpeg with libopus not found: skipping transcode (runtime falls back to WAV)');
}

// --- Manifest ---------------------------------------------------------------------------------

/** folder → lowercase file name → [path relative to data/audio, compressed path relative to build/audio or ''] */
const manifest: Record<string, Record<string, [string, string]>> = {};
let compressedBytes = 0;
let sourceBytes = 0;
for (const [folder, index] of Object.entries(folders)) {
  const out: Record<string, [string, string]> = {};
  for (const [name, path] of index) {
    const webm = webmOf(path);
    const compressed = path.endsWith('.wav') && existsSync(webm);
    if (compressed) {
      compressedBytes += statSync(webm).size;
      sourceBytes += statSync(join(AUDIO, path)).size;
    }
    out[name] = [path, compressed ? relative(OUT, webm) : ''];
  }
  manifest[folder] = out;
}
writeFileSync(join(OUT, 'audio-rules.json'), JSON.stringify(audioRules));
writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({ codec: 'audio/webm; codecs="opus"', folders: manifest }));

const mb = (n: number): string => `${(n / 1048576).toFixed(1)} MB`;
console.log(
  `audio-rules: ${AUDIO_TYPES.map((t) => `${t} ${Object.keys(audioRules[t] ?? {}).length}`).join(', ')}\n` +
    `wanted ${wanted.size} files; encoded ${encoded}, failed ${failed}; compressed set ${mb(sourceBytes)} → ${mb(compressedBytes)}`,
);
