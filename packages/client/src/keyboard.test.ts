import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { RtsCamera } from './rts-camera.ts';
import { isCameraPanKey } from './keyboard.ts';

test('WASD pans identically to arrows, including rotated cameras and overlapping key presses', () => {
  const move = (keys: string[], yaw: number) => {
    const camera = Object.assign(Object.create(RtsCamera.prototype), {
      camera: new THREE.PerspectiveCamera(), target: new THREE.Vector3(1000, 1000, 0),
      keys: new Set(keys), yaw, pitch: 1, distance: 420, mouse: { inside: false },
      bounds: new THREE.Box2(new THREE.Vector2(0, 0), new THREE.Vector2(2000, 2000)),
      groundHeight: () => 0, shakeAmount: 0,
    });
    camera.update(0.1);
    return camera.target.toArray();
  };
  for (const [letter, arrow] of [['w', 'arrowup'], ['a', 'arrowleft'], ['s', 'arrowdown'], ['d', 'arrowright']]) {
    for (const yaw of [0, 1, Math.PI / 2]) {
      assert.deepEqual(move([letter!], yaw), move([arrow!], yaw));
      assert.deepEqual(move([letter!, arrow!], yaw), move([arrow!], yaw), 'same direction does not double speed');
    }
  }
  assert.deepEqual(move(['w', 's', 'a', 'd'], 0), [1000, 1000, 0]);
  for (const key of ['W', 'a', 's', 'd', 'ArrowUp']) {
    assert.equal(isCameraPanKey({ key, ctrlKey: false, metaKey: false, altKey: false }), true);
    assert.equal(isCameraPanKey({ key, ctrlKey: true, metaKey: false, altKey: false }), false);
  }
});
