import * as THREE from 'three';
import {
  DEPOSIT_GRID_RES,
  NEAR_DEPOSIT_GRID_RES,
  NEAR_DEPOSIT_SPAN_KM,
  SimulationParams,
  SimulationStats,
  VolcanoPreset,
  WORLD_HEIGHT_KM,
  WORLD_WIDTH_KM,
  worldKmToGeo,
} from './types';
import { PHILIPPINE_VOLCANO_PRESETS } from './presets';
import { VolcanicTerrain } from './terrain';
import { CONTOUR_LEVELS, sampleNestedDepositGrid } from './contours';
import { latLonToWorldKm } from './depositImport';

const HALF_WORLD_X = WORLD_WIDTH_KM * 0.5;
const HALF_WORLD_Z = WORLD_HEIGHT_KM * 0.5;
const NEAR_HALF_SPAN_KM = NEAR_DEPOSIT_SPAN_KM * 0.5;

export interface RasterViewBoundsKm {
  xMin: number;
  xMax: number;
  zMin: number;
  zMax: number;
  spanXKm: number;
  spanZKm: number;
  hasDeposits: boolean;
}

/**
 * Computes a tight, aspect-balanced bounding box around all measurable deposits
 * (>= 0.12 kg/m²) plus the active volcano vent and a ~22% cartographic margin,
 * clamped inside the full GEBCO world bounds.
 */
export function computeDepositBoundsKm(
  depositGrid: Float32Array,
  ventXKm: number,
  ventZKm: number,
  nearDepositGrid?: Float32Array | null
): RasterViewBoundsKm {
  const n = DEPOSIT_GRID_RES;
  const cellXKm = WORLD_WIDTH_KM / (n - 1);
  const cellZKm = WORLD_HEIGHT_KM / (n - 1);

  let minX = ventXKm;
  let maxX = ventXKm;
  let minZ = ventZKm;
  let maxZ = ventZKm;
  let hasDeposits = false;

  for (let gz = 0; gz < n; gz++) {
    const row = gz * n;
    const zKm = -HALF_WORLD_Z + gz * cellZKm;
    for (let gx = 0; gx < n; gx++) {
      if (depositGrid[row + gx] >= 0.12) {
        const xKm = -HALF_WORLD_X + gx * cellXKm;
        if (xKm < minX) minX = xKm;
        if (xKm > maxX) maxX = xKm;
        if (zKm < minZ) minZ = zKm;
        if (zKm > maxZ) maxZ = zKm;
        hasDeposits = true;
      }
    }
  }

  if (nearDepositGrid) {
    const nNear = NEAR_DEPOSIT_GRID_RES;
    const nearCellKm = NEAR_DEPOSIT_SPAN_KM / (nNear - 1);
    const originX = ventXKm - NEAR_HALF_SPAN_KM;
    const originZ = ventZKm - NEAR_HALF_SPAN_KM;
    for (let gz = 0; gz < nNear; gz++) {
      const row = gz * nNear;
      const zKm = originZ + gz * nearCellKm;
      for (let gx = 0; gx < nNear; gx++) {
        if (nearDepositGrid[row + gx] >= 0.12) {
          const xKm = originX + gx * nearCellKm;
          if (xKm < minX) minX = xKm;
          if (xKm > maxX) maxX = xKm;
          if (zKm < minZ) minZ = zKm;
          if (zKm > maxZ) maxZ = zKm;
          hasDeposits = true;
        }
      }
    }
  }

  if (!hasDeposits) {
    // Fallback when no tephra has deposited yet (e.g. T=0): frame 140 km around active volcano
    const halfDefault = 70.0;
    minX = ventXKm - halfDefault;
    maxX = ventXKm + halfDefault;
    minZ = ventZKm - halfDefault;
    maxZ = ventZKm + halfDefault;
  } else {
    // Expand by one grid cell to cover full footprint edge, plus generous ~22% margin (min 20 km)
    minX -= cellXKm;
    maxX += cellXKm;
    minZ -= cellZKm;
    maxZ += cellZKm;
    const rawSpan = Math.max(maxX - minX, maxZ - minZ);
    const marginKm = Math.max(20.0, rawSpan * 0.22);
    minX -= marginKm;
    maxX += marginKm;
    minZ -= marginKm;
    maxZ += marginKm;
  }

  // Enforce clean minimum span (60 km) and balanced aspect ratio (0.78..1.32 W/H)
  let cx = 0.5 * (minX + maxX);
  let cz = 0.5 * (minZ + maxZ);
  let spanX = Math.max(60.0, maxX - minX);
  let spanZ = Math.max(60.0, maxZ - minZ);

  const maxAspect = 1.32;
  if (spanX > spanZ * maxAspect) {
    spanZ = spanX / maxAspect;
  } else if (spanZ > spanX * maxAspect) {
    spanX = spanZ / maxAspect;
  }

  spanX = Math.min(WORLD_WIDTH_KM, spanX);
  spanZ = Math.min(WORLD_HEIGHT_KM, spanZ);

  let xMin = cx - 0.5 * spanX;
  let xMax = cx + 0.5 * spanX;
  let zMin = cz - 0.5 * spanZ;
  let zMax = cz + 0.5 * spanZ;

  // Shift back inside full GEBCO domain bounds while preserving span
  if (xMin < -HALF_WORLD_X) {
    xMax = Math.min(HALF_WORLD_X, xMax + (-HALF_WORLD_X - xMin));
    xMin = -HALF_WORLD_X;
  } else if (xMax > HALF_WORLD_X) {
    xMin = Math.max(-HALF_WORLD_X, xMin - (xMax - HALF_WORLD_X));
    xMax = HALF_WORLD_X;
  }

  if (zMin < -HALF_WORLD_Z) {
    zMax = Math.min(HALF_WORLD_Z, zMax + (-HALF_WORLD_Z - zMin));
    zMin = -HALF_WORLD_Z;
  } else if (zMax > HALF_WORLD_Z) {
    zMin = Math.max(-HALF_WORLD_Z, zMin - (zMax - HALF_WORLD_Z));
    zMax = HALF_WORLD_Z;
  }

  return {
    xMin,
    xMax,
    zMin,
    zMax,
    spanXKm: Math.max(1, xMax - xMin),
    spanZKm: Math.max(1, zMax - zMin),
    hasDeposits,
  };
}

function pickGraticuleStepDeg(maxDegSpan: number): { step: number; decimals: number } {
  if (maxDegSpan <= 0.7) return { step: 0.1, decimals: 1 };
  if (maxDegSpan <= 1.8) return { step: 0.25, decimals: 2 };
  if (maxDegSpan <= 4.0) return { step: 0.5, decimals: 1 };
  if (maxDegSpan <= 9.0) return { step: 1.0, decimals: 0 };
  if (maxDegSpan <= 18.0) return { step: 2.0, decimals: 0 };
  return { step: 5.0, decimals: 0 };
}

function pickRangeRingsKm(maxSpanKm: number): number[] {
  if (maxSpanKm <= 110) return [10, 25, 50];
  if (maxSpanKm <= 240) return [20, 50, 100];
  if (maxSpanKm <= 520) return [50, 100, 200];
  if (maxSpanKm <= 1200) return [100, 250, 500];
  return [200, 500, 1000];
}

function pickScaleBarKm(spanXKm: number): number {
  const targetKm = spanXKm * 0.2;
  const candidates = [5, 10, 20, 40, 50, 100, 200, 400, 500];
  let best = candidates[0];
  let bestDiff = Math.abs(targetKm - best);
  for (const c of candidates) {
    const diff = Math.abs(targetKm - c);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = c;
    }
  }
  return best;
}

function compassDir(deg: number): string {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  return dirs[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

function formatMerCompact(mer1e7: number): string {
  const kgS = Math.max(0, mer1e7 * 1e7);
  if (kgS < 1e3) return '0 kg/s';
  const exp = Math.floor(Math.log10(kgS));
  const mant = kgS / Math.pow(10, exp);
  return `${mant.toFixed(1)}×10^${exp} kg/s`;
}

function buildCoreVariablesCaption(
  params: SimulationParams,
  stats: SimulationStats,
  simTimeText: string,
  importedName: string | null,
  bounds?: RasterViewBoundsKm
): string {
  const viewTag = bounds
    ? ` · View ${Math.round(bounds.spanXKm)}×${Math.round(bounds.spanZKm)} km`
    : '';
  if (importedName) {
    return `Imported Deposit (${importedName})${viewTag} · Wind ${Math.round(params.windSpeedMs)} m/s ${Math.round(params.windDirectionDeg)}° ${compassDir(params.windDirectionDeg)}`;
  }
  const colText = stats.isCollapsing
    ? `PDC Collapse (${stats.solvedTopKmASL.toFixed(1)} km)`
    : `${stats.solvedTopKmASL.toFixed(1)} km ASL (LNB ${stats.solvedLnbKmASL.toFixed(1)} km)`;
  const shearSign = params.windShearDeg > 0 ? '+' : '';
  const windTag =
    params.wrfWindMode === 'wrf-netcdf'
      ? 'WRF NetCDF'
      : params.wrfWindMode === 'wrf-physics'
        ? `WRF-ARW (${params.wrfPblStability})`
        : '1D Jet';
  return `Col: ${colText} · ${windTag} ${Math.round(params.windSpeedMs)} m/s ${Math.round(params.windDirectionDeg)}° ${compassDir(params.windDirectionDeg)} (${shearSign}${Math.round(params.windShearDeg)}°) · MER ${formatMerCompact(params.massEruptionRate)} · T+${simTimeText}${viewTag}`;
}

function downloadCanvasAsPng(canvas: HTMLCanvasElement, filename: string): void {
  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }, 'image/png');
}

function depositToRgbAlpha(massKgM2: number): [number, number, number, number] {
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
  const alpha = THREE.MathUtils.clamp(0.24 + t * 0.68, 0, 0.9);
  return [r, g, b, alpha];
}

function drawFooterBar(
  ctx: CanvasRenderingContext2D,
  width: number,
  yTop: number,
  barHeight: number,
  preset: VolcanoPreset,
  stats: SimulationStats,
  subtitle: string
): void {
  ctx.fillStyle = '#070d19';
  ctx.fillRect(0, yTop, width, barHeight);
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.3)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, yTop + 0.5);
  ctx.lineTo(width, yTop + 0.5);
  ctx.stroke();

  const padX = Math.round(width * 0.025);
  const titleSize = Math.max(16, Math.round(barHeight * 0.24));
  const subSize = Math.max(11, Math.round(barHeight * 0.14));

  // Left: Brand + Volcano info
  ctx.fillStyle = '#f97316';
  ctx.font = `700 ${titleSize}px Inter, Segoe UI, system-ui, sans-serif`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(`TephraPH WebGL`, padX, yTop + barHeight * 0.16);

  const brandW = ctx.measureText('TephraPH WebGL').width;
  ctx.fillStyle = '#f1f5f9';
  ctx.fillText(` · ${preset.name} (${preset.province})`, padX + brandW, yTop + barHeight * 0.16);

  ctx.fillStyle = '#94a3b8';
  ctx.font = `500 ${subSize}px Inter, Segoe UI, system-ui, sans-serif`;
  ctx.fillText(subtitle, padX, yTop + barHeight * 0.56);

  // Right: Isopach color bar legend
  const legW = Math.min(320, Math.round(width * 0.26));
  const legX = width - padX - legW;
  const legY = yTop + barHeight * 0.44;
  const legH = Math.max(10, Math.round(barHeight * 0.13));

  ctx.fillStyle = '#cbd5e1';
  ctx.textAlign = 'right';
  ctx.font = `600 ${subSize}px Inter, Segoe UI, system-ui, sans-serif`;
  ctx.fillText(
    `Max: ${(stats.maxThicknessCm * 10).toFixed(1)} kg/m² (${stats.maxThicknessCm.toFixed(1)} cm)`,
    width - padX,
    yTop + barHeight * 0.17
  );

  const grad = ctx.createLinearGradient(legX, 0, legX + legW, 0);
  grad.addColorStop(0, '#38bdf8');
  grad.addColorStop(0.28, '#22d3ee');
  grad.addColorStop(0.54, '#facc15');
  grad.addColorStop(0.8, '#f97316');
  grad.addColorStop(1, '#ef4444');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.roundRect(legX, legY, legW, legH, 5);
  ctx.fill();

  ctx.fillStyle = '#94a3b8';
  ctx.font = `500 ${Math.max(10, subSize - 1)}px Inter, Segoe UI, system-ui, sans-serif`;
  const labels = ['0.1', '10', '100', '500+ kg/m²'];
  labels.forEach((lbl, idx) => {
    const lx = legX + (legW * idx) / (labels.length - 1);
    ctx.textAlign = idx === 0 ? 'left' : idx === labels.length - 1 ? 'right' : 'center';
    ctx.fillText(lbl, lx, legY + legH + 5);
  });
}

/**
 * Exports a crisp PNG photo snapshot of the live 3D WebGL viewport with a scientific legend strip.
 */
export function export3DPhotoPng(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  preset: VolcanoPreset,
  params: SimulationParams,
  stats: SimulationStats,
  simTimeText: string,
  importedName: string | null
): void {
  renderer.render(scene, camera);
  const srcCanvas = renderer.domElement;

  const w = srcCanvas.width;
  const h = srcCanvas.height;
  const footerH = Math.max(82, Math.round(h * 0.1));

  const out = document.createElement('canvas');
  out.width = w;
  out.height = h + footerH;
  const ctx = out.getContext('2d')!;

  ctx.drawImage(srcCanvas, 0, 0, w, h);

  const subtitle = buildCoreVariablesCaption(params, stats, simTimeText, importedName);

  drawFooterBar(ctx, w, h, footerH, preset, stats, subtitle);
  downloadCanvasAsPng(out, `tephraph_${preset.id}_3d_photo.png`);
}

// Marching Squares edge lookup for 2D vector contour stroking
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

/**
 * Builds a publication-ready top-down cartographic raster canvas auto-zoomed to the
 * deposit footprint (all measurable loads >= 0.12 kg/m² + active vent + ~22% margin),
 * combining shaded GEBCO hillshade topography & bathymetry, isopach heatmap + contours,
 * adaptive lat/lon graticule, vent-centered range rings, nearby towns/volcanoes,
 * North arrow, adaptive metric scale bar & legend.
 */
export function buildTopDownRasterMapCanvas(
  terrain: VolcanicTerrain,
  depositGrid: Float32Array,
  preset: VolcanoPreset,
  params: SimulationParams,
  stats: SimulationStats,
  simTimeText: string,
  importedName: string | null,
  nearDepositGrid?: Float32Array | null
): HTMLCanvasElement {
  const [ventX, ventZ] = terrain.getVentWorldXZ();
  const bounds = computeDepositBoundsKm(depositGrid, ventX, ventZ, nearDepositGrid);

  const mapW = 1024;
  const mapH = Math.round(mapW * (bounds.spanZKm / bounds.spanXKm)); // 1:1 isotropic km
  const footerH = 114;

  const out = document.createElement('canvas');
  out.width = mapW;
  out.height = mapH + footerH;
  const ctx = out.getContext('2d')!;

  // 1. Render zoomed GEBCO hillshade topography + bathymetry + tephra heatmap
  const img = ctx.createImageData(mapW, mapH);
  const data = img.data;
  const stepXKm = bounds.spanXKm / (mapW - 1);
  const stepZKm = bounds.spanZKm / (mapH - 1);
  // Adaptive finite-difference step keeps hillshade razor-sharp when zoomed in on deposits
  const dh = THREE.MathUtils.clamp(stepXKm * 1.15, 0.35, 2.2);

  // NW hillshade sun direction (azimuth 315°, elevation 45°)
  const sunX = -0.5;
  const sunZ = -0.5;
  const sunY = 0.7071;

  for (let py = 0; py < mapH; py++) {
    const zKm = bounds.zMin + py * stepZKm;
    for (let px = 0; px < mapW; px++) {
      const xKm = bounds.xMin + px * stepXKm;
      const elevM = terrain.sampleElevationMeters(xKm, zKm);

      const eR = terrain.sampleElevationMeters(xKm + dh, zKm);
      const eL = terrain.sampleElevationMeters(xKm - dh, zKm);
      const eD = terrain.sampleElevationMeters(xKm, zKm + dh);
      const eU = terrain.sampleElevationMeters(xKm, zKm - dh);
      const dzdx = ((eR - eL) / (2 * dh * 1000)) * 4.2;
      const dzdz = ((eD - eU) / (2 * dh * 1000)) * 4.2;

      const invLen = 1 / Math.sqrt(dzdx * dzdx + dzdz * dzdz + 1);
      const nx = -dzdx * invLen;
      const ny = invLen;
      const nz = -dzdz * invLen;
      const shade = THREE.MathUtils.clamp(0.45 + 0.75 * (nx * sunX + ny * sunY + nz * sunZ), 0.35, 1.25);

      let r: number;
      let g: number;
      let b: number;

      if (elevM <= 0) {
        const depthT = THREE.MathUtils.clamp(-elevM / 4500, 0, 1);
        r = THREE.MathUtils.lerp(20, 6, depthT);
        g = THREE.MathUtils.lerp(68, 20, depthT);
        b = THREE.MathUtils.lerp(100, 40, depthT);
      } else {
        if (elevM < 50) {
          r = 38;
          g = 62;
          b = 46;
        } else if (elevM < 450) {
          r = 35;
          g = 72;
          b = 46;
        } else if (elevM < 1200) {
          r = 52;
          g = 82;
          b = 54;
        } else if (elevM < 1850) {
          r = 90;
          g = 84;
          b = 76;
        } else {
          r = 128;
          g = 120;
          b = 114;
        }
        r = Math.min(255, r * shade);
        g = Math.min(255, g * shade);
        b = Math.min(255, b * shade);
      }

      // Blend tephra isopach heatmap (seamlessly samples 468.75 m near-vent nest when available)
      const load = sampleNestedDepositGrid(depositGrid, nearDepositGrid, ventX, ventZ, xKm, zKm);
      if (load >= 0.12) {
        const [dr, dg, db, da] = depositToRgbAlpha(load);
        r = r * (1 - da) + dr * da;
        g = g * (1 - da) + dg * da;
        b = b * (1 - da) + db * da;
      }

      const off = (py * mapW + px) * 4;
      data[off] = Math.round(r);
      data[off + 1] = Math.round(g);
      data[off + 2] = Math.round(b);
      data[off + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const kmToPx = (xKm: number, zKm: number): [number, number] => [
    ((xKm - bounds.xMin) / bounds.spanXKm) * mapW,
    ((zKm - bounds.zMin) / bounds.spanZKm) * mapH,
  ];
  const pxPerKm = mapW / bounds.spanXKm;

  // Clip all map vector overlays strictly to the map viewport (never bleed into footer)
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, mapW, mapH);
  ctx.clip();

  // 2. Adaptive Lat/Lon graticule matching the zoomed deposit bounds
  const [latMax, lonMin] = worldKmToGeo(bounds.xMin, bounds.zMin);
  const [latMin, lonMax] = worldKmToGeo(bounds.xMax, bounds.zMax);
  const { step: degStep, decimals: degDecimals } = pickGraticuleStepDeg(
    Math.max(latMax - latMin, lonMax - lonMin)
  );

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.24)';
  ctx.lineWidth = 1;
  ctx.font = '600 11px Inter, Segoe UI, system-ui, sans-serif';
  ctx.fillStyle = 'rgba(226, 232, 240, 0.88)';

  const firstLon = Math.ceil(lonMin / degStep) * degStep;
  for (let lon = firstLon; lon <= lonMax + 1e-6; lon += degStep) {
    const [wx] = latLonToWorldKm(0.5 * (latMin + latMax), lon, preset);
    const [px] = kmToPx(wx, bounds.zMin);
    if (px < 18 || px > mapW - 18) continue;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, mapH);
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`${lon.toFixed(degDecimals)}°E`, px, 6);
  }

  const firstLat = Math.ceil(latMin / degStep) * degStep;
  for (let lat = firstLat; lat <= latMax + 1e-6; lat += degStep) {
    const [, wz] = latLonToWorldKm(lat, 0.5 * (lonMin + lonMax), preset);
    const [, py] = kmToPx(bounds.xMin, wz);
    if (py < 18 || py > mapH - 18) continue;
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(mapW, py);
    ctx.stroke();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${lat.toFixed(degDecimals)}°N`, 8, py);
  }

  // 3. Adaptive range rings centered on active volcano vent
  const [cx, cy] = kmToPx(ventX, ventZ);
  const ringRadii = pickRangeRingsKm(Math.max(bounds.spanXKm, bounds.spanZKm));
  ctx.save();
  ctx.setLineDash([5, 5]);
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.34)';
  ctx.lineWidth = 1;
  for (const rKm of ringRadii) {
    const rPx = rKm * pxPerKm;
    if (rPx < 24 || rPx > Math.max(mapW, mapH) * 1.15) continue;
    ctx.beginPath();
    ctx.arc(cx, cy, rPx, 0, Math.PI * 2);
    ctx.stroke();
    if (cy - rPx > 22 && cx > 30 && cx < mapW - 30) {
      ctx.fillStyle = 'rgba(226, 232, 240, 0.72)';
      ctx.font = '500 10px Inter, Segoe UI, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(`${rKm} km`, cx, cy - rPx - 3);
    }
  }
  ctx.restore();

  // 4. Crisp 2D Marching Squares Isopach Contour Lines + Labels within zoomed bounds
  //    When nearDepositGrid is provided, evaluate a view-aligned 257x257 nested field over the
  //    zoomed viewport so proximal contours preserve full 468.75 m detail with zero seam.
  let cGrid: Float32Array;
  let cCols: number;
  let cRows: number;
  let cOriginX: number;
  let cOriginZ: number;
  let cCellXKm: number;
  let cCellZKm: number;
  let gxMin: number;
  let gxMax: number;
  let gzMin: number;
  let gzMax: number;

  if (nearDepositGrid) {
    cCols = 257;
    cRows = Math.max(65, Math.round((cCols - 1) * (bounds.spanZKm / bounds.spanXKm)) + 1);
    cOriginX = bounds.xMin;
    cOriginZ = bounds.zMin;
    cCellXKm = bounds.spanXKm / (cCols - 1);
    cCellZKm = bounds.spanZKm / (cRows - 1);
    cGrid = new Float32Array(cCols * cRows);
    for (let gz = 0; gz < cRows; gz++) {
      const zKm = cOriginZ + gz * cCellZKm;
      const row = gz * cCols;
      for (let gx = 0; gx < cCols; gx++) {
        const xKm = cOriginX + gx * cCellXKm;
        cGrid[row + gx] = sampleNestedDepositGrid(
          depositGrid,
          nearDepositGrid,
          ventX,
          ventZ,
          xKm,
          zKm
        );
      }
    }
    gxMin = 0;
    gxMax = cCols - 2;
    gzMin = 0;
    gzMax = cRows - 2;
  } else {
    cCols = DEPOSIT_GRID_RES;
    cRows = DEPOSIT_GRID_RES;
    cOriginX = -HALF_WORLD_X;
    cOriginZ = -HALF_WORLD_Z;
    cCellXKm = WORLD_WIDTH_KM / (cCols - 1);
    cCellZKm = WORLD_HEIGHT_KM / (cRows - 1);
    cGrid = depositGrid;
    gxMin = Math.max(0, Math.floor((bounds.xMin + HALF_WORLD_X) / cCellXKm) - 1);
    gxMax = Math.min(cCols - 2, Math.ceil((bounds.xMax + HALF_WORLD_X) / cCellXKm) + 1);
    gzMin = Math.max(0, Math.floor((bounds.zMin + HALF_WORLD_Z) / cCellZKm) - 1);
    gzMax = Math.min(cRows - 2, Math.ceil((bounds.zMax + HALF_WORLD_Z) / cCellZKm) + 1);
  }

  const interpEdge = (
    edge: number,
    gx: number,
    gz: number,
    v00: number,
    v10: number,
    v11: number,
    v01: number,
    thr: number
  ): [number, number] => {
    const x0 = cOriginX + gx * cCellXKm;
    const z0 = cOriginZ + gz * cCellZKm;
    const frac = (a: number, b: number) =>
      Math.abs(b - a) < 1e-6 ? 0.5 : THREE.MathUtils.clamp((thr - a) / (b - a), 0, 1);
    switch (edge) {
      case 0:
        return [x0 + frac(v00, v10) * cCellXKm, z0];
      case 1:
        return [x0 + cCellXKm, z0 + frac(v10, v11) * cCellZKm];
      case 2:
        return [x0 + frac(v01, v11) * cCellXKm, z0 + cCellZKm];
      default:
        return [x0, z0 + frac(v00, v01) * cCellZKm];
    }
  };

  for (const level of CONTOUR_LEVELS) {
    const thr = level.valueKgM2;
    const hex = `#${level.colorHex.toString(16).padStart(6, '0')}`;
    ctx.strokeStyle = hex;
    ctx.lineWidth = 1.8;
    ctx.beginPath();

    let bestX = ventX;
    let bestZ = ventZ;
    let bestDistSq = -1;

    for (let gz = gzMin; gz <= gzMax; gz++) {
      const row0 = gz * cCols;
      const row1 = (gz + 1) * cCols;
      for (let gx = gxMin; gx <= gxMax; gx++) {
        const v00 = cGrid[row0 + gx];
        const v10 = cGrid[row0 + gx + 1];
        const v11 = cGrid[row1 + gx + 1];
        const v01 = cGrid[row1 + gx];

        const mask =
          (v00 >= thr ? 8 : 0) |
          (v10 >= thr ? 4 : 0) |
          (v11 >= thr ? 2 : 0) |
          (v01 >= thr ? 1 : 0);
        if (mask === 0 || mask === 15) continue;
        const pairs = MS_EDGE_TABLE[mask];
        if (!pairs) continue;

        for (const [eA, eB] of pairs) {
          const [ax, az] = interpEdge(eA, gx, gz, v00, v10, v11, v01, thr);
          const [bx, bz] = interpEdge(eB, gx, gz, v00, v10, v11, v01, thr);
          const [pax, pay] = kmToPx(ax, az);
          const [pbx, pby] = kmToPx(bx, bz);
          ctx.moveTo(pax, pay);
          ctx.lineTo(pbx, pby);

          if (pax > 34 && pax < mapW - 34 && pay > 24 && pay < mapH - 44) {
            const dx = ax - ventX;
            const dz = az - ventZ;
            const dSq = dx * dx + dz * dz;
            if (dSq > bestDistSq) {
              bestDistSq = dSq;
              bestX = ax;
              bestZ = az;
            }
          }
        }
      }
    }
    ctx.stroke();

    if (bestDistSq > 4) {
      const [lx, ly] = kmToPx(bestX, bestZ);
      const shortLbl = thr >= 10 ? `${thr / 10} cm` : `${thr} mm`;
      ctx.font = '700 11px Inter, Segoe UI, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = 'rgba(7, 13, 25, 0.92)';
      ctx.strokeText(shortLbl, lx, ly);
      ctx.fillStyle = hex;
      ctx.fillText(shortLbl, lx, ly);
    }
  }

  // 5. Nearby Towns & Landmarks inside the zoomed deposit region
  for (const lm of preset.landmarks) {
    const lxKm = ventX + lm.xKm;
    const lzKm = ventZ + lm.zKm;
    const [lpx, lpy] = kmToPx(lxKm, lzKm);
    if (lpx < 16 || lpx > mapW - 16 || lpy < 16 || lpy > mapH - 46) continue;

    ctx.fillStyle = '#38bdf8';
    ctx.strokeStyle = '#070d19';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(lpx, lpy, 3.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.font = '600 11px Inter, Segoe UI, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 3.2;
    ctx.strokeStyle = 'rgba(7, 13, 25, 0.92)';
    ctx.strokeText(lm.name, lpx + 7, lpy);
    ctx.fillStyle = '#e0f2fe';
    ctx.fillText(lm.name, lpx + 7, lpy);
  }

  // 6. Other Philippine volcanoes inside the zoomed deposit region
  for (const vp of PHILIPPINE_VOLCANO_PRESETS) {
    if (vp.id === preset.id) continue;
    const [vxPx, vyPx] = kmToPx(vp.ventXKm, vp.ventZKm);
    if (vxPx < 16 || vxPx > mapW - 16 || vyPx < 16 || vyPx > mapH - 46) continue;
    ctx.fillStyle = '#fb923c';
    ctx.strokeStyle = '#070d19';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(vxPx, vyPx - 5.5);
    ctx.lineTo(vxPx + 5, vyPx + 4.5);
    ctx.lineTo(vxPx - 5, vyPx + 4.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.font = '600 10.5px Inter, Segoe UI, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(7, 13, 25, 0.9)';
    ctx.strokeText(vp.name.replace('Mount ', ''), vxPx + 7, vyPx);
    ctx.fillStyle = '#fed7aa';
    ctx.fillText(vp.name.replace('Mount ', ''), vxPx + 7, vyPx);
  }

  // Active volcano summit triangle + label
  ctx.fillStyle = '#ef4444';
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(cx, cy - 8);
  ctx.lineTo(cx + 7, cy + 6);
  ctx.lineTo(cx - 7, cy + 6);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.font = '700 12px Inter, Segoe UI, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 3.5;
  ctx.strokeStyle = 'rgba(7, 13, 25, 0.95)';
  ctx.strokeText(preset.name, cx + 10, cy - 2);
  ctx.fillStyle = '#ffffff';
  ctx.fillText(preset.name, cx + 10, cy - 2);

  // 7. North Arrow (top-right)
  const naX = mapW - 38;
  const naY = 44;
  ctx.fillStyle = 'rgba(7, 13, 25, 0.78)';
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.4)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.arc(naX, naY, 20, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = '#f97316';
  ctx.beginPath();
  ctx.moveTo(naX, naY - 12);
  ctx.lineTo(naX + 5, naY + 4);
  ctx.lineTo(naX, naY);
  ctx.lineTo(naX - 5, naY + 4);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = '#f8fafc';
  ctx.font = '700 10px Inter, Segoe UI, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText('N', naX, naY + 5);

  // 8. Adaptive Metric Scale Bar (bottom-left of map)
  const scaleKm = pickScaleBarKm(bounds.spanXKm);
  const sbW = scaleKm * pxPerKm;
  const sbX = 24;
  const sbY = mapH - 28;
  ctx.fillStyle = 'rgba(7, 13, 25, 0.8)';
  ctx.beginPath();
  ctx.roundRect(sbX - 10, sbY - 22, sbW + 20, 34, 6);
  ctx.fill();

  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(sbX, sbY, sbW / 2, 5);
  ctx.fillStyle = '#38bdf8';
  ctx.fillRect(sbX + sbW / 2, sbY, sbW / 2, 5);

  ctx.fillStyle = '#e2e8f0';
  ctx.font = '600 11px Inter, Segoe UI, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillText('0', sbX, sbY - 4);
  ctx.textAlign = 'center';
  ctx.fillText(`${scaleKm / 2} km`, sbX + sbW / 2, sbY - 4);
  ctx.textAlign = 'right';
  ctx.fillText(`${scaleKm} km`, sbX + sbW, sbY - 4);

  ctx.restore();

  // 9. Cartographic Footer & Legend
  const subtitle = buildCoreVariablesCaption(params, stats, simTimeText, importedName, bounds);
  drawFooterBar(ctx, mapW, mapH, footerH, preset, stats, subtitle);
  return out;
}

export function exportTopDownRasterMapPng(
  terrain: VolcanicTerrain,
  depositGrid: Float32Array,
  preset: VolcanoPreset,
  params: SimulationParams,
  stats: SimulationStats,
  simTimeText: string,
  importedName: string | null,
  nearDepositGrid?: Float32Array | null
): void {
  const out = buildTopDownRasterMapCanvas(
    terrain,
    depositGrid,
    preset,
    params,
    stats,
    simTimeText,
    importedName,
    nearDepositGrid
  );
  downloadCanvasAsPng(out, `tephraph_${preset.id}_raster_map.png`);
}
