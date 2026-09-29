/**
 * Builds the merged virtual file system the engine would see and writes it to disk.
 *
 * Precedence mirrors Win32BIGFileSystem::init(): Zero Hour archives load first, then
 * the original Generals archives, and the first archive that provides a path wins
 * (loadIntoDirectoryTree with overwrite = FALSE).
 *
 * Usage: node tools/asset-pipeline/src/extract.ts [rawDir] [outDir]
 */
import { readdirSync, mkdirSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { readBigIndex, readBigEntry, type BigEntry } from './big.ts';

const rawDir = process.argv[2] ?? join(homedir(), 'Documents/generals-assets/raw');
const outDir = process.argv[3] ?? join(homedir(), 'Documents/generals-assets/vfs');

/** Loose installer files the MSI placed outside archives; CAB extraction flattened their folders. */
const LOOSE_FILES: Array<{ pattern: RegExp; target: string }> = [
  { pattern: /\.ani$/i, target: 'data/cursors' },
  { pattern: /^caust\d+\.tga$/i, target: 'data/waterplane' },
];

/** Single-player / non-MVP archives we never want in the VFS. */
const SKIPPED_ARCHIVES = /^(gensec|gensecZH)\.big$/i;

/**
 * Lists archives of one install in load order. MSI duplicates arrive as `name.big1`;
 * those are used only when the plain `.big` is missing.
 */
function archivesOf(installDir: string): string[] {
  const files = readdirSync(installDir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => join(f.parentPath, f.name));
  const byName = new Map<string, string>();
  for (const file of files.sort()) {
    const archiveName = /^(.*\.big)\d*$/i.exec(basename(file))?.[1];
    if (!archiveName || SKIPPED_ARCHIVES.test(archiveName)) {
      continue;
    }
    const key = archiveName.toLowerCase();
    const isExact = basename(file).toLowerCase() === key;
    if (!byName.has(key) || isExact) {
      byName.set(key, file);
    }
  }
  return [...byName.values()].sort((a, b) => basename(a).localeCompare(basename(b), 'en', { sensitivity: 'base' }));
}

const vfs = new Map<string, BigEntry>();
const archiveOrder = [...archivesOf(join(rawDir, 'zh')), ...archivesOf(join(rawDir, 'generals'))];
for (const archive of archiveOrder) {
  let added = 0;
  for (const entry of readBigIndex(archive)) {
    if (!vfs.has(entry.path)) {
      vfs.set(entry.path, entry);
      added++;
    }
  }
  console.log(`${basename(archive).padEnd(24)} +${added} files`);
}

let bytes = 0;
for (const [path, entry] of vfs) {
  const target = join(outDir, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, readBigEntry(entry));
  bytes += entry.size;
}

for (const install of ['zh', 'generals']) {
  for (const disc of readdirSync(join(rawDir, install))) {
    const discDir = join(rawDir, install, disc);
    for (const name of readdirSync(discDir)) {
      const rule = LOOSE_FILES.find((r) => r.pattern.test(name));
      const target = rule && join(outDir, rule.target, name.toLowerCase());
      if (target && !existsSync(target)) {
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(join(discDir, name), target);
      }
    }
  }
}

writeFileSync(
  join(outDir, 'vfs-index.json'),
  JSON.stringify(Object.fromEntries([...vfs].map(([p, e]) => [p, { size: e.size, archive: basename(e.archive) }])), null, 0),
);
console.log(`\n${vfs.size} files, ${(bytes / 1e9).toFixed(2)} GB → ${outDir}`);
