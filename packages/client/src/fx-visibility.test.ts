import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { FxSystem } from './fx/index.ts';

test('hidden FX route sound nuggets without spawning visual effects', () => {
  const fx = Object.create(FxSystem.prototype) as FxSystem;
  const heard: string[] = [];
  Object.assign(fx, {
    findFxList: () => [
      { kind: 'ParticleSystem', name: 'smoke' },
      { kind: 'ViewShake', intensity: 10 },
      { kind: 'LightPulse', radius: 100 },
      { kind: 'Sound', name: 'ExplosionNeutron' },
    ],
    doParticleNugget: () => assert.fail('hidden particles must not spawn'),
    onViewShake: () => assert.fail('hidden screen effects must not run'),
    lights: { spawn: () => assert.fail('hidden light must not spawn') },
    onSound: (name: string) => heard.push(name),
  });
  fx.playFxList('hidden-explosion', { position: new THREE.Vector3(), soundOnly: true });
  assert.deepEqual(heard, ['ExplosionNeutron']);
});

test('object FX retain ownership but bone-position FX use original positional semantics', () => {
  const fx = Object.create(FxSystem.prototype) as FxSystem;
  const heard: Array<number | undefined> = [];
  const root = new THREE.Group();
  const bone = new THREE.Object3D(); bone.name = 'TEST'; root.add(bone);
  Object.assign(fx, {
    findFxList: (name: string) => name === 'outer' ? [
      { kind: 'Sound', name: 'direct' },
      { kind: 'FXListAtBonePos', fx: 'inner', boneName: 'TEST', orientToBone: false },
    ] : [{ kind: 'Sound', name: 'nested' }],
    onSound: (_name: string, _position: THREE.Vector3, owner?: number) => heard.push(owner),
  });
  fx.playFxList('outer', { position: new THREE.Vector3(), object: root, owner: 2 });
  assert.deepEqual(heard, [2, undefined]);
});
