import type { Object3D } from 'three';

/** Effects are batched outside their model's scene subtree, so inherit its explicit fog/stealth gate. */
export function effectVisibilityOwner(attachment: Object3D | null): Object3D | null {
  for (let node = attachment; node; node = node.parent) {
    if (typeof node.userData['effectsVisible'] === 'boolean') return node;
  }
  return attachment;
}

export function effectsVisible(owner: Object3D | null): boolean {
  for (let node = owner; node; node = node.parent) {
    if (node.userData['effectsVisible'] === false) return false;
  }
  return true;
}
