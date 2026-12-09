import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Command, GuardMode } from '@gw/protocol/index.ts';
import { ByteReader, encodeCommand, decodeCommand } from '@gw/protocol/codec.ts';
import { Game, type GameObject, type Order } from './game.ts';
import { decodeMap } from './map.ts';
import { Rules } from './rules.ts';
import { ENGINE_FRAMES_PER_TICK, SIM_HZ, TemplateStore } from './templates.ts';

const rulesJson = JSON.parse(readFileSync(new URL('../../../assets/build/mvp-rules.json', import.meta.url), 'utf8'));
const mapJson = JSON.parse(readFileSync(new URL('../../../assets/build/maps/tournament-desert/map.json', import.meta.url), 'utf8'));
const bones = JSON.parse(readFileSync(new URL('../../../assets/build/bones.json', import.meta.url), 'utf8'));

/** Real shipped rules on flat terrain, with distant bases keeping both players alive. */
function fixture(): Game {
  const map = decodeMap(mapJson);
  map.objects = [];
  map.heights.fill(0);
  map.cliffs.fill(0);
  const game = new Game(map, new TemplateStore(new Rules(rulesJson), bones), [
    { slot: 0, name: 'USA', faction: 'FactionAmerica', color: 0xff0000 },
    { slot: 1, name: 'China', faction: 'FactionChina', color: 0x0000ff },
  ], 12345);
  spawn(game, 'AmericaCommandCenter', 0, 200, 200);
  spawn(game, 'ChinaCommandCenter', 1, 1800, 1800);
  for (let i = 0; i < 3; i++) {
    spawn(game, 'AmericaPowerPlant', 0, 200 + i * 100, 350);
    spawn(game, 'ChinaPowerPlant', 1, 1400 + i * 100, 1800);
  }
  return game;
}

function spawn(game: Game, name: string, owner: number, x = 700, y = 700): GameObject {
  const template = game.templates.thing(name);
  assert.ok(template, name);
  return game.spawn(template, owner, x, y, 0, 1);
}

function step(game: Game, frames: number): void {
  for (let n = 0; n < frames; n++) game.step([]);
}

function orderOf(unit: GameObject): Order { return unit.order; }
function phaseOf(unit: GameObject): string | undefined { return unit.jet?.phase; }

function guard(game: Game, unit: GameObject, mode: GuardMode = 'normal', x = 700, y = 700): void {
  game.step([{ slot: unit.owner, cmd: { t: 'guard', ids: [unit.id], x, y, mode } }]);
}

test('guard engages enemies around the guarded point and returns after the target is gone', () => {
  const game = fixture();
  const unit = spawn(game, 'AmericaTankCrusader', 0, 400, 700);
  const target = spawn(game, 'ChinaTankBattleMaster', 1, 800, 700);
  target.disabledUntil = 10000;
  guard(game, unit);
  assert.equal(orderOf(unit).kind, 'attack');
  const attack = orderOf(unit);
  assert.ok(attack.kind === 'attack' && attack.guard);
  step(game, SIM_HZ * 4);
  assert.ok(unit.x > 400, 'must approach its guard target');
  game.kill(target, 'REMOVED', true);
  step(game, SIM_HZ * 15);
  assert.equal(orderOf(unit).kind, 'guard');
  assert.ok(Math.hypot(unit.x - 700, unit.y - 700) <= 25);
});

test('guard stops chasing beyond its outer radius and reacquires new intruders', () => {
  const game = fixture();
  const unit = spawn(game, 'AmericaTankCrusader', 0);
  const target = spawn(game, 'ChinaTankBattleMaster', 1, 900, 700);
  target.disabledUntil = 10000;
  guard(game, unit);
  assert.equal(orderOf(unit).kind, 'attack');
  target.x = 1100;
  step(game, 1);
  assert.equal(orderOf(unit).kind, 'guard');
  target.x = 900;
  step(game, SIM_HZ + 1);
  assert.deepEqual([orderOf(unit).kind, 'target' in unit.order ? unit.order.target : 0], ['attack', target.id]);
});

test('guard pursuit times out outside the inner radius', () => {
  const game = fixture();
  const unit = spawn(game, 'AmericaTankCrusader', 0);
  const target = spawn(game, 'ChinaTankBattleMaster', 1, 950, 700);
  target.disabledUntil = 10000;
  target.health = target.maxHealth = 100000;
  guard(game, unit);
  target.x = 1000; // 300: outside 1.8 × 150, inside 2.2 × 150.
  step(game, SIM_HZ * 10 + 1);
  assert.equal(orderOf(unit).kind, 'guard');
});

test('air guard ignores ground units and drops aircraft that cease being airborne', () => {
  const game = fixture();
  const unit = spawn(game, 'AmericaJetRaptor', 0);
  const ground = spawn(game, 'ChinaTankBattleMaster', 1, 710, 700);
  ground.disabledUntil = 10000;
  guard(game, unit, 'air');
  assert.equal(orderOf(unit).kind, 'guard');
  const air = spawn(game, 'AmericaVehicleChinook', 1, 800, 700);
  air.disabledUntil = 10000;
  step(game, SIM_HZ + 1);
  assert.deepEqual([orderOf(unit).kind, 'target' in unit.order ? unit.order.target : 0], ['attack', air.id]);
  air.z = 0;
  step(game, 1);
  assert.equal(orderOf(unit).kind, 'guard');
});

test('stop and move replace guard orders, and commands cannot control enemy units', () => {
  const game = fixture();
  const unit = spawn(game, 'AmericaTankCrusader', 0);
  const enemy = spawn(game, 'ChinaTankBattleMaster', 1, 1500, 1500);
  guard(game, unit);
  game.step([{ slot: 0, cmd: { t: 'guard', ids: [enemy.id], x: 700, y: 700, mode: 'normal' } }]);
  assert.equal(enemy.order.kind, 'idle');
  game.step([{ slot: 0, cmd: { t: 'stop', ids: [unit.id] } }]);
  assert.equal(orderOf(unit).kind, 'idle');
  guard(game, unit);
  game.step([{ slot: 0, cmd: { t: 'move', ids: [unit.id], x: 600, y: 600 } }]);
  assert.equal(orderOf(unit).kind, 'move');
});

test('hijackers use guard to intercept vehicles and resume when the target escapes', () => {
  const game = fixture();
  const unit = spawn(game, 'GLAInfantryHijacker', 0);
  const target = spawn(game, 'ChinaTankBattleMaster', 1, 850, 700);
  target.disabledUntil = 10000;
  guard(game, unit);
  assert.deepEqual([orderOf(unit).kind, 'target' in unit.order ? unit.order.target : 0], ['infiltrate', target.id]);
  target.x = 1100;
  step(game, 1);
  assert.equal(orderOf(unit).kind, 'guard');
});

test('identical multiplayer commands keep guard simulations in lockstep', () => {
  const games = [fixture(), fixture()];
  for (const game of games) {
    spawn(game, 'AmericaTankCrusader', 0);
    spawn(game, 'ChinaTankBattleMaster', 1, 900, 700);
  }
  const id = games[0]!.objects.find((o) => o.template.name === 'AmericaTankCrusader')!.id;
  const cmd: Command = { t: 'guard', ids: [id], x: 700, y: 700, mode: 'normal' };
  for (let frame = 0; frame < SIM_HZ * 20; frame++) {
    for (const game of games) game.step(frame === 0 ? [{ slot: 0, cmd }] : []);
    assert.equal(games[0]!.hash(), games[1]!.hash(), `frame ${frame}`);
  }
});

test('Angry Mob members carry out guard orders and stop with their nexus', () => {
  const game = fixture();
  const mob = spawn(game, 'GLAInfantryAngryMobNexus', 0);
  step(game, SIM_HZ);
  assert.ok(mob.spawnIds.length > 0);
  guard(game, mob);
  step(game, SIM_HZ);
  for (const id of mob.spawnIds) assert.equal(game.get(id)?.order.kind, 'guard');
  game.step([{ slot: 0, cmd: { t: 'stop', ids: [mob.id] } }]);
  step(game, SIM_HZ);
  assert.equal(mob.order.kind, 'idle');
  for (const id of mob.spawnIds) {
    const member = game.get(id)!;
    assert.ok(member.order.kind === 'idle' || member.order.kind === 'move', 'members may separate after stopping, but must not resume guard/combat');
    assert.ok(Math.hypot(member.x - mob.x, member.y - mob.y) < 100);
  }
});

test('a trained Raptor rearms and resumes guarding, while Stop cancels its pending guard', () => {
  const game = fixture();
  spawn(game, 'AmericaPowerPlant', 0, 350, 200);
  const af = spawn(game, 'AmericaAirfield', 0, 700, 400);
  game.step([{ slot: 0, cmd: { t: 'train', id: af.id, template: 'AmericaJetRaptor' } }]);
  for (let i = 0; i < SIM_HZ * 90 && !game.objects.some((o) => o.template.name === 'AmericaJetRaptor' && o.jet?.phase === 'parked'); i++) game.step([]);
  const jet = game.objects.find((o) => o.template.name === 'AmericaJetRaptor');
  assert.ok(jet?.jet, 'training creates a runway aircraft');
  assert.equal(phaseOf(jet), 'parked');
  guard(game, jet);
  for (let i = 0; i < SIM_HZ * 60 && jet.jet.phase !== 'air'; i++) game.step([]);
  assert.equal(phaseOf(jet), 'air');
  jet.clip = 0;
  step(game, 1);
  assert.equal(phaseOf(jet), 'returning');
  assert.ok(jet.jet.guardOrder);
  for (let i = 0; i < SIM_HZ * 120 && jet.jet.guardOrder; i++) game.step([]);
  assert.equal(orderOf(jet).kind, 'guard', 'reload restores the area command');
  assert.ok(jet.clip > 0);
  for (let i = 0; i < SIM_HZ * 60 && jet.jet.phase !== 'air'; i++) game.step([]);
  jet.clip = 0;
  step(game, 1);
  assert.ok(jet.jet.guardOrder);
  game.step([{ slot: 0, cmd: { t: 'stop', ids: [jet.id] } }]);
  assert.equal(jet.jet.guardOrder, undefined);
  assert.equal(orderOf(jet).kind, 'idle');
});

test('enemy-only splash spares friendly units while damaging enemies and neutrals', () => {
  const game = fixture();
  const source = spawn(game, 'ChinaTankBattleMaster', 0, 600, 700);
  const ally = spawn(game, 'ChinaInfantryRedguard', 0);
  const enemy = spawn(game, 'ChinaInfantryRedguard', 1);
  const neutral = spawn(game, 'ChinaInfantryRedguard', -1);
  const before = ally.health;
  game.detonate(game.templates.weapon('StructureMineWeapon')!, 0, 700, 700, source.id);
  assert.equal(ally.health, before);
  assert.ok(enemy.health < before);
  assert.ok(neutral.health < before);
});

test('ground radiation spares airborne units and hovering drones but damages ground units', () => {
  const game = fixture();
  const source = spawn(game, 'ChinaTankBattleMaster', 0, 400, 700);
  const ground = spawn(game, 'ChinaInfantryRedguard', 1);
  const air = spawn(game, 'AmericaVehicleChinook', 1);
  const drone = spawn(game, 'AmericaVehicleSpyDrone', 1);
  const before = [ground.health, air.health, drone.health];
  game.detonate(game.templates.weapon('NukeRadiationFieldWeapon')!, 0, 700, 700, source.id);
  assert.ok(ground.health < before[0]!);
  assert.equal(air.health, before[1]);
  assert.equal(drone.health, before[2]);
});

test('terrorist blasts do not cause a chain reaction among friendly terrorists', () => {
  const game = fixture();
  const source = spawn(game, 'GLAInfantryTerrorist', 0);
  const ally = spawn(game, 'GLAInfantryTerrorist', 0, 710, 700);
  const enemy = spawn(game, 'GLAInfantryTerrorist', 1, 710, 700);
  // Survive this hit so an enemy death explosion doesn't legitimately hit our ally.
  enemy.health = enemy.maxHealth = 10000;
  const before = ally.health;
  game.detonate(game.templates.weapon('SuicideDynamitePack')!, 0, 700, 700, source.id);
  assert.equal(ally.health, before);
  assert.ok(enemy.health < 10000);
});

test('SELF splash can damage its source and ordinary splash still permits friendly fire', () => {
  const game = fixture();
  const source = spawn(game, 'AmericaTankCrusader', 0);
  const ally = spawn(game, 'ChinaTankBattleMaster', 0, 710, 700);
  const before = [source.health, ally.health];
  game.detonate(game.templates.weapon('DemoTrapDetonationWeapon')!, 0, 700, 700, source.id);
  assert.ok(source.health < before[0]!);
  assert.ok(ally.health < before[1]!);
});

test('force-fire chooses the switched weapon and rejects unarmed units', () => {
  const game = fixture();
  const ranger = spawn(game, 'AmericaInfantryRanger', 0);
  const dozer = spawn(game, 'AmericaVehicleDozer', 0, 500, 700);
  assert.equal(game.forceFireSlot(ranger), 0);
  game.applyUpgrade(ranger, 'Upgrade_AmericaRangerFlashBangGrenade');
  game.step([{ slot: 0, cmd: { t: 'switchWeapon', ids: [ranger.id], slot: 1 } }]);
  assert.equal(game.forceFireSlot(ranger), 1);
  assert.equal(game.forceFireSlot(dozer), undefined);
});

test('a direct force-fire victim bypasses splash filters without exposing nearby allies', () => {
  const game = fixture();
  const drone = spawn(game, 'AmericaVehicleBattleDrone', 0, 650, 700);
  const target = spawn(game, 'ChinaInfantryRedguard', 0);
  const bystander = spawn(game, 'ChinaInfantryRedguard', 0, 705, 700);
  // Exercise the original primary-victim exception with an enemy-only radius weapon.
  const weapon = game.templates.weapon('BattleDroneMachineGun')!;
  weapon.radius = 15;
  const before = [target.health, bystander.health];
  game.step([{ slot: 0, cmd: { t: 'fireWeapon', ids: [drone.id], slot: 0, target: target.id } }]);
  step(game, SIM_HZ * 3);
  assert.ok(target.health < before[0]!);
  assert.equal(bystander.health, before[1]);
});

test('force-firing aircraft keep flying during a ground attack', () => {
  const game = fixture();
  const jet = spawn(game, 'AmericaJetRaptor', 0);
  game.step([{ slot: 0, cmd: { t: 'fireWeapon', ids: [jet.id], slot: 0, x: 850, y: 700 } }]);
  assert.ok(jet.moving && jet.x !== 700, 'a winged aircraft must not stop in midair to fire');
  let fired = game.events.some((e) => e.t === 'fire' && e.id === jet.id);
  for (let i = 0; i < SIM_HZ * 5 && !fired; i++) {
    game.step([]);
    fired = game.events.some((e) => e.t === 'fire' && e.id === jet.id && e.target === 0);
  }
  assert.ok(fired, 'the ground attack actually fires');
});

test('artillery respects its minimum range when ordered to force-fire the ground', () => {
  const game = fixture();
  const gun = spawn(game, 'GLAVehicleScudLauncher', 0);
  const weapon = game.weaponsOf(gun).primary!;
  assert.ok(weapon.minRange > 0);
  game.step([{ slot: 0, cmd: { t: 'fireWeapon', ids: [gun.id], slot: 0, x: gun.x + 1, y: gun.y } }]);
  let fired = false;
  for (let i = 0; i < SIM_HZ * 60 && !fired; i++) {
    for (const event of game.events) {
      if (event.t === 'fire' && event.id === gun.id) {
        fired = true;
        assert.ok(Math.hypot(gun.x - event.tx, gun.y - event.ty) >= weapon.minRange);
      }
    }
    game.step([]);
  }
  assert.ok(fired, 'artillery must back away, deploy, and fire from a legal range');
});

test('Chinook lands to board infantry and vehicles, then lands before evacuation', () => {
  const game = fixture();
  const c = spawn(game, 'AmericaVehicleChinook', 0);
  const ranger = spawn(game, 'AmericaInfantryRanger', 0, 680, 700);
  const tank = spawn(game, 'AmericaTankCrusader', 0, 700, 730);
  assert.ok(game.canEnter(ranger, c));
  assert.ok(game.canEnter(tank, c));
  game.step([{ slot: 0, cmd: { t: 'enter', ids: [ranger.id, tank.id], target: c.id } }]);
  assert.equal(ranger.containedIn, 0, 'cannot board a helicopter still aloft');
  step(game, SIM_HZ * 20);
  assert.equal(ranger.containedIn, c.id);
  assert.equal(tank.containedIn, c.id);
  game.step([{ slot: 0, cmd: { t: 'move', ids: [c.id], x: 900, y: 700 } }]);
  step(game, SIM_HZ * 12);
  assert.ok(c.z > 20);
  game.step([{ slot: 0, cmd: { t: 'evacuate', id: c.id } }]);
  assert.equal(ranger.containedIn, c.id);
  step(game, SIM_HZ * 20);
  assert.equal(ranger.containedIn, 0);
  assert.equal(tank.containedIn, 0);
  assert.ok(ranger.x > 800);
  assert.equal(ranger.z, 0);
});

test('Combat Drop rappels eligible infantry, keeps vehicles aboard and discards supplies', () => {
  const game = fixture();
  const c = spawn(game, 'AmericaVehicleChinook', 0);
  const ranger = spawn(game, 'AmericaInfantryRanger', 0);
  const tank = spawn(game, 'AmericaTankCrusader', 0);
  for (const p of [ranger, tank]) { p.containedIn = c.id; c.passengers.push(p.id); }
  c.boxes = 5;
  assert.ok(game.canCombatDrop(c));
  game.step([{ slot: 0, cmd: { t: 'combatDrop', ids: [c.id], x: 850, y: 700 } }]);
  let rappelled = false;
  for (let n = 0; n < SIM_HZ * 25; n++) {
    game.step([]);
    if (ranger.rappel) { rappelled = true; assert.ok(ranger.z > 0); assert.ok(ranger.modelFlags.has('RAPPELLING')); }
  }
  assert.ok(rappelled);
  assert.equal(ranger.containedIn, 0);
  assert.equal(ranger.rappel, undefined);
  assert.equal(ranger.z, 0);
  assert.equal(tank.containedIn, c.id);
  assert.equal(c.boxes, 0);
  assert.equal(orderOf(c).kind, 'idle');
  assert.equal(game.canCombatDrop(c), false);
});

test('Combat Drop trades one Ranger for two defenders and captures a cleared civilian garrison', () => {
  const game = fixture();
  // Use a civilian template from the shipped map whose containment rules are original.
  const scenery = decodeMap(mapJson).objects.find((o) => game.templates.thing(o.name)?.container?.kind === 'garrison');
  assert.ok(scenery);
  const b = spawn(game, scenery.name, -1, 820, 700);
  const c = spawn(game, 'AmericaVehicleChinook', 0, 780, 700);
  b.owner = 1;
  const defenders = Array.from({ length: 3 }, () => spawn(game, 'ChinaInfantryRedguard', 1));
  for (const d of defenders) { d.containedIn = b.id; b.passengers.push(d.id); }
  const rangers = Array.from({ length: 2 }, () => spawn(game, 'AmericaInfantryRanger', 0));
  for (const r of rangers) { r.containedIn = c.id; c.passengers.push(r.id); }
  assert.ok(game.canCombatDrop(c, b));
  game.step([{ slot: 0, cmd: { t: 'combatDrop', ids: [c.id], x: b.x, y: b.y, target: b.id } }]);
  step(game, SIM_HZ * 30);
  assert.ok(defenders.every((d) => d.dead));
  assert.equal(rangers.filter((r) => r.dead).length, 1);
  assert.equal(b.owner, 0);
  assert.equal(rangers.find((r) => !r.dead)?.containedIn, b.id);
});

test('waypoints run in order and a normal move or Stop cancels the remaining route', () => {
  const game = fixture();
  const u = spawn(game, 'AmericaTankCrusader', 0, 500, 500);
  for (const [x, y] of [[700, 500], [700, 700], [500, 700]]) {
    game.step([{ slot: 0, cmd: { t: 'waypoint', ids: [u.id], x: x!, y: y! } }]);
  }
  assert.equal(u.waypoints?.length, 2);
  step(game, SIM_HZ * 40);
  assert.ok(Math.hypot(u.x - 500, u.y - 700) < 10);
  assert.equal(orderOf(u).kind, 'idle');
  game.step([{ slot: 0, cmd: { t: 'waypoint', ids: [u.id], x: 900, y: 900 } }, { slot: 0, cmd: { t: 'waypoint', ids: [u.id], x: 1100, y: 900 } }]);
  game.step([{ slot: 0, cmd: { t: 'stop', ids: [u.id] } }]);
  assert.equal(u.waypoints, undefined);
  assert.equal(orderOf(u).kind, 'idle');
  game.step([{ slot: 0, cmd: { t: 'waypoint', ids: [u.id], x: 900, y: 900 } }, { slot: 0, cmd: { t: 'waypoint', ids: [u.id], x: 1100, y: 900 } }]);
  game.step([{ slot: 0, cmd: { t: 'move', ids: [u.id], x: 500, y: 500 } }]);
  assert.equal(u.waypoints, undefined);
  step(game, SIM_HZ * 20);
  assert.ok(Math.hypot(u.x - 500, u.y - 500) < 10);
});

test('ECM subdual disables without health damage and recovers after firing stops', () => {
  const game = fixture();
  const source = spawn(game, 'ChinaTankECM', 0, 500, 500);
  const target = spawn(game, 'ChinaTankBattleMaster', 1, 700, 700);
  const w = game.templates.weapon('ECMTankVehicleDisabler')!;
  assert.ok(w);
  assert.ok(target.template.subdual);
  const health = target.health;
  for (let i = 0; i < 100; i++) game.detonate(w, 0, target.x, target.y, source.id, 1);
  assert.equal(target.health, health);
  assert.ok(game.isDisabled(target));
  target.order = { kind: 'move', x: 1200, y: 1200, attackMove: false };
  const x = target.x;
  step(game, 1);
  assert.equal(target.x, x);
  game.kill(source, 'REMOVED', true);
  step(game, SIM_HZ * 20);
  assert.equal(game.isDisabled(target), false);
  assert.equal(target.subdualDamage, 0);
  assert.ok(target.x > x);
  assert.equal(target.health, health);
});

test('Avenger designator marks instead of damaging, and grants the original firing-rate bonus', () => {
  const game = fixture();
  const avenger = spawn(game, 'AmericaTankAvenger', 0, 400, 700);
  const target = spawn(game, 'ChinaTankBattleMaster', 1, 700, 700);
  const ally = spawn(game, 'AmericaTankCrusader', 0, 600, 700);
  target.disabledUntil = 10000;
  const weapon = game.templates.weapon('AvengerTargetDesignator')!;
  const health = target.health;
  game.detonate(weapon, 0, target.x, target.y, avenger.id, 1);
  assert.equal(target.health, health);
  assert.ok(target.faerieFireUntil! > game.frame);
  game.step([{ slot: 0, cmd: { t: 'attack', ids: [ally.id], target: target.id } }]);
  // Keep the mark alive while the tank aims its first shot.
  for (let n = 0; n < SIM_HZ * 3 && !ally.bonusFlags.has('TARGET_FAERIE_FIRE'); n++) {
    game.detonate(weapon, 0, target.x, target.y, avenger.id, 1);
    step(game, 1);
  }
  assert.ok(ally.bonusFlags.has('TARGET_FAERIE_FIRE'));
  game.kill(avenger, 'REMOVED', true);
  step(game, SIM_HZ * 3);
  assert.ok(target.faerieFireUntil! <= game.frame);
  assert.equal(ally.bonusFlags.has('TARGET_FAERIE_FIRE'), false);
});

test('Microwave building clearer kills occupants without damaging their building', () => {
  const game = fixture();
  const scenery = decodeMap(mapJson).objects.find((o) => game.templates.thing(o.name)?.container?.kind === 'garrison')!;
  const b = spawn(game, scenery.name, -1);
  b.owner = 1;
  const infantry = spawn(game, 'ChinaInfantryRedguard', 1);
  infantry.containedIn = b.id;
  b.passengers.push(infantry.id);
  const health = b.health;
  game.detonate(game.templates.weapon('MicrowaveTankBuildingClearer')!, 0, b.x, b.y, 0, 1);
  assert.ok(infantry.dead);
  assert.equal(b.health, health);
  assert.equal(b.owner, -1);
});

test('Jarmen pilot snipe leaves an intact unmanned vehicle that infantry can take over', () => {
  const game = fixture();
  const jarmen = spawn(game, 'GLAInfantryJarmenKell', 0, 600, 700);
  const tank = spawn(game, 'ChinaTankBattleMaster', 1, 700, 700);
  const ranger = spawn(game, 'AmericaInfantryRanger', 0, 675, 700);
  const health = tank.health;
  game.detonate(game.templates.weapon('GLAJarmenKellVehiclePilotSniperRifle')!, 0, tank.x, tank.y, jarmen.id, 1);
  assert.equal(tank.health, health);
  assert.equal(tank.owner, -1);
  assert.ok(game.isDisabled(tank));
  assert.ok(game.canEnter(ranger, tank));
  game.step([{ slot: 0, cmd: { t: 'enter', ids: [ranger.id], target: tank.id } }]);
  step(game, SIM_HZ * 3);
  assert.equal(tank.owner, 0);
  assert.equal(tank.unmanned, false);
  assert.equal(game.isDisabled(tank), false);
  assert.ok(ranger.dead);
  assert.equal(tank.health, health);
});

test('all base-faction mines and demo traps are concealed immediately from enemies', () => {
  const game = fixture();
  const enemy = spawn(game, 'AmericaInfantryRanger', 1, 800, 700);
  for (const name of ['ChinaStandardMine', 'ChinaEMPMine', 'ChinaClusterMine', 'GLADemoTrap']) {
    const mine = spawn(game, name, 0);
    assert.ok(mine.stealthed, `${name}: no visible spawn frame`);
    assert.equal(game.canSee(enemy, mine), false, name);
    assert.equal(game.isConcealedFrom(mine, 0), false, 'owner still knows its own mines');
  }
  step(game, SIM_HZ * 2);
  for (const mine of game.objects.filter((o) => o.mine || o.template.demoTrap)) assert.equal(game.canSee(enemy, mine), false);
});

test('mine-only dozer detectors reveal mines but never ordinary stealth units, and detection expires', () => {
  const game = fixture();
  const mine = spawn(game, 'ChinaStandardMine', 0);
  const hero = spawn(game, 'GLAInfantryJarmenKell', 0, 750, 700);
  hero.disabledUntil = 10000;
  const dozer = spawn(game, 'AmericaVehicleDozer', 1, 800, 700);
  step(game, SIM_HZ * 4);
  assert.equal(game.canSee(dozer, mine), true);
  assert.ok(hero.stealthed);
  assert.equal(game.canSee(dozer, hero), false);
  dozer.x = 1500;
  step(game, SIM_HZ * 2);
  assert.equal(game.canSee(dozer, mine), false);
});

test('detector containment flags and disable state are respected', () => {
  const game = fixture();
  const mine = spawn(game, 'ChinaStandardMine', 0);
  const detector = spawn(game, 'AmericaInfantryPathfinder', 1, 800, 700);
  const carrier = spawn(game, 'AmericaVehicleChinook', 1, 800, 700);
  detector.containedIn = carrier.id;
  carrier.passengers.push(detector.id);
  step(game, SIM_HZ * 2);
  assert.equal(game.canSee(detector, mine), false);
  game.evacuate(carrier);
  step(game, SIM_HZ);
  assert.equal(game.canSee(detector, mine), true);
  detector.disabledUntil = game.frame + SIM_HZ * 4;
  step(game, SIM_HZ * 2);
  assert.equal(game.canSee(detector, mine), false);
  const gun = spawn(game, 'ChinaTankOverlordGattlingCannon', 1, 800, 700);
  gun.containedIn = carrier.id;
  carrier.passengers.push(gun.id);
  step(game, SIM_HZ);
  assert.equal(game.canSee(gun, mine), true, 'the Overlord gun explicitly detects while contained');
});

test('stealth is broken by ability preparation, and combat bikes only inherit eligible rider stealth', () => {
  const game = fixture();
  const lotus = spawn(game, 'ChinaInfantryBlackLotus', 0);
  const bike = spawn(game, 'GLAVehicleCombatBike', 0, 1000, 700);
  step(game, SIM_HZ * 5);
  assert.ok(lotus.stealthed);
  assert.equal(bike.stealthed, false, 'a default rebel rider cannot make the bike invisible');
  lotus.disabledUntil = 10000; // isolate stealth eligibility from the ability state machine
  lotus.order = { kind: 'ability', power: '', target: 0, x: 0, y: 0, phase: 'prep', timer: 100 };
  step(game, 1);
  assert.equal(lotus.stealthed, false);
});


test('stealth garrisons hide ownership until detected or joined by ordinary infantry', () => {
  const game = fixture();
  const scenery = decodeMap(mapJson).objects.find((o) => game.templates.thing(o.name)?.container?.kind === 'garrison')!;
  const building = spawn(game, scenery.name, -1);
  const hero = spawn(game, 'GLAInfantryJarmenKell', 0);
  const enemy = spawn(game, 'AmericaInfantryRanger', 1, 800, 700);
  building.owner = 0;
  hero.containedIn = building.id;
  building.passengers.push(hero.id);
  assert.equal(game.apparentOwner(building, 1), -1);
  assert.equal(game.apparentOwner(building, 0), 0);
  assert.equal(game.isEnemy(enemy, building), false);
  const detector = spawn(game, 'AmericaInfantryPathfinder', 1, 800, 700);
  step(game, 1);
  assert.equal(game.apparentOwner(building, 1), 0);
  game.kill(detector, 'REMOVED', true);
  step(game, SIM_HZ * 2);
  assert.equal(game.apparentOwner(building, 1), -1);
  const ranger = spawn(game, 'AmericaInfantryRanger', 0);
  ranger.containedIn = building.id;
  building.passengers.push(ranger.id);
  assert.equal(game.apparentOwner(building, 1), 0);
});

test('disguised trucks appear friendly to the copied side until a detector reveals them', () => {
  const game = fixture();
  const truck = spawn(game, 'GLAVehicleBombTruck', 0);
  const enemy = spawn(game, 'AmericaInfantryRanger', 1, 800, 700);
  truck.disguise = 'AmericaVehicleHumvee';
  truck.disguiseOwner = 1;
  truck.stealthed = true;
  assert.equal(game.canSee(enemy, truck), true);
  assert.equal(game.apparentOwner(truck, 1), 1);
  assert.equal(game.appearsEnemy(enemy, truck), false);
  assert.equal(game.isEnemy(enemy, truck), true, 'disguise does not change physical ownership');
  spawn(game, 'AmericaInfantryPathfinder', 1, 800, 700);
  step(game, 1);
  assert.equal(truck.disguise, undefined);
  assert.equal(game.isEnemy(enemy, truck), true);
});


test('Sneak Attack has a usable construction button, rejects blocked placement, and creates one tunnel with retained health', () => {
  const game = fixture();
  const center = spawn(game, 'GLACommandCenter', 0, 400, 400);
  const power = 'SuperweaponSneakAttack';
  game.players[0]!.sciences.add('SCIENCE_SneakAttack');
  const button = game.templates.commandButtons(center.commandSet).find((b) => b.power === power);
  assert.equal(button?.kind, 'power');
  const send = (x: number, y: number): void => game.step([{ slot: 0, cmd: { t: 'powerConstruct', id: center.id, power, x, y, angle: 1 } }]);
  send(center.x, center.y);
  assert.equal(game.objects.some((o) => o.template.name === 'GLASneakAttackTunnelNetworkStart'), false);
  assert.equal(game.powers.cooldown(center, power), 0);
  send(1100, 1100);
  const marker = game.objects.find((o) => o.template.name === 'GLASneakAttackTunnelNetworkStart')!;
  assert.ok(marker);
  assert.equal(marker.angle, 1);
  marker.health = 600;
  assert.ok(game.powers.cooldown(center, power) > 0);
  step(game, SIM_HZ * 5);
  const tunnels = game.objects.filter((o) => !o.dead && o.template.name === 'GLASneakAttackTunnelNetwork');
  assert.equal(tunnels.length, 1, 'the power and generic death paths must not each make a replacement');
  assert.equal(tunnels[0]!.health, tunnels[0]!.maxHealth - 400);
  assert.equal(tunnels[0]!.angle, 1);
  assert.equal(tunnels[0]!.template.container?.kind, 'tunnel');
});

test('idle defenders do not auto-acquire a friendly-looking bomb truck, but still fight real enemies', () => {
  const game = fixture();
  const defender = spawn(game, 'AmericaTankCrusader', 0, 700, 700);
  const truck = spawn(game, 'GLAVehicleBombTruck', 1, 800, 700);
  truck.disguise = 'AmericaVehicleHumvee';
  truck.disguiseOwner = 0;
  truck.stealthed = true;
  truck.disabledUntil = 10000;
  step(game, SIM_HZ * 3);
  assert.equal(orderOf(defender).kind, 'idle');
  assert.equal(truck.health, truck.maxHealth);
  truck.disguise = undefined;
  truck.stealthed = false;
  truck.stealthEnabled = false;
  step(game, SIM_HZ);
  assert.equal(orderOf(defender).kind, 'attack');
});

test('neutron mine blast spares allies and aircraft, kills infantry and leaves recoverable vehicle hulls', () => {
  const game = fixture();
  const center = { x: 900, y: 900 };
  const marker = spawn(game, 'NeutronBlastObject', 0, center.x, center.y);
  const tank = spawn(game, 'ChinaTankBattleMaster', 1, 905, 900);
  const infantry = spawn(game, 'AmericaInfantryRanger', 1, 908, 900);
  const ally = spawn(game, 'ChinaTankBattleMaster', 0, 900, 905);
  const air = spawn(game, 'AmericaVehicleChinook', 1, 900, 908);
  const outside = spawn(game, 'ChinaTankBattleMaster', 1, 921, 900);
  game.kill(marker);
  assert.equal(infantry.dead, true);
  assert.equal(tank.health, tank.maxHealth);
  assert.equal(tank.owner, -1);
  assert.equal(game.isDisabled(tank), true);
  assert.equal(ally.owner, 0);
  assert.equal(air.owner, 1, 'AIRCRAFT excluded even when grounded');
  assert.equal(outside.owner, 1, 'radius is measured center to center, not to the hull edge');
  const recruit = spawn(game, 'AmericaInfantryRanger', 0, 905, 900);
  game.step([{ slot: 0, cmd: { t: 'enter', ids: [recruit.id], target: tank.id } }]);
  step(game, SIM_HZ);
  assert.equal(tank.owner, 0);
  assert.equal(game.isDisabled(tank), false);
});

test('neutron shells clear shared tunnel occupants and Overlord bunkers without deleting their add-ons', () => {
  const game = fixture();
  const tunnel = spawn(game, 'GLATunnelNetwork', 1, 860, 850);
  const remote = spawn(game, 'GLATunnelNetwork', 1, 1500, 1500);
  const passenger = spawn(game, 'GLAInfantryRebel', 1, 1500, 1500);
  passenger.containedIn = remote.id;
  game.players[1]!.tunnel.push(passenger.id);
  const overlord = spawn(game, 'ChinaTankOverlord', 1, 940, 900);
  const bunker = spawn(game, 'ChinaTankOverlordBattleBunker', 1, 940, 900);
  bunker.containedIn = overlord.id;
  overlord.passengers.push(bunker.id);
  const soldier = spawn(game, 'ChinaInfantryRedguard', 1, 940, 900);
  soldier.containedIn = bunker.id;
  bunker.passengers.push(soldier.id);
  const marker = spawn(game, 'NeutronCannonShell', 0, 900, 900);
  game.kill(marker);
  assert.equal(passenger.dead, true);
  assert.equal(soldier.dead, true);
  assert.equal(bunker.dead, false);
  assert.equal(overlord.owner, -1);
  assert.equal(game.passengersOf(tunnel).length, 0);
});

test('the actual Nuke Cannon secondary projectile performs the neutron blast at impact', () => {
  const game = fixture();
  const cannon = spawn(game, 'ChinaVehicleNukeLauncher', 0, 500, 700);
  const tank = spawn(game, 'ChinaTankBattleMaster', 1, 800, 700);
  tank.disabledUntil = 10000;
  game.step([{ slot: 0, cmd: { t: 'fireWeapon', ids: [cannon.id], slot: 1, x: 800, y: 700 } }]);
  step(game, SIM_HZ * 8);
  assert.equal(tank.owner, -1);
  assert.equal(tank.unmanned, true);
  assert.ok(tank.health > tank.maxHealth * 0.99);
});

for (const action of ['destroy', 'sell', 'capture'] as const) {
  test(`${action} cancels and refunds queued research, allowing it at another producer`, () => {
    const game = fixture();
    const first = spawn(game, 'AmericaBarracks', 0, 600, 600);
    const second = spawn(game, 'AmericaBarracks', 0, 1000, 600);
    const upgrade = 'Upgrade_AmericaRangerFlashBangGrenade';
    const before = game.players[0]!.money;
    game.step([{ slot: 0, cmd: { t: 'upgrade', id: first.id, upgrade } }]);
    assert.equal(game.players[0]!.researching.has(upgrade), true);
    assert.ok(game.players[0]!.money < before);
    if (action === 'destroy') game.kill(first);
    else if (action === 'capture') game.capture(first, 1);
    else game.step([{ slot: 0, cmd: { t: 'sell', id: first.id } }]);
    assert.equal(first.queue.length, 0);
    assert.equal(game.players[0]!.researching.has(upgrade), false);
    assert.equal(game.players[0]!.money, before);
    game.step([{ slot: 0, cmd: { t: 'upgrade', id: second.id, upgrade } }]);
    assert.equal(second.queue.length, 1);
    assert.equal(game.players[0]!.researching.has(upgrade), true);
  });
}

test('sniping an Overlord transfers its add-on to neutral, ejects its infantry, and recaptures the add-on with the hull', () => {
  const game = fixture();
  const overlord = spawn(game, 'ChinaTankOverlord', 1);
  const bunker = spawn(game, 'ChinaTankOverlordBattleBunker', 1);
  bunker.containedIn = overlord.id;
  overlord.passengers.push(bunker.id);
  const soldier = spawn(game, 'ChinaInfantryRedguard', 1);
  soldier.containedIn = bunker.id;
  bunker.passengers.push(soldier.id);
  game.detonate(game.templates.weapon('GLAJarmenKellVehiclePilotSniperRifle')!, 0, 700, 700, 0);
  assert.equal(overlord.owner, -1);
  assert.equal(bunker.owner, -1);
  assert.equal(bunker.containedIn, overlord.id);
  assert.equal(soldier.containedIn, 0);
  assert.equal(soldier.owner, 1);
  assert.equal(soldier.dead, false);
  const ranger = spawn(game, 'AmericaInfantryRanger', 0, 675, 700);
  game.step([{ slot: 0, cmd: { t: 'enter', ids: [ranger.id], target: overlord.id } }]);
  step(game, SIM_HZ * 2);
  assert.equal(overlord.owner, 0);
  assert.equal(bunker.owner, 0);
});

test('dozers safely disarm detected mines and continue through nearby mines', () => {
  const game = fixture();
  const dozer = spawn(game, 'AmericaVehicleDozer', 0, 620, 700);
  const mine = spawn(game, 'ChinaClusterMine', 1, 700, 700);
  const next = spawn(game, 'ChinaClusterMine', 1, 730, 700);
  step(game, SIM_HZ);
  assert.ok(game.weaponFor(dozer, mine)?.damageType === 'DISARM');
  game.step([{ slot: 0, cmd: { t: 'attack', ids: [dozer.id], target: mine.id } }]);
  step(game, SIM_HZ * 20);
  assert.ok(mine.dead && next.dead, 'both mines removed');
  assert.equal(dozer.health, dozer.maxHealth, 'clearing approach never detonates mines');
});

test('disarming regenerating mines masks them without explosions and healing restores them', () => {
  const game = fixture();
  const mine = spawn(game, 'ChinaStandardMine', 1);
  assert.ok(mine.mine?.regenerates);
  game.detonate(game.templates.weapon('DozerMineDisarmingWeapon')!, 0, mine.x, mine.y, 0);
  assert.equal(mine.dead, false);
  assert.equal(mine.mine.remaining, 0);
  assert.equal(mine.masked, true);
  assert.ok(mine.modelFlags.has('RUBBLE'));
  step(game, SIM_HZ * 90);
  assert.ok(mine.mine.remaining > 0);
  assert.equal(mine.masked, false);
  assert.equal(mine.modelFlags.has('RUBBLE'), false);
});

test('workers disarm demo traps without triggering the demolition explosion', () => {
  const game = fixture();
  const worker = spawn(game, 'GLAInfantryWorker', 0, 620, 700);
  const trap = spawn(game, 'GLADemoTrap', 1, 700, 700);
  spawn(game, 'AmericaVehicleScoutDrone', 0, 700, 750);
  step(game, SIM_HZ);
  game.step([{ slot: 0, cmd: { t: 'attack', ids: [worker.id], target: trap.id } }]);
  step(game, SIM_HZ * 20);
  assert.ok(trap.dead);
  assert.equal(worker.health, worker.maxHealth);
});

test('a working dozer can switch directly from repair to clearing a mine', () => {
  const game = fixture();
  const dozer = spawn(game, 'AmericaVehicleDozer', 0, 620, 700);
  const building = spawn(game, 'AmericaPowerPlant', 0, 550, 700);
  building.health /= 2;
  const mine = spawn(game, 'ChinaClusterMine', 1, 700, 700);
  game.step([{ slot: 0, cmd: { t: 'repair', ids: [dozer.id], target: building.id } }]);
  step(game, SIM_HZ);
  assert.equal(dozer.order.kind, 'repair');
  game.step([{ slot: 0, cmd: { t: 'attack', ids: [dozer.id], target: mine.id } }]);
  step(game, SIM_HZ * 15);
  assert.ok(mine.dead);
  assert.equal(dozer.health, dozer.maxHealth);
});

test('idle construction units repair nearby friendly structures before looking for mines', () => {
  for (const name of ['AmericaVehicleDozer', 'ChinaVehicleDozer', 'GLAInfantryWorker']) {
    const game = fixture();
    const worker = spawn(game, name, 0, 620, 700);
    const building = spawn(game, 'AmericaPowerPlant', 0, 550, 700);
    building.health /= 2;
    const before = building.health;
    step(game, SIM_HZ * 10);
    assert.equal(worker.order.kind, 'repair', name);
    assert.ok(building.health > before, name);
  }
});

for (const [faction, powerName, barracksName, infantryName] of [
  ['FactionAmerica', 'AmericaPowerPlant', 'AmericaBarracks', 'AmericaInfantryRanger'],
  ['FactionChina', 'ChinaPowerPlant', 'ChinaBarracks', 'ChinaInfantryRedguard'],
  ['FactionGLA', '', 'GLABarracks', 'GLAInfantryRebel'],
] as const) {
  test(`${faction} builds and trains from normal starting forces on the real Tournament Desert map`, () => {
    const game = new Game(decodeMap(mapJson), new TemplateStore(new Rules(rulesJson), bones), [
      { slot: 0, name: 'Builder', faction, color: 0xff0000 },
      { slot: 1, name: 'Opponent', faction: 'FactionAmerica', color: 0x0000ff },
    ], 12345);
    const builder = game.objects.find((o) => o.owner === 0 && o.template.isDozer)!;
    assert.ok(builder);
    const build = (name: string) => {
      const template = game.templates.thing(name)!;
      let point: { x: number; y: number } | undefined;
      for (let r = 100; r <= 500 && !point; r += 50) {
        for (let n = 0; n < 16; n++) {
          const x = Math.round(builder.x + Math.cos(n * Math.PI / 8) * r);
          const y = Math.round(builder.y + Math.sin(n * Math.PI / 8) * r);
          if (game.canPlace(template, x, y, 0, builder)) { point = { x, y }; break; }
        }
      }
      assert.ok(point, `${name}: valid foundation`);
      const money = game.players[0]!.money;
      game.step([{ slot: 0, cmd: { t: 'build', id: builder.id, template: name, ...point, angle: 0 } }]);
      const site = game.objects.find((o) => o.owner === 0 && o.template.name === name)!;
      assert.ok(site, `${name}: command creates foundation`);
      assert.ok(game.players[0]!.money < money, 'construction consumes cash');
      step(game, SIM_HZ * 90);
      assert.equal(site.built, 1, `${name}: reachable foundation finishes`);
      return site;
    };
    if (powerName) build(powerName);
    const barracks = build(barracksName);
    game.step([{ slot: 0, cmd: { t: 'train', id: barracks.id, template: infantryName } }]);
    step(game, SIM_HZ * 40);
    assert.ok(game.objects.some((o) => o.owner === 0 && o.template.name === infantryName && !o.containedIn));
    assert.equal(game.players[0]!.defeated, false);
  });
}

test('wire-encoded mine clearing, neutron fire and waypoints reproduce full simulation state on reconnect', () => {
  const prepare = () => {
    const game = fixture();
    const dozer = spawn(game, 'AmericaVehicleDozer', 0, 620, 700);
    const mines = [700, 730, 760].map((x) => spawn(game, 'ChinaClusterMine', 1, x, 700));
    const cannon = spawn(game, 'ChinaVehicleNukeLauncher', 0, 500, 1100);
    const tank = spawn(game, 'ChinaTankBattleMaster', 1, 800, 1100);
    tank.disabledUntil = 10000;
    const ranger = spawn(game, 'AmericaInfantryRanger', 0, 600, 1400);
    return { game, dozer, mines, cannon, ranger };
  };
  const live = prepare();
  const log = new Map<number, Command[]>([
    [SIM_HZ, [{ t: 'attack', ids: [live.dozer.id], target: live.mines[0]!.id }]],
    [SIM_HZ * 2, [{ t: 'fireWeapon', ids: [live.cannon.id], slot: 1, x: 800, y: 1100 }]],
    [SIM_HZ * 3, [{ t: 'waypoint', ids: [live.ranger.id], x: 700, y: 1450 }, { t: 'waypoint', ids: [live.ranger.id], x: 800, y: 1450 }]],
  ]);
  const frames = SIM_HZ * 30;
  const wire = Array.from({ length: frames }, (_, frame) => (log.get(frame) ?? []).map(encodeCommand));
  for (let frame = 0; frame < frames; frame++) live.game.step((log.get(frame) ?? []).map((cmd) => ({ slot: 0, cmd })));
  // A rejoining client starts fresh and replays the saved network turns.
  const rejoined = prepare();
  for (const commands of wire) rejoined.game.step(commands.map((bytes) => ({ slot: 0, cmd: decodeCommand(new ByteReader(bytes)) })));
  assert.equal(rejoined.game.hash(), live.game.hash());
  // Compare orders, detection, regeneration and queue state too: the lightweight network hash
  // alone cannot establish parity for these fields.
  assert.deepEqual(rejoined.game.objects, live.game.objects);
  assert.deepEqual(rejoined.game.players, live.game.players);
  assert.deepEqual(rejoined.game.projectiles, live.game.projectiles);
  assert.ok(live.mines.every((mine) => mine.dead));
});

for (const name of ['ChinaGattlingCannon', 'AmericaPatriotBattery', 'ChinaTankGattling']) {
  test(`${name} aims in elevation and returns to the original 45-degree idle pitch`, () => {
    const game = fixture();
    const turret = spawn(game, name, 0, 700, 700);
    assert.equal(turret.turretPitch, Math.PI / 4);
    const target = spawn(game, 'ChinaTankBattleMaster', 1, 850, 700);
    target.disabledUntil = 10000;
    game.step([{ slot: 0, cmd: { t: 'attack', ids: [turret.id], target: target.id } }]);
    step(game, SIM_HZ);
    assert.ok(turret.turretPitch < Math.PI / 4 - 0.1, 'ground target lowers barrels');
    assert.ok(turret.turretPitch >= turret.template.turretElevation.minimum);
    game.kill(target, 'REMOVED', true);
    step(game, SIM_HZ * 6);
    assert.ok(Math.abs(turret.turretPitch - Math.PI / 4) < 0.001, 'idle pitch is restored');
  });
}

test('transport boarding and spaced exits play original sounds; command spam cannot bypass exit delay', () => {
  const game = fixture();
  const car = spawn(game, 'AmericaVehicleHumvee', 0);
  const soldiers = [0, 1, 2].map(() => spawn(game, 'AmericaInfantryRanger', 0, 705, 700));
  game.step([{ slot: 0, cmd: { t: 'enter', ids: soldiers.map((s) => s.id), target: car.id } }]);
  assert.equal(car.passengers.length, 3);
  assert.ok(game.events.some((e) => e.t === 'sound' && e.event === 'HumveeEnter'));
  const exits: number[] = [];
  for (let n = 0; n < 20; n++) {
    const before: number = car.passengers.length;
    game.step([{ slot: 0, cmd: { t: 'evacuate', id: car.id } }]);
    if (car.passengers.length < before) {
      exits.push(game.frame * ENGINE_FRAMES_PER_TICK + 1);
      assert.equal(before - car.passengers.length, 1);
      assert.ok(game.events.some((e) => e.t === 'sound' && e.event === 'HumveeExit'));
    }
  }
  assert.equal(exits.length, 3);
  for (let n = 1; n < exits.length; n++) assert.ok(exits[n]! - exits[n - 1]! >= car.template.container!.exitDelay!);
  assert.ok(soldiers.every((s) => s.containedIn === 0 && !s.dead));
});

test('Battle Bus passengers can unload after its transition to a bunkered hulk (upstream issue 82)', () => {
  const game = fixture();
  const bus = spawn(game, 'GLAVehicleBattleBus', 0);
  const soldier = spawn(game, 'GLAInfantryRebel', 0, 705, 700);
  game.step([{ slot: 0, cmd: { t: 'enter', ids: [soldier.id], target: bus.id } }]);
  assert.equal(soldier.containedIn, bus.id);
  game.detonate({ ...game.templates.weapon('RangerAdvancedCombatRifle')!, damage: 100000 }, 1, bus.x, bus.y, 0);
  step(game, 300);
  assert.equal(bus.secondLife, 2);
  game.step([{ slot: 0, cmd: { t: 'evacuate', id: bus.id } }]);
  step(game, 20);
  assert.equal(soldier.containedIn, 0);
  assert.equal(soldier.dead, false);
});

test('small toxin and radiation fields cannot erase a larger contamination field (upstream issue 55)', () => {
  for (const small of ['PoisonFieldSmall', 'RadiationFieldSmall']) {
    const game = fixture();
    const large = spawn(game, 'PoisonFieldLarge', 0);
    step(game, 2);
    spawn(game, small, 1);
    step(game, 3);
    assert.equal(large.dead, false, small);
    assert.equal(large.health, large.maxHealth);
    game.detonate(game.templates.weapon('HazardFieldCoreWeapon')!, 1, large.x, large.y, 0);
    assert.equal(large.dead, true, 'dedicated cleanup still works');
  }
});

test('periodic hazard weapons respect their clip reload and equal fields still replace older fields', () => {
  const game = fixture();
  const old = spawn(game, 'PoisonFieldSmall', 0);
  step(game, 2);
  const core = old.template.periodicWeapons.findIndex((p) => p.weapon.damageType === 'HAZARD_CLEANUP');
  assert.ok(old.nextPeriodicFire[core]! > game.frame + 1000);
  const fresh = spawn(game, 'PoisonFieldSmall', 0);
  step(game, 2);
  assert.equal(old.dead, true);
  assert.equal(fresh.dead, false);
});

test('rebuilding an Internet Center cannot immediately retrigger Satellite Hack Two (upstream issue 2792)', () => {
  const game = fixture();
  const center = spawn(game, 'ChinaInternetCenter', 0);
  const enemy = spawn(game, 'ChinaTankBattleMaster', 1, 1500, 1500);
  center.upgrades.add('Upgrade_ChinaSatelliteHackTwo');
  step(game, 1);
  assert.equal(game.visionSharedWith(enemy, 0), false);
  const interval = center.template.spyVision[1]!.interval;
  step(game, interval);
  assert.equal(game.visionSharedWith(enemy, 0), true);
  game.kill(center, 'REMOVED', true);
  const replacement = spawn(game, 'ChinaInternetCenter', 0);
  replacement.upgrades.add('Upgrade_ChinaSatelliteHackTwo');
  step(game, 1);
  assert.equal(game.visionSharedWith(enemy, 0), false);
  assert.ok(replacement.spy[1]!.nextAt >= game.frame + interval - 1);
});

for (const name of ['AmericaTankMicrowave', 'ChinaTankECM']) {
  test(`${name} suspends its periodic emitter after firing its main weapon`, () => {
    const game = fixture();
    const unit = spawn(game, name, 0);
    const module = unit.template.periodicWeapons[0]!;
    assert.equal(module.exclusiveDelayFrames, SIM_HZ);
    unit.lastFireFrame = game.frame;
    for (let n = 0; n < module.exclusiveDelayFrames; n++) {
      game.step([]);
      assert.ok(!game.events.some((e) => e.t === 'impact' && e.weapon.name === module.weapon.name));
    }
    game.step([]);
    assert.ok(game.events.some((e) => e.t === 'impact' && e.weapon.name === module.weapon.name));
  });
}

test('direct weapon and switch commands cannot bypass the SCUD Storm special-power timer', () => {
  const game = fixture();
  const storm = spawn(game, 'GLAScudStorm', 0);
  game.step([
    { slot: 0, cmd: { t: 'switchWeapon', ids: [storm.id], slot: 0 } },
    { slot: 0, cmd: { t: 'fireWeapon', ids: [storm.id], slot: 0, x: 1300, y: 1300 } },
  ]);
  assert.equal(storm.weaponLock, -1);
  assert.equal(storm.order.kind, 'idle');
  for (let n = 0; n < SIM_HZ * 15; n++) {
    game.step([]);
    assert.ok(!game.events.some((e) => e.t === 'fire' && e.id === storm.id));
  }
  assert.ok(game.powers.cooldown(storm, 'SuperweaponScudStorm') > 0);
});

for (const [name, power, seconds] of [
  ['GLAScudStorm', 'SuperweaponScudStorm', 300],
  ['ChinaNuclearMissileLauncher', 'SuperweaponNeutronMissile', 360],
  ['AmericaParticleCannonUplink', 'SuperweaponParticleUplinkCannon', 240],
] as const) {
  test(`${name} starts with its original charge time even though it has a sidebar shortcut`, () => {
    const game = fixture();
    const weapon = spawn(game, name, 0);
    assert.equal(game.powers.cooldown(weapon, power), seconds);
    step(game, SIM_HZ);
    assert.ok(game.powers.cooldown(weapon, power) >= seconds - 1);
  });
}

test('power outages disable powered defenses and pause superweapon recharge without dropping energy demand', () => {
  const game = fixture();
  const gun = spawn(game, 'AmericaPatriotBattery', 0);
  const cannon = spawn(game, 'AmericaParticleCannonUplink', 0, 900, 900);
  step(game, 2);
  assert.equal(game.isDisabled(gun), false);
  const ready = game.powers.readyFrame(cannon, game.templates.specialPower('SuperweaponParticleUplinkCannon')!);
  for (const o of game.objects) if (o.owner === 0 && o.template.energy > 0) game.kill(o, 'REMOVED', true);
  step(game, SIM_HZ * 2);
  assert.equal(game.isDisabled(gun), true);
  assert.equal(game.isDisabled(cannon), true);
  assert.equal(game.players[0]!.energyConsumed, 13);
  assert.equal(game.powers.readyFrame(cannon, game.templates.specialPower('SuperweaponParticleUplinkCannon')!), ready + SIM_HZ * 2);
  for (let i = 0; i < 3; i++) spawn(game, 'AmericaPowerPlant', 0, 300 + i * 100, 400);
  step(game, 1);
  assert.equal(game.isDisabled(gun), false);
  assert.equal(game.isDisabled(cannon), false);
});

test('superweapon timer registration is deterministic while the source is already without power', () => {
  const game = fixture();
  for (const o of game.objects) if (o.owner === 0 && o.template.energy > 0) game.kill(o, 'REMOVED', true);
  const cannon = spawn(game, 'AmericaParticleCannonUplink', 0);
  const power = game.templates.specialPower('SuperweaponParticleUplinkCannon')!;
  step(game, SIM_HZ * 2);
  const remaining = game.powers.peekReadyFrame(cannon, power)! - game.frame;
  assert.ok(Math.abs(remaining - power.reloadFrames) <= 1);
  step(game, SIM_HZ);
  assert.equal(game.powers.peekReadyFrame(cannon, power)! - game.frame, remaining);
});

test('disabled units cannot keep firing their passive emitters or point-defense lasers', () => {
  const game = fixture();
  const microwave = spawn(game, 'AmericaTankMicrowave', 0);
  const avenger = spawn(game, 'AmericaTankAvenger', 0, 1000, 700);
  const infantry = spawn(game, 'ChinaInfantryRedguard', 1, 1005, 700);
  microwave.disabledUntil = avenger.disabledUntil = game.frame + SIM_HZ * 3;
  avenger.pdTarget = infantry.id;
  avenger.pdScanIn = SIM_HZ * 10;
  for (let n = 0; n < SIM_HZ * 2; n++) {
    game.step([]);
    assert.ok(!game.events.some((e) => e.t === 'fire' && e.id === avenger.id));
    assert.ok(!game.events.some((e) => e.t === 'impact' && e.weapon.name === microwave.template.periodicWeapons[0]!.weapon.name));
  }
  microwave.disabledUntil = avenger.disabledUntil = 0;
  game.step([]);
  assert.ok(game.events.some((e) => e.t === 'impact' && e.weapon.name === microwave.template.periodicWeapons[0]!.weapon.name));
});

test('placement previews cannot reveal concealed blockers, while simulation placement still rejects overlap', () => {
  const game = fixture();
  const builder = spawn(game, 'AmericaVehicleDozer', 0, 400, 700);
  const enemy = spawn(game, 'ChinaBarracks', 1, 900, 900);
  const building = game.templates.thing('AmericaBarracks')!;
  const preview = game.placementCheck(building, enemy.x, enemy.y, 0, builder, (o) => o.owner === 0);
  assert.equal(preview.code, 'OK');
  assert.deepEqual(preview.blockers, []);
  const actual = game.placementCheck(building, enemy.x, enemy.y, 0, builder);
  assert.equal(actual.code, 'OBJECTS_IN_THE_WAY');
  assert.deepEqual(actual.blockers.map((o) => o.id), [enemy.id]);
});


test('salvage survives explosions and scaffold placement, and remains collectible by GLA', () => {
  const game = fixture();
  const crate = spawn(game, 'SalvageCrate', -1, 1000, 700);
  game.detonate({ ...game.templates.weapon('RangerAdvancedCombatRifle')!, damage: 100000, radius: 100 }, 0, crate.x, crate.y, 0);
  assert.equal(crate.dead, false, 'default inactive body cannot take ordinary weapon damage');
  const builder = spawn(game, 'AmericaVehicleDozer', 0, 800, 700);
  game.step([{ slot: 0, cmd: { t: 'build', id: builder.id, template: 'AmericaPowerPlant', x: crate.x, y: crate.y, angle: 0 } }]);
  const site = game.objects.find((o) => o.template.name === 'AmericaPowerPlant' && o.x === crate.x && o.y === crate.y);
  assert.ok(site, 'scaffold was actually placed over the crate');
  assert.equal(crate.dead, false, 'scaffold must not remove salvage');
  game.kill(site, 'REMOVED', true);
  const collector = spawn(game, 'GLAVehicleTechnical', 1, crate.x, crate.y);
  step(game, 1);
  assert.equal(crate.dead, false, 'a China-owned salvager lacks the pickup science');
  game.players[1]!.sciences.add('SCIENCE_GLA');
  step(game, 1);
  assert.equal(crate.dead, true);
  assert.equal(collector.weaponFlags.has('CRATEUPGRADE_ONE'), true);
});


test('inherited elite healing waits five seconds after damage and stops while disabled', () => {
  const game = fixture();
  const elite = spawn(game, 'AmericaTankCrusader', 0);
  const veteran = spawn(game, 'AmericaTankCrusader', 0, 900, 700);
  elite.level = 2;
  veteran.level = 1;
  elite.health -= 100;
  veteran.health -= 100;
  elite.lastDamageFrame = veteran.lastDamageFrame = game.frame;
  const health = elite.health;
  step(game, SIM_HZ * 5);
  assert.equal(elite.health, health);
  step(game, 1);
  assert.equal(elite.health, health + 10);
  assert.equal(veteran.health, veteran.maxHealth - 100);
  elite.disabledUntil = game.frame + SIM_HZ * 3;
  step(game, SIM_HZ * 2);
  assert.equal(elite.health, health + 10);
  elite.disabledUntil = 0;
  elite.lastDamageFrame = game.frame;
  step(game, SIM_HZ * 5);
  assert.equal(elite.health, health + 10, 'new damage restarts the delay');
  step(game, 1);
  assert.equal(elite.health, health + 20);
});

test('Tournament Desert simulates flammable palms but keeps optimized trees client-side', () => {
  const game = new Game(decodeMap(mapJson), new TemplateStore(new Rules(rulesJson), bones), [
    { slot: 0, name: 'USA', faction: 'FactionAmerica', color: 0xff0000 },
    { slot: 1, name: 'China', faction: 'FactionChina', color: 0x0000ff },
  ], 12345);
  assert.equal(game.objects.filter((o) => o.template.kindOf.has('SHRUBBERY') && o.template.flammable).length, 27);
  assert.equal(game.objects.some((o) => o.template.kindOf.has('OPTIMIZED_TREE')), false);
});

test('palms ignite, spread fire and hurt touching infantry without dying from ordinary flame damage', () => {
  const game = fixture();
  const palm = spawn(game, 'TreePalm1', -1);
  const neighbor = spawn(game, 'TreePalm2', -1, 730, 700);
  const infantry = spawn(game, 'AmericaInfantryRanger', 0, 700, 700);
  const health = infantry.health;
  const flame = { ...game.templates.weapon('TreeFireDealDamageWeapon')!, damage: 3, radius: 1 };
  game.detonate(flame, 1, palm.x, palm.y, 0);
  assert.equal(palm.flame, 1);
  assert.equal(palm.dead, false);
  step(game, 1);
  assert.ok(infantry.health < health - 3, 'burning collision weapon damages touching infantry');
  step(game, SIM_HZ * 3);
  assert.ok(neighbor.flame > 0 || neighbor.smoldering, 'fire spreads to the adjacent palm');
  assert.equal(palm.dead, false);
  assert.ok(palm.smoldering);
});

test('a moving tank topples a palm, creates its stump, and finishes with TOPPLED death', () => {
  const game = fixture();
  const palm = spawn(game, 'TreePalm1', -1, 760, 700);
  const tank = spawn(game, 'AmericaTankCrusader', 0, 700, 700);
  game.step([{ slot: 0, cmd: { t: 'move', ids: [tank.id], x: 900, y: 700, attackMove: false } }]);
  let died = false;
  for (let i = 0; i < SIM_HZ * 20; i++) {
    game.step([]);
    if (game.events.some((e) => e.t === 'death' && e.id === palm.id && e.deathType === 'TOPPLED')) died = true;
  }
  assert.ok(palm.treeTopple, 'collision starts the authoritative topple');
  assert.ok(palm.treeTopple.down, 'bounce eventually settles');
  assert.ok(died, 'the original toppled slow-death path is invoked');
  assert.ok(game.objects.some((o) => o.template.name === palm.template.treeTopple!.stump));
});

test('weapon bonuses add original increments across veterancy and upgrades', () => {
  const game = fixture();
  const tank = spawn(game, 'AmericaTankCrusader', 0);
  tank.level = 1;
  tank.bonusFlags.add('PLAYER_UPGRADE');
  const weapon = { ...tank.template.primary!, bonuses: new Map([
    ['VETERAN', { damage: 1.5, range: 1.2, rate: 1.25 }],
    ['PLAYER_UPGRADE', { damage: 1.25, range: 1.3, rate: 1.5 }],
  ]) };
  const global = game.templates.weaponBonusTable();
  const veteran = global.get('VETERAN');
  const upgrade = global.get('PLAYER_UPGRADE');
  const result = game.bonusOf(tank, weapon);
  assert.ok(Math.abs(result.damage - (1.75 + (veteran?.damage ?? 1) - 1 + (upgrade?.damage ?? 1) - 1)) < 1e-9);
  assert.ok(Math.abs(result.range - (1.5 + (veteran?.range ?? 1) - 1 + (upgrade?.range ?? 1) - 1)) < 1e-9);
  assert.ok(Math.abs(result.rate - (1.75 + (veteran?.rate ?? 1) - 1 + (upgrade?.rate ?? 1) - 1)) < 1e-9);
});

test('rate bonuses shorten clip reload without shortening the pre-attack windup', () => {
  const game = fixture();
  const tank = spawn(game, 'AmericaTankCrusader', 0);
  const target = spawn(game, 'ChinaTankBattleMaster', 1, 800, 700);
  const weapon = { ...tank.template.primary!, clipSize: 1, autoReload: 'YES' as const,
    delayFrames: 4, clipReloadFrames: 60, preAttackFrames: 12, preAttackType: 'PER_SHOT' as const,
    bonuses: new Map([['PLAYER_UPGRADE', { damage: 1, range: 1, rate: 2 }]]) };
  tank.bonusFlags.add('PLAYER_UPGRADE');
  const internal = game as unknown as {
    preAttackDone(o: GameObject, w: typeof weapon, target: number): boolean;
    fire(o: GameObject, w: typeof weapon, target: GameObject): void;
  };
  assert.equal(internal.preAttackDone(tank, weapon, target.id), false);
  assert.equal(tank.preAttackUntil - game.frame, 12);
  tank.clip = 1;
  internal.fire(tank, weapon, target);
  const rate = game.bonusOf(tank, weapon).rate;
  assert.equal(tank.cooldown, Math.round(60 / rate));
});

test('temporary death and field weapons inherit their source weapon damage bonus', () => {
  const game = fixture();
  const source = spawn(game, 'AmericaTankCrusader', 0);
  const target = spawn(game, 'ChinaTankBattleMaster', 1, 850, 700);
  source.bonusFlags.add('PLAYER_UPGRADE');
  const weapon = { ...game.templates.weapon('RangerAdvancedCombatRifle')!, damage: 10,
    damageType: 'UNRESISTABLE', radius: 10, secondaryRadius: 0,
    bonuses: new Map([['PLAYER_UPGRADE', { damage: 2, range: 1, rate: 1 }]]) };
  const before = target.health;
  game.detonate(weapon, source.owner, target.x, target.y, source.id);
  assert.equal(before - target.health, 10 * game.bonusOf(source, weapon).damage);
});

test('survivors can attack immediately after their transport is destroyed during unloading', () => {
  const game = fixture();
  const car = spawn(game, 'ChinaVehicleListeningOutpost', 0);
  const soldiers = car.passengers.map((id) => game.get(id)!);
  assert.equal(soldiers.length, 2);
  game.step([{ slot: 0, cmd: { t: 'evacuate', id: car.id } }]);
  game.kill(car, 'NORMAL', true);
  assert.ok(soldiers.every((s) => !s.dead && s.containedIn === 0));
  const target = spawn(game, 'ChinaTankBattleMaster', 1, 790, 700);
  target.disabledUntil = 10000;
  const fired = new Set<number>();
  for (let i = 0; i < SIM_HZ * 5; i++) {
    game.step(i ? [] : [{ slot: 0, cmd: { t: 'attack', ids: soldiers.map((s) => s.id), target: target.id } }]);
    for (const event of game.events) if (event.t === 'fire') fired.add(event.id);
  }
  assert.ok(soldiers.every((s) => fired.has(s.id)), 'all evacuated infantry regain combat control');
});

for (const [label, flag, expectedFrames] of [['regular', '', 3], ['salvage one', 'CRATEUPGRADE_ONE', 2], ['salvage two', 'CRATEUPGRADE_TWO', 1]] as const) {
  test(`Quad Cannon ${label} fires at original 30 Hz weapon intervals`, () => {
    const game = fixture();
    const quad = spawn(game, 'GLAVehicleQuadCannon', 0);
    if (flag) quad.weaponFlags.add(flag);
    const target = spawn(game, 'ChinaTankBattleMaster', 1, 800, 700);
    target.health = target.maxHealth = 100000;
    target.disabledUntil = 10000;
    const fired: number[] = [];
    for (let i = 0; i < SIM_HZ * 3; i++) {
      game.step(i ? [] : [{ slot: 0, cmd: { t: 'attack', ids: [quad.id], target: target.id } }]);
      for (const event of game.events) if (event.t === 'fire' && event.id === quad.id) fired.push(game.frame);
    }
    assert.equal(SIM_HZ, 30);
    assert.ok(fired.length > 10);
    for (let i = 1; i < fired.length; i++) assert.equal(fired[i]! - fired[i - 1]!, expectedFrames);
  });
}

test('SCUD random shot delay preserves its original range and deterministic sequence', () => {
  const run = (): number[] => {
    const game = fixture();
    const tank = spawn(game, 'AmericaTankCrusader', 0);
    const target = spawn(game, 'ChinaTankBattleMaster', 1, 800, 700);
    const scud = game.templates.weapon('ScudStormWeapon')!;
    assert.equal(scud.delayFrames, 3);
    assert.equal(scud.delayMaxFrames, 30);
    const weapon = { ...tank.template.primary!, delayFrames: scud.delayFrames, delayMaxFrames: scud.delayMaxFrames, clipSize: 0 };
    const internal = game as unknown as { fire(o: GameObject, w: typeof weapon, target: GameObject): void };
    const delays: number[] = [];
    for (let i = 0; i < 40; i++) { internal.fire(tank, weapon, target); delays.push(tank.cooldown); }
    assert.ok(delays.every((delay) => delay >= 3 && delay <= 30));
    assert.ok(new Set(delays).size > 10, 'the original Min/Max range must not collapse to its minimum');
    return delays;
  };
  assert.deepEqual(run(), run());
});

test('Quad Cannon salvage never reduces ground DPS across ranks and support bonuses (upstream issue 56)', () => {
  const game = fixture();
  const quad = spawn(game, 'GLAVehicleQuadCannon', 0);
  const names = ['QuadCannonGun', 'QuadCannonGunUpgradeOne', 'QuadCannonGunUpgradeTwo'];
  for (const flags of [[], ['PLAYER_UPGRADE'], ['ENTHUSIASTIC'], ['SUBLIMINAL'], ['TARGET_FAERIE_FIRE'], ['PLAYER_UPGRADE', 'SUBLIMINAL', 'TARGET_FAERIE_FIRE']]) {
    quad.bonusFlags = new Set(flags);
    for (quad.level = 0; quad.level <= 3; quad.level++) {
      const dps = names.map((name) => {
        const weapon = game.templates.weapon(name)!;
        const bonus = game.bonusOf(quad, weapon);
        return weapon.damage * bonus.damage * SIM_HZ / Math.max(1, Math.floor(weapon.delayFrames / bonus.rate));
      });
      assert.ok(dps[1]! >= dps[0]! - 1e-9, `rank ${quad.level}, ${flags}: first salvage must not weaken the gun`);
      assert.ok(dps[2]! >= dps[1]! - 1e-9, `rank ${quad.level}, ${flags}: second salvage must not weaken the gun`);
    }
  }
  quad.level = 3;
  quad.bonusFlags.clear();
  const air = game.templates.weapon('QuadCannonGunUpgradeTwoAir')!;
  assert.equal(game.bonusOf(quad, air).damage, 1.3, 'air guns retain original veterancy damage');
});

test('point defense ignores allied missiles and applies veterancy and missile armor to hostile ones', () => {
  const game = fixture();
  const paladin = spawn(game, 'AmericaTankPaladin', 0);
  const launcher = spawn(game, 'AmericaInfantryMissileDefender', 1, 730, 700);
  const internal = game as unknown as {
    fire(o: GameObject, w: NonNullable<typeof launcher.template.primary>, target: GameObject): void;
    updatePointDefense(o: GameObject): void;
  };
  internal.fire(launcher, launcher.template.primary!, paladin);
  const missile = game.projectiles[0]!;
  assert.ok(missile);
  missile.x = paladin.x + 10;
  missile.y = paladin.y;
  missile.z = 20;
  missile.health = 1000;
  game.players[0]!.team = game.players[1]!.team = 1;
  internal.updatePointDefense(paladin);
  assert.equal(paladin.pdTarget, 0);
  assert.equal(missile.health, 1000);
  game.players[1]!.team = 2;
  paladin.pdScanIn = 0;
  paladin.level = 3;
  const laser = paladin.template.pointDefense!.weapon;
  const expected = laser.damage * game.bonusOf(paladin, laser).damage * (missile.template.armor.get(laser.damageType) ?? missile.template.armor.get('DEFAULT') ?? 1);
  internal.updatePointDefense(paladin);
  assert.equal(missile.health, 1000 - expected);
  assert.equal(paladin.pdCooldown, laser.delayFrames, 'original point-defense timer does not use veterancy ROF');
});

test('nuclear radiation damage begins immediately but its field FX wait the original ten seconds', () => {
  const game = fixture();
  const field = spawn(game, 'NukeRadiationFieldWeapon', 0, 800, 700);
  const victim = spawn(game, 'ChinaTankBattleMaster', 1, 820, 700);
  victim.disabledUntil = 10000;
  const before = victim.health;
  let delayedFx = false;
  for (let i = 0; i < SIM_HZ * 12; i++) {
    game.step([]);
    for (const event of game.events) {
      if (event.t !== 'impact' || event.weapon.name !== 'NukeRadiationFieldWeapon') continue;
      if (game.frame - field.bornFrame < SIM_HZ * 10) assert.equal(event.weapon.fireFx, undefined);
      else if (event.weapon.fireFx) delayedFx = true;
    }
    if (i === SIM_HZ) assert.ok(victim.health < before, 'FX delay must not delay radiation damage');
  }
  assert.ok(delayedFx, 'normal field FX begin after the initial explosion interval');
});

test('weapon anti masks distinguish missiles, projectiles and airborne infantry', () => {
  const game = fixture();
  const internal = game as unknown as { weaponTargetsKind(w: NonNullable<ReturnType<TemplateStore['weapon']>>, target: GameObject): boolean };
  const rifle = game.templates.weapon('RangerAdvancedCombatRifle')!;
  const missile = spawn(game, 'MissileDefenderMissile', 1);
  assert.equal(internal.weaponTargetsKind(rifle, missile), false, 'ground weapons cannot acquire a missile as a ground unit');
  const laser = game.templates.weapon('PaladinPointDefenseLaser')!;
  assert.equal(internal.weaponTargetsKind(laser, missile), true);
  const ballistic = { ...missile, template: { ...missile.template, kindOf: new Set(['PROJECTILE', 'BALLISTIC_MISSILE']) } };
  const patriot = game.templates.weapon('PatriotMissileWeaponAir')!;
  assert.equal(internal.weaponTargetsKind(patriot, ballistic), true);
  assert.equal(internal.weaponTargetsKind(patriot, missile), false, 'ballistic permission must not imply small-missile permission');
  const ranger = spawn(game, 'AmericaInfantryRanger', 1);
  const airborne = { ...ranger, z: 200, template: { ...ranger.template, locomotor: { ...ranger.template.locomotor!, air: true, airborneTargetingHeight: 20 } } };
  assert.equal(internal.weaponTargetsKind({ ...rifle, antiAir: true, antiAirInfantry: false }, airborne), false);
  assert.equal(internal.weaponTargetsKind({ ...rifle, antiAir: false, antiAirInfantry: true }, airborne), true);
});

test('executed general powers create original temporary target sight and expire on time', () => {
  const game = fixture();
  const center = game.objects.find((o) => o.owner === 0 && o.template.name === 'AmericaCommandCenter')!;
  const power = game.templates.specialPower('SuperweaponDaisyCutter')!;
  game.players[0]!.sciences.add(power.requiredScience!);
  game.powers.execute(0, center.id, power.name, 1200, 1200, 0);
  const view = game.objects.find((o) => o.template.name === 'SuperweaponPing');
  assert.ok(view, 'original SpecialPowerViewObject must be created');
  assert.equal(view.owner, 0);
  assert.equal(view.x, 1200);
  assert.equal(view.y, 1200);
  assert.equal(view.shroudRange, 250);
  assert.equal(view.dieAt - game.frame, SIM_HZ * 30);
  game.powers.execute(0, center.id, power.name, 1300, 1300, 0);
  assert.equal(game.objects.filter((o) => o.template.name === 'SuperweaponPing').length, 1, 'rejected power must not reveal terrain');
  step(game, SIM_HZ * 30 + 1);
  assert.ok(view.dead || !game.get(view.id), 'view expires at the original duration');
});

test('wheeled dozers reverse toward nearby rear destinations and complete longer three-point maneuvers', () => {
  for (const distance of [40, 250]) {
    const game = fixture();
    const dozer = spawn(game, 'AmericaVehicleDozer', 0);
    dozer.angle = 0;
    game.step([{ slot: 0, cmd: { t: 'move', ids: [dozer.id], x: 700 - distance, y: 700 } }]);
    assert.equal(dozer.groundReverse, true);
    assert.ok(dozer.x < 700, 'first movement is backwards');
    if (distance === 40) assert.ok(Math.abs(dozer.angle) < 0.01, 'short reverse keeps the chassis facing forward');
    step(game, SIM_HZ * 25);
    assert.ok(Math.hypot(dozer.x - (700 - distance), dozer.y - 700) < 20, `rear destination ${distance}: ${dozer.x}, ${dozer.y}`);
    assert.equal(dozer.order.kind, 'idle');
  }
});

test('wheeled vehicles turn as they accelerate instead of pivoting while stationary', () => {
  const game = fixture();
  const truck = spawn(game, 'ChinaVehicleSupplyTruck', 0);
  truck.angle = 0;
  game.step([{ slot: 0, cmd: { t: 'move', ids: [truck.id], x: 700, y: 900 } }]);
  assert.equal(truck.angle, 0, 'zero forward speed means zero wheel-driven turning');
  step(game, SIM_HZ);
  assert.ok(truck.angle > 0.1);
});

test('ground turning keeps the original offset pivot fixed and disables it while braking', () => {
  const game = fixture();
  const truck = spawn(game, 'ChinaVehicleSupplyTruck', 0);
  const loco = game.locomotorOf(truck)!;
  const offset = loco.block.num('TurnPivotOffset', 0);
  assert.notEqual(offset, 0);
  const g = truck.template.geometry;
  const r = offset * (g.box ? Math.hypot(g.major, g.minor) : g.major);
  const px = truck.x + r;
  const turn = (game as unknown as { turnGround(o: GameObject, l: typeof loco, p: { x: number; y: number }, s: number, b: boolean): void });
  turn.turnGround(truck, loco, { x: 700, y: 1000 }, 1, false);
  assert.ok(Math.abs(truck.x + Math.cos(truck.angle) * r - px) < 0.01);
  assert.ok(Math.abs(truck.y + Math.sin(truck.angle) * r - 700) < 0.01);
  const { x, y } = truck;
  turn.turnGround(truck, loco, { x: 700, y: 1000 }, 1, true);
  assert.equal(truck.x, x);
  assert.equal(truck.y, y);
});


test('Patriot acquires a ballistic flight projectile and launches a tracked interceptor', () => {
  const game = fixture();
  const patriot = spawn(game, 'AmericaPatriotBattery', 0);
  spawn(game, 'AmericaPatriotBattery', 0, 650, 770);
  const launcher = spawn(game, 'GLAVehicleScudLauncher', 1, 930, 700);
  const target = spawn(game, 'AmericaTankCrusader', 0, 580, 700);
  const internal = game as unknown as { fire(o: GameObject, w: NonNullable<typeof launcher.template.primary>, target: GameObject): void };
  internal.fire(launcher, launcher.template.primary!, target);
  const missile = game.projectiles[0]!;
  assert.ok(missile.template.kindOf.has('BALLISTIC_MISSILE'));
  missile.x = 800; missile.y = 700; missile.z = 40;
  launcher.disabledUntil = 10000;
  let tracked = false, intercepted = false;
  for (let i = 0; i < 180; i++) {
    game.step([]);
    if (game.projectiles.some((p) => p.shooter === patriot.id && p.victim === -missile.id)) tracked = true;
    if (missile.health <= 0) { intercepted = true; break; }
  }
  assert.ok(tracked, 'normal Patriot weapon must acquire and track a flight-array missile');
  assert.ok(intercepted, `interceptor impact must damage the ballistic projectile: ${JSON.stringify({health: missile.health, age: missile.age, pos:[missile.x,missile.y,missile.z], active:game.projectiles.map(p=>({name:p.template.name,age:p.age,health:p.health,victim:p.victim,pos:[p.x,p.y,p.z]}))})}`);
  assert.equal(game.get(-missile.id), undefined);
});


test('normal flight-projectile acquisition respects alliances and weapon anti masks', () => {
  const game = fixture();
  const patriot = spawn(game, 'AmericaPatriotBattery', 0);
  const launcher = spawn(game, 'GLAVehicleScudLauncher', 1, 1700, 1200);
  const victim = spawn(game, 'AmericaTankCrusader', 0, 600, 700);
  const internal = game as unknown as {
    fire(o: GameObject, w: NonNullable<typeof launcher.template.primary>, target: GameObject): void;
    acquireTarget(o: GameObject, range: number): GameObject | undefined;
  };
  internal.fire(launcher, launcher.template.primary!, victim);
  const missile = game.projectiles[0]!;
  missile.x = 800; missile.y = 700; missile.z = 40;
  game.players[0]!.team = game.players[1]!.team = 1;
  assert.equal(internal.acquireTarget(patriot, 350), undefined);
  game.players[1]!.team = 2;
  assert.equal(internal.acquireTarget(patriot, 350)?.id, -missile.id);
  assert.equal(internal.acquireTarget(victim, 350), undefined, 'tank gun cannot acquire ballistic missiles');
  const before = game.hash();
  missile.health--;
  assert.notEqual(game.hash(), before, 'missile damage participates in desync checks');
});


test('crushing protects allied players and follows reverse-driving direction', () => {
  const game = fixture();
  const tank = spawn(game, 'ChinaTankOverlord', 0);
  const soldier = spawn(game, 'AmericaInfantryRanger', 1, 705, 700);
  const internal = game as unknown as { updateCrushing(): void };
  tank.moving = true;
  game.players[0]!.team = game.players[1]!.team = 1;
  internal.updateCrushing();
  assert.equal(soldier.dead, false, 'an allied slot is protected just like the same owner');
  game.players[1]!.team = 2;
  internal.updateCrushing();
  assert.equal(soldier.dead, true);
  const rear = spawn(game, 'AmericaInfantryRanger', 1, 695, 700);
  tank.groundReverse = true;
  internal.updateCrushing();
  assert.equal(rear.dead, true, 'reverse-driving crushers approach infantry behind the chassis');
});

test('allied players share propaganda and horde effects without triggering friendly booby traps', () => {
  const game = fixture();
  game.players[0]!.team = game.players[1]!.team = 1;
  const tower = spawn(game, 'ChinaTankOverlordPropagandaTower', 0);
  const soldiers = Array.from({ length: 5 }, (_, i) => spawn(game, 'ChinaInfantryRedguard', i ? 1 : 0, 720 + i * 5, 700));
  const soldier = soldiers[1]!;
  soldier.health /= 2;
  const before = soldier.health;
  const building = spawn(game, 'AmericaBarracks', -1, 1000, 700);
  const trap = spawn(game, 'BoobyTrap', 0, 1000, 700);
  trap.stuckTo = building.id;
  const internal = game as unknown as {
    updatePropaganda(o: GameObject): void;
    updateHorde(o: GameObject): void;
    checkBoobyTrap(o: GameObject, victim: GameObject): boolean;
  };
  step(game, 2);
  internal.updatePropaganda(tower);
  assert.ok(soldier.bonusFlags.has('ENTHUSIASTIC'));
  assert.ok(soldier.health > before);
  for (const s of soldiers) internal.updateHorde(s);
  assert.ok(soldiers.every((s) => s.inHorde));
  assert.equal(internal.checkBoobyTrap(building, soldier), false);
  assert.equal(trap.dead, false);
  game.players[1]!.team = 2;
  assert.equal(internal.checkBoobyTrap(building, soldier), true);
});

test('enemy-only abilities reject teammates while neutral buildings remain capturable', () => {
  const game = fixture();
  const ranger = spawn(game, 'AmericaInfantryRanger', 0);
  const allied = spawn(game, 'ChinaBarracks', 1);
  const capture = ranger.template.abilities.find((a) => a.kind === 'SPECIAL_INFANTRY_CAPTURE_BUILDING')!;
  assert.ok(capture);
  game.players[0]!.team = game.players[1]!.team = 1;
  assert.equal(game.abilityTargetValid(ranger, capture, allied), false);
  allied.owner = -1;
  assert.equal(game.abilityTargetValid(ranger, capture, allied), true);
  allied.owner = 1;
  game.players[1]!.team = 2;
  assert.equal(game.abilityTargetValid(ranger, capture, allied), true);
});

test('friendly kills cannot farm salvage and EMP ally filters respect allied vehicles', () => {
  const game = fixture();
  game.players[0]!.team = game.players[1]!.team = 1;
  game.players[0]!.sciences.add('SCIENCE_GLA');
  const killer = spawn(game, 'GLAVehicleTechnical', 0);
  const victim = spawn(game, 'ChinaTankBattleMaster', 1, 720, 700);
  victim.lastAttacker = killer.id;
  const internal = game as unknown as { dropCrates(o: GameObject, names: string[]): void; empPulse(o: GameObject): void };
  const crates = victim.template.dies.crates.flatMap((c) => c.crates);
  assert.ok(crates.length);
  internal.dropCrates(victim, crates);
  assert.ok(!game.objects.some((o) => o.template.name === 'SalvageCrate'));
  const pulse = spawn(game, 'EMPPulseEffectSpheroid', 0, 720, 700);
  pulse.template = { ...pulse.template, emp: { ...pulse.template.emp!, spareAllies: true } };
  internal.empPulse(pulse);
  assert.equal(victim.disabledUntil, 0);
  game.players[1]!.team = 2;
  internal.empPulse(pulse);
  assert.ok(victim.disabledUntil > game.frame);
  internal.dropCrates(victim, crates);
  assert.ok(game.objects.some((o) => o.template.name === 'SalvageCrate'), 'same eligible enemy kill still drops salvage');
});

test('ECM area pulses jam enemy flight missiles without health damage or repeated scattering', () => {
  const game = fixture();
  const ecm = spawn(game, 'ChinaTankECM', 0);
  const launcher = spawn(game, 'GLAVehicleScudLauncher', 1, 1700, 1200);
  const victim = spawn(game, 'AmericaTankCrusader', 0, 600, 700);
  const internal = game as unknown as { fire(o: GameObject, w: NonNullable<typeof launcher.template.primary>, target: GameObject): void };
  internal.fire(launcher, launcher.template.primary!, victim);
  const missile = game.projectiles[0]!;
  missile.x = 720; missile.y = 700; missile.z = 40;
  const health = missile.health;
  const jammer = game.templates.weapon('ECMTankMissileJammer')!;
  game.players[0]!.team = game.players[1]!.team = 1;
  game.detonate(jammer, ecm.owner, ecm.x, ecm.y, ecm.id);
  assert.ok(!missile.jammed);
  game.players[1]!.team = 2;
  game.detonate(jammer, ecm.owner, ecm.x, ecm.y, ecm.id);
  assert.equal(missile.health, health);
  assert.equal(missile.jammed, true);
  assert.equal(missile.tracking, false);
  assert.equal(missile.victim, 0);
  assert.ok(Math.abs(missile.gx - victim.x) <= 75 && Math.abs(missile.gy - victim.y) <= 75);
  assert.notEqual(missile.gx, victim.x);
  const goal = [missile.gx, missile.gy, missile.gz];
  game.detonate(jammer, ecm.owner, ecm.x, ecm.y, ecm.id);
  assert.deepEqual([missile.gx, missile.gy, missile.gz], goal);
  assert.equal(missile.health, health);
});

test('civilian garrisons evacuate at the original damage threshold and reject re-entry until repaired', () => {
  const game = fixture();
  const scenery = decodeMap(mapJson).objects.find((o) => game.templates.thing(o.name)?.container?.kind === 'garrison')!;
  const building = spawn(game, scenery.name, -1);
  const soldier = spawn(game, 'AmericaInfantryRanger', 0);
  assert.ok(game.canEnter(soldier, building));
  building.owner = 0;
  soldier.containedIn = building.id;
  building.passengers.push(soldier.id);
  const internal = game as unknown as { damage(o: GameObject, amount: number, type: string, owner: number, attacker: number, death: string): void };
  internal.damage(building, building.maxHealth * 0.7, 'UNRESISTABLE', 1, 0, 'NORMAL');
  assert.equal(soldier.containedIn, 0);
  assert.equal(soldier.dead, false);
  assert.equal(building.passengers.length, 0);
  assert.equal(game.canEnter(soldier, building), false);
  building.health = building.maxHealth;
  assert.ok(game.canEnter(soldier, building));
});

test('allies can repair structures and use healing services while transport ownership stays restricted', () => {
  const game = fixture();
  game.players[0]!.team = game.players[1]!.team = 1;
  const dozer = spawn(game, 'AmericaVehicleDozer', 0, 700, 700);
  const barracks = spawn(game, 'ChinaBarracks', 1, 735, 700);
  barracks.health /= 2;
  const before = barracks.health;
  assert.ok(game.canRepair(dozer, barracks));
  game.step([{ slot: 0, cmd: { t: 'repair', ids: [dozer.id], target: barracks.id } }]);
  step(game, SIM_HZ * 2);
  assert.ok(barracks.health > before);
  const soldier = spawn(game, 'AmericaInfantryRanger', 0);
  soldier.health /= 2;
  assert.ok(game.canEnter(soldier, barracks));
  const humvee = spawn(game, 'AmericaVehicleHumvee', 1);
  assert.equal(game.canEnter(soldier, humvee), false);
  const pad = spawn(game, 'ChinaWarFactory', 1, 1100, 700);
  const tank = spawn(game, 'AmericaTankCrusader', 0, 1000, 700);
  tank.health /= 2;
  assert.ok(game.canGetRepairedAt(tank, pad));
  game.players[1]!.team = 2;
  assert.equal(game.canRepair(dozer, barracks), false);
  assert.equal(game.canEnter(soldier, barracks), false);
  assert.equal(game.canGetRepairedAt(tank, pad), false);
  barracks.owner = -1;
  assert.ok(game.canRepair(dozer, barracks), 'neutral civilian structures can be repaired');
});

test('idle stealth acquisition retains original Stealthed flag and special-power exception', () => {
  for (const [name, powerGranted, attacks] of [
    ['GLAInfantryJarmenKell', false, false],
    ['AmericaInfantryPathfinder', false, true],
    ['GLAInfantryJarmenKell', true, true],
  ] as const) {
    const game = fixture();
    const unit = spawn(game, name, 0, 700, 700);
    step(game, SIM_HZ * 5);
    assert.ok(unit.stealthed, name);
    unit.stealthGrantedByPower = powerGranted;
    const enemy = spawn(game, 'ChinaInfantryRedguard', 1, 800, 700);
    enemy.disabledUntil = 10000;
    step(game, 10);
    assert.equal(orderOf(unit).kind === 'attack' || enemy.dead || enemy.health < enemy.maxHealth, attacks, `${name}, power=${powerGranted}`);
  }
});

test('idle acquisition ignores ordinary buildings but includes enemy base defenses', () => {
  const game = fixture();
  const tank = spawn(game, 'AmericaTankCrusader', 0, 700, 700);
  const barracks = spawn(game, 'ChinaBarracks', 1, 800, 700);
  barracks.disabledUntil = 10000;
  step(game, 10);
  assert.equal(orderOf(tank).kind, 'idle');
  const defense = spawn(game, 'ChinaGattlingCannon', 1, 780, 720);
  defense.disabledUntil = 10000;
  step(game, 10);
  const attack = orderOf(tank);
  assert.ok(attack.kind === 'attack' && attack.target === defense.id);
});

test('automatic acquisition requires current shared sight and loses unseen targets', () => {
  const game = fixture();
  const artillery = spawn(game, 'AmericaTankCrusader', 0, 700, 700);
  const target = spawn(game, 'ChinaTankBattleMaster', 1, 840, 700);
  target.disabledUntil = 10000;
  // Isolate fog from range: the target is in weapon range, but outside the reduced clearing radius.
  artillery.shroudRange = 50;
  step(game, 10);
  assert.equal(game.isUnfoggedAt(0, target.x, target.y), false);
  assert.equal(orderOf(artillery).kind, 'idle');
  const scout = spawn(game, 'AmericaVehicleHumvee', 0, 840, 800);
  scout.disabledUntil = 10000;
  step(game, 10);
  assert.equal(orderOf(artillery).kind, 'attack');
  game.kill(scout, 'REMOVED', true);
  step(game, 2);
  assert.equal(orderOf(artillery).kind, 'idle');
});

test('stop and retreat let combat stealth recover without preventing deliberate attacks', () => {
  for (const command of ['stop', 'move'] as const) {
    const game = fixture();
    const unit = spawn(game, 'GLAInfantryJarmenKell', 0, 700, 700);
    const target = spawn(game, 'ChinaInfantryRedguard', 1, 790, 700);
    target.disabledUntil = 10000;
    unit.lastFireFrame = game.frame;
    game.step([{ slot: 0, cmd: command === 'stop' ? { t: 'stop', ids: [unit.id] } : { t: 'move', ids: [unit.id], x: 705, y: 700 } }]);
    assert.ok((unit.autoAcquireAfter ?? 0) >= unit.template.stealth!.delayFrames);
    step(game, unit.template.stealth!.delayFrames + SIM_HZ + 10);
    assert.ok(unit.stealthed);
    assert.equal(target.health, target.maxHealth);
    game.step([{ slot: 0, cmd: { t: 'attack', ids: [unit.id], target: target.id } }]);
    step(game, SIM_HZ);
    assert.ok(target.dead || target.health < target.maxHealth, 'explicit attacks still fire');
  }
  const game = fixture();
  const detected = spawn(game, 'GLAInfantryJarmenKell', 0);
  detected.detectedUntil = 1000;
  game.step([{ slot: 0, cmd: { t: 'stop', ids: [detected.id] } }]);
  assert.equal(detected.autoAcquireAfter, undefined, 'detected units do not wait for concealment');
});

test('small group destinations retain spatial offsets independently of selection order', () => {
  const destinations = (reverse: boolean) => {
    const game = fixture();
    const rear = spawn(game, 'AmericaTankCrusader', 0, 650, 700);
    const front = spawn(game, 'AmericaTankCrusader', 0, 700, 710);
    game.step([{ slot: 0, cmd: { t: 'move', ids: reverse ? [front.id, rear.id] : [rear.id, front.id], x: 1000, y: 710 } }]);
    return [rear, front].map((o) => {
      const order = orderOf(o);
      assert.equal(order.kind, 'move');
      return order.kind === 'move' ? { x: order.x, y: order.y } : undefined;
    });
  };
  assert.deepEqual(destinations(false), [{ x: 950, y: 700 }, { x: 1000, y: 710 }]);
  assert.deepEqual(destinations(true), destinations(false));
});

test('individual group offsets are capped at six bounding radii and held passengers ignore move orders', () => {
  const game = fixture();
  const far = spawn(game, 'AmericaTankCrusader', 0, 400, 700);
  const near = spawn(game, 'AmericaTankCrusader', 0, 900, 700);
  const held = spawn(game, 'AmericaInfantryRanger', 0, 750, 700);
  held.held = true;
  game.step([{ slot: 0, cmd: { t: 'move', ids: [far.id, near.id, held.id], x: 1000, y: 700 } }]);
  const order = orderOf(far);
  const g = far.template.geometry;
  assert.ok(order.kind === 'move');
  assert.ok(Math.abs((1000 - order.x) - 6 * (g.box ? Math.hypot(g.major, g.minor) : g.major)) < 0.01);
  assert.equal(orderOf(held).kind, 'idle');
});

test('three infantry form columns and reach separate destinations', () => {
  const game = fixture();
  const units = [650, 700, 750].map((y) => spawn(game, 'AmericaInfantryRanger', 0, 700, y));
  game.step([{ slot: 0, cmd: { t: 'move', ids: units.map((o) => o.id), x: 1100, y: 700 } }]);
  const goals = units.map((o) => {
    const order = orderOf(o);
    assert.ok(order.kind === 'move');
    return { x: order.x, y: order.y };
  });
  assert.ok(goals.every((p) => p.x === 1100), 'front-priority infantry share the leading row');
  assert.ok(goals.every((p) => p.y >= 678 && p.y <= 722));
  step(game, SIM_HZ * 30);
  for (const o of units) {
    assert.equal(orderOf(o).kind, 'idle');
    assert.ok(o.x > 1050, `unit ${o.id} reached the formation destination`);
  }
});

test('clicking inside the central selection rectangle gathers units without stacking destinations', () => {
  const game = fixture();
  const units = [[600, 600], [800, 600], [600, 800], [800, 800]].map(([x, y]) => spawn(game, 'AmericaInfantryRanger', 0, x, y));
  game.step([{ slot: 0, cmd: { t: 'move', ids: units.map((o) => o.id), x: 700, y: 700 } }]);
  const goals = units.map((o) => { const order = orderOf(o); assert.ok(order.kind === 'move'); return order; });
  assert.equal(new Set(goals.map((p) => `${p.x},${p.y}`)).size, units.length);
  assert.ok(goals.every((p) => Math.hypot(p.x - 700, p.y - 700) < 40));
  step(game, SIM_HZ * 20);
  assert.ok(units.every((o) => Math.hypot(o.x - 700, o.y - 700) < 50));
});

test('group paths reserve a six-cell corridor around obstacles', () => {
  const game = fixture();
  spawn(game, 'ChinaBarracks', 1, 900, 700);
  const path = game.grid.findPath(700, 700, 1100, 700, 40000, undefined, 6);
  assert.ok(path.length > 1, 'the group must go around the barracks');
  let previous = { x: 700, y: 700 };
  for (const point of path) {
    assert.ok(game.grid.lineClear(previous.x, previous.y, point.x, point.y, 6));
    previous = point;
  }
  assert.ok(Math.hypot(previous.x - 1100, previous.y - 700) < 20);
});

test('formation toggling preserves captured offsets across later moves and unlocks selected members', () => {
  const game = fixture();
  const a = spawn(game, 'AmericaTankCrusader', 0, 600, 650);
  const b = spawn(game, 'AmericaTankCrusader', 0, 800, 750);
  const enemy = spawn(game, 'ChinaTankBattleMaster', 1, 1200, 1200);
  enemy.disabledUntil = 10000;
  const command: Command = { t: 'formation', ids: [a.id, b.id, enemy.id] };
  game.step([{ slot: 0, cmd: command }]);
  assert.deepEqual(a.formation, { id: 1, x: -100, y: -50 });
  assert.deepEqual(b.formation, { id: 1, x: 100, y: 50 });
  assert.equal(enemy.formation, undefined);
  // Disturb their physical spacing; the next order must still use captured offsets.
  a.x = 650;
  b.y = 850;
  game.step([{ slot: 0, cmd: { t: 'move', ids: [b.id, a.id], x: 1000, y: 700 } }]);
  for (const [unit, x, y] of [[a, 900, 650], [b, 1100, 750]] as const) {
    const order = orderOf(unit);
    assert.ok(order.kind === 'move');
    assert.equal(order.x, x);
    assert.equal(order.y, y);
  }
  game.step([{ slot: 0, cmd: command }]);
  assert.equal(a.formation, undefined);
  assert.equal(b.formation, undefined);
});

test('normal move targets respect original ground and aircraft map margins', () => {
  const game = fixture();
  const tank = spawn(game, 'AmericaTankCrusader', 0);
  const plane = spawn(game, 'AmericaJetRaptor', 0);
  for (const [unit, margin] of [[tank, 40], [plane, 140]] as const) {
    game.step([{ slot: 0, cmd: { t: 'move', ids: [unit.id], x: -100, y: game.map.playableHeight + 100 } }]);
    const order = orderOf(unit);
    assert.ok(order.kind === 'move');
    assert.equal(order.x, margin);
    assert.equal(order.y, game.map.playableHeight - margin);
  }
});

test('badly damaged ground units use original damaged movement limits', () => {
  const travel = (damaged: boolean) => {
    const game = fixture();
    const unit = spawn(game, 'AmericaTankCrusader', 0, 700, 700);
    if (damaged) unit.health = unit.maxHealth * 0.3;
    game.step([{ slot: 0, cmd: { t: 'move', ids: [unit.id], x: 1400, y: 700 } }]);
    step(game, SIM_HZ * 3);
    const loco = game.locomotorOf(unit)!;
    if (damaged) assert.ok(unit.speed <= loco.block.num('SpeedDamaged', loco.speed));
    return unit.x - 700;
  };
  assert.ok(travel(true) < travel(false) * 0.9);
});

test('locked formations adopt the slowest healthy member speed without damage slowing everyone', () => {
  for (const damaged of [false, true]) {
    const game = fixture();
    const tank = spawn(game, 'AmericaTankCrusader', 0, 700, 650);
    const infantry = spawn(game, 'AmericaInfantryRanger', 0, 700, 750);
    if (damaged) infantry.health = infantry.maxHealth * 0.3;
    const ids = [tank.id, infantry.id];
    game.step([{ slot: 0, cmd: { t: 'formation', ids } }, { slot: 0, cmd: { t: 'move', ids, x: 1300, y: 700 } }]);
    const order = orderOf(tank);
    assert.ok(order.kind === 'move');
    assert.equal(order.speedCap, game.locomotorOf(damaged ? tank : infantry)!.speed);
    step(game, SIM_HZ * 2);
    assert.ok(tank.speed <= order.speedCap!);
  }
});

test('nuclear missile starts at the rotated open-silo launch bone, including silo elevation', () => {
  const game = fixture();
  const silo = spawn(game, 'ChinaNuclearMissileLauncher', 1, 1000, 1000);
  silo.angle = Math.PI / 2;
  silo.z = 25;
  const weapon = game.templates.weapon('NeutronMissileWeapon');
  assert.ok(weapon);
  game.launchNeutron(silo, weapon, 500, 500);
  const missile = game.objects.find((o) => o.neutron);
  assert.ok(missile);
  const at = bones.ChinaNuclearMissileLauncher['launch.primary.0'];
  assert.ok(Math.abs(missile.x - (silo.x - at[1])) < 0.01);
  assert.ok(Math.abs(missile.y - (silo.y + at[0])) < 0.01);
  assert.equal(missile.z, silo.z + at[2]);
  assert.equal(missile.neutron!.h0, missile.z);
});

test('silo opening captures the original readiness deadline and animation duration', () => {
  const game = fixture();
  const silo = spawn(game, 'ChinaNuclearMissileLauncher', 1);
  const power = game.templates.specialPower('SuperweaponNeutronMissile')!;
  const ready = game.powers.readyFrame(silo, power);
  game.frame = ready - silo.template.missileLauncher!.openFrames;
  game.setSiloState(silo, 'opening');
  assert.equal(silo.siloTimeout, ready - 1);
  assert.equal(silo.siloNext, 'open');
  assert.equal(silo.siloAnimationFrames, silo.template.missileLauncher!.openFrames - 1);
  game.setSiloState(silo, 'open');
  assert.equal(silo.siloAnimationFrames, 0);
  game.setSiloState(silo, 'waiting');
  assert.equal(silo.siloAnimationFrames, silo.template.missileLauncher!.waitFrames);
});

test('airfield repair pulses every six frames, clears poison, and stops after departure', () => {
  const game = fixture();
  const af = spawn(game, 'AmericaAirfield', 0, 700, 400);
  game.step([{ slot: 0, cmd: { t: 'train', id: af.id, template: 'AmericaJetRaptor' } }]);
  for (let i = 0; i < SIM_HZ * 90 && !game.objects.some((o) => o.template.name === 'AmericaJetRaptor' && o.jet?.phase === 'parked'); i++) game.step([]);
  const jet = game.objects.find((o) => o.template.name === 'AmericaJetRaptor');
  assert.ok(jet?.jet);
  game.step([]);
  assert.deepEqual(af.parkingHealIds, [jet.id]);
  jet.health -= 40;
  jet.poisonEnd = game.frame + 100;
  jet.poisonAt = game.frame + 90;
  const before = jet.health;
  while (game.frame < af.parkingHealAt) { game.step([]); assert.equal(jet.health, before); }
  game.step([]);
  assert.equal(jet.health, before + af.template.parking!.healPerSecond / 5);
  assert.equal(jet.poisonEnd, 0, 'normal healing clears poison');
  const healed = jet.health;
  step(game, 5);
  assert.equal(jet.health, healed);
  game.step([]);
  assert.equal(jet.health, healed + af.template.parking!.healPerSecond / 5);
  jet.jet.phase = 'air'; jet.jet.air = true; jet.z = 150;
  const departing = jet.health;
  step(game, 6);
  assert.equal(jet.health, departing);
  assert.deepEqual(af.parkingHealIds, []);
});

for (const phase of ['parked', 'landing', 'air'] as const) {
  test(`capturing an airfield handles ${phase} aircraft and attached mines`, () => {
    const game = fixture();
    const af = spawn(game, 'AmericaAirfield', 0, 700, 400);
    game.step([{ slot: 0, cmd: { t: 'train', id: af.id, template: 'AmericaJetRaptor' } }]);
    for (let i = 0; i < SIM_HZ * 90 && !game.objects.some((o) => o.template.name === 'AmericaJetRaptor' && o.jet?.phase === 'parked'); i++) game.step([]);
    const jet = game.objects.find((o) => o.template.name === 'AmericaJetRaptor');
    assert.ok(jet?.jet);
    jet.jet.phase = phase;
    jet.jet.air = phase !== 'parked';
    jet.z = phase === 'parked' ? 0 : 100;
    const mine = spawn(game, 'ChinaStandardMine', 0, 950, 400);
    const unrelated = spawn(game, 'ChinaStandardMine', 0, 1000, 400);
    mine.mine!.producer = af.id;
    const remaining = mine.mine!.remaining;
    game.capture(af, 1);
    assert.equal(mine.owner, 1);
    assert.equal(mine.mine!.producer, af.id);
    assert.equal(mine.mine!.remaining, remaining);
    assert.ok(game.events.some((e) => e.t === 'captured' && e.id === mine.id && e.from === 0 && e.to === 1), 'mine renderer receives its ownership change');
    assert.equal(unrelated.owner, 0);
    assert.equal(jet.dead, false);
    if (phase === 'air') {
      assert.equal(jet.owner, 0, 'airborne aircraft retain their owner');
      assert.equal(af.parkingSpaces.includes(jet.id), false);
      assert.equal(jet.jet.space, -1);
      assert.equal(jet.jet.airfield, 0);
      assert.equal(jet.producer, 0);
      const replacement = spawn(game, 'AmericaAirfield', 0, 1200, 400);
      jet.clip = 0;
      for (let i = 0; i < SIM_HZ * 2 && jet.jet.airfield !== replacement.id; i++) game.step([]);
      assert.equal(jet.jet.airfield, replacement.id, 'the displaced jet finds another friendly airfield');
      assert.equal(jet.producer, replacement.id, 'reassignment updates the producer as in setProducer');
    } else {
      assert.equal(jet.owner, 1, 'parked and landing aircraft follow the airfield');
      assert.ok(af.parkingSpaces.includes(jet.id));
      assert.equal(jet.jet.airfield, af.id);
      assert.equal(jet.producer, af.id);
    }
  });
}

test('a trained Raptor attacks a ground dozer, expends ammunition and rearms', () => {
  const game = fixture();
  const af = spawn(game, 'AmericaAirfield', 0, 700, 400);
  game.step([{ slot: 0, cmd: { t: 'train', id: af.id, template: 'AmericaJetRaptor' } }]);
  for (let i = 0; i < SIM_HZ * 90 && !game.objects.some((o) => o.template.name === 'AmericaJetRaptor' && o.jet?.phase === 'parked'); i++) game.step([]);
  const jet = game.objects.find((o) => o.template.name === 'AmericaJetRaptor');
  assert.ok(jet?.jet);
  const target = spawn(game, 'ChinaVehicleDozer', 1, 1300, 1100);
  target.disabledUntil = 100000;
  const full = jet.clip;
  game.step([{ slot: 0, cmd: { t: 'attack', ids: [jet.id], target: target.id } }]);
  let fired = 0, spent = false;
  for (let i = 0; i < SIM_HZ * 120; i++) {
    game.step([]);
    fired += game.events.filter((e) => e.t === 'fire' && e.id === jet.id).length;
    spent ||= jet.clip < full;
    if (spent && jet.jet.phase === 'parked' && jet.clip === full) break;
  }
  assert.ok(fired > 0, 'attack must fire missiles');
  assert.ok(spent, 'attack consumes ammunition');
  assert.ok(target.dead || target.health < target.maxHealth, 'missiles must damage the target');
  assert.equal(jet.jet.phase, 'parked', 'aircraft returns after its attack');
  assert.equal(jet.clip, full, 'airfield restores ammunition');
});

for (const aircraft of ['AmericaJetRaptor', 'ChinaJetMIG', 'AmericaJetAurora', 'AmericaJetStealthFighter']) {
test(`${aircraft} can attack after starting inside minimum range`, () => {
  for (const offset of [0, 30, 70, 120]) {
    const game = fixture();
    spawn(game, 'AmericaStrategyCenter', 0, 450, 650);
    game.players[0]!.sciences.add('SCIENCE_StealthFighter');
    const af = spawn(game, aircraft === 'ChinaJetMIG' ? 'ChinaAirfield' : 'AmericaAirfield', 0, 700, 400);
    game.step([{ slot: 0, cmd: { t: 'train', id: af.id, template: aircraft } }]);
    for (let i = 0; i < SIM_HZ * 90 && !game.objects.some((o) => o.template.name === aircraft && o.jet?.phase === 'parked'); i++) game.step([]);
    const jet = game.objects.find((o) => o.template.name === aircraft)!;
    const target = spawn(game, 'ChinaVehicleDozer', 1, 1300, 1100);
    target.disabledUntil = 100000;
    assert.ok(jet?.jet, `${aircraft} must finish production`);
    jet.jet!.phase = 'air'; jet.jet!.air = true;
    jet.x = target.x + offset; jet.y = target.y; jet.z = 100;
    jet.angle = Math.PI / 2; jet.vx = 0; jet.vy = 6;
    game.step([{ slot: 0, cmd: { t: 'attack', ids: [jet.id], target: target.id } }]);
    let fired = false;
    for (let i = 0; i < SIM_HZ * 30 && !fired; i++) {
      game.step([]);
      fired ||= game.events.some((e) => e.t === 'fire' && e.id === jet.id);
    }
    assert.ok(fired, `airborne attack must fire at offset ${offset}; position ${jet.x},${jet.y}, order ${jet.order.kind}`);
  }
});
}

test('triggered unit powers retain their source and target positions for initiation audio', () => {
  const game = fixture();
  const source = spawn(game, 'AmericaStrategyCenter', 0, 700, 400);
  game.powers.markTriggered(source, 'SuperweaponCIAIntelligence', 1200, 900);
  const event = game.events.find((e) => e.t === 'power');
  assert.deepEqual(event, { t: 'power', slot: 0, power: 'SuperweaponCIAIntelligence', x: 1200, y: 900, source: { x: source.x, y: source.y, z: source.z } });
});
