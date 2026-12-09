import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ByteReader, decodeCommand, encodeCommand } from './codec.ts';
import type { Command, GuardMode } from './index.ts';

test('guard commands round-trip in all modes with the normal coordinate quantization', () => {
  for (const mode of ['normal', 'withoutPursuit', 'air'] satisfies GuardMode[]) {
    const command: Command = { t: 'guard', ids: [1, 128, 65536], x: 700.123, y: 500.2, mode };
    assert.deepEqual(decodeCommand(new ByteReader(encodeCommand(command))), { ...command, x: 700.125, y: 500.1875 });
  }
});

test('existing command byte identifiers remain replay-compatible', () => {
  assert.equal(encodeCommand({ t: 'move', ids: [1], x: 0, y: 0 })[0], 0);
  assert.equal(encodeCommand({ t: 'selfDestruct', transfer: true })[0], 22);
});

test('Combat Drop object and ground targets and waypoints survive lockstep encoding', () => {
  const commands: Command[] = [
    { t: 'combatDrop', ids: [42], x: 512, y: 768 },
    { t: 'combatDrop', ids: [42, 43], x: 512, y: 768, target: 99 },
    { t: 'waypoint', ids: [42], x: 800, y: 900 },
  ];
  for (const command of commands) assert.deepEqual(decodeCommand(new ByteReader(encodeCommand(command))), command);
});


test('construction powers preserve their placement and rotation without changing older wire identifiers', () => {
  const cmd: Command = { t: 'powerConstruct', id: 3, power: 'SuperweaponSneakAttack', x: 800, y: 900, angle: 1 };
  const bytes = encodeCommand(cmd);
  assert.equal(bytes[0], 26);
  const decoded = decodeCommand(new ByteReader(bytes));
  assert.equal(decoded.t, 'powerConstruct');
  if (decoded.t !== 'powerConstruct') return;
  assert.ok(Math.abs(decoded.angle - 1) < 0.001);
  assert.deepEqual({ ...decoded, angle: 1 }, cmd);
});

test('formation toggle preserves selection order over lockstep without reassigning older commands', () => {
  const command: Command = { t: 'formation', ids: [40, 2, 300] };
  const bytes = encodeCommand(command);
  assert.equal(bytes[0], 27);
  assert.deepEqual(decodeCommand(new ByteReader(bytes)), command);
});
