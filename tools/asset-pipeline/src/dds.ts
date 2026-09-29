/** Minimal DDS reader + DXT1/DXT3/DXT5 (BC1/BC2/BC3) decoder for offline asset baking. */

export type DdsFormat = 'DXT1' | 'DXT3' | 'DXT5';

export interface DdsImage {
  width: number;
  height: number;
  format: DdsFormat;
  /** Number of mip levels stored in the file (1 when there is no chain). */
  mipCount: number;
  /** Level-0 pixels, RGBA, rows top to bottom (DDS stores the top row first). */
  rgba: Uint8Array;
}

const DDS_MAGIC = 0x20534444; // 'DDS '
const DDPF_FOURCC = 0x4;
const DDSD_MIPMAPCOUNT = 0x20000;

/** Parses the header and decodes mip level 0. Throws on anything but DXT1/3/5. */
export function decodeDds(data: Uint8Array): DdsImage {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(0, true) !== DDS_MAGIC) {
    throw new Error('not a DDS file');
  }
  const flags = view.getUint32(8, true);
  const height = view.getUint32(12, true);
  const width = view.getUint32(16, true);
  const mipCount = flags & DDSD_MIPMAPCOUNT ? Math.max(1, view.getUint32(28, true)) : 1;
  const pfFlags = view.getUint32(80, true);
  const fourCC = String.fromCharCode(data[84]!, data[85]!, data[86]!, data[87]!);
  if (!(pfFlags & DDPF_FOURCC) || (fourCC !== 'DXT1' && fourCC !== 'DXT3' && fourCC !== 'DXT5')) {
    throw new Error(`unsupported DDS pixel format ${fourCC}`);
  }
  const format = fourCC;
  const rgba = new Uint8Array(width * height * 4);
  const blockBytes = format === 'DXT1' ? 8 : 16;
  const blocksX = Math.max(1, Math.ceil(width / 4));
  const blocksY = Math.max(1, Math.ceil(height / 4));
  if (data.length < 128 + blocksX * blocksY * blockBytes) {
    throw new Error('truncated DDS');
  }
  const block = new Uint8Array(64);
  let p = 128;
  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++, p += blockBytes) {
      if (format === 'DXT1') {
        decodeColorBlock(data, p, block, true);
      } else {
        decodeColorBlock(data, p + 8, block, false);
        if (format === 'DXT3') {
          decodeExplicitAlpha(data, p, block);
        } else {
          decodeInterpolatedAlpha(data, p, block);
        }
      }
      for (let y = 0; y < 4; y++) {
        const py = by * 4 + y;
        if (py >= height) {
          break;
        }
        for (let x = 0; x < 4; x++) {
          const px = bx * 4 + x;
          if (px >= width) {
            break;
          }
          const src = (y * 4 + x) * 4;
          const dst = (py * width + px) * 4;
          rgba[dst] = block[src]!;
          rgba[dst + 1] = block[src + 1]!;
          rgba[dst + 2] = block[src + 2]!;
          rgba[dst + 3] = block[src + 3]!;
        }
      }
    }
  }
  return { width, height, format, mipCount, rgba };
}

/** Byte size of a full DXT mip chain as the GPU stores it (level 0 down to `levels` levels). */
export function dxtChainBytes(width: number, height: number, format: DdsFormat, levels: number): number {
  const blockBytes = format === 'DXT1' ? 8 : 16;
  let total = 0;
  for (let l = 0, w = width, h = height; l < levels; l++, w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) {
    total += Math.ceil(w / 4) * Math.ceil(h / 4) * blockBytes;
  }
  return total;
}

function expand565(c: number, out: number[]): void {
  const r = (c >> 11) & 31;
  const g = (c >> 5) & 63;
  const b = c & 31;
  out[0] = (r << 3) | (r >> 2);
  out[1] = (g << 2) | (g >> 4);
  out[2] = (b << 3) | (b >> 2);
}

const c0 = [0, 0, 0];
const c1 = [0, 0, 0];
const palette = new Uint8Array(16);

/**
 * BC1 colour block → 16 RGBA texels. `dxt1` enables the 3-colour + transparent-black mode
 * when colour0 <= colour1; BC2/BC3 colour blocks always use the 4-colour mode.
 */
function decodeColorBlock(data: Uint8Array, p: number, out: Uint8Array, dxt1: boolean): void {
  const col0 = data[p]! | (data[p + 1]! << 8);
  const col1 = data[p + 2]! | (data[p + 3]! << 8);
  expand565(col0, c0);
  expand565(col1, c1);
  for (let k = 0; k < 3; k++) {
    palette[k] = c0[k]!;
    palette[4 + k] = c1[k]!;
  }
  palette[3] = palette[7] = 255;
  if (!dxt1 || col0 > col1) {
    for (let k = 0; k < 3; k++) {
      palette[8 + k] = Math.floor((2 * c0[k]! + c1[k]!) / 3);
      palette[12 + k] = Math.floor((c0[k]! + 2 * c1[k]!) / 3);
    }
    palette[11] = palette[15] = 255;
  } else {
    for (let k = 0; k < 3; k++) {
      palette[8 + k] = (c0[k]! + c1[k]!) >> 1;
      palette[12 + k] = 0;
    }
    palette[11] = 255;
    palette[15] = 0;
  }
  const bits = (data[p + 4]! | (data[p + 5]! << 8) | (data[p + 6]! << 16) | (data[p + 7]! << 24)) >>> 0;
  for (let i = 0; i < 16; i++) {
    const idx = (bits >>> (2 * i)) & 3;
    out.set(palette.subarray(idx * 4, idx * 4 + 4), i * 4);
  }
}

/** BC2 alpha: 4 bits per texel, row-major. */
function decodeExplicitAlpha(data: Uint8Array, p: number, out: Uint8Array): void {
  for (let i = 0; i < 16; i++) {
    const nibble = (data[p + (i >> 1)]! >> ((i & 1) * 4)) & 15;
    out[i * 4 + 3] = nibble * 17;
  }
}

const alphas = new Uint8Array(8);

/** BC3 alpha: two endpoints + 3-bit indices (6- or 8-value ramp). */
function decodeInterpolatedAlpha(data: Uint8Array, p: number, out: Uint8Array): void {
  const a0 = data[p]!;
  const a1 = data[p + 1]!;
  alphas[0] = a0;
  alphas[1] = a1;
  if (a0 > a1) {
    for (let i = 1; i < 7; i++) {
      alphas[i + 1] = Math.floor(((7 - i) * a0 + i * a1) / 7);
    }
  } else {
    for (let i = 1; i < 5; i++) {
      alphas[i + 1] = Math.floor(((5 - i) * a0 + i * a1) / 5);
    }
    alphas[6] = 0;
    alphas[7] = 255;
  }
  // 48 bits of indices, little-endian, 3 bits per texel.
  let lo = (data[p + 2]! | (data[p + 3]! << 8) | (data[p + 4]! << 16)) >>> 0;
  let hi = (data[p + 5]! | (data[p + 6]! << 8) | (data[p + 7]! << 16)) >>> 0;
  for (let i = 0; i < 8; i++, lo >>>= 3) {
    out[i * 4 + 3] = alphas[lo & 7]!;
  }
  for (let i = 8; i < 16; i++, hi >>>= 3) {
    out[i * 4 + 3] = alphas[hi & 7]!;
  }
}
