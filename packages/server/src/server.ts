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
 *      GW_ASSET_BASE (where clients load /vfs + /build from; default '' = GW_ASSETS through this server).
 *        Either a bundle published by tools/deploy/publish.ts (has asset-manifest.json) or a plain
 *        mirror of the generals-assets folder: any static host, or another game server.
 *      GW_CORS (Access-Control-Allow-Origin for /vfs + /build, so other game servers can use this one
 *        as their asset base; default '*', '' disables)
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { homedir } from 'node:os';
import { brotliCompressSync, constants as zlib } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  Bin,
  ByteReader,
  DEFAULT_STARTING_MONEY,
  FACTION_CHOICES,
  FACTIONS,
  MAX_PLAYERS,
  PLAYER_COLORS,
  STARTING_MONEY_CHOICES,
  TURN_MS,
  decodeCommand,
  encodeCommand,
  encodeHistoryFrame,
  encodePingFrame,
  encodeTurnFrame,
  type ClientMessage,
  type FactionChoice,
  type MapInfo,
  type PlayerSetup,
  type RawCommand,
  type RoomState,
  type RoomSummary,
  type ServerMessage,
} from '@gw/protocol/index.ts';

const PORT = Number(process.argv[process.argv.indexOf('--port') + 1]) || Number(process.env.PORT) || 8080;
const ASSETS = process.env.GW_ASSETS ?? join(homedir(), 'Documents/generals-assets');
const DEFAULT_MAP = process.env.GW_MAP ?? 'tournament-desert';
const MAP_FILTER = process.env.GW_MAPS?.split(',').map((m) => m.trim()).filter(Boolean);
const CLIENT_DIST = join(import.meta.dirname, '../../client/dist');
/** Asset base URL clients load /vfs and /build from (published bundle or plain mirror); '' = serve GW_ASSETS locally. */
const ASSET_BASE = ((process.argv.includes('--asset-base') ? process.argv[process.argv.indexOf('--asset-base') + 1] : undefined) ?? process.env.GW_ASSET_BASE ?? '').replace(/\/+$/, '');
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
// Clients, rooms and the lockstep relay
// ---------------------------------------------------------------------------------------

interface Client {
  socket: WebSocket;
  name: string;
  room: Room | undefined;
  /** Round trip (ms) from the last ping. */
  ping: number;
}

interface Seat {
  client: Client | undefined;
  name: string;
  faction: FactionChoice;
  color: number;
  team: number;
  ready: boolean;
  loaded: boolean;
  /** Reconnect secret handed out in `start`. */
  token: string;
  /** When the socket dropped mid-game (ms), for the reconnect grace period. */
  awaySince: number | undefined;
  /** Player slot in the running game (seats are compacted at start). */
  gameSlot: number;
}

/** How long a disconnected player's seat is kept during a match. */
const REJOIN_GRACE_MS = 60_000;
const PING_MS = 2000;
/** A command frame larger than this is rejected (a move with thousands of ids is still far below). */
const MAX_COMMAND_BYTES = 16 * 1024;

const clients = new Set<Client>();
const rooms = new Map<string, Room>();
const serverEpoch = Date.now();

function isOpen(socket: WebSocket | undefined): socket is WebSocket {
  return socket !== undefined && socket.readyState === socket.OPEN;
}

function send(client: Client | undefined, msg: ServerMessage): void {
  if (client && isOpen(client.socket)) client.socket.send(JSON.stringify(msg));
}

function sendBinary(client: Client | undefined, bytes: Uint8Array): void {
  if (client && isOpen(client.socket)) client.socket.send(bytes, { binary: true });
}

function roomList(): RoomSummary[] {
  return [...rooms.values()].map((r) => ({ id: r.id, name: r.name, map: r.map, players: r.occupied().length, max: r.max, started: r.started }));
}

/** Everyone in the game browser (not in a room) gets the new list. */
function broadcastRooms(): void {
  const text = JSON.stringify({ t: 'rooms', rooms: roomList() } satisfies ServerMessage);
  for (const c of clients) if (!c.room && isOpen(c.socket)) c.socket.send(text);
}

class Room {
  readonly id = randomUUID().slice(0, 8);
  name: string;
  map: string;
  money = DEFAULT_STARTING_MONEY;
  max: number;
  seats: Array<Seat | undefined>;
  host = 0;
  started = false;
  private turn = 0;
  private pending: RawCommand[] = [];
  private timer: NodeJS.Timeout | undefined;
  private startInfo: { seed: number; players: PlayerSetup[] } | undefined;
  /** Turns that carried commands, for replay on rejoin. */
  private history: Array<{ n: number; cmds: RawCommand[] }> = [];
  private readonly hashes = new Map<number, Map<number, number>>();

  constructor(name: string, map: MapInfo) {
    this.name = name;
    this.map = map.slug;
    this.max = map.players;
    this.seats = new Array<Seat | undefined>(this.max).fill(undefined);
  }

  occupied(): Seat[] {
    return this.seats.filter((s): s is Seat => s !== undefined);
  }

  slotOf(client: Client): number {
    return this.seats.findIndex((s) => s?.client === client);
  }

  state(): RoomState {
    return {
      id: this.id,
      name: this.name,
      map: this.map,
      max: this.max,
      money: this.money,
      host: this.host,
      seats: this.seats.flatMap((s, slot) => (s ? [{ slot, name: s.name, faction: s.faction, color: s.color, team: s.team, ready: s.ready, ping: s.client?.ping ?? 0 }] : [])),
    };
  }

  /** Every member gets the room (with their own seat index). */
  broadcastState(): void {
    const state = this.state();
    this.seats.forEach((s, slot) => send(s?.client, { t: 'room', room: state, you: slot }));
  }

  broadcast(msg: ServerMessage): void {
    const text = JSON.stringify(msg);
    for (const s of this.seats) if (s?.client && isOpen(s.client.socket)) s.client.socket.send(text);
  }

  private broadcastBinary(bytes: Uint8Array): void {
    for (const s of this.seats) if (s?.client && isOpen(s.client.socket)) s.client.socket.send(bytes, { binary: true });
  }

  /** A free colour for a new seat (colours are unique within a room). */
  private freeColor(): number {
    const used = new Set(this.occupied().map((s) => s.color));
    return PLAYER_COLORS.findIndex((_, i) => !used.has(i));
  }

  add(client: Client): boolean {
    const slot = this.seats.findIndex((s) => !s);
    if (slot < 0 || this.started) return false;
    this.seats[slot] = { client, name: client.name, faction: 'Random', color: this.freeColor(), team: 0, ready: false, loaded: false, token: '', awaySince: undefined, gameSlot: -1 };
    client.room = this;
    if (this.occupied().length === 1) this.host = slot;
    return true;
  }

  /** A member leaves the lobby (the room closes with its last member). */
  remove(client: Client): void {
    const slot = this.slotOf(client);
    client.room = undefined;
    if (slot < 0) return;
    this.seats[slot] = undefined;
    if (this.occupied().length === 0) {
      this.close();
      return;
    }
    if (this.host === slot) this.host = this.seats.findIndex((s) => s !== undefined);
    // Settings changed under everyone's feet: nobody stays ready.
    for (const s of this.occupied()) s.ready = false;
    this.broadcastState();
  }

  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const s of this.occupied()) if (s.client) s.client.room = undefined;
    rooms.delete(this.id);
  }

  updateSeat(client: Client, msg: Extract<ClientMessage, { t: 'seat' }>): void {
    const seat = this.seats[this.slotOf(client)];
    if (!seat || this.started) return;
    if (msg.faction !== undefined && FACTION_CHOICES.includes(msg.faction)) seat.faction = msg.faction;
    if (msg.color !== undefined && Number.isInteger(msg.color) && msg.color >= -1 && msg.color < PLAYER_COLORS.length) {
      if (msg.color === -1 || !this.occupied().some((s) => s !== seat && s.color === msg.color)) seat.color = msg.color;
    }
    if (msg.team !== undefined && Number.isInteger(msg.team) && msg.team >= 0 && msg.team <= 4) seat.team = msg.team;
    seat.ready = false;
    this.broadcastState();
  }

  updateSettings(client: Client, msg: Extract<ClientMessage, { t: 'settings' }>): string | undefined {
    if (this.slotOf(client) !== this.host || this.started) return 'Only the host can change the game settings.';
    if (msg.map !== undefined) {
      const info = mapBySlug(msg.map);
      if (!info) return 'Unknown map.';
      const members = this.occupied();
      if (members.length > info.players) return `${info.name} is for up to ${info.players} players.`;
      // Compact the seats into the new map's slot count, keeping everyone's order.
      const hostSeat = this.seats[this.host];
      this.map = info.slug;
      this.max = info.players;
      this.seats = [...members, ...new Array<Seat | undefined>(info.players - members.length).fill(undefined)];
      this.host = this.seats.indexOf(hostSeat);
    }
    if (msg.money !== undefined && (STARTING_MONEY_CHOICES as readonly number[]).includes(msg.money)) this.money = msg.money;
    for (const s of this.occupied()) s.ready = false;
    this.broadcastState();
    return undefined;
  }

  setReady(client: Client, ready: boolean): void {
    const seat = this.seats[this.slotOf(client)];
    if (!seat || this.started) return;
    seat.ready = ready;
    this.broadcastState();
  }

  /** Host start: everyone ready, at least two players; random picks are resolved here. */
  start(client: Client): string | undefined {
    if (this.started) return undefined;
    if (this.slotOf(client) !== this.host) return 'Only the host can start the game.';
    const members = this.occupied();
    if (members.length < 2) return 'At least two players are needed.';
    if (members.some((s) => !s.ready)) return 'Everyone has to be ready.';
    if (members.every((s) => s.team !== 0 && s.team === members[0]!.team)) return 'Everyone is on the same team.';
    this.started = true;
    this.turn = 0;
    this.pending = [];
    this.history = [];
    this.hashes.clear();
    const seed = (Date.now() ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0;
    const usedColors = new Set(members.map((s) => s.color).filter((c) => c >= 0));
    const freeColors = PLAYER_COLORS.map((_, i) => i).filter((i) => !usedColors.has(i));
    // Start positions are dealt at random, as in the original's "random" start spots.
    const starts = Array.from({ length: this.max }, (_, i) => i + 1).sort(() => Math.random() - 0.5);
    const players: PlayerSetup[] = members.map((s, gameSlot) => {
      s.gameSlot = gameSlot;
      s.loaded = false;
      s.token = randomUUID();
      if (s.color < 0) s.color = freeColors.shift() ?? gameSlot;
      const faction = s.faction === 'Random' ? FACTIONS[Math.floor(Math.random() * FACTIONS.length)]! : s.faction;
      return { slot: gameSlot, name: s.name, faction, color: PLAYER_COLORS[s.color]!, team: s.team, start: starts[gameSlot]!, money: this.money };
    });
    this.startInfo = { seed, players };
    for (const s of members) send(s.client, { t: 'start', seed, map: this.map, players, you: s.gameSlot, token: s.token });
    console.log(`[${this.id}] starting on ${this.map}: ${players.map((p) => `${p.name} (${p.faction})`).join(', ')} seed ${seed}`);
    broadcastRooms();
    return undefined;
  }

  loaded(client: Client): void {
    const seat = this.seats[this.slotOf(client)];
    if (!seat || !this.started) return;
    seat.loaded = true;
    if (!this.timer && this.occupied().every((s) => s.loaded || !s.client)) {
      this.broadcast({ t: 'go' });
      this.timer = setInterval(() => this.tick(), TURN_MS / SPEED);
    }
  }

  command(client: Client, bytes: Uint8Array): void {
    const seat = this.seats[this.slotOf(client)];
    if (!seat || !this.timer || bytes.length > MAX_COMMAND_BYTES) return;
    try {
      // Validate before relaying: one malformed frame must not break everyone's decoder.
      decodeCommand(new ByteReader(bytes));
    } catch {
      return;
    }
    this.pending.push({ slot: seat.gameSlot, bytes: bytes.slice() });
  }

  private tick(): void {
    const cmds = this.pending;
    this.pending = [];
    if (cmds.length) this.history.push({ n: this.turn, cmds });
    this.broadcastBinary(encodeTurnFrame(this.turn++, cmds));
    // Forfeit players who stayed away past the grace period.
    const now = Date.now();
    for (const s of this.occupied()) {
      if (s.awaySince !== undefined && now - s.awaySince > REJOIN_GRACE_MS) {
        this.seats[this.seats.indexOf(s)] = undefined;
        // Network::destroyPlayer: MSG_SELF_DESTRUCT(FALSE) for the player, inside the lockstep
        // stream so every client applies it on the same frame.
        this.pending.push({ slot: s.gameSlot, bytes: encodeCommand({ t: 'selfDestruct' }) });
        this.broadcast({ t: 'left', slot: s.gameSlot });
        console.log(`[${this.id}] player ${s.gameSlot} did not come back`);
      }
    }
    if (this.occupied().every((s) => !s.client || !isOpen(s.client.socket))) this.close();
  }

  recordHash(client: Client, frame: number, hash: number): void {
    const seat = this.seats[this.slotOf(client)];
    if (!seat || !this.started) return;
    let byFrame = this.hashes.get(frame);
    if (!byFrame) {
      byFrame = new Map();
      this.hashes.set(frame, byFrame);
    }
    byFrame.set(seat.gameSlot, hash);
    const live = this.occupied().filter((s) => s.client && isOpen(s.client.socket)).length;
    if (byFrame.size >= live) {
      const values = [...byFrame.values()];
      if (values.some((v) => v !== values[0])) {
        console.warn(`[${this.id}] DESYNC at frame ${frame}: ${JSON.stringify([...byFrame])}`);
        this.broadcast({ t: 'desync', frame });
      }
      this.hashes.delete(frame);
    }
    // Drop stale entries (a player who reconnects never reports frames it replayed silently).
    if (this.hashes.size > 200) for (const key of [...this.hashes.keys()].slice(0, this.hashes.size - 200)) this.hashes.delete(key);
  }

  /**
   * QuitMenu "Exit Game": the player already sent their MSG_SELF_DESTRUCT(TRUE) through the
   * turn stream; the seat is released without waiting for a reconnect.
   */
  quit(client: Client): void {
    const slot = this.slotOf(client);
    const seat = this.seats[slot];
    if (!seat || !this.started) return;
    this.seats[slot] = undefined;
    client.room = undefined;
    this.broadcast({ t: 'left', slot: seat.gameSlot });
    console.log(`[${this.id}] player ${seat.gameSlot} quit`);
    if (this.occupied().every((s) => !s.client || !isOpen(s.client.socket))) this.close();
  }

  /** A player's socket dropped. In a match the seat is held for the rejoin grace period. */
  disconnected(client: Client): void {
    const slot = this.slotOf(client);
    const seat = this.seats[slot];
    if (!seat) return;
    if (!this.started) {
      this.remove(client);
      broadcastRooms();
      return;
    }
    seat.client = undefined;
    seat.awaySince = Date.now();
    this.broadcast({ t: 'away', slot: seat.gameSlot, seconds: REJOIN_GRACE_MS / 1000 });
    console.log(`[${this.id}] player ${seat.gameSlot} disconnected; holding seat for ${REJOIN_GRACE_MS / 1000}s`);
  }

  /** Reattach a reconnecting player and replay the match so far. */
  rejoin(client: Client, token: string): boolean {
    const seat = this.occupied().find((s) => s.token === token);
    if (!this.started || !seat || !this.startInfo) return false;
    const previous = seat.client;
    seat.client = client;
    seat.awaySince = undefined;
    client.room = this;
    if (previous && previous !== client) previous.socket.close();
    send(client, { t: 'start', seed: this.startInfo.seed, map: this.map, players: this.startInfo.players, you: seat.gameSlot, token: seat.token });
    sendBinary(client, encodeHistoryFrame(this.turn, this.history));
    send(client, { t: 'go' });
    this.broadcast({ t: 'back', slot: seat.gameSlot });
    console.log(`[${this.id}] player ${seat.gameSlot} rejoined at turn ${this.turn}`);
    return true;
  }
}

/** Measure every client's round trip (shown in the lobby). */
setInterval(() => {
  const stamp = Date.now() - serverEpoch;
  const ping = encodePingFrame(Bin.Ping, stamp);
  for (const c of clients) sendBinary(c, ping);
  // Lobby members see each other's connection quality.
  for (const r of rooms.values()) if (!r.started) r.broadcastState();
}, PING_MS);

function onBinary(client: Client, data: Uint8Array): void {
  if (data.length === 0) return;
  const room = client.room;
  switch (data[0]) {
    case Bin.Cmd:
      room?.command(client, data.subarray(1));
      break;
    case Bin.Hash: {
      try {
        const r = new ByteReader(data, 1);
        room?.recordHash(client, r.uv(), r.u32());
      } catch {
        // Malformed hash frames are ignored.
      }
      break;
    }
    case Bin.Pong: {
      try {
        const stamp = new ByteReader(data, 1).uv();
        client.ping = Math.max(0, Date.now() - serverEpoch - stamp);
      } catch {
        // Ignored.
      }
      break;
    }
  }
}

function onMessage(client: Client, msg: ClientMessage): void {
  const room = client.room;
  const fail = (message: string | undefined): void => {
    if (message) send(client, { t: 'error', message });
  };
  switch (msg.t) {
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
      const r = new Room(String(msg.name ?? '').trim().slice(0, 32) || `${client.name}'s Game`, info);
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
      const target = [...rooms.values()].find((r) => r.rejoin(client, String(msg.token)));
      if (!target) send(client, { t: 'norejoin' });
      break;
    }
  }
}

const wss = new WebSocketServer({ server: http, path: '/ws', perMessageDeflate: false, maxPayload: 64 * 1024 });
wss.on('connection', (socket) => {
  // Lockstep messages are tiny and latency-bound: never let Nagle batch them.
  (socket as unknown as { _socket?: { setNoDelay?: (on: boolean) => void } })._socket?.setNoDelay?.(true);
  const client: Client = { socket, name: 'Commander', room: undefined, ping: 0 };
  clients.add(client);
  socket.on('message', (raw, isBinary) => {
    if (isBinary) {
      const data = raw instanceof Buffer ? raw : Buffer.concat(raw as Buffer[]);
      onBinary(client, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      return;
    }
    let msg: ClientMessage;
    try {
      msg = JSON.parse(String(raw)) as ClientMessage;
    } catch {
      return;
    }
    onMessage(client, msg);
  });
  socket.on('close', () => {
    clients.delete(client);
    client.room?.disconnected(client);
  });
});

void refreshMaps().then(() => {
  http.listen(PORT, () => {
    const source = ASSET_BASE ? `asset base ${ASSET_BASE}` : `local ${ASSETS}`;
    console.log(`generals-web server on http://localhost:${PORT}  (assets: ${source}, ${maps.length} maps)`);
  });
});
