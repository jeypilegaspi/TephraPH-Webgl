import * as THREE from 'three';
import {
  DEPOSIT_GRID_RES,
  GEBCO_LAT_MAX,
  GEBCO_LAT_MIN,
  GEBCO_LON_MAX,
  GEBCO_LON_MIN,
  SimulationParams,
  SimulationStats,
  VolcanoPreset,
  WORLD_HEIGHT_KM,
  WORLD_WIDTH_KM,
} from './types';
import { PHILIPPINE_VOLCANO_PRESETS } from './presets';
import { VolcanicTerrain } from './terrain';
import { CONTOUR_LEVELS, sampleDepositGrid } from './contours';
import { latLonToWorldKm } from './depositImport';

const HALF_WORLD_X = WORLD_WIDTH_KM * 0.5;
const HALF_WORLD_Z = WORLD_HEIGHT_KM * 0.5;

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
  importedName: string | null
): string {
  if (importedName) {
    return `Imported Deposit (${importedName}) · Full GEBCO 0°–25°N, 110°–134°E · Wind ${Math.round(params.windSpeedMs)} m/s ${Math.round(params.windDirectionDeg)}° ${compassDir(params.windDirectionDeg)}`;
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
  return `Col: ${colText} · ${windTag} ${Math.round(params.windSpeedMs)} m/s ${Math.round(params.windDirectionDeg)}° ${compassDir(params.windDirectionDeg)} (${shearSign}${Math.round(params.windShearDeg)}°) · MER ${formatMerCompact(params.massEruptionRate)} · T+${simTimeText}`;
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
  const subSize = Math.max(11, Math.round(barHeight * 0.145));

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
 * Builds a publication-ready full-GEBCO (0°N–25°N, 110°E–134°E) top-down cartographic raster canvas
 * combining shaded hillshade topography & bathymetry, full-region tephra isopach heatmap + contours,
 * 5° lat/lon graticule, vent-centered range rings, all 6 Philippine volcanoes, North arrow, scale bar & legend.
 * ALWAYS captures the ENTIRE GEBCO region regardless of 3D viewport render distance.
 */
export function buildTopDownRasterMapCanvas(
  terrain: VolcanicTerrain,
  depositGrid: Float32Array,
  preset: VolcanoPreset,
  params: SimulationParams,
  stats: SimulationStats,
  simTimeText: string,
  importedName: string | null
): HTMLCanvasElement {
  const mapW = 1024;
  const mapH = Math.round(mapW * (WORLD_HEIGHT_KM / WORLD_WIDTH_KM)); // ~1093 px (1:1 isotropic km)
  const footerH = 114;

  const out = document.createElement('canvas');
  out.width = mapW;
  out.height = mapH + footerH;
  const ctx = out.getContext('2d')!;

  // 1. Render full-range GEBCO hillshade topography + bathymetry + tephra heatmap
  const img = ctx.createImageData(mapW, mapH);
  const data = img.data;
  const stepXKm = WORLD_WIDTH_KM / (mapW - 1);
  const stepZKm = WORLD_HEIGHT_KM / (mapH - 1);
  const dh = 2.2;

  // NW hillshade sun direction (azimuth 315°, elevation 45°)
  const sunX = -0.5;
  const sunZ = -0.5;
  const sunY = 0.7071;

  for (let py = 0; py < mapH; py++) {
    const zKm = -HALF_WORLD_Z + py * stepZKm;
    for (let px = 0; px < mapW; px++) {
      const xKm = -HALF_WORLD_X + px * stepXKm;
      const elevM = terrain.sampleElevationMeters(xKm, zKm);

      const eR = terrain.sampleElevationMeters(xKm + dh, zKm);
      const eL = terrain.sampleElevationMeters(xKm - dh, zKm);
      const eD = terrain.sampleElevationMeters(xKm, zKm + dh);
      const eU = terrain.sampleElevationMeters(xKm, zKm - dh);
      const dzdx = ((eR - eL) / (2 * dh * 1000)) * 4.5;
      const dzdz = ((eD - eU) / (2 * dh * 1000)) * 4.5;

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

      // Blend full-GEBCO tephra isopach heatmap
      const load = sampleDepositGrid(depositGrid, xKm, zKm);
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
    ((xKm + HALF_WORLD_X) / WORLD_WIDTH_KM) * mapW,
    ((zKm + HALF_WORLD_Z) / WORLD_HEIGHT_KM) * mapH,
  ];
  const pxPerKm = mapW / WORLD_WIDTH_KM;

  // 2. 5-degree Lat/Lon graticule across full GEBCO bounds (0°N–25°N, 110°E–134°E)
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
  ctx.lineWidth = 1;
  ctx.font = '600 11px Inter, Segoe UI, system-ui, sans-serif';
  ctx.fillStyle = 'rgba(226, 232, 240, 0.85)';

  for (let lon = Math.ceil(GEBCO_LON_MIN / 5) * 5; lon < GEBCO_LON_MAX; lon += 5) {
    const [wx] = latLonToWorldKm(12.5, lon, preset);
    const [px] = kmToPx(wx, 0);
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, mapH);
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`${lon}°E`, px, 6);
  }

  for (let lat = Math.ceil(GEBCO_LAT_MIN / 5) * 5; lat < GEBCO_LAT_MAX; lat += 5) {
    if (lat === 0) continue;
    const [, wz] = latLonToWorldKm(lat, 122.0, preset);
    const [, py] = kmToPx(0, wz);
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(mapW, py);
    ctx.stroke();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${lat}°N`, 8, py);
  }

  // 3. Range rings centered on active volcano vent (100, 250, 500 km)
  const [ventX, ventZ] = terrain.getVentWorldXZ();
  const [cx, cy] = kmToPx(ventX, ventZ);
  ctx.save();
  ctx.setLineDash([5, 5]);
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.34)';
  ctx.lineWidth = 1;
  for (const rKm of [100, 250, 500]) {
    const rPx = rKm * pxPerKm;
    ctx.beginPath();
    ctx.arc(cx, cy, rPx, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = 'rgba(226, 232, 240, 0.68)';
    ctx.font = '500 10px Inter, Segoe UI, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`${rKm} km`, cx, cy - rPx - 3);
  }
  ctx.restore();

  // 4. Crisp 2D Marching Squares Isopach Contour Lines + Labels across full GEBCO grid
  const n = DEPOSIT_GRID_RES;
  const cellXKm = WORLD_WIDTH_KM / (n - 1);
  const cellZKm = WORLD_HEIGHT_KM / (n - 1);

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
    const x0 = -HALF_WORLD_X + gx * cellXKm;
    const z0 = -HALF_WORLD_Z + gz * cellZKm;
    const frac = (a: number, b: number) =>
      Math.abs(b - a) < 1e-6 ? 0.5 : THREE.MathUtils.clamp((thr - a) / (b - a), 0, 1);
    switch (edge) {
      case 0:
        return [x0 + frac(v00, v10) * cellXKm, z0];
      case 1:
        return [x0 + cellXKm, z0 + frac(v10, v11) * cellZKm];
      case 2:
        return [x0 + frac(v01, v11) * cellXKm, z0 + cellZKm];
      default:
        return [x0, z0 + frac(v00, v01) * cellZKm];
    }
  };

  for (const level of CONTOUR_LEVELS) {
    const thr = level.valueKgM2;
    const hex = `#${level.colorHex.toString(16).padStart(6, '0')}`;
    ctx.strokeStyle = hex;
    ctx.lineWidth = 1.6;
    ctx.beginPath();

    let bestX = ventX;
    let bestZ = ventZ;
    let bestDistSq = -1;

    for (let gz = 0; gz < n - 1; gz++) {
      const row0 = gz * n;
      const row1 = (gz + 1) * n;
      for (let gx = 0; gx < n - 1; gx++) {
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
          const [ax, az] = interpEdge(eA, gx, gz, v00, v10, v11, v01, thr);
          const [bx, bz] = interpEdge(eB, gx, gz, v00, v10, v11, v01, thr);
          const [pax, pay] = kmToPx(ax, az);
          const [pbx, pby] = kmToPx(bx, bz);
          ctx.moveTo(pax, pay);
          ctx.lineTo(pbx, pby);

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
    ctx.stroke();

    if (bestDistSq > 16) {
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

  // 5. All 6 Philippine volcano markers across the archipelago (active highlighted in red)
  for (const vp of PHILIPPINE_VOLCANO_PRESETS) {
    if (vp.id === preset.id) continue;
    const [vxPx, vyPx] = kmToPx(vp.ventXKm, vp.ventZKm);
    ctx.fillStyle = '#fb923c';
    ctx.strokeStyle = '#070d19';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(vxPx, vyPx - 5);
    ctx.lineTo(vxPx + 4.5, vyPx + 4);
    ctx.lineTo(vxPx - 4.5, vyPx + 4);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.font = '600 10px Inter, Segoe UI, system-ui, sans-serif';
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

  // 6. North Arrow (top-right)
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

  // 7. 400 km Scale Bar (bottom-left of map)
  const sbW = 400 * pxPerKm;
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
  ctx.fillText('200 km', sbX + sbW / 2, sbY - 4);
  ctx.textAlign = 'right';
  ctx.fillText('400 km', sbX + sbW, sbY - 4);

  // 8. Cartographic Footer & Legend
  const subtitle = buildCoreVariablesCaption(params, stats, simTimeText, importedName);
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
  importedName: string | null
): void {
  const out = buildTopDownRasterMapCanvas(
    terrain,
    depositGrid,
    preset,
    params,
    stats,
    simTimeText,
    importedName
  );
  downloadCanvasAsPng(out, `tephraph_${preset.id}_raster_map.png`);
}
