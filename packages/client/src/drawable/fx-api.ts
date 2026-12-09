import * as THREE from 'three';

/** The subset of the FX engine the renderer depends on (implemented by `fx/index.ts`). */
export interface FxContextLike {
  soundOnly?: boolean;
  owner?: number;
  position: THREE.Vector3;
  direction?: THREE.Vector3;
  target?: THREE.Vector3;
  object?: THREE.Object3D;
  radius?: number;
  groundHeight?: (x: number, y: number) => number;
}

export interface ParticleHandleLike {
  stop(): void;
  readonly alive: boolean;
  setPosition(p: THREE.Vector3): void;
}

export interface FxApi {
  playFxList(name: string | undefined, ctx: FxContextLike): void;
  createParticleSystem(name: string, attach: THREE.Object3D | THREE.Vector3, ctx?: Partial<FxContextLike>): ParticleHandleLike | undefined;
  update(dt: number, camera: THREE.Camera): void;
}

/** Used until the FX engine is available: effects are silently skipped. */
export const NULL_FX: FxApi = {
  playFxList: () => {},
  createParticleSystem: () => undefined,
  update: () => {},
};
