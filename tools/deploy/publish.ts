/**
 * Builds a content-addressed CDN asset set for the MVP and (optionally) uploads it to S3.
 *
 *   <out>/<hash>.<ext>          – every file the MVP client can request under /vfs/* and /build/*
 *   <out>/asset-manifest.json   – { version, generated, files: { "vfs/art/w3d/x.w3d": "<hash>.w3d", ... } }
 *
 * The client (packages/client/src/data.ts) maps logical paths through asset-manifest.json when
 * the server's /config.json names an asset base (GW_ASSET_BASE). Hashed files never change, so
 * they are cached for a year as immutable; only the manifest is `no-cache`.
 *
 * Compressible types (json, bin, w3d) are stored brotli-compressed and served with
 * `Content-Encoding: br` (every browser that runs WebGL2 accepts br over HTTPS). KTX2, WebM, PNG
 * and MP3 are already compressed and stored as-is.
 *
 * Needed subset (not the 2 GB VFS): pipeline output (rules, maps, UI, audio webm + rules, KTX2
 * textures), W3D files reachable from the MVP rules (mvp-assets.ts), DDS/TGA only for textures
 * without a KTX2 build, and the in-game music tracks (audio/music.ts playlists).
 *
 * Usage:
 *   node tools/deploy/publish.ts [--out DIR] [--no-music] [--legacy-textures]            (dry run)
 *   node tools/deploy/publish.ts --upload --bucket NAME --region REGION [--prefix P/]      (uploads)
 *   node tools/deploy/publish.ts --plain --out DIR                                         (plain copy)
 * --plain copies the same files to DIR/<logical path> instead (a GW_ASSETS folder the Node server
 * serves as-is, e.g. the repo's assets/).
 * GW_MAPS (comma-separated map slugs) limits build/maps to those maps; run scan.ts with the same value.
 * Credentials for --upload come from the default AWS provider chain (env, profile, SSO).
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, extname, join, relative } from 'node:path';
import { brotliCompressSync, constants as zlib } from 'node:zlib';
import { ASSETS, BUILD, VFS, collectMvpAssets } from '../asset-pipeline/src/mvp-assets.ts';

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const OUT = option('--out') ?? join(ASSETS, 'dist-cdn');
const UPLOAD = args.includes('--upload');
const BUCKET = option('--bucket');
const REGION = option('--region');
const PREFIX = (option('--prefix') ?? '').replace(/^\/+/, '');
const MUSIC = !args.includes('--no-music');
const LEGACY_TEXTURES = args.includes('--legacy-textures');
const PLAIN = args.includes('--plain');

const CONTENT_TYPES: Record<string, string> = {
  '.json': 'application/json',
  '.bin': 'application/octet-stream',
  '.w3d': 'application/octet-stream',
  '.ktx2': 'image/ktx2',
  '.webm': 'audio/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.png': 'image/png',
  '.dds': 'image/vnd-ms.dds',
  '.tga': 'image/x-tga',
};
const BROTLI = new Set(['.json', '.bin', '.w3d', '.wav', '.dds', '.tga']);
/** Only keep the brotli copy when it saves at least this much. */
const BROTLI_MIN_SAVING = 0.1;
const IMMUTABLE = 'public, max-age=31536000, immutable';
const MAPS = process.env.GW_MAPS?.split(',').map((m) => m.trim()).filter(Boolean);

// --- Collect logical paths ------------------------------------------------------------------

/** Logical path (no leading slash, lowercase) → absolute source file. */
const sources = new Map<string, string>();
const category = new Map<string, string>();
const add = (logical: string, file: string, cat: string): void => {
  if (existsSync(file) && statSync(file).isFile()) {
    sources.set(logical.toLowerCase(), file);
    category.set(logical.toLowerCase(), cat);
  } else {
    console.warn(`  skipped missing ${logical}`);
  }
};
const addTree = (dir: string, cat: string, filter: (name: string) => boolean = () => true): void => {
  if (!existsSync(dir)) {
    return;
  }
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = join(f.parentPath, f.name);
    if (f.isFile() && filter(f.name)) {
      add(relative(ASSETS, full).split('\\').join('/'), full, cat);
    }
  }
};

const mvp = collectMvpAssets();

add('build/mvp-rules.json', join(BUILD, 'mvp-rules.json'), 'rules');
add('build/bones.json', join(BUILD, 'bones.json'), 'rules');
for (const slug of MAPS ?? ['']) {
  addTree(join(BUILD, 'maps', slug), 'maps');
}
addTree(join(BUILD, 'ui'), 'ui');
addTree(join(BUILD, 'audio'), 'audio', (n) => n.endsWith('.json') || n.endsWith('.webm'));
// build/tex may hold textures from a wider rules set; ship only the ones these rules reach.
addTree(join(BUILD, 'tex'), 'textures', (n) => n === 'manifest.json' || (n.endsWith('.ktx2') && mvp.textures.has(n.slice(0, -5))));

for (const path of mvp.w3d) {
  add(`vfs/${path}`, join(VFS, path), 'models');
}
const ktx2Manifest = join(BUILD, 'tex/manifest.json');
const ktx2Names = new Set(existsSync(ktx2Manifest) ? Object.keys((JSON.parse(readFileSync(ktx2Manifest, 'utf8')) as { textures: object }).textures) : []);
for (const [base, path] of mvp.textures) {
  if (LEGACY_TEXTURES || !ktx2Names.has(base)) {
    add(`vfs/${path}`, join(VFS, path), 'legacy textures');
  }
}

if (MUSIC) {
  type Node = [string, string] | [string, string, Node[]];
  const rules = JSON.parse(readFileSync(join(BUILD, 'audio/audio-rules.json'), 'utf8')) as Record<string, Record<string, Node[]>>;
  const audioManifest = JSON.parse(readFileSync(join(BUILD, 'audio/manifest.json'), 'utf8')) as {
    folders: Record<string, Record<string, [string, string]>>;
  };
  // Only the side playlists audio/music.ts plays (Game_<SIDE>_NN).
  for (const [name, track] of Object.entries(rules.MusicTrack ?? {})) {
    if (!/^Game_(USA|CHI|GLA)_\d+$/i.test(name)) {
      continue;
    }
    const file = track.findLast((n) => n[0].toLowerCase() === 'filename')?.[1]?.toLowerCase();
    const path = file ? audioManifest.folders.tracks?.[file]?.[0] : undefined;
    if (path) {
      add(`vfs/data/audio/${path}`, join(VFS, 'data/audio', path), 'music');
    }
  }
}

// --- Plain copy -----------------------------------------------------------------------------

if (PLAIN) {
  if (!option('--out')) {
    console.error('--plain needs --out DIR');
    process.exit(1);
  }
  let total = 0;
  for (const [logical, file] of sources) {
    const target = join(OUT, logical);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(file, target);
    total += statSync(file).size;
  }
  console.log(`\n${sources.size} files copied to ${OUT} (${(total / 1048576).toFixed(1)} MB)`);
  process.exit(0);
}

// --- Write content-addressed files ------------------------------------------------------------

interface Stored {
  key: string;
  bytes: number;
  rawBytes: number;
  contentType: string;
  encoding: 'br' | undefined;
}

mkdirSync(OUT, { recursive: true });
const files: Record<string, string> = {};
const stored = new Map<string, Stored>();
const totals = new Map<string, { count: number; raw: number; stored: number }>();
const started = performance.now();
for (const [logical, file] of [...sources].sort(([a], [b]) => a.localeCompare(b))) {
  const ext = extname(logical);
  const data = readFileSync(file);
  const hash = createHash('sha256').update(data).digest('hex').slice(0, 20);
  const key = `${hash}${ext}`;
  files[logical] = key;
  let entry = stored.get(key);
  if (!entry) {
    const target = join(OUT, key);
    let encoding: 'br' | undefined;
    let bytes = data.length;
    const metaPath = `${target}.meta.json`;
    if (existsSync(target) && existsSync(metaPath)) {
      // Content-addressed: an existing file with this hash is already correct.
      ({ encoding, bytes } = JSON.parse(readFileSync(metaPath, 'utf8')) as { encoding: 'br' | undefined; bytes: number });
    } else {
      let body: Buffer = data;
      if (BROTLI.has(ext) && data.length > 1024) {
        // Quality 11 is ~10× slower than 9 for ~3% less; spend it on small files only.
        const quality = data.length > 1048576 ? 9 : 11;
        const br = brotliCompressSync(data, { params: { [zlib.BROTLI_PARAM_QUALITY]: quality, [zlib.BROTLI_PARAM_SIZE_HINT]: data.length } });
        if (br.length < data.length * (1 - BROTLI_MIN_SAVING)) {
          body = br;
          encoding = 'br';
        }
      }
      bytes = body.length;
      writeFileSync(target, body);
      writeFileSync(metaPath, JSON.stringify({ encoding, bytes }));
    }
    entry = { key, bytes, rawBytes: data.length, contentType: CONTENT_TYPES[ext] ?? 'application/octet-stream', encoding };
    stored.set(key, entry);
  }
  const cat = category.get(logical)!;
  const t = totals.get(cat) ?? { count: 0, raw: 0, stored: 0 };
  t.count++;
  t.raw += entry.rawBytes;
  t.stored += entry.bytes;
  totals.set(cat, t);
}

const manifest = { version: 1, generated: new Date().toISOString(), files };
const manifestBody = brotliCompressSync(JSON.stringify(manifest));
writeFileSync(join(OUT, 'asset-manifest.json'), manifestBody);

const mb = (n: number): string => `${(n / 1048576).toFixed(1)} MB`;
console.log(`\n${sources.size} logical files → ${stored.size} unique objects in ${OUT} (${((performance.now() - started) / 1000).toFixed(1)} s)`);
for (const [cat, t] of [...totals].sort((a, b) => b[1].stored - a[1].stored)) {
  console.log(`  ${cat.padEnd(16)} ${String(t.count).padStart(6)} files  ${mb(t.raw).padStart(9)} raw → ${mb(t.stored).padStart(9)} stored`);
}
const storedTotal = [...stored.values()].reduce((s, e) => s + e.bytes, 0);
const rawTotal = [...stored.values()].reduce((s, e) => s + e.rawBytes, 0);
console.log(`  total: ${mb(rawTotal)} raw → ${mb(storedTotal)} stored/downloaded; asset-manifest.json ${(manifestBody.length / 1024).toFixed(0)} KB (br)`);

// --- Upload ---------------------------------------------------------------------------------

const objects = [...stored.values()];
if (!UPLOAD) {
  console.log(`\nDry run. Would upload to s3://<bucket>/${PREFIX}:`);
  for (const e of objects.slice(0, 5)) {
    console.log(`  PUT ${PREFIX}${e.key}  ${e.contentType}${e.encoding ? ' br' : ''}  Cache-Control: ${IMMUTABLE}`);
  }
  console.log(`  ... ${objects.length} hashed objects (skipping keys that already exist), then`);
  console.log(`  PUT ${PREFIX}asset-manifest.json  application/json br  Cache-Control: no-cache  (last)`);
  console.log('Run with --upload --bucket NAME --region REGION [--prefix P/] to upload.');
} else {
  if (!BUCKET || !REGION) {
    console.error('--upload needs --bucket and --region');
    process.exit(1);
  }
  const { S3Client, ListObjectsV2Command, PutObjectCommand } = await import('@aws-sdk/client-s3');
  const s3 = new S3Client({ region: REGION });
  const existing = new Set<string>();
  let token: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: PREFIX, ContinuationToken: token }));
    for (const o of page.Contents ?? []) {
      if (o.Key) {
        existing.add(o.Key);
      }
    }
    token = page.NextContinuationToken;
  } while (token);
  const todo = objects.filter((e) => !existing.has(`${PREFIX}${e.key}`));
  console.log(`\nuploading ${todo.length} new objects (${objects.length - todo.length} already in s3://${BUCKET}/${PREFIX})`);
  let next = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (next < todo.length) {
        const e = todo[next++]!;
        await s3.send(
          new PutObjectCommand({
            Bucket: BUCKET,
            Key: `${PREFIX}${e.key}`,
            Body: readFileSync(join(OUT, e.key)),
            ContentType: e.contentType,
            CacheControl: IMMUTABLE,
            ...(e.encoding ? { ContentEncoding: e.encoding } : {}),
          }),
        );
        if (++done % 200 === 0) {
          console.log(`  ${done}/${todo.length}`);
        }
      }
    }),
  );
  // The manifest goes last so no client ever sees entries whose objects are not there yet.
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: `${PREFIX}asset-manifest.json`,
      Body: manifestBody,
      ContentType: 'application/json',
      ContentEncoding: 'br',
      CacheControl: 'no-cache',
    }),
  );
  console.log(`uploaded ${todo.length} objects + asset-manifest.json to s3://${BUCKET}/${PREFIX}`);
}
