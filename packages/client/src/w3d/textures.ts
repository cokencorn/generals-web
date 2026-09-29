import * as THREE from 'three';
import { DDSLoader } from 'three/examples/jsm/loaders/DDSLoader.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { TGALoader } from 'three/examples/jsm/loaders/TGALoader.js';
import { fetchAsset } from '../data.ts';
import { warnOnce } from './warn.ts';

export type FetchFile = (path: string) => Promise<ArrayBuffer | null>;

/** W3DTEXTURE_* flags relevant for sampling. */
const TEXTURE_CLAMP_U = 0x0008;
const TEXTURE_CLAMP_V = 0x0010;

let srgbS3tc: boolean | null = null;

/**
 * Whether sRGB S3TC upload is possible (three needs WEBGL_compressed_texture_s3tc_srgb for
 * SRGBColorSpace on DXT textures). Probed once on a throwaway context.
 */
function supportsSrgbS3tc(): boolean {
  if (srgbS3tc === null) {
    srgbS3tc = true;
    try {
      const gl = document.createElement('canvas').getContext('webgl2');
      if (gl) {
        srgbS3tc = gl.getExtension('WEBGL_compressed_texture_s3tc_srgb') !== null;
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      }
    } catch {
      srgbS3tc = true;
    }
    if (!srgbS3tc) {
      warnOnce('s3tc-srgb', 'WEBGL_compressed_texture_s3tc_srgb missing: DXT textures uploaded without sRGB decode');
    }
  }
  return srgbS3tc;
}

// ---------------------------------------------------------------------------------------------
// KTX2 (Basis Universal) textures from tools/asset-pipeline/src/build-textures.ts
// ---------------------------------------------------------------------------------------------

/** Where the basis transcoder (copied from three/examples/jsm/libs/basis) is served. */
const TRANSCODER_PATH = '/basis/';
const KTX2_MANIFEST_URL = '/build/tex/manifest.json';

interface Ktx2ManifestEntry {
  file: string;
  hash: string;
  format: 'etc1s' | 'uastc';
}

/** Minimal renderer shape KTX2Loader.detectSupport reads (WebGL path). */
interface ExtensionSource {
  extensions: { has(name: string): boolean; get(name: string): unknown };
}

let textureRenderer: ExtensionSource | null = null;
let ktx2Loader: KTX2Loader | null | undefined;
let ktx2Manifest: Promise<Map<string, Ktx2ManifestEntry>> | null = null;

/**
 * Gives the texture loader the game's renderer so KTX2 transcode targets match its WebGL
 * context. Call once, right after creating the renderer and before loading models. Without
 * it, support is probed on a throwaway WebGL2 context (same GPU/browser, so the same answer).
 */
export function setTextureRenderer(renderer: THREE.WebGLRenderer): void {
  if (ktx2Loader) {
    warnOnce('ktx2-late-renderer', 'setTextureRenderer called after KTX2 loading started; keeping probed support');
    return;
  }
  textureRenderer = renderer;
}

/** KTX2 can be disabled per page with `?tex=legacy` (DDS/TGA only) for A/B comparisons. */
function ktx2Enabled(): boolean {
  return typeof location === 'undefined' || new URLSearchParams(location.search).get('tex') !== 'legacy';
}

function probeExtensions(): { source: ExtensionSource; release: () => void } | null {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) {
    return null;
  }
  return {
    source: { extensions: { has: (n) => gl.getExtension(n) !== null, get: (n) => gl.getExtension(n) } },
    release: () => gl.getExtension('WEBGL_lose_context')?.loseContext(),
  };
}

/**
 * The shared KTX2 loader. Where BC1/BC3 exist, BC7 is switched off: ETC1S would otherwise
 * transcode to BC7 (8 bpp) and double the 4 bpp footprint of the original DXT1 colour maps;
 * UASTC then lands on BC3, the format the DXT5 originals used. ASTC/ETC2 devices are unaffected.
 */
function getKtx2Loader(): KTX2Loader | null {
  if (ktx2Loader !== undefined) {
    return ktx2Loader;
  }
  ktx2Loader = null;
  let probe: ReturnType<typeof probeExtensions> = null;
  const source = textureRenderer ?? (probe = probeExtensions())?.source;
  if (!source) {
    return null;
  }
  const workers = Math.max(1, Math.min(4, Math.floor((navigator.hardwareConcurrency || 4) / 2)));
  ktx2Loader = new KTX2Loader()
    .setTranscoderPath(TRANSCODER_PATH)
    .setWorkerLimit(workers)
    .detectSupport(source as unknown as THREE.WebGLRenderer);
  if (ktx2Loader.workerConfig.dxtSupported) {
    ktx2Loader.workerConfig.bptcSupported = false;
  }
  probe?.release();
  return ktx2Loader;
}

/** The KTX2 manifest (base name → entry), fetched once; empty when absent. */
function getKtx2Manifest(): Promise<Map<string, Ktx2ManifestEntry>> {
  ktx2Manifest ??= fetchAsset(KTX2_MANIFEST_URL, { cache: 'no-cache' })
    .then(async (res) => {
      if (!res.ok) {
        return new Map<string, Ktx2ManifestEntry>();
      }
      const json = (await res.json()) as { textures: Record<string, Ktx2ManifestEntry> };
      return new Map(Object.entries(json.textures));
    })
    .catch(() => new Map<string, Ktx2ManifestEntry>());
  return ktx2Manifest;
}

const S3TC_FORMATS: ReadonlySet<number> = new Set([
  THREE.RGB_S3TC_DXT1_Format,
  THREE.RGBA_S3TC_DXT1_Format,
  THREE.RGBA_S3TC_DXT3_Format,
  THREE.RGBA_S3TC_DXT5_Format,
]);

// ---------------------------------------------------------------------------------------------
// Texture statistics (for the perf overlay / load-time measurements)
// ---------------------------------------------------------------------------------------------

export interface TextureStats {
  ktx2: number;
  dds: number;
  tga: number;
  missing: number;
  /** Estimated GPU bytes of all loaded textures including mips. */
  gpuBytes: number;
  /** Bytes fetched for textures (compressed file sizes). */
  downloadBytes: number;
}

const stats: TextureStats = { ktx2: 0, dds: 0, tga: 0, missing: 0, gpuBytes: 0, downloadBytes: 0 };

/** Snapshot of texture loading counters since page load. */
export function getTextureStats(): TextureStats {
  return { ...stats };
}

function estimateGpuBytes(texture: THREE.Texture): number {
  const mipmaps = (texture as THREE.CompressedTexture).mipmaps as Array<{ data?: ArrayBufferView }> | undefined;
  if ((texture as THREE.CompressedTexture).isCompressedTexture && mipmaps) {
    return mipmaps.reduce((sum, m) => sum + (m.data?.byteLength ?? 0), 0);
  }
  const image = texture.image as { width?: number; height?: number } | undefined;
  const base = (image?.width ?? 0) * (image?.height ?? 0) * 4;
  return texture.generateMipmaps || (mipmaps?.length ?? 0) > 1 ? Math.round((base * 4) / 3) : base;
}

let greyTexture: THREE.DataTexture | null = null;

/** Shared 1x1 grey fallback for missing textures. */
export function getGreyTexture(): THREE.DataTexture {
  if (!greyTexture) {
    greyTexture = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1, THREE.RGBAFormat);
    greyTexture.colorSpace = THREE.SRGBColorSpace;
    greyTexture.name = '<missing>';
    greyTexture.needsUpdate = true;
  }
  return greyTexture;
}

/** Strips directory and extension, lowercases: "Art\\AVLeopard.TGA" → "avleopard". */
export function textureBaseName(name: string): string {
  const file = name.replace(/\\/g, '/').split('/').pop() ?? name;
  return file.replace(/\.[^.]*$/, '').toLowerCase();
}

/**
 * Loads and caches textures by lowercase base name: KTX2 when build/tex/manifest.json lists it,
 * else DDS, then TGA.
 */
export class TextureCache {
  private readonly fetchFile: FetchFile;
  private readonly cache = new Map<string, Promise<THREE.Texture>>();
  private readonly dds = new DDSLoader();
  private readonly tga = new TGALoader();

  constructor(fetchFile: FetchFile) {
    this.fetchFile = fetchFile;
  }

  /**
   * Returns the shared texture for a W3D texture name. Never rejects: missing or broken files
   * resolve to the grey fallback. `attributes` are the W3DTEXTURE_* flags of the first user.
   */
  get(name: string, attributes = 0): Promise<THREE.Texture> {
    const base = textureBaseName(name);
    let pending = this.cache.get(base);
    if (!pending) {
      pending = this.load(base, attributes).catch((err: unknown) => {
        warnOnce(`tex-${base}`, `texture ${base} failed to load: ${String(err)}`);
        return getGreyTexture();
      });
      this.cache.set(base, pending);
    }
    return pending;
  }

  private async load(base: string, attributes: number): Promise<THREE.Texture> {
    let texture = await this.fromKtx2(base);
    if (!texture) {
      const ddsBuffer = await this.fetchFile(`art/textures/${base}.dds`);
      if (ddsBuffer) {
        texture = this.fromDds(ddsBuffer);
        stats.dds++;
        stats.downloadBytes += ddsBuffer.byteLength;
      } else {
        const tgaBuffer = await this.fetchFile(`art/textures/${base}.tga`);
        if (tgaBuffer) {
          texture = this.fromTga(tgaBuffer);
          stats.tga++;
          stats.downloadBytes += tgaBuffer.byteLength;
        }
      }
    }
    if (!texture) {
      stats.missing++;
      warnOnce(`tex-missing-${base}`, `texture ${base} not found`);
      return getGreyTexture();
    }
    stats.gpuBytes += estimateGpuBytes(texture);
    texture.name = base;
    texture.flipY = false;
    texture.wrapS = attributes & TEXTURE_CLAMP_U ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
    texture.wrapT = attributes & TEXTURE_CLAMP_V ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
    texture.needsUpdate = true;
    return texture;
  }

  /**
   * KTX2 path. Rows were encoded top row first like the DDS/TGA uploads (flipY off), so W3D UVs
   * need no change. Returns null (→ DDS/TGA) when unlisted, unsupported or broken.
   */
  private async fromKtx2(base: string): Promise<THREE.Texture | null> {
    if (!ktx2Enabled()) {
      return null;
    }
    const entry = (await getKtx2Manifest()).get(base);
    const loader = entry ? getKtx2Loader() : null;
    if (!entry || !loader) {
      return null;
    }
    try {
      const res = await fetchAsset(`/build/tex/${entry.file}`);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const buffer = await res.arrayBuffer();
      const size = buffer.byteLength;
      const texture = await new Promise<THREE.CompressedTexture>((resolve, reject) => loader.parse(buffer, resolve, reject));
      // Same rule as fromDds: without WEBGL_compressed_texture_s3tc_srgb, S3TC cannot be sRGB.
      if (S3TC_FORMATS.has(texture.format) && !supportsSrgbS3tc()) {
        texture.colorSpace = THREE.NoColorSpace;
      }
      stats.ktx2++;
      stats.downloadBytes += size;
      return texture;
    } catch (err) {
      warnOnce(`ktx2-${base}`, `KTX2 texture ${base} failed (${String(err)}); falling back to DDS/TGA`);
      return null;
    }
  }

  private fromDds(buffer: ArrayBuffer): THREE.Texture | null {
    const dds = this.dds.parse(buffer, true);
    if (!dds.mipmaps || dds.mipmaps.length === 0) {
      return null;
    }
    // DXT1 may carry 1-bit alpha (fences, foliage); use the RGBA variant so alpha test works.
    const format = dds.format === THREE.RGB_S3TC_DXT1_Format ? THREE.RGBA_S3TC_DXT1_Format : dds.format;
    const texture = new THREE.CompressedTexture(
      dds.mipmaps as THREE.CompressedTextureMipmap[],
      dds.width,
      dds.height,
      format as THREE.CompressedPixelFormat,
    );
    const compressed = format !== THREE.RGBAFormat;
    texture.colorSpace = !compressed || supportsSrgbS3tc() ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    texture.minFilter = dds.mipmapCount > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    return texture;
  }

  private fromTga(buffer: ArrayBuffer): THREE.Texture | null {
    const image = this.tga.parse(buffer);
    if (!image?.data) {
      return null;
    }
    const texture = new THREE.DataTexture(image.data as Uint8Array, image.width, image.height, THREE.RGBAFormat);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = true;
    return texture;
  }
}
