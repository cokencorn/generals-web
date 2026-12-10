/**
 * Node game server: static client + game data, a game browser with rooms, and the lockstep relay.
 *
 * The server never simulates. In each running room it collects the players' commands (as
 * opaque binary), stamps them into numbered turns at a fixed cadence and broadcasts every
 * turn to the room, whose clients run the deterministic sim locally. Clients report state
 * hashes; a mismatch is a desync.
 *
 * Usage: node packages/server/src/server.ts [--port 8080] [--asset-base https://assets.example.com]
 * Env: GW_ASSETS (default ~/Documents/generals-assets), GW_MAP (default map for new rooms),
 *      GW_MAPS (comma-separated map slugs offered in the lobby; default every converted map),
 *      GW_ASSET_BASE (where clients load /vfs + /build from; '' = GW_ASSETS through this server.
 *        Default: '' when the GW_ASSETS folder exists, else the project's asset host DEFAULT_ASSET_BASE).
 *        Either a bundle published by tools/deploy/publish.ts (has asset-manifest.json) or a plain
 *        mirror of the generals-assets folder: any static host, or another game server.
 *      GW_CORS (Access-Control-Allow-Origin for /vfs + /build, so other game servers can use this one
 *        as their asset base; default '*', '' disables)
 *      GW_WORKERS (game worker processes that run started matches, one per core; default CPU cores - 1,
 *        at most 8; 0 runs matches in this process)
 *
 * This process serves HTTP, the game data and the lobby (rooms until they start). Started matches
 * run in game workers (game-worker.ts); see "Game workers" below.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { availableParallelism, homedir } from 'node:os';
import { brotliCompressSync, constants as zlib } from 'node:zlib';
import { fork, type ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { DEFAULT_ASSET_BASE, MAX_PLAYERS, TURN_MS, type ClientMessage, type MapInfo, type RoomSummary, type ServerMessage } from '@gw/protocol/index.ts';
import { Room, acceptClient, isOpen, pingClients, send, type Client, type RoomHost } from './room.ts';
import type { FromWorker, ToWorker } from './game-worker.ts';

const PORT = Number(process.argv[process.argv.indexOf('--port') + 1]) || Number(process.env.PORT) || 8080;
const ASSETS = process.env.GW_ASSETS ?? join(homedir(), 'Documents/generals-assets');
const DEFAULT_MAP = process.env.GW_MAP ?? 'tournament-desert';
const MAP_FILTER = process.env.GW_MAPS?.split(',').map((m) => m.trim()).filter(Boolean);
const CLIENT_DIST = join(import.meta.dirname, '../../client/dist');
/**
 * Asset base URL clients load /vfs and /build from (published bundle or plain mirror); '' = serve GW_ASSETS
 * locally. Without either setting and without a local asset folder, the project's asset host.
 */
const ASSET_BASE = (
  (process.argv.includes('--asset-base') ? process.argv[process.argv.indexOf('--asset-base') + 1] : undefined) ??
  process.env.GW_ASSET_BASE ??
  (existsSync(ASSETS) ? '' : DEFAULT_ASSET_BASE)
).replace(/\/+$/, '');
const CORS = process.env.GW_CORS ?? '*';
/** Dev-only: run the turn clock faster (e.g. GW_SPEED=4) to test long matches quickly. */
const SPEED = Math.max(0.25, Number(process.env.GW_SPEED) || 1);

// ---------------------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------------------

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ktx2': 'image/ktx2',
  '.webm': 'audio/webm',
};
/** Brotli cache for compressible pipeline output (rules, maps). */
const brotliCache = new Map<string, Buffer>();

function serveFile(req: IncomingMessage, res: ServerResponse, file: string, immutable: boolean): void {
  const type = MIME[extname(file)] ?? 'application/octet-stream';
  const stat = statSync(file);
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
  // Weak validators (shared by the br and identity bodies) make `no-cache` revalidate with a 304 instead of re-downloading rebuilt output
  // (textures, audio) on every load.
  const etag = `W/"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
  res.setHeader('ETag', etag);
  if (req.headers['if-none-match'] === etag) {
    res.statusCode = 304;
    res.end();
    return;
  }
  // .ktx2 (BasisLZ / Zstd) and .webm (Opus) are already compressed: sent as-is.
  const compressible = /\.(json|bin|js|css|html)$/.test(file) && stat.size > 1024;
  if (compressible) {
    res.setHeader('Vary', 'Accept-Encoding');
  }
  if (compressible && /\bbr\b/.test(String(req.headers['accept-encoding']))) {
    // Keyed by the ETag too: a rebuilt file must never be answered with its old compressed body.
    const key = `${file}|${etag}`;
    let body = brotliCache.get(key);
    if (!body) {
      body = brotliCompressSync(readFileSync(file), { params: { [zlib.BROTLI_PARAM_QUALITY]: 9 } });
      for (const k of brotliCache.keys()) if (k.startsWith(`${file}|`)) brotliCache.delete(k);
      brotliCache.set(key, body);
    }
    res.setHeader('Content-Encoding', 'br');
    res.end(body);
    return;
  }
  createReadStream(file).pipe(res);
}

const http = createServer((req, res) => {
  const url = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
  if (url === '/config.json') {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-cache');
    return res.end(JSON.stringify({ assetBase: ASSET_BASE }));
  }
  const data = /^\/(vfs|build)\/(.+)$/.exec(url);
  // Clients of another game server probe /asset-manifest.json here too; its 404 must be readable cross-origin.
  if (CORS && (data || url === '/asset-manifest.json')) res.setHeader('Access-Control-Allow-Origin', CORS);
  if (data) {
    const root = join(ASSETS, data[1]!);
    const file = normalize(join(root, data[2]!.toLowerCase()));
    if (file.startsWith(root) && existsSync(file) && statSync(file).isFile()) {
      // Extracted game files never change; pipeline output may be rebuilt.
      return serveFile(req, res, file, data[1] === 'vfs');
    }
    res.statusCode = 404;
    return res.end();
  }
  const clientFile = normalize(join(CLIENT_DIST, url === '/' ? 'index.html' : url));
  if (clientFile.startsWith(CLIENT_DIST) && existsSync(clientFile) && statSync(clientFile).isFile()) {
    return serveFile(req, res, clientFile, url.startsWith('/assets/'));
  }
  res.statusCode = 404;
  res.end('Not found (run `npm run build` for the client, or use the Vite dev server)');
});

// ---------------------------------------------------------------------------------------
// Maps
// ---------------------------------------------------------------------------------------

const MAPS_DIR = join(ASSETS, 'build/maps');
const mapInfoCache = new Map<string, { mtime: number; info: MapInfo }>();

/** "tournament-desert" → "Tournament Desert". */
function mapTitle(slug: string): string {
  return slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Converted maps with their start-position counts (re-read only when a map.json changes). */
function listMaps(): MapInfo[] {
  if (!existsSync(MAPS_DIR)) return [];
  const out: MapInfo[] = [];
  for (const slug of readdirSync(MAPS_DIR).sort()) {
    if (MAP_FILTER && !MAP_FILTER.includes(slug)) continue;
    const file = join(MAPS_DIR, slug, 'map.json');
    if (!existsSync(file) || !existsSync(join(MAPS_DIR, slug, 'tiles.bin'))) continue;
    const mtime = statSync(file).mtimeMs;
    let cached = mapInfoCache.get(slug);
    if (!cached || cached.mtime !== mtime) {
      try {
        const json = JSON.parse(readFileSync(file, 'utf8')) as { objects?: Array<{ props?: { waypointName?: string } }> };
        const starts = new Set((json.objects ?? []).map((o) => /^Player_(\d+)_Start$/.exec(o.props?.waypointName ?? '')?.[1]).filter(Boolean));
        cached = { mtime, info: { slug, name: mapTitle(slug), players: Math.min(MAX_PLAYERS, starts.size) } };
        mapInfoCache.set(slug, cached);
      } catch {
        continue;
      }
    }
    if (cached.info.players >= 2) out.push(cached.info);
  }
  return out;
}

/**
 * Maps from the asset base's build/maps/index.json (written by build-map.ts), resolved through
 * asset-manifest.json when the base is a published bundle. Failures keep the previous list.
 */
async function fetchRemoteMaps(): Promise<MapInfo[] | undefined> {
  try {
    let indexUrl = `${ASSET_BASE}/build/maps/index.json`;
    const manifest = await fetch(`${ASSET_BASE}/asset-manifest.json`, { signal: AbortSignal.timeout(10_000) });
    if (manifest.ok) {
      const hashed = ((await manifest.json()) as { files: Record<string, string> }).files['build/maps/index.json'];
      if (!hashed) throw new Error('build/maps/index.json is not in asset-manifest.json (re-run assets:map, then publish)');
      indexUrl = `${ASSET_BASE}/${hashed}`;
    }
    const res = await fetch(indexUrl, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`${indexUrl}: HTTP ${res.status} (re-run assets:map to write it)`);
    const index = (await res.json()) as { maps: Array<{ slug: string; starts: number }> };
    return index.maps
      .map((m) => ({ slug: m.slug, name: mapTitle(m.slug), players: Math.min(MAX_PLAYERS, m.starts) }))
      .filter((m) => m.players >= 2 && (!MAP_FILTER || MAP_FILTER.includes(m.slug)));
  } catch (err) {
    console.warn(`[maps] could not read the map list from ${ASSET_BASE}: ${String(err)}`);
    return undefined;
  }
}

let maps = ASSET_BASE ? [] : listMaps();
/** Earliest time the remote map list may be fetched again. */
let nextRemoteRefresh = 0;

/**
 * Re-reads the map list: from disk when serving locally; from the asset base at most once a minute
 * otherwise, retried after a few seconds when it failed (e.g. the asset host was still starting).
 */
async function refreshMaps(): Promise<void> {
  if (!ASSET_BASE) {
    maps = listMaps();
    return;
  }
  if (Date.now() < nextRemoteRefresh) return;
  nextRemoteRefresh = Date.now() + 60_000;
  const remote = await fetchRemoteMaps();
  if (remote) {
    maps = remote;
  } else {
    nextRemoteRefresh = Date.now() + 5_000;
  }
}
const mapBySlug = (slug: string): MapInfo | undefined => maps.find((m) => m.slug === slug);

// ---------------------------------------------------------------------------------------
// Game workers
// ---------------------------------------------------------------------------------------

/**
 * Started matches run in forked game workers, one per extra CPU core, so relaying turns scales past
 * one core. The browser's game socket (/ws/<n>) is upgraded here and its file descriptor handed to
 * worker n, which then owns the connection. GW_WORKERS=0 runs matches in this process.
 */
interface Worker {
  index: number;
  child: ChildProcess;
  /** Players in matches running there (for picking the least loaded worker). */
  players: number;
  rooms: Set<string>;
}

const WORKER_COUNT = Math.max(0, Math.min(64, Number(process.env.GW_WORKERS ?? Math.min(8, availableParallelism() - 1)) || 0));
const workers: Array<Worker | undefined> = [];
/** Worker index of each handed-off room, and its player count. */
const handedOff = new Map<string, { worker: number; players: number }>();

function spawnWorker(index: number): void {
  // --watch belongs to the lobby process (it restarts the whole tree).
  const execArgv = process.execArgv.filter((a) => !a.startsWith('--watch'));
  const child = fork(join(import.meta.dirname, 'game-worker.ts'), [], { execArgv, env: { ...process.env, GW_WORKER_INDEX: String(index) } });
  const worker: Worker = { index, child, players: 0, rooms: new Set() };
  workers[index] = worker;
  child.on('message', (msg: FromWorker) => {
    if (msg.t === 'closed') {
      worker.rooms.delete(msg.id);
      const entry = handedOff.get(msg.id);
      if (entry) worker.players -= entry.players;
      handedOff.delete(msg.id);
      rooms.get(msg.id)?.close();
    }
  });
  child.on('exit', (code, signal) => {
    if (workers[index] !== worker) return;
    workers[index] = undefined;
    console.error(`game worker ${index} exited (${signal ?? code}); closing its ${worker.rooms.size} match(es) and restarting it`);
    for (const id of worker.rooms) {
      handedOff.delete(id);
      rooms.get(id)?.close();
    }
    setTimeout(() => spawnWorker(index), 1000);
  });
}

/** Least loaded live worker, or undefined to run the match in this process. */
function pickWorker(): Worker | undefined {
  let best: Worker | undefined;
  for (const w of workers) if (w?.child.connected && (!best || w.players < best.players)) best = w;
  return best;
}

// ---------------------------------------------------------------------------------------
// Lobby
// ---------------------------------------------------------------------------------------

const PING_MS = 2000;
const clients = new Set<Client>();
const rooms = new Map<string, Room>();

function roomList(): RoomSummary[] {
  return [...rooms.values()].map((r) => ({ id: r.id, name: r.name, map: r.map, players: r.occupied().length, max: r.max, started: r.started }));
}

/** Everyone in the game browser (not in a room) gets the new list. */
function broadcastRooms(): void {
  const text = JSON.stringify({ t: 'rooms', rooms: roomList() } satisfies ServerMessage);
  for (const c of clients) if (!c.room && isOpen(c.socket)) c.socket.send(text);
}

const host: RoomHost = {
  turnMs: TURN_MS / SPEED,
  mapBySlug: (slug) => mapBySlug(slug),
  roomsChanged: broadcastRooms,
  closed(room) {
    if (rooms.delete(room.id)) broadcastRooms();
  },
  handoff(room, match) {
    const worker = pickWorker();
    if (!worker) return undefined;
    worker.child.send({ t: 'room', match } satisfies ToWorker);
    worker.rooms.add(room.id);
    worker.players += match.players.length;
    handedOff.set(room.id, { worker: worker.index, players: match.players.length });
    return `/ws/${worker.index}`;
  },
};

/** Measure every client's round trip (shown in the lobby); lobby members see each other's. */
setInterval(() => {
  pingClients(clients);
  for (const r of rooms.values()) if (!r.started) r.broadcastState();
}, PING_MS);

function onMessage(client: Client, msg: ClientMessage): void {
  const room = client.room;
  const fail = (message: string | undefined): void => {
    if (message) send(client, { t: 'error', message });
  };
  switch (msg.t) {
    case 'chat':
    case 'beacon':
      room?.communicate(client, msg);
      break;
    case 'hello':
      client.name = String(msg.name ?? '').trim().slice(0, 24) || 'Commander';
      void refreshMaps().then(() => {
        send(client, { t: 'maps', maps });
        send(client, { t: 'rooms', rooms: roomList() });
      });
      break;
    case 'create': {
      if (room) room.remove(client);
      const info = mapBySlug(msg.map) ?? mapBySlug(DEFAULT_MAP) ?? maps[0];
      if (!info) return fail('No maps are available on this server.');
      const r = new Room(host, String(msg.name ?? '').trim().slice(0, 32) || `${client.name}'s Game`, info);
      rooms.set(r.id, r);
      r.add(client);
      r.broadcastState();
      broadcastRooms();
      break;
    }
    case 'joinRoom': {
      const target = rooms.get(String(msg.id));
      if (!target) return fail('That game is gone.');
      if (target === room) return;
      if (room) room.remove(client);
      if (!target.add(client)) return fail(target.started ? 'That game has already started.' : 'That game is full.');
      target.broadcastState();
      broadcastRooms();
      break;
    }
    case 'leaveRoom':
      if (room?.started) {
        room.quit(client);
        break;
      }
      if (room && !room.started) {
        room.remove(client);
        send(client, { t: 'room', room: null, you: -1 });
        send(client, { t: 'rooms', rooms: roomList() });
        broadcastRooms();
      }
      break;
    case 'seat':
      room?.updateSeat(client, msg);
      break;
    case 'settings':
      if (room) {
        fail(room.updateSettings(client, msg));
        broadcastRooms();
      }
      break;
    case 'ready':
      room?.setReady(client, Boolean(msg.ready));
      break;
    case 'start':
      if (room) fail(room.start(client));
      break;
    case 'loaded':
      room?.loaded(client);
      break;
    case 'rejoin': {
      // Matches run here only without workers; a worker's players rejoin on its own socket.
      const target = [...rooms.values()].find((r) => r.rejoin(client, String(msg.token)));
      if (!target) send(client, { t: 'norejoin' });
      break;
    }
  }
}

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });
wss.on('connection', (socket) => acceptClient(socket, clients, onMessage));

http.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
  const path = (req.url ?? '').split('?')[0];
  if (path === '/ws') {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    return;
  }
  const worker = /^\/ws\/(\d+)$/.exec(path ?? '') && workers[Number(path!.slice(4))];
  if (worker?.child.connected) {
    // The worker completes the handshake on the same TCP socket; nothing more passes through here.
    worker.child.send(
      { t: 'upgrade', req: { method: req.method ?? 'GET', url: req.url ?? '', headers: req.headers }, head: head.toString('base64') } satisfies ToWorker,
      socket as Socket,
    );
    return;
  }
  socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
});

for (let i = 0; i < WORKER_COUNT; i++) spawnWorker(i);

void refreshMaps().then(() => {
  http.listen(PORT, () => {
    const source = ASSET_BASE ? `asset base ${ASSET_BASE}` : `local ${ASSETS}`;
    const games = WORKER_COUNT ? `${WORKER_COUNT} game workers` : 'matches in this process';
    console.log(`generals-web server on http://localhost:${PORT}  (assets: ${source}, ${maps.length} maps, ${games})`);
  });
});
