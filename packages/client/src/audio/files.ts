/**
 * Sound file resolution and a decoded-buffer cache.
 *
 * Resolution mirrors AudioEventRTS::generateFilename + adjustForLocalization: `Data\Audio\<folder>\english\<file>`
 * wins over `Data\Audio\<folder>\<file>`. With `build/audio/manifest.json` present the lookup is exact and a
 * compressed Opus/WebM copy is preferred when the browser can decode it; without it both paths are probed.
 */
import { decodeWav } from './wav.ts';
import { fetchAsset } from '../data.ts';

export type AudioFolder = 'sounds' | 'speech' | 'tracks';

interface Manifest {
  codec: string;
  /** folder → lowercase file name → [path under data/audio, compressed path under build/audio or ''] */
  folders: Partial<Record<AudioFolder, Record<string, [string, string]>>>;
}

/** Where a file can be loaded from, in preference order. */
export interface FileSource {
  /** Build-output URL of a compressed copy (plain fetch). */
  compressedUrl?: string;
  /** Engine VFS paths (via the injected fetcher), tried in order. */
  vfsPaths: string[];
}

export type FetchFile = (path: string) => Promise<ArrayBuffer | null>;

const CACHE_LIMIT_BYTES = 192 * 1024 * 1024;

export class AudioFiles {
  private manifest: Manifest | undefined;
  private canDecodeCompressed = false;
  private readonly fetchFile: FetchFile;
  private readonly buildBase: string;
  private readonly warn: (key: string, message: string) => void;
  private readonly cache = new Map<string, Promise<AudioBuffer | null>>();
  private readonly sizes = new Map<string, number>();
  private cachedBytes = 0;
  /** URLs actually fetched (for the dev viewer). */
  readonly requested: string[] = [];

  constructor(fetchFile: FetchFile, buildBase: string, warn: (key: string, message: string) => void) {
    this.fetchFile = fetchFile;
    this.buildBase = buildBase;
    this.warn = warn;
    this.ready = this.loadManifest();
  }

  /** Manifest load (started on construction); false when absent and paths are probed instead. */
  readonly ready: Promise<boolean>;

  private async loadManifest(): Promise<boolean> {
    try {
      const res = await fetchAsset(`${this.buildBase}manifest.json`);
      if (!res.ok) {
        return false;
      }
      this.manifest = (await res.json()) as Manifest;
      const probe = typeof Audio === 'function' ? new Audio() : undefined;
      this.canDecodeCompressed = probe !== undefined && probe.canPlayType(this.manifest.codec) !== '';
      return true;
    } catch {
      return false;
    }
  }

  get compressedEnabled(): boolean {
    return this.canDecodeCompressed;
  }

  /** Resolves `<name>` (sfx base name without extension, or a Filename with extension) in a folder. */
  private resolve(folder: AudioFolder, file: string): FileSource | undefined {
    const name = file.toLowerCase().replace(/\\/g, '/');
    const index = this.manifest?.folders[folder];
    if (index) {
      const entry = index[name];
      if (!entry) {
        return undefined;
      }
      return {
        compressedUrl: entry[1] && this.canDecodeCompressed ? `${this.buildBase}${entry[1]}` : undefined,
        vfsPaths: [`data/audio/${entry[0]}`],
      };
    }
    return { vfsPaths: [`data/audio/${folder}/english/${name}`, `data/audio/${folder}/${name}`] };
  }

  /** Raw bytes of a file (used for streamed music); null when missing. */
  async bytes(folder: AudioFolder, file: string): Promise<ArrayBuffer | null> {
    await this.ready;
    const src = this.resolve(folder, file);
    if (!src) {
      return null;
    }
    for (const path of src.vfsPaths) {
      this.requested.push(`/vfs/${path}`);
      const data = await this.fetchFile(path).catch(() => null);
      if (data) {
        return data;
      }
    }
    return null;
  }

  /** Decoded buffer for a file, cached; null when missing or undecodable. */
  buffer(ctx: BaseAudioContext, folder: AudioFolder, file: string): Promise<AudioBuffer | null> {
    const key = `${folder}/${file.toLowerCase()}`;
    let entry = this.cache.get(key);
    if (entry) {
      // Refresh LRU order.
      this.cache.delete(key);
      this.cache.set(key, entry);
      return entry;
    }
    entry = this.ready.then(() => {
      const src = this.resolve(folder, file);
      if (!src) {
        this.warn(`file:${key}`, `audio: ${key} not found`);
        return null;
      }
      return this.load(ctx, src);
    }).then((buffer) => {
      if (buffer) {
        const size = buffer.length * buffer.numberOfChannels * 4;
        this.sizes.set(key, size);
        this.cachedBytes += size;
        this.evict();
      } else {
        this.cache.delete(key);
      }
      return buffer;
    });
    this.cache.set(key, entry);
    return entry;
  }

  private async load(ctx: BaseAudioContext, src: FileSource): Promise<AudioBuffer | null> {
    if (src.compressedUrl) {
      try {
        this.requested.push(src.compressedUrl);
        const res = await fetchAsset(src.compressedUrl);
        if (res.ok) {
          return await ctx.decodeAudioData(await res.arrayBuffer());
        }
      } catch {
        this.warn(`codec:${src.compressedUrl}`, `audio: could not decode ${src.compressedUrl}, falling back to WAV`);
      }
    }
    for (const path of src.vfsPaths) {
      this.requested.push(`/vfs/${path}`);
      const data = await this.fetchFile(path).catch(() => null);
      if (!data) {
        continue;
      }
      const pcm = decodeWav(data);
      if (pcm) {
        const length = pcm.channels[0]?.length ?? 0;
        if (length === 0) {
          return null;
        }
        const buffer = ctx.createBuffer(pcm.channels.length, length, pcm.sampleRate);
        pcm.channels.forEach((samples, c) => buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, c));
        return buffer;
      }
      try {
        return await ctx.decodeAudioData(data);
      } catch {
        this.warn(`decode:${path}`, `audio: cannot decode ${path}`);
        return null;
      }
    }
    this.warn(`missing:${src.vfsPaths[0]}`, `audio: missing ${src.vfsPaths.join(' | ')}`);
    return null;
  }

  private evict(): void {
    for (const key of this.cache.keys()) {
      if (this.cachedBytes <= CACHE_LIMIT_BYTES) {
        return;
      }
      const size = this.sizes.get(key);
      if (size !== undefined) {
        this.cache.delete(key);
        this.sizes.delete(key);
        this.cachedBytes -= size;
      }
    }
  }
}
