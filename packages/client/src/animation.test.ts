import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as THREE from 'three';
import { W3DAssetManager } from './w3d/index.ts';
import { parseW3D } from './w3d/parse.ts';
import { naturalAnimationDuration, randomAnimationStart, maintainedAnimationStart } from './w3d/animation.ts';
import { visibilityNodeName, pivotObjectName } from './w3d/hierarchy.ts';

for (const name of ['nbairfield', 'abarfrccmd']) {
  test(`${name} lights follow original W3D visibility at 30/60/144 Hz rendering`, async () => {
    const fetchFile = async (path: string): Promise<ArrayBuffer | null> => {
      try {
        const b = readFileSync(new URL(`../../../assets/vfs/${path}`, import.meta.url));
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      } catch { return null; }
    };
    const source = parseW3D((await fetchFile(`art/w3d/${name}.w3d`))!);
    const anim = source.animations[0]!;
    const hierarchy = source.hierarchies[0]!;
    const assets = new W3DAssetManager(fetchFile);
    // Model transforms and visibility are independent of texture decoding / WebGL.
    Object.assign(assets, { textures: { get: async () => new THREE.Texture() } });
    const clip = (await assets.loadAnimation(`${name}.${name}`))!;
    // Independent expectations from original raw BIT_CHANNEL bytes:
    // first=20, last=79, default=1, packed bits 00 00 f0 ff ff 00 00 00
    // (USA's final byte has unused padding bits). This guards the decoder itself.
    assert.equal(anim.numFrames, name === 'nbairfield' ? 91 : 80);
    assert.equal(anim.visibility.length, name === 'nbairfield' ? 2 : 1);
    for (const channel of anim.visibility) {
      const transitions = [...channel.data].flatMap((on, frame, data) => frame === 0 || on !== data[frame - 1] ? [[frame, on]] : []);
      assert.deepEqual(transitions, name === 'nbairfield'
        ? [[0, 1], [20, 0], [40, 1], [60, 0], [80, 1]]
        : [[0, 1], [20, 0], [40, 1], [60, 0]]);
    }
    assert.equal(anim.frameRate, 30);
    assert.equal(clip.duration, (anim.numFrames - 1) / 30);
    assert.equal(naturalAnimationDuration(clip), anim.numFrames / 30, 'distance multipliers retain the original frame-count duration');
    assert.equal(randomAnimationStart(clip, 0), 0);
    assert.equal(randomAnimationStart(clip, 0.999999), (anim.numFrames - 1) / 30, 'random start includes the final frame');
    assert.equal(randomAnimationStart(clip, 0.37), Math.floor(0.37 * anim.numFrames) / 30);
    assert.equal(maintainedAnimationStart(clip, 0.5), Math.trunc(0.5 * anim.numFrames - 1) / 30);
    assert.equal(maintainedAnimationStart(clip, 0), 0, 'first-frame transitions never create negative playback time');
    assert.equal(maintainedAnimationStart(clip, 1), (anim.numFrames - 1) / 30);
    const onceRoot = await assets.loadModel(name);
    const onceMixer = new THREE.AnimationMixer(onceRoot);
    const once = onceMixer.clipAction(clip).setLoop(THREE.LoopOnce, 1);
    once.clampWhenFinished = true;
    once.play();
    onceMixer.update((anim.numFrames - 1) / 30 + 0.00001);
    assert.equal(once.isRunning(), false, 'one-shot playback completes at the final frame, with no extra hold interval');
    for (const channel of anim.visibility) {
      const node = onceRoot.getObjectByName(visibilityNodeName(pivotObjectName(hierarchy.pivots[channel.pivot]!.name)))!;
      assert.equal(node.visible, channel.data[anim.numFrames - 1] !== 0, 'one-shot playback retains the final visibility sample');
    }
    for (const fps of [30, 60, 144]) {
      const root = await assets.loadModel(name);
      const mixer = new THREE.AnimationMixer(root);
      mixer.clipAction(clip).play();
      for (let frame = 0; frame < fps * 7; frame++) {
        // Half-frame offset avoids a float rounding disagreement exactly on a key.
        const time = (frame + 0.501) / fps;
        mixer.setTime(time);
        const at = Math.floor((time % clip.duration) * anim.frameRate + 0.5);
        for (const channel of anim.visibility) {
          const node = root.getObjectByName(visibilityNodeName(pivotObjectName(hierarchy.pivots[channel.pivot]!.name)))!;
          assert.equal(node.visible, channel.data[at] !== 0, `${fps} Hz, ${time}s`);
        }
      }
    }
  });
}

// Exercise the complete runtime draw path, not just Three's animation mixer.
for (const [objectName, modelName] of [['ChinaAirfield', 'nbairfield'], ['AmericaAirfield', 'abarfrccmd']]) {
  test(`${objectName} runtime draw updates preserve original light timing`, async () => {
    const { Drawable } = await import('./drawable/drawable.ts');
    const { parseDrawModules } = await import('./drawable/draw-module.ts');
    const { NULL_FX } = await import('./drawable/fx-api.ts');
    const { Rules } = await import('@gw/sim/rules.ts');
    const rules = new Rules(JSON.parse(readFileSync(new URL('../../../assets/build/mvp-rules.json', import.meta.url), 'utf8')));
    const fetchFile = async (path: string): Promise<ArrayBuffer | null> => {
      try { const b = readFileSync(new URL(`../../../assets/vfs/${path}`, import.meta.url)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
      catch { return null; }
    };
    const source = parseW3D((await fetchFile(`art/w3d/${modelName}.w3d`))!);
    const anim = source.animations[0]!;
    const hierarchy = source.hierarchies[0]!;
    const assets = new W3DAssetManager(fetchFile);
    Object.assign(assets, { textures: { get: async () => new THREE.Texture() } });
    await assets.loadModel(modelName!);
    await assets.loadAnimation(`${modelName}.${modelName}`);
    for (const fps of [30, 60, 144]) {
      const drawable = new Drawable({ assets, fx: NULL_FX }, parseDrawModules(rules.get('Object', objectName!)!), undefined);
      drawable.setConditions(new Set());
      await new Promise<void>((resolve) => setImmediate(resolve));
      const input = { speed: 0, yawRate: 0, turretAngle: 0, built: 1 };
      drawable.update(0.001, input);
      for (let frame = 1; frame <= fps * 7; frame++) {
        drawable.setConditions(new Set());
        drawable.update(1 / fps, input);
        const at = Math.floor(((0.001 + frame / fps) % ((anim.numFrames - 1) / anim.frameRate)) * anim.frameRate + 0.5);
        for (const channel of anim.visibility) {
          const node = drawable.root.getObjectByName(visibilityNodeName(pivotObjectName(hierarchy.pivots[channel.pivot]!.name)));
          assert.ok(node, 'original light visibility node loaded');
          assert.equal(node.visible, channel.data[at] !== 0, `${fps} Hz, frame ${frame}`);
        }
      }
      drawable.dispose();
    }
  });
}

test('baked Ranger projectile origins match the original firing animation poses', async () => {
  const { findBone } = await import('./w3d/index.ts');
  const bones = JSON.parse(readFileSync(new URL('../../../assets/build/bones.json', import.meta.url), 'utf8')).AmericaInfantryRanger;
  const assets = new W3DAssetManager(async (path) => {
    try { const b = readFileSync(new URL(`../../../assets/vfs/${path}`, import.meta.url)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
    catch { return null; }
  });
  Object.assign(assets, { textures: { get: async () => new THREE.Texture() } });
  for (const [slot, animation] of [['primary', 'AIRngr_ATA'], ['secondary', 'AIRngr_ATBB']]) {
    const root = await assets.loadModel('AIRngr_SKN');
    const clip = await assets.loadAnimation(`AIRngr_SKL.${animation}`);
    assert.ok(clip);
    const mixer = new THREE.AnimationMixer(root);
    mixer.clipAction(clip).play();
    mixer.update(0);
    root.updateMatrixWorld(true);
    const muzzle = findBone(root, 'Muzzle01');
    assert.ok(muzzle);
    const at = muzzle.getWorldPosition(new THREE.Vector3()).toArray();
    const baked = bones[`launch.${slot}.0`];
    at.forEach((v, i) => assert.ok(Math.abs(v - baked[i]) <= 0.011, `${slot} axis ${i}: model ${v}, baked ${baked[i]}`));
  }
});

test('nuclear silo launch bone is sampled from the final open-platform frame', async () => {
  const { findBone } = await import('./w3d/index.ts');
  const bones = JSON.parse(readFileSync(new URL('../../../assets/build/bones.json', import.meta.url), 'utf8')).ChinaNuclearMissileLauncher;
  const assets = new W3DAssetManager(async (path) => {
    try { const b = readFileSync(new URL(`../../../assets/vfs/${path}`, import.meta.url)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
    catch { return null; }
  });
  Object.assign(assets, { textures: { get: async () => new THREE.Texture() } });
  const root = await assets.loadModel('NBNMissle_A2');
  const clip = await assets.loadAnimation('NBNMissle_A2.NBNMissle_A2');
  assert.ok(clip);
  const mixer = new THREE.AnimationMixer(root);
  const action = mixer.clipAction(clip).setLoop(THREE.LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  mixer.update(clip.duration);
  root.updateMatrixWorld(true);
  const bone = findBone(root, 'RockPos01');
  assert.ok(bone);
  bone.getWorldPosition(new THREE.Vector3()).toArray().forEach((v, i) => {
    assert.ok(Math.abs(v - bones['launch.primary.0'][i]) <= 0.011);
  });
});

test('logic-requested silo animation duration scales the actual platform pose', async () => {
  const { Drawable } = await import('./drawable/drawable.ts');
  const { parseDrawModules } = await import('./drawable/draw-module.ts');
  const { NULL_FX } = await import('./drawable/fx-api.ts');
  const { Rules } = await import('@gw/sim/rules.ts');
  const { findBone } = await import('./w3d/index.ts');
  const rules = new Rules(JSON.parse(readFileSync(new URL('../../../assets/build/mvp-rules.json', import.meta.url), 'utf8')));
  const assets = new W3DAssetManager(async (path) => {
    try { const b = readFileSync(new URL(`../../../assets/vfs/${path}`, import.meta.url)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
    catch { return null; }
  });
  Object.assign(assets, { textures: { get: async () => new THREE.Texture() } });
  await assets.loadModel('NBNMissle_A2');
  const clip = (await assets.loadAnimation('NBNMissle_A2.NBNMissle_A2'))!;
  const drawable = new Drawable({ assets, fx: NULL_FX }, parseDrawModules(rules.get('Object', 'ChinaNuclearMissileLauncher')!), undefined);
  drawable.setConditions(new Set(['DOOR_1_OPENING']));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const input = { speed: 0, yawRate: 0, turretAngle: 0, built: 1, animationDuration: 2 };
  drawable.update(0, input);
  await new Promise<void>((resolve) => setImmediate(resolve));
  drawable.update(0.5, input);
  const reference = await assets.loadModel('NBNMissle_A2');
  const mixer = new THREE.AnimationMixer(reference);
  mixer.clipAction(clip).play();
  mixer.update(naturalAnimationDuration(clip) * 0.25);
  reference.updateMatrixWorld(true); drawable.root.updateMatrixWorld(true);
  const actual = findBone(drawable.root, 'RockPos01')!.getWorldPosition(new THREE.Vector3());
  const expected = findBone(reference, 'RockPos01')!.getWorldPosition(new THREE.Vector3());
  assert.ok(actual.distanceTo(expected) < 0.001, `platform mismatch: ${actual.toArray()} vs ${expected.toArray()}`);
  drawable.dispose();
});

test('raw HTree playback snaps at half frames while compressed playback interpolates', async () => {
  const { buildClip } = await import('./w3d/animation.ts');
  const { buildHierarchyInfo } = await import('./w3d/hierarchy.ts');
  const { AnimChannel } = await import('./w3d/types.ts');
  const hierarchy = buildHierarchyInfo({ name: 'test', pivots: [
    { name: 'root', parent: -1, translation: [0, 0, 0], rotation: [0, 0, 0, 1] },
    { name: 'moving', parent: 0, translation: [0, 0, 0], rotation: [0, 0, 0, 1] },
  ] });
  for (const raw of [true, false]) {
    const clip = buildClip('test', { raw, name: 'test', hierarchyName: 'test', numFrames: 3, frameRate: 30,
      channels: [{ pivot: 1, type: AnimChannel.X, vectorLen: 1, data: new Float32Array([0, 10, 20]) }], visibility: [] }, hierarchy);
    const root = new THREE.Group();
    const moving = new THREE.Object3D(); moving.name = 'moving'; root.add(moving);
    const mixer = new THREE.AnimationMixer(root);
    mixer.clipAction(clip).play();
    mixer.setTime(0.25 / 30);
    assert.ok(Math.abs(moving.position.x - (raw ? 0 : 2.5)) < 0.0001);
    mixer.setTime(0.75 / 30);
    assert.ok(Math.abs(moving.position.x - (raw ? 10 : 7.5)) < 0.0001);
  }
});
