/** Prints INI definitions: node show.ts <Type> <Name> [<Type> <Name> ...] (reads the merged VFS rules). */
import { join } from 'node:path';
import { homedir } from 'node:os';
import { loadRules } from './rules.ts';
import type { IniEntry } from './ini.ts';

const rules = loadRules(join(homedir(), 'Documents/generals-assets/vfs/data/ini'));
const print = (e: IniEntry, depth: number): void => {
  for (const c of e.children ?? []) {
    if (process.env.NODRAW && depth === 1 && /^(Draw|ClientUpdate)$/i.test(c.key)) continue;
    console.log(`${"  ".repeat(depth)}${c.key}${c.value ? ` = ${c.value}` : ''}`);
    if (c.children) {
      print(c, depth + 1);
    }
  }
};
const args = process.argv.slice(2);
for (let i = 0; i + 1 < args.length; i += 2) {
  const def = rules.get(args[i]!)?.get(args[i + 1]!);
  console.log(`--- ${args[i]} ${args[i + 1]}${def ? '' : ' (missing)'}`);
  if (def) {
    print(def.entry, 1);
  }
}
