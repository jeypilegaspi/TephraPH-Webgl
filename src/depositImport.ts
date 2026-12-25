import { DEPOSIT_GRID_RES, VolcanoPreset, WORLD_SIZE_KM } from './types';

export type DepositValueUnit = 'auto' | 'kg_m2' | 'cm' | 'mm';

export interface ImportedDepositResult {
  fileName: string;
  format: 'CSV/Table' | 'ESRI ASCII Grid' | 'GeoJSON';
  unitUsed: 'kg/m²' | 'cm' | 'mm';
  sampleCount: number;
  inBoundsCount: number;
  maxDepositKgM2: number;
  grid: Float32Array;
}

const HALF_WORLD = WORLD_SIZE_KM * 0.5;
const KM_PER_DEG_LAT = 111.32;

export function latLonToWorldKm(
  lat: number,
  lon: number,
  preset: VolcanoPreset
): [number, number] {
  const kmPerDegLon = KM_PER_DEG_LAT * Math.cos((preset.lat * Math.PI) / 180);
  const xKm = (lon - preset.lon) * kmPerDegLon;
  // North = -Z in Three.js world space
  const zKm = (preset.lat - lat) * KM_PER_DEG_LAT;
  return [xKm, zKm];
}

export function worldKmToLatLon(
  xKm: number,
  zKm: number,
  preset: VolcanoPreset
): [number, number] {
  const kmPerDegLon = KM_PER_DEG_LAT * Math.cos((preset.lat * Math.PI) / 180);
  const lat = preset.lat - zKm / KM_PER_DEG_LAT;
  const lon = preset.lon + xKm / kmPerDegLon;
  return [lat, lon];
}

function unitScaleToKgM2(unit: DepositValueUnit, detectedHint?: string): { scale: number; label: 'kg/m²' | 'cm' | 'mm' } {
  if (unit === 'cm') return { scale: 10.0, label: 'cm' };
  if (unit === 'mm') return { scale: 1.0, label: 'mm' };
  if (unit === 'kg_m2') return { scale: 1.0, label: 'kg/m²' };

  const hint = (detectedHint ?? '').toLowerCase();
  if (hint.includes('cm') || hint.includes('thick_cm')) return { scale: 10.0, label: 'cm' };
  if (hint.includes('mm')) return { scale: 1.0, label: 'mm' };
  return { scale: 1.0, label: 'kg/m²' };
}

interface DepositPoint {
  xKm: number;
  zKm: number;
  kgM2: number;
}

function gridPointsToDepositArray(points: DepositPoint[]): {
  grid: Float32Array;
  inBoundsCount: number;
  maxDepositKgM2: number;
} {
  const grid = new Float32Array(DEPOSIT_GRID_RES * DEPOSIT_GRID_RES);
  const inBounds = points.filter(
    (p) =>
      Number.isFinite(p.xKm) &&
      Number.isFinite(p.zKm) &&
      Number.isFinite(p.kgM2) &&
      p.kgM2 >= 0 &&
      Math.abs(p.xKm) <= HALF_WORLD &&
      Math.abs(p.zKm) <= HALF_WORLD
  );

  if (inBounds.length === 0) {
    return { grid, inBoundsCount: 0, maxDepositKgM2: 0 };
  }

  const cellKm = WORLD_SIZE_KM / (DEPOSIT_GRID_RES - 1);

  if (inBounds.length <= 450) {
    // Sparse scattered field observations -> smooth Gaussian / IDW interpolation
    const weightSum = new Float32Array(DEPOSIT_GRID_RES * DEPOSIT_GRID_RES);
    const radiusKm = inBounds.length < 25 ? 14.0 : inBounds.length < 120 ? 9.5 : 5.5;
    const radiusCells = Math.ceil(radiusKm / cellKm);
    const sigmaSq = Math.pow(radiusKm * 0.42, 2);

    for (const pt of inBounds) {
      const cx = Math.round(((pt.xKm + HALF_WORLD) / WORLD_SIZE_KM) * (DEPOSIT_GRID_RES - 1));
      const cz = Math.round(((pt.zKm + HALF_WORLD) / WORLD_SIZE_KM) * (DEPOSIT_GRID_RES - 1));

      const minZ = Math.max(0, cz - radiusCells);
      const maxZ = Math.min(DEPOSIT_GRID_RES - 1, cz + radiusCells);
      const minX = Math.max(0, cx - radiusCells);
      const maxX = Math.min(DEPOSIT_GRID_RES - 1, cx + radiusCells);

      for (let gz = minZ; gz <= maxZ; gz++) {
        const z = -HALF_WORLD + gz * cellKm;
        const dz = z - pt.zKm;
        for (let gx = minX; gx <= maxX; gx++) {
          const x = -HALF_WORLD + gx * cellKm;
          const dx = x - pt.xKm;
          const dSq = dx * dx + dz * dz;
          if (dSq > radiusKm * radiusKm) continue;
          const w = Math.exp(-dSq / (2 * sigmaSq)) / (0.35 + dSq * 0.25);
          const idx = gz * DEPOSIT_GRID_RES + gx;
          grid[idx] += pt.kgM2 * w;
          weightSum[idx] += w;
        }
      }
    }

    let maxDeposit = 0;
    for (let i = 0; i < grid.length; i++) {
      if (weightSum[i] > 1e-5) {
        // Taper smoothly toward 0 at very low total weight edges
        const edgeFade = Math.min(1, weightSum[i] * 8);
        grid[i] = (grid[i] / weightSum[i]) * edgeFade;
        if (grid[i] > maxDeposit) maxDeposit = grid[i];
      }
    }
    return { grid, inBoundsCount: inBounds.length, maxDepositKgM2: maxDeposit };
  }

  // Dense gridded table (e.g. Tephra2 / Tephra4D grid or exported CSV) -> local bilinear splat
  const weightSum = new Float32Array(DEPOSIT_GRID_RES * DEPOSIT_GRID_RES);
  for (const pt of inBounds) {
    const fx = ((pt.xKm + HALF_WORLD) / WORLD_SIZE_KM) * (DEPOSIT_GRID_RES - 1);
    const fz = ((pt.zKm + HALF_WORLD) / WORLD_SIZE_KM) * (DEPOSIT_GRID_RES - 1);
    const x0 = Math.floor(fx);
    const z0 = Math.floor(fz);
    const tx = fx - x0;
    const tz = fz - z0;

    const corners: Array<[number, number, number]> = [
      [x0, z0, (1 - tx) * (1 - tz)],
      [x0 + 1, z0, tx * (1 - tz)],
      [x0, z0 + 1, (1 - tx) * tz],
      [x0 + 1, z0 + 1, tx * tz],
    ];
    for (const [gx, gz, w] of corners) {
      if (gx < 0 || gx >= DEPOSIT_GRID_RES || gz < 0 || gz >= DEPOSIT_GRID_RES || w <= 0) continue;
      const idx = gz * DEPOSIT_GRID_RES + gx;
      grid[idx] += pt.kgM2 * w;
      weightSum[idx] += w;
    }
  }

  let maxDeposit = 0;
  for (let i = 0; i < grid.length; i++) {
    if (weightSum[i] > 0) {
      grid[i] /= weightSum[i];
      if (grid[i] > maxDeposit) maxDeposit = grid[i];
    }
  }
  return { grid, inBoundsCount: inBounds.length, maxDepositKgM2: maxDeposit };
}

function pointInRing(x: number, z: number, ring: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    const intersect = zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function parseAsciiGrid(
  text: string,
  fileName: string,
  preset: VolcanoPreset,
  unit: DepositValueUnit
): ImportedDepositResult {
  const lines = text.trim().split(/\r?\n/);
  const headers: Record<string, number> = {};
  let dataStart = 0;

  for (let i = 0; i < Math.min(lines.length, 10); i++) {
    const parts = lines[i].trim().split(/\s+/);
    if (parts.length === 2 && /^[a-zA-Z_]+$/.test(parts[0])) {
      headers[parts[0].toLowerCase()] = parseFloat(parts[1]);
      dataStart = i + 1;
    } else {
      break;
    }
  }

  const ncols = Math.round(headers.ncols ?? 0);
  const nrows = Math.round(headers.nrows ?? 0);
  const cellsize = headers.cellsize ?? 0;
  const nodata = headers.nodata_value ?? -9999;
  const xll = headers.xllcenter ?? (headers.xllcorner ?? 0) + cellsize * 0.5;
  const yll = headers.yllcenter ?? (headers.yllcorner ?? 0) + cellsize * 0.5;

  if (ncols <= 0 || nrows <= 0 || cellsize <= 0) {
    throw new Error('Invalid ESRI ASCII Grid header (missing ncols/nrows/cellsize).');
  }

  const { scale, label } = unitScaleToKgM2(unit);
  const values = lines
    .slice(dataStart)
    .join(' ')
    .trim()
    .split(/\s+/)
    .map(Number);

  const isGeographic = Math.abs(xll) <= 180 && Math.abs(yll) <= 90 && cellsize < 5;
  const points: DepositPoint[] = [];

  for (let r = 0; r < nrows; r++) {
    const rowY = yll + (nrows - 1 - r) * cellsize;
    for (let c = 0; c < ncols; c++) {
      const val = values[r * ncols + c];
      if (!Number.isFinite(val) || Math.abs(val - nodata) < 1e-6 || val < 0) continue;
      const colX = xll + c * cellsize;
      const [xKm, zKm] = isGeographic
        ? latLonToWorldKm(rowY, colX, preset)
        : [colX, -rowY];
      points.push({ xKm, zKm, kgM2: val * scale });
    }
  }

  const { grid, inBoundsCount, maxDepositKgM2 } = gridPointsToDepositArray(points);
  return {
    fileName,
    format: 'ESRI ASCII Grid',
    unitUsed: label,
    sampleCount: points.length,
    inBoundsCount,
    maxDepositKgM2,
    grid,
  };
}

function extractGeoJsonValue(props: Record<string, unknown> | null | undefined): {
  value: number | null;
  hint: string;
} {
  if (!props) return { value: null, hint: '' };
  const keys = Object.keys(props);
  const preferred = [
    'mass_kg_m2',
    'kg_m2',
    'mass',
    'load',
    'deposit',
    'thickness_cm',
    'cm',
    'thickness_mm',
    'mm',
    'thickness',
    'isopach',
    'value',
    'val',
    'level',
  ];
  for (const key of preferred) {
    const match = keys.find((k) => k.toLowerCase() === key || k.toLowerCase().includes(key));
    if (match) {
      const num = Number(props[match]);
      if (Number.isFinite(num)) return { value: num, hint: match };
    }
  }
  for (const k of keys) {
    const num = Number(props[k]);
    if (Number.isFinite(num)) return { value: num, hint: k };
  }
  return { value: null, hint: '' };
}

function parseGeoJson(
  text: string,
  fileName: string,
  preset: VolcanoPreset,
  unit: DepositValueUnit
): ImportedDepositResult {
  const parsed = JSON.parse(text) as {
    type?: string;
    features?: Array<{
      geometry?: { type: string; coordinates: unknown };
      properties?: Record<string, unknown>;
    }>;
  };

  const features =
    parsed.type === 'FeatureCollection' && Array.isArray(parsed.features)
      ? parsed.features
      : [];

  if (features.length === 0) {
    throw new Error('GeoJSON contains no features.');
  }

  const points: DepositPoint[] = [];
  const polygons: Array<{ ring: Array<[number, number]>; kgM2: number }> = [];
  let unitLabel: 'kg/m²' | 'cm' | 'mm' = 'kg/m²';

  for (const f of features) {
    const geom = f.geometry;
    if (!geom) continue;
    const { value, hint } = extractGeoJsonValue(f.properties);
    if (value === null || value < 0) continue;
    const { scale, label } = unitScaleToKgM2(unit, hint);
    unitLabel = label;
    const kgM2 = value * scale;

    if (geom.type === 'Point') {
      const [lon, lat] = geom.coordinates as [number, number];
      const [xKm, zKm] = latLonToWorldKm(lat, lon, preset);
      points.push({ xKm, zKm, kgM2 });
    } else if (geom.type === 'LineString') {
      for (const coord of geom.coordinates as Array<[number, number]>) {
        const [xKm, zKm] = latLonToWorldKm(coord[1], coord[0], preset);
        points.push({ xKm, zKm, kgM2 });
      }
    } else if (geom.type === 'MultiLineString') {
      for (const line of geom.coordinates as Array<Array<[number, number]>>) {
        for (const coord of line) {
          const [xKm, zKm] = latLonToWorldKm(coord[1], coord[0], preset);
          points.push({ xKm, zKm, kgM2 });
        }
      }
    } else if (geom.type === 'Polygon') {
      const outer = (geom.coordinates as Array<Array<[number, number]>>)[0];
      if (outer?.length >= 3) {
        polygons.push({
          ring: outer.map(([lon, lat]) => latLonToWorldKm(lat, lon, preset)),
          kgM2,
        });
      }
    } else if (geom.type === 'MultiPolygon') {
      for (const poly of geom.coordinates as Array<Array<Array<[number, number]>>>) {
        const outer = poly[0];
        if (outer?.length >= 3) {
          polygons.push({
            ring: outer.map(([lon, lat]) => latLonToWorldKm(lat, lon, preset)),
            kgM2,
          });
        }
      }
    }
  }

  let grid: Float32Array = new Float32Array(DEPOSIT_GRID_RES * DEPOSIT_GRID_RES);
  let inBoundsCount = 0;
  let maxDepositKgM2 = 0;

  if (points.length > 0) {
    const res = gridPointsToDepositArray(points);
    grid = res.grid;
    inBoundsCount = res.inBoundsCount;
    maxDepositKgM2 = res.maxDepositKgM2;
  }

  if (polygons.length > 0) {
    const cellKm = WORLD_SIZE_KM / (DEPOSIT_GRID_RES - 1);
    for (const poly of polygons) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const [x, z] of poly.ring) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }

      const gx0 = Math.max(0, Math.floor(((minX + HALF_WORLD) / WORLD_SIZE_KM) * (DEPOSIT_GRID_RES - 1)));
      const gx1 = Math.min(DEPOSIT_GRID_RES - 1, Math.ceil(((maxX + HALF_WORLD) / WORLD_SIZE_KM) * (DEPOSIT_GRID_RES - 1)));
      const gz0 = Math.max(0, Math.floor(((minZ + HALF_WORLD) / WORLD_SIZE_KM) * (DEPOSIT_GRID_RES - 1)));
      const gz1 = Math.min(DEPOSIT_GRID_RES - 1, Math.ceil(((maxZ + HALF_WORLD) / WORLD_SIZE_KM) * (DEPOSIT_GRID_RES - 1)));

      for (let gz = gz0; gz <= gz1; gz++) {
        const z = -HALF_WORLD + gz * cellKm;
        for (let gx = gx0; gx <= gx1; gx++) {
          const x = -HALF_WORLD + gx * cellKm;
          if (pointInRing(x, z, poly.ring)) {
            const idx = gz * DEPOSIT_GRID_RES + gx;
            if (poly.kgM2 > grid[idx]) {
              grid[idx] = poly.kgM2;
              if (poly.kgM2 > maxDepositKgM2) maxDepositKgM2 = poly.kgM2;
            }
          }
        }
      }
      inBoundsCount++;
    }
  }

  return {
    fileName,
    format: 'GeoJSON',
    unitUsed: unitLabel,
    sampleCount: points.length + polygons.length,
    inBoundsCount,
    maxDepositKgM2,
    grid,
  };
}

function parseDelimitedTable(
  text: string,
  fileName: string,
  preset: VolcanoPreset,
  unit: DepositValueUnit
): ImportedDepositResult {
  const rawLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('//'));

  if (rawLines.length < 2) {
    throw new Error('Table file has too few rows to import.');
  }

  const splitRow = (line: string): string[] =>
    line.includes(',')
      ? line.split(',').map((s) => s.trim())
      : line.split(/[\t\s]+/).map((s) => s.trim());

  const firstTokens = splitRow(rawLines[0]);
  const hasHeader = firstTokens.some((tok) => Number.isNaN(Number(tok)));

  let latIdx = -1;
  let lonIdx = -1;
  let xIdx = -1;
  let zIdx = -1;
  let valIdx = -1;
  let valHint = '';

  if (hasHeader) {
    const lower = firstTokens.map((h) => h.toLowerCase().replace(/[^a-z0-9_]/g, ''));
    latIdx = lower.findIndex((h) => h === 'lat' || h === 'latitude' || h === 'northing_deg');
    lonIdx = lower.findIndex((h) => h === 'lon' || h === 'lng' || h === 'long' || h === 'longitude');
    xIdx = lower.findIndex((h) => h === 'x' || h === 'x_km' || h === 'xkm' || h === 'east_km');
    zIdx = lower.findIndex((h) => h === 'z' || h === 'z_km' || h === 'zkm' || h === 'y' || h === 'y_km');

    const valPriority = [
      'mass_kg_m2',
      'kg_m2',
      'mass',
      'load',
      'deposit',
      'thickness_cm',
      'thickness_mm',
      'thickness',
      'cm',
      'mm',
      'tephra',
      'value',
    ];
    for (const key of valPriority) {
      const idx = lower.findIndex((h) => h === key || h.includes(key));
      if (idx !== -1 && idx !== latIdx && idx !== lonIdx && idx !== xIdx && idx !== zIdx) {
        valIdx = idx;
        valHint = firstTokens[idx];
        break;
      }
    }
    if (valIdx === -1) {
      valIdx = firstTokens.length - 1;
      valHint = firstTokens[valIdx];
    }
  } else {
    // Headerless Tephra2/Tephra4D style:
    // 3 cols -> col0 col1 val | 4+ cols -> col0 col1 elev val
    valIdx = firstTokens.length >= 4 ? 3 : 2;
  }

  const { scale, label } = unitScaleToKgM2(unit, valHint);
  const startRow = hasHeader ? 1 : 0;
  const rows: number[][] = [];

  for (let i = startRow; i < rawLines.length; i++) {
    const cols = splitRow(rawLines[i]).map(Number);
    if (cols.length >= 3 && cols.every((n) => Number.isFinite(n))) {
      rows.push(cols);
    }
  }

  if (rows.length === 0) {
    throw new Error('No numeric deposit rows found in file.');
  }

  // Infer coordinate mode if headerless
  let mode: 'latlon' | 'lonlat' | 'local_km' = 'local_km';
  if (latIdx !== -1 && lonIdx !== -1) {
    mode = 'latlon';
  } else if (xIdx !== -1 && zIdx !== -1) {
    mode = 'local_km';
  } else {
    const c0 = rows[0][0];
    const c1 = rows[0][1];
    if (c0 >= 100 && c0 <= 145 && c1 >= 0 && c1 <= 30) {
      mode = 'lonlat';
    } else if (c1 >= 100 && c1 <= 145 && c0 >= 0 && c0 <= 30) {
      mode = 'latlon';
      latIdx = 0;
      lonIdx = 1;
    } else {
      mode = 'local_km';
      xIdx = 0;
      zIdx = 1;
    }
  }

  const points: DepositPoint[] = [];
  for (const r of rows) {
    const rawVal = r[valIdx];
    if (!Number.isFinite(rawVal) || rawVal < 0) continue;

    let xKm = 0;
    let zKm = 0;
    if (mode === 'latlon') {
      [xKm, zKm] = latLonToWorldKm(r[latIdx], r[lonIdx], preset);
    } else if (mode === 'lonlat') {
      [xKm, zKm] = latLonToWorldKm(r[1], r[0], preset);
    } else {
      xKm = r[xIdx];
      zKm = r[zIdx];
    }

    points.push({ xKm, zKm, kgM2: rawVal * scale });
  }

  const { grid, inBoundsCount, maxDepositKgM2 } = gridPointsToDepositArray(points);
  return {
    fileName,
    format: 'CSV/Table',
    unitUsed: label,
    sampleCount: points.length,
    inBoundsCount,
    maxDepositKgM2,
    grid,
  };
}

export async function parseDepositFile(
  file: File,
  preset: VolcanoPreset,
  unit: DepositValueUnit = 'auto'
): Promise<ImportedDepositResult> {
  const text = await file.text();
  const lowerName = file.name.toLowerCase();

  if (lowerName.endsWith('.asc') || /^ncols\s+\d+/i.test(text.trim())) {
    return parseAsciiGrid(text, file.name, preset, unit);
  }
  if (lowerName.endsWith('.geojson') || lowerName.endsWith('.json') || text.trim().startsWith('{')) {
    return parseGeoJson(text, file.name, preset, unit);
  }
  return parseDelimitedTable(text, file.name, preset, unit);
}

/**
 * Exports the current deposit grid as a georeferenced CSV ready for GIS or re-import.
 */
export function exportDepositGridToCsv(
  depositGrid: Float32Array,
  preset: VolcanoPreset
): string {
  const cellKm = WORLD_SIZE_KM / (DEPOSIT_GRID_RES - 1);
  const lines = ['lat,lon,x_km,z_km,mass_kg_m2,thickness_cm'];

  for (let gz = 0; gz < DEPOSIT_GRID_RES; gz++) {
    const zKm = -HALF_WORLD + gz * cellKm;
    for (let gx = 0; gx < DEPOSIT_GRID_RES; gx++) {
      const kgM2 = depositGrid[gz * DEPOSIT_GRID_RES + gx];
      if (kgM2 < 0.05) continue;
      const xKm = -HALF_WORLD + gx * cellKm;
      const [lat, lon] = worldKmToLatLon(xKm, zKm, preset);
      lines.push(
        `${lat.toFixed(5)},${lon.toFixed(5)},${xKm.toFixed(2)},${zKm.toFixed(2)},${kgM2.toFixed(2)},${(kgM2 / 10).toFixed(3)}`
      );
    }
  }
  return lines.join('\n');
}
