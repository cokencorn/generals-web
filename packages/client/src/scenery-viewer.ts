import { SIM_HZ } from '@gw/sim/templates.ts';
/** Isolated dev-only reproduction of scenery interactions; excluded from the production build. */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Command } from '@gw/protocol/index.ts';
import { Game, type GameObject } from '@gw/sim/game.ts';
import { decodeMap, type MapJson } from '@gw/sim/map.ts';
import { Rules, type RulesJson } from '@gw/sim/rules.ts';
import { TemplateStore } from '@gw/sim/templates.ts';
import { fetchJson, fetchGameFile } from './data.ts';
import { W3DAssetManager } from './w3d/index.ts';
import { setTextureRenderer } from './w3d/textures.ts';
import { WorldView } from './world-view.ts';
import { FxSystem } from './fx/index.ts';
import { ShadowDecals } from './shadow-decals.ts';
import { FogOfWar } from './fog.ts';
import { W3D_SYNC_TIME } from './w3d/materials.ts';

THREE.Object3D.DEFAULT_UP.set(0, 0, 1);
const map = decodeMap(await fetchJson<MapJson>('/build/maps/tournament-desert/map.json'));
map.objects = [];
map.heights.fill(0);
map.cliffs.fill(0);
const templates = new TemplateStore(new Rules(await fetchJson<RulesJson>('/build/mvp-rules.json')));
const game = new Game(map, templates, [
  { slot: 0, name: 'Test', faction: 'FactionAmerica', color: 0xffcc00 },
  { slot: 1, name: 'Peer', faction: 'FactionChina', color: 0xff0000 },
], 17);
const palm = game.spawn(templates.thing('TreePalm1')!, -1, 700, 700, 0, 1);
game.spawn(templates.thing('TreePalm2')!, -1, 730, 700, 0, 1);
const tank = game.spawn(templates.thing('AmericaTankCrusader')!, 0, 630, 700, 0, 1);
const truck = game.spawn(templates.thing('ChinaVehicleSupplyTruck')!, 0, 650, 630, 0, 1);
const dozer = game.spawn(templates.thing('AmericaVehicleDozer')!, 0, 740, 630, 0, 1);
const infantry = [750, 780, 810].map((y) => game.spawn(templates.thing('AmericaInfantryRanger')!, 0, 550, y, 0, 1));
const renderer = new THREE.WebGLRenderer({ canvas: document.querySelector('canvas')!, antialias: true, stencil: true });
setTextureRenderer(renderer);
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x333333);
const ground = new THREE.Mesh(new THREE.PlaneGeometry(600, 600), new THREE.MeshLambertMaterial({ color: 0x927444 }));
ground.position.set(700, 700, -0.2);
scene.add(ground);
const camera = new THREE.PerspectiveCamera(40, 1, 1, 2000);
camera.position.set(850, 420, 210);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(710, 700, 15);
controls.update();
const assets = new W3DAssetManager(fetchGameFile);
const world = new WorldView(scene, game, assets);
world.camera = camera;
const fog = new FogOfWar(game, 0);
fog.enabled = false; // Reveal terrain, while retaining the production stealth visibility rules.
world.setFog(fog);
world.localPlayer = 0;
const fx = new FxSystem(scene, templates.rules, (n) => assets.loadTexture(n));
world.setFx(fx);
await world.preload([palm.template, tank.template, templates.thing('TreePalm2')!, truck.template, dozer.template, infantry[0]!.template]);
const checkDecals = new ShadowDecals(scene, (name) => assets.loadTexture(name), () => 0);
document.getElementById('decals')!.onclick = () => {
  const info = { type: 'SHADOW_ALPHA_DECAL', texture: 'SCCSpecTarg.tga', sizeX: 100, sizeY: 100, offsetX: 0, offsetY: 0 };
  checkDecals.add('red', info, 100);
  checkDecals.add('blue', info, 100);
  checkDecals.setLook('red', 0.35, 0xff0000);
  checkDecals.setLook('blue', 0.9, 0x0088ff);
  checkDecals.place('red', 650, 810, 0, true);
  checkDecals.place('blue', 800, 810, 0, true);
};
let mineBuilding: GameObject | undefined;
let captureMines: GameObject[] = [];
let mineDetector: GameObject | undefined;
let detectorNear = false;
document.getElementById('mines')!.onclick = async () => {
  if (!mineBuilding) {
    mineBuilding = game.spawn(templates.thing('ChinaBarracks')!, 0, 2100, 750, 0, 1);
    captureMines = [2060, 2100, 2140].map((x) => {
      const mine = game.spawn(templates.thing('ChinaStandardMine')!, 0, x, 650, 0, 1);
      mine.mine!.producer = mineBuilding!.id;
      return mine;
    });
    const pad = new THREE.Mesh(new THREE.PlaneGeometry(450, 400), new THREE.MeshLambertMaterial({ color: 0x927444 }));
    pad.position.set(2100, 700, -0.2);
    scene.add(pad);
    await world.preload([mineBuilding.template, captureMines[0]!.template]);
  }
  controls.target.set(2100, 695, 0);
  camera.position.set(2100, 410, 240);
  controls.update();
};
document.getElementById('capture-mines')!.onclick = () => {
  if (!mineBuilding) return;
  const firstEvent = game.events.length;
  game.capture(mineBuilding, mineBuilding.owner === 0 ? 1 : 0);
  world.handleEvents(game.events.slice(firstEvent));
};
document.getElementById('mine-detector')!.onclick = () => {
  if (!mineBuilding) return;
  mineDetector ??= game.spawn(templates.thing('AmericaVehicleDozer')!, 0, 2100, 540, 0, 1);
  detectorNear = !detectorNear;
  mineDetector.x = detectorNear ? 2100 : 2500;
  mineDetector.y = detectorNear ? 540 : 300;
};
let airportsCreated = false;
document.getElementById('airports')!.onclick = async () => {
  if (!airportsCreated) {
    airportsCreated = true;
    const airports = ['ChinaAirfield', 'AmericaAirfield'].map((name, i) => game.spawn(templates.thing(name)!, 0, 1300 + i * 330, 700, 0, 1));
    for (let i = 0; i < 4; i++) game.spawn(templates.thing('AmericaPowerPlant')!, 0, 200 + i * 80, 200, 0, 1);
    await world.preload(airports.map((o) => o.template));
    const pad = new THREE.Mesh(new THREE.PlaneGeometry(850, 600), new THREE.MeshLambertMaterial({ color: 0x927444 }));
    pad.position.set(1465, 700, -0.2);
    scene.add(pad);
  }
  controls.target.set(1465, 700, 15);
  camera.position.set(1465, 125, 460);
  controls.update();
};
let command = false;
let vehicleCommand: Command | undefined;
document.getElementById('formation')!.onclick = () => { vehicleCommand = { t: 'move', ids: infantry.map((o) => o.id), x: 850, y: 780 }; };
document.getElementById('gather')!.onclick = () => { vehicleCommand = { t: 'move', ids: infantry.map((o) => o.id), x: infantry.reduce((sum, o) => sum + o.x, 0) / infantry.length, y: infantry.reduce((sum, o) => sum + o.y, 0) / infantry.length }; };
document.getElementById('truck')!.onclick = () => { vehicleCommand = { t: 'move', ids: [truck.id], x: truck.x < 750 ? 850 : 650, y: truck.y < 700 ? 780 : 630 }; };
document.getElementById('reverse')!.onclick = () => { vehicleCommand = { t: 'move', ids: [dozer.id], x: dozer.x - 45 * Math.cos(dozer.angle), y: dozer.y - 45 * Math.sin(dozer.angle) }; };
document.getElementById('burn')!.onclick = () => game.detonate({ ...templates.weapon('TreeFireDealDamageWeapon')!, damage: 3, radius: 1 }, 1, palm.x, palm.y, 0);
document.getElementById('topple')!.onclick = () => { command = true; };
const lightSamples = new Map<THREE.Object3D, { on: boolean; last: number; changes: number; min: number; max: number }>();
let animationTime = 0;
let last = performance.now(), carry = 0;
const status = document.getElementById('status')!;
function tick(now: number): void {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  carry += dt;
  while (carry >= 1 / SIM_HZ) {
    world.snapshot();
    game.step(command ? [{ slot: 0, cmd: { t: 'move', ids: [tank.id], x: 820, y: 700, attackMove: false } }] : vehicleCommand ? [{ slot: 0, cmd: vehicleCommand }] : []);
    vehicleCommand = undefined;
    command = false;
    world.handleEvents(game.events);
    carry -= 1 / SIM_HZ;
  }
  const width = innerWidth, height = Math.floor(innerHeight * 0.9);
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  fog.update(dt);
  world.update(carry * SIM_HZ, dt);
  fx.update(dt, camera);
  animationTime += dt;
  if (airportsCreated) scene.traverse((node) => {
    if (!/^redlight0[56]__vis$/.test(node.name)) return;
    const sample = lightSamples.get(node);
    if (!sample) lightSamples.set(node, { on: node.visible, last: animationTime, changes: 0, min: Infinity, max: 0 });
    else if (sample.on !== node.visible) {
      const elapsed = animationTime - sample.last;
      if (sample.changes > 0) { sample.min = Math.min(sample.min, elapsed); sample.max = Math.max(sample.max, elapsed); }
      sample.changes++; sample.last = animationTime; sample.on = node.visible;
    }
  });
  W3D_SYNC_TIME.value += dt * 1000;
  renderer.render(scene, camera);
  status.textContent = `frame ${game.frame} · flame ${palm.flame} · smoldering ${palm.smoldering} · toppled ${palm.treeTopple?.down ?? false} · removed ${palm.dead} · infantry ${infantry.map((o) => `${o.order.kind} ${Math.round(o.x)},${Math.round(o.y)}`).join(" / ")}`;
  if (airportsCreated) status.textContent += ' · light transitions ' + [...lightSamples.values()].map((s) => `${s.changes} (${Number.isFinite(s.min) ? s.min.toFixed(2) : '-'}–${s.max.toFixed(2)}s)`).join(' / ');
  if (mineBuilding) status.textContent += ` · mine owner ${mineBuilding.owner} · detector ${detectorNear ? 'near' : 'away'} · rendered mines ${captureMines.filter((m) => scene.getObjectByName(`obj${m.id}`)?.visible).length}/${captureMines.length}`;
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
