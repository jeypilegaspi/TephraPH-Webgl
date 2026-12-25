import * as THREE from 'three';
import {
  DEPOSIT_GRID_RES,
  SimulationParams,
  SimulationStats,
  VolcanoPreset,
  WORLD_SIZE_KM,
} from './types';
import { VolcanicTerrain } from './terrain';
import { CONTOUR_LEVELS, sampleDepositGrid } from './contours';
import { worldKmToLatLon } from './depositImport';

const HALF_WORLD = WORLD_SIZE_KM * 0.5;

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
    return `Imported Deposit (${importedName}) · Wind ${Math.round(params.windSpeedMs)} m/s ${Math.round(params.windDirectionDeg)}° ${compassDir(params.windDirectionDeg)}`;
  }
  const colText = stats.isCollapsing
    ? `PDC Collapse (${stats.solvedTopKmASL.toFixed(1)} km)`
    : `${stats.solvedTopKmASL.toFixed(1)} km ASL (LNB ${stats.solvedLnbKmASL.toFixed(1)} km)`;
  const shearSign = params.windShearDeg > 0 ? '+' : '';
  return `Column: ${colText}  ·  Wind: ${Math.round(params.windSpeedMs)} m/s ${Math.round(params.windDirectionDeg)}° ${compassDir(params.windDirectionDeg)} (Shear ${shearSign}${Math.round(params.windShearDeg)}°)  ·  MER: ${formatMerCompact(params.massEruptionRate)}  ·  T+${simTimeText}`;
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
  const subSize = Math.max(12, Math.round(barHeight * 0.16));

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
  ctx.fillText(subtitle, padX, yTop + barHeight * 0.54);

  // Right: Isopach color bar legend
  const legW = Math.min(340, Math.round(width * 0.28));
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
  // Force an immediate fresh WebGL render so the drawing buffer is populated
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
 * Builds a publication-ready 1024x1136 top-down cartographic raster canvas combining:
 * - GEBCO 15" shaded hillshade topography & bathymetry
 * - Tephra isopach deposit heatmap + Marching Squares contour lines with labels
 * - Lat/Lon bounds, range rings, Philippine town markers, North arrow, scale bar & legend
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
  const mapSize = 1024;
  const footerH = 112;

  const out = document.createElement('canvas');
  out.width = mapSize;
  out.height = mapSize + footerH;
  const ctx = out.getContext('2d')!;

  // 1. Render GEBCO hillshade topography + bathymetry + tephra heatmap pixel-by-pixel
  const img = ctx.createImageData(mapSize, mapSize);
  const data = img.data;
  const waterM = preset.id === 'taal' ? 4 : 0;
  const stepKm = WORLD_SIZE_KM / (mapSize - 1);

  // NW hillshade sun direction (azimuth 315°, elevation 45°)
  const sunX = -0.5;
  const sunZ = -0.5;
  const sunY = 0.7071;

  for (let py = 0; py < mapSize; py++) {
    const zKm = -HALF_WORLD + py * stepKm;
    for (let px = 0; px < mapSize; px++) {
      const xKm = -HALF_WORLD + px * stepKm;
      const elevM = terrain.sampleElevationMeters(xKm, zKm);

      // Finite-difference slope for crisp cartographic hillshade
      const eR = terrain.sampleElevationMeters(xKm + 0.45, zKm);
      const eL = terrain.sampleElevationMeters(xKm - 0.45, zKm);
      const eD = terrain.sampleElevationMeters(xKm, zKm + 0.45);
      const eU = terrain.sampleElevationMeters(xKm, zKm - 0.45);
      const dzdx = ((eR - eL) / 900.0) * 3.0;
      const dzdz = ((eD - eU) / 900.0) * 3.0;

      const invLen = 1 / Math.sqrt(dzdx * dzdx + dzdz * dzdz + 1);
      const nx = -dzdx * invLen;
      const ny = invLen;
      const nz = -dzdz * invLen;
      const shade = THREE.MathUtils.clamp(0.42 + 0.78 * (nx * sunX + ny * sunY + nz * sunZ), 0.35, 1.25);

      let r: number;
      let g: number;
      let b: number;

      if (elevM <= waterM) {
        const depthT = THREE.MathUtils.clamp(-elevM / 1800, 0, 1);
        r = THREE.MathUtils.lerp(18, 7, depthT);
        g = THREE.MathUtils.lerp(66, 23, depthT);
        b = THREE.MathUtils.lerp(96, 44, depthT);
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

      // Blend tephra isopach heatmap
      const load = sampleDepositGrid(depositGrid, xKm, zKm);
      if (load >= 0.12) {
        const [dr, dg, db, da] = depositToRgbAlpha(load);
        r = r * (1 - da) + dr * da;
        g = g * (1 - da) + dg * da;
        b = b * (1 - da) + db * da;
      }

      const off = (py * mapSize + px) * 4;
      data[off] = Math.round(r);
      data[off + 1] = Math.round(g);
      data[off + 2] = Math.round(b);
      data[off + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const kmToPx = (xKm: number, zKm: number): [number, number] => [
    ((xKm + HALF_WORLD) / WORLD_SIZE_KM) * mapSize,
    ((zKm + HALF_WORLD) / WORLD_SIZE_KM) * mapSize,
  ];

  // 2. Subtle Lat/Lon graticule & edge ticks
  const [latNorth, lonWest] = worldKmToLatLon(-HALF_WORLD, -HALF_WORLD, preset);
  const [latSouth, lonEast] = worldKmToLatLon(HALF_WORLD, HALF_WORLD, preset);

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
  ctx.lineWidth = 1;
  ctx.font = '600 11px Inter, Segoe UI, system-ui, sans-serif';
  ctx.fillStyle = 'rgba(226, 232, 240, 0.85)';

  for (let i = 1; i <= 3; i++) {
    const pos = (mapSize * i) / 4;
    ctx.beginPath();
    ctx.moveTo(pos, 0);
    ctx.lineTo(pos, mapSize);
    ctx.moveTo(0, pos);
    ctx.lineTo(mapSize, pos);
    ctx.stroke();

    const lon = lonWest + ((lonEast - lonWest) * i) / 4;
    const lat = latNorth + ((latSouth - latNorth) * i) / 4;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`${lon.toFixed(2)}°E`, pos, 6);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${lat.toFixed(2)}°N`, 8, pos);
  }

  // 3. Range rings (15, 30, 50 km)
  const [cx, cy] = kmToPx(0, 0);
  const pxPerKm = mapSize / WORLD_SIZE_KM;
  ctx.save();
  ctx.setLineDash([5, 5]);
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.34)';
  ctx.lineWidth = 1;
  for (const rKm of [15, 30, 50]) {
    const rPx = rKm * pxPerKm;
    ctx.beginPath();
    ctx.arc(cx, cy, rPx, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = 'rgba(226, 232, 240, 0.65)';
    ctx.font = '500 10px Inter, Segoe UI, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`${rKm} km`, cx, cy - rPx - 3);
  }
  ctx.restore();

  // 4. Crisp 2D Marching Squares Isopach Contour Lines + Labels
  const n = DEPOSIT_GRID_RES;
  const cellKm = WORLD_SIZE_KM / (n - 1);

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
    const x0 = -HALF_WORLD + gx * cellKm;
    const z0 = -HALF_WORLD + gz * cellKm;
    const frac = (a: number, b: number) =>
      Math.abs(b - a) < 1e-6 ? 0.5 : THREE.MathUtils.clamp((thr - a) / (b - a), 0, 1);
    switch (edge) {
      case 0:
        return [x0 + frac(v00, v10) * cellKm, z0];
      case 1:
        return [x0 + cellKm, z0 + frac(v10, v11) * cellKm];
      case 2:
        return [x0 + frac(v01, v11) * cellKm, z0 + cellKm];
      default:
        return [x0, z0 + frac(v00, v01) * cellKm];
    }
  };

  for (const level of CONTOUR_LEVELS) {
    const thr = level.valueKgM2;
    const hex = `#${level.colorHex.toString(16).padStart(6, '0')}`;
    ctx.strokeStyle = hex;
    ctx.lineWidth = 1.6;
    ctx.beginPath();

    let bestX = 0;
    let bestZ = 0;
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

          const dSq = ax * ax + az * az;
          if (dSq > bestDistSq) {
            bestDistSq = dSq;
            bestX = ax;
            bestZ = az;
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

  // 5. Volcano summit vent triangle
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

  // 6. Philippine town / landmark pins & haloed labels
  ctx.font = '600 12px Inter, Segoe UI, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const lm of preset.landmarks) {
    const [px, py] = kmToPx(lm.xKm, lm.zKm);
    ctx.fillStyle = '#38bdf8';
    ctx.strokeStyle = '#070d19';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(px, py, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.lineWidth = 3.5;
    ctx.strokeStyle = 'rgba(7, 13, 25, 0.9)';
    ctx.strokeText(lm.name, px + 7, py);
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(lm.name, px + 7, py);
  }

  // 7. North Arrow (top-right)
  const naX = mapSize - 38;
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

  // 8. 20 km Scale Bar (bottom-left of map)
  const sbW = 20 * pxPerKm;
  const sbX = 24;
  const sbY = mapSize - 28;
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
  ctx.fillText('10 km', sbX + sbW / 2, sbY - 4);
  ctx.textAlign = 'right';
  ctx.fillText('20 km', sbX + sbW, sbY - 4);

  // 9. Cartographic Footer & Legend (core eruption & wind variables)
  const subtitle = buildCoreVariablesCaption(params, stats, simTimeText, importedName);

  drawFooterBar(ctx, mapSize, mapSize, footerH, preset, stats, subtitle);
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
