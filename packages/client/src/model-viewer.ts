/**
 * Dev viewer for the W3D loader: /model-viewer.html?models=AVLeopard,AIRngr_SKN&anim=AIRngr_SKL.AIRngr_STA
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { fetchGameFile } from './data.ts';
import { W3D_SYNC_TIME } from './w3d/materials.ts';
import { W3DAssetManager, findBone, setTeamColor } from './w3d/index.ts';

THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

const KNOWN_MODELS = ['AVLeopard', 'AIRngr_SKN', 'ABBarracks', 'ABBtCmdHQ', 'NVBtMstr', 'UVLiteTank', 'NVScorpion', 'ACCommand'];

const canvas = document.getElementById('view') as HTMLCanvasElement;
const status = document.getElementById('status') as HTMLDivElement;
const modelInput = document.getElementById('model') as HTMLInputElement;
const animInput = document.getElementById('anim') as HTMLInputElement;
const teamInput = document.getElementById('team') as HTMLInputElement;
const datalist = document.getElementById('models') as HTMLDataListElement;
for (const name of KNOWN_MODELS) {
  const option = document.createElement('option');
  option.value = name;
  datalist.append(option);
}

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x3a4150);

const camera = new THREE.PerspectiveCamera(45, 1, 1, 5000);
camera.position.set(60, -120, 80);
const controls = new OrbitControls(camera, canvas);
controls.target.set(0, 0, 10);
controls.update();

scene.add(new THREE.HemisphereLight(0xdde6ff, 0x5a4a3a, 1.6));
const sun = new THREE.DirectionalLight(0xffffff, 2.2);
sun.position.set(-80, -120, 200);
scene.add(sun);

const grid = new THREE.GridHelper(400, 40, 0x888888, 0x555555);
grid.rotation.x = Math.PI / 2; // XZ → XY plane
scene.add(grid);
scene.add(new THREE.AxesHelper(20));

const assets = new W3DAssetManager(fetchGameFile);
const loaded: { name: string; root: THREE.Object3D; mixer: THREE.AnimationMixer | null }[] = [];
let nextX = 0;

function log(line: string): void {
  status.textContent = `${line}\n${status.textContent ?? ''}`.split('\n').slice(0, 12).join('\n');
}

function clearModels(): void {
  for (const m of loaded) {
    scene.remove(m.root);
    m.mixer?.stopAllAction();
  }
  loaded.length = 0;
  nextX = 0;
}

async function addModel(name: string): Promise<void> {
  const started = performance.now();
  const root = await assets.loadModel(name);
  setTeamColor(root, new THREE.Color(teamInput.value));
  // W3DModelDraw keeps muzzle-flash sub-objects hidden until a weapon fires.
  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh && /\.(muzzlefx|turretfx)/.test(o.name)) {
      o.visible = false;
    }
  });
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const width = Math.max(box.max.x - box.min.x, 10);
  root.position.x = nextX - box.min.x;
  nextX += width + 15;
  scene.add(root);
  loaded.push({ name, root, mixer: null });
  const meshes = countMeshes(root);
  const turret = findBone(root, 'Turret') ? ' turret' : '';
  log(`${name}: ${meshes} meshes${turret}${root.userData['w3dMissing'] ? ' MISSING' : ''} (${(performance.now() - started).toFixed(0)} ms)`);
}

function countMeshes(root: THREE.Object3D): number {
  let n = 0;
  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) {
      n++;
    }
  });
  return n;
}

function frameAll(): void {
  const box = new THREE.Box3();
  for (const m of loaded) {
    box.expandByObject(m.root);
  }
  if (box.isEmpty()) {
    return;
  }
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3()).length();
  controls.target.copy(center);
  camera.position.copy(center).add(new THREE.Vector3(0.35, -0.8, 0.5).normalize().multiplyScalar(size * 0.9 + 30));
  controls.update();
}

async function playAnimation(name: string): Promise<void> {
  const clip = await assets.loadAnimation(name);
  if (!clip) {
    log(`animation ${name} not found`);
    return;
  }
  const firstNode = clip.tracks[0]?.name.split('.')[0] ?? '';
  let played = 0;
  for (const m of loaded) {
    if (!firstNode || !m.root.getObjectByName(firstNode)) {
      continue;
    }
    m.mixer ??= new THREE.AnimationMixer(m.root);
    m.mixer.stopAllAction();
    m.mixer.clipAction(clip).play();
    played++;
  }
  log(`${name}: ${clip.tracks.length} tracks, ${clip.duration.toFixed(2)} s, playing on ${played}`);
}

async function loadList(names: string[]): Promise<void> {
  clearModels();
  for (const n of names) {
    await addModel(n);
  }
  frameAll();
}

document.getElementById('load')!.addEventListener('click', () => void loadList([modelInput.value.trim()]));
document.getElementById('add')!.addEventListener('click', () => void addModel(modelInput.value.trim()).then(frameAll));
document.getElementById('play')!.addEventListener('click', () => void playAnimation(animInput.value.trim()));
teamInput.addEventListener('input', () => {
  for (const m of loaded) {
    setTeamColor(m.root, new THREE.Color(teamInput.value));
  }
});

const resize = (): void => {
  renderer.setSize(innerWidth, innerHeight, false);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
};
addEventListener('resize', resize);
resize();

const timer = new THREE.Timer();
renderer.setAnimationLoop((time) => {
  timer.update(time);
  const dt = Math.min(timer.getDelta(), 0.1);
  for (const m of loaded) {
    m.mixer?.update(dt);
  }
  W3D_SYNC_TIME.value += dt * 1000;
  controls.update();
  renderer.render(scene, camera);
});

const params = new URLSearchParams(location.search);
const models = (params.get('models') ?? 'AVLeopard').split(',').map((s) => s.trim()).filter(Boolean);
modelInput.value = models[0] ?? '';
await loadList(models);
const anim = params.get('anim');
if (anim) {
  animInput.value = anim;
  await playAnimation(anim);
}

// Debug handle for automated inspection.
(window as unknown as { __viewer: unknown }).__viewer = { scene, camera, controls, loaded, assets, renderer, THREE };
