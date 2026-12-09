import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as THREE from 'three';
import { Game } from '@gw/sim/game.ts';
import { decodeMap } from '@gw/sim/map.ts';
import { Rules } from '@gw/sim/rules.ts';
import { TemplateStore } from '@gw/sim/templates.ts';
import { FogOfWar } from './fog.ts';
import { WorldView } from './world-view.ts';
import { InputController as Input } from './input.ts';
import { ParticleManager } from './fx/particles.ts';
import { ParticleRenderer, TextureStore } from './fx/renderer.ts';

const rules = new Rules(JSON.parse(readFileSync(new URL('../../../assets/build/mvp-rules.json', import.meta.url), 'utf8')));

test('hidden MineFX and other attached particles never enter the renderer, including existing particles', async () => {
  const scene = new THREE.Scene();
  const owner = new THREE.Group();
  owner.userData['effectsVisible'] = true;
  const bone = new THREE.Group();
  owner.add(bone);
  scene.add(owner);
  const manager = new ParticleManager(rules);
  const template = manager.findTemplate('MineFX');
  assert.ok(template);
  const system = manager.createSystem(template);
  system.attachTo(bone);
  for (let n = 0; n < 100 && system.aliveCount === 0; n++) manager.step();
  assert.ok(system.aliveCount > 0);
  const textures = new TextureStore(async () => new THREE.Texture());
  textures.get(template.particleName);
  await Promise.resolve();
  const renderer = new ParticleRenderer(scene, textures);
  const draw = (): number => { renderer.begin(); renderer.writeSystems(manager, 1); renderer.end(); return renderer.drawnParticles; };
  assert.ok(draw() > 0, 'friendly/detected mines keep their indicator');
  owner.userData['effectsVisible'] = false;
  assert.equal(draw(), 0, 'already-emitted particles must disappear with their hidden owner');
  owner.userData['effectsVisible'] = true;
  assert.ok(draw() > 0, 'detection restores effects without recreating their system');
  owner.userData['effectsVisible'] = false;
  owner.remove(bone);
  manager.step();
  assert.equal(draw(), 0, 'detaching or destroying an unseen model must not expose its fading effects');
});

test('fog concealment also protects radar/picking, allies see mines, and nofog does not reveal stealth', () => {
  const map = decodeMap(JSON.parse(readFileSync(new URL('../../../assets/build/maps/tournament-desert/map.json', import.meta.url), 'utf8')));
  map.objects = [];
  const game = new Game(map, new TemplateStore(rules), [
    { slot: 0, name: 'Owner', faction: 'FactionChina', color: 0xff0000, team: 1 },
    { slot: 1, name: 'Enemy', faction: 'FactionAmerica', color: 0x00ff00 },
    { slot: 2, name: 'Ally', faction: 'FactionGLA', color: 0x0000ff, team: 1 },
  ], 1);
  const mine = game.spawn(game.templates.thing('ChinaStandardMine')!, 0, 700, 700, 0, 1);
  const enemyFog = new FogOfWar(game, 1);
  enemyFog.enabled = false;
  assert.equal(enemyFog.isVisible(mine), false);
  assert.equal(new FogOfWar(game, 0).isVisible(mine), true);
  assert.equal(new FogOfWar(game, 2).isVisible(mine), true);
  mine.detectedUntil = game.frame + 10;
  assert.equal(enemyFog.isVisible(mine), true);
});


test('selected and hovered enemies disappear from the HUD when concealment returns', () => {
  const map = decodeMap(JSON.parse(readFileSync(new URL('../../../assets/build/maps/tournament-desert/map.json', import.meta.url), 'utf8')));
  map.objects = [];
  const game = new Game(map, new TemplateStore(rules), [
    { slot: 0, name: 'Viewer', faction: 'FactionAmerica', color: 0xff0000 },
    { slot: 1, name: 'Enemy', faction: 'FactionGLA', color: 0x00ff00 },
  ], 1);
  const enemy = game.spawn(game.templates.thing('GLAInfantryJarmenKell')!, 1, 700, 700, 0, 1);
  enemy.stealthed = true;
  enemy.detectedUntil = 10;
  const fog = new FogOfWar(game, 0);
  fog.enabled = false;
  // Exercise real selection cleanup without installing DOM event listeners.
  const input: Input = Object.assign(Object.create(Input.prototype), {
    game, world: { isShown: (id: number) => { const o = game.get(id); return !!o && fog.isVisible(o); } },
    selection: new Set([enemy.id]), hoverId: enemy.id,
  });
  assert.equal(input.selected().length, 1);
  enemy.detectedUntil = 0;
  assert.equal(input.selected().length, 0);
  assert.equal(input.hoverId, undefined);
  assert.equal(input.selection.size, 0);
});

test('projectile and aircraft exhaust visibility follows fog as their models cross its boundary', () => {
  const drawable = () => ({ root: new THREE.Group(), update() {}, dispose() {} });
  const shell = drawable();
  const plane = drawable();
  const world = Object.assign(Object.create(WorldView.prototype), {
    fog: { isVisibleAt: (x: number) => x < 100 },
    projectiles: [{ drawable: shell, from: new THREE.Vector3(), to: new THREE.Vector3(200, 0, 0), age: 0, duration: 10, arc: 0 }],
    flybys: [{ drawable: plane, from: new THREE.Vector3(), dir: new THREE.Vector3(1, 0, 0), speed: 20, age: 0, life: 20 }],
  });
  world.updateProjectiles(1);
  world.updateFlybys(1);
  assert.equal(shell.root.userData['effectsVisible'], true);
  assert.equal(plane.root.userData['effectsVisible'], true);
  world.updateProjectiles(5);
  world.updateFlybys(5);
  assert.equal(shell.root.visible, false);
  assert.equal(shell.root.userData['effectsVisible'], false);
  assert.equal(plane.root.visible, false);
  assert.equal(plane.root.userData['effectsVisible'], false);
});

test('visible Overlord add-ons retain effects while concealed carriers hide both', () => {
  const parent = new THREE.Group();
  const child = new THREE.Group();
  const world = Object.assign(Object.create(WorldView.prototype), {
    riderBones: new Map([['TestAddon', 'BONE']]),
    views: new Map([[1, { drawable: { root: parent, findBone: () => undefined } }]]),
  });
  const addon = { template: { name: 'TestAddon' }, containedIn: 1 };
  const view = { drawable: { root: child } };
  for (const shown of [true, false, true]) {
    parent.visible = shown;
    parent.userData['effectsVisible'] = shown;
    child.userData['effectsVisible'] = false; // ordinary passengers are hidden first
    world.attachRider(addon, view);
    assert.equal(child.visible, shown);
    assert.equal(child.userData['effectsVisible'], shown);
  }
});


test('salvage models require local GLA science even with allied vision or fog disabled', () => {
  const map = decodeMap(JSON.parse(readFileSync(new URL('../../../assets/build/maps/tournament-desert/map.json', import.meta.url), 'utf8')));
  map.objects = [];
  const game = new Game(map, new TemplateStore(rules), [
    { slot: 0, name: 'USA', faction: 'FactionAmerica', color: 0xff0000, team: 1 },
    { slot: 1, name: 'GLA', faction: 'FactionGLA', color: 0x00ff00, team: 1 },
  ], 1);
  const crate = game.spawn(game.templates.thing('SalvageCrate')!, -1, 700, 700, 0, 1);
  const usa = new FogOfWar(game, 0);
  const gla = new FogOfWar(game, 1);
  usa.enabled = gla.enabled = false;
  assert.equal(usa.isVisible(crate), false);
  assert.equal(gla.isVisible(crate), true);
  game.players[0]!.sciences.add('SCIENCE_GLA');
  assert.equal(usa.isVisible(crate), true);
});
