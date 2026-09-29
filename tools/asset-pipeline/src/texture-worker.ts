/**
 * build-textures worker: decodes one DDS/TGA, picks ETC1S or UASTC, encodes KTX2, then transcodes
 * it back to RGBA to check quality (ETC1S below ETC1S_MIN_PSNR is redone as UASTC). One Basis
 * encoder (single-threaded WASM) per worker.
 */
import { parentPort } from 'node:worker_threads';
import { readFileSync, writeFileSync } from 'node:fs';
import { encodeToKTX2 } from 'ktx2-encoder';
import { decodeDds, type DdsFormat } from './dds.ts';
import { decodeTga } from './tga.ts';
import {
  COMMON_OPTIONS,
  ETC1S_MIN_PSNR,
  ETC1S_OPTIONS,
  UASTC_EXACT_OPTIONS,
  UASTC_OPTIONS,
  alphaFlipRate,
  psnrRgb,
  transcodeToRgba,
  type Ktx2Mode,
} from './ktx2.ts';

export interface TextureJob {
  base: string;
  /** Absolute source path (.dds or .tga). */
  source: string;
  /** Absolute output path (.ktx2). */
  output: string;
  /** Referenced directly as a sprite/FX texture (not only from W3D meshes). */
  sprite: boolean;
}

export interface TextureResult {
  base: string;
  ok: boolean;
  error?: string;
  mode?: Ktx2Mode;
  width?: number;
  height?: number;
  /** 'DXT1' | 'DXT3' | 'DXT5' | 'TGA24' | 'TGA32' */
  sourceFormat?: DdsFormat | 'TGA24' | 'TGA32';
  sourceMips?: number;
  hasAlpha?: boolean;
  bytes?: number;
  psnr?: number;
  alphaFlips?: number;
  reason?: string;
}

// The Basis WASM prints progress to stdout via console.log; keep the parent's log readable.
console.log = (): void => {};

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
  format: TextureResult['sourceFormat'];
  mips: number;
}

function decode(source: string): Decoded {
  const bytes = readFileSync(source);
  if (source.endsWith('.dds')) {
    const dds = decodeDds(bytes);
    return { width: dds.width, height: dds.height, rgba: dds.rgba, format: dds.format, mips: dds.mipCount };
  }
  const tga = decodeTga(bytes);
  // TextureCache uploads TGAs top row first (TGALoader honours the origin bit) with flipY off.
  let rgba = tga.rgba;
  if (!tga.topOrigin) {
    rgba = new Uint8Array(tga.rgba.length);
    const row = tga.width * 4;
    for (let y = 0; y < tga.height; y++) {
      rgba.set(tga.rgba.subarray((tga.height - 1 - y) * row, (tga.height - y) * row), y * row);
    }
  }
  const has32 = bytes[16] === 32;
  return { width: tga.width, height: tga.height, rgba, format: has32 ? 'TGA32' : 'TGA24', mips: 1 };
}

/** Picks the codec: UASTC where alpha is smooth or must be exact, ETC1S for everything else. */
function chooseMode(job: TextureJob, rgba: Uint8Array): { mode: Ktx2Mode; hasAlpha: boolean; reason: string } {
  let translucent = 0;
  let partial = 0;
  for (let i = 3; i < rgba.length; i += 4) {
    const a = rgba[i]!;
    if (a < 255) {
      translucent++;
      if (a > 0) {
        partial++;
      }
    }
  }
  const texels = rgba.length / 4;
  const hasAlpha = translucent > 0;
  if (hasAlpha && job.base.startsWith('zhca')) {
    return { mode: 'uastc', hasAlpha, reason: 'house-colour mask' };
  }
  // Blended sprites (particles, track marks, scorch) show ETC1S alpha blocking up close. Opaque
  // ones (additive glows, water) stay ETC1S: UASTC would outweigh the 4 bpp DXT1 source.
  if (job.sprite && hasAlpha) {
    return { mode: 'uastc', hasAlpha, reason: 'blended sprite' };
  }
  if (partial / texels > 0.005) {
    return { mode: 'uastc', hasAlpha, reason: 'smooth alpha' };
  }
  return { mode: 'etc1s', hasAlpha, reason: hasAlpha ? 'cut-out alpha' : 'opaque' };
}

async function encode(img: Decoded, mode: Ktx2Mode, exact: boolean): Promise<Uint8Array> {
  const codec = mode === 'etc1s' ? ETC1S_OPTIONS : exact ? UASTC_EXACT_OPTIONS : UASTC_OPTIONS;
  return encodeToKTX2(new Uint8Array(0), {
    ...COMMON_OPTIONS,
    ...codec,
    imageDecoder: async () => ({ width: img.width, height: img.height, data: img.rgba }),
  });
}

async function run(job: TextureJob): Promise<TextureResult> {
  const img = decode(job.source);
  let { mode, hasAlpha, reason } = chooseMode(job, img.rgba);
  const houseColour = job.base.startsWith('zhca') && hasAlpha;
  if (houseColour) {
    // ZHCA alpha is only a mask (texels with a < 255 take the team hue; the material then forces
    // alpha to 1). Near-255 values from DXT5 ramps would flip under any lossy codec, so make the
    // mask binary first; the hue-shift result is identical.
    for (let i = 3; i < img.rgba.length; i += 4) {
      img.rgba[i] = img.rgba[i] === 255 ? 255 : 0;
    }
  }
  // Every output is transcoded back with the browser's transcoder and checked.
  let out = await encode(img, mode, false);
  let decoded = await transcodeToRgba(out);
  // House-colour texels are hidden by alpha but still coloured, so measure them unweighted.
  let psnr = psnrRgb(img.rgba, decoded.rgba, !houseColour);
  if (mode === 'etc1s' && psnr < ETC1S_MIN_PSNR) {
    mode = 'uastc';
    reason = `etc1s ${psnr.toFixed(1)} dB`;
    out = await encode(img, mode, false);
    decoded = await transcodeToRgba(out);
    psnr = psnrRgb(img.rgba, decoded.rgba, !houseColour);
  }
  let alphaFlips = alphaFlipRate(img.rgba, decoded.rgba);
  // House colour keys on alpha == 255; if RDO moved that boundary, re-encode without RDO.
  if (houseColour && alphaFlips > 0.001) {
    out = await encode(img, mode, true);
    decoded = await transcodeToRgba(out);
    alphaFlips = alphaFlipRate(img.rgba, decoded.rgba);
    psnr = psnrRgb(img.rgba, decoded.rgba, false);
  }
  writeFileSync(job.output, out);
  return {
    base: job.base,
    ok: true,
    mode,
    width: img.width,
    height: img.height,
    sourceFormat: img.format,
    sourceMips: img.mips,
    hasAlpha,
    bytes: out.length,
    psnr,
    alphaFlips,
    reason,
  };
}

parentPort!.on('message', (job: TextureJob) => {
  run(job).then(
    (result) => parentPort!.postMessage(result),
    (err: unknown) => parentPort!.postMessage({ base: job.base, ok: false, error: String(err) } satisfies TextureResult),
  );
});
