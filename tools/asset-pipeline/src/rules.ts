import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseIni, type IniEntry } from './ini.ts';

/** A named top-level INI definition (`Object AmericaTankCrusader`, `Weapon CrusaderTankGun`, ...). */
export interface Definition {
  type: string;
  name: string;
  entry: IniEntry;
}

/** All definitions by type, then by name. Later loads replace earlier ones, as INI_LOAD_OVERWRITE does. */
export type RuleRegistry = Map<string, Map<string, Definition>>;

/**
 * Loads every INI under `data/ini` in engine order: `default/` first, then the root files,
 * then `object/` (the engine loads object data from the directory after the global tables).
 */
export function loadRules(iniDir: string): RuleRegistry {
  const files = readdirSync(iniDir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && f.name.endsWith('.ini'))
    // GameDataDebug.ini is only loaded by debug/internal builds (GameEngine::init).
    .filter((f) => f.name.toLowerCase() !== 'gamedatadebug.ini')
    .map((f) => relative(iniDir, join(f.parentPath, f.name)))
    .sort((a, b) => loadRank(a) - loadRank(b) || a.localeCompare(b));

  const registry: RuleRegistry = new Map();
  for (const file of files) {
    for (const entry of parseIni(readFileSync(join(iniDir, file), 'latin1'), file)) {
      define(registry, entry);
    }
  }
  resolveReskins(registry);
  return registry;
}

/** Load order bucket for an INI path relative to `data/ini`. */
function loadRank(file: string): number {
  if (file.startsWith('default/')) {
    return 0;
  }
  return file.includes('/') ? 2 : 1;
}

/** Registers one top-level entry. `ObjectReskin New Base` is stored as an Object. */
function define(registry: RuleRegistry, entry: IniEntry): void {
  const type = entry.key === 'ObjectReskin' ? 'Object' : entry.key;
  const name = entry.value.split(/\s+/)[0] ?? '';
  let byName = registry.get(type);
  if (!byName) {
    byName = new Map();
    registry.set(type, byName);
  }
  const existing = byName.get(name);
  if (type === 'GameData' && existing) {
    // Default/GameData.ini then GameData.ini load into one singleton: fields merge, later win.
    existing.entry.children = [...(existing.entry.children ?? []), ...(entry.children ?? [])];
    return;
  }
  byName.set(name, { type, name, entry });
}

/**
 * Expands `ObjectReskin New Base` into a full object: the base's fields followed by the
 * reskin's own fields (later fields win when read), mirroring the engine's template copy.
 */
function resolveReskins(registry: RuleRegistry): void {
  const objects = registry.get('Object');
  if (!objects) {
    return;
  }
  for (const def of objects.values()) {
    if (def.entry.key !== 'ObjectReskin') {
      continue;
    }
    const baseName = def.entry.value.split(/\s+/)[1];
    const base = baseName ? objects.get(baseName) : undefined;
    if (!base) {
      throw new Error(`${def.entry.source}: reskin base ${baseName} not found`);
    }
    def.entry = {
      ...def.entry,
      children: [...(base.entry.children ?? []), ...(def.entry.children ?? [])],
    };
  }
}

/** Walks every value in an entry tree. */
export function* values(entry: IniEntry): Generator<string> {
  yield entry.value;
  for (const child of entry.children ?? []) {
    yield* values(child);
  }
}

/** Module blocks (`Behavior = X Tag`, `Draw = ...`, `Body = ...`, `ClientUpdate = ...`) of an object. */
export function modulesOf(object: IniEntry): Array<{ slot: string; moduleClass: string; tag: string }> {
  return (object.children ?? [])
    .filter((c) => c.children && /^(behavior|draw|body|clientupdate)$/i.test(c.key))
    .map((c) => {
      const [moduleClass = '', tag = ''] = c.value.split(/\s+/);
      return { slot: c.key, moduleClass, tag };
    });
}
