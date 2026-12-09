/**
 * Locates the game data tests read (rules, maps, models). Game data is EA's and never enters this
 * repository; tests look for it, in order:
 *   1. GW_ASSETS
 *   2. <repo>/assets            (git-ignored; e.g. a clone of the private generals-cdn repo)
 *   3. ~/Documents/generals-assets (the asset pipeline's default output)
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const REPO_ASSETS = join(import.meta.dirname, '../../assets');
const CANDIDATES = [process.env.GW_ASSETS, REPO_ASSETS, join(homedir(), 'Documents/generals-assets')].filter((d): d is string => !!d);

/** The first candidate folder holding pipeline output, or undefined. */
export const GAME_DATA_ROOT = CANDIDATES.find((d) => existsSync(join(d, 'build/mvp-rules.json')));

/** Absolute path of a game data file, e.g. gameData('build/mvp-rules.json'). */
export function gameData(path: string): string {
  if (!GAME_DATA_ROOT) {
    throw new Error(
      `Game data not found (looked in ${CANDIDATES.join(', ')}). Clone the private generals-cdn repo into ./assets, ` +
        'or set GW_ASSETS to a generals-assets folder built with `npm run assets`.',
    );
  }
  return join(GAME_DATA_ROOT, path);
}
