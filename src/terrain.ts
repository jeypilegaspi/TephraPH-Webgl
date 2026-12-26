import * as THREE from 'three';
import {
  DEPOSIT_GRID_RES,
  NEAR_DEPOSIT_GRID_RES,
  NEAR_DEPOSIT_SPAN_KM,
  VolcanoMorphologyId,
  VolcanoPreset,
  WORLD_HEIGHT_KM,
  WORLD_WIDTH_KM,
} from './types';
import { PHILIPPINE_VOLCANO_PRESETS } from './presets';
import {
  isFullDem,
  LoadedDemTile,
  LoadedFullDem,
  sampleDemMeters,
} from './demLoader';

const HALF_WORLD_X = WORLD_WIDTH_KM * 0.5;
const HALF_WORLD_Z = WORLD_HEIGHT_KM * 0.5;
const NEAR_HALF_SPAN_KM = NEAR_DEPOSIT_SPAN_KM * 0.5;
const NEAR_BLEND_INNER_KM = NEAR_HALF_SPAN_KM - 6.0;

const ISOPACH_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  #include <fog_pars_vertex>
  void main() {
    vUv = uv;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }
`;

const ISOPACH_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D uRegionalMap;
  uniform sampler2D uNearMap;
  uniform float uUseNear;
  uniform vec2 uVentXZ;
  uniform float uWorldWidthKm;
  uniform float uWorldHeightKm;
  uniform float uNearHalfSpanKm;
  uniform float uNearBlendInnerKm;

  varying vec2 vUv;
  #include <fog_pars_fragment>

  void main() {
    vec4 regCol = texture2D(uRegionalMap, vUv);
    vec4 col = regCol;

    if (uUseNear > 0.5) {
      float xKm = (vUv.x - 0.5) * uWorldWidthKm;
      float zKm = (0.5 - vUv.y) * uWorldHeightKm;
      vec2 dKm = vec2(xKm - uVentXZ.x, zKm - uVentXZ.y);
      float dInf = max(abs(dKm.x), abs(dKm.y));
      if (dInf < uNearHalfSpanKm) {
        vec2 nearUv = vec2(
          (dKm.x + uNearHalfSpanKm) / (2.0 * uNearHalfSpanKm),
          1.0 - (dKm.y + uNearHalfSpanKm) / (2.0 * uNearHalfSpanKm)
        );
        vec4 nearCol = texture2D(uNearMap, nearUv);
        float blend = smoothstep(uNearBlendInnerKm, uNearHalfSpanKm, dInf);
        vec4 nearPre = vec4(nearCol.rgb * nearCol.a, nearCol.a);
        vec4 regPre = vec4(regCol.rgb * regCol.a, regCol.a);
        vec4 mixedPre = mix(nearPre, regPre, blend);
        col = mixedPre.a > 1e-4 ? vec4(mixedPre.rgb / mixedPre.a, mixedPre.a) : vec4(0.0);
      }
    }

    if (col.a <= 0.004) discard;
    gl_FragColor = col;
    #include <fog_fragment>
  }
`;

// Single unified, un-spliced 16x16 seamless chunk grid across full GEBCO (2,608.35 x 2,783.0 km)
// Each chunk is ~163.0 x 173.9 km:
//   - High LOD (near camera <= HIGH_LOD_DIST_KM): 160x160 segments (~1.02 km spacing, matching 30" GEBCO!)
//   - Low LOD  (mid/far up to renderDistanceKm):  32x32 segments   (~5.1 km spacing, exact 5:1 stitch ratio!)
//   - Beyond renderDistanceKm: completely culled (0 triangles drawn)
const CHUNK_COLS = 16;
const CHUNK_ROWS = 16;
const LOW_LOD_SEGS = 32;
const HIGH_LOD_SEGS = 160;
const LOD_RATIO = HIGH_LOD_SEGS / LOW_LOD_SEGS; // Exact integer 5 for watertight edge-stitching
const HIGH_LOD_DIST_KM = 340;
const MAX_CACHED_HIGH_CHUNKS = 28;

// Edge-stitching bitmask flags for High-LOD chunks bordering Low-LOD neighbors
const EDGE_NORTH = 1;
const EDGE_SOUTH = 2;
const EDGE_WEST = 4;
const EDGE_EAST = 8;

/**
 * Deterministic 2D value noise (used only as procedural fallback before GEBCO DEM finishes loading).
 */
function hash2(x: number, y: number): number {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function smoothNoise(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);

  const a = hash2(ix, iy);
  const b = hash2(ix + 1, iy);
  const c = hash2(ix, iy + 1);
  const d = hash2(ix + 1, iy + 1);

  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function fbm(x: number, y: number, octaves = 4): number {
  let value = 0;
  let amp = 0.5;
  let freq = 1;
  for (let i = 0; i < octaves; i++) {
    value += amp * smoothNoise(x * freq, y * freq);
    freq *= 2.07;
    amp *= 0.48;
  }
  return value;
}

function proceduralElevationMeters(
  localXKm: number,
  localZKm: number,
  morphology: VolcanoMorphologyId
): number {
  const r = Math.hypot(localXKm, localZKm);
  switch (morphology) {
    case 'mayon':
      return Math.max(-120, 2400 * Math.exp(-Math.pow(r / 10.5, 1.55)) - (localXKm + localZKm > 18 ? 220 : 0));
    case 'taal': {
      const island = 310 * Math.exp(-(r * r) / 7.5);
      const caldera = Math.hypot(localXKm / 9.8, (localZKm - 0.8) / 11.4);
      const lake = caldera < 1.15 ? -20 : 280;
      return island + lake;
    }
    case 'pinatubo':
      return Math.max(-150, 1480 * Math.exp(-(r * r) / 140) + 350 * fbm(localXKm * 0.05, localZKm * 0.05, 3));
    case 'kanlaon':
      return Math.max(20, 2450 * Math.exp(-(r * r) / 115));
    case 'bulusan':
      return Math.max(-100, 1560 * Math.exp(-(r * r) / 72));
    case 'hibok-hibok':
      return Math.max(-200, 1320 * Math.exp(-(r * r) / 30) - 90);
  }
}

/**
 * Converts real elevation (meters) to scene Y coordinate (km units).
 * Positive land sits cleanly above y = 0 (+0.015 bias); sea-level & submarine bathymetry sit
 * cleanly below y = 0 (-0.04 bias) so coastal shorelines have zero Z-fighting with the water plane.
 */
function metersToSceneY(elevMeters: number, verticalExaggeration: number): number {
  if (elevMeters > 0) {
    return (elevMeters / 1000) * verticalExaggeration + 0.015;
  }
  return -0.04 - 1.6 * (1 - Math.exp(elevMeters / 1600));
}

function elevationToRgb(elevM: number, out: THREE.Color): void {
  if (elevM <= 0) {
    // Bathymetric seabed gradient (shallow turquoise shelf -> deep abyssal Philippine Trench navy)
    const depthT = THREE.MathUtils.clamp(-elevM / 4200, 0, 1);
    out.setRGB(
      THREE.MathUtils.lerp(0.08, 0.015, depthT),
      THREE.MathUtils.lerp(0.23, 0.045, depthT),
      THREE.MathUtils.lerp(0.30, 0.11, depthT)
    );
  } else if (elevM < 45) {
    out.setRGB(0.14, 0.21, 0.16);
  } else if (elevM < 450) {
    out.setRGB(0.12, 0.22, 0.14);
  } else if (elevM < 1200) {
    out.setRGB(0.16, 0.25, 0.17);
  } else if (elevM < 1850) {
    out.setRGB(0.27, 0.26, 0.24);
  } else {
    out.setRGB(0.37, 0.35, 0.34);
  }

  // Subtle topographic contour bands every 250 m on land
  if (elevM > 10) {
    const contourMod = elevM % 250;
    if (contourMod < 14 || contourMod > 236) {
      out.multiplyScalar(1.14);
    }
  }
}

/**
 * Maps tephra deposit mass load (kg/m^2) to an RGBA isopach heatmap color.
 */
function depositToRGBA(massKgM2: number): [number, number, number, number] {
  if (massKgM2 < 0.12) return [0, 0, 0, 0];

  const t = THREE.MathUtils.clamp((Math.log10(massKgM2) + 1.0) / 3.8, 0, 1);

  const stops: Array<[number, number, number, number]> = [
    [0.0, 56, 189, 248],
    [0.28, 34, 211, 238],
    [0.52, 250, 204, 21],
    [0.78, 249, 115, 22],
    [1.0, 239, 68, 68],
  ];

  let r = 239;
  let g = 68;
  let b = 68;
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, r0, g0, b0] = stops[i];
    const [t1, r1, g1, b1] = stops[i + 1];
    if (t >= t0 && t <= t1) {
      const f = (t - t0) / (t1 - t0);
      r = Math.round(r0 + (r1 - r0) * f);
      g = Math.round(g0 + (g1 - g0) * f);
      b = Math.round(b0 + (b1 - b0) * f);
      break;
    }
  }

  const logVal = Math.log10(massKgM2);
  const frac = Math.abs(logVal - Math.round(logVal));
  if (frac < 0.032 && massKgM2 >= 0.8) {
    r = Math.min(255, r + 60);
    g = Math.min(255, g + 60);
    b = Math.min(255, b + 60);
  }

  const alpha = Math.round(THREE.MathUtils.clamp(0.18 + t * 0.74, 0, 0.92) * 255);
  return [r, g, b, alpha];
}

function createLabelSprite(
  text: string,
  borderColor = 'rgba(56, 189, 248, 0.55)',
  textColor = '#f1f5f9',
  scaleX = 10.5,
  scaleY = 2.1
): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 64;
  const ctx = canvas.getContext('2d')!;

  ctx.font = '600 22px Inter, Segoe UI, system-ui, sans-serif';
  const metrics = ctx.measureText(text);
  const boxW = Math.min(304, Math.max(96, metrics.width + 28));
  const boxH = 38;
  const x = (canvas.width - boxW) / 2;
  const y = (canvas.height - boxH) / 2;

  ctx.fillStyle = 'rgba(7, 13, 25, 0.84)';
  ctx.strokeStyle = borderColor;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(x, y, boxW, boxH, 8);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = textColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 1);

  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(scaleX, scaleY, 1);
  return sprite;
}

interface ChunkLodLevel {
  group: THREE.Group;
  geometry: THREE.PlaneGeometry;
  terrainMesh: THREE.Mesh;
  wireframeMesh: THREE.Mesh;
  isopachMesh: THREE.Mesh;
}

interface TerrainChunk {
  row: number;
  col: number;
  centerX: number;
  centerZ: number;
  widthKm: number;
  heightKm: number;
  box: THREE.Box3;
  root: THREE.Group;
  low: ChunkLodLevel;
  high: ChunkLodLevel | null;
  highBorderRawY: Float32Array | null;
  highBorderRawN: Float32Array | null;
  highEdgeMask: number;
  highLastUsedFrame: number;
  isHighActive: boolean;
  isVisible: boolean;
}

interface VolcanoMarkerEntry {
  group: THREE.Group;
  xKm: number;
  zKm: number;
}

export class VolcanicTerrain {
  public readonly group = new THREE.Group();
  public readonly chunksGroup = new THREE.Group();
  public readonly ventGlowMesh: THREE.Mesh;
  public readonly waterMesh: THREE.Mesh;
  public readonly landmarksGroup = new THREE.Group();
  public readonly regionalVolcanoesGroup = new THREE.Group();

  private readonly chunks: TerrainChunk[] = [];
  private readonly terrainMat: THREE.MeshStandardMaterial;
  private readonly wireMat: THREE.MeshBasicMaterial;
  private readonly isopachMat: THREE.ShaderMaterial;
  private readonly rangeRingsGroup = new THREE.Group();
  private readonly depositTexture: THREE.DataTexture;
  private readonly depositPixels: Uint8Array;
  private readonly nearDepositTexture: THREE.DataTexture;
  private readonly nearDepositPixels: Uint8Array;
  private readonly regionalVolcanoEntries: VolcanoMarkerEntry[] = [];

  private activePreset: VolcanoPreset;
  private activeDem: LoadedFullDem | LoadedDemTile | null = null;
  private verticalExaggeration = 2.4;
  private showIsopach = true;
  private showWireframe = false;
  private showLandmarks = true;
  private frameCounter = 0;

  // Cache keys to skip rebuilding all 256 chunks when switching volcanoes on the same unified full DEM
  private lastDemRef: LoadedFullDem | LoadedDemTile | null | undefined = undefined;
  private lastBuiltExag = -1;
  private lastFallbackPresetId: VolcanoMorphologyId | null = null;

  constructor(initialPreset: VolcanoPreset) {
    this.activePreset = initialPreset;

    this.terrainMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.9,
      metalness: 0.05,
    });

    this.wireMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      wireframe: true,
      transparent: true,
      opacity: 0.14,
      depthWrite: false,
    });

    // Dynamic DataTexture for full-GEBCO tephra isopach deposit heatmap
    this.depositPixels = new Uint8Array(DEPOSIT_GRID_RES * DEPOSIT_GRID_RES * 4);
    this.depositTexture = new THREE.DataTexture(
      this.depositPixels,
      DEPOSIT_GRID_RES,
      DEPOSIT_GRID_RES,
      THREE.RGBAFormat
    );
    this.depositTexture.magFilter = THREE.LinearFilter;
    this.depositTexture.minFilter = THREE.LinearFilter;
    this.depositTexture.needsUpdate = true;

    // Nested high-resolution 257x257 DataTexture for ±60 km near-vent isopach detail (468.75 m texels)
    this.nearDepositPixels = new Uint8Array(NEAR_DEPOSIT_GRID_RES * NEAR_DEPOSIT_GRID_RES * 4);
    this.nearDepositTexture = new THREE.DataTexture(
      this.nearDepositPixels,
      NEAR_DEPOSIT_GRID_RES,
      NEAR_DEPOSIT_GRID_RES,
      THREE.RGBAFormat
    );
    this.nearDepositTexture.magFilter = THREE.LinearFilter;
    this.nearDepositTexture.minFilter = THREE.LinearFilter;
    this.nearDepositTexture.wrapS = THREE.ClampToEdgeWrapping;
    this.nearDepositTexture.wrapT = THREE.ClampToEdgeWrapping;
    this.nearDepositTexture.needsUpdate = true;

    this.isopachMat = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.merge([
        THREE.UniformsLib.fog,
        {
          uRegionalMap: { value: this.depositTexture },
          uNearMap: { value: this.nearDepositTexture },
          uUseNear: { value: 0.0 },
          uVentXZ: { value: new THREE.Vector2(initialPreset.ventXKm, initialPreset.ventZKm) },
          uWorldWidthKm: { value: WORLD_WIDTH_KM },
          uWorldHeightKm: { value: WORLD_HEIGHT_KM },
          uNearHalfSpanKm: { value: NEAR_HALF_SPAN_KM },
          uNearBlendInnerKm: { value: NEAR_BLEND_INNER_KM },
        },
      ]),
      vertexShader: ISOPACH_VERTEX_SHADER,
      fragmentShader: ISOPACH_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      fog: true,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -3,
    });

    // Build unified 16x16 spatial chunk grid spanning the entire GEBCO region (2,608.35 x 2,783.0 km)
    const chunkW = WORLD_WIDTH_KM / CHUNK_COLS;
    const chunkH = WORLD_HEIGHT_KM / CHUNK_ROWS;

    for (let row = 0; row < CHUNK_ROWS; row++) {
      const centerZ = -HALF_WORLD_Z + (row + 0.5) * chunkH;
      for (let col = 0; col < CHUNK_COLS; col++) {
        const centerX = -HALF_WORLD_X + (col + 0.5) * chunkW;
        const root = new THREE.Group();
        root.position.set(centerX, 0, centerZ);

        const low = this.createLodLevel(centerX, centerZ, chunkW, chunkH, LOW_LOD_SEGS);
        root.add(low.group);
        this.chunksGroup.add(root);

        const box = new THREE.Box3(
          new THREE.Vector3(centerX - chunkW * 0.5, -2.5, centerZ - chunkH * 0.5),
          new THREE.Vector3(centerX + chunkW * 0.5, 20.0, centerZ + chunkH * 0.5)
        );

        this.chunks.push({
          row,
          col,
          centerX,
          centerZ,
          widthKm: chunkW,
          heightKm: chunkH,
          box,
          root,
          low,
          high: null,
          highBorderRawY: null,
          highBorderRawN: null,
          highEdgeMask: 0,
          highLastUsedFrame: 0,
          isHighActive: false,
          isVisible: true,
        });
      }
    }
    this.group.add(this.chunksGroup);

    // Translucent sea-level surface plane spanning the full GEBCO region (2 triangles)
    const waterGeom = new THREE.PlaneGeometry(WORLD_WIDTH_KM, WORLD_HEIGHT_KM);
    waterGeom.rotateX(-Math.PI / 2);
    const waterMat = new THREE.MeshStandardMaterial({
      color: initialPreset.waterColor,
      roughness: 0.24,
      metalness: 0.32,
      transparent: true,
      opacity: 0.8,
      depthWrite: false,
    });
    this.waterMesh = new THREE.Mesh(waterGeom, waterMat);
    this.waterMesh.renderOrder = 1;
    this.group.add(this.waterMesh);

    // Summit vent incandescent glow
    const glowGeom = new THREE.CircleGeometry(1.15, 32);
    glowGeom.rotateX(-Math.PI / 2);
    const glowMat = new THREE.MeshBasicMaterial({
      color: 0xff5a1f,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.ventGlowMesh = new THREE.Mesh(glowGeom, glowMat);
    this.ventGlowMesh.renderOrder = 4;
    this.group.add(this.ventGlowMesh);

    this.group.add(this.rangeRingsGroup);
    this.group.add(this.landmarksGroup);
    this.group.add(this.regionalVolcanoesGroup);

    this.rebuildMesh();
  }

  private createLodLevel(
    centerX: number,
    centerZ: number,
    chunkW: number,
    chunkH: number,
    segs: number
  ): ChunkLodLevel {
    const geom = new THREE.PlaneGeometry(chunkW, chunkH, segs, segs);
    geom.rotateX(-Math.PI / 2);

    const pos = geom.attributes.position as THREE.BufferAttribute;
    const uv = geom.attributes.uv as THREE.BufferAttribute;
    geom.setAttribute('color', new THREE.BufferAttribute(new Float32Array(pos.count * 3), 3));

    // Exact 1:1 full-GEBCO UV mapping onto depositTexture across every chunk
    for (let i = 0; i < pos.count; i++) {
      const wx = centerX + pos.getX(i);
      const wz = centerZ + pos.getZ(i);
      const u = (wx + HALF_WORLD_X) / WORLD_WIDTH_KM;
      const v = 1.0 - (wz + HALF_WORLD_Z) / WORLD_HEIGHT_KM;
      uv.setXY(i, u, v);
    }
    uv.needsUpdate = true;

    const group = new THREE.Group();

    const terrainMesh = new THREE.Mesh(geom, this.terrainMat);
    terrainMesh.receiveShadow = true;
    group.add(terrainMesh);

    const wireframeMesh = new THREE.Mesh(geom, this.wireMat);
    wireframeMesh.position.y = 0.05;
    wireframeMesh.visible = this.showWireframe;
    group.add(wireframeMesh);

    const isopachMesh = new THREE.Mesh(geom, this.isopachMat);
    isopachMesh.position.y = 0.09;
    isopachMesh.renderOrder = 2;
    isopachMesh.visible = this.showIsopach;
    group.add(isopachMesh);

    return { group, geometry: geom, terrainMesh, wireframeMesh, isopachMesh };
  }

  private populateChunkGeometry(
    chunk: TerrainChunk,
    lod: ChunkLodLevel,
    segs: number,
    storeBorderBackup: boolean
  ): void {
    const pos = lod.geometry.attributes.position as THREE.BufferAttribute;
    const norm = lod.geometry.attributes.normal as THREE.BufferAttribute;
    const colors = lod.geometry.attributes.color as THREE.BufferAttribute;

    const stride = segs + 1;
    const dx = chunk.widthKm / segs;
    const dz = chunk.heightKm / segs;
    const cx = chunk.centerX;
    const cz = chunk.centerZ;
    const exag = this.verticalExaggeration;
    const color = new THREE.Color();

    // Sample unified DEM height grid once per vertex (zero splicing!)
    const yGrid = new Float32Array(stride * stride);
    let minY = -2.0;
    let maxY = 2.0;

    for (let r = 0; r < stride; r++) {
      const rowOff = r * stride;
      const wz = cz - chunk.heightKm * 0.5 + r * dz;
      for (let c = 0; c < stride; c++) {
        const idx = rowOff + c;
        const wx = cx - chunk.widthKm * 0.5 + c * dx;
        const elevM = this.sampleElevationMeters(wx, wz);
        const y = metersToSceneY(elevM, exag);
        yGrid[idx] = y;
        pos.setY(idx, y);
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;

        elevationToRgb(elevM, color);
        colors.setXYZ(idx, color.r, color.g, color.b);
      }
    }

    // Compute exact global-continuous normals (sampling 1-cell halo outside borders -> zero chunk lighting seams!)
    const inv2Dx = 1 / (2 * dx);
    const inv2Dz = 1 / (2 * dz);

    for (let r = 0; r < stride; r++) {
      const rowOff = r * stride;
      const wz = cz - chunk.heightKm * 0.5 + r * dz;
      for (let c = 0; c < stride; c++) {
        const idx = rowOff + c;
        const wx = cx - chunk.widthKm * 0.5 + c * dx;

        const yL =
          c > 0
            ? yGrid[idx - 1]
            : metersToSceneY(this.sampleElevationMeters(wx - dx, wz), exag);
        const yR =
          c < segs
            ? yGrid[idx + 1]
            : metersToSceneY(this.sampleElevationMeters(wx + dx, wz), exag);
        const yU =
          r > 0
            ? yGrid[idx - stride]
            : metersToSceneY(this.sampleElevationMeters(wx, wz - dz), exag);
        const yD =
          r < segs
            ? yGrid[idx + stride]
            : metersToSceneY(this.sampleElevationMeters(wx, wz + dz), exag);

        const dydx = (yR - yL) * inv2Dx;
        const dydz = (yD - yU) * inv2Dz;
        const invLen = 1 / Math.sqrt(dydx * dydx + 1 + dydz * dydz);
        norm.setXYZ(idx, -dydx * invLen, invLen, -dydz * invLen);
      }
    }

    if (storeBorderBackup) {
      // Save un-stitched border Y & normals (4 edges * stride) for lossless dynamic LOD stitching
      const rawY = new Float32Array(4 * stride);
      const rawN = new Float32Array(4 * stride * 3);
      const copyEdge = (edgeSlot: number, getIdx: (k: number) => number) => {
        const yBase = edgeSlot * stride;
        const nBase = edgeSlot * stride * 3;
        for (let k = 0; k < stride; k++) {
          const vi = getIdx(k);
          rawY[yBase + k] = pos.getY(vi);
          rawN[nBase + k * 3] = norm.getX(vi);
          rawN[nBase + k * 3 + 1] = norm.getY(vi);
          rawN[nBase + k * 3 + 2] = norm.getZ(vi);
        }
      };
      copyEdge(0, (k) => k); // North (r = 0)
      copyEdge(1, (k) => segs * stride + k); // South (r = segs)
      copyEdge(2, (k) => k * stride); // West (c = 0)
      copyEdge(3, (k) => k * stride + segs); // East (c = segs)
      chunk.highBorderRawY = rawY;
      chunk.highBorderRawN = rawN;
      chunk.highEdgeMask = 0;
    }

    pos.needsUpdate = true;
    norm.needsUpdate = true;
    colors.needsUpdate = true;
    lod.geometry.computeBoundingSphere();

    if (segs === LOW_LOD_SEGS) {
      chunk.box.min.set(cx - chunk.widthKm * 0.5, minY - 0.5, cz - chunk.heightKm * 0.5);
      chunk.box.max.set(cx + chunk.widthKm * 0.5, maxY + 4.0, cz + chunk.heightKm * 0.5);
    } else {
      chunk.box.min.y = Math.min(chunk.box.min.y, minY - 0.5);
      chunk.box.max.y = Math.max(chunk.box.max.y, maxY + 4.0);
    }
  }

  /**
   * Watertight 5:1 edge-stitching on High-LOD (160x160) chunks bordering Low-LOD (32x32) chunks.
   * Aligns intermediate border vertices linearly onto the neighbor's coarse edge so there are ZERO
   * T-junction cracks or seams anywhere on the unified full-GEBCO mesh.
   */
  private applyHighEdgeStitch(chunk: TerrainChunk, targetMask: number): void {
    if (!chunk.high || !chunk.highBorderRawY || !chunk.highBorderRawN) return;
    if (chunk.highEdgeMask === targetMask) return;

    const pos = chunk.high.geometry.attributes.position as THREE.BufferAttribute;
    const norm = chunk.high.geometry.attributes.normal as THREE.BufferAttribute;
    const stride = HIGH_LOD_SEGS + 1;
    const rawY = chunk.highBorderRawY;
    const rawN = chunk.highBorderRawN;

    const stitchEdge = (edgeSlot: number, stitch: boolean, getIdx: (k: number) => number) => {
      const yBase = edgeSlot * stride;
      const nBase = edgeSlot * stride * 3;
      if (!stitch) {
        for (let k = 0; k < stride; k++) {
          const vi = getIdx(k);
          pos.setY(vi, rawY[yBase + k]);
          norm.setXYZ(vi, rawN[nBase + k * 3], rawN[nBase + k * 3 + 1], rawN[nBase + k * 3 + 2]);
        }
        return;
      }

      for (let k = 0; k < stride; k++) {
        const vi = getIdx(k);
        const rem = k % LOD_RATIO;
        if (rem === 0) {
          pos.setY(vi, rawY[yBase + k]);
          norm.setXYZ(vi, rawN[nBase + k * 3], rawN[nBase + k * 3 + 1], rawN[nBase + k * 3 + 2]);
        } else {
          const k0 = k - rem;
          const k1 = Math.min(HIGH_LOD_SEGS, k0 + LOD_RATIO);
          const f = rem / LOD_RATIO;
          const y = rawY[yBase + k0] + (rawY[yBase + k1] - rawY[yBase + k0]) * f;
          const nx = rawN[nBase + k0 * 3] + (rawN[nBase + k1 * 3] - rawN[nBase + k0 * 3]) * f;
          const ny = rawN[nBase + k0 * 3 + 1] + (rawN[nBase + k1 * 3 + 1] - rawN[nBase + k0 * 3 + 1]) * f;
          const nz = rawN[nBase + k0 * 3 + 2] + (rawN[nBase + k1 * 3 + 2] - rawN[nBase + k0 * 3 + 2]) * f;
          const invL = 1 / Math.max(1e-5, Math.hypot(nx, ny, nz));
          pos.setY(vi, y);
          norm.setXYZ(vi, nx * invL, ny * invL, nz * invL);
        }
      }
    };

    stitchEdge(0, (targetMask & EDGE_NORTH) !== 0, (k) => k);
    stitchEdge(1, (targetMask & EDGE_SOUTH) !== 0, (k) => HIGH_LOD_SEGS * stride + k);
    stitchEdge(2, (targetMask & EDGE_WEST) !== 0, (k) => k * stride);
    stitchEdge(3, (targetMask & EDGE_EAST) !== 0, (k) => k * stride + HIGH_LOD_SEGS);

    chunk.highEdgeMask = targetMask;
    pos.needsUpdate = true;
    norm.needsUpdate = true;
  }

  private ensureHighLodBuilt(chunk: TerrainChunk): void {
    if (chunk.high) return;
    const high = this.createLodLevel(
      chunk.centerX,
      chunk.centerZ,
      chunk.widthKm,
      chunk.heightKm,
      HIGH_LOD_SEGS
    );
    this.populateChunkGeometry(chunk, high, HIGH_LOD_SEGS, true);
    high.group.visible = false;
    chunk.root.add(high.group);
    chunk.high = high;
  }

  private disposeHighLod(chunk: TerrainChunk): void {
    if (!chunk.high) return;
    chunk.root.remove(chunk.high.group);
    chunk.high.geometry.dispose();
    chunk.high = null;
    chunk.highBorderRawY = null;
    chunk.highBorderRawN = null;
    chunk.highEdgeMask = 0;
    chunk.isHighActive = false;
  }

  public getVerticalExaggeration(): number {
    return this.verticalExaggeration;
  }

  public setVerticalExaggeration(value: number): void {
    this.verticalExaggeration = THREE.MathUtils.clamp(value, 1.0, 5.0);
    this.rebuildMesh();
  }

  public setIsopachVisible(visible: boolean): void {
    this.showIsopach = visible;
    for (const chunk of this.chunks) {
      chunk.low.isopachMesh.visible = visible;
      if (chunk.high) chunk.high.isopachMesh.visible = visible;
    }
  }

  public setWireframeVisible(visible: boolean): void {
    this.showWireframe = visible;
    for (const chunk of this.chunks) {
      chunk.low.wireframeMesh.visible = visible;
      if (chunk.high) chunk.high.wireframeMesh.visible = visible;
    }
  }

  public setLandmarksVisible(visible: boolean): void {
    this.showLandmarks = visible;
    this.landmarksGroup.visible = visible;
    this.regionalVolcanoesGroup.visible = visible;
  }

  public getActiveDem(): LoadedFullDem | LoadedDemTile | null {
    return this.activeDem;
  }

  public applyPreset(preset: VolcanoPreset, dem: LoadedFullDem | LoadedDemTile | null): void {
    this.activePreset = preset;
    this.activeDem = dem;
    this.rebuildMesh();
  }

  /**
   * Returns active volcano vent world coordinates [ventXKm, ventZKm] on the full GEBCO map.
   */
  public getVentWorldXZ(): [number, number] {
    return [this.activePreset.ventXKm, this.activePreset.ventZKm];
  }

  /**
   * Returns raw elevation in meters at full-GEBCO world coordinate (xKm, zKm).
   */
  public sampleElevationMeters(xKm: number, zKm: number): number {
    if (this.activeDem) {
      if (isFullDem(this.activeDem)) {
        return sampleDemMeters(this.activeDem, xKm, zKm);
      }
      return sampleDemMeters(
        this.activeDem,
        xKm - this.activePreset.ventXKm,
        zKm - this.activePreset.ventZKm
      );
    }
    return proceduralElevationMeters(
      xKm - this.activePreset.ventXKm,
      zKm - this.activePreset.ventZKm,
      this.activePreset.id
    );
  }

  /**
   * Returns true physical ground/water elevation in km ASL (independent of visual exaggeration).
   */
  public sampleGroundKmASL(xKm: number, zKm: number): number {
    return Math.max(this.sampleElevationMeters(xKm, zKm), 0) / 1000.0;
  }

  /**
   * Computes local true DEM elevation gradient (dElev/dx, dElev/dz) in km/km for gravity-driven PDC flow.
   */
  public sampleTerrainGradient(xKm: number, zKm: number): [number, number] {
    const h = 0.6;
    const gx = (this.sampleGroundKmASL(xKm + h, zKm) - this.sampleGroundKmASL(xKm - h, zKm)) / (2 * h);
    const gz = (this.sampleGroundKmASL(xKm, zKm + h) - this.sampleGroundKmASL(xKm, zKm - h)) / (2 * h);
    return [gx, gz];
  }

  /**
   * Converts true physical altitude (km ASL) at (xKm, zKm) to WebGL render Y coordinate.
   * Ensures exact ground contact on exaggerated terrain while keeping high umbrella clouds
   * smoothly aligned to true ASL altitude.
   */
  public altitudeKmASLToRenderY(xKm: number, zKm: number, altKmASL: number): number {
    const groundKm = this.sampleGroundKmASL(xKm, zKm);
    const surfaceY = this.sampleSurfaceY(xKm, zKm);
    const altAboveGround = Math.max(0, altKmASL - groundKm);
    const terrainBoost = Math.max(0, surfaceY - groundKm);
    return Math.max(surfaceY, altKmASL + terrainBoost * Math.exp(-altAboveGround / 6.0));
  }

  /**
   * Returns scene Y coordinate (in Three.js units) for ground/sea surface rendering at (xKm, zKm).
   */
  public sampleSurfaceY(xKm: number, zKm: number): number {
    const meters = this.sampleElevationMeters(xKm, zKm);
    const terrainY = metersToSceneY(meters, this.verticalExaggeration);
    return Math.max(terrainY, this.getWaterSurfaceY());
  }

  public getWaterSurfaceY(): number {
    return 0;
  }

  public getVentElevationKmASL(): number {
    return this.sampleGroundKmASL(this.activePreset.ventXKm, this.activePreset.ventZKm);
  }

  public getVentPosition(): THREE.Vector3 {
    const vx = this.activePreset.ventXKm;
    const vz = this.activePreset.ventZKm;
    const y = this.sampleSurfaceY(vx, vz);
    return new THREE.Vector3(vx, y + 0.06, vz);
  }

  /**
   * Returns currently visible terrain & ocean meshes for fast pointer raycasting.
   */
  public getRaycastTargets(): THREE.Object3D[] {
    const targets: THREE.Object3D[] = [];
    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      if (!chunk.isVisible) continue;
      if (chunk.isHighActive && chunk.high) {
        targets.push(chunk.high.terrainMesh);
      } else {
        targets.push(chunk.low.terrainMesh);
      }
    }
    targets.push(this.waterMesh);
    return targets;
  }

  /**
   * Updates chunk distance culling, seamless 5:1 High/Low LOD selection, edge stitching,
   * and distant marker culling so WebGL rendering stays fast while physics & exports capture the full region.
   */
  public updateRenderDistance(
    cameraPos: THREE.Vector3,
    renderDistanceKm: number
  ): { visibleChunks: number; highLodChunks: number; totalChunks: number } {
    this.frameCounter++;
    let visibleChunks = 0;
    let highLodChunks = 0;
    let cachedHighCount = 0;

    // 1. Determine chunk visibility & LOD tier from distance to chunk bounding box
    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      const dist = chunk.box.distanceToPoint(cameraPos);
      const visible = dist <= renderDistanceKm;
      chunk.isVisible = visible;
      chunk.root.visible = visible;

      if (!visible) {
        chunk.isHighActive = false;
        if (chunk.high) {
          chunk.high.group.visible = false;
          cachedHighCount++;
        }
        continue;
      }

      visibleChunks++;
      const wantHigh = dist <= Math.min(HIGH_LOD_DIST_KM, renderDistanceKm);
      if (wantHigh) {
        this.ensureHighLodBuilt(chunk);
        chunk.isHighActive = true;
        chunk.highLastUsedFrame = this.frameCounter;
        chunk.low.group.visible = false;
        chunk.high!.group.visible = true;
        highLodChunks++;
        cachedHighCount++;
      } else {
        chunk.isHighActive = false;
        chunk.low.group.visible = true;
        if (chunk.high) {
          chunk.high.group.visible = false;
          cachedHighCount++;
        }
      }
    }

    // 2. Watertight 5:1 edge stitching between High-LOD chunks and any Low-LOD neighbors
    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      if (!chunk.isVisible || !chunk.isHighActive) continue;

      let mask = 0;
      const r = chunk.row;
      const c = chunk.col;
      if (r > 0 && !this.chunks[(r - 1) * CHUNK_COLS + c].isHighActive) mask |= EDGE_NORTH;
      if (r < CHUNK_ROWS - 1 && !this.chunks[(r + 1) * CHUNK_COLS + c].isHighActive) mask |= EDGE_SOUTH;
      if (c > 0 && !this.chunks[r * CHUNK_COLS + (c - 1)].isHighActive) mask |= EDGE_WEST;
      if (c < CHUNK_COLS - 1 && !this.chunks[r * CHUNK_COLS + (c + 1)].isHighActive) mask |= EDGE_EAST;
      this.applyHighEdgeStitch(chunk, mask);
    }

    // 3. Bound VRAM by evicting least-recently-used inactive High-LOD chunks if over cache cap
    if (cachedHighCount > MAX_CACHED_HIGH_CHUNKS) {
      const inactive: TerrainChunk[] = [];
      for (const ch of this.chunks) {
        if (ch.high && !ch.isHighActive) inactive.push(ch);
      }
      inactive.sort((a, b) => a.highLastUsedFrame - b.highLastUsedFrame);
      let excess = cachedHighCount - MAX_CACHED_HIGH_CHUNKS;
      for (const ch of inactive) {
        if (excess <= 0) break;
        this.disposeHighLod(ch);
        excess--;
      }
    }

    // 4. Distance-cull range rings & landmarks cleanly
    const vx = this.activePreset.ventXKm;
    const vz = this.activePreset.ventZKm;
    const distToVent = Math.hypot(cameraPos.x - vx, cameraPos.y, cameraPos.z - vz);

    this.rangeRingsGroup.visible = distToVent <= renderDistanceKm + 320;
    if (this.showLandmarks) {
      this.landmarksGroup.visible = distToVent <= Math.min(renderDistanceKm + 150, 950);
      this.regionalVolcanoesGroup.visible = true;
      for (const entry of this.regionalVolcanoEntries) {
        const d = Math.hypot(cameraPos.x - entry.xKm, cameraPos.y, cameraPos.z - entry.zKm);
        entry.group.visible = d <= renderDistanceKm;
      }
    } else {
      this.landmarksGroup.visible = false;
      this.regionalVolcanoesGroup.visible = false;
    }

    return { visibleChunks, highLodChunks, totalChunks: this.chunks.length };
  }

  private rebuildMesh(): void {
    const isFull = this.activeDem !== null && isFullDem(this.activeDem);
    const needChunkRebuild =
      this.lastDemRef !== this.activeDem ||
      this.lastBuiltExag !== this.verticalExaggeration ||
      (!isFull && this.lastFallbackPresetId !== this.activePreset.id);

    if (needChunkRebuild) {
      for (const chunk of this.chunks) {
        this.disposeHighLod(chunk);
        this.populateChunkGeometry(chunk, chunk.low, LOW_LOD_SEGS, false);
        chunk.low.group.visible = true;
      }
      this.lastDemRef = this.activeDem;
      this.lastBuiltExag = this.verticalExaggeration;
      this.lastFallbackPresetId = this.activePreset.id;
    }

    // Sea surface plane
    this.waterMesh.visible = true;
    this.waterMesh.position.y = this.getWaterSurfaceY();
    (this.waterMesh.material as THREE.MeshStandardMaterial).color.setHex(
      this.activePreset.waterColor
    );

    const ventPos = this.getVentPosition();
    this.ventGlowMesh.position.set(ventPos.x, ventPos.y + 0.08, ventPos.z);
    (this.isopachMat.uniforms.uVentXZ.value as THREE.Vector2).set(
      this.activePreset.ventXKm,
      this.activePreset.ventZKm
    );

    this.rebuildRangeRings();
    this.rebuildLandmarks();
    this.rebuildRegionalVolcanoMarkers();
  }

  private rebuildRangeRings(): void {
    while (this.rangeRingsGroup.children.length > 0) {
      const child = this.rangeRingsGroup.children.pop()!;
      if (child instanceof THREE.Line) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }

    const vx = this.activePreset.ventXKm;
    const vz = this.activePreset.ventZKm;
    const radii = [25, 75, 150, 300];
    for (const radius of radii) {
      const pts: THREE.Vector3[] = [];
      const steps = 128;
      for (let i = 0; i <= steps; i++) {
        const theta = (i / steps) * Math.PI * 2;
        const x = THREE.MathUtils.clamp(vx + Math.cos(theta) * radius, -HALF_WORLD_X, HALF_WORLD_X);
        const z = THREE.MathUtils.clamp(vz + Math.sin(theta) * radius, -HALF_WORLD_Z, HALF_WORLD_Z);
        const y = this.sampleSurfaceY(x, z) + 0.18;
        pts.push(new THREE.Vector3(x, y, z));
      }
      const ringGeom = new THREE.BufferGeometry().setFromPoints(pts);
      const ringMat = new THREE.LineBasicMaterial({
        color: 0x94a3b8,
        transparent: true,
        opacity: radius <= 75 ? 0.30 : 0.20,
      });
      this.rangeRingsGroup.add(new THREE.Line(ringGeom, ringMat));
    }
  }

  private rebuildLandmarks(): void {
    while (this.landmarksGroup.children.length > 0) {
      const child = this.landmarksGroup.children.pop()!;
      child.traverse((obj) => {
        if (obj instanceof THREE.Mesh || obj instanceof THREE.Line) {
          obj.geometry.dispose();
          (obj.material as THREE.Material).dispose();
        } else if (obj instanceof THREE.Sprite) {
          obj.material.map?.dispose();
          obj.material.dispose();
        }
      });
    }

    const vx = this.activePreset.ventXKm;
    const vz = this.activePreset.ventZKm;

    for (const lm of this.activePreset.landmarks) {
      const wx = vx + lm.xKm;
      const wz = vz + lm.zKm;
      const baseY = this.sampleSurfaceY(wx, wz);
      const pinTopY = baseY + 2.6;

      const lineGeom = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(wx, baseY + 0.1, wz),
        new THREE.Vector3(wx, pinTopY, wz),
      ]);
      const lineMat = new THREE.LineBasicMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.72,
      });
      this.landmarksGroup.add(new THREE.Line(lineGeom, lineMat));

      const dotGeom = new THREE.SphereGeometry(0.32, 10, 10);
      const dotMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
      const dot = new THREE.Mesh(dotGeom, dotMat);
      dot.position.set(wx, baseY + 0.2, wz);
      this.landmarksGroup.add(dot);

      const sprite = createLabelSprite(lm.name);
      sprite.position.set(wx, pinTopY + 1.15, wz);
      this.landmarksGroup.add(sprite);
    }
  }

  private rebuildRegionalVolcanoMarkers(): void {
    while (this.regionalVolcanoesGroup.children.length > 0) {
      const child = this.regionalVolcanoesGroup.children.pop()!;
      child.traverse((obj) => {
        if (obj instanceof THREE.Mesh || obj instanceof THREE.Line) {
          obj.geometry.dispose();
          (obj.material as THREE.Material).dispose();
        } else if (obj instanceof THREE.Sprite) {
          obj.material.map?.dispose();
          obj.material.dispose();
        }
      });
    }
    this.regionalVolcanoEntries.length = 0;

    for (const preset of PHILIPPINE_VOLCANO_PRESETS) {
      if (preset.id === this.activePreset.id) continue;
      const wx = preset.ventXKm;
      const wz = preset.ventZKm;
      const baseY = this.sampleSurfaceY(wx, wz);

      const markerGroup = new THREE.Group();
      const coneGeom = new THREE.ConeGeometry(2.6, 4.5, 4);
      const coneMat = new THREE.MeshBasicMaterial({
        color: 0xf97316,
        transparent: true,
        opacity: 0.82,
      });
      const cone = new THREE.Mesh(coneGeom, coneMat);
      cone.position.set(wx, baseY + 2.2, wz);
      markerGroup.add(cone);

      const sprite = createLabelSprite(
        preset.name,
        'rgba(249, 115, 22, 0.65)',
        '#fed7aa',
        26.0,
        5.2
      );
      sprite.position.set(wx, baseY + 9.5, wz);
      markerGroup.add(sprite);

      this.regionalVolcanoesGroup.add(markerGroup);
      this.regionalVolcanoEntries.push({ group: markerGroup, xKm: wx, zKm: wz });
    }
  }

  public updateIsopachTexture(
    depositGrid: Float32Array,
    nearDepositGrid?: Float32Array | null
  ): void {
    for (let gz = 0; gz < DEPOSIT_GRID_RES; gz++) {
      const texRow = DEPOSIT_GRID_RES - 1 - gz;
      for (let gx = 0; gx < DEPOSIT_GRID_RES; gx++) {
        const mass = depositGrid[gz * DEPOSIT_GRID_RES + gx];
        const [r, g, b, a] = depositToRGBA(mass);
        const offset = (texRow * DEPOSIT_GRID_RES + gx) * 4;
        this.depositPixels[offset] = r;
        this.depositPixels[offset + 1] = g;
        this.depositPixels[offset + 2] = b;
        this.depositPixels[offset + 3] = a;
      }
    }
    this.depositTexture.needsUpdate = true;

    if (nearDepositGrid) {
      for (let gz = 0; gz < NEAR_DEPOSIT_GRID_RES; gz++) {
        const texRow = NEAR_DEPOSIT_GRID_RES - 1 - gz;
        const rowOff = gz * NEAR_DEPOSIT_GRID_RES;
        for (let gx = 0; gx < NEAR_DEPOSIT_GRID_RES; gx++) {
          const mass = nearDepositGrid[rowOff + gx];
          const [r, g, b, a] = depositToRGBA(mass);
          const offset = (texRow * NEAR_DEPOSIT_GRID_RES + gx) * 4;
          this.nearDepositPixels[offset] = r;
          this.nearDepositPixels[offset + 1] = g;
          this.nearDepositPixels[offset + 2] = b;
          this.nearDepositPixels[offset + 3] = a;
        }
      }
      this.nearDepositTexture.needsUpdate = true;
      (this.isopachMat.uniforms.uVentXZ.value as THREE.Vector2).set(
        this.activePreset.ventXKm,
        this.activePreset.ventZKm
      );
      this.isopachMat.uniforms.uUseNear.value = 1.0;
    } else {
      this.isopachMat.uniforms.uUseNear.value = 0.0;
    }
  }

  public updateVentPulse(elapsedSec: number, eruptionIntensity: number): void {
    const mat = this.ventGlowMesh.material as THREE.MeshBasicMaterial;
    const pulse = 0.55 + 0.35 * Math.sin(elapsedSec * 3.8);
    mat.opacity = THREE.MathUtils.clamp(pulse * eruptionIntensity, 0.08, 0.9);
  }
}
