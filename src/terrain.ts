import * as THREE from 'three';
import {
  DEPOSIT_GRID_RES,
  VolcanoMorphologyId,
  VolcanoPreset,
  WORLD_SIZE_KM,
} from './types';
import { LoadedDemTile, sampleDemMeters } from './demLoader';

/**
 * Deterministic 2D value noise (used as procedural fallback if DEM tile is unavailable).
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

/**
 * Fallback procedural elevation in meters if GEBCO tile has not loaded yet.
 */
function proceduralElevationMeters(
  xKm: number,
  zKm: number,
  morphology: VolcanoMorphologyId
): number {
  const r = Math.hypot(xKm, zKm);
  switch (morphology) {
    case 'mayon':
      return Math.max(-120, 2400 * Math.exp(-Math.pow(r / 10.5, 1.55)) - (xKm + zKm > 18 ? 220 : 0));
    case 'taal': {
      const island = 310 * Math.exp(-(r * r) / 7.5);
      const caldera = Math.hypot(xKm / 9.8, (zKm - 0.8) / 11.4);
      const lake = caldera < 1.15 ? -20 : 280;
      return island + lake;
    }
    case 'pinatubo':
      return Math.max(-150, 1480 * Math.exp(-(r * r) / 140) + 350 * fbm(xKm * 0.05, zKm * 0.05, 3));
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
 * Positive elevations scale linearly by verticalExaggeration; submarine bathymetry
 * is smoothly compressed beneath sea level (y = 0) so coastlines stay crisp.
 */
function metersToSceneY(elevMeters: number, verticalExaggeration: number): number {
  if (elevMeters >= 0) {
    return (elevMeters / 1000) * verticalExaggeration;
  }
  // Smooth bathymetric depth compression (max ~1.2 units below sea level)
  return -1.2 * (1 - Math.exp(elevMeters / 900));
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

function createLabelSprite(text: string): THREE.Sprite {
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
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(x, y, boxW, boxH, 8);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = '#f1f5f9';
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
  sprite.scale.set(10.5, 2.1, 1);
  return sprite;
}

export class VolcanicTerrain {
  public readonly group = new THREE.Group();
  public readonly terrainMesh: THREE.Mesh;
  public readonly wireframeMesh: THREE.Mesh;
  public readonly isopachMesh: THREE.Mesh;
  public readonly ventGlowMesh: THREE.Mesh;
  public readonly waterMesh: THREE.Mesh;
  public readonly landmarksGroup = new THREE.Group();

  private readonly geometry: THREE.PlaneGeometry;
  private readonly rangeRingsGroup = new THREE.Group();
  private readonly depositTexture: THREE.DataTexture;
  private readonly depositPixels: Uint8Array;

  private activePreset: VolcanoPreset;
  private activeDem: LoadedDemTile | null = null;
  private verticalExaggeration = 2.4;

  constructor(initialPreset: VolcanoPreset) {
    this.activePreset = initialPreset;

    // 256x256 segments = 257x257 vertices, matching 15 arc-sec GEBCO DEM resolution 1:1
    const segments = 256;
    this.geometry = new THREE.PlaneGeometry(WORLD_SIZE_KM, WORLD_SIZE_KM, segments, segments);
    this.geometry.rotateX(-Math.PI / 2);

    const pos = this.geometry.attributes.position as THREE.BufferAttribute;
    this.geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(pos.count * 3), 3));

    const terrainMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.9,
      metalness: 0.05,
    });
    this.terrainMesh = new THREE.Mesh(this.geometry, terrainMat);
    this.terrainMesh.receiveShadow = true;
    this.group.add(this.terrainMesh);

    const wireMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      wireframe: true,
      transparent: true,
      opacity: 0.14,
      depthWrite: false,
    });
    this.wireframeMesh = new THREE.Mesh(this.geometry, wireMat);
    this.wireframeMesh.position.y = 0.04;
    this.wireframeMesh.visible = false;
    this.group.add(this.wireframeMesh);

    // Translucent sea-level / caldera lake surface plane
    const waterGeom = new THREE.PlaneGeometry(WORLD_SIZE_KM, WORLD_SIZE_KM);
    waterGeom.rotateX(-Math.PI / 2);
    const waterMat = new THREE.MeshStandardMaterial({
      color: initialPreset.waterColor,
      roughness: 0.22,
      metalness: 0.35,
      transparent: true,
      opacity: 0.8,
    });
    this.waterMesh = new THREE.Mesh(waterGeom, waterMat);
    this.group.add(this.waterMesh);

    // Dynamic DataTexture for tephra isopach deposit heatmap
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

    const isopachMat = new THREE.MeshBasicMaterial({
      map: this.depositTexture,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });
    this.isopachMesh = new THREE.Mesh(this.geometry, isopachMat);
    this.isopachMesh.position.y = 0.07;
    this.group.add(this.isopachMesh);

    // Summit vent incandescent glow
    const glowGeom = new THREE.CircleGeometry(1.05, 32);
    glowGeom.rotateX(-Math.PI / 2);
    const glowMat = new THREE.MeshBasicMaterial({
      color: 0xff5a1f,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.ventGlowMesh = new THREE.Mesh(glowGeom, glowMat);
    this.group.add(this.ventGlowMesh);

    this.group.add(this.rangeRingsGroup);
    this.group.add(this.landmarksGroup);

    this.rebuildMesh();
  }

  public getVerticalExaggeration(): number {
    return this.verticalExaggeration;
  }

  public setVerticalExaggeration(value: number): void {
    this.verticalExaggeration = THREE.MathUtils.clamp(value, 1.0, 5.0);
    this.rebuildMesh();
  }

  public applyPreset(preset: VolcanoPreset, demTile: LoadedDemTile | null): void {
    this.activePreset = preset;
    this.activeDem = demTile;
    this.rebuildMesh();
  }

  /**
   * Returns raw elevation in meters at (xKm, zKm) from GEBCO DEM (or procedural fallback).
   */
  public sampleElevationMeters(xKm: number, zKm: number): number {
    if (this.activeDem) {
      return sampleDemMeters(this.activeDem, xKm, zKm);
    }
    return proceduralElevationMeters(xKm, zKm, this.activePreset.id);
  }

  /**
   * Returns true physical ground/water elevation in km ASL (independent of visual exaggeration).
   */
  public sampleGroundKmASL(xKm: number, zKm: number): number {
    const waterM = this.activePreset.id === 'taal' ? 4 : 0;
    return Math.max(this.sampleElevationMeters(xKm, zKm), waterM) / 1000.0;
  }

  /**
   * Computes local true DEM elevation gradient (dElev/dx, dElev/dz) in km/km for gravity-driven PDC flow.
   */
  public sampleTerrainGradient(xKm: number, zKm: number): [number, number] {
    const h = 0.45; // ~1 GEBCO cell step in km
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
    // Taal Lake sits ~2.5 m above MSL in GEBCO; coastal seas sit at 0 m MSL
    const waterM = this.activePreset.id === 'taal' ? 4 : 0;
    return metersToSceneY(waterM, this.verticalExaggeration);
  }

  public getVentElevationKmASL(): number {
    return this.sampleGroundKmASL(0, 0);
  }

  public getVentPosition(): THREE.Vector3 {
    const y = this.sampleSurfaceY(0, 0);
    return new THREE.Vector3(0, y + 0.06, 0);
  }

  private rebuildMesh(): void {
    const pos = this.geometry.attributes.position as THREE.BufferAttribute;
    const colors = this.geometry.attributes.color as THREE.BufferAttribute;
    const waterM = this.activePreset.id === 'taal' ? 4 : 0;

    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      const elevM = this.sampleElevationMeters(x, z);
      const y = metersToSceneY(elevM, this.verticalExaggeration);
      pos.setY(i, y);

      const baseColor = new THREE.Color();
      if (elevM <= waterM) {
        // Bathymetric seabed gradient (shallow turquoise shelf -> deep abyssal navy)
        const depthT = THREE.MathUtils.clamp(-elevM / 1800, 0, 1);
        baseColor.setRGB(
          THREE.MathUtils.lerp(0.08, 0.02, depthT),
          THREE.MathUtils.lerp(0.22, 0.06, depthT),
          THREE.MathUtils.lerp(0.28, 0.13, depthT)
        );
      } else if (elevM < 45) {
        // Coastal plains & sandy/alluvial shoreline
        baseColor.setRGB(0.14, 0.21, 0.16);
      } else if (elevM < 450) {
        // Lowland tropical valleys & agricultural plains
        baseColor.setRGB(0.12, 0.22, 0.14);
      } else if (elevM < 1200) {
        // Volcanic montane rainforest slopes
        baseColor.setRGB(0.16, 0.25, 0.17);
      } else if (elevM < 1850) {
        // Upper volcanic rock & sparse alpine scrub
        baseColor.setRGB(0.27, 0.26, 0.24);
      } else {
        // High summit basalt & tephra cone
        baseColor.setRGB(0.36, 0.34, 0.33);
      }

      // Subtle topographic contour lines every 250 m on land
      if (elevM > waterM + 10) {
        const contourMod = elevM % 250;
        if (contourMod < 14 || contourMod > 236) {
          baseColor.multiplyScalar(1.14);
        }
      }

      colors.setXYZ(i, baseColor.r, baseColor.g, baseColor.b);
    }

    pos.needsUpdate = true;
    colors.needsUpdate = true;
    this.geometry.computeVertexNormals();

    // Sea / lake surface plane
    this.waterMesh.visible = true;
    this.waterMesh.position.y = this.getWaterSurfaceY();
    (this.waterMesh.material as THREE.MeshStandardMaterial).color.setHex(
      this.activePreset.waterColor
    );

    const ventPos = this.getVentPosition();
    this.ventGlowMesh.position.set(ventPos.x, ventPos.y + 0.08, ventPos.z);

    this.rebuildRangeRings();
    this.rebuildLandmarks();
  }

  private rebuildRangeRings(): void {
    while (this.rangeRingsGroup.children.length > 0) {
      const child = this.rangeRingsGroup.children.pop()!;
      if (child instanceof THREE.Line) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }

    const radii = [15, 30, 50];
    for (const radius of radii) {
      const pts: THREE.Vector3[] = [];
      const steps = 128;
      for (let i = 0; i <= steps; i++) {
        const theta = (i / steps) * Math.PI * 2;
        const x = Math.cos(theta) * radius;
        const z = Math.sin(theta) * radius;
        const y = this.sampleSurfaceY(x, z) + 0.14;
        pts.push(new THREE.Vector3(x, y, z));
      }
      const ringGeom = new THREE.BufferGeometry().setFromPoints(pts);
      const ringMat = new THREE.LineBasicMaterial({
        color: 0x94a3b8,
        transparent: true,
        opacity: 0.25,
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

    for (const lm of this.activePreset.landmarks) {
      const baseY = this.sampleSurfaceY(lm.xKm, lm.zKm);
      const pinTopY = baseY + 2.6;

      const lineGeom = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(lm.xKm, baseY + 0.1, lm.zKm),
        new THREE.Vector3(lm.xKm, pinTopY, lm.zKm),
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
      dot.position.set(lm.xKm, baseY + 0.2, lm.zKm);
      this.landmarksGroup.add(dot);

      const sprite = createLabelSprite(lm.name);
      sprite.position.set(lm.xKm, pinTopY + 1.15, lm.zKm);
      this.landmarksGroup.add(sprite);
    }
  }

  public updateIsopachTexture(depositGrid: Float32Array): void {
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
  }

  public updateVentPulse(elapsedSec: number, eruptionIntensity: number): void {
    const mat = this.ventGlowMesh.material as THREE.MeshBasicMaterial;
    const pulse = 0.55 + 0.35 * Math.sin(elapsedSec * 3.8);
    mat.opacity = THREE.MathUtils.clamp(pulse * eruptionIntensity, 0.08, 0.9);
  }
}
