/**
 * Plain data produced by the W3D parser (no three.js objects).
 * Structures mirror WW3D2/w3d_file.h; see parse.ts for the chunk layout.
 */

export type Vec3 = readonly [number, number, number];
/** Quaternion as stored by W3D: x, y, z, w. */
export type Quat = readonly [number, number, number, number];
export type RGB = readonly [number, number, number];

/** W3dShaderStruct (only the fields the engine still honours). */
export interface W3DShader {
  depthCompare: number;
  depthMask: number;
  destBlend: number;
  priGradient: number;
  secGradient: number;
  srcBlend: number;
  texturing: number;
  detailColorFunc: number;
  detailAlphaFunc: number;
  alphaTest: number;
  postDetailColorFunc: number;
  postDetailAlphaFunc: number;
}

/** W3dVertexMaterialStruct + name/mapper args. Colours are 0..1 (sRGB). */
export interface W3DVertexMaterial {
  name: string;
  attributes: number;
  ambient: RGB;
  diffuse: RGB;
  specular: RGB;
  emissive: RGB;
  shininess: number;
  opacity: number;
  translucency: number;
  mapperArgs0: string;
  mapperArgs1: string;
}

export interface W3DTextureDef {
  /** File name as written in the W3D (e.g. "AVLeopard.tga"). */
  name: string;
  /** W3DTEXTURE_* attribute flags (0 when no TEXTURE_INFO chunk). */
  attributes: number;
  frameCount: number;
}

export interface W3DTextureStage {
  /** One id (applies to all triangles) or one per triangle. */
  textureIds: Uint32Array | null;
  /** Per-vertex UVs, 2 floats per vertex, raw W3D V (not yet flipped). */
  texcoords: Float32Array | null;
}

export interface W3DMaterialPass {
  /** One id or one per vertex. */
  vertexMaterialIds: Uint32Array | null;
  /** One id or one per triangle. */
  shaderIds: Uint32Array | null;
  /** Per-vertex RGBA bytes (diffuse colour gradient). */
  dcg: Uint8Array | null;
  stages: W3DTextureStage[];
}

export interface W3DMesh {
  /** Mesh name without container (e.g. "BARREL01"). */
  meshName: string;
  containerName: string;
  /** "CONTAINER.MESH" as referenced by HLOD sub-objects (or just the mesh name). */
  fullName: string;
  attributes: number;
  sortLevel: number;
  vertexCount: number;
  triangleCount: number;
  vertices: Float32Array;
  normals: Float32Array | null;
  /** 3 vertex indices per triangle. */
  triangles: Uint32Array;
  /** Bone index per vertex for skins. */
  influences: Uint16Array | null;
  shaders: W3DShader[];
  vertexMaterials: W3DVertexMaterial[];
  textures: W3DTextureDef[];
  passes: W3DMaterialPass[];
}

export interface W3DPivot {
  name: string;
  parent: number;
  translation: Vec3;
  rotation: Quat;
}

export interface W3DHierarchy {
  name: string;
  pivots: W3DPivot[];
}

export interface W3DSubObject {
  boneIndex: number;
  name: string;
}

export interface W3DHLod {
  name: string;
  hierarchyName: string;
  /** LOD arrays, ordered as in the file (last = highest detail). */
  lods: W3DSubObject[][];
  aggregates: W3DSubObject[];
  proxies: W3DSubObject[];
}

export interface W3DBox {
  name: string;
  attributes: number;
  center: Vec3;
  extent: Vec3;
}

/** Channel type flags shared by raw and compressed animations. */
export const AnimChannel = {
  X: 0,
  Y: 1,
  Z: 2,
  XR: 3,
  YR: 4,
  ZR: 5,
  Q: 6,
} as const;

/** A motion channel decoded to one value (or quaternion) per integer frame. */
export interface W3DMotionChannel {
  pivot: number;
  /** AnimChannel.X / Y / Z / Q. */
  type: number;
  vectorLen: number;
  /** numFrames * vectorLen values. */
  data: Float32Array;
}

export interface W3DVisibilityChannel {
  pivot: number;
  /** 0/1 per frame. */
  data: Uint8Array;
}

export interface W3DAnimation {
  /** Raw animations use the engine nearest-integer-frame path; compressed animations interpolate. */
  raw?: boolean;
  name: string;
  hierarchyName: string;
  numFrames: number;
  frameRate: number;
  channels: W3DMotionChannel[];
  visibility: W3DVisibilityChannel[];
}

export interface W3DFile {
  meshes: W3DMesh[];
  hierarchies: W3DHierarchy[];
  hlods: W3DHLod[];
  boxes: W3DBox[];
  animations: W3DAnimation[];
}
