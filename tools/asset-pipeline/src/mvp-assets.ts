/**
 * Which game files the MVP client can request, derived from build/mvp-rules.json.
 *
 * Every string value in the reachable rules is tokenised; tokens (and their dot-separated parts,
 * for 'SKELETON.ANIM' and 'CONTAINER.MESH' forms) that name a file in art/w3d are models or
 * animations. Those W3D files are parsed to follow HLOD sub-object containers and to collect the
 * textures their meshes use. Tokens naming a texture directly (ParticleName, TrackMarks, ...) are
 * added too, plus the few textures the client hardcodes. Texture names resolve like the client's
 * TextureCache: art/textures/<base>.dds first, then .tga.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { parseW3D } from '../../../packages/client/src/w3d/parse.ts';
import type { W3DFile } from '../../../packages/client/src/w3d/types.ts';

export const ASSETS = process.env.GW_ASSETS ?? join(homedir(), 'Documents/generals-assets');
export const VFS = join(ASSETS, 'vfs');
export const BUILD = join(ASSETS, 'build');

/** Textures the client loads by literal name (water.ts, fx/extras.ts, terrain.ts cloud/noise maps, shadow decals). */
const CLIENT_TEXTURES = ['TSWater.tga', 'TSCloudWis.tga', 'EXScorch01.tga', 'TSCloudMed.tga', 'TSNoiseUrb.tga', 'shadow.tga', 'ShadowI.tga', 'EXHorde.tga', 'EXHorde_UP.tga', 'EXHordeB.tga', 'EXHordeB_UP.tga', 'EXHordeC_UP.tga', 'EXJunkCrate.tga', 'SCCSpecTarg.tga', 'SCCSpecRet.tga', 'TBRedBib.tga', 'EXGrid.tga', 'EXTargeterAlpha.tga', 'SCCA10Strike_USA.tga', 'SCCAnthraxBomb_GLA.tga', 'SCCArtilleryBarrage_China.tga', 'SCCCarpBomb.tga', 'SCCClusterMines_China.tga', 'SCCEMPPulse_China.tga', 'SCCFuelAirBomb_USA.tga', 'SCCNapalmStrike_China.tga', 'SCCParadrop_USA.tga', 'SCCScudStorm_GLA.tga', 'SCCNuclearMissile_China.tga'];

type Node = [string, string] | [string, string, Node[]];

export interface MvpAssets {
  /** VFS-relative paths of W3D files (models, containers, skeletons, animations). */
  w3d: Set<string>;
  /** Lowercase texture base name → VFS-relative path of the file the client would load. */
  textures: Map<string, string>;
  /** Texture base names referenced but not present under art/textures. */
  missingTextures: Set<string>;
  /** Textures named directly by rules or client code (particles, track marks, water): sprite-like use. */
  spriteTextures: Set<string>;
}

/** Lowercase base name → file names in a VFS folder, e.g. 'avleopard' → ['avleopard.w3d']. */
function indexFolder(dir: string): Map<string, string[]> {
  const index = new Map<string, string[]>();
  if (!existsSync(dir)) {
    return index;
  }
  for (const name of readdirSync(dir)) {
    const base = name.replace(/\.[^.]*$/, '');
    index.set(base, [...(index.get(base) ?? []), name]);
  }
  return index;
}

/** Collects every string in the rules tree. */
function* ruleStrings(nodes: Node[]): Generator<string> {
  for (const node of nodes) {
    yield node[1];
    if (node.length === 3) {
      yield* ruleStrings(node[2]);
    }
  }
}

/** Lowercase texture base name, as TextureCache.textureBaseName computes it. */
export function textureBase(name: string): string {
  const file = name.replace(/\\/g, '/').split('/').pop() ?? name;
  return file.replace(/\.[^.]*$/, '').toLowerCase();
}

export function collectMvpAssets(rulesPath = join(BUILD, 'mvp-rules.json')): MvpAssets {
  const rules = JSON.parse(readFileSync(rulesPath, 'utf8')) as Record<string, Record<string, Node[]>>;
  const w3dIndex = indexFolder(join(VFS, 'art/w3d'));
  const texIndex = indexFolder(join(VFS, 'art/textures'));

  const w3dQueue: string[] = [];
  const w3dSeen = new Set<string>();
  const addW3d = (base: string): void => {
    const key = base.toLowerCase();
    if (!w3dSeen.has(key) && w3dIndex.get(key)?.includes(`${key}.w3d`)) {
      w3dSeen.add(key);
      w3dQueue.push(key);
    }
  };
  const spriteTextures = new Set<string>(CLIENT_TEXTURES.map(textureBase));
  const textureNames = new Set<string>(spriteTextures);

  for (const [type, defs] of Object.entries(rules)) {
    // MappedImage textures are baked into build/ui/cameos.png; the client never loads them.
    if (type === 'MappedImage') {
      continue;
    }
    for (const nodes of Object.values(defs)) {
      for (const value of ruleStrings(nodes)) {
        for (const token of value.split(/[\s,:=]+/)) {
          if (!token) {
            continue;
          }
          const lower = token.toLowerCase();
          if (/\.(tga|dds)$/.test(lower) || (type === 'InGameUI' && texIndex.has(lower))) {
            textureNames.add(textureBase(lower));
            spriteTextures.add(textureBase(lower));
            continue;
          }
          const stem = lower.replace(/\.w3d$/, '');
          addW3d(stem);
          for (const part of stem.split('.')) {
            addW3d(part);
          }
        }
      }
    }
  }

  // Parse W3D files, following HLOD containers and skeletons, collecting mesh textures.
  while (w3dQueue.length > 0) {
    const base = w3dQueue.shift()!;
    let file: W3DFile;
    try {
      const bytes = readFileSync(join(VFS, 'art/w3d', `${base}.w3d`));
      file = parseW3D(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    } catch {
      continue;
    }
    for (const mesh of file.meshes) {
      for (const tex of mesh.textures) {
        textureNames.add(textureBase(tex.name));
      }
    }
    for (const hlod of file.hlods) {
      if (hlod.hierarchyName) {
        addW3d(hlod.hierarchyName);
      }
      for (const sub of [...hlod.lods.flat(), ...hlod.aggregates, ...hlod.proxies]) {
        const dot = sub.name.indexOf('.');
        addW3d(dot > 0 ? sub.name.slice(0, dot) : sub.name);
      }
    }
    for (const mesh of file.meshes) {
      if (mesh.containerName) {
        addW3d(mesh.containerName);
      }
    }
    for (const anim of file.animations) {
      addW3d(anim.hierarchyName);
    }
  }

  const textures = new Map<string, string>();
  const missingTextures = new Set<string>();
  for (const base of textureNames) {
    const files = texIndex.get(base) ?? [];
    const file = files.find((f) => f === `${base}.dds`) ?? files.find((f) => f === `${base}.tga`);
    if (file) {
      textures.set(base, `art/textures/${file}`);
    } else {
      missingTextures.add(base);
    }
  }
  return {
    w3d: new Set([...w3dSeen].map((b) => `art/w3d/${b}.w3d`)),
    textures,
    missingTextures,
    spriteTextures,
  };
}
