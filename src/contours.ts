import * as THREE from 'three';
import {
  DEPOSIT_GRID_RES,
  NEAR_DEPOSIT_GRID_RES,
  NEAR_DEPOSIT_SPAN_KM,
  WORLD_HEIGHT_KM,
  WORLD_WIDTH_KM,
} from './types';

export interface ContourLevelSpec {
  /** Threshold in kg/m^2 */
  valueKgM2: number;
  label: string;
  colorHex: number;
}

export const CONTOUR_LEVELS: ContourLevelSpec[] = [
  { valueKgM2: 0.5, label: '0.5 kg/m² (0.5 mm)', colorHex: 0x38bdf8 },
  { valueKgM2: 2, label: '2 kg/m² (2 mm)', colorHex: 0x22d3ee },
  { valueKgM2: 10, label: '10 kg/m² (1 cm)', colorHex: 0xfacc15 },
  { valueKgM2: 50, label: '50 kg/m² (5 cm)', colorHex: 0xfb923c },
  { valueKgM2: 150, label: '150 kg/m² (15 cm)', colorHex: 0xf97316 },
  { valueKgM2: 400, label: '400 kg/m² (40 cm)', colorHex: 0xef4444 },
];

const HALF_WORLD_X = WORLD_WIDTH_KM * 0.5;
const HALF_WORLD_Z = WORLD_HEIGHT_KM * 0.5;
const NEAR_HALF_SPAN_KM = NEAR_DEPOSIT_SPAN_KM * 0.5; // 60.0 km
const NEAR_BLEND_INNER_KM = NEAR_HALF_SPAN_KM - 6.0; // 54.0 km (smooth blend across [54, 60] km)
const NEAR_CONTOUR_CUTOFF_KM = NEAR_HALF_SPAN_KM - 3.0; // 57.0 km seam midpoint for regional vs near contours

/**
 * Bilinearly samples a full-GEBCO DEPOSIT_GRID_RES x DEPOSIT_GRID_RES deposit grid (kg/m^2)
 * at full-GEBCO world coordinate (xKm, zKm).
 */
export function sampleDepositGrid(grid: Float32Array, xKm: number, zKm: number): number {
  const maxIdx = DEPOSIT_GRID_RES - 1;
  const fx = ((xKm + HALF_WORLD_X) / WORLD_WIDTH_KM) * maxIdx;
  const fz = ((zKm + HALF_WORLD_Z) / WORLD_HEIGHT_KM) * maxIdx;
  if (fx < 0 || fx > maxIdx || fz < 0 || fz > maxIdx) return 0;

  const x0 = Math.floor(fx);
  const z0 = Math.floor(fz);
  const x1 = Math.min(maxIdx, x0 + 1);
  const z1 = Math.min(maxIdx, z0 + 1);
  const tx = fx - x0;
  const tz = fz - z0;

  const v00 = grid[z0 * DEPOSIT_GRID_RES + x0];
  const v10 = grid[z0 * DEPOSIT_GRID_RES + x1];
  const v01 = grid[z1 * DEPOSIT_GRID_RES + x0];
  const v11 = grid[z1 * DEPOSIT_GRID_RES + x1];

  const top = v00 + (v10 - v00) * tx;
  const bottom = v01 + (v11 - v01) * tx;
  return top + (bottom - top) * tz;
}

/**
 * Bilinearly samples a NEAR_DEPOSIT_GRID_RES x NEAR_DEPOSIT_GRID_RES high-resolution near-vent
 * deposit grid (468.75 m cells, ±60 km centered on [ventXKm, ventZKm]) at world (xKm, zKm).
 */
export function sampleNearDepositGrid(
  nearGrid: Float32Array,
  ventXKm: number,
  ventZKm: number,
  xKm: number,
  zKm: number
): number {
  const maxIdx = NEAR_DEPOSIT_GRID_RES - 1;
  const fx = ((xKm - ventXKm + NEAR_HALF_SPAN_KM) / NEAR_DEPOSIT_SPAN_KM) * maxIdx;
  const fz = ((zKm - ventZKm + NEAR_HALF_SPAN_KM) / NEAR_DEPOSIT_SPAN_KM) * maxIdx;
  if (fx < 0 || fx > maxIdx || fz < 0 || fz > maxIdx) return 0;

  const x0 = Math.floor(fx);
  const z0 = Math.floor(fz);
  const x1 = Math.min(maxIdx, x0 + 1);
  const z1 = Math.min(maxIdx, z0 + 1);
  const tx = fx - x0;
  const tz = fz - z0;

  const row0 = z0 * NEAR_DEPOSIT_GRID_RES;
  const row1 = z1 * NEAR_DEPOSIT_GRID_RES;
  const v00 = nearGrid[row0 + x0];
  const v10 = nearGrid[row0 + x1];
  const v01 = nearGrid[row1 + x0];
  const v11 = nearGrid[row1 + x1];

  const top = v00 + (v10 - v00) * tx;
  const bottom = v01 + (v11 - v01) * tx;
  return top + (bottom - top) * tz;
}

/**
 * Unified nested bilinear sampler:
 *  - Inside ±54 km of [ventXKm, ventZKm]: returns 468.75 m near-vent bilinear sample.
 *  - Across [54 km, 60 km]: C1-smooth Hermite blend from near grid into regional 385x385 grid.
 *  - Outside ±60 km (or when nearGrid is absent): returns full-GEBCO regional bilinear sample.
 */
export function sampleNestedDepositGrid(
  regionalGrid: Float32Array,
  nearGrid: Float32Array | null | undefined,
  ventXKm: number,
  ventZKm: number,
  xKm: number,
  zKm: number
): number {
  if (!nearGrid) {
    return sampleDepositGrid(regionalGrid, xKm, zKm);
  }
  const dInf = Math.max(Math.abs(xKm - ventXKm), Math.abs(zKm - ventZKm));
  if (dInf <= NEAR_BLEND_INNER_KM) {
    return sampleNearDepositGrid(nearGrid, ventXKm, ventZKm, xKm, zKm);
  }
  if (dInf >= NEAR_HALF_SPAN_KM) {
    return sampleDepositGrid(regionalGrid, xKm, zKm);
  }
  const nearVal = sampleNearDepositGrid(nearGrid, ventXKm, ventZKm, xKm, zKm);
  const regVal = sampleDepositGrid(regionalGrid, xKm, zKm);
  const t = (dInf - NEAR_BLEND_INNER_KM) / (NEAR_HALF_SPAN_KM - NEAR_BLEND_INNER_KM);
  const s = t * t * (3.0 - 2.0 * t);
  return nearVal * (1.0 - s) + regVal * s;
}

/**
 * Marching Squares lookup table mapping 4-bit corner case (0..15) to pairs of edge indices:
 *   Edge 0: Top    (v00 -> v10)
 *   Edge 1: Right  (v10 -> v11)
 *   Edge 2: Bottom (v11 -> v01)
 *   Edge 3: Left   (v01 -> v00)
 */
const MS_EDGE_TABLE: Record<number, Array<[number, number]>> = {
  1: [[3, 2]],
  2: [[2, 1]],
  3: [[3, 1]],
  4: [[0, 1]],
  5: [
    [3, 0],
    [2, 1],
  ],
  6: [[0, 2]],
  7: [[3, 0]],
  8: [[3, 0]],
  9: [[0, 2]],
  10: [
    [0, 1],
    [3, 2],
  ],
  11: [[0, 1]],
  12: [[3, 1]],
  13: [[2, 1]],
  14: [[3, 2]],
};

function createContourBadge(text: string, colorHex: number): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 44;
  const ctx = canvas.getContext('2d')!;
  const hex = `#${colorHex.toString(16).padStart(6, '0')}`;

  ctx.fillStyle = 'rgba(7, 13, 25, 0.88)';
  ctx.strokeStyle = hex;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(10, 6, 140, 32, 8);
  ctx.fill();
  ctx.stroke();

  ctx.font = '700 17px Inter, Segoe UI, system-ui, sans-serif';
  ctx.fillStyle = hex;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 80, 23);

  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(6.4, 1.75, 1);
  return sprite;
}

/**
 * Generates and renders crisp 3D Marching Squares isopach contour lines draped over the full GEBCO DEM.
 */
export class IsopachContourOverlay {
  public readonly group = new THREE.Group();
  private readonly levelsGroup = new THREE.Group();
  private readonly labelsGroup = new THREE.Group();

  constructor() {
    this.group.add(this.levelsGroup);
    this.group.add(this.labelsGroup);
  }

  public clear(): void {
    while (this.levelsGroup.children.length > 0) {
      const child = this.levelsGroup.children.pop()!;
      if (child instanceof THREE.LineSegments) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }
    while (this.labelsGroup.children.length > 0) {
      const child = this.labelsGroup.children.pop()!;
      if (child instanceof THREE.Sprite) {
        child.material.map?.dispose();
        child.material.dispose();
      }
    }
  }

  public update(
    depositGrid: Float32Array,
    sampleSurfaceY: (xKm: number, zKm: number) => number,
    ventXZ: [number, number] = [0, 0],
    levels: ContourLevelSpec[] = CONTOUR_LEVELS,
    nearDepositGrid?: Float32Array | null
  ): void {
    this.clear();
    if (!this.group.visible) return;

    const n = DEPOSIT_GRID_RES;
    const cellXKm = WORLD_WIDTH_KM / (n - 1);
    const cellZKm = WORLD_HEIGHT_KM / (n - 1);
    const [ventX, ventZ] = ventXZ;

    const nNear = NEAR_DEPOSIT_GRID_RES;
    const nearCellKm = NEAR_DEPOSIT_SPAN_KM / (nNear - 1);
    const nearOriginX = ventX - NEAR_HALF_SPAN_KM;
    const nearOriginZ = ventZ - NEAR_HALF_SPAN_KM;
    const hasNear = Boolean(nearDepositGrid);

    const interpGridEdge = (
      edge: number,
      originX: number,
      originZ: number,
      cX: number,
      cZ: number,
      gx: number,
      gz: number,
      v00: number,
      v10: number,
      v11: number,
      v01: number,
      threshold: number
    ): [number, number] => {
      const x0 = originX + gx * cX;
      const z0 = originZ + gz * cZ;
      const frac = (a: number, b: number) => {
        const denom = b - a;
        if (Math.abs(denom) < 1e-6) return 0.5;
        return THREE.MathUtils.clamp((threshold - a) / denom, 0, 1);
      };

      switch (edge) {
        case 0: // Top: (x0, z0) -> (x0+cX, z0)
          return [x0 + frac(v00, v10) * cX, z0];
        case 1: // Right: (x0+cX, z0) -> (x0+cX, z0+cZ)
          return [x0 + cX, z0 + frac(v10, v11) * cZ];
        case 2: // Bottom: (x0, z0+cZ) -> (x0+cX, z0+cZ)
          return [x0 + frac(v01, v11) * cX, z0 + cZ];
        default: // Left: (x0, z0) -> (x0, z0+cZ)
          return [x0, z0 + frac(v00, v01) * cZ];
      }
    };

    for (const level of levels) {
      const thr = level.valueKgM2;
      const positions: number[] = [];

      // Track furthest point from active vent for clean non-overlapping contour label placement
      let bestLabelX = ventX;
      let bestLabelZ = ventZ;
      let bestDistSq = -1;

      // 1. Regional 385x385 Marching Squares (outside the near-vent nest when nearDepositGrid is provided)
      for (let gz = 0; gz < n - 1; gz++) {
        const row0 = gz * n;
        const row1 = (gz + 1) * n;
        const czKm = -HALF_WORLD_Z + (gz + 0.5) * cellZKm;
        const inNearZ = hasNear && Math.abs(czKm - ventZ) < NEAR_CONTOUR_CUTOFF_KM;
        for (let gx = 0; gx < n - 1; gx++) {
          if (inNearZ) {
            const cxKm = -HALF_WORLD_X + (gx + 0.5) * cellXKm;
            if (Math.abs(cxKm - ventX) < NEAR_CONTOUR_CUTOFF_KM) continue;
          }

          const v00 = depositGrid[row0 + gx];
          const v10 = depositGrid[row0 + gx + 1];
          const v11 = depositGrid[row1 + gx + 1];
          const v01 = depositGrid[row1 + gx];

          const mask =
            (v00 >= thr ? 8 : 0) |
            (v10 >= thr ? 4 : 0) |
            (v11 >= thr ? 2 : 0) |
            (v01 >= thr ? 1 : 0);

          if (mask === 0 || mask === 15) continue;
          const pairs = MS_EDGE_TABLE[mask];
          if (!pairs) continue;

          for (const [eA, eB] of pairs) {
            const [ax, az] = interpGridEdge(
              eA,
              -HALF_WORLD_X,
              -HALF_WORLD_Z,
              cellXKm,
              cellZKm,
              gx,
              gz,
              v00,
              v10,
              v11,
              v01,
              thr
            );
            const [bx, bz] = interpGridEdge(
              eB,
              -HALF_WORLD_X,
              -HALF_WORLD_Z,
              cellXKm,
              cellZKm,
              gx,
              gz,
              v00,
              v10,
              v11,
              v01,
              thr
            );

            const ay = sampleSurfaceY(ax, az) + 0.19;
            const by = sampleSurfaceY(bx, bz) + 0.19;
            positions.push(ax, ay, az, bx, by, bz);

            const dx = ax - ventX;
            const dz = az - ventZ;
            const dSq = dx * dx + dz * dz;
            if (dSq > bestDistSq) {
              bestDistSq = dSq;
              bestLabelX = ax;
              bestLabelZ = az;
            }
          }
        }
      }

      // 2. High-resolution 257x257 near-vent Marching Squares (468.75 m spacing inside ±57 km)
      if (nearDepositGrid) {
        for (let gz = 0; gz < nNear - 1; gz++) {
          const czKm = nearOriginZ + (gz + 0.5) * nearCellKm;
          if (Math.abs(czKm - ventZ) >= NEAR_CONTOUR_CUTOFF_KM) continue;
          const row0 = gz * nNear;
          const row1 = (gz + 1) * nNear;
          for (let gx = 0; gx < nNear - 1; gx++) {
            const cxKm = nearOriginX + (gx + 0.5) * nearCellKm;
            if (Math.abs(cxKm - ventX) >= NEAR_CONTOUR_CUTOFF_KM) continue;

            const v00 = nearDepositGrid[row0 + gx];
            const v10 = nearDepositGrid[row0 + gx + 1];
            const v11 = nearDepositGrid[row1 + gx + 1];
            const v01 = nearDepositGrid[row1 + gx];

            const mask =
              (v00 >= thr ? 8 : 0) |
              (v10 >= thr ? 4 : 0) |
              (v11 >= thr ? 2 : 0) |
              (v01 >= thr ? 1 : 0);

            if (mask === 0 || mask === 15) continue;
            const pairs = MS_EDGE_TABLE[mask];
            if (!pairs) continue;

            for (const [eA, eB] of pairs) {
              const [ax, az] = interpGridEdge(
                eA,
                nearOriginX,
                nearOriginZ,
                nearCellKm,
                nearCellKm,
                gx,
                gz,
                v00,
                v10,
                v11,
                v01,
                thr
              );
              const [bx, bz] = interpGridEdge(
                eB,
                nearOriginX,
                nearOriginZ,
                nearCellKm,
                nearCellKm,
                gx,
                gz,
                v00,
                v10,
                v11,
                v01,
                thr
              );

              const ay = sampleSurfaceY(ax, az) + 0.19;
              const by = sampleSurfaceY(bx, bz) + 0.19;
              positions.push(ax, ay, az, bx, by, bz);

              const dx = ax - ventX;
              const dz = az - ventZ;
              const dSq = dx * dx + dz * dz;
              if (dSq > bestDistSq) {
                bestDistSq = dSq;
                bestLabelX = ax;
                bestLabelZ = az;
              }
            }
          }
        }
      }

      if (positions.length === 0) continue;

      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      const mat = new THREE.LineBasicMaterial({
        color: level.colorHex,
        transparent: true,
        opacity: 0.92,
      });
      this.levelsGroup.add(new THREE.LineSegments(geom, mat));

      // Place one clean contour value label along the outer lobe of each contour level
      if (bestDistSq > 9) {
        const shortLabel = thr >= 10 ? `${thr / 10} cm` : `${thr} mm`;
        const badge = createContourBadge(shortLabel, level.colorHex);
        badge.position.set(
          bestLabelX,
          sampleSurfaceY(bestLabelX, bestLabelZ) + 1.05,
          bestLabelZ
        );
        this.labelsGroup.add(badge);
      }
    }
  }
}
