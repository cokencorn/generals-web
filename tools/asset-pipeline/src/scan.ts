/**
 * MVP port-scope scan.
 *
 * Starting from the three playable vanilla factions, follows every name reference through
 * the INI data to find the full set of definitions the MVP needs, then lists the engine
 * module classes those objects use together with the size of their C++ implementation.
 *
 * Writes:
 *   build/mvp-rules.json   – the reachable definitions (the game data Node will serve)
 *   build/port-scope.json  – module classes, usage counts, C++ source files and line counts
 *
 * Usage: node tools/asset-pipeline/src/scan.ts
 * Env: GW_ASSETS (default ~/Documents/generals-assets), GW_MAPS (comma-separated map slugs whose
 *      objects seed the walk; default every map in build/maps)
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, basename, relative } from 'node:path';
import { homedir } from 'node:os';
import { loadRules, modulesOf, values, type Definition } from './rules.ts';
import type { IniEntry } from './ini.ts';

const ASSETS = process.env.GW_ASSETS ?? join(homedir(), 'Documents/generals-assets');
const SOURCE = join(homedir(), 'Documents/CnC_Generals_Zero_Hour-main/GeneralsMD/Code');
const BUILD = join(ASSETS, 'build');
const FACTIONS = ['FactionAmerica', 'FactionChina', 'FactionGLA'];
const MAPS = process.env.GW_MAPS?.split(',').map((m) => m.trim()).filter(Boolean);

/**
 * Definition types that are presentation-only. They are still collected (the client needs
 * them) but they do not pull further logic in, and they are reported separately.
 */
const PRESENTATION_TYPES = new Set([
  'AudioEvent', 'DialogEvent', 'MusicTrack', 'MappedImage', 'ParticleSystem', 'FXList', 'EvaEvent',
]);

/**
 * Types the walk never enters: other player templates (the Generals sub-factions),
 * single-player content, and engine singletons that list every faction.
 */
const NEVER_FOLLOW = new Set(['PlayerTemplate', 'Campaign', 'ChallengeGenerals', 'Credits', 'Video']);

const registry = loadRules(join(ASSETS, 'vfs/data/ini'));

/** Name → definitions (a name can exist under several types, e.g. a Weapon and an Object). */
const byName = new Map<string, Definition[]>();
for (const defs of registry.values()) {
  for (const def of defs.values()) {
    byName.set(def.name, [...(byName.get(def.name) ?? []), def]);
  }
}

/** Objects placed on baked maps (supply docks, props, civilian buildings) are seeds too. */
function mapObjectSeeds(): Definition[] {
  const mapsDir = join(BUILD, 'maps');
  if (!existsSync(mapsDir)) {
    return [];
  }
  const names = new Set<string>();
  for (const slug of MAPS ?? readdirSync(mapsDir)) {
    const mapJson = join(mapsDir, slug, 'map.json');
    if (existsSync(mapJson)) {
      for (const o of (JSON.parse(readFileSync(mapJson, 'utf8')) as { objects: Array<{ name: string }> }).objects) {
        names.add(o.name);
      }
    }
  }
  return [...names].map((n) => registry.get('Object')?.get(n)).filter((d): d is Definition => d !== undefined);
}

const reached = new Set<Definition>();
const queue: Definition[] = [
  // Every roads.ini Road, first and in INI order: W3DRoadBuffer loads them all and derives the
  // road ids and draw order from that order (TerrainRoadCollection::newRoad).
  ...(registry.get('Road')?.values() ?? []),
  ...FACTIONS.map((name) => registry.get('PlayerTemplate')?.get(name)),
  ...mapObjectSeeds(),
  registry.get('GameData')?.get(''),
  registry.get('InGameUI')?.get(''),
  ...(registry.get('MultiplayerStartingMoneyChoice')?.values() ?? []),
].filter((d): d is Definition => d !== undefined);
while (queue.length > 0) {
  const def = queue.shift()!;
  if (reached.has(def)) {
    continue;
  }
  reached.add(def);
  for (const value of values(def.entry)) {
    // Tokens like 'PSys:SmokeColumn' or 'FXList:FX_Foo' carry references after the colon.
    for (const token of value.split(/[\s,:]+/)) {
      if (token === '') {
        continue;
      }
      for (const target of byName.get(token) ?? []) {
        if (!reached.has(target) && !NEVER_FOLLOW.has(target.type)) {
          queue.push(target);
        }
      }
    }
  }
}

// --- Summaries --------------------------------------------------------------------------

const countsByType = new Map<string, number>();
for (const def of reached) {
  countsByType.set(def.type, (countsByType.get(def.type) ?? 0) + 1);
}

const objects = [...reached].filter((d) => d.type === 'Object');
const objectsBySide = new Map<string, string[]>();
for (const obj of objects) {
  const side = sideOf(obj.entry) ?? '(none)';
  objectsBySide.set(side, [...(objectsBySide.get(side) ?? []), obj.name]);
}

/** Module class → names of objects that use it. */
const moduleUsage = new Map<string, { slot: string; objects: Set<string> }>();
for (const obj of objects) {
  for (const module of modulesOf(obj.entry)) {
    const usage = moduleUsage.get(module.moduleClass) ?? { slot: module.slot, objects: new Set<string>() };
    usage.objects.add(obj.name);
    moduleUsage.set(module.moduleClass, usage);
  }
}

const sourceIndex = indexCppSources(SOURCE);
const modules = [...moduleUsage]
  .map(([moduleClass, usage]) => {
    const files = sourceIndex.get(moduleClass.toLowerCase()) ?? [];
    return {
      moduleClass,
      slot: usage.slot,
      objectCount: usage.objects.size,
      cppFiles: files.map((f) => f.path),
      cppLines: files.reduce((sum, f) => sum + f.lines, 0),
    };
  })
  .sort((a, b) => b.objectCount - a.objectCount);

mkdirSync(BUILD, { recursive: true });
writeFileSync(
  join(BUILD, 'mvp-rules.json'),
  JSON.stringify(
    Object.fromEntries(
      [...countsByType.keys()].sort().map((type) => [
        type,
        Object.fromEntries(
          [...reached].filter((d) => d.type === type).map((d) => [d.name, toJson(d.entry)]),
        ),
      ]),
    ),
  ),
);
writeFileSync(
  join(BUILD, 'port-scope.json'),
  JSON.stringify({ countsByType: Object.fromEntries(countsByType), objectsBySide: Object.fromEntries(objectsBySide), modules }, null, 2),
);

// --- Console report ---------------------------------------------------------------------

console.log('Reachable definitions by type:');
for (const [type, count] of [...countsByType].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${type.padEnd(22)} ${String(count).padStart(5)}${PRESENTATION_TYPES.has(type) ? '  (presentation)' : ''}`);
}
console.log('\nObjects by side:');
for (const [side, names] of [...objectsBySide].sort((a, b) => b[1].length - a[1].length)) {
  console.log(`  ${side.padEnd(22)} ${String(names.length).padStart(5)}`);
}
const unmatched = modules.filter((m) => m.cppLines === 0).map((m) => m.moduleClass);
const totalLines = modules.reduce((sum, m) => sum + m.cppLines, 0);
console.log(`\n${modules.length} module classes used, ${totalLines.toLocaleString()} C++ lines in their own files`);
console.log(`Modules without a same-named .cpp (${unmatched.length}): ${unmatched.join(', ')}`);
console.log(`\nTop modules by object count:`);
for (const m of modules.slice(0, 40)) {
  console.log(`  ${m.moduleClass.padEnd(34)} ${m.slot.padEnd(13)} ${String(m.objectCount).padStart(4)} objs ${String(m.cppLines).padStart(6)} lines`);
}

// --- Helpers ----------------------------------------------------------------------------

/** Reads an object's `Side`. */
function sideOf(entry: IniEntry): string | undefined {
  return entry.children?.findLast((c) => c.key.toLowerCase() === 'side' && !c.children)?.value;
}

/** Serialises an entry tree to compact JSON: fields as [key, value], blocks as [key, value, children]. */
function toJson(entry: IniEntry): unknown {
  return (entry.children ?? []).map((c) => (c.children ? [c.key, c.value, toJson(c)] : [c.key, c.value]));
}

/**
 * Maps lowercase class name → implementing `.cpp` files with line counts. A class maps to the
 * `.cpp` that shares its header's name (e.g. `class AIUpdateInterface` lives in AIUpdate.h →
 * AIUpdate.cpp), falling back to a `.cpp` named after the class itself.
 */
function indexCppSources(root: string): Map<string, Array<{ path: string; lines: number }>> {
  const cppByBase = new Map<string, Array<{ path: string; lines: number }>>();
  const headers: string[] = [];
  for (const f of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!f.isFile() || f.parentPath.includes('/Tools/')) {
      continue;
    }
    const full = join(f.parentPath, f.name);
    if (/\.cpp$/i.test(f.name)) {
      const key = basename(f.name, '.cpp').toLowerCase();
      const lines = readFileSync(full, 'latin1').split('\n').length;
      cppByBase.set(key, [...(cppByBase.get(key) ?? []), { path: relative(root, full), lines }]);
    } else if (/\.h$/i.test(f.name)) {
      headers.push(full);
    }
  }

  const index = new Map(cppByBase);
  for (const header of headers) {
    const base = basename(header, '.h').toLowerCase();
    const files = cppByBase.get(base);
    if (!files) {
      continue;
    }
    for (const match of readFileSync(header, 'latin1').matchAll(/^\s*class\s+(\w+)\s*:/gm)) {
      const key = match[1]!.toLowerCase();
      if (!index.has(key)) {
        index.set(key, files);
      }
    }
  }
  return index;
}
