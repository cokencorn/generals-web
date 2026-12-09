/**
 * Rooms and the lockstep relay, shared by the lobby process (server.ts) and the game workers
 * (game-worker.ts).
 *
 * A room lives in the lobby process from creation until its host starts the match. With game
 * workers enabled, `start` hands the match to a worker (RoomHost.handoff): the players' browsers
 * open a socket to that worker and `attach` with their seat token, and the worker runs the turn
 * clock. Without workers the same Room object keeps running the match in the lobby process.
 */
import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import {
  Bin,
  ByteReader,
  DEFAULT_STARTING_MONEY,
  FACTION_CHOICES,
  FACTIONS,
  PLAYER_COLORS,
  STARTING_MONEY_CHOICES,
  decodeCommand,
  encodeCommand,
  encodeHistoryFrame,
  encodePingFrame,
  encodeTurnFrame,
  type ClientMessage,
  type CommunicationMessage,
  type CommunicationRequest,
  type FactionChoice,
  type MapInfo,
  type PlayerSetup,
  type RawCommand,
  type RoomState,
  type ServerMessage,
} from '@gw/protocol/index.ts';

export interface Client {
  socket: WebSocket;
  name: string;
  room: Room | undefined;
  /** Round trip (ms) from the last ping. */
  ping: number;
  /** Last chat or beacon (ms), for the flood limit. */
  lastCommunication?: number;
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
  /** The player has been connected to this process at least once (false until a handed-off seat attaches). */
  attached: boolean;
}

/** Everything a game worker needs to run a started match. */
export interface Handoff {
  id: string;
  name: string;
  map: string;
  max: number;
  seed: number;
  players: PlayerSetup[];
  /** Indexed by game slot. Team decides who sees ally chat and beacons. */
  seats: Array<{ name: string; token: string; team: number }>;
}

/** What a room needs from the process it lives in. */
export interface RoomHost {
  /** Turn interval (ms). */
  readonly turnMs: number;
  mapBySlug(slug: string): MapInfo | undefined;
  /** A room was created, filled, started or closed: the game browser list changed. */
  roomsChanged(): void;
  /** The room closed; forget it. */
  closed(room: Room): void;
  /**
   * The host started the match. Returns the WebSocket path of the game worker that takes it
   * over, or undefined to run it in this process.
   */
  handoff?(room: Room, match: Handoff): string | undefined;
}

/** How long a disconnected player's seat is kept during a match. */
export const REJOIN_GRACE_MS = 60_000;
/** How long a worker waits for handed-off players to connect before starting without them. */
const ATTACH_GRACE_MS = 30_000;
/** A command frame larger than this is rejected (a move with thousands of ids is still far below). */
const MAX_COMMAND_BYTES = 16 * 1024;

export function isOpen(socket: WebSocket | undefined): socket is WebSocket {
  return socket !== undefined && socket.readyState === socket.OPEN;
}

export function send(client: Client | undefined, msg: ServerMessage): void {
  if (client && isOpen(client.socket)) client.socket.send(JSON.stringify(msg));
}

export function sendBinary(client: Client | undefined, bytes: Uint8Array): void {
  if (client && isOpen(client.socket)) client.socket.send(bytes, { binary: true });
}

export class Room {
  readonly id: string;
  name: string;
  map: string;
  money = DEFAULT_STARTING_MONEY;
  max: number;
  seats: Array<Seat | undefined>;
  host = 0;
  started = false;
  /** Set when a game worker took the match over: this copy only stays listed in the game browser. */
  handedOff: string | undefined;
  private readonly owner: RoomHost;
  private turn = 0;
  private pending: RawCommand[] = [];
  private timer: NodeJS.Timeout | undefined;
  private startInfo: { seed: number; players: PlayerSetup[] } | undefined;
  /** Turns that carried commands, for replay on rejoin. */
  private history: Array<{ n: number; cmds: RawCommand[] }> = [];
  private readonly beacons = new Map<number, Extract<CommunicationMessage, { t: 'beacon' }>>();
  private readonly hashes = new Map<number, Map<number, number>>();
  /** Until then (ms), a seat that has never attached still holds up the match start. */
  private attachDeadline = 0;
  private attachTimer: NodeJS.Timeout | undefined;
  private closedAlready = false;

  constructor(owner: RoomHost, name: string, map: MapInfo, id = randomUUID().slice(0, 8)) {
    this.owner = owner;
    this.id = id;
    this.name = name;
    this.map = map.slug;
    this.max = map.players;
    this.seats = new Array<Seat | undefined>(this.max).fill(undefined);
  }

  /** A started match handed over from the lobby process; seats wait for their players to attach. */
  static fromHandoff(owner: RoomHost, match: Handoff): Room {
    const room = new Room(owner, match.name, { slug: match.map, name: match.map, players: match.max }, match.id);
    room.seats = match.seats.map((s, gameSlot) => ({
      client: undefined,
      name: s.name,
      faction: 'Random',
      color: 0,
      team: s.team,
      ready: true,
      loaded: false,
      token: s.token,
      awaySince: undefined,
      gameSlot,
      attached: false,
    }));
    room.started = true;
    room.startInfo = { seed: match.seed, players: match.players };
    room.attachDeadline = Date.now() + ATTACH_GRACE_MS;
    room.attachTimer = setTimeout(() => {
      // Players who never connected are treated like ones who dropped: their seat is held for the
      // rejoin grace period, and the others start without waiting.
      const now = Date.now();
      for (const s of room.occupied()) if (!s.attached && !s.client) s.awaySince ??= now;
      room.checkGo();
    }, ATTACH_GRACE_MS + 100);
    return room;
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

  /** Communication uses authenticated seat identity; ally messages never reach opponents. */
  communicate(client: Client, request: CommunicationRequest): void {
    const slot = this.slotOf(client);
    const sender = this.seats[slot];
    if (!sender) return;
    const now = Date.now();
    if (now - (client.lastCommunication ?? 0) < 300) return;
    let message: CommunicationMessage;
    if (request.t === 'chat') {
      if (typeof request.text !== 'string') return;
      const text = request.text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 256);
      if (!text) return;
      message = { t: 'chat', slot: this.started ? sender.gameSlot : slot, name: sender.name, text, allies: request.allies === true };
    } else {
      if (!this.started || !Number.isFinite(request.x) || !Number.isFinite(request.y) || request.x < 0 || request.y < 0 || request.x > 100000 || request.y > 100000) return;
      message = { t: 'beacon', slot: sender.gameSlot, x: request.x, y: request.y, remove: request.remove === true };
    }
    if (message.t === 'beacon') {
      if (message.remove) this.beacons.delete(message.slot);
      else this.beacons.set(message.slot, message);
    }
    client.lastCommunication = now;
    const alliesOnly = message.t === 'beacon' || message.allies;
    for (const seat of this.occupied()) {
      if (!alliesOnly || seat === sender || (sender.team > 0 && seat.team === sender.team)) send(seat.client, message);
    }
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
    this.seats[slot] = { client, name: client.name, faction: 'Random', color: this.freeColor(), team: 0, ready: false, loaded: false, token: '', awaySince: undefined, gameSlot: -1, attached: true };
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
    if (this.closedAlready) return;
    this.closedAlready = true;
    clearInterval(this.timer);
    clearTimeout(this.attachTimer);
    this.timer = undefined;
    for (const s of this.occupied()) if (s.client) s.client.room = undefined;
    this.owner.closed(this);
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
      const info = this.owner.mapBySlug(msg.map);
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
    const ws = this.owner.handoff?.(this, {
      id: this.id,
      name: this.name,
      map: this.map,
      max: this.max,
      seed,
      players,
      seats: members.map((s) => ({ name: s.name, token: s.token, team: s.team })),
    });
    for (const s of members) send(s.client, { t: 'start', seed, map: this.map, players, you: s.gameSlot, token: s.token, ...(ws ? { ws } : {}) });
    if (ws) {
      // The worker owns the match now; this copy only keeps the game browser entry until it ends.
      this.handedOff = ws;
      for (const s of members) {
        if (s.client) s.client.room = undefined;
        s.client = undefined;
      }
    }
    console.log(`[${this.id}] starting on ${this.map}${ws ? ` (${ws})` : ''}: ${players.map((p) => `${p.name} (${p.faction})`).join(', ')} seed ${seed}`);
    this.owner.roomsChanged();
    return undefined;
  }

  /**
   * Starts the turn clock once every seat has loaded, or is empty: a player who dropped, or (for a
   * handed-off match) one who has not connected by the attach deadline.
   */
  private checkGo(): void {
    if (this.timer || !this.started || this.handedOff || this.closedAlready) return;
    const waiting = this.occupied().some((s) => !s.loaded && (s.client || (!s.attached && Date.now() < this.attachDeadline)));
    if (waiting) return;
    clearTimeout(this.attachTimer);
    this.broadcast({ t: 'go' });
    this.timer = setInterval(() => this.tick(), this.owner.turnMs);
  }

  loaded(client: Client): void {
    const seat = this.seats[this.slotOf(client)];
    if (!seat || !this.started) return;
    seat.loaded = true;
    this.checkGo();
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
    else this.checkGo();
  }

  /** A player's socket dropped. In a match the seat is held for the rejoin grace period. */
  disconnected(client: Client): void {
    const slot = this.slotOf(client);
    const seat = this.seats[slot];
    if (!seat) return;
    if (!this.started) {
      this.remove(client);
      this.owner.roomsChanged();
      return;
    }
    seat.client = undefined;
    seat.awaySince = Date.now();
    this.broadcast({ t: 'away', slot: seat.gameSlot, seconds: REJOIN_GRACE_MS / 1000 });
    console.log(`[${this.id}] player ${seat.gameSlot} disconnected; holding seat for ${REJOIN_GRACE_MS / 1000}s`);
    // Still loading: the others no longer wait for this player.
    this.checkGo();
  }

  /**
   * A handed-off player connects to the worker for the first time. Before the match runs the seat
   * is just bound (the client sends `loaded` when ready); once it runs, this is a rejoin.
   */
  attach(client: Client, token: string): boolean {
    const seat = this.occupied().find((s) => s.token === token);
    if (!this.started || this.handedOff || !seat || !this.startInfo) return false;
    if (this.timer) return this.rejoin(client, token);
    const previous = seat.client;
    seat.client = client;
    seat.attached = true;
    seat.awaySince = undefined;
    client.room = this;
    if (previous && previous !== client) previous.socket.close();
    return true;
  }

  /** Reattach a reconnecting player and replay the match so far. */
  rejoin(client: Client, token: string): boolean {
    const seat = this.occupied().find((s) => s.token === token);
    if (!this.started || this.handedOff || !seat || !this.startInfo) return false;
    const previous = seat.client;
    seat.client = client;
    seat.attached = true;
    seat.awaySince = undefined;
    client.room = this;
    if (previous && previous !== client) previous.socket.close();
    send(client, { t: 'start', seed: this.startInfo.seed, map: this.map, players: this.startInfo.players, you: seat.gameSlot, token: seat.token });
    sendBinary(client, encodeHistoryFrame(this.turn, this.history));
    for (const [slot, beacon] of this.beacons) {
      const author = this.startInfo.players[slot];
      if (slot === seat.gameSlot || (seat.team > 0 && author?.team === seat.team)) send(client, beacon);
    }
    send(client, { t: 'go' });
    this.broadcast({ t: 'back', slot: seat.gameSlot });
    console.log(`[${this.id}] player ${seat.gameSlot} rejoined at turn ${this.turn}`);
    return true;
  }
}

/**
 * Wires a new WebSocket into a process's client set: binary frames (commands, hashes, pongs) go to
 * the client's room, JSON messages to `onMessage`, and a dropped socket leaves its room.
 */
export function acceptClient(socket: WebSocket, clients: Set<Client>, onMessage: (client: Client, msg: ClientMessage) => void): Client {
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
  return client;
}

const processEpoch = Date.now();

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
        client.ping = Math.max(0, Date.now() - processEpoch - stamp);
      } catch {
        // Ignored.
      }
      break;
    }
  }
}

/** Sends every client a ping (its pong updates `client.ping`). */
export function pingClients(clients: Iterable<Client>): void {
  const ping = encodePingFrame(Bin.Ping, Date.now() - processEpoch);
  for (const c of clients) sendBinary(c, ping);
}
