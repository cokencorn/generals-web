/**
 * RIFF/WAVE decoder for the game's sound files. Browsers only decode PCM WAVs, but a third of the
 * Generals sounds are IMA ADPCM (format tag 0x11), so both are decoded here in JS.
 */

export interface PcmData {
  sampleRate: number;
  /** One Float32Array per channel, samples in [-1, 1]. */
  channels: Float32Array[];
}

const IMA_STEPS = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107,
  118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894,
  6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767,
];
const IMA_INDEX = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

interface Format {
  tag: number;
  channels: number;
  sampleRate: number;
  blockAlign: number;
  bits: number;
  samplesPerBlock: number;
}

/** Decodes a WAV file; null when it is not a RIFF/WAVE or uses an unsupported codec. */
export function decodeWav(buffer: ArrayBuffer): PcmData | null {
  const view = new DataView(buffer);
  if (buffer.byteLength < 12 || view.getUint32(0, false) !== 0x52494646 || view.getUint32(8, false) !== 0x57415645) {
    return null;
  }
  let format: Format | undefined;
  let dataOffset = -1;
  let dataLength = 0;
  let factSamples = -1;
  for (let off = 12; off + 8 <= buffer.byteLength; ) {
    const id = view.getUint32(off, false);
    const size = view.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 0x666d7420 /* 'fmt ' */) {
      let tag = view.getUint16(body, true);
      if (tag === 0xfffe && size >= 26) {
        tag = view.getUint16(body + 24, true); // WAVE_FORMAT_EXTENSIBLE sub-format
      }
      format = {
        tag,
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        blockAlign: view.getUint16(body + 12, true),
        bits: view.getUint16(body + 14, true),
        samplesPerBlock: size >= 20 ? view.getUint16(body + 18, true) : 0,
      };
    } else if (id === 0x66616374 /* 'fact' */ && size >= 4) {
      factSamples = view.getUint32(body, true);
    } else if (id === 0x64617461 /* 'data' */) {
      dataOffset = body;
      dataLength = Math.min(size, buffer.byteLength - body);
    }
    off = body + size + (size & 1);
  }
  if (!format || dataOffset < 0 || format.channels < 1 || format.sampleRate < 1) {
    return null;
  }
  const bytes = new Uint8Array(buffer, dataOffset, dataLength);
  if (format.tag === 0x11) {
    return { sampleRate: format.sampleRate, channels: decodeImaAdpcm(bytes, format, factSamples) };
  }
  if (format.tag === 1 || format.tag === 3) {
    const channels = decodePcm(new DataView(buffer, dataOffset, dataLength), format);
    return channels ? { sampleRate: format.sampleRate, channels } : null;
  }
  return null;
}

function decodePcm(view: DataView, f: Format): Float32Array[] | null {
  const bytesPerSample = f.bits / 8;
  if (![1, 2, 3, 4].includes(bytesPerSample)) {
    return null;
  }
  const frames = Math.floor(view.byteLength / (bytesPerSample * f.channels));
  const out = Array.from({ length: f.channels }, () => new Float32Array(frames));
  let p = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < f.channels; c++) {
      let v: number;
      if (f.tag === 3) {
        v = bytesPerSample === 4 ? view.getFloat32(p, true) : 0;
      } else if (bytesPerSample === 1) {
        v = (view.getUint8(p) - 128) / 128;
      } else if (bytesPerSample === 2) {
        v = view.getInt16(p, true) / 32768;
      } else if (bytesPerSample === 3) {
        v = (((view.getUint8(p + 2) << 24) | (view.getUint8(p + 1) << 16) | (view.getUint8(p) << 8)) >> 8) / 8388608;
      } else {
        v = view.getInt32(p, true) / 2147483648;
      }
      out[c]![i] = v;
      p += bytesPerSample;
    }
  }
  return out;
}

/** Microsoft IMA ADPCM: per block a 4-byte header per channel, then 4-byte groups (8 nibbles) interleaved by channel. */
function decodeImaAdpcm(bytes: Uint8Array, f: Format, factSamples: number): Float32Array[] {
  const ch = f.channels;
  const block = f.blockAlign;
  const perBlock = f.samplesPerBlock || ((block - 4 * ch) * 8) / (4 * ch) + 1;
  const blocks = Math.ceil(bytes.length / block);
  const total = factSamples >= 0 ? Math.min(factSamples, blocks * perBlock) : blocks * perBlock;
  const out = Array.from({ length: ch }, () => new Float32Array(total));
  const predictor = new Int32Array(ch);
  const index = new Int32Array(ch);
  let written = 0;
  for (let b = 0; b < blocks && written < total; b++) {
    const start = b * block;
    const end = Math.min(start + block, bytes.length);
    if (end - start < 4 * ch) {
      break;
    }
    for (let c = 0; c < ch; c++) {
      const h = start + 4 * c;
      predictor[c] = ((bytes[h]! | (bytes[h + 1]! << 8)) << 16) >> 16;
      index[c] = Math.min(88, bytes[h + 2]!);
      out[c]![written] = predictor[c]! / 32768;
    }
    let count = 1;
    let p = start + 4 * ch;
    // Each round: 4 bytes per channel = 8 samples per channel.
    while (p + 4 * ch <= end && written + count < total) {
      for (let c = 0; c < ch; c++) {
        let pred = predictor[c]!;
        let idx = index[c]!;
        const dst = out[c]!;
        for (let k = 0; k < 8; k++) {
          const byte = bytes[p + (k >> 1)]!;
          const nibble = k & 1 ? byte >> 4 : byte & 0x0f;
          const step = IMA_STEPS[idx]!;
          let diff = step >> 3;
          if (nibble & 1) diff += step >> 2;
          if (nibble & 2) diff += step >> 1;
          if (nibble & 4) diff += step;
          pred += nibble & 8 ? -diff : diff;
          pred = pred > 32767 ? 32767 : pred < -32768 ? -32768 : pred;
          idx += IMA_INDEX[nibble]!;
          idx = idx < 0 ? 0 : idx > 88 ? 88 : idx;
          const at = written + count + k;
          if (at < total) {
            dst[at] = pred / 32768;
          }
        }
        predictor[c] = pred;
        index[c] = idx;
        p += 4;
      }
      count += 8;
    }
    written += Math.min(count, perBlock);
  }
  return written < total ? out.map((c) => c.subarray(0, written)) : out;
}
