/**
 * Fetch helpers for game data. `/vfs/*` = extracted game files, `/build/*` = pipeline output.
 *
 * Logical paths may be served from a CDN: when the page's `/config.json` (served by the Node
 * server from GW_ASSET_BASE) or, in Vite dev, the `?assetBase=` URL parameter names an asset base, paths are
 * mapped through `<assetBase>/asset-manifest.json` (logical path → content-hashed file, written by
 * tools/deploy/publish.ts). Without one — Vite dev, or a manifest miss — they stay same-origin.
 */

interface AssetConfig {
  /** CDN base URL without trailing slash, or '' for same-origin. */
  assetBase: string;
  /** Logical path without leading slash (e.g. 'vfs/art/w3d/avleopard.w3d') → file relative to assetBase. */
  files: Record<string, string> | null;
}

interface AssetManifestJson {
  version: number;
  files: Record<string, string>;
}

let config: Promise<AssetConfig> | null = null;
let resolvedConfig: AssetConfig | null = null;

/** Reads the asset base (URL parameter, then /config.json) and its manifest. Never rejects. */
async function loadConfig(): Promise<AssetConfig> {
  // The URL override is dev-only so a crafted link cannot point a production page at foreign data.
  let assetBase = (import.meta.env.DEV && new URLSearchParams(location.search).get('assetBase')) || '';
  if (!assetBase) {
    try {
      const res = await fetch('/config.json', { cache: 'no-cache' });
      if (res.ok && res.headers.get('content-type')?.includes('json')) {
        assetBase = String(((await res.json()) as { assetBase?: unknown }).assetBase ?? '');
      }
    } catch {
      // No config endpoint (Vite dev): same-origin assets.
    }
  }
  assetBase = assetBase.replace(/\/+$/, '');
  let files: Record<string, string> | null = null;
  if (assetBase) {
    try {
      const res = await fetch(`${assetBase}/asset-manifest.json`, { cache: 'no-cache' });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      files = ((await res.json()) as AssetManifestJson).files;
    } catch (err) {
      console.warn(`[data] asset manifest at ${assetBase} unavailable, using same-origin assets: ${String(err)}`);
      assetBase = '';
    }
  }
  resolvedConfig = { assetBase, files };
  return resolvedConfig;
}

/** Loads the asset configuration once; call early to overlap it with other startup work. */
export function initAssets(): Promise<void> {
  config ??= loadConfig();
  return config.then(() => undefined);
}

function resolveWith(cfg: AssetConfig | null, url: string): string {
  if (!cfg?.files || !/^\/(vfs|build)\//.test(url)) {
    return url;
  }
  const file = cfg.files[url.slice(1).toLowerCase()];
  return file ? `${cfg.assetBase}/${file}` : url;
}

/** Maps a logical `/vfs/...` or `/build/...` URL to where it is actually served. */
export async function resolveAssetUrl(url: string): Promise<string> {
  config ??= loadConfig();
  return resolveWith(await config, url);
}

/**
 * Synchronous variant for places that cannot await (CSS `url(...)`); returns the same-origin
 * path until initAssets() has finished.
 */
export function resolveAssetUrlSync(url: string): string {
  return resolveWith(resolvedConfig, url);
}

/** `fetch` for logical asset URLs (resolved through the asset manifest). */
export async function fetchAsset(url: string, init?: RequestInit): Promise<Response> {
  return fetch(await resolveAssetUrl(url), init);
}

export async function fetchBytes(url: string): Promise<Uint8Array> {
  const res = await fetchAsset(url);
  if (!res.ok) {
    throw new Error(`${url}: HTTP ${res.status}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetchAsset(url);
  if (!res.ok) {
    throw new Error(`${url}: HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

/** File fetcher for engine paths (e.g. `art/w3d/avleopard.w3d`); null when missing. */
export async function fetchGameFile(path: string): Promise<ArrayBuffer | null> {
  const res = await fetchAsset(`/vfs/${path.toLowerCase()}`);
  return res.ok ? res.arrayBuffer() : null;
}
