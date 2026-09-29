import * as THREE from 'three';

/**
 * Behind-building markers (GlobalData UseBehindBuildingMarker): units hidden behind structures
 * are drawn as a flat silhouette in their owner's colour, like RTS3DScene::
 * flushOccludedObjectsIntoStencil. Potential occludees write their player's colour index into
 * stencil bits 3-6, structures drawn afterwards set the stencil MSB wherever they pass the depth
 * test, and a full-screen quad per player colour fills the pixels that read (index << 3) | 0x80.
 */

/** Stencil reference of a potential occluder (only its MSB is written). */
export const OCCLUDER_REF = 0xff;
const OCCLUDED_BIT = 0x80;

/** A drawable root's stencil role this frame: 0 none, OCCLUDER_REF, or colourIndex << 3. */
export function setStencilRole(root: THREE.Object3D, ref: number): void {
  root.userData['stencilRef'] = ref;
}

/** Stencil reference of an occludee owned by a player slot (colour indices start at 1, 4 bits). */
export function occludeeRef(slot: number): number {
  return ((slot + 1) & 0xf) << 3;
}

/**
 * Per-object stencil state on shared materials: set just before each draw from the drawable's
 * role, and cleared right after so other users of the material never write stencil.
 */
function stencilBefore(this: THREE.Object3D, _r: THREE.WebGLRenderer, _s: THREE.Scene, _c: THREE.Camera, _g: THREE.BufferGeometry, material: THREE.Material): void {
  const root = this.userData['stencilRoot'] as THREE.Object3D | undefined;
  const ref = (root?.userData['stencilRef'] as number | undefined) ?? 0;
  if (ref === 0 || material.transparent) {
    return;
  }
  material.stencilWrite = true;
  material.stencilFunc = THREE.AlwaysStencilFunc;
  material.stencilFuncMask = 0xff;
  material.stencilRef = ref;
  material.stencilWriteMask = ref === OCCLUDER_REF ? OCCLUDED_BIT : 0xff;
  material.stencilFail = THREE.KeepStencilOp;
  material.stencilZFail = THREE.KeepStencilOp;
  material.stencilZPass = THREE.ReplaceStencilOp;
}

function stencilAfter(this: THREE.Object3D, _r: THREE.WebGLRenderer, _s: THREE.Scene, _c: THREE.Camera, _g: THREE.BufferGeometry, material: THREE.Material): void {
  if (material.stencilWrite) material.stencilWrite = false;
}

/**
 * Hooks every mesh of a drawable into the stencil scheme. Opaque structure meshes draw after
 * everything else opaque (renderOrder 1), so the units they hide are already in the stencil.
 */
export function installStencilHooks(root: THREE.Object3D, structure: boolean): void {
  root.traverse((c) => {
    const mesh = c as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.userData['stencilRoot'] = root;
    mesh.onBeforeRender = stencilBefore;
    mesh.onAfterRender = stencilAfter;
    const material = mesh.material;
    const transparent = Array.isArray(material) ? material.some((m) => m.transparent) : material.transparent;
    if (structure && !transparent && mesh.renderOrder === 0) mesh.renderOrder = 1;
  });
}

/**
 * RTS3DScene::updatePlayerColorPasses + renderStenciledPlayerColor: one full-screen quad per
 * player colour (value scaled by OccludedLuminanceScale), opaque, no depth, drawn only where the
 * stencil holds that player's index with the occluded bit.
 */
export class OccludedColorPass {
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quads = new Map<number, THREE.Mesh>();
  private any = false;

  constructor(colors: ReadonlyMap<number, THREE.Color>, luminanceScale: number) {
    const geometry = new THREE.PlaneGeometry(2, 2);
    const srgb = { r: 0, g: 0, b: 0 };
    for (const [slot, color] of colors) {
      color.getRGB(srgb, THREE.SRGBColorSpace);
      // RGB_To_HSV, V *= scale, HSV_To_RGB: scaling V scales every channel.
      const shade = new THREE.Color().setRGB(srgb.r * luminanceScale, srgb.g * luminanceScale, srgb.b * luminanceScale, THREE.SRGBColorSpace);
      const material = new THREE.MeshBasicMaterial({
        color: shade,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
        stencilWrite: true,
        stencilFunc: THREE.EqualStencilFunc,
        stencilRef: occludeeRef(slot) | OCCLUDED_BIT,
        stencilFuncMask: 0xff,
        stencilWriteMask: 0,
      });
      const quad = new THREE.Mesh(geometry, material);
      quad.position.z = -0.5;
      quad.frustumCulled = false;
      quad.visible = false;
      this.quads.set(slot, quad);
      this.scene.add(quad);
    }
  }

  /** Starts a frame: no player has occludees yet. */
  reset(): void {
    if (!this.any) return;
    this.any = false;
    for (const q of this.quads.values()) q.visible = false;
  }

  /** A player has a potentially occluded object on screen this frame. */
  mark(slot: number): void {
    const quad = this.quads.get(slot);
    if (quad && !quad.visible) {
      quad.visible = true;
      this.any = true;
    }
  }

  /** Paints the occluded pixels over the frame just rendered (its stencil must still be intact). */
  render(renderer: THREE.WebGLRenderer): void {
    if (!this.any) return;
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(this.scene, this.camera);
    renderer.autoClear = autoClear;
  }
}
