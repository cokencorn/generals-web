/**
 * Writes build/maps/index.json: every built map (a folder with map.json and tiles.bin) and its number
 * of player start waypoints. A game server whose assets live on a CDN or another host
 * (GW_ASSET_BASE) reads it to fill its lobby, since it cannot list that folder.
 *
 * build-map.ts calls this after each map; run it directly to index maps built before it existed.
 *
 * Usage: node tools/asset-pipeline/src/build-map-index.ts
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export interface MapIndex {
  maps: Array<{ slug: string; starts: number }>;
}

/** Index of the built maps in mapsDir, or only of `slugs` when given. */
export function buildMapIndex(mapsDir: string, slugs?: readonly string[]): MapIndex {
  const index: MapIndex = { maps: [] };
  for (const slug of slugs ?? (existsSync(mapsDir) ? readdirSync(mapsDir).sort() : [])) {
    const file = join(mapsDir, slug, 'map.json');
    if (!existsSync(file) || !existsSync(join(mapsDir, slug, 'tiles.bin'))) continue;
    try {
      const json = JSON.parse(readFileSync(file, 'utf8')) as { objects?: Array<{ props?: { waypointName?: unknown } }> };
      const starts = new Set((json.objects ?? []).map((o) => /^Player_(\d+)_Start$/.exec(String(o.props?.waypointName ?? ''))?.[1]).filter(Boolean));
      index.maps.push({ slug, starts: starts.size });
    } catch {
      console.warn(`skipped unreadable ${file}`);
    }
  }
  return index;
}

export function writeMapIndex(mapsDir: string): MapIndex {
  const index = buildMapIndex(mapsDir);
  writeFileSync(join(mapsDir, 'index.json'), JSON.stringify(index, null, 2));
  return index;
}

if (import.meta.main) {
  const mapsDir = join(process.env.GW_ASSETS ?? join(homedir(), 'Documents/generals-assets'), 'build/maps');
  const index = writeMapIndex(mapsDir);
  console.log(`${index.maps.length} maps → ${join(mapsDir, 'index.json')}`);
}
