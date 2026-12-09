import * as THREE from 'three';
import type { RuleBlock } from '@gw/sim/rules.ts';
import { SIM_HZ } from '@gw/sim/templates.ts';

/** RadiusDecal.cpp uses the logic-frame sine phase and quantizes opacity to a byte. */
export function radiusDecalLook(block: RuleBlock | undefined, ownerColor: number, frame: number): { opacity: number; color: THREE.Color } {
  const low = block?.num('OpacityMin', 1) ?? 1;
  const high = block?.num('OpacityMax', 1) ?? 1;
  const period = Math.max(1, Math.ceil((block?.num('OpacityThrobTime', 1000) ?? 1000) * SIM_HZ / 1000));
  const percent = 0.5 * (Math.sin(2 * Math.PI * (frame % period) / period) + 1);
  const opacity = Math.trunc((low + percent * (high - low)) * 255) / 255;
  const rgb = /R:\s*(\d+)\s+G:\s*(\d+)\s+B:\s*(\d+)/i.exec(block?.get('Color') ?? '');
  const color = rgb && rgb.slice(1).some((n) => Number(n) !== 0)
    ? new THREE.Color(Number(rgb[1]) / 255, Number(rgb[2]) / 255, Number(rgb[3]) / 255)
    : new THREE.Color(ownerColor);
  return { opacity, color };
}
