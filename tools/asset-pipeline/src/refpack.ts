/**
 * EA RefPack decompression (port of EAC/refdecode.cpp REF_decode).
 * Map files are wrapped as `"EAR\0" + u32 LE uncompressedSize + RefPack stream`.
 */
export function decodeRefPack(src: Uint8Array): Uint8Array {
  let s = 0;
  const type = (src[s++]! << 8) | src[s++]!;
  let size = 0;
  if (type & 0x8000) {
    if (type & 0x100) {
      s += 4;
    }
    size = ((src[s]! << 24) | (src[s + 1]! << 16) | (src[s + 2]! << 8) | src[s + 3]!) >>> 0;
    s += 4;
  } else {
    if (type & 0x100) {
      s += 3;
    }
    size = (src[s]! << 16) | (src[s + 1]! << 8) | src[s + 2]!;
    s += 3;
  }

  const dst = new Uint8Array(size);
  let d = 0;
  const literal = (count: number): void => {
    dst.set(src.subarray(s, s + count), d);
    s += count;
    d += count;
  };
  const copy = (offset: number, count: number): void => {
    let ref = d - offset;
    for (let i = 0; i < count; i++) {
      dst[d++] = dst[ref++]!;
    }
  };

  for (;;) {
    const first = src[s++]!;
    if (!(first & 0x80)) {
      const second = src[s++]!;
      literal(first & 3);
      copy(((first & 0x60) << 3) + second + 1, ((first & 0x1c) >> 2) + 3);
    } else if (!(first & 0x40)) {
      const second = src[s++]!;
      const third = src[s++]!;
      literal(second >> 6);
      copy(((second & 0x3f) << 8) + third + 1, (first & 0x3f) + 4);
    } else if (!(first & 0x20)) {
      const second = src[s++]!;
      const third = src[s++]!;
      const fourth = src[s++]!;
      literal(first & 3);
      copy((((first & 0x10) >> 4) << 16) + (second << 8) + third + 1, (((first & 0x0c) >> 2) << 8) + fourth + 5);
    } else {
      const run = ((first & 0x1f) << 2) + 4;
      if (run <= 112) {
        literal(run);
      } else {
        literal(first & 3);
        break;
      }
    }
  }
  return dst;
}

/** Unwraps an `EAR\0` container if present; returns the input untouched otherwise. */
export function decompressEar(data: Uint8Array): Uint8Array {
  if (data[0] === 0x45 && data[1] === 0x41 && data[2] === 0x52 && data[3] === 0) {
    return decodeRefPack(data.subarray(8));
  }
  return data;
}
