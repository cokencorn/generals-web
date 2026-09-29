/**
 * Dev viewer for the FX engine: /fx-viewer.html?fx=WeaponFX_GenericTankShellDetonation&ps=StructureTransitionSmallSmoke
 * `?loop=1` replays the FXList every 2 s, `?move=1` moves the continuous emitter in a circle.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Rules, type RulesJson } from '@gw/sim/rules.ts';
import { fetchGameFile, fetchJson } from './data.ts';
import { W3DAssetManager } from './w3d/index.ts';
import { FxSystem, type ParticleHandle } from './fx/index.ts';

THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

const canvas = document.getElementById('view') as HTMLCanvasElement;
const status = document.getElementById('status') as HTMLDivElement;
const fxInput = document.getElementById('fx') as HTMLInputElement;
const psInput = document.getElementById('ps') as HTMLInputElement;
const loopInput = document.getElementById('loop') as HTMLInputElement;
const orbitInput = document.getElementById('orbit') as HTMLInputElement;
const toggleButton = document.getElementById('toggle') as HTMLButtonElement;

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x87a0b8);

const camera = new THREE.PerspectiveCamera(45, 1, 1, 5000);
camera.position.set(0, -250, 180);
const controls = new OrbitControls(camera, canvas);
controls.target.set(0, 0, 10);
controls.update();

scene.add(new THREE.HemisphereLight(0xdde6ff, 0x5a4a3a, 1.4));
const sun = new THREE.DirectionalLight(0xffffff, 2.0);
sun.position.set(-80, -120, 200);
scene.add(sun);

const ground = new THREE.Mesh(new THREE.PlaneGeometry(1200, 1200), new THREE.MeshStandardMaterial({ color: 0xc9b38a, roughness: 1 }));
scene.add(ground);
const boxMaterial = new THREE.MeshStandardMaterial({ color: 0x808080 });
const refA = new THREE.Mesh(new THREE.BoxGeometry(15, 8, 6).translate(0, 0, 3), boxMaterial);
refA.position.set(-40, 30, 0);
const refB = new THREE.Mesh(new THREE.BoxGeometry(15, 15, 15).translate(0, 0, 7.5), boxMaterial);
refB.position.set(45, 35, 0);
scene.add(refA, refB);

/** Stand-in "object" for FX contexts (radius for RadiusAsPercentOfObjectSize, bones for FXListAtBonePos). */
const subject = new THREE.Object3D();
subject.name = 'subject';
subject.userData['radius'] = 15;
const firepoint = new THREE.Object3D();
firepoint.name = 'FIREPOINT';
firepoint.position.set(8, 0, 6);
subject.add(firepoint);
scene.add(subject);

/** Moving emitter for continuous systems. */
const emitter = new THREE.Object3D();
emitter.position.set(0, 0, 10);
scene.add(emitter);

const rules = new Rules(await fetchJson<RulesJson>('/build/mvp-rules.json'));
const assets = new W3DAssetManager(fetchGameFile);
const fx = new FxSystem(scene, rules, (name) => assets.loadTexture(name));
fx.groundHeight = () => 0;
let shakeText = '';
fx.onViewShake = (intensity) => {
  shakeText = `shake ${intensity}`;
};
fx.onSound = (name) => {
  shakeText += ` sound ${name}`;
};

function fillList(id: string, names: string[]): void {
  const list = document.getElementById(id) as HTMLDataListElement;
  for (const name of names.sort()) {
    const option = document.createElement('option');
    option.value = name;
    list.append(option);
  }
}
fillList('fxlists', rules.names('FXList'));
fillList('systems', rules.names('ParticleSystem'));

const muzzle = new THREE.Vector3(0, 0, 10);
const target = new THREE.Vector3(250, 40, 5);

function play(name: string): void {
  shakeText = '';
  fx.playFxList(name, {
    position: muzzle.clone(),
    direction: new THREE.Vector3(1, 0, 0),
    target,
    object: subject,
    radius: 15,
    groundHeight: () => 0,
  });
}

let handle: ParticleHandle | undefined;
function toggle(name?: string): void {
  if (handle?.alive) {
    handle.stop();
    handle = undefined;
    toggleButton.textContent = 'Start';
    return;
  }
  const psName = name ?? psInput.value.trim();
  if (!psName) {
    return;
  }
  handle = fx.createParticleSystem(psName, emitter, { groundHeight: () => 0 });
  toggleButton.textContent = handle ? 'Stop' : 'Start';
}

document.getElementById('play')!.addEventListener('click', () => play(fxInput.value.trim()));
fxInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    play(fxInput.value.trim());
  }
});
toggleButton.addEventListener('click', () => toggle());
document.getElementById('clear')!.addEventListener('click', () => fx.clear());

const params = new URLSearchParams(location.search);
const fxParam = params.get('fx');
const psParam = params.get('ps');
if (fxParam) {
  fxInput.value = fxParam;
  play(fxParam);
}
if (psParam) {
  psInput.value = psParam;
  toggle(psParam);
}
loopInput.checked = params.get('loop') === '1';
orbitInput.checked = params.get('move') === '1';

// exposed for automated inspection
const debug = { fx, play, toggle, scene, camera, controls, THREE, paused: false, timeScale: 1 };
(window as unknown as Record<string, unknown>)['__fx'] = debug;

/**
 * Deterministic capture helper: pauses, plays `name` once to warm textures, then replays it and
 * simulates `seconds` of logic frames so a screenshot shows that exact moment.
 */
async function shot(name: string, seconds: number, cam?: [number, number, number], ps?: string): Promise<string> {
  debug.paused = true;
  if (cam) {
    camera.position.set(...cam);
    controls.update();
  }
  const run = (): void => {
    fx.clear();
    if (ps) {
      fx.createParticleSystem(ps, emitter, { groundHeight: () => 0 });
    } else {
      play(name);
    }
  };
  run();
  for (let i = 0; i < 30; i++) {
    fx.update(1 / 30, camera);
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  run();
  const frames = Math.round(seconds * 30);
  for (let i = 0; i < frames; i++) {
    fx.update(1 / 30, camera);
  }
  return `${fx.particleCount} particles, ${fx.systemCount} systems, ${fx.drawCalls} draw calls`;
}
(window as unknown as Record<string, unknown>)['shot'] = shot;

function resize(): void {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

let last = performance.now();
let loopTimer = 0;
let fpsTime = 0;
let fpsFrames = 0;
let fps = 0;
let elapsed = 0;
renderer.setAnimationLoop(() => {
  const now = performance.now();
  const dt = debug.paused ? 0 : ((now - last) / 1000) * debug.timeScale;
  last = now;
  elapsed += dt;
  if (orbitInput.checked) {
    const angle = elapsed * 0.8;
    emitter.position.set(Math.cos(angle) * 80, Math.sin(angle) * 80, 20);
    emitter.rotation.z = angle + Math.PI / 2;
  }
  if (loopInput.checked && fxInput.value.trim()) {
    loopTimer += dt;
    if (loopTimer >= 2) {
      loopTimer = 0;
      play(fxInput.value.trim());
    }
  }
  controls.update();
  fx.update(dt, camera);
  renderer.render(scene, camera);
  fpsFrames++;
  fpsTime += dt;
  if (fpsTime >= 0.5) {
    fps = fpsFrames / fpsTime;
    fpsFrames = 0;
    fpsTime = 0;
  }
  status.textContent = `particles ${fx.particleCount}  systems ${fx.systemCount}  fx draw calls ${fx.drawCalls}  total calls ${renderer.info.render.calls}  ${fps.toFixed(0)} fps  ${shakeText}`;
});
