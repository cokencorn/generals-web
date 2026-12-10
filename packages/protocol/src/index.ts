/**
 * Wire protocol between browser clients and the Node lockstep server over one WebSocket.
 *
 * Lobby traffic (rare) is JSON text. The lockstep hot path — commands, turns, hashes — is
 * compact binary (see codec.ts): only inputs travel, so bandwidth depends on how often
 * players click, not on how many units exist.
 *
 * Flow: hello → game browser (`rooms`) → create/join a room → seats + ready → host starts →
 * `start` → clients load and send `loaded` → `go` → the server emits a turn every TURN_MS
 * with every command received since the previous one; clients run TURN_FRAMES sim frames
 * per turn and report state hashes.
 */

/** Sim frames per network turn (30 Hz sim → a turn every ~133 ms). */
export const TURN_FRAMES = 4;
export const TURN_MS = Math.round((TURN_FRAMES * 1000) / 30);
/** Clients report their state hash every N turns. */
export const HASH_EVERY_TURNS = 5;

export const FACTIONS = ['FactionAmerica', 'FactionChina', 'FactionGLA'] as const;
export type Faction = (typeof FACTIONS)[number];

export type GuardMode = 'normal' | 'withoutPursuit' | 'air';

/** Gameplay commands. Object ids refer to simulation object ids. */
export type Command =
  | { t: 'move'; ids: number[]; x: number; y: number; attackMove?: boolean }
  | { t: 'attack'; ids: number[]; target: number }
  | { t: 'stop'; ids: number[] }
  | { t: 'waypoint'; ids: number[]; x: number; y: number }
  | { t: 'formation'; ids: number[] }
  /** Guard a ground position, retaining the order after each engagement. */
  | { t: 'guard'; ids: number[]; x: number; y: number; mode: GuardMode }
  | { t: 'build'; id: number; template: string; x: number; y: number; angle: number }
  | { t: 'construct'; ids: number[]; target: number }
  | { t: 'train'; id: number; template: string }
  /** Research a PLAYER_UPGRADE (in a building) or OBJECT_UPGRADE (on that object). */
  | { t: 'upgrade'; id: number; upgrade: string }
  | { t: 'cancel'; id: number; index: number }
  | { t: 'gather'; ids: number[]; target: number }
  /** Board a transport or garrison a building. */
  | { t: 'enter'; ids: number[]; target: number }
  | { t: 'evacuate'; id: number }
  | { t: 'combatDrop'; ids: number[]; x: number; y: number; target?: number }
  | { t: 'hackInternet'; ids: number[] }
  | { t: 'overcharge'; id: number }
  /** SWITCH_WEAPON: lock the objects onto a weapon slot (demo trap fuse modes / detonate). */
  | { t: 'switchWeapon'; ids: number[]; slot: number }
  | { t: 'carBomb'; ids: number[]; target: number }
  /** HIJACK_VEHICLE / SABOTAGE_BUILDING: run into the target and apply the unit's CrateCollide. */
  | { t: 'infiltrate'; ids: number[]; target: number }
  /** FIRE_WEAPON: use one weapon slot at a ground point, an object, or (neither) on the spot. */
  | { t: 'fireWeapon'; ids: number[]; slot: number; x?: number; y?: number; target?: number }
  /** Fire a special power from a source object at a location (and/or target object). */
  | { t: 'powerConstruct'; id: number; power: string; x: number; y: number; angle: number }
  | { t: 'power'; id: number; power: string; x: number; y: number; target: number; option?: number }
  /** Spend general promotion points on a science. */
  | { t: 'science'; science: string }
  /** Dozers/workers repair a damaged structure. */
  | { t: 'repair'; ids: number[]; target: number }
  | { t: 'rally'; id: number; x: number; y: number }
  | { t: 'sell'; id: number }
  /**
   * MSG_SELF_DESTRUCT: the player quits. With `transfer` a living ally inherits everything,
   * otherwise (or without one) all the player's forces are destroyed. The server issues it
   * (without transfer) for a player who dropped and never came back.
   */
  | { t: 'selfDestruct'; transfer?: boolean };

export interface PlayerSetup {
  slot: number;
  name: string;
  faction: Faction;
  color: number;
  /** Lobby team, 0 = none (free for all). */
  team?: number;
  /** 1-based map start position (Player_N_Start); defaults to slot + 1. */
  start?: number;
  /** Starting cash (MultiplayerStartingMoneyChoice); defaults to the sim's STARTING_MONEY. */
  money?: number;
}

/** Most players a room (and the largest official maps) can hold. */
export const MAX_PLAYERS = 8;

/**
 * The project's public asset host (tools/deploy/publish.ts --static behind tools/deploy/Caddyfile).
 * Game servers and the Vite dev server load game data from here when they have no local asset
 * folder and GW_ASSET_BASE is not set, so contributors can run the game without the data.
 */
export const DEFAULT_ASSET_BASE = 'https://77-216-239-188.sslip.io/cdn';
/** Lobby faction choice: a playable faction, or picked at random when the game starts. */
export type FactionChoice = Faction | 'Random';
export const FACTION_CHOICES: readonly FactionChoice[] = ['Random', ...FACTIONS];
/** Multiplayer.ini MultiplayerStartingMoneyChoice values (10 000 is the default). */
export const STARTING_MONEY_CHOICES = [5000, 10000, 20000, 50000] as const;
export const DEFAULT_STARTING_MONEY = 10000;

/** Multiplayer.ini MultiplayerColor entries (RGBColor), in the original's order. */
export const PLAYER_COLORS = [0xdde20d, 0xff0000, 0x4368fe, 0x3ed12e, 0xffa019, 0x32d7e6, 0x9600c8, 0xff96ff];
export const PLAYER_COLOR_NAMES = ['Gold', 'Red', 'Blue', 'Green', 'Orange', 'Sky Blue', 'Purple', 'Pink'];

/** A converted multiplayer map the server can host. */
export interface MapInfo {
  slug: string;
  name: string;
  /** Start positions (Player_N_Start waypoints) = most players. */
  players: number;
}

/** One line of the game browser. */
export interface RoomSummary {
  id: string;
  name: string;
  map: string;
  players: number;
  max: number;
  started: boolean;
}

export interface RoomSeat {
  slot: number;
  name: string;
  faction: FactionChoice;
  /** Index into PLAYER_COLORS, or -1 for a colour assigned at start. */
  color: number;
  /** 0 = no team, 1..4. */
  team: number;
  ready: boolean;
  /** Measured round trip to the server (ms), for the lobby's connection indicator. */
  ping: number;
}

export interface RoomState {
  id: string;
  name: string;
  map: string;
  max: number;
  money: number;
  host: number;
  seats: RoomSeat[];
}

export type CommunicationRequest =
  | { t: 'chat'; text: string; allies: boolean }
  | { t: 'beacon'; x: number; y: number; remove?: boolean };

export type CommunicationMessage =
  | { t: 'chat'; slot: number; name: string; text: string; allies: boolean }
  | { t: 'beacon'; slot: number; x: number; y: number; remove: boolean };

export type ClientMessage =
  | CommunicationRequest
  /** Enter the game browser under a commander name. */
  | { t: 'hello'; name: string }
  | { t: 'create'; name: string; map: string }
  | { t: 'joinRoom'; id: string }
  | { t: 'leaveRoom' }
  /** Change your own seat (faction, colour, team). */
  | { t: 'seat'; faction?: FactionChoice; color?: number; team?: number }
  /** Host only: room settings. */
  | { t: 'settings'; map?: string; money?: number }
  | { t: 'ready'; ready: boolean }
  /** Host only: start once everyone is ready. */
  | { t: 'start' }
  /** Reconnect to a running match with the token from `start`. */
  | { t: 'rejoin'; token: string }
  /** First message on a game worker's socket (`start.ws`): take the seat with the token from `start`. */
  | { t: 'attach'; token: string }
  | { t: 'loaded' };

export type ServerMessage =
  | CommunicationMessage
  | { t: 'maps'; maps: MapInfo[] }
  | { t: 'rooms'; rooms: RoomSummary[] }
  /** The room you are in (sent on every change); null when you left or it closed. */
  | { t: 'room'; room: RoomState | null; you: number }
  | { t: 'error'; message: string }
  /**
   * The match starts. `ws`, when set, is the WebSocket path of the game worker that runs it: the
   * client connects there, sends `attach`, and plays over that socket.
   */
  | { t: 'start'; seed: number; map: string; players: PlayerSetup[]; you: number; token: string; ws?: string }
  | { t: 'norejoin' }
  | { t: 'away'; slot: number; seconds: number }
  | { t: 'back'; slot: number }
  | { t: 'go' }
  | { t: 'desync'; frame: number }
  | { t: 'left'; slot: number };

/** A turn's commands, decoded. */
export type TurnCommands = Array<{ slot: number; cmd: Command }>;

export * from './codec.ts';
