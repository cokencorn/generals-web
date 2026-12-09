import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RuleBlock } from '@gw/sim/rules.ts';
import { radiusDecalLook } from './radius-decal.ts';

test('radius decal pulse follows original logic-frame sine phase and byte opacity', () => {
  const block = new RuleBlock([['OpacityMin', '20%'], ['OpacityMax', '80%'], ['OpacityThrobTime', '4000']]);
  assert.equal(radiusDecalLook(block, 0xff0000, 0).opacity, 127 / 255);
  assert.equal(radiusDecalLook(block, 0xff0000, 30).opacity, 204 / 255);
  assert.equal(radiusDecalLook(block, 0xff0000, 90).opacity, 51 / 255);
  assert.deepEqual(radiusDecalLook(block, 0xff0000, 120), radiusDecalLook(block, 0xff0000, 0));
});

test('unspecified or zero decal tint uses the owning player color', () => {
  assert.equal(radiusDecalLook(undefined, 0x00ff00, 0).color.getHex(), 0x00ff00);
  assert.equal(radiusDecalLook(new RuleBlock([['Color', 'R:0 G:0 B:0']]), 0xff0000, 0).color.getHex(), 0xff0000);
  assert.equal(radiusDecalLook(new RuleBlock([['Color', 'R:0 G:0 B:255']]), 0xff0000, 0).color.getHex(), 0x0000ff);
});
