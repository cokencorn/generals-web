import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { cloneW3DMaterial, createMaterial, teamVariant } from './w3d/materials.ts';

test('selection/stealth material clones preserve live textures and can still change team colour', () => {
  const texture = new THREE.Texture();
  texture.name = 'ZHCA-test';
  // Serialization would discard the live Texture and emit warnings for native image sources.
  texture.toJSON = () => { throw new Error('Runtime textures must not be JSON-cloned'); };
  const original = createMaterial({
    shader: { depthCompare: 3, depthMask: 1, destBlend: 0, priGradient: 1, secGradient: 0, srcBlend: 1, texturing: 1,
      detailColorFunc: 0, detailAlphaFunc: 0, alphaTest: 0, postDetailColorFunc: 0, postDetailAlphaFunc: 0 },
    texture, vertexMaterial: null, vertexColors: false, vertexAlpha: false, twoSided: false, pass: 0, houseColorMesh: true,
  });
  const clone = cloneW3DMaterial(original);
  assert.notEqual(clone, original);
  assert.equal(clone.onBeforeCompile, original.onBeforeCompile);
  assert.equal(clone.customProgramCacheKey, original.customProgramCacheKey);
  const recoloured = teamVariant(clone, new THREE.Color(0xff0000)) as THREE.MeshLambertMaterial;
  assert.equal(recoloured.map, texture);
  assert.equal(recoloured.color.getHex(), 0xff0000);
});

test('shipped dozer geometry retains team-color eligibility through model construction', async () => {
  const { readFileSync } = await import('node:fs');
  const { W3DAssetManager, setTeamColor } = await import('./w3d/index.ts');
  const assets = new W3DAssetManager(async (path) => {
    try { const b = readFileSync(new URL(`../../../assets/vfs/${path}`, import.meta.url)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
    catch { return null; }
  });
  Object.assign(assets, { textures: { get: async (name: string) => { const t = new THREE.Texture(); t.name = name; return t; } } });
  const model = await assets.loadModel('AVConstDoz_A');
  const meshes: THREE.Mesh[] = [];
  model.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh); });
  const bases = meshes.map((m) => m.material);
  assert.ok(meshes.some((m) => m.userData['w3dHouseColor']), 'the shipped model must advertise recolorable geometry');
  setTeamColor(model, new THREE.Color(0xdde20d));
  assert.ok(meshes.some((m, i) => m.material !== bases[i]), 'Gold creates recolored material variants');
  meshes.forEach((m, i) => { if (!m.userData['w3dHouseColor']) assert.equal(m.material, bases[i]); });
  const gold = meshes.map((m) => m.material);
  setTeamColor(model, new THREE.Color(0x4368fe));
  assert.ok(meshes.some((m, i) => m.material !== gold[i]), 'capturing the model can change its team color again');
});

test('linear texture mapping preserves original rates, offsets, scale and ClampFix arguments', async () => {
  const { W3D_SYNC_TIME } = await import('./w3d/materials.ts');
  const previousTime = W3D_SYNC_TIME.value;
  W3D_SYNC_TIME.value = 4321;
  try {
    const material = createMaterial({
      shader: { depthCompare: 3, depthMask: 1, destBlend: 0, priGradient: 1, secGradient: 0, srcBlend: 1, texturing: 1,
        detailColorFunc: 0, detailAlphaFunc: 0, alphaTest: 0, postDetailColorFunc: 0, postDetailAlphaFunc: 0 },
      texture: new THREE.Texture(), vertexColors: false, vertexAlpha: false, twoSided: false, pass: 0, houseColorMesh: false,
      vertexMaterial: { name: 'scroll', attributes: 0x00040000, ambient: [1, 1, 1], diffuse: [1, 1, 1], specular: [0, 0, 0],
        emissive: [0, 0, 0], shininess: 0, opacity: 1, translucency: 0, mapperArgs1: '',
        mapperArgs0: 'UPerSec=2e-1\nVPerSec=-0.4\nUOffset=.25\nVOffset=.75\nUScale=2\nVScale=3\nClampFix=TRUE' },
    });
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader } as Parameters<THREE.Material['onBeforeCompile']>[0];
    W3D_SYNC_TIME.value = 5321;
    material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    assert.deepEqual(shader.uniforms.w3dUvRate!.value.toArray(), [-0.0002, 0.0004]);
    assert.deepEqual(shader.uniforms.w3dUvStart!.value.toArray(), [0.25, 0.75]);
    assert.deepEqual(shader.uniforms.w3dUvScale!.value.toArray(), [2, 3]);
    assert.equal(shader.uniforms.w3dUvClamp!.value, true);
    assert.equal(shader.uniforms.w3dMapperStartTime!.value, 4321, 'mapper starts at creation, not shader compilation or game start');
    assert.equal(shader.uniforms.w3dTime, W3D_SYNC_TIME, 'renderer time stays live');
    assert.ok(shader.vertexShader.includes('vMapUv.y = 1.0 - vMapUv.y;'), 'mapping converts D3D V back to texture-upload coordinates');
    material.dispose();
  } finally { W3D_SYNC_TIME.value = previousTime; }
});

test('shipped EMP sphere animates its atlas at original integer-millisecond cadence', async () => {
  const { readFileSync } = await import('node:fs');
  const { parseW3D } = await import('./w3d/parse.ts');
  const b = readFileSync(new URL('../../../assets/vfs/art/w3d/exempsphere.w3d', import.meta.url));
  const parsed = parseW3D(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  let checked = 0;
  for (const mesh of parsed.meshes) for (const vm of mesh.vertexMaterials) {
    if ((vm.attributes & 0xff0000) !== 0x70000) continue;
    const material = createMaterial({ shader: mesh.shaders[0]!, vertexMaterial: vm, texture: new THREE.Texture(),
      vertexColors: false, vertexAlpha: false, twoSided: true, pass: 0, houseColorMesh: false });
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader } as Parameters<THREE.Material['onBeforeCompile']>[0];
    material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    // Original asset misspells Log2Width as Log1Width, so the original default of 1 applies.
    assert.deepEqual(shader.uniforms.w3dGrid!.value.toArray(), [2, 4, 0, 1]);
    assert.equal(shader.uniforms.w3dGridFrameMS!.value, 33, 'WW3D truncates 1000 / 30 rather than using fractional frame milliseconds');
    assert.ok(shader.vertexShader.includes('vMapUv += vec2(w3dCell.x, -w3dCell.y);'), 'translate pre-sized atlas UVs and invert D3D V');
    assert.notEqual(material.customProgramCacheKey(), 'w3d--0');
    material.dispose();
    checked++;
  }
  assert.equal(checked, 2);
});
