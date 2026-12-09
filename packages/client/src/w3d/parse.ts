/**
 * W3D chunk parser (little-endian). Mirrors WW3D2 meshmdlio.cpp / htree.cpp / hlod.cpp /
 * hrawanim.cpp / hcanim.cpp / motchan.cpp. Unknown chunks are skipped by size.
 */
import {
  AnimChannel,
  type Quat,
  type RGB,
  type Vec3,
  type W3DAnimation,
  type W3DBox,
  type W3DFile,
  type W3DHierarchy,
  type W3DHLod,
  type W3DMaterialPass,
  type W3DMesh,
  type W3DMotionChannel,
  type W3DPivot,
  type W3DShader,
  type W3DSubObject,
  type W3DTextureDef,
  type W3DTextureStage,
  type W3DVertexMaterial,
  type W3DVisibilityChannel,
} from './types.ts';
import { warnOnce } from './warn.ts';

const C = {
  MESH: 0x000,
  VERTICES: 0x002,
  VERTEX_NORMALS: 0x003,
  MESH_USER_TEXT: 0x00c,
  VERTEX_INFLUENCES: 0x00e,
  MESH_HEADER3: 0x01f,
  TRIANGLES: 0x020,
  VERTEX_SHADE_INDICES: 0x022,
  PRELIT_UNLIT: 0x023,
  PRELIT_VERTEX: 0x024,
  PRELIT_LIGHTMAP_MULTI_PASS: 0x025,
  PRELIT_LIGHTMAP_MULTI_TEXTURE: 0x026,
  MATERIAL_INFO: 0x028,
  SHADERS: 0x029,
  VERTEX_MATERIALS: 0x02a,
  VERTEX_MATERIAL: 0x02b,
  VERTEX_MATERIAL_NAME: 0x02c,
  VERTEX_MATERIAL_INFO: 0x02d,
  VERTEX_MAPPER_ARGS0: 0x02e,
  VERTEX_MAPPER_ARGS1: 0x02f,
  TEXTURES: 0x030,
  TEXTURE: 0x031,
  TEXTURE_NAME: 0x032,
  TEXTURE_INFO: 0x033,
  MATERIAL_PASS: 0x038,
  VERTEX_MATERIAL_IDS: 0x039,
  SHADER_IDS: 0x03a,
  DCG: 0x03b,
  DIG: 0x03c,
  SCG: 0x03e,
  TEXTURE_STAGE: 0x048,
  TEXTURE_IDS: 0x049,
  STAGE_TEXCOORDS: 0x04a,
  PER_FACE_TEXCOORD_IDS: 0x04b,
  DEFORM: 0x058,
  PS2_SHADERS: 0x080,
  AABTREE: 0x090,
  HIERARCHY: 0x100,
  HIERARCHY_HEADER: 0x101,
  PIVOTS: 0x102,
  PIVOT_FIXUPS: 0x103,
  ANIMATION: 0x200,
  ANIMATION_HEADER: 0x201,
  ANIMATION_CHANNEL: 0x202,
  BIT_CHANNEL: 0x203,
  COMPRESSED_ANIMATION: 0x280,
  COMPRESSED_ANIMATION_HEADER: 0x281,
  COMPRESSED_ANIMATION_CHANNEL: 0x282,
  COMPRESSED_BIT_CHANNEL: 0x283,
  HLOD: 0x700,
  HLOD_HEADER: 0x701,
  HLOD_LOD_ARRAY: 0x702,
  HLOD_SUB_OBJECT_ARRAY_HEADER: 0x703,
  HLOD_SUB_OBJECT: 0x704,
  HLOD_AGGREGATE_ARRAY: 0x705,
  HLOD_PROXY_ARRAY: 0x706,
  BOX: 0x740,
} as const;

const W3D_NAME_LEN = 16;
const TIMECODED_BINARY_FLAG = 0x80000000;

/** Mesh attribute flags used outside the parser. */
export const MeshFlag = {
  COLLISION_BOX: 0x00000001,
  HIDDEN: 0x00001000,
  TWO_SIDED: 0x00002000,
  CAST_SHADOW: 0x00008000,
  GEOMETRY_TYPE_MASK: 0x00ff0000,
  GEOMETRY_TYPE_CAMERA_ALIGNED: 0x00010000,
  GEOMETRY_TYPE_SKIN: 0x00020000,
  GEOMETRY_TYPE_CAMERA_ORIENTED: 0x00060000,
  PRELIT_MASK: 0x0f000000,
  PRELIT_UNLIT: 0x01000000,
  PRELIT_VERTEX: 0x02000000,
  PRELIT_LIGHTMAP_MULTI_PASS: 0x04000000,
} as const;

interface Chunk {
  id: number;
  /** Offset of the chunk payload. */
  start: number;
  /** End of the chunk payload (exclusive). */
  end: number;
  size: number;
}

class Reader {
  readonly dv: DataView;
  readonly bytes: Uint8Array;

  constructor(buffer: ArrayBuffer) {
    this.dv = new DataView(buffer);
    this.bytes = new Uint8Array(buffer);
  }

  u8(o: number): number {
    return this.dv.getUint8(o);
  }
  u16(o: number): number {
    return this.dv.getUint16(o, true);
  }
  u32(o: number): number {
    return this.dv.getUint32(o, true);
  }
  i32(o: number): number {
    return this.dv.getInt32(o, true);
  }
  f32(o: number): number {
    return this.dv.getFloat32(o, true);
  }
  vec3(o: number): Vec3 {
    return [this.f32(o), this.f32(o + 4), this.f32(o + 8)];
  }
  quat(o: number): Quat {
    return [this.f32(o), this.f32(o + 4), this.f32(o + 8), this.f32(o + 12)];
  }
  /** RGB bytes → 0..1 */
  rgb(o: number): RGB {
    return [this.u8(o) / 255, this.u8(o + 1) / 255, this.u8(o + 2) / 255];
  }
  /** Null-terminated latin1 string of at most `max` bytes. */
  str(o: number, max: number): string {
    let s = '';
    const end = Math.min(o + max, this.bytes.length);
    for (let i = o; i < end; i++) {
      const c = this.bytes[i]!;
      if (c === 0) {
        break;
      }
      s += String.fromCharCode(c);
    }
    return s;
  }
  f32Array(o: number, count: number): Float32Array {
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = this.f32(o + i * 4);
    }
    return out;
  }
  u32Array(o: number, count: number): Uint32Array {
    const out = new Uint32Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = this.u32(o + i * 4);
    }
    return out;
  }

  /** Iterates the chunks between start and end. Stops on a truncated/garbage chunk. */
  *chunks(start: number, end: number): Generator<Chunk> {
    let o = start;
    while (o + 8 <= end) {
      const id = this.u32(o);
      const size = this.u32(o + 4) & 0x7fffffff;
      const payload = o + 8;
      if (payload + size > end) {
        warnOnce('truncated-chunk', `truncated chunk 0x${id.toString(16)} ignored`);
        return;
      }
      yield { id, start: payload, end: payload + size, size };
      o = payload + size;
    }
  }
}

/** Parses a complete .w3d file into plain data. */
export function parseW3D(buffer: ArrayBuffer): W3DFile {
  const r = new Reader(buffer);
  const file: W3DFile = { meshes: [], hierarchies: [], hlods: [], boxes: [], animations: [] };
  for (const c of r.chunks(0, r.bytes.length)) {
    switch (c.id) {
      case C.MESH: {
        const mesh = readMesh(r, c);
        if (mesh) {
          file.meshes.push(mesh);
        }
        break;
      }
      case C.HIERARCHY:
        file.hierarchies.push(readHierarchy(r, c));
        break;
      case C.HLOD:
        file.hlods.push(readHLod(r, c));
        break;
      case C.BOX:
        file.boxes.push(readBox(r, c));
        break;
      case C.ANIMATION: {
        const anim = readRawAnimation(r, c);
        if (anim) {
          file.animations.push(anim);
        }
        break;
      }
      case C.COMPRESSED_ANIMATION: {
        const anim = readCompressedAnimation(r, c);
        if (anim) {
          file.animations.push(anim);
        }
        break;
      }
      default:
        warnOnce(`top-${c.id}`, `unsupported top-level chunk 0x${c.id.toString(16)} skipped`);
    }
  }
  return file;
}

// ---------------------------------------------------------------------------------------------
// Meshes
// ---------------------------------------------------------------------------------------------

function readMesh(r: Reader, mc: Chunk): W3DMesh | null {
  let mesh: W3DMesh | null = null;
  const prelit = new Map<number, Chunk>();

  for (const c of r.chunks(mc.start, mc.end)) {
    if (c.id === C.MESH_HEADER3) {
      mesh = readMeshHeader(r, c);
      continue;
    }
    if (!mesh) {
      continue;
    }
    if (c.id === C.PRELIT_UNLIT || c.id === C.PRELIT_VERTEX || c.id === C.PRELIT_LIGHTMAP_MULTI_PASS || c.id === C.PRELIT_LIGHTMAP_MULTI_TEXTURE) {
      prelit.set(c.id, c);
      continue;
    }
    readMeshChunk(r, c, mesh);
  }

  if (mesh && prelit.size > 0) {
    // Engine default prelit mode is LIGHTMAP_MULTI_PASS; fall back like MeshModelClass::Load_W3D.
    const order = [C.PRELIT_LIGHTMAP_MULTI_PASS, C.PRELIT_VERTEX, C.PRELIT_UNLIT, C.PRELIT_LIGHTMAP_MULTI_TEXTURE];
    const chosen = order.map((id) => prelit.get(id)).find((c) => c !== undefined);
    if (chosen) {
      for (const c of r.chunks(chosen.start, chosen.end)) {
        readMeshChunk(r, c, mesh);
      }
    }
  }
  return mesh;
}

function readMeshHeader(r: Reader, c: Chunk): W3DMesh {
  const o = c.start;
  const meshName = r.str(o + 8, W3D_NAME_LEN);
  const containerName = r.str(o + 24, W3D_NAME_LEN);
  return {
    meshName,
    containerName,
    fullName: containerName ? `${containerName}.${meshName}` : meshName,
    attributes: r.u32(o + 4),
    triangleCount: r.u32(o + 40),
    vertexCount: r.u32(o + 44),
    sortLevel: r.i32(o + 56),
    vertices: new Float32Array(0),
    normals: null,
    triangles: new Uint32Array(0),
    influences: null,
    shaders: [],
    vertexMaterials: [],
    textures: [],
    passes: [],
  };
}

function readMeshChunk(r: Reader, c: Chunk, mesh: W3DMesh): void {
  switch (c.id) {
    case C.VERTICES:
      mesh.vertices = r.f32Array(c.start, Math.floor(c.size / 4));
      break;
    case C.VERTEX_NORMALS:
      mesh.normals = r.f32Array(c.start, Math.floor(c.size / 4));
      break;
    case C.TRIANGLES: {
      const count = Math.floor(c.size / 32);
      const tris = new Uint32Array(count * 3);
      for (let i = 0; i < count; i++) {
        const o = c.start + i * 32;
        tris[i * 3] = r.u32(o);
        tris[i * 3 + 1] = r.u32(o + 4);
        tris[i * 3 + 2] = r.u32(o + 8);
      }
      mesh.triangles = tris;
      mesh.triangleCount = count;
      break;
    }
    case C.VERTEX_INFLUENCES: {
      const count = Math.floor(c.size / 8);
      const inf = new Uint16Array(count);
      for (let i = 0; i < count; i++) {
        inf[i] = r.u16(c.start + i * 8);
      }
      mesh.influences = inf;
      break;
    }
    case C.MATERIAL_INFO:
      break;
    case C.SHADERS:
      for (let o = c.start; o + 16 <= c.end; o += 16) {
        mesh.shaders.push(readShader(r, o));
      }
      break;
    case C.VERTEX_MATERIALS:
      for (const vc of r.chunks(c.start, c.end)) {
        if (vc.id === C.VERTEX_MATERIAL) {
          mesh.vertexMaterials.push(readVertexMaterial(r, vc));
        }
      }
      break;
    case C.TEXTURES:
      for (const tc of r.chunks(c.start, c.end)) {
        if (tc.id === C.TEXTURE) {
          mesh.textures.push(readTexture(r, tc));
        }
      }
      break;
    case C.MATERIAL_PASS:
      mesh.passes.push(readPass(r, c, mesh));
      break;
    case C.MESH_USER_TEXT:
    case C.VERTEX_SHADE_INDICES:
    case C.AABTREE:
    case C.PS2_SHADERS:
      break;
    case C.DEFORM:
      warnOnce('mesh-deform', 'mesh deform (damage) data ignored');
      break;
    default:
      warnOnce(`mesh-${c.id}`, `unsupported mesh chunk 0x${c.id.toString(16)} skipped`);
  }
}

function readShader(r: Reader, o: number): W3DShader {
  return {
    depthCompare: r.u8(o),
    depthMask: r.u8(o + 1),
    destBlend: r.u8(o + 3),
    priGradient: r.u8(o + 5),
    secGradient: r.u8(o + 6),
    srcBlend: r.u8(o + 7),
    texturing: r.u8(o + 8),
    detailColorFunc: r.u8(o + 9),
    detailAlphaFunc: r.u8(o + 10),
    alphaTest: r.u8(o + 12),
    postDetailColorFunc: r.u8(o + 13),
    postDetailAlphaFunc: r.u8(o + 14),
  };
}

function readVertexMaterial(r: Reader, vc: Chunk): W3DVertexMaterial {
  const vm: W3DVertexMaterial = {
    name: '',
    attributes: 0,
    ambient: [1, 1, 1],
    diffuse: [1, 1, 1],
    specular: [0, 0, 0],
    emissive: [0, 0, 0],
    shininess: 1,
    opacity: 1,
    translucency: 0,
    mapperArgs0: '',
    mapperArgs1: '',
  };
  for (const c of r.chunks(vc.start, vc.end)) {
    switch (c.id) {
      case C.VERTEX_MATERIAL_NAME:
        vm.name = r.str(c.start, c.size);
        break;
      case C.VERTEX_MATERIAL_INFO: {
        const o = c.start;
        vm.attributes = r.u32(o);
        vm.ambient = r.rgb(o + 4);
        vm.diffuse = r.rgb(o + 8);
        vm.specular = r.rgb(o + 12);
        vm.emissive = r.rgb(o + 16);
        vm.shininess = r.f32(o + 20);
        vm.opacity = r.f32(o + 24);
        vm.translucency = r.f32(o + 28);
        break;
      }
      case C.VERTEX_MAPPER_ARGS0:
        vm.mapperArgs0 = r.str(c.start, c.size);
        break;
      case C.VERTEX_MAPPER_ARGS1:
        vm.mapperArgs1 = r.str(c.start, c.size);
        break;
    }
  }
  return vm;
}

function readTexture(r: Reader, tc: Chunk): W3DTextureDef {
  const tex: W3DTextureDef = { name: '', attributes: 0, frameCount: 1 };
  for (const c of r.chunks(tc.start, tc.end)) {
    if (c.id === C.TEXTURE_NAME) {
      tex.name = r.str(c.start, c.size);
    } else if (c.id === C.TEXTURE_INFO) {
      tex.attributes = r.u16(c.start);
      tex.frameCount = r.u32(c.start + 4);
    }
  }
  return tex;
}

function readPass(r: Reader, pc: Chunk, mesh: W3DMesh): W3DMaterialPass {
  const pass: W3DMaterialPass = { vertexMaterialIds: null, shaderIds: null, dcg: null, stages: [] };
  for (const c of r.chunks(pc.start, pc.end)) {
    switch (c.id) {
      case C.VERTEX_MATERIAL_IDS:
        pass.vertexMaterialIds = r.u32Array(c.start, Math.floor(c.size / 4));
        break;
      case C.SHADER_IDS:
        pass.shaderIds = r.u32Array(c.start, Math.floor(c.size / 4));
        break;
      case C.DCG:
        pass.dcg = r.bytes.slice(c.start, c.start + Math.min(c.size, mesh.vertexCount * 4));
        break;
      case C.DIG:
      case C.SCG:
        warnOnce(`pass-${c.id}`, `per-vertex ${c.id === C.DIG ? 'DIG' : 'SCG'} colours ignored`);
        break;
      case C.TEXTURE_STAGE: {
        const stage: W3DTextureStage = { textureIds: null, texcoords: null };
        for (const sc of r.chunks(c.start, c.end)) {
          if (sc.id === C.TEXTURE_IDS) {
            stage.textureIds = r.u32Array(sc.start, Math.floor(sc.size / 4));
          } else if (sc.id === C.STAGE_TEXCOORDS) {
            stage.texcoords = r.f32Array(sc.start, Math.floor(sc.size / 4));
          } else if (sc.id === C.PER_FACE_TEXCOORD_IDS) {
            warnOnce('per-face-uv', 'per-face texcoord ids ignored');
          }
        }
        pass.stages.push(stage);
        break;
      }
      default:
        warnOnce(`pass-${c.id}`, `unsupported material pass chunk 0x${c.id.toString(16)} skipped`);
    }
  }
  return pass;
}

// ---------------------------------------------------------------------------------------------
// Hierarchy / HLOD / Box
// ---------------------------------------------------------------------------------------------

function readHierarchy(r: Reader, hc: Chunk): W3DHierarchy {
  let name = '';
  let version = 0;
  const pivots: W3DPivot[] = [];
  for (const c of r.chunks(hc.start, hc.end)) {
    if (c.id === C.HIERARCHY_HEADER) {
      version = r.u32(c.start);
      name = r.str(c.start + 4, W3D_NAME_LEN);
    } else if (c.id === C.PIVOTS) {
      const pre30 = version < 0x30000;
      if (pre30) {
        pivots.push({ name: 'RootTransform', parent: -1, translation: [0, 0, 0], rotation: [0, 0, 0, 1] });
      }
      for (let o = c.start; o + 60 <= c.end; o += 60) {
        const rawParent = r.u32(o + 16);
        let parent = rawParent === 0xffffffff ? -1 : rawParent;
        if (pre30) {
          parent += 1;
        }
        pivots.push({
          name: r.str(o, W3D_NAME_LEN),
          parent,
          translation: r.vec3(o + 20),
          rotation: r.quat(o + 44),
        });
      }
    }
  }
  return { name, pivots };
}

function readSubObject(r: Reader, o: number): W3DSubObject {
  return { boneIndex: r.u32(o), name: r.str(o + 4, W3D_NAME_LEN * 2) };
}

function readSubObjectArray(r: Reader, ac: Chunk): W3DSubObject[] {
  const out: W3DSubObject[] = [];
  for (const c of r.chunks(ac.start, ac.end)) {
    if (c.id === C.HLOD_SUB_OBJECT) {
      out.push(readSubObject(r, c.start));
    }
  }
  return out;
}

function readHLod(r: Reader, hc: Chunk): W3DHLod {
  const hlod: W3DHLod = { name: '', hierarchyName: '', lods: [], aggregates: [], proxies: [] };
  for (const c of r.chunks(hc.start, hc.end)) {
    switch (c.id) {
      case C.HLOD_HEADER:
        hlod.name = r.str(c.start + 8, W3D_NAME_LEN);
        hlod.hierarchyName = r.str(c.start + 24, W3D_NAME_LEN);
        break;
      case C.HLOD_LOD_ARRAY:
        hlod.lods.push(readSubObjectArray(r, c));
        break;
      case C.HLOD_AGGREGATE_ARRAY:
        hlod.aggregates = readSubObjectArray(r, c);
        break;
      case C.HLOD_PROXY_ARRAY:
        hlod.proxies = readSubObjectArray(r, c);
        break;
    }
  }
  return hlod;
}

function readBox(r: Reader, c: Chunk): W3DBox {
  return {
    attributes: r.u32(c.start + 4),
    name: r.str(c.start + 8, W3D_NAME_LEN * 2),
    center: r.vec3(c.start + 44),
    extent: r.vec3(c.start + 56),
  };
}

// ---------------------------------------------------------------------------------------------
// Animations (all channels are decoded to one sample per integer frame)
// ---------------------------------------------------------------------------------------------

function identityFill(data: Float32Array, vectorLen: number, from: number, to: number): void {
  if (vectorLen !== 4) {
    return; // Float32Array is already zero
  }
  for (let f = from; f < to; f++) {
    data[f * 4 + 3] = 1;
  }
}

function readRawAnimation(r: Reader, ac: Chunk): W3DAnimation | null {
  let anim: W3DAnimation | null = null;
  for (const c of r.chunks(ac.start, ac.end)) {
    if (c.id === C.ANIMATION_HEADER) {
      anim = {
        raw: true,
        name: r.str(c.start + 4, W3D_NAME_LEN),
        hierarchyName: r.str(c.start + 20, W3D_NAME_LEN),
        numFrames: r.u32(c.start + 36),
        frameRate: r.u32(c.start + 40) || 30,
        channels: [],
        visibility: [],
      };
      continue;
    }
    if (!anim) {
      continue;
    }
    if (c.id === C.ANIMATION_CHANNEL) {
      const first = r.u16(c.start);
      const last = r.u16(c.start + 2);
      const vectorLen = r.u16(c.start + 4);
      const type = r.u16(c.start + 6);
      const pivot = r.u16(c.start + 8);
      if (type !== AnimChannel.X && type !== AnimChannel.Y && type !== AnimChannel.Z && type !== AnimChannel.Q) {
        warnOnce(`anim-type-${type}`, `animation channel type ${type} ignored`);
        continue;
      }
      const n = anim.numFrames;
      const data = new Float32Array(n * vectorLen);
      identityFill(data, vectorLen, 0, n);
      const src = c.start + 12;
      for (let f = first; f <= last && f < n; f++) {
        for (let k = 0; k < vectorLen; k++) {
          const o = src + ((f - first) * vectorLen + k) * 4;
          if (o + 4 <= c.end) {
            data[f * vectorLen + k] = r.f32(o);
          }
        }
      }
      anim.channels.push({ pivot, type, vectorLen, data });
    } else if (c.id === C.BIT_CHANNEL) {
      const first = r.u16(c.start);
      const last = r.u16(c.start + 2);
      const pivot = r.u16(c.start + 6);
      const def = r.u8(c.start + 8);
      const data = new Uint8Array(anim.numFrames);
      for (let f = 0; f < data.length; f++) {
        if (f < first || f > last) {
          data[f] = def ? 1 : 0;
        } else {
          const bit = f - first;
          const o = c.start + 9 + (bit >> 3);
          data[f] = o < c.end && r.u8(o) & (1 << (bit & 7)) ? 1 : 0;
        }
      }
      anim.visibility.push({ pivot, data });
    }
  }
  return anim;
}

function readCompressedAnimation(r: Reader, ac: Chunk): W3DAnimation | null {
  let anim: W3DAnimation | null = null;
  let flavor = 0;
  for (const c of r.chunks(ac.start, ac.end)) {
    if (c.id === C.COMPRESSED_ANIMATION_HEADER) {
      anim = {
        name: r.str(c.start + 4, W3D_NAME_LEN),
        hierarchyName: r.str(c.start + 20, W3D_NAME_LEN),
        numFrames: r.u32(c.start + 36),
        frameRate: r.u16(c.start + 40) || 30,
        channels: [],
        visibility: [],
      };
      flavor = r.u16(c.start + 42);
      continue;
    }
    if (!anim) {
      continue;
    }
    if (c.id === C.COMPRESSED_ANIMATION_CHANNEL) {
      const ch = flavor === 0 ? readTimeCodedChannel(r, c, anim.numFrames) : flavor === 1 ? readAdaptiveDeltaChannel(r, c, anim.numFrames) : null;
      if (flavor > 1) {
        warnOnce(`anim-flavor-${flavor}`, `compressed animation flavor ${flavor} unsupported`);
      }
      if (ch) {
        anim.channels.push(ch);
      }
    } else if (c.id === C.COMPRESSED_BIT_CHANNEL) {
      anim.visibility.push(readTimeCodedBitChannel(r, c, anim.numFrames));
    }
  }
  return anim;
}

function isSupportedType(type: number): boolean {
  if (type === AnimChannel.X || type === AnimChannel.Y || type === AnimChannel.Z || type === AnimChannel.Q) {
    return true;
  }
  warnOnce(`anim-type-${type}`, `animation channel type ${type} ignored`);
  return false;
}

/** Shortest-path slerp of two xyzw quaternions into out[offset..offset+3]. */
function slerpInto(out: Float32Array, offset: number, a: ArrayLike<number>, b: ArrayLike<number>, t: number): void {
  let bx = b[0]!;
  let by = b[1]!;
  let bz = b[2]!;
  let bw = b[3]!;
  const ax = a[0]!;
  const ay = a[1]!;
  const az = a[2]!;
  const aw = a[3]!;
  let cos = ax * bx + ay * by + az * bz + aw * bw;
  if (cos < 0) {
    cos = -cos;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  let s0 = 1 - t;
  let s1 = t;
  if (cos < 0.9995) {
    const theta = Math.acos(cos);
    const sin = Math.sin(theta);
    s0 = Math.sin((1 - t) * theta) / sin;
    s1 = Math.sin(t * theta) / sin;
  }
  const x = s0 * ax + s1 * bx;
  const y = s0 * ay + s1 * by;
  const z = s0 * az + s1 * bz;
  const w = s0 * aw + s1 * bw;
  const len = Math.hypot(x, y, z, w) || 1;
  out[offset] = x / len;
  out[offset + 1] = y / len;
  out[offset + 2] = z / len;
  out[offset + 3] = w / len;
}

/** TimeCodedMotionChannelClass: packets of [timecode u32, vectorLen floats]. */
function readTimeCodedChannel(r: Reader, c: Chunk, numFrames: number): W3DMotionChannel | null {
  const numCodes = r.u32(c.start);
  const pivot = r.u16(c.start + 4);
  const vectorLen = r.u8(c.start + 6);
  const type = r.u8(c.start + 7);
  if (!isSupportedType(type) || numCodes === 0) {
    return null;
  }
  const packet = (vectorLen + 1) * 4;
  const base = c.start + 8;
  const count = Math.min(numCodes, Math.floor((c.end - base) / packet));
  const times = new Uint32Array(count);
  const binary = new Uint8Array(count);
  const values = new Float32Array(count * vectorLen);
  for (let i = 0; i < count; i++) {
    const o = base + i * packet;
    const tc = r.u32(o);
    times[i] = (tc & ~TIMECODED_BINARY_FLAG) >>> 0;
    binary[i] = tc & TIMECODED_BINARY_FLAG ? 1 : 0;
    for (let k = 0; k < vectorLen; k++) {
      values[i * vectorLen + k] = r.f32(o + 4 + k * 4);
    }
  }
  const data = new Float32Array(numFrames * vectorLen);
  let idx = 0;
  for (let f = 0; f < numFrames; f++) {
    while (idx + 1 < count && times[idx + 1]! <= f) {
      idx++;
    }
    const out = f * vectorLen;
    const a = values.subarray(idx * vectorLen, idx * vectorLen + vectorLen);
    if (idx + 1 >= count || binary[idx + 1] || f <= times[idx]!) {
      data.set(a, out);
      continue;
    }
    const b = values.subarray((idx + 1) * vectorLen, (idx + 2) * vectorLen);
    const t = (f - times[idx]!) / (times[idx + 1]! - times[idx]!);
    if (vectorLen === 4) {
      slerpInto(data, out, a, b, t);
    } else {
      for (let k = 0; k < vectorLen; k++) {
        data[out + k] = a[k]! + (b[k]! - a[k]!) * t;
      }
    }
  }
  return { pivot, type, vectorLen, data };
}

let filterTable: Float32Array | null = null;

/** motchan.cpp adaptive-delta filter table. */
function getFilterTable(): Float32Array {
  if (!filterTable) {
    filterTable = new Float32Array(256);
    for (let i = 0; i < 16; i++) {
      filterTable[i] = Math.pow(10, i - 8);
    }
    for (let i = 0; i < 240; i++) {
      filterTable[i + 16] = 1 - Math.sin(((90 * (i / 240)) * Math.PI) / 180);
    }
  }
  return filterTable;
}

/** AdaptiveDeltaMotionChannelClass: initial values + 9-byte packets (filter byte + 16 nybbles). */
function readAdaptiveDeltaChannel(r: Reader, c: Chunk, animFrames: number): W3DMotionChannel | null {
  const numFrames = r.u32(c.start);
  const pivot = r.u16(c.start + 4);
  const vectorLen = r.u8(c.start + 6);
  const type = r.u8(c.start + 7);
  const scale = r.f32(c.start + 8);
  if (!isSupportedType(type)) {
    return null;
  }
  const table = getFilterTable();
  const base = c.start + 12;
  const decoded = new Float32Array(Math.max(numFrames, 1) * vectorLen);
  for (let vi = 0; vi < vectorLen; vi++) {
    let value = r.f32(base + vi * 4);
    decoded[vi] = value;
    let frame = 1;
    for (let block = 0; frame < numFrames; block++) {
      const p = base + vectorLen * 4 + (block * vectorLen + vi) * 9;
      if (p + 9 > c.end) {
        break;
      }
      const filter = table[r.u8(p)]! * scale;
      for (let fi = 0; fi < 16 && frame < numFrames; fi++, frame++) {
        let nyb = r.u8(p + 1 + (fi >> 1));
        nyb = fi & 1 ? nyb >> 4 : nyb & 0xf;
        const factor = nyb & 0x8 ? nyb - 16 : nyb;
        value += factor * filter;
        decoded[frame * vectorLen + vi] = value;
      }
    }
  }
  const data = new Float32Array(animFrames * vectorLen);
  for (let f = 0; f < animFrames; f++) {
    const src = Math.min(f, Math.max(numFrames - 1, 0));
    data.set(decoded.subarray(src * vectorLen, src * vectorLen + vectorLen), f * vectorLen);
  }
  if (vectorLen === 4) {
    for (let f = 0; f < animFrames; f++) {
      const o = f * 4;
      const len = Math.hypot(data[o]!, data[o + 1]!, data[o + 2]!, data[o + 3]!) || 1;
      for (let k = 0; k < 4; k++) {
        data[o + k] = data[o + k]! / len;
      }
    }
  }
  return { pivot, type, vectorLen, data };
}

function readTimeCodedBitChannel(r: Reader, c: Chunk, numFrames: number): W3DVisibilityChannel {
  const numCodes = r.u32(c.start);
  const pivot = r.u16(c.start + 4);
  const def = r.u8(c.start + 7);
  const codes: number[] = [];
  for (let i = 0; i < numCodes && c.start + 8 + i * 4 + 4 <= c.end; i++) {
    codes.push(r.u32(c.start + 8 + i * 4));
  }
  const data = new Uint8Array(numFrames).fill(def ? 1 : 0);
  let idx = 0;
  for (let f = 0; f < numFrames && codes.length > 0; f++) {
    while (idx + 1 < codes.length && (codes[idx + 1]! & ~TIMECODED_BINARY_FLAG) <= f) {
      idx++;
    }
    data[f] = codes[idx]! & TIMECODED_BINARY_FLAG ? 1 : 0;
  }
  return { pivot, data };
}
