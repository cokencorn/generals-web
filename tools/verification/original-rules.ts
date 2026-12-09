import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadRules } from '../asset-pipeline/src/rules.ts';
import type { IniEntry } from '../asset-pipeline/src/ini.ts';

const iniDirectory = process.argv[2];
if (!iniDirectory) throw new Error('Usage: npm run verify:original -- /path/to/extracted/data/ini');
const original = loadRules(resolve(iniDirectory));
const shipped = JSON.parse(readFileSync(new URL('../../assets/build/mvp-rules.json', import.meta.url), 'utf8')) as Record<string, Record<string, unknown>>;
function nodes(entry: IniEntry): unknown[] {
  return (entry.children ?? []).map((child) => child.children ? [child.key, child.value, nodes(child)] : [child.key, child.value]);
}
const failures: string[] = [];
let checked = 0;
for (const [type, definitions] of Object.entries(shipped)) {
  for (const [name, data] of Object.entries(definitions)) {
    checked++;
    const definition = original.get(type)?.get(name);
    if (!definition) { failures.push(`Missing original: ${type} ${name}`); continue; }
    try { assert.deepEqual(data, nodes(definition.entry)); }
    catch { failures.push(`Different from original: ${type} ${name}`); }
  }
}
console.log(JSON.stringify({ checked, failures }, null, 2));
console.log('This verifies shipped rule inputs only; runtime behavior and dependency coverage require separate tests.');
if (failures.length) process.exitCode = 1;
