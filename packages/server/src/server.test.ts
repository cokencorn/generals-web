import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import WebSocket from 'ws';
import type { ServerMessage } from '@gw/protocol/index.ts';
import { GAME_DATA_ROOT } from '../../../tools/test/game-data.ts';

test('room communication authenticates senders, isolates allies and restores only permitted beacons', { timeout: 15000 }, async () => {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const address = reservation.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  // Inherits GW_WORKERS: by default started matches move to a game worker (start.ws), which this test follows.
  const server = spawn(process.execPath, [new URL('./server.ts', import.meta.url).pathname, '--port', String(address.port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...(GAME_DATA_ROOT ? { GW_ASSETS: GAME_DATA_ROOT } : {}) },
  });
  const sockets: WebSocket[] = [];
  try {
    await once(server.stdout!, 'data');
    /** A lobby connection (hello sent), or with `path` a game worker's socket (nothing sent). */
    const connect = async (name: string, path = '/ws') => {
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}${path}`);
      sockets.push(socket);
      const messages: ServerMessage[] = [];
      socket.on('message', (data, binary) => { if (!binary) messages.push(JSON.parse(data.toString())); });
      await once(socket, 'open');
      const send = (message: unknown): void => { socket.send(JSON.stringify(message)); };
      const wait = async (predicate: (m: ServerMessage) => boolean): Promise<ServerMessage> => {
        for (let n = 0; n < 200; n++) {
          const message = messages.find(predicate);
          if (message) return message;
          await delay(10);
        }
        throw new Error(`No expected message for ${name}: ${JSON.stringify(messages)}`);
      };
      if (path === '/ws') {
        send({ t: 'hello', name });
        await wait((m) => m.t === 'maps');
      }
      return { socket, messages, send, wait };
    };
    const a = await connect('Host');
    const b = await connect('Peer');
    const outsider = await connect('Outside');
    a.send({ t: 'create', name: 'Communication test', map: 'tournament-desert' });
    const room = await a.wait((m) => m.t === 'room' && !!m.room);
    assert.ok(room.t === 'room' && room.room);
    b.send({ t: 'joinRoom', id: room.room.id });
    await b.wait((m) => m.t === 'room' && !!m.room);
    a.send({ t: 'chat', text: 'all', allies: false, slot: 99, name: 'Forged' });
    const message = await b.wait((m) => m.t === 'chat' && m.text === 'all');
    assert.ok(message.t === 'chat');
    assert.equal(message.slot, 0);
    assert.equal(message.name, 'Host');
    assert.equal(outsider.messages.some((m) => m.t === 'chat'), false);
    await delay(310);
    a.send({ t: 'chat', text: 'one\n\t\u0000two', allies: false });
    const sanitized = await b.wait((m) => m.t === 'chat' && m.text === 'one   two');
    assert.ok(sanitized.t === 'chat');
    assert.equal(/[\u0000-\u001f\u007f]/.test(sanitized.text), false, 'upstream issue 202: chat cannot reposition text with controls');
    await delay(310);
    a.send({ t: 'chat', text: 'private', allies: true });
    await a.wait((m) => m.t === 'chat' && m.text === 'private');
    await delay(50);
    assert.equal(b.messages.some((m) => m.t === 'chat' && m.text === 'private'), false);
    a.send({ t: 'seat', team: 1 });
    b.send({ t: 'seat', team: 1 });
    await a.wait((m) => m.t === 'room' && m.room?.seats.every((s) => s.team === 1) === true && m.room.seats.length === 2);
    await delay(310);
    a.send({ t: 'chat', text: 'allied', allies: true });
    await b.wait((m) => m.t === 'chat' && m.text === 'allied');
    a.send({ t: 'seat', team: 0 });
    b.send({ t: 'seat', team: 0 });
    a.send({ t: 'ready', ready: true });
    b.send({ t: 'ready', ready: true });
    await a.wait((m) => m.t === 'room' && m.room?.seats.length === 2 && m.room.seats.every((s) => s.ready && s.team === 0));
    a.send({ t: 'start' });
    const startA = await a.wait((m) => m.t === 'start');
    const startB = await b.wait((m) => m.t === 'start');
    assert.ok(startA.t === 'start' && startB.t === 'start');
    assert.equal(startA.ws, startB.ws, 'both players are sent to the same game worker');
    // With game workers the match continues on the worker's socket; without, on the lobby socket.
    const gamePath = startA.ws ?? '/ws';
    const gameA = startA.ws ? await connect('Host in game', gamePath) : a;
    const gameB = startB.ws ? await connect('Peer in game', gamePath) : b;
    if (startA.ws) {
      gameA.send({ t: 'attach', token: startA.token });
      gameB.send({ t: 'attach', token: startB.token });
    }
    gameA.send({ t: 'loaded' }); gameB.send({ t: 'loaded' });
    await gameA.wait((m) => m.t === 'go');
    await delay(310);
    gameA.send({ t: 'beacon', x: 700, y: 800 });
    await gameA.wait((m) => m.t === 'beacon');
    await delay(50);
    assert.equal(gameB.messages.some((m) => m.t === 'beacon'), false);
    const reconnectA = await connect('Reconnected', gamePath);
    reconnectA.send({ t: 'rejoin', token: startA.token });
    await reconnectA.wait((m) => m.t === 'go');
    assert.ok(reconnectA.messages.some((m) => m.t === 'beacon' && m.x === 700));
    const reconnectB = await connect('Enemy reconnected', gamePath);
    reconnectB.send({ t: 'rejoin', token: startB.token });
    await reconnectB.wait((m) => m.t === 'go');
    assert.equal(reconnectB.messages.some((m) => m.t === 'beacon'), false);
  } finally {
    for (const socket of sockets) socket.terminate();
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
});
