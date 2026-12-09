/**
 * W3D shader + vertex material → three.js material mapping, and Generals house colouring.
 *
 * House colour (GameEngineDevice W3DAssetManager::Recolor_Mesh / getMeshColorMethods):
 *  - meshes whose name (after "CONTAINER.") starts with "HOUSECOLOR": vertex material
 *    ambient + diffuse are replaced by the team colour;
 *  - textures whose name starts with "ZHCA": texels with alpha < 255 get their hue replaced by
 *    the team hue and saturation scaled by the team saturation (DO_HUE_SHIFT), alpha forced opaque.
 *  - "ZHCD" (palette in top row) textures are not used by the shipped data.
 */
import * as THREE from 'three';
import type { W3DShader, W3DVertexMaterial } from './types.ts';
import { warnOnce } from './warn.ts';

export interface MaterialSpec {
  shader: W3DShader;
  vertexMaterial: W3DVertexMaterial | null;
  /** Texture for stage 0, or null when the shader disables texturing / no texture. */
  texture: THREE.Texture | null;
  vertexColors: boolean;
  vertexAlpha: boolean;
  twoSided: boolean;
  pass: number;
  /** Mesh name starts with HOUSECOLOR. */
  houseColorMesh: boolean;
}

/** Runtime metadata: Texture objects must never pass through userData JSON cloning. */
export interface W3DMaterialData {
  w3dSpec: MaterialSpec;
  w3dKey: string;
  /** True when setTeamColor has anything to recolour. */
  w3dHouseColor: boolean;
}

const materialData = new WeakMap<THREE.Material, W3DMaterialData>();

export function isHouseColorMaterial(material: THREE.Material): boolean {
  return materialData.get(material)?.w3dHouseColor ?? false;
}

const SRC_BLEND = [THREE.ZeroFactor, THREE.OneFactor, THREE.SrcAlphaFactor, THREE.OneMinusSrcAlphaFactor] as const;
const DST_BLEND = [
  THREE.ZeroFactor,
  THREE.OneFactor,
  THREE.SrcColorFactor,
  THREE.OneMinusSrcColorFactor,
  THREE.SrcAlphaFactor,
  THREE.OneMinusSrcAlphaFactor,
  THREE.SrcColorFactor,
] as const;
const DEPTH_FUNC = [
  THREE.NeverDepth,
  THREE.LessDepth,
  THREE.EqualDepth,
  THREE.LessEqualDepth,
  THREE.GreaterDepth,
  THREE.NotEqualDepth,
  THREE.GreaterEqualDepth,
  THREE.AlwaysDepth,
] as const;

const STAGE0_MAPPING_MASK = 0x00ff0000;
const MAPPING_ENVIRONMENT = 0x00010000;
const MAPPING_LINEAR_OFFSET = 0x00040000;
const MAPPING_GRID = 0x00070000;

/** WW3D sync time in ms, advanced by the renderer each frame (texture mapper animation). */
export const W3D_SYNC_TIME = { value: 0 };

/** `UPerSec=0.1 VPerSec=0 UScale=1 VScale=1` mapper argument text → numbers. */
function mapperArgs(text: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of (text ?? '').matchAll(/(\w+)\s*=\s*(true|false|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)/gi)) out[m[1]!.toLowerCase()] = /^true$/i.test(m[2]!) ? 1 : /^false$/i.test(m[2]!) ? 0 : Number(m[2]);
  return out;
}

export function isHouseColorTexture(texture: THREE.Texture | null): boolean {
  return texture !== null && texture.name.startsWith('zhca');
}

/** "AVLEOPARD.HOUSECOLOR02" / "HOUSECOLOR02" → true. */
export function isHouseColorMeshName(fullName: string): boolean {
  const dot = fullName.indexOf('.');
  const mesh = dot >= 0 ? fullName.slice(dot + 1) : fullName;
  return mesh.toUpperCase().startsWith('HOUSECOLOR');
}

function colorKey(c: readonly number[]): string {
  return c.map((v) => v.toFixed(3)).join(',');
}

export function materialKey(spec: MaterialSpec): string {
  const s = spec.shader;
  const vm = spec.vertexMaterial;
  return [
    s.depthCompare,
    s.depthMask,
    s.destBlend,
    s.priGradient,
    s.srcBlend,
    s.texturing,
    s.alphaTest,
    vm ? `${colorKey(vm.diffuse)}|${colorKey(vm.emissive)}|${vm.opacity.toFixed(3)}|${vm.attributes}|${vm.mapperArgs0}` : '-',
    spec.texture?.uuid ?? '-',
    spec.vertexColors ? (spec.vertexAlpha ? 'rgba' : 'rgb') : '',
    spec.twoSided ? '2s' : '',
    spec.pass,
    spec.houseColorMesh ? 'hc' : '',
  ].join('/');
}

const HUE_SHIFT_GLSL = /* glsl */ `
uniform vec3 w3dTeamHsv;
uniform float w3dTeamOn;
vec3 w3dRgbToHsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  float e = 1.0e-10;
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}
vec3 w3dHsvToRgb(vec3 c) {
  vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
  vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
  return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}
vec3 w3dToSrgb(vec3 c) {
  return mix(c * 12.92, pow(c, vec3(0.41666)) * 1.055 - 0.055, step(0.0031308, c));
}
vec3 w3dToLinear(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
}
`;

const HUE_SHIFT_MAP_FRAGMENT = /* glsl */ `
#ifdef USE_MAP
  vec4 sampledDiffuseColor = texture2D( map, vMapUv );
  if ( w3dTeamOn > 0.5 && sampledDiffuseColor.a < 0.998 ) {
    vec3 hsv = w3dRgbToHsv( w3dToSrgb( sampledDiffuseColor.rgb ) );
    hsv.x = w3dTeamHsv.x;
    hsv.y *= w3dTeamHsv.y;
    sampledDiffuseColor.rgb = w3dToLinear( w3dHsvToRgb( hsv ) );
  }
  sampledDiffuseColor.a = 1.0;
  diffuseColor *= sampledDiffuseColor;
#endif
`;

/** Converts a colour to engine-style HSV (h 0..1, s, v) of its sRGB components. */
function teamHsv(color: THREE.Color): THREE.Vector3 {
  const c = color.clone().convertLinearToSRGB();
  const max = Math.max(c.r, c.g, c.b);
  const min = Math.min(c.r, c.g, c.b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === c.r) {
      h = ((c.g - c.b) / d) % 6;
    } else if (max === c.g) {
      h = (c.b - c.r) / d + 2;
    } else {
      h = (c.r - c.g) / d + 4;
    }
    h /= 6;
    if (h < 0) {
      h += 1;
    }
  }
  return new THREE.Vector3(h, max > 0 ? d / max : 0, max);
}

function applyBlend(material: THREE.Material, shader: W3DShader): void {
  const src = shader.srcBlend;
  const dst = shader.destBlend;
  if (src === 1 && dst === 0) {
    material.transparent = false;
    material.blending = THREE.NormalBlending;
  } else if (src === 2 && dst === 5) {
    material.transparent = true;
    material.blending = THREE.NormalBlending;
  } else if (src === 2 && dst === 1) {
    material.transparent = true;
    material.blending = THREE.AdditiveBlending;
  } else {
    material.transparent = true;
    material.blending = THREE.CustomBlending;
    material.blendEquation = THREE.AddEquation;
    material.blendSrc = SRC_BLEND[src] ?? THREE.OneFactor;
    material.blendDst = DST_BLEND[dst] ?? THREE.ZeroFactor;
  }
  if (shader.alphaTest) {
    material.alphaTest = 0.5;
  }
  material.depthWrite = shader.depthMask !== 0;
  const func = DEPTH_FUNC[shader.depthCompare] ?? THREE.LessEqualDepth;
  if (func === THREE.AlwaysDepth) {
    material.depthTest = false;
  } else {
    material.depthFunc = func;
  }
}

function warnUnsupported(spec: MaterialSpec): void {
  const s = spec.shader;
  if (s.detailColorFunc || s.detailAlphaFunc || s.postDetailColorFunc || s.postDetailAlphaFunc) {
    warnOnce('detail-texture', 'detail texture stages (stage 1) not rendered');
  }
  if (s.priGradient === 2 || s.priGradient === 5) {
    warnOnce(`prigradient-${s.priGradient}`, `primary gradient mode ${s.priGradient} approximated as modulate`);
  }
  if (s.priGradient === 3 || s.priGradient === 4) {
    warnOnce('bumpenv', 'bump environment mapping not supported');
  }
  if (s.secGradient) {
    warnOnce('secgradient', 'specular (secondary gradient) not rendered');
  }
  const mapping = (spec.vertexMaterial?.attributes ?? 0) & STAGE0_MAPPING_MASK;
  if (mapping && mapping !== MAPPING_ENVIRONMENT && mapping !== MAPPING_LINEAR_OFFSET && mapping !== MAPPING_GRID) {
    warnOnce(`mapper-${mapping}`, `texture mapper 0x${(mapping >>> 16).toString(16)} (UV animation / environment) not animated`);
  }
}

/**
 * Creates a material for a spec. When `team` is given the house-colour variant is produced.
 */
export function createMaterial(spec: MaterialSpec, team: THREE.Color | null = null): THREE.Material {
  warnUnsupported(spec);
  const { shader, vertexMaterial: vm } = spec;
  const lit = shader.priGradient !== 0;
  const texture = shader.texturing ? spec.texture : null;
  const hueShift = isHouseColorTexture(texture);

  const diffuse = new THREE.Color(1, 1, 1);
  if (vm && !spec.vertexColors) {
    diffuse.setRGB(vm.diffuse[0], vm.diffuse[1], vm.diffuse[2], THREE.SRGBColorSpace);
  }
  if (spec.houseColorMesh && team) {
    diffuse.copy(team);
  }

  let material: THREE.MeshLambertMaterial | THREE.MeshBasicMaterial;
  if (lit) {
    const lambert = new THREE.MeshLambertMaterial({ color: diffuse, map: texture });
    if (vm && (vm.emissive[0] > 0 || vm.emissive[1] > 0 || vm.emissive[2] > 0)) {
      lambert.emissive.setRGB(vm.emissive[0], vm.emissive[1], vm.emissive[2], THREE.SRGBColorSpace);
      // D3D fixed function: (emissive + lighting) * texture → textured emissive.
      lambert.emissiveMap = texture;
    }
    material = lambert;
  } else {
    // PRIGRADIENT_DISABLE = decal: texel only.
    material = new THREE.MeshBasicMaterial({ color: texture ? 0xffffff : diffuse, map: texture });
  }
  material.vertexColors = spec.vertexColors && lit;
  material.opacity = vm ? Math.min(Math.max(vm.opacity, 0), 1) : 1;
  material.side = spec.twoSided ? THREE.DoubleSide : THREE.FrontSide;
  applyBlend(material, shader);
  if (spec.pass > 0) {
    material.polygonOffset = true;
    material.polygonOffsetFactor = -1;
    material.polygonOffsetUnits = -1;
  }

  const mapping = (vm?.attributes ?? 0) & STAGE0_MAPPING_MASK;
  const mapper = texture && (mapping === MAPPING_ENVIRONMENT || mapping === MAPPING_LINEAR_OFFSET || mapping === MAPPING_GRID) ? mapping : 0;
  const args = mapperArgs(vm?.mapperArgs0);
  // LinearOffsetTextureMapper uses negative rates in original D3D UV coordinates.
  // Convert back around the mapping because geometry has already flipped V. EnvironmentMapper: the
  // camera-space reflection vector × 0.5 + 0.5 (the canonical W3D sphere map).
  const offsetRate = new THREE.Vector2((args['upersec'] ?? 0) / -1000, (args['vpersec'] ?? 0) / -1000);
  const offsetScale = new THREE.Vector2(args['uscale'] ?? 1, args['vscale'] ?? 1);
  const offsetStart = new THREE.Vector2(args['uoffset'] ?? 0, args['voffset'] ?? 0);
  const mapperStartTime = W3D_SYNC_TIME.value;
  if ((hueShift && texture) || mapper) {
    const hsv = team ? teamHsv(team) : new THREE.Vector3();
    const on = team ? 1 : 0;
    material.onBeforeCompile = function (this: THREE.Material, program) {
      if (hueShift && texture) {
        program.uniforms['w3dTeamHsv'] = { value: hsv };
        program.uniforms['w3dTeamOn'] = { value: on };
        program.fragmentShader = HUE_SHIFT_GLSL + program.fragmentShader.replace('#include <map_fragment>', HUE_SHIFT_MAP_FRAGMENT);
      }
      // W3DTankDraw drives tread UVs itself: the mapper's automatic scroll is switched off.
      if (mapper === MAPPING_LINEAR_OFFSET && !this.userData['w3dNoUvScroll']) {
        program.uniforms['w3dTime'] = W3D_SYNC_TIME;
        program.uniforms['w3dUvRate'] = { value: offsetRate };
        program.uniforms['w3dUvScale'] = { value: offsetScale };
        program.uniforms['w3dUvStart'] = { value: offsetStart };
        program.uniforms['w3dMapperStartTime'] = { value: mapperStartTime };
        program.uniforms['w3dUvClamp'] = { value: Boolean(args['clampfix']) };
        program.vertexShader =
          'uniform float w3dTime;\nuniform float w3dMapperStartTime;\nuniform vec2 w3dUvRate;\nuniform vec2 w3dUvScale;\nuniform vec2 w3dUvStart;\nuniform bool w3dUvClamp;\n' +
          program.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\n#ifdef USE_MAP\n  vec2 w3dOffset = w3dUvStart + (w3dTime - w3dMapperStartTime) * w3dUvRate;\n  w3dOffset = w3dUvClamp ? clamp(w3dOffset, -w3dUvScale, w3dUvScale) : fract(w3dOffset);\n  vMapUv = vec2(vMapUv.x, 1.0 - vMapUv.y) * w3dUvScale + w3dOffset;\n  vMapUv.y = 1.0 - vMapUv.y;\n#endif');
      } else if (mapper === MAPPING_GRID) {
        // WW3D GridTextureMapper: integer milliseconds per frame, translation only.
        // Artists already sized the source UVs to one cell; do not scale them again.
        const width = 2 ** Math.max(0, Math.min(15, Math.trunc(args['log2width'] ?? 1)));
        const last = Math.max(1, Math.trunc(args['last'] || width * width));
        const offset = Math.trunc(args['offset'] ?? 0) % last;
        const fps = args['fps'] ?? 1;
        program.uniforms['w3dTime'] = W3D_SYNC_TIME;
        program.uniforms['w3dMapperStartTime'] = { value: Math.floor(mapperStartTime) };
        program.uniforms['w3dGrid'] = { value: new THREE.Vector4(width, last, fps < 0 ? last - 1 - offset : offset, Math.sign(fps)) };
        program.uniforms['w3dGridFrameMS'] = { value: fps ? Math.max(1, Math.floor(1000 / Math.abs(fps))) : 1 };
        program.vertexShader =
          'uniform float w3dTime;\nuniform float w3dMapperStartTime;\nuniform vec4 w3dGrid;\nuniform float w3dGridFrameMS;\n' +
          program.vertexShader.replace('#include <uv_vertex>', `#include <uv_vertex>
#ifdef USE_MAP
  float w3dFrame = mod(w3dGrid.z + floor((floor(w3dTime) - w3dMapperStartTime) / w3dGridFrameMS) * w3dGrid.w, w3dGrid.y);
  vec2 w3dCell = vec2(mod(w3dFrame, w3dGrid.x), mod(floor(w3dFrame / w3dGrid.x), w3dGrid.x)) / w3dGrid.x;
  vMapUv += vec2(w3dCell.x, -w3dCell.y);
#endif`);
      } else if (mapper === MAPPING_ENVIRONMENT) {
        program.vertexShader = program.vertexShader.replace(
          '#include <project_vertex>',
          '#include <project_vertex>\n#ifdef USE_MAP\n  vec3 w3dR = reflect(normalize(mvPosition.xyz), normalize(normalMatrix * normal));\n  vMapUv = w3dR.xy * vec2(0.5, -0.5) + 0.5;\n#endif',
        );
      }
    };
    material.customProgramCacheKey = function (this: THREE.Material) {
      return `w3d-${hueShift && texture ? 'zhca' : ''}-${this.userData['w3dNoUvScroll'] ? 0 : mapper}`;
    };
  }

  const data: W3DMaterialData = {
    w3dSpec: spec,
    w3dKey: materialKey(spec),
    w3dHouseColor: spec.houseColorMesh || hueShift,
  };
  materialData.set(material, data);
  material.name = vm?.name ?? '';
  return material;
}

/**
 * Material.clone() drops onBeforeCompile (three.js copies only userData), which would lose the
 * house-colour hue shift and texture mappers: clone W3D materials through this instead.
 */
export function cloneW3DMaterial<T extends THREE.Material>(m: T): T {
  const c = m.clone() as T;
  const data = materialData.get(m);
  if (data) materialData.set(c, data);
  c.onBeforeCompile = m.onBeforeCompile;
  c.customProgramCacheKey = m.customProgramCacheKey;
  return c;
}

const variants = new Map<string, THREE.Material>();

/** Shared team-colour variant of a material created by createMaterial (cached per colour). */
export function teamVariant(base: THREE.Material, team: THREE.Color): THREE.Material {
  const data = materialData.get(base);
  if (!data?.w3dHouseColor) {
    return base;
  }
  const key = `${data.w3dKey}#${team.getHexString()}`;
  let variant = variants.get(key);
  if (!variant) {
    variant = createMaterial(data.w3dSpec, team);
    variants.set(key, variant);
  }
  return variant;
}
