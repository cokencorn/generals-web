import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WheelSuspension } from './aircraft-attitude.ts';

test('wheel suspension follows original asymmetric spring, extension limit and chassis lift', () => {
  const s = new WheelSuspension();
  s.update(-Math.PI / 6, 0, 12, 6, true, -2, 0);
  assert.equal(s.offsets.frontLeft, -2);
  assert.equal(s.offsets.frontRight, -2);
  assert.ok(Math.abs(s.offsets.rearLeft - 1.5) < 1e-10);
  assert.ok(Math.abs(s.lift - 24 / 13) < 1e-10);
  s.update(0, Math.PI / 6, 12, 8, true, -2, 0);
  assert.ok(Math.abs(s.offsets.frontLeft - 1) < 1e-10);
  assert.equal(s.offsets.frontRight, -2);
  assert.ok(Math.abs(s.offsets.rearLeft - 1.25) < 1e-10);
  assert.ok(Math.abs(s.offsets.rearRight + 0.75) < 1e-10);
});

test('airborne wheel suspension extends rear wheels and preserves front offsets', () => {
  const s = new WheelSuspension();
  s.update(0, 0, 12, 6, true, -2, 10);
  assert.deepEqual(s.offsets, { frontLeft: 0, frontRight: 0, rearLeft: -1, rearRight: -1 });
  s.update(0, 0, 12, 6, true, -2, 10);
  assert.equal(s.offsets.rearLeft, -1.5);
  s.update(0, 0, 12, 6, true, -2, 0);
  assert.equal(s.offsets.rearLeft, 0);
});
