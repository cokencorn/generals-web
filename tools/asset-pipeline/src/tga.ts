/** Minimal TGA decoder (uncompressed + RLE truecolor, 24/32 bpp) for offline asset baking. */
export interface TgaImage {
  width: number;
  height: number;
  /** RGBA pixels in FILE row order (row 0 = first row stored, which is the bottom row unless the origin bit is set). */
  rgba: Uint8Array;
  /** True when the file stores rows top-to-bottom (descriptor bit 5). */
  topOrigin: boolean;
}

export function decodeTga(data: Uint8Array): TgaImage {
  const idLength = data[0]!;
  const colorMapType = data[1]!;
  const imageType = data[2]!;
  const width = data[12]! | (data[13]! << 8);
  const height = data[14]! | (data[15]! << 8);
  const depth = data[16]!;
  const descriptor = data[17]!;
  if (colorMapType !== 0 || (imageType !== 2 && imageType !== 10) || (depth !== 24 && depth !== 32)) {
    throw new Error(`unsupported TGA type=${imageType} depth=${depth} cmap=${colorMapType}`);
  }
  const bpp = depth / 8;
  const rgba = new Uint8Array(width * height * 4);
  let s = 18 + idLength;
  let p = 0;
  const put = (at: number): void => {
    rgba[p++] = data[at + 2]!;
    rgba[p++] = data[at + 1]!;
    rgba[p++] = data[at]!;
    rgba[p++] = bpp === 4 ? data[at + 3]! : 255;
  };
  const total = width * height;
  if (imageType === 2) {
    for (let i = 0; i < total; i++, s += bpp) {
      put(s);
    }
  } else {
    let i = 0;
    while (i < total) {
      const header = data[s++]!;
      const count = (header & 0x7f) + 1;
      if (header & 0x80) {
        for (let k = 0; k < count; k++) {
          put(s);
        }
        s += bpp;
      } else {
        for (let k = 0; k < count; k++, s += bpp) {
          put(s);
        }
      }
      i += count;
    }
  }
  return { width, height, rgba, topOrigin: (descriptor & 0x20) !== 0 };
}
