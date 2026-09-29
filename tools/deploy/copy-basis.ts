/**
 * Copies three's Basis Universal transcoder (basis_transcoder.js/.wasm) to packages/client/public/basis/
 * so KTX2Loader can load it from `/basis/` in Vite dev and in the production build (Vite copies
 * public/ into dist/). Keeps the transcoder in lockstep with the installed three version.
 *
 * Usage: node tools/deploy/copy-basis.ts
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = dirname(fileURLToPath(import.meta.resolve('three/examples/jsm/libs/basis/basis_transcoder.js')));
const target = join(import.meta.dirname, '../../packages/client/public/basis');
mkdirSync(target, { recursive: true });
for (const file of ['basis_transcoder.js', 'basis_transcoder.wasm']) {
  copyFileSync(join(source, file), join(target, file));
}
console.log(`basis transcoder → ${target}`);
