import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { TemplateStore } from '@gw/sim/templates.ts';
import { Rules } from '@gw/sim/rules.ts';
import { TreeSystem } from './trees.ts';
import { Drawable } from './drawable/drawable.ts';
import { NULL_FX } from './drawable/fx-api.ts';
import { gameData } from '../../../tools/test/game-data.ts';

const templates = new TemplateStore(new Rules(JSON.parse(readFileSync(gameData('build/mvp-rules.json'), 'utf8'))));

test('simulation-driven palms keep their authoritative pose independent of render frame rate', () => {
  for (const fps of [30, 60, 144]) {
    const trees = new TreeSystem(() => NULL_FX);
    const drawable = Object.assign(Object.create(Drawable.prototype), { root: new THREE.Group() }) as Drawable;
    drawable.root.position.set(20, 30, 0);
    assert.ok(trees.add(drawable, templates.thing('TreePalm1')!, true));
    const pose = { dirX: 1, dirY: 0, angle: 0.8, down: false };
    trees.sync(drawable, pose);
    for (let i = 0; i < fps; i++) trees.update(1 / fps, [{ x: 20, y: 30, radius: 20 }]);
    const expected = new THREE.Matrix4().makeRotationY(0.8).setPosition(20, 30, 0);
    assert.ok(drawable.root.matrix.elements.every((v, i) => Math.abs(v - expected.elements[i]!) < 1e-9));
    trees.sync(drawable, { ...pose, angle: 1.5, down: true });
    trees.remove(drawable);
    drawable.root.updateMatrix();
    assert.equal(drawable.root.matrixAutoUpdate, true);
    assert.ok(Math.abs(drawable.root.rotation.y - 1.5) < 1e-9, 'remnant receives final pose, not previous display frame');
    const matrix = drawable.root.matrix.clone();
    trees.update(1, []);
    assert.deepEqual(drawable.root.matrix.elements, matrix.elements, 'removed drawable is no longer changed by tree renderer');
  }
});

test('toppled remnants retain the burned appearance instead of returning to the green model', async () => {
  const { Remnants } = await import('./drawable/remnants.ts');
  const { W3DAssetManager } = await import('./w3d/index.ts');
  const { bestState, parseDrawModules } = await import('./drawable/draw-module.ts');
  let state = new Set<string>();
  const drawable = Object.assign(Object.create(Drawable.prototype), {
    root: new THREE.Group(),
    setConditions: (flags: Set<string>) => { state = flags; },
  }) as Drawable;
  const palm = templates.thing('TreePalm1')!;
  const remnants = new Remnants(new THREE.Scene(), { assets: new W3DAssetManager(async () => null), fx: NULL_FX }, templates, () => 0, new Map());
  remnants.adoptDeath(drawable, palm, -1, 'TOPPLED', false, undefined, undefined, undefined, new Set(['TOPPLED', 'SMOLDERING']));
  assert.ok(state.has('SMOLDERING'));
  assert.ok(state.has('TOPPLED'));
  assert.ok(state.has('RUBBLE'));
  const model = bestState(parseDrawModules(palm.block)[0]!, state)?.model;
  assert.equal(model?.toLowerCase(), 'ptpalm01_b');
});
