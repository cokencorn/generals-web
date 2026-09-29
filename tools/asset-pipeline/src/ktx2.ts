/**
 * KTX2 (Basis Universal) encode settings and an offline transcoder for verification.
 *
 * Encoder: `ktx2-encoder` (Basis Universal compiled to WASM, runs in Node without system
 * binaries). Verification uses the same `basis_transcoder` three.js ships to the browser, so
 * quality numbers reflect what the client actually decodes.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export type Ktx2Mode = 'etc1s' | 'uastc';

/** Bump when settings change so cached outputs are rebuilt. */
export const SETTINGS_VERSION = 1;

/**
 * ETC1S for colour maps: ~1–2 bpp on disk, transcodes to BC1/ETC1 (4 bpp) on the GPU. Quality
 * 255 (largest codebooks): lower levels cost 10+ dB on busy 128–256 px unit textures for only
 * ~20% fewer bytes. Textures ETC1S cannot hold (multi-hue flags, fine glows) fall back to UASTC,
 * see ETC1S_MIN_PSNR.
 */
export const ETC1S_OPTIONS = {
  isUASTC: false,
  qualityLevel: 255,
  compressionLevel: 3,
} as const;

/** ETC1S results below this colour PSNR (dB, against the decoded source) are re-encoded as UASTC. */
export const ETC1S_MIN_PSNR = 30;

/**
 * UASTC for smooth alpha, house-colour masks and particle/FX sprites: transcodes to BC7/ASTC
 * (8 bpp) with near-lossless quality. RDO + Zstandard supercompression shrinks the download.
 */
export const UASTC_OPTIONS = {
  isUASTC: true,
  uastcLDRQualityLevel: 2,
  enableRDO: true,
  rdoQualityLevel: 1,
  needSupercompression: true,
} as const;

/** UASTC without RDO, for textures whose alpha must survive exactly (house-colour masks). */
export const UASTC_EXACT_OPTIONS = { ...UASTC_OPTIONS, enableRDO: false } as const;

/** Options shared by every colour texture. */
export const COMMON_OPTIONS = {
  isKTX2File: true,
  generateMipmap: true,
  isPerceptual: true,
  isSetKTX2SRGBTransferFunc: true,
  isYFlip: false,
} as const;

// --- Transcoder (verification) -------------------------------------------------------------

interface Ktx2FileHandle {
  isValid(): boolean;
  getWidth(): number;
  getHeight(): number;
  getLevels(): number;
  getHasAlpha(): boolean;
  startTranscoding(): boolean;
  getImageTranscodedSizeInBytes(level: number, layer: number, face: number, format: number): number;
  transcodeImage(dst: Uint8Array, level: number, layer: number, face: number, format: number, flags: number, channel0: number, channel1: number): boolean;
  close(): void;
  delete(): void;
}

interface BasisTranscoder {
  KTX2File: new (data: Uint8Array) => Ktx2FileHandle;
  initializeBasis(): void;
}

const RGBA32 = 13;
let transcoder: Promise<BasisTranscoder> | null = null;

/** Loads three's basis_transcoder (an Emscripten UMD script) into this process. */
function loadTranscoder(): Promise<BasisTranscoder> {
  transcoder ??= (async () => {
    const dir = dirname(fileURLToPath(import.meta.resolve('three/examples/jsm/libs/basis/basis_transcoder.js')));
    const source = readFileSync(join(dir, 'basis_transcoder.js'), 'utf8');
    const wasmBinary = readFileSync(join(dir, 'basis_transcoder.wasm'));
    // Emscripten's Node branch expects CommonJS `require` / `__filename` in scope.
    const script = join(dir, 'basis_transcoder.js');
    const factory = new Function('require', '__filename', '__dirname', `${source}\nreturn BASIS;`)(
      createRequire(script),
      script,
      dir,
    ) as (opts: object) => Promise<BasisTranscoder>;
    const module = await factory({ wasmBinary });
    module.initializeBasis();
    return module;
  })();
  return transcoder;
}

/** Decodes mip 0 of a KTX2 file to RGBA8 (top row first) the way the browser transcoder would. */
export async function transcodeToRgba(ktx2: Uint8Array): Promise<{ width: number; height: number; levels: number; rgba: Uint8Array }> {
  const basis = await loadTranscoder();
  const file = new basis.KTX2File(ktx2);
  try {
    if (!file.isValid() || !file.startTranscoding()) {
      throw new Error('invalid KTX2');
    }
    const rgba = new Uint8Array(file.getImageTranscodedSizeInBytes(0, 0, 0, RGBA32));
    if (!file.transcodeImage(rgba, 0, 0, 0, RGBA32, 0, -1, -1)) {
      throw new Error('transcode failed');
    }
    return { width: file.getWidth(), height: file.getHeight(), levels: file.getLevels(), rgba };
  } finally {
    file.close();
    file.delete();
  }
}

/**
 * Colour PSNR (RGB, dB) of `b` against `a`, each texel weighted by its source alpha so colour
 * hidden under transparent texels does not count. Infinity when identical.
 */
export function psnrRgb(a: Uint8Array, b: Uint8Array, alphaWeighted = true): number {
  let sum = 0;
  let weight = 0;
  for (let i = 0; i < a.length; i += 4) {
    const w = alphaWeighted ? a[i + 3]! / 255 : 1;
    for (let k = 0; k < 3; k++) {
      const d = a[i + k]! - b[i + k]!;
      sum += w * d * d;
    }
    weight += 3 * w;
  }
  return sum === 0 || weight === 0 ? Infinity : 10 * Math.log10((255 * 255) / (sum / weight));
}

/** Fraction of texels whose "opaque vs not" (a == 255) classification changed. */
export function alphaFlipRate(a: Uint8Array, b: Uint8Array): number {
  let flips = 0;
  for (let i = 3; i < a.length; i += 4) {
    if ((a[i] === 255) !== (b[i] === 255)) {
      flips++;
    }
  }
  return flips / (a.length / 4);
}

/** Bytes a full mip chain takes on the GPU for a block format with `blockBytes` per 4×4 block. */
export function blockChainBytes(width: number, height: number, blockBytes: number): number {
  let total = 0;
  for (let w = width, h = height; ; w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) {
    total += Math.ceil(w / 4) * Math.ceil(h / 4) * blockBytes;
    if (w === 1 && h === 1) {
      return total;
    }
  }
}
