import * as THREE from 'three';
import { isCameraPanKey, isTextEntry } from './keyboard.ts';

/**
 * RTS camera: looks down at a ground target from a fixed pitch. WASD, arrow keys or screen edge
 * to pan, wheel to zoom, middle-drag or
 * Alt+left-drag to rotate. Z is up.
 */
/** Camera distance that corresponds to the original TacticalView zoom of 1. */
const DEFAULT_DISTANCE = 420;

export class RtsCamera {
  readonly camera: THREE.PerspectiveCamera;
  readonly target = new THREE.Vector3();
  private yaw = Math.PI / 2;
  private readonly pitch = THREE.MathUtils.degToRad(55);
  /** Edge-scroll direction (0..7, 0 = right, clockwise) while the pointer pushes a screen edge. */
  edgeScroll: number | undefined;
  private distance = DEFAULT_DISTANCE;
  private readonly keys = new Set<string>();
  private mouse = { x: 0, y: 0, inside: false };
  private rotating = false;
  private shakeAmount = 0;
  private bounds = new THREE.Box2(new THREE.Vector2(0, 0), new THREE.Vector2(1000, 1000));
  private readonly element: HTMLElement;
  private readonly groundHeight: (x: number, y: number) => number;

  /** TacticalView-style zoom: 1 at the default distance, larger when zoomed out. */
  get zoom(): number {
    return this.distance / DEFAULT_DISTANCE;
  }

  constructor(element: HTMLElement, groundHeight: (x: number, y: number) => number) {
    this.element = element;
    this.groundHeight = groundHeight;
    this.camera = new THREE.PerspectiveCamera(40, 1, 10, 8000);
    this.camera.up.set(0, 0, 1);
    window.addEventListener('keydown', (e) => {
      if (!isTextEntry(e.target) && isCameraPanKey(e)) {
        e.preventDefault();
        this.keys.add(e.key.toLowerCase());
      }
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.key.toLowerCase()));
    window.addEventListener('blur', () => this.keys.clear());
    window.addEventListener('focusin', (e) => { if (isTextEntry(e.target)) this.keys.clear(); });
    element.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.distance = THREE.MathUtils.clamp(this.distance * Math.exp(e.deltaY * 0.001), 150, 1400);
    }, { passive: false });
    element.addEventListener('mousedown', (e) => {
      if (e.button === 1) {
        this.rotating = true;
        e.preventDefault();
      }
    });
    window.addEventListener('mouseup', () => {
      this.rotating = false;
    });
    window.addEventListener('mousemove', (e) => {
      if (this.rotating) {
        this.yaw -= e.movementX * 0.005;
      }
      const rect = element.getBoundingClientRect();
      this.mouse = { x: e.clientX - rect.left, y: e.clientY - rect.top, inside: true };
    });
    element.addEventListener('mouseleave', () => {
      this.mouse.inside = false;
    });
  }

  /** Adds screen shake (FXList ViewShake); decays over ~0.5 s. */
  shake(intensity: number): void {
    this.shakeAmount = Math.min(12, this.shakeAmount + intensity);
  }

  /** Camera yaw (radians, Z-up world) for the audio listener. */
  get heading(): number {
    return this.yaw;
  }

  setBounds(min: THREE.Vector2, max: THREE.Vector2): void {
    this.bounds = new THREE.Box2(min, max);
  }

  lookAt(x: number, y: number): void {
    this.target.set(x, y, this.groundHeight(x, y));
  }

  resize(width: number, height: number): void {
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  update(dt: number): void {
    const speed = this.distance * 1.4 * dt;
    let dx = 0;
    let dy = 0;
    if ((this.keys.has('arrowup') || this.keys.has('w'))) dy += 1;
    if ((this.keys.has('arrowdown') || this.keys.has('s'))) dy -= 1;
    if ((this.keys.has('arrowleft') || this.keys.has('a'))) dx -= 1;
    if ((this.keys.has('arrowright') || this.keys.has('d'))) dx += 1;
    this.edgeScroll = undefined;
    if (this.mouse.inside && document.pointerLockElement === null) {
      const edge = 8;
      const { clientWidth: w, clientHeight: h } = this.element;
      let ex = 0;
      let ey = 0;
      if (this.mouse.x < edge) ex -= 1;
      if (this.mouse.x > w - edge) ex += 1;
      if (this.mouse.y < edge) ey += 1;
      if (this.mouse.y > h - edge) ey -= 1;
      dx += ex;
      dy += ey;
      if (ex || ey) {
        // Screen direction (y down) → SCCScroll0..7: 0 = right, then clockwise.
        const angle = Math.atan2(-ey, ex);
        this.edgeScroll = (Math.round(angle / (Math.PI / 4)) + 8) % 8;
      }
    }

    // Screen-forward on the ground is the direction from camera to target.
    const forward = new THREE.Vector2(Math.cos(this.yaw), Math.sin(this.yaw));
    const right = new THREE.Vector2(forward.y, -forward.x);
    this.target.x += (forward.x * dy + right.x * dx) * speed;
    this.target.y += (forward.y * dy + right.y * dx) * speed;
    this.target.x = THREE.MathUtils.clamp(this.target.x, this.bounds.min.x, this.bounds.max.x);
    this.target.y = THREE.MathUtils.clamp(this.target.y, this.bounds.min.y, this.bounds.max.y);
    const ground = this.groundHeight(this.target.x, this.target.y);
    this.target.z += (ground - this.target.z) * Math.min(1, dt * 6);

    const horizontal = Math.cos(this.pitch) * this.distance;
    this.camera.position.set(
      this.target.x - Math.cos(this.yaw) * horizontal,
      this.target.y - Math.sin(this.yaw) * horizontal,
      this.target.z + Math.sin(this.pitch) * this.distance,
    );
    this.camera.lookAt(this.target);
    if (this.shakeAmount > 0.01) {
      const s = this.shakeAmount;
      this.camera.position.x += (Math.random() - 0.5) * s;
      this.camera.position.y += (Math.random() - 0.5) * s;
      this.camera.position.z += (Math.random() - 0.5) * s * 0.5;
      this.shakeAmount *= Math.exp(-dt * 8);
    }
  }
}
