import type { AudioSettingsInfo } from './data.ts';
import type { Vec3 } from './sound.ts';

/** AudioManager::update: microphone along the ground-to-camera vector, plus zoom volume. */
export function cameraAudioListener(ground: Vec3, camera: Vec3, settings: AudioSettingsInfo): Vec3 & { zoomVolume: number } {
  const dx = camera.x - ground.x, dy = camera.y - ground.y, dz = camera.z - ground.z;
  const fraction = camera.z <= settings.microphoneHeight || dz <= 0
    ? settings.microphoneMaxFraction
    : Math.min(settings.microphoneMaxFraction, settings.microphoneHeight / dz);
  const x = ground.x + dx * fraction, y = ground.y + dy * fraction, z = ground.z + dz * fraction;
  const distance = Math.hypot(camera.x - x, camera.y - y, camera.z - z);
  let zoomVolume = 1 - settings.zoomVolumeAmount;
  if (settings.zoomVolumeAmount > 0) {
    if (distance < settings.zoomMinDistance) zoomVolume = 1;
    else if (distance < settings.zoomMaxDistance) zoomVolume = 1 - (distance - settings.zoomMinDistance) / (settings.zoomMaxDistance - settings.zoomMinDistance) * settings.zoomVolumeAmount;
  }
  return { x, y, z, zoomVolume };
}
