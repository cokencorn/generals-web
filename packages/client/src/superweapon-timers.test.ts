import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Game } from '@gw/sim/game.ts';
import { decodeMap } from '@gw/sim/map.ts';
import { Rules } from '@gw/sim/rules.ts';
import { TemplateStore } from '@gw/sim/templates.ts';
import { publicTimers } from './superweapon-timers.ts';
import { gameData } from '../../../tools/test/game-data.ts';

test('public timers include enemy superweapons, deduplicate modules, and never mutate recharge state', () => {
  const json = (path: string) => JSON.parse(readFileSync(gameData(`build/${path}`), 'utf8'));
  const map = decodeMap(json('maps/tournament-desert/map.json'));
  map.objects = [];
  const game = new Game(map, new TemplateStore(new Rules(json('mvp-rules.json'))), [
    { slot: 0, name: 'A', faction: 'FactionAmerica', color: 0xff0000 },
    { slot: 1, name: 'B', faction: 'FactionChina', color: 0x0000ff },
  ], 123);
  const silo = game.spawn(game.templates.thing('ChinaNuclearMissileLauncher')!, 1, 700, 700, 0, 1);
  const power = game.templates.specialPower('SuperweaponNeutronMissile')!;
  assert.equal(game.powers.peekReadyFrame(silo, power), undefined);
  assert.deepEqual(publicTimers(game), [{ id: silo.id, power: power.name, owner: 1, seconds: 360, ready: false }]);
  assert.equal(game.powers.peekReadyFrame(silo, power), undefined);
  // A displayed 0:00 must not flash ready during the last fractional second.
  for (let i = 0; i < 3; i++) game.spawn(game.templates.thing('ChinaPowerPlant')!, 1, 100 + i * 100, 100, 0, 1);
  game.step([]);
  const readyFrame = game.powers.peekReadyFrame(silo, power)!;
  game.frame = readyFrame - 1;
  assert.equal(publicTimers(game)[0]!.seconds, 0);
  assert.equal(publicTimers(game)[0]!.ready, false);
  game.frame = readyFrame;
  assert.equal(publicTimers(game)[0]!.ready, true);
  silo.built = 0.5;
  assert.deepEqual(publicTimers(game), []);
  silo.built = 1;
  silo.dead = true;
  assert.deepEqual(publicTimers(game), []);
});
