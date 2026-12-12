/**
 * Fetch helpers for game data. `/vfs/*` = extracted game files, `/build/*` = pipeline output.
 *
 * Where the data comes from is set by an asset base: the page's `/config.json` (served from
 * GW_ASSET_BASE by the Node server and the Vite dev server) or, in Vite dev only, the `?assetBase=`
 * URL parameter. A player can replace the server's choice with their own CDN from the lobby (stored in
 * this browser only, see setAssetOverride). Three modes:
 *   - no asset base:          same-origin `/vfs/...` and `/build/...`
 *   - published CDN bundle:   `<assetBase>/asset-manifest.json` exists (tools/deploy/publish.ts) and maps
 *                             logical paths to content-hashed files; a manifest miss stays same-origin
 *   - plain mirror:           no manifest; `/vfs/x` → `<assetBase>/vfs/x` (any static host of the
 *                             generals-assets folder, or another game server)
 */

interface AssetConfig {
  /** Asset base URL without trailing slash, or '' for same-origin. */
  assetBase: string;
  /**
   * Published bundle: logical path without leading slash (e.g. 'vfs/art/w3d/avleopard.w3d') → file
   * relative to assetBase. null with a non-empty assetBase means a plain mirror.
   */
  files: Record<string, string> | null;
}

/** What the lobby shows about where game data comes from. */
export interface AssetSourceInfo {
  /** Asset base in use, '' for this server. */
  assetBase: string;
  /** The game server's own choice (from /config.json), '' for itself. */
  serverDefault: string;
  /** True when the player chose this source in the lobby. */
  custom: boolean;
  /** bundle: hashed CDN set; mirror: plain copy; local: this server; unreachable: no answer or no CORS. */
  status: 'bundle' | 'mirror' | 'local' | 'unreachable';
}

const OVERRIDE_KEY = 'gw.assetBase';

function storedOverride(): string {
  try {
    return localStorage.getItem(OVERRIDE_KEY) ?? '';
  } catch {
    return '';
  }
}

/**
 * Uses another asset host (a CDN, or another game server) in this browser, or the server's choice
 * again with null, then reloads the page so every asset comes from the new source.
 */
export function setAssetOverride(url: string | null): void {
  try {
    if (url) localStorage.setItem(OVERRIDE_KEY, url.trim().replace(/\/+$/, ''));
    else localStorage.removeItem(OVERRIDE_KEY);
  } catch {
    // Storage blocked: nothing to change.
  }
  location.reload();
}

let sourceInfo: AssetSourceInfo | null = null;

/** Where game data comes from, for the lobby. */
export async function assetSourceInfo(): Promise<AssetSourceInfo> {
  config ??= loadConfig();
  await config;
  return sourceInfo!;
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
  let serverDefault = '';
  try {
    const res = await fetch('/config.json', { cache: 'no-cache' });
    if (res.ok && res.headers.get('content-type')?.includes('json')) {
      serverDefault = String(((await res.json()) as { assetBase?: unknown }).assetBase ?? '').replace(/\/+$/, '');
    }
  } catch {
    // No config endpoint: same-origin assets.
  }
  const override = (import.meta.env.DEV && new URLSearchParams(location.search).get('assetBase')) || storedOverride();
  const assetBase = (override || serverDefault).replace(/\/+$/, '');
  let files: Record<string, string> | null = null;
  let status: AssetSourceInfo['status'] = assetBase ? 'unreachable' : 'local';
  if (assetBase) {
    try {
      const res = await fetch(`${assetBase}/asset-manifest.json`, { cache: 'no-cache' });
      if (res.ok) {
        files = ((await res.json()) as AssetManifestJson).files;
        status = 'bundle';
      } else {
        status = 'mirror';
        console.info(`[data] no asset manifest at ${assetBase} (HTTP ${res.status}): using it as a plain mirror`);
      }
    } catch (err) {
      // Usually CORS or an unreachable host; every asset request will fail the same way, so say so once.
      console.warn(`[data] asset base ${assetBase} unreachable (${String(err)}); check the URL and that it sends CORS headers`);
    }
  }
  sourceInfo = { assetBase, serverDefault, custom: !!override && override.replace(/\/+$/, '') !== serverDefault, status };
  resolvedConfig = { assetBase, files };
  return resolvedConfig;
}

/** Loads the asset configuration once; call early to overlap it with other startup work. */
export function initAssets(): Promise<void> {
  config ??= loadConfig();
  return config.then(() => undefined);
}

function resolveWith(cfg: AssetConfig | null, url: string): string {
  if (!cfg?.assetBase || !/^\/(vfs|build)\//.test(url)) {
    return url;
  }
  if (!cfg.files) {
    return `${cfg.assetBase}${url.toLowerCase()}`;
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
