import { SuperweaponTimers } from './superweapon-timers.ts';
import { SIM_HZ } from '@gw/sim/templates.ts';
import { RadiusCursor } from './radius-cursor.ts';
import * as THREE from 'three';
import type { PlayerSetup } from '@gw/protocol/index.ts';
import { decodeMap, terrainHeight, type MapJson } from '@gw/sim/map.ts';
import { Rules, type RulesJson } from '@gw/sim/rules.ts';
import { TemplateStore, type ThingTemplate } from '@gw/sim/templates.ts';
import { fetchBytes, fetchGameFile, fetchJson, initAssets } from './data.ts';
import { Hud } from './hud.ts';
import { Chat } from './chat.ts';
import { InputController } from './input.ts';
import { Minimap } from './minimap.ts';
import { buildBridges } from './bridges.ts';
import type { Connection, NetMessage } from './net.ts';
import { Overlay } from './overlay.ts';
import { RtsCamera } from './rts-camera.ts';
import { Session } from './session.ts';
import { buildRoads } from './roads.ts';
import { createTerrain } from './terrain.ts';
import { UiData } from './ui-data.ts';
import { Cursors } from './cursors.ts';
import { W3DAssetManager } from './w3d/index.ts';
import { setTextureRenderer } from './w3d/textures.ts';
import { W3D_SYNC_TIME } from './w3d/materials.ts';
import { WorldView } from './world-view.ts';
import { Water } from './water.ts';
import { FxSystem } from './fx/index.ts';
import { FogOfWar } from './fog.ts';
import { AudioSystem } from './audio/index.ts';
import { SoundDirector } from './sound-director.ts';

/** Server messages buffered while the game loads (rejoin history, turns). */
export interface EarlyMessages {
  messages: NetMessage[];
  recording: boolean;
}

export interface StartInfo {
  seed: number;
  map: string;
  players: PlayerSetup[];
  you: number;
}

/** Every object a player of this faction could ever own (starting forces + build trees). */
function buildTree(templates: TemplateStore, faction: string): ThingTemplate[] {
  const pt = templates.rules.get('PlayerTemplate', faction);
  const queue = [pt?.get('StartingBuilding'), pt?.get('StartingUnit0'), pt?.get('StartingUnit1')].filter((n): n is string => !!n);
  const seen = new Map<string, ThingTemplate>();
  while (queue.length) {
    const name = queue.pop()!;
    const t = templates.thing(name);
    if (!t || seen.has(name)) {
      continue;
    }
    seen.set(name, t);
    for (const b of templates.commandButtons(t.commandSet)) {
      if ((b.kind === 'build' || b.kind === 'construct') && b.object) {
        queue.push(b.object);
      }
    }
    if (t.spawn) {
      queue.push(...t.spawn.templates);
    }
  }
  return [...seen.values()];
}

/** Loads everything, waits for the server's go, then runs the game loop. */
export async function runGame(
  net: Connection,
  start: StartInfo,
  progress: (text: string) => void,
  early: EarlyMessages = { messages: [], recording: false },
  onFinished: () => void = () => {},
): Promise<void> {
  const communication = early.messages.filter((m) => m.t === 'chat' || m.t === 'beacon');
  const stopBufferingCommunication = net.on((m) => { if (m.t === 'chat' || m.t === 'beacon') communication.push(m); });
  void initAssets();
  const rejoining = () => early.messages.some((m) => m.t === 'history');
  progress('Loading rules and map…');
  const [rulesJson, mapJson, tiles, ui, bones] = await Promise.all([
    fetchJson<RulesJson>('/build/mvp-rules.json'),
    fetchJson<MapJson>(`/build/maps/${start.map}/map.json`),
    fetchBytes(`/build/maps/${start.map}/tiles.bin`),
    UiData.load(),
    fetchJson<Record<string, Record<string, [number, number, number]>>>('/build/bones.json'),
  ]);
  const map = decodeMap(mapJson);
  const rejoinFlag = rejoining();
  const templates = new TemplateStore(new Rules(rulesJson), bones);
  const cursors = await Cursors.load();
  // Hand buffered messages to the session, which listens live from here on.
  early.recording = false;
  const session = new Session(net, map, templates, start.players, start.seed, start.you, early.messages);
  early.messages = [];
  const game = session.game;

  const canvas = document.getElementById('view') as HTMLCanvasElement;
  // stencil: behind-building markers (RTS3DScene::flushOccludedObjectsIntoStencil).
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance', stencil: true });
  setTextureRenderer(renderer);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  // The perf readout counts the scene and the occluded-colour pass together.
  renderer.info.autoReset = false;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b0a08);

  const terrain = createTerrain(map, tiles);
  scene.add(terrain.mesh);
  const assets = new W3DAssetManager(fetchGameFile);
  void Promise.all([assets.loadTexture('TSCloudMed.tga'), assets.loadTexture('TSNoiseUrb.tga')]).then(
    ([cloud, noise]) => terrain.setCloudMaps(cloud, noise),
    () => undefined,
  );
  // Map bridges (W3DBridgeBuffer), built from their models once they load.
  void buildBridges(map, assets).then((bridges) => scene.add(bridges), () => undefined);
  const world = new WorldView(scene, game, assets);
  const radiusCursor = new RadiusCursor(scene, game.templates.rules, (name) => assets.loadTexture(name), (x, y) => terrainHeight(game.map, x, y));
  const fx = new FxSystem(scene, templates.rules, (name) => assets.loadTexture(name));
  fx.groundHeight = (x, y) => terrainHeight(map, x, y);
  world.setFx(fx);
  const water = new Water(map.water, (name) => assets.loadTexture(name));
  scene.add(water.group);
  const fog = new FogOfWar(game, start.you);
  // Debug/observer convenience: `?nofog` reveals the whole map.
  fog.enabled = !new URLSearchParams(location.search).has('nofog');
  terrain.setShroud(fog.texture);
  water.setShroud(fog.texture, map.width, map.height, map.border);
  // Map roads (W3DRoadBuffer), draped on the terrain and sharing its lighting, clouds and shroud.
  void buildRoads(map, templates.rules, (name) => assets.loadTexture(name), terrain.shading).then(
    (roads) => scene.add(roads),
    (error: unknown) => console.warn(`roads: ${(error as Error).message}`),
  );
  world.setFog(fog);
  world.localPlayer = start.you;

  progress('Loading models…');
  const factionTemplates = start.players.flatMap((p) => buildTree(templates, p.faction));
  let loaded = 0;
  const total = factionTemplates.length;
  await Promise.all(
    factionTemplates.map((t) =>
      world.preload([t]).then(() => {
        loaded++;
        progress(`Loading models… ${Math.round((loaded / total) * 100)}%`);
      }),
    ),
  );
  progress('Placing scenery…');
  await world.addProps();

  const rts = new RtsCamera(canvas, (x, y) => terrainHeight(map, x, y));
  world.camera = rts.camera;
  fx.onViewShake = (intensity, position) => {
    // Distant shakes are felt less.
    const falloff = position ? Math.max(0, 1 - position.distanceTo(rts.target) / 900) : 1;
    rts.shake(intensity * falloff);
  };
  rts.setBounds(new THREE.Vector2(0, 0), new THREE.Vector2(map.playableWidth, map.playableHeight));
  const home = game.objects.find((o) => o.owner === start.you && o.template.isStructure);
  if (home) {
    rts.lookAt(home.x, home.y);
  }

  const input = new InputController(canvas, game, start.you, rts.camera, terrain, world, assets);
  const overlay = new Overlay(game, start.you, world, input, rts.camera, ui, () => rts.zoom);
  const minimap = new Minimap(game, start.you);
  minimap.fog = fog;
  minimap.onNavigate = (x, y) => rts.lookAt(x, y);
  minimap.onOrder = (x, y, waypoint) => input.radarOrder(x, y, waypoint);
  minimap.hasArmedOrder = () => input.beaconArmed || input.attackMoveArmed || !!input.guardTargeting;
  const superweaponTimers = new SuperweaponTimers(game, ui);
  const hud = new Hud(game, start.you, ui, input, minimap, (cmd) => session.issue(cmd));
  minimap.beacons = input.beacons;
  input.onBeacon = (x, y, remove) => net.send({ t: 'beacon', x, y, remove });
  const receiveBeacon = (message: NetMessage): void => {
    if (message.t !== 'beacon') return;
    if (message.remove) input.beacons.delete(message.slot);
    else if (message.x <= map.playableWidth && message.y <= map.playableHeight) {
      input.beacons.set(message.slot, { x: message.x, y: message.y });
      hud.notice(`${game.players[message.slot]?.name ?? 'Ally'} placed a beacon`);
    }
  };
  net.on(receiveBeacon);
  const chat = new Chat(net);
  stopBufferingCommunication();
  for (const m of communication) { if (m.t === 'chat') chat.receive(m); else receiveBeacon(m); }
  hud.onChat = () => chat.open();
  const audio = new AudioSystem(templates.rules, fetchGameFile);
  const sounds = new SoundDirector(audio, game, start.you, (x, y) => fog.isVisibleAt(x, y));
  fx.onSound = (name, position, owner) => sounds.fxSound(name, position, owner);
  let lastSelection = '';
  input.onCommand = (cmd) => {
    session.issue(cmd);
    sounds.commanded(cmd);
  };
  // Move orders get the original SCMoveHint; attack orders show no ground marker (drawAttackHints is empty).
  input.onOrderMarker = (x, y, attack) => {
    if (!attack) world.moveHint(x, y);
  };
  session.onBeforeFrame = () => world.snapshot();
  session.onEvents = (events) => {
    if (session.catchingUp) {
      // Fast-forwarding: deaths still hand off views, but no effects or notices.
      world.handleEvents(events.filter((e) => e.t === 'death'));
      return;
    }
    world.handleEvents(events);
    sounds.events(events);
    for (const e of events) {
      if (e.t === 'rankup' && e.slot === start.you) {
        hud.notice(`General promoted to rank ${e.rank}: promotion points available`);
      } else if (e.t === 'notice' && e.slot === start.you) {
        hud.notice(e.text);
      } else if (e.t === 'built' && game.get(e.id)?.owner === start.you) {
        hud.notice('Construction complete');
      } else if (e.t === 'produced' && game.get(e.id)?.owner === start.you) {
        hud.notice('Unit ready');
      }
    }
  };

  const resize = (): void => {
    renderer.setSize(innerWidth, innerHeight, false);
    rts.resize(innerWidth, innerHeight);
    overlay.resize(innerWidth, innerHeight);
  };
  addEventListener('resize', resize);
  resize();

  let over = false;
  net.on((msg) => {
    if (msg.t === 'left' && msg.slot !== start.you) {
      // Their forces self-destruct (or pass to an ally) through the turn stream; the sim's
      // victory check decides what that means for everyone else.
      hud.notice(`${start.players[msg.slot]?.name ?? 'A player'} left the game`);
    } else if (msg.t === 'desync') {
      hud.notice(`Desync detected at frame ${msg.frame}`);
    } else if (msg.t === 'away' && msg.slot !== start.you) {
      hud.notice(`Opponent disconnected, waiting up to ${msg.seconds}s for them to return`);
    } else if (msg.t === 'back' && msg.slot !== start.you) {
      hud.notice('Opponent reconnected');
    }
  });
  // QuitMenu: "Exit Game" blows up (or hands to an ally) our forces and returns to the lobby.
  hud.onOptions = () => {
    if (over) return;
    hud.showBanner(
      'Options',
      'Leave this game? Your forces pass to a living ally, or are destroyed.',
      {
        label: 'Exit Game',
        run: () => {
          over = true;
          session.issue({ t: 'selfDestruct', transfer: true });
          onFinished();
          // Give the command a turn to leave before releasing the seat.
          setTimeout(() => {
            net.send({ t: 'leaveRoom' });
            location.reload();
          }, 400);
        },
      },
      { label: 'Return To Game', run: () => hud.hideBanner() },
    );
  };
  net.onClose(() => {
    if (!over) {
      // The server keeps our seat for a while; reloading rejoins and replays the match.
      hud.showBanner('Reconnecting', 'Connection lost, rejoining the match…');
      setTimeout(() => location.reload(), 1500);
    }
  });

  if (!rejoinFlag) {
    progress('Waiting for the other player…');
    await new Promise<void>((resolve) => {
      const off = net.on((msg) => {
        if (msg.t === 'go') {
          off();
          resolve();
        }
      });
      net.send({ t: 'loaded' });
    });
  }
  progress('');

  const timer = new THREE.Timer();
  const corners = [new THREE.Vector2(-1, 1), new THREE.Vector2(1, 1), new THREE.Vector2(1, -1), new THREE.Vector2(-1, -1)];
  const raycaster = new THREE.Raycaster();
  const viewFootprint = (): Array<{ x: number; y: number }> =>
    corners.flatMap((c) => {
      raycaster.setFromCamera(c, rts.camera);
      const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -rts.target.z);
      const hit = raycaster.ray.intersectPlane(plane, new THREE.Vector3());
      return hit ? [{ x: hit.x, y: hit.y }] : [];
    });

  // Always-on performance readout (FPS, frame time, draw calls, triangles, particles).
  const perf = document.createElement('div');
  perf.className = 'perf';
  document.body.appendChild(perf);
  let perfFrames = 0;
  let perfTime = 0;
  let worstFrame = 0;

  renderer.setAnimationLoop((time) => {
    timer.update(time);
    const dt = Math.min(timer.getDelta(), 0.25);
    session.update(dt);
    rts.update(dt);
    world.followShadows(rts.target);
    fog.update(dt);
    world.update(session.alpha, dt);
    const targeting = input.powerTargeting ?? input.guardTargeting;
    const radiusType = input.powerTargeting?.radiusCursorType ?? (input.guardTargeting ? 'GUARD_AREA' : undefined);
    radiusCursor.update(radiusType, targeting?.radius ?? 0, input.overView ? input.cursorGround : undefined, game.frame / SIM_HZ);
    water.update(dt);
    terrain.update(dt);
    fx.update(dt, rts.camera);
    // WW3D::Get_Sync_Time for texture mapper animation (UV scroll).
    W3D_SYNC_TIME.value += dt * 1000;
    world.cullProps(rts.camera);
    renderer.info.reset();
    renderer.render(scene, rts.camera);
    world.occludedPass.render(renderer);
    overlay.draw(dt);
    // W3DLeftHUDDraw: the radar only draws while the local player has one (observers always do).
    const radar = start.you < 0 || game.hasRadar(start.you);
    const radarVisibility = radar ? '' : 'hidden';
    if (minimap.element.style.visibility !== radarVisibility) minimap.element.style.visibility = radarVisibility;
    if (radar) minimap.draw(viewFootprint(), (id) => world.isShown(id));
    hud.update();
    superweaponTimers.update();
    perfFrames++;
    perfTime += dt;
    worstFrame = Math.max(worstFrame, dt);
    if (perfTime >= 0.5) {
      const info = renderer.info;
      perf.textContent = `${Math.round(perfFrames / perfTime)} FPS · worst ${(worstFrame * 1000).toFixed(0)} ms · ${info.render.calls} draws · ${(info.render.triangles / 1000).toFixed(0)}k tris · ${fx.particleCount} particles · sim ${game.frame}`;
      perfFrames = 0;
      perfTime = 0;
      worstFrame = 0;
    }
    // Mouse.ini cursors: scroll arrows at the edges, arrow over the HUD, else the context order.
    cursors?.set(rts.edgeScroll !== undefined ? 'Scroll' : input.overView ? input.cursorName() : 'Arrow', rts.edgeScroll ?? 0);
    // A selected producer of ours shows its rally point flag.
    const lead = input.selected()[0];
    world.showRallyPoint(lead && lead.owner === start.you && lead.template.canProduce && lead.rally ? lead.rally : undefined);
    const selectionKey = [...input.selection].join(',');
    if (selectionKey !== lastSelection) {
      const before = new Set(lastSelection.split(','));
      world.flashSelected([...input.selection].filter((id) => !before.has(String(id))));
      lastSelection = selectionKey;
      if (selectionKey) sounds.selected(input.selected());
    }
    sounds.update(dt, { x: rts.target.x, y: rts.target.y, z: rts.target.z, yaw: rts.heading }, rts.camera.position);
    if (!over && game.winner !== undefined) {
      over = true;
      onFinished();
      const won = game.hasWon(start.you);
      hud.showBanner(won ? 'Victory' : 'Defeat', won ? 'All enemy forces destroyed.' : 'Your forces have been destroyed.', {
        label: 'Back To Lobby',
        run: () => location.reload(),
      });
    }
  });
  (window as unknown as { gw: unknown }).gw = { game, session, world, input, rts, renderer, fx, fog, audio };
}
