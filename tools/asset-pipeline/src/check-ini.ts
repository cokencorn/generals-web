/** Parses every INI in the VFS and reports files whose block structure does not balance. */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { homedir } from 'node:os';
import { parseIni, IniParseError } from './ini.ts';

const iniDir = process.argv[2] ?? join(homedir(), 'Documents/generals-assets/vfs/data/ini');
let ok = 0;
let failed = 0;
for (const f of readdirSync(iniDir, { recursive: true, withFileTypes: true })) {
  if (!f.isFile() || !f.name.endsWith('.ini')) {
    continue;
  }
  const path = join(f.parentPath, f.name);
  try {
    parseIni(readFileSync(path, 'latin1'), relative(iniDir, path));
    ok++;
  } catch (error) {
    if (!(error instanceof IniParseError)) {
      throw error;
    }
    failed++;
    console.log(error.message.slice(0, 400));
  }
}
console.log(`\n${ok} ok, ${failed} failed`);
