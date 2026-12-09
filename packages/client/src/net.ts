import {
  Bin,
  decodeClientFrame,
  encodeCmdFrame,
  encodeHashFrame,
  encodePingFrame,
  type ClientMessage,
  type Command,
  type ServerMessage,
  type TurnCommands,
} from '@gw/protocol/index.ts';

/** Everything the server sends: JSON lobby/control messages plus the decoded binary turns. */
export type NetMessage =
  | ServerMessage
  | { t: 'turn'; n: number; cmds: TurnCommands }
  | { t: 'history'; upTo: number; turns: Array<{ n: number; cmds: TurnCommands }> };

/**
 * WebSocket wrapper for the game protocol: JSON text for the lobby, binary for the lockstep
 * hot path (commands, turns, hashes, pings — see protocol/codec.ts).
 */
export class Connection {
  private readonly socket: WebSocket;
  private readonly listeners = new Set<(msg: NetMessage) => void>();
  readonly opened: Promise<void>;
  /** Bytes sent/received, for the network stats readout. */
  bytesIn = 0;
  bytesOut = 0;

  /** `path` is the server's WebSocket path: '/ws' for the lobby, or a game worker's from `start.ws`. */
  constructor(path = '/ws') {
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`;
    this.socket = new WebSocket(url);
    this.socket.binaryType = 'arraybuffer';
    this.opened = new Promise((resolve, reject) => {
      this.socket.addEventListener('open', () => resolve(), { once: true });
      this.socket.addEventListener('error', () => reject(new Error('Cannot reach the game server')), { once: true });
    });
    this.socket.addEventListener('message', (e) => {
      if (typeof e.data === 'string') {
        this.bytesIn += e.data.length;
        this.emit(JSON.parse(e.data) as ServerMessage);
        return;
      }
      const bytes = new Uint8Array(e.data as ArrayBuffer);
      this.bytesIn += bytes.length;
      const frame = decodeClientFrame(bytes);
      if (frame.t === 'ping') {
        // Echo at once so the server's round-trip measurement excludes our frame time.
        this.sendBinary(encodePingFrame(Bin.Pong, frame.stamp));
        return;
      }
      if (frame.t === 'turn' || frame.t === 'history') this.emit(frame);
    });
  }

  private emit(msg: NetMessage): void {
    for (const l of this.listeners) {
      l(msg);
    }
  }

  on(listener: (msg: NetMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: () => void): void {
    this.socket.addEventListener('close', listener);
  }

  close(): void {
    this.socket.close();
  }

  send(msg: ClientMessage): void {
    if (this.socket.readyState === WebSocket.OPEN) {
      const text = JSON.stringify(msg);
      this.bytesOut += text.length;
      this.socket.send(text);
    }
  }

  /** A gameplay command (binary). */
  sendCommand(cmd: Command): void {
    this.sendBinary(encodeCmdFrame(cmd));
  }

  /** A state hash report (binary). */
  sendHash(frame: number, hash: number): void {
    this.sendBinary(encodeHashFrame(frame, hash));
  }

  private sendBinary(bytes: Uint8Array): void {
    if (this.socket.readyState === WebSocket.OPEN) {
      this.bytesOut += bytes.length;
      this.socket.send(bytes);
    }
  }
}
