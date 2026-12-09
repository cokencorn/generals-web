import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { test } from 'node:test';
import * as THREE from 'three';
import { Rules } from '@gw/sim/rules.ts';
import { TemplateStore } from '@gw/sim/templates.ts';
import { RadiusCursor, radiusCursorDefinition, radiusCursorOpacity } from './radius-cursor.ts';

const json = JSON.parse(readFileSync(new URL('../../../assets/build/mvp-rules.json', import.meta.url), 'utf8'));
const rules = new Rules(json);

test('capture has no invented area circle and every shipped radius command resolves to original UI art', () => {
  const templates = new TemplateStore(rules);
  assert.equal(templates.specialPower('SpecialAbilityRedGuardCaptureBuilding')!.radiusCursor, 0);
  assert.equal(radiusCursorDefinition(rules, undefined), undefined);
  for (const nodes of Object.values(json.CommandButton) as Array<Array<[string, string]>>) {
    const type = nodes.find((n) => n[0] === 'RadiusCursorType')?.[1];
    if (!type || type === 'NONE') continue;
    const block = radiusCursorDefinition(rules, type);
    assert.ok(block, type);
    const texture = block.get('Texture')!.toLowerCase();
    assert.ok(existsSync(new URL(`../../../assets/vfs/art/textures/${texture}.dds`, import.meta.url)) || existsSync(new URL(`../../../assets/vfs/art/textures/${texture}.tga`, import.meta.url)), texture);
  }
});

test('guard cursor has original dimensions and pulse timing and follows uneven ground', async () => {
  const scene = new THREE.Scene();
  const cursor = new RadiusCursor(scene, rules, async () => new THREE.Texture(), (x, y) => x / 10 + y / 20);
  cursor.update('GUARD_AREA', 100, { x: 500, y: 500 }, 0);
  await Promise.resolve();
  cursor.update('GUARD_AREA', 100, { x: 500, y: 500 }, 0.25);
  const mesh = scene.children[0] as THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  assert.equal(mesh.visible, true);
  assert.equal(mesh.scale.x, 200);
  assert.equal(mesh.scale.y, 200);
  const vertices = mesh.geometry.attributes.position!;
  const point = new THREE.Vector3().fromBufferAttribute(vertices, 0).multiply(mesh.scale).add(mesh.position);
  assert.ok(Math.abs(point.z - (point.x / 10 + point.y / 20 + 0.2)) < 0.0001);
  const block = radiusCursorDefinition(rules, 'GUARD_AREA')!;
  assert.equal(radiusCursorOpacity(block, 0), 0.75);
  assert.equal(radiusCursorOpacity(block, 0.25), 1);
  assert.equal(radiusCursorOpacity(block, 0.75), 0.5);
  cursor.update(undefined, 50, { x: 500, y: 500 }, 1);
  assert.equal(mesh.visible, false);
});
