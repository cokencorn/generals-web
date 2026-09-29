import * as THREE from 'three';
import { CELL, HEIGHT_SCALE, type BlendedTile, type GameMap } from '@gw/sim/map.ts';

const NO_TILE = 0xffff;
const TILE_PX = 64;

/**
 * Corner alpha mask (bit k = corner k fully blended) for a blend tile, as computed by
 * WorldHeightMap::getAlphaUVData. Corners: 0=(x,y) 1=(x+1,y) 2=(x+1,y+1) 3=(x,y+1).
 */
function cornerMask(tile: BlendedTile): number {
  if (tile.customBlendEdgeClass >= 0) {
    return 0;
  }
  const inverted = (tile.inverted & 1) !== 0;
  let mask = 0;
  if (tile.horiz) {
    mask |= inverted ? 0b1001 : 0b0110;
  }
  if (tile.vert) {
    mask |= inverted ? 0b0011 : 0b1100;
  }
  if (tile.rightDiagonal) {
    mask |= inverted ? (tile.longDiagonal ? 0b0111 : 0b0010) : tile.longDiagonal ? 0b1110 : 0b0100;
  }
  if (tile.leftDiagonal) {
    mask |= inverted ? (tile.longDiagonal ? 0b1011 : 0b0001) : tile.longDiagonal ? 0b1101 : 0b1000;
  }
  return mask;
}

/** Packs per-cell tile data: R=base tile, G=blend tile, B=extra blend tile, A=corner masks (blend | extra<<4). */
function buildCellTexture(map: GameMap): THREE.DataTexture {
  const data = new Uint16Array(map.width * map.height * 4);
  for (let i = 0; i < map.width * map.height; i++) {
    const blend = map.blendedTiles[map.blends[i]!];
    const extra = map.extraBlends[i] ? map.blendedTiles[map.extraBlends[i]!] : undefined;
    const blendMask = map.blends[i] && blend ? cornerMask(blend) : 0;
    const extraMask = extra ? cornerMask(extra) : 0;
    data[i * 4] = map.tiles[i]! & 0xffff;
    data[i * 4 + 1] = blendMask && blend ? blend.blendNdx : NO_TILE;
    data[i * 4 + 2] = extraMask && extra ? extra.blendNdx : NO_TILE;
    data[i * 4 + 3] = blendMask | (extraMask << 4);
  }
  const tex = new THREE.DataTexture(data, map.width, map.height, THREE.RGBAIntegerFormat, THREE.UnsignedShortType);
  tex.internalFormat = 'RGBA16UI';
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}

function buildTileArray(tiles: Uint8Array, count: number): THREE.DataArrayTexture {
  const tex = new THREE.DataArrayTexture(tiles, TILE_PX, TILE_PX, count);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

function buildGeometry(map: GameMap): THREE.BufferGeometry {
  const { width: w, height: h, border } = map;
  const positions = new Float32Array(w * h * 3);
  const normals = new Float32Array(w * h * 3);
  const height = (i: number, j: number): number =>
    map.heights[Math.min(Math.max(j, 0), h - 1) * w + Math.min(Math.max(i, 0), w - 1)]! * HEIGHT_SCALE;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const k = (j * w + i) * 3;
      positions[k] = (i - border) * CELL;
      positions[k + 1] = (j - border) * CELL;
      positions[k + 2] = height(i, j);
      const nx = height(i - 1, j) - height(i + 1, j);
      const ny = height(i, j - 1) - height(i, j + 1);
      const nz = 2 * CELL;
      const len = Math.hypot(nx, ny, nz);
      normals[k] = nx / len;
      normals[k + 1] = ny / len;
      normals[k + 2] = nz / len;
    }
  }
  const index = new Uint32Array((w - 1) * (h - 1) * 6);
  let p = 0;
  for (let j = 0; j < h - 1; j++) {
    for (let i = 0; i < w - 1; i++) {
      const a = j * w + i;
      const b = a + 1;
      const c = a + w + 1;
      const d = a + w;
      // Split along the shorter diagonal so ridges follow the height field.
      if (Math.abs(map.heights[a]! - map.heights[c]!) <= Math.abs(map.heights[b]! - map.heights[d]!)) {
        index.set([a, b, c, a, c, d], p);
      } else {
        index.set([a, b, d, b, c, d], p);
      }
      p += 6;
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  geometry.computeBoundingSphere();
  geometry.computeBoundingBox();
  return geometry;
}

const vertexShader = /* glsl */ `
  #include <common>
  #include <shadowmap_pars_vertex>
  out vec3 vWorld;
  out vec3 vNormal;
  void main() {
    vWorld = position;
    vNormal = normal;
    vec3 transformedNormal = normalMatrix * normal;
    vec4 worldPosition = modelMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * viewMatrix * worldPosition;
    #include <shadowmap_vertex>
  }
`;

const fragmentShader = /* glsl */ `
  precision highp float;
  precision highp int;
  precision highp usampler2D;
  precision highp sampler2DArray;

  #include <common>
  #include <packing>
  #include <lights_pars_begin>
  #include <shadowmap_pars_fragment>
  #include <shadowmask_pars_fragment>

  uniform sampler2DArray tiles;
  uniform usampler2D cells;
  uniform float border;
  uniform vec3 ambient;
  uniform vec3 diffuse;
  uniform vec3 lightDir;
  uniform vec2 playable;
  uniform sampler2D shroud;
  uniform vec2 gridSize;
  uniform sampler2D cloudMap;
  uniform sampler2D noiseMap;
  uniform vec2 cloudOffset;

  in vec3 vWorld;
  in vec3 vNormal;
  layout(location = 0) out highp vec4 fragColor;

  vec4 sampleTile(uint ndx, vec2 f, vec2 gx, vec2 gy) {
    vec2 quadrant = vec2(float(ndx & 1u), (ndx & 2u) != 0u ? 1.0 : 0.0);
    return textureGrad(tiles, vec3((quadrant + f) * 0.5, float(ndx >> 2u)), gx, gy);
  }

  float cornerAlpha(uint mask, vec2 f) {
    float a0 = float(mask & 1u);
    float a1 = float((mask >> 1u) & 1u);
    float a2 = float((mask >> 2u) & 1u);
    float a3 = float((mask >> 3u) & 1u);
    return mix(mix(a0, a1, f.x), mix(a3, a2, f.x), f.y);
  }

  void main() {
    vec2 g = vWorld.xy / ${CELL.toFixed(1)} + border;
    ivec2 cell = ivec2(floor(g));
    vec2 f = fract(g);
    vec2 gx = dFdx(g) * 0.5;
    vec2 gy = dFdy(g) * 0.5;
    uvec4 d = texelFetch(cells, cell, 0);

    vec4 color = sampleTile(d.r, f, gx, gy);
    if (d.g != 65535u) {
      color = mix(color, sampleTile(d.g, f, gx, gy), cornerAlpha(d.a & 15u, f));
    }
    if (d.b != 65535u) {
      color = mix(color, sampleTile(d.b, f, gx, gy), cornerAlpha((d.a >> 4u) & 15u, f));
    }

    vec3 n = normalize(vNormal);
    float mask = getShadowMask();
    vec3 lit = ambient * mix(0.62, 1.0, mask) + diffuse * max(dot(n, -lightDir), 0.0) * mask;
    // Darken outside the playable area like the original's border shroud.
    vec2 inside = step(vec2(0.0), vWorld.xy) * step(vWorld.xy, playable);
    float playableMask = mix(0.45, 1.0, inside.x * inside.y);
    float fog = texture(shroud, g / gridSize).r;
    // TerrainShader2Stage NOISE12: the sliding cloud map and the static light (noise) map are
    // multiplied over the lit terrain, both in world space, one repeat per 63/2 tiles.
    vec2 st = vWorld.xy * ${(1 / (63 * 10 / 2)).toFixed(8)};
    vec3 clouds = texture(cloudMap, st + cloudOffset).rgb * texture(noiseMap, st).rgb;
    fragColor = linearToOutputTexel(vec4(color.rgb * lit * clouds * playableMask * fog, 1.0));
  }
`;

/** 1×1 white texture: "everything visible" until fog of war is attached. */
const WHITE = new THREE.DataTexture(new Uint8Array([255]), 1, 1, THREE.RedFormat);
WHITE.needsUpdate = true;
const WHITE_RGBA = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
WHITE_RGBA.needsUpdate = true;

/**
 * The terrain's shared shading inputs (fog of war, cloud and light maps). Other ground layers
 * (roads) put these very uniform objects in their own materials, so they darken and scroll
 * exactly with the terrain without any per-frame work of their own.
 */
export interface TerrainShading {
  shroud: THREE.IUniform<THREE.Texture>;
  cloudMap: THREE.IUniform<THREE.Texture>;
  noiseMap: THREE.IUniform<THREE.Texture>;
  cloudOffset: THREE.IUniform<THREE.Vector2>;
}

export interface Terrain {
  mesh: THREE.Mesh;
  /** Uniforms shared with layers drawn on the ground (see TerrainShading). */
  shading: TerrainShading;
  /** Attaches the fog-of-war brightness texture (one texel per height-map cell). */
  setShroud(texture: THREE.Texture): void;
  /** Intersects a ray with the height field; returns the world hit point or null. */
  raycast(ray: THREE.Ray): THREE.Vector3 | null;
  /** TSCloudMed (sliding cloud shadows) and TSNoiseUrb (light map) textures. */
  setCloudMaps(cloud: THREE.Texture, noise: THREE.Texture): void;
  /** Slides the cloud map (-0.02, -0.03 texture units per second, wrapping). */
  update(dt: number): void;
}

/** Builds the terrain mesh for a baked map and its tile texture array (`tiles.bin`). */
export function createTerrain(map: GameMap, tiles: Uint8Array): Terrain {
  const light = map.lighting.terrain[0]!;
  const material = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader,
    fragmentShader,
    lights: true,
    uniforms: {
      ...THREE.UniformsUtils.clone(THREE.UniformsLib.lights),
      tiles: { value: buildTileArray(tiles, map.numTiles) },
      cells: { value: buildCellTexture(map) },
      border: { value: map.border },
      ambient: { value: new THREE.Vector3(...light.ambient) },
      diffuse: { value: new THREE.Vector3(...light.diffuse) },
      lightDir: { value: new THREE.Vector3(...light.direction).normalize() },
      playable: { value: new THREE.Vector2(map.playableWidth, map.playableHeight) },
      shroud: { value: WHITE },
      gridSize: { value: new THREE.Vector2(map.width, map.height) },
      cloudMap: { value: WHITE_RGBA },
      noiseMap: { value: WHITE_RGBA },
      cloudOffset: { value: new THREE.Vector2() },
    },
  });
  const mesh = new THREE.Mesh(buildGeometry(map), material);
  mesh.name = 'terrain';
  mesh.receiveShadow = true;

  const heightAt = (x: number, y: number): number => {
    const fx = Math.min(Math.max(x / CELL + map.border, 0), map.width - 1.001);
    const fy = Math.min(Math.max(y / CELL + map.border, 0), map.height - 1.001);
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    const hgt = (i: number, j: number): number => map.heights[j * map.width + i]! * HEIGHT_SCALE;
    const top = hgt(ix, iy) + (hgt(ix + 1, iy) - hgt(ix, iy)) * tx;
    const bottom = hgt(ix, iy + 1) + (hgt(ix + 1, iy + 1) - hgt(ix, iy + 1)) * tx;
    return top + (bottom - top) * ty;
  };

  const raycast = (ray: THREE.Ray): THREE.Vector3 | null => {
    const step = CELL / 2;
    const p = ray.origin.clone();
    let prev = p.clone();
    for (let t = 0; t < 20000; t += step) {
      p.copy(ray.origin).addScaledVector(ray.direction, t);
      if (p.z <= heightAt(p.x, p.y)) {
        // Refine between prev and p.
        let lo = prev.clone();
        let hi = p.clone();
        for (let k = 0; k < 12; k++) {
          const mid = lo.clone().add(hi).multiplyScalar(0.5);
          if (mid.z <= heightAt(mid.x, mid.y)) {
            hi = mid;
          } else {
            lo = mid;
          }
        }
        return hi;
      }
      prev = p.clone();
    }
    return null;
  };

  const setShroud = (texture: THREE.Texture): void => {
    material.uniforms['shroud']!.value = texture;
  };

  const setCloudMaps = (cloud: THREE.Texture, noise: THREE.Texture): void => {
    for (const t of [cloud, noise]) {
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.needsUpdate = true;
    }
    material.uniforms['cloudMap']!.value = cloud;
    material.uniforms['noiseMap']!.value = noise;
  };

  const update = (dt: number): void => {
    const o = material.uniforms['cloudOffset']!.value as THREE.Vector2;
    // Kept within (-1, 1) like the engine's offsets.
    o.x = (o.x - 0.02 * dt) % 1;
    o.y = (o.y - 0.03 * dt) % 1;
  };

  const u = material.uniforms;
  const shading: TerrainShading = {
    shroud: u['shroud'] as THREE.IUniform<THREE.Texture>,
    cloudMap: u['cloudMap'] as THREE.IUniform<THREE.Texture>,
    noiseMap: u['noiseMap'] as THREE.IUniform<THREE.Texture>,
    cloudOffset: u['cloudOffset'] as THREE.IUniform<THREE.Vector2>,
  };

  return { mesh, shading, raycast, setShroud, setCloudMaps, update };
}
