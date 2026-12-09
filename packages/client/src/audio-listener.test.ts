import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Rules } from '@gw/sim/rules.ts';
import { AudioData, ST } from './audio/data.ts';
import { PlayingSound } from './audio/sound.ts';
import { cameraAudioListener } from './audio/listener.ts';
import { gameData } from '../../../tools/test/game-data.ts';

const rules = new Rules(JSON.parse(readFileSync(gameData('build/mvp-rules.json'), 'utf8')));
const settings = new AudioData(rules).settings;

test('audio listener moves toward the camera and limits height on close zoom', () => {
  assert.equal(settings.microphoneHeight, 50);
  assert.equal(settings.microphoneMaxFraction, 0.333);
  assert.deepEqual(cameraAudioListener({ x: 0, y: 0, z: 0 }, { x: 0, y: -300, z: 400 }, settings), { x: 0, y: -37.5, z: 50, zoomVolume: 0.8 });
  const close = cameraAudioListener({ x: 0, y: 0, z: 0 }, { x: 0, y: -60, z: 80 }, settings);
  assert.ok(Math.abs(close.y + 19.98) < 1e-10);
  assert.ok(Math.abs(close.z - 26.64) < 1e-10);
  assert.equal(close.zoomVolume, 1);
  const elevated = cameraAudioListener({ x: 0, y: 0, z: 100 }, { x: 0, y: -300, z: 500 }, settings);
  assert.equal(elevated.z, 150, 'microphone stays above elevated terrain');
});

test('3D zoom volume interpolates between original distance thresholds', () => {
  const volume = (height: number) => cameraAudioListener({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: height }, settings).zoomVolume;
  assert.equal(volume(180), 1);
  assert.equal(volume(327.5), 0.9);
  assert.equal(volume(475), 0.8);
  assert.equal(volume(1000), 0.8);
});

// Exercise the playback gain path without creating an audio device or scheduling sound files.
test('playback gain uses microphone coordinates once and respects zoom and range', () => {
  const info = { ...new AudioData(rules).sound('HumveeEnter')!, minRange: 100, maxRange: 800 };
  const listener = { x: 0, y: 0, z: 50, yaw: 0, zoomVolume: 0.8 };
  const position = { x: 200, y: 0, z: 50 };
  const sound = Object.create(PlayingSound.prototype) as PlayingSound;
  Object.assign(sound, { info, baseVolume: 1, positional: true, position, host: { settings, listener } });
  const gain = () => (sound as unknown as { targetGain(): number }).targetGain();
  assert.ok(Math.abs(gain() - 0.32) < 1e-10, '0.8 category × 0.8 zoom × 100/200; no second height offset');
  listener.zoomVolume = 1;
  assert.equal(gain(), 0.4);
  position.x = 800;
  assert.equal(gain(), 0, 'MaxRange is exclusive');
  info.type |= ST.GLOBAL;
  assert.equal(gain(), 0.8, 'global sound uses global range rather than event range');
  Object.assign(sound, { positional: false });
  assert.ok(Math.abs(gain() - 0.72) < 1e-10, 'original options relative adjustment lowers 2D volume by10%');
});
