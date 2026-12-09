import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { ShadowDecals, type ShadowInfo } from './shadow-decals.ts';

const info: ShadowInfo = { type: 'SHADOW_ALPHA_DECAL', texture: 'shared.tga', sizeX: 100, sizeY: 100, offsetX: 0, offsetY: 0 };

test('independent fields retain tint and opacity through asynchronous shared texture loading', async () => {
  const scene = new THREE.Scene();
  let finish!: (texture: THREE.Texture) => void;
  let loads = 0;
  const decals = new ShadowDecals(scene, () => { loads++; return new Promise((resolve) => { finish = resolve; }); }, () => 0);
  decals.add('first', info, 100);
  decals.add('second', info, 100);
  const material = (index: number) => (scene.children[index] as THREE.Mesh).material as THREE.MeshBasicMaterial;
  decals.setLook('first', 0.2, 0xff0000);
  decals.setLook('second', 0.8, 0x0000ff);
  assert.equal(material(0).opacity, 0.2);
  assert.equal(material(1).opacity, 0.8);
  assert.equal(material(0).visible, false, 'unloaded effects do not display blank rectangles');
  const texture = new THREE.Texture();
  finish(texture);
  await Promise.resolve();
  assert.equal(loads, 1);
  assert.equal(material(0).map, texture);
  assert.equal(material(1).map, texture);
  assert.equal(material(0).visible, true);
  assert.equal(material(0).color.getHex(), 0xff0000);
  assert.equal(material(1).color.getHex(), 0x0000ff);
  assert.equal(material(0).opacity, 0.2);
  let disposed = false;
  material(0).addEventListener('dispose', () => { disposed = true; });
  decals.remove('first');
  assert.ok(disposed);
  assert.equal(material(0).opacity, 0.8, 'removing one field leaves its peer intact');
  decals.add('third', info, 100);
  assert.equal(material(1).opacity, 1, 'new effects do not inherit old field fades');
});

test('failed texture loads stay invisible instead of drawing a solid decal', async () => {
  const scene = new THREE.Scene();
  const decals = new ShadowDecals(scene, async () => { throw new Error('missing'); }, () => 0);
  decals.add('missing', info, 100);
  decals.setLook('missing', 0.5);
  await Promise.resolve();
  const material = (scene.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial;
  assert.equal(material.visible, false);
});
