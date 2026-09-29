/**
 * Compresses the MVP's textures to KTX2 (Basis Universal):
 *   build/tex/<name>.ktx2     – ETC1S (opaque / cut-out colour maps) or UASTC+Zstd (smooth alpha,
 *                               house-colour masks, particle/FX sprites), full mip chain, sRGB
 *   build/tex/manifest.json   – { version, textures: { name: { file, hash, bytes, format, ... } } }
 *
 * The texture set is what the MVP client can request (see mvp-assets.ts). Rows are fed top row
 * first, matching how TextureCache uploads DDS/TGA (flipY off), so UVs need no change.
 * Unchanged sources are skipped on re-runs (size + mtime + settings version).
 *
 * Every output is transcoded back with three's basis_transcoder and compared with the source
 * (PSNR stored in the manifest); ETC1S results under ETC1S_MIN_PSNR are redone as UASTC.
 *
 * Usage: node tools/asset-pipeline/src/build-textures.ts [--force] [--jobs=N] [--only=name,...]
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { BUILD, VFS, collectMvpAssets } from './mvp-assets.ts';
import { dxtChainBytes, type DdsFormat } from './dds.ts';
import { SETTINGS_VERSION, blockChainBytes, type Ktx2Mode } from './ktx2.ts';
import type { TextureJob, TextureResult } from './texture-worker.ts';

const OUT = join(BUILD, 'tex');
const args = process.argv.slice(2);
const FORCE = args.includes('--force');
const JOBS = Number(args.find((a) => a.startsWith('--jobs='))?.slice(7) ?? Math.max(1, cpus().length - 1));
const ONLY = args.find((a) => a.startsWith('--only='))?.slice(7).toLowerCase().split(',');

export interface TextureManifestEntry {
  /** File name inside build/tex. */
  file: string;
  /** First 16 hex chars of the output's SHA-256. */
  hash: string;
  bytes: number;
  format: Ktx2Mode;
  width: number;
  height: number;
  alpha: boolean;
  /** VFS-relative source path and its format. */
  source: string;
  sourceFormat: string;
  sourceBytes: number;
  sourceMips: number;
  /** Cache key parts: source size/mtime + settings version. */
  sourceMtime: number;
  settings: number;
  /** Colour PSNR (dB) of the transcoded result against the decoded source; 99 = lossless. */
  psnr: number;
  /** Why this codec was chosen. */
  reason: string;
}

export interface TextureManifest {
  version: 1;
  textures: Record<string, TextureManifestEntry>;
}

const manifestPath = join(OUT, 'manifest.json');
const previous: TextureManifest = existsSync(manifestPath)
  ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as TextureManifest)
  : { version: 1, textures: {} };

const assets = collectMvpAssets();
mkdirSync(OUT, { recursive: true });

const entries: Record<string, TextureManifestEntry> = {};
const jobs: TextureJob[] = [];
for (const [base, rel] of [...assets.textures].sort()) {
  if (ONLY && !ONLY.includes(base)) {
    if (previous.textures[base]) {
      entries[base] = previous.textures[base];
    }
    continue;
  }
  const source = join(VFS, rel);
  const stat = statSync(source);
  const old = previous.textures[base];
  const output = join(OUT, `${base}.ktx2`);
  const upToDate =
    old && old.source === rel && old.sourceBytes === stat.size && old.sourceMtime === Math.floor(stat.mtimeMs) && old.settings === SETTINGS_VERSION && existsSync(output);
  if (upToDate && !FORCE) {
    entries[base] = old;
    continue;
  }
  jobs.push({ base, source, output, sprite: assets.spriteTextures.has(base) });
}

console.log(`${assets.textures.size} MVP textures (${assets.missingTextures.size} referenced but missing); encoding ${jobs.length} with ${JOBS} workers`);

const started = performance.now();
const results: TextureResult[] = [];
await new Promise<void>((resolve) => {
  if (jobs.length === 0) {
    resolve();
    return;
  }
  let next = 0;
  let done = 0;
  const workerUrl = new URL('./texture-worker.ts', import.meta.url);
  const workers = Array.from({ length: Math.min(JOBS, jobs.length) }, () => new Worker(workerUrl));
  const feed = (w: Worker): void => {
    if (next < jobs.length) {
      w.postMessage(jobs[next++]);
    } else {
      void w.terminate();
    }
  };
  for (const w of workers) {
    w.on('message', (r: TextureResult) => {
      results.push(r);
      done++;
      if (!r.ok) {
        console.warn(`  ${r.base}: ${r.error}`);
      }
      if (done % 100 === 0) {
        console.log(`  ${done}/${jobs.length} (${((performance.now() - started) / 1000).toFixed(0)} s)`);
      }
      if (done === jobs.length) {
        resolve();
      }
      feed(w);
    });
    w.on('error', (err) => {
      console.error('worker crashed:', err);
      process.exitCode = 1;
    });
    feed(w);
  }
});

for (const r of results) {
  if (!r.ok) {
    continue;
  }
  const rel = assets.textures.get(r.base)!;
  const stat = statSync(join(VFS, rel));
  const file = `${r.base}.ktx2`;
  const hash = createHash('sha256').update(readFileSync(join(OUT, file))).digest('hex').slice(0, 16);
  entries[r.base] = {
    file,
    hash,
    bytes: r.bytes!,
    format: r.mode!,
    width: r.width!,
    height: r.height!,
    alpha: r.hasAlpha!,
    source: rel,
    sourceFormat: r.sourceFormat!,
    sourceBytes: stat.size,
    sourceMips: r.sourceMips!,
    sourceMtime: Math.floor(stat.mtimeMs),
    settings: SETTINGS_VERSION,
    psnr: r.psnr !== undefined && Number.isFinite(r.psnr) ? Math.round(r.psnr * 100) / 100 : 99,
    reason: r.reason!,
  };
}

const sorted = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync(manifestPath, JSON.stringify({ version: 1, textures: sorted } satisfies TextureManifest));

// --- Report ---------------------------------------------------------------------------------

const mb = (n: number): string => `${(n / 1048576).toFixed(1)} MB`;
const all = Object.values(sorted);
let srcBytes = 0;
let ktxBytes = 0;
let gpuBefore = 0;
let gpuAfter = 0;
const byMode: Record<string, { count: number; bytes: number; src: number }> = {};
for (const e of all) {
  srcBytes += e.sourceBytes;
  ktxBytes += e.bytes;
  const m = (byMode[e.format] ??= { count: 0, bytes: 0, src: 0 });
  m.count++;
  m.bytes += e.bytes;
  m.src += e.sourceBytes;
  // Before: DDS uploads its stored DXT chain; TGA uploads RGBA8 + generated mips.
  gpuBefore += e.sourceFormat.startsWith('DXT')
    ? dxtChainBytes(e.width, e.height, e.sourceFormat as DdsFormat, e.sourceMips)
    : Math.round((e.width * e.height * 4 * 4) / 3);
  // After (see textures.ts): ETC1S → BC1/BC3 or ETC1/ETC2-EAC; UASTC → BC3 (desktop, BC7 off) or ASTC 4×4.
  gpuAfter += blockChainBytes(e.width, e.height, e.format === 'etc1s' && !e.alpha ? 8 : 16);
}
console.log(`\n${all.length} textures in manifest (${results.filter((r) => !r.ok).length} failed) in ${((performance.now() - started) / 1000).toFixed(1)} s`);
for (const [mode, m] of Object.entries(byMode)) {
  console.log(`  ${mode.padEnd(6)} ${String(m.count).padStart(5)} textures  ${mb(m.src)} → ${mb(m.bytes)}`);
}
console.log(`download: ${mb(srcBytes)} (DDS/TGA) → ${mb(ktxBytes)} (KTX2), ${((1 - ktxBytes / srcBytes) * 100).toFixed(0)}% smaller`);
console.log(`GPU memory (all MVP textures resident, full mip chains): ${mb(gpuBefore)} → ${mb(gpuAfter)}`);
for (const mode of ['etc1s', 'uastc'] as const) {
  const list = all.filter((e) => e.format === mode).map((e) => e.psnr).sort((a, b) => a - b);
  if (list.length > 0) {
    const mean = list.reduce((sum, v) => sum + v, 0) / list.length;
    console.log(`  PSNR ${mode}: mean ${mean.toFixed(1)} dB, p5 ${list[Math.floor(list.length * 0.05)]!.toFixed(1)} dB, min ${list[0]!.toFixed(1)} dB`);
  }
}
const reasons = new Map<string, number>();
for (const e of all) {
  const key = e.reason.startsWith('etc1s ') ? 'etc1s below threshold' : e.reason;
  reasons.set(key, (reasons.get(key) ?? 0) + 1);
}
console.log(`  codec reasons: ${[...reasons].map(([k, n]) => `${k} ${n}`).join(', ')}`);
const flips = results.filter((r) => r.ok && (r.alphaFlips ?? 0) > 0.001 && r.base.startsWith('zhca'));
console.log(`  house-colour masks with >0.1% alpha==255 flips: ${flips.length ? flips.map((r) => `${r.base} ${(r.alphaFlips! * 100).toFixed(2)}%`).join(', ') : 'none'}`);
