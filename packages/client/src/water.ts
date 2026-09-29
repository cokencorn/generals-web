import * as THREE from 'three';

export interface WaterArea {
  name: string;
  river: boolean;
  points: Array<{ x: number; y: number; z: number }>;
}

const vertexShader = /* glsl */ `
  out vec2 vWorld;
  void main() {
    vWorld = position.xy;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const fragmentShader = /* glsl */ `
  precision highp float;
  uniform sampler2D water;
  uniform sampler2D sky;
  uniform float time;
  uniform vec3 tint;
  uniform sampler2D shroud;
  uniform vec3 grid;
  in vec2 vWorld;
  layout(location = 0) out highp vec4 fragColor;
  void main() {
    // WaterRepeatCount tiles over ~a map-screen; UScrollPerMS/VScrollPerMS drift the texture.
    vec2 uv = vWorld / 64.0 + vec2(time * 2.0, time * 2.0) * 0.02;
    vec2 uv2 = vWorld / 97.0 - vec2(time * 1.3, time * 0.7) * 0.02;
    vec3 w = texture(water, uv).rgb * 0.6 + texture(water, uv2).rgb * 0.4;
    vec3 s = texture(sky, vWorld / 300.0 + vec2(time * 0.01, 0.0)).rgb;
    vec3 color = mix(w, s, 0.28) * tint;
    float fog = texture(shroud, (vWorld / 10.0 + grid.z) / grid.xy).r;
    fragColor = linearToOutputTexel(vec4(color * fog, 0.82));
  }
`;

const WHITE = new THREE.DataTexture(new Uint8Array([255]), 1, 1, THREE.RedFormat);
WHITE.needsUpdate = true;

/** Standing water from the map's water polygons (TSWater + sky reflection, as WaterSet). */
export class Water {
  readonly group = new THREE.Group();
  private readonly material: THREE.ShaderMaterial;

  constructor(areas: WaterArea[], loadTexture: (name: string) => Promise<THREE.Texture>) {
    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader,
      transparent: true,
      depthWrite: false,
      uniforms: {
        water: { value: null },
        sky: { value: null },
        time: { value: 0 },
        tint: { value: new THREE.Color(175 / 255, 175 / 255, 175 / 255).multiplyScalar(1.25) },
        shroud: { value: WHITE },
        grid: { value: new THREE.Vector3(1, 1, 0) },
      },
    });
    for (const [uniform, file] of [['water', 'TSWater.tga'], ['sky', 'TSCloudWis.tga']] as const) {
      void loadTexture(file).then((t) => {
        t.wrapS = t.wrapT = THREE.RepeatWrapping;
        t.needsUpdate = true;
        this.material.uniforms[uniform]!.value = t;
      });
    }
    for (const area of areas) {
      const shape = new THREE.Shape(area.points.map((p) => new THREE.Vector2(p.x, p.y)));
      const geometry = new THREE.ShapeGeometry(shape);
      const mesh = new THREE.Mesh(geometry, this.material);
      mesh.position.z = area.points[0]!.z;
      mesh.renderOrder = 2;
      mesh.name = area.name;
      this.group.add(mesh);
    }
  }

  /** Fog of war texture and map grid (width, height, border in cells). */
  setShroud(texture: THREE.Texture, width: number, height: number, border: number): void {
    this.material.uniforms['shroud']!.value = texture;
    this.material.uniforms['grid']!.value = new THREE.Vector3(width, height, border);
  }

  update(dt: number): void {
    this.material.uniforms['time']!.value += dt;
  }
}
