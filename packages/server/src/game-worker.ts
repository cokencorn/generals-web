/**
 * Game worker: runs started matches on its own CPU core. Forked by the lobby process (server.ts).
 *
 * The lobby hands it two things over IPC:
 *   { t: 'room', match }               a started match (Room.fromHandoff)
 *   { t: 'upgrade', req, head } + fd   a browser's WebSocket upgrade for /ws/<this worker>, with the
 *                                      raw TCP socket, so the lobby is out of the data path
 * and it reports back:
 *   { t: 'closed', id }                a match ended
 *
 * Browsers then talk to the worker directly: `attach` (first connect), `rejoin` (after a reload),
 * `loaded`, `leaveRoom`, and the binary command/hash/pong frames.
 */
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocketServer } from 'ws';
import { TURN_MS, type ClientMessage } from '@gw/protocol/index.ts';
import { Room, acceptClient, pingClients, send, type Client, type Handoff, type RoomHost } from './room.ts';

/** Lobby → worker messages. */
export type ToWorker =
  | { t: 'room'; match: Handoff }
  | { t: 'upgrade'; req: { method: string; url: string; headers: IncomingMessage['headers'] }; head: string };

/** Worker → lobby messages. */
export type FromWorker = { t: 'closed'; id: string } | { t: 'ready' };

const WORKER = process.env.GW_WORKER_INDEX ?? '?';
const SPEED = Math.max(0.25, Number(process.env.GW_SPEED) || 1);
const PING_MS = 2000;

const clients = new Set<Client>();
const rooms = new Map<string, Room>();

const reply = (msg: FromWorker): void => {
  process.send?.(msg);
};

const host: RoomHost = {
  turnMs: TURN_MS / SPEED,
  mapBySlug: () => undefined,
  roomsChanged: () => {},
  closed(room) {
    if (rooms.delete(room.id)) reply({ t: 'closed', id: room.id });
  },
};

function onMessage(client: Client, msg: ClientMessage): void {
  const room = client.room;
  switch (msg.t) {
    case 'attach':
    case 'rejoin': {
      const token = String(msg.token);
      const attached = [...rooms.values()].some((r) => (msg.t === 'attach' ? r.attach(client, token) : r.rejoin(client, token)));
      if (!attached) send(client, { t: 'norejoin' });
      break;
    }
    case 'chat':
    case 'beacon':
      room?.communicate(client, msg);
      break;
    case 'loaded':
      room?.loaded(client);
      break;
    case 'leaveRoom':
      room?.quit(client);
      break;
    // Lobby messages belong to the lobby process.
  }
}

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });
wss.on('connection', (socket) => acceptClient(socket, clients, onMessage));

process.on('message', (msg: ToWorker, handle?: unknown) => {
  if (msg.t === 'room') {
    rooms.set(msg.match.id, Room.fromHandoff(host, msg.match));
    return;
  }
  if (msg.t === 'upgrade') {
    const socket = handle as Socket | undefined;
    if (!socket) return;
    // ws reads only method, url and headers from the request.
    const req = msg.req as unknown as IncomingMessage;
    wss.handleUpgrade(req, socket, Buffer.from(msg.head, 'base64'), (ws) => wss.emit('connection', ws, req));
  }
});

setInterval(() => pingClients(clients), PING_MS);

// The lobby is our parent: when it goes, so do we.
process.on('disconnect', () => process.exit(0));

reply({ t: 'ready' });
console.log(`game worker ${WORKER} ready (pid ${process.pid})`);
