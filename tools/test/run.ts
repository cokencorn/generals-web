/**
 * `npm test`: runs every *.test.ts under packages/ and tools/ with node:test.
 *
 * Test files that read game data (they import tools/test/game-data.ts) are skipped, with a notice,
 * when no game data is available, so contributors without the game files still run the rest.
 * Extra arguments are passed to node --test (e.g. --test-name-pattern=guard).
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { GAME_DATA_ROOT } from './game-data.ts';

const ROOT = join(import.meta.dirname, '../..');

const files = ['packages', 'tools']
  .flatMap((dir) => readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true }))
  .filter((f) => f.isFile() && f.name.endsWith('.test.ts') && !f.parentPath.includes('node_modules'))
  .map((f) => relative(ROOT, join(f.parentPath, f.name)))
  .sort();

const needsData = (file: string): boolean => readFileSync(join(ROOT, file), 'utf8').includes('tools/test/game-data.ts');
const run = GAME_DATA_ROOT ? files : files.filter((f) => !needsData(f));

if (GAME_DATA_ROOT) {
  console.log(`game data: ${GAME_DATA_ROOT}`);
} else {
  const skipped = files.filter(needsData);
  console.log(
    `game data not found: skipping ${skipped.length} test files that need it (${skipped.map((f) => f.split('/').pop()).join(', ')}).\n` +
      'Clone the private generals-cdn repo into ./assets, or set GW_ASSETS, to run them.\n',
  );
}

const result = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...run], { cwd: ROOT, stdio: 'inherit' });
process.exit(result.status ?? 1);
