import * as THREE from 'three';
import { sampleTropicalAtmosphere } from './atmosphere';
import { PlumeSolution } from './plumeSolver';
import { VolcanicTerrain } from './terrain';

const HOLO_BEAM_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const HOLO_BEAM_FRAG = /* glsl */ `
  uniform float uTime;
  uniform vec3 uColor;
  uniform float uOpacity;

  varying vec2 vUv;

  void main() {
    float spine = exp(-pow((vUv.x - 0.14) * 18.0, 2.0));
    float field = smoothstep(0.85, 0.08, vUv.x) * 0.07;
    float scanFine = 0.85 + 0.15 * sin(vUv.y * 190.0 - uTime * 3.8);
    float scanPulse = exp(-pow(fract(vUv.y * 1.5 - uTime * 0.15) - 0.5, 2.0) * 100.0) * 0.2;
    float vEdge = smoothstep(0.0, 0.04, vUv.y) * smoothstep(1.0, 0.92, vUv.y);

    float intensity = (spine * 0.55 + field + scanPulse * smoothstep(0.8, 0.05, vUv.x)) * scanFine * vEdge;
    float alpha = clamp(intensity * uOpacity, 0.0, 0.42);
    if (alpha < 0.008) discard;

    vec3 col = mix(uColor, vec3(0.85, 0.96, 1.0), spine * 0.4);
    gl_FragColor = vec4(col, alpha);
  }
`;

const HOLO_RING_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const HOLO_RING_FRAG = /* glsl */ `
  uniform float uTime;
  uniform vec3 uColor;
  uniform float uPreview;

  varying vec2 vUv;

  void main() {
    vec2 p = (vUv - 0.5) * 2.0;
    float r = length(p);
    if (r > 1.0) discard;

    float ang = atan(p.y, p.x);
    float outerRing = exp(-pow((r - 0.88) * 24.0, 2.0));
    float innerRing = exp(-pow((r - 0.46) * 28.0, 2.0)) * 0.7;
    float sweep = 0.65 + 0.35 * sin(ang * 4.0 - uTime * (2.4 + uPreview * 3.0));
    float centerDot = smoothstep(0.12, 0.02, r);
    float pulse = 0.84 + 0.16 * sin(uTime * 3.4);

    float alpha = clamp((outerRing * sweep + innerRing + centerDot) * pulse, 0.0, 0.55);
    if (alpha < 0.015) discard;

    vec3 col = mix(uColor, vec3(0.88, 0.98, 1.0), centerDot * 0.45);
    gl_FragColor = vec4(col, alpha * (0.34 + 0.24 * uPreview));
  }
`;

/**
 * Renders pure, borderless floating holographic text (no bounding box or background fill).
 */
function createFloatingLabel(
  text: string,
  color: string,
  scaleX = 3.2,
  scaleY = 0.72,
  opacity = 0.58
): {
  sprite: THREE.Sprite;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  texture: THREE.CanvasTexture;
} {
  const canvas = document.createElement('canvas');
  canvas.width = 180;
  canvas.height = 42;
  const ctx = canvas.getContext('2d')!;
  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;

  drawFloatingText(ctx, canvas.width, canvas.height, text, color);
  texture.needsUpdate = true;

  const mat = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    opacity,
    depthTest: true,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(scaleX, scaleY, 1);
  sprite.renderOrder = 8;
  return { sprite, canvas, ctx, texture };
}

function drawFloatingText(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  text: string,
  color: string
): void {
  ctx.clearRect(0, 0, w, h);
  ctx.font = '600 22px Inter, Segoe UI, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';

  // Soft shadow halo only (no box) for clean legibility against sky and ash cloud
  ctx.shadowColor = 'rgba(4, 12, 24, 0.85)';
  ctx.shadowBlur = 6;
  ctx.fillStyle = color;
  ctx.fillText(text, 8, h * 0.5);
  ctx.shadowBlur = 0;
}

export interface RulerClampInfo {
  xKm: number;
  zKm: number;
  groundElevM: number;
  pressureHpa: number;
  maxAltKm: number;
}

/**
 * Minimalist 3D Vertical Holographic Altitude Ruler.
 *
 * Clamps anywhere on the terrain or sea surface with graduated true ASL ticks
 * aligned to VolcanicTerrain.altitudeKmASLToRenderY() under any vertical exaggeration.
 */
export class HolographicAltitudeRuler {
  public readonly group = new THREE.Group();

  private readonly billboardGroup = new THREE.Group();
  private readonly scaleGroup = new THREE.Group();
  private readonly baseAnchorMesh: THREE.Mesh;
  private readonly baseAnchorMat: THREE.ShaderMaterial;
  private readonly beamMat: THREE.ShaderMaterial;
  private readonly baseLabel: {
    sprite: THREE.Sprite;
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
    texture: THREE.CanvasTexture;
  };

  private clampedXKm = 0;
  private clampedZKm = 0;
  private previewActive = false;
  private previewXKm = 0;
  private previewZKm = 0;
  private maxAltKm = 25;

  constructor() {
    this.group.renderOrder = 8;

    const ringGeom = new THREE.PlaneGeometry(3.0, 3.0);
    ringGeom.rotateX(-Math.PI / 2);
    this.baseAnchorMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uColor: { value: new THREE.Color(0x22d3ee) },
        uPreview: { value: 0 },
      },
      vertexShader: HOLO_RING_VERT,
      fragmentShader: HOLO_RING_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.baseAnchorMesh = new THREE.Mesh(ringGeom, this.baseAnchorMat);
    this.group.add(this.baseAnchorMesh);

    this.beamMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uColor: { value: new THREE.Color(0x38bdf8) },
        uOpacity: { value: 0.24 },
      },
      vertexShader: HOLO_BEAM_VERT,
      fragmentShader: HOLO_BEAM_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });

    this.billboardGroup.add(this.scaleGroup);
    this.group.add(this.billboardGroup);

    this.baseLabel = createFloatingLabel('0 km', '#7dd3fc', 3.0, 0.66, 0.55);
    this.billboardGroup.add(this.baseLabel.sprite);
  }

  public getActiveCoords(): { xKm: number; zKm: number } {
    return this.previewActive
      ? { xKm: this.previewXKm, zKm: this.previewZKm }
      : { xKm: this.clampedXKm, zKm: this.clampedZKm };
  }

  public getClampedCoords(): { xKm: number; zKm: number } {
    return { xKm: this.clampedXKm, zKm: this.clampedZKm };
  }

  public getClampInfo(terrain: VolcanicTerrain): RulerClampInfo {
    const { xKm, zKm } = this.getActiveCoords();
    const groundKm = terrain.sampleGroundKmASL(xKm, zKm);
    const atm = sampleTropicalAtmosphere(groundKm);
    return {
      xKm,
      zKm,
      groundElevM: terrain.sampleElevationMeters(xKm, zKm),
      pressureHpa: atm.pressurePa / 100.0,
      maxAltKm: this.maxAltKm,
    };
  }

  public clampAt(xKm: number, zKm: number, terrain: VolcanicTerrain): RulerClampInfo {
    this.clampedXKm = xKm;
    this.clampedZKm = zKm;
    this.previewActive = false;
    this.baseAnchorMat.uniforms.uPreview.value = 0;
    this.baseAnchorMat.uniforms.uColor.value.setHex(0x22d3ee);
    this.beamMat.uniforms.uColor.value.setHex(0x38bdf8);
    this.rebuildScale(terrain);
    return this.getClampInfo(terrain);
  }

  public clampToVent(terrain: VolcanicTerrain): RulerClampInfo {
    const [vx, vz] = terrain.getVentWorldXZ();
    return this.clampAt(vx, vz, terrain);
  }

  public setPreviewPosition(xKm: number, zKm: number, terrain: VolcanicTerrain): RulerClampInfo {
    this.previewActive = true;
    this.previewXKm = xKm;
    this.previewZKm = zKm;
    this.baseAnchorMat.uniforms.uPreview.value = 1;
    this.baseAnchorMat.uniforms.uColor.value.setHex(0x34d399);
    this.beamMat.uniforms.uColor.value.setHex(0x34d399);
    this.rebuildScale(terrain);
    return this.getClampInfo(terrain);
  }

  public cancelPreview(terrain: VolcanicTerrain): RulerClampInfo {
    this.previewActive = false;
    this.baseAnchorMat.uniforms.uPreview.value = 0;
    this.baseAnchorMat.uniforms.uColor.value.setHex(0x22d3ee);
    this.beamMat.uniforms.uColor.value.setHex(0x38bdf8);
    this.rebuildScale(terrain);
    return this.getClampInfo(terrain);
  }

  public rebuildScale(terrain: VolcanicTerrain): void {
    const { xKm, zKm } = this.getActiveCoords();
    const surfaceY = terrain.sampleSurfaceY(xKm, zKm);
    const groundKm = terrain.sampleGroundKmASL(xKm, zKm);
    const elevM = terrain.sampleElevationMeters(xKm, zKm);

    this.group.position.set(xKm, 0, zKm);
    this.baseAnchorMesh.position.set(0, surfaceY + 0.14, 0);

    while (this.scaleGroup.children.length > 0) {
      const child = this.scaleGroup.children.pop()!;
      if (child instanceof THREE.Mesh || child instanceof THREE.Line || child instanceof THREE.LineSegments) {
        child.geometry.dispose();
        if (child.material !== this.beamMat) {
          (child.material as THREE.Material).dispose();
        }
      } else if (child instanceof THREE.Sprite) {
        child.material.map?.dispose();
        child.material.dispose();
      }
    }

    const topY = terrain.altitudeKmASLToRenderY(xKm, zKm, this.maxAltKm);
    const beamH = Math.max(1.0, topY - surfaceY);
    const beamW = 1.9;

    const beamGeom = new THREE.PlaneGeometry(beamW, beamH);
    const beamMesh = new THREE.Mesh(beamGeom, this.beamMat);
    beamMesh.position.set(beamW * 0.36, surfaceY + beamH * 0.5, 0);
    this.scaleGroup.add(beamMesh);

    const majorVerts: number[] = [];
    const minorVerts: number[] = [];

    majorVerts.push(0, surfaceY, 0, 0, topY, 0);

    const startKm = Math.ceil(groundKm);
    const labelColor = this.previewActive ? '#a7f3d0' : '#bae6fd';
    for (let hKm = startKm; hKm <= this.maxAltKm; hKm += 1) {
      const y = terrain.altitudeKmASLToRenderY(xKm, zKm, hKm);
      const isMajor = hKm % 5 === 0;
      const tickLen = isMajor ? 1.45 : 0.62;
      if (isMajor) {
        majorVerts.push(-0.15, y, 0, tickLen, y, 0);
        const lbl = createFloatingLabel(`${hKm} km`, labelColor, 3.1, 0.72, 0.58);
        lbl.sprite.position.set(tickLen + 1.65, y, 0);
        this.scaleGroup.add(lbl.sprite);
      } else {
        minorVerts.push(0, y, 0, tickLen, y, 0);
      }
    }

    const majorGeom = new THREE.BufferGeometry();
    majorGeom.setAttribute('position', new THREE.Float32BufferAttribute(majorVerts, 3));
    const majorMat = new THREE.LineBasicMaterial({
      color: this.previewActive ? 0x34d399 : 0x38bdf8,
      transparent: true,
      opacity: this.previewActive ? 0.58 : 0.38,
      depthWrite: false,
    });
    this.scaleGroup.add(new THREE.LineSegments(majorGeom, majorMat));

    const minorGeom = new THREE.BufferGeometry();
    minorGeom.setAttribute('position', new THREE.Float32BufferAttribute(minorVerts, 3));
    const minorMat = new THREE.LineBasicMaterial({
      color: this.previewActive ? 0x6ee7b7 : 0x7dd3fc,
      transparent: true,
      opacity: this.previewActive ? 0.32 : 0.18,
      depthWrite: false,
    });
    this.scaleGroup.add(new THREE.LineSegments(minorGeom, minorMat));

    // Minimalist base elevation label (hide if right on top of a 5 km major tick)
    const distToNextMajor = Math.abs(Math.round(groundKm / 5) * 5 - groundKm);
    this.baseLabel.sprite.visible = distToNextMajor > 0.6;
    const baseText = elevM <= 2 ? '0 km' : `${(elevM / 1000).toFixed(1)} km`;
    drawFloatingText(
      this.baseLabel.ctx,
      this.baseLabel.canvas.width,
      this.baseLabel.canvas.height,
      baseText,
      this.previewActive ? '#a7f3d0' : '#7dd3fc'
    );
    this.baseLabel.texture.needsUpdate = true;
    this.baseLabel.sprite.position.set(2.3, surfaceY + 0.35, 0);
  }

  public update(
    elapsedSec: number,
    camera: THREE.Camera,
    terrain: VolcanicTerrain,
    plumeSolution: PlumeSolution | null
  ): void {
    if (!this.group.visible) return;

    this.beamMat.uniforms.uTime.value = elapsedSec;
    this.baseAnchorMat.uniforms.uTime.value = elapsedSec;

    const targetTop = plumeSolution
      ? Math.max(20, Math.min(45, Math.ceil((plumeSolution.topKmASL + 3.5) / 5) * 5))
      : 25;
    if (targetTop !== this.maxAltKm) {
      this.maxAltKm = targetTop;
      this.rebuildScale(terrain);
    }

    const { xKm, zKm } = this.getActiveCoords();
    this.billboardGroup.rotation.y = Math.atan2(camera.position.x - xKm, camera.position.z - zKm);
  }
}
