import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  DemManifest,
  LoadedFullDem,
  sampleFullDemBaseMeters,
} from '../src/demLoader';
import { getVolcanoPresetById } from '../src/presets';
import { solveHotGasPlume } from '../src/plumeSolver';
import { Tephra4DSimulation } from '../src/simulation';
import {
  evaluateSimulationState,
  LoadedTimeSeries,
  parseTimeSeriesFile,
} from '../src/timeSeries';
import {
  DEPOSIT_GRID_RES,
  geoToWorldKm,
  NEAR_DEPOSIT_GRID_RES,
  NEAR_DEPOSIT_SPAN_KM,
  SimulationDurationConfig,
  VolcanoPreset,
  WORLD_HEIGHT_KM,
  WORLD_WIDTH_KM,
} from '../src/types';
import { getWrfWindModel } from '../src/windArrows';

const ROOT = process.cwd();
const HALF_WORLD_X = WORLD_WIDTH_KM * 0.5;
const HALF_WORLD_Z = WORLD_HEIGHT_KM * 0.5;
const REG_CELL_DX_KM = WORLD_WIDTH_KM / (DEPOSIT_GRID_RES - 1);
const REG_CELL_DZ_KM = WORLD_HEIGHT_KM / (DEPOSIT_GRID_RES - 1);
const CELL_AREA_KM2 = REG_CELL_DX_KM * REG_CELL_DZ_KM;

const NEAR_HALF_SPAN_KM = NEAR_DEPOSIT_SPAN_KM * 0.5;
const NEAR_CELL_STEP_KM = NEAR_DEPOSIT_SPAN_KM / (NEAR_DEPOSIT_GRID_RES - 1);
const NEAR_CELL_AREA_KM2 = NEAR_CELL_STEP_KM * NEAR_CELL_STEP_KM;

type ValidationRunMode = 'prescribed' | 'coupled' | 'both';

function metersToSceneY(elevMeters: number, verticalExaggeration = 2.0): number {
  if (elevMeters > 0) return (elevMeters / 1000) * verticalExaggeration + 0.015;
  return -0.04 - 1.6 * (1 - Math.exp(elevMeters / 1600));
}

class HeadlessGebcoTerrain {
  private preset: VolcanoPreset;
  private readonly dem: LoadedFullDem;
  private readonly verticalExaggeration = 2.0;

  constructor(preset: VolcanoPreset, dem: LoadedFullDem) {
    this.preset = preset;
    this.dem = dem;
  }

  public setPreset(preset: VolcanoPreset): void {
    this.preset = preset;
  }

  public getVentWorldXZ(): [number, number] {
    return [this.preset.ventXKm, this.preset.ventZKm];
  }

  public sampleElevationMeters(xKm: number, zKm: number): number {
    return sampleFullDemBaseMeters(this.dem, xKm, zKm);
  }

  public sampleGroundKmASL(xKm: number, zKm: number): number {
    return Math.max(this.sampleElevationMeters(xKm, zKm), 0) / 1000.0;
  }

  public sampleTerrainGradient(xKm: number, zKm: number): [number, number] {
    const h = 0.6;
    const gx = (this.sampleGroundKmASL(xKm + h, zKm) - this.sampleGroundKmASL(xKm - h, zKm)) / (2 * h);
    const gz = (this.sampleGroundKmASL(xKm, zKm + h) - this.sampleGroundKmASL(xKm, zKm - h)) / (2 * h);
    return [gx, gz];
  }

  public sampleSurfaceY(xKm: number, zKm: number): number {
    return Math.max(metersToSceneY(this.sampleElevationMeters(xKm, zKm), this.verticalExaggeration), 0);
  }

  public altitudeKmASLToRenderY(xKm: number, zKm: number, altKmASL: number): number {
    const groundKm = this.sampleGroundKmASL(xKm, zKm);
    const surfaceY = this.sampleSurfaceY(xKm, zKm);
    const altAboveGround = Math.max(0, altKmASL - groundKm);
    const terrainBoost = Math.max(0, surfaceY - groundKm);
    return Math.max(surfaceY, altKmASL + terrainBoost * Math.exp(-altAboveGround / 6.0));
  }

  public getVentElevationKmASL(): number {
    return this.sampleGroundKmASL(this.preset.ventXKm, this.preset.ventZKm);
  }

  public getVentPosition(): THREE.Vector3 {
    const vx = this.preset.ventXKm;
    const vz = this.preset.ventZKm;
    return new THREE.Vector3(vx, this.sampleSurfaceY(vx, vz) + 0.06, vz);
  }
}

function loadFullDemFromDisk(): LoadedFullDem {
  const manifestPath = path.join(ROOT, 'public', 'dem', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as DemManifest;
  const fr = manifest.fullRange!;
  const binPath = path.join(ROOT, 'public', 'dem', fr.file);
  const buf = fs.readFileSync(binPath);
  const elevationsM = new Int16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
  return {
    kind: 'full-range',
    source: manifest.source,
    resolutionArcSec: fr.resolutionArcSec ?? manifest.resolutionArcSec,
    gridWidth: fr.gridWidth,
    gridHeight: fr.gridHeight,
    latMin: fr.latMin,
    latMax: fr.latMax,
    lonMin: fr.lonMin,
    lonMax: fr.lonMax,
    centerLat: fr.centerLat,
    centerLon: fr.centerLon,
    worldWidthKm: fr.worldWidthKm,
    worldHeightKm: fr.worldHeightKm,
    elevationsM,
    meta: fr,
    detailTiles: [],
  };
}

async function loadTimeSeriesFromDisk(relPath: string): Promise<LoadedTimeSeries> {
  const fullPath = path.join(ROOT, relPath);
  const text = fs.readFileSync(fullPath, 'utf-8');
  const fakeFile = {
    name: path.basename(fullPath),
    text: async () => text,
  } as unknown as File;
  return parseTimeSeriesFile(fakeFile);
}

/**
 * Strips prescribed columnHeightKm / dColumnHeightKmPerMin from a LoadedTimeSeries so
 * evaluateSimulationState returns hasExplicitHeightTrack = false & coupledBuoyancy = true,
 * forcing Tephra4DSimulation to solve solveHotGasPlume(t) dynamically at every step.
 */
function stripPrescribedHeight(ts: LoadedTimeSeries): LoadedTimeSeries {
  return {
    ...ts,
    keyframes: ts.keyframes.map((k) => {
      const copy = { ...k };
      delete copy.columnHeightKm;
      delete copy.dColumnHeightKmPerMin;
      return copy;
    }),
    activeFields: ts.activeFields.filter((f) => f !== 'Column Height'),
  };
}

/**
 * Integrates isopach areas using the 257x257 high-res near-vent nest (468.75 m cells)
 * inside ±60 km of the active vent and the 385x385 regional grid strictly outside ±60 km.
 */
function computeNestedIsopachAreasKm2(
  sim: Tephra4DSimulation,
  thresholdsCm: number[],
  kgM2PerCm: number,
  layer: 'airfall' | 'total' = 'airfall'
): Record<string, number> {
  const [ventXKm, ventZKm] = sim.getNearGridCenterWorldXZ();
  const nearGrid = layer === 'total' ? sim.nearDepositGrid : sim.nearTephraFallGrid;
  const regGrid = layer === 'total' ? sim.depositGrid : sim.tephraFallGrid;
  const areasKm2 = thresholdsCm.map(() => 0);

  // 1. Inside ±60 km: integrate over the 256x256 cell centers of the 257x257 near nest (exact 14,400 km^2)
  const nearCells = NEAR_DEPOSIT_GRID_RES - 1;
  for (let iz = 0; iz < nearCells; iz++) {
    const row0 = iz * NEAR_DEPOSIT_GRID_RES;
    const row1 = (iz + 1) * NEAR_DEPOSIT_GRID_RES;
    for (let ix = 0; ix < nearCells; ix++) {
      const kgM2 =
        0.25 *
        (nearGrid[row0 + ix] +
          nearGrid[row0 + ix + 1] +
          nearGrid[row1 + ix] +
          nearGrid[row1 + ix + 1]);
      const cm = kgM2 / kgM2PerCm;
      for (let k = 0; k < thresholdsCm.length; k++) {
        if (cm >= thresholdsCm[k]) areasKm2[k] += NEAR_CELL_AREA_KM2;
      }
    }
  }

  // 2. Outside ±60 km: integrate over regional 384x384 cell centers strictly outside the near box
  const regCells = DEPOSIT_GRID_RES - 1;
  for (let iz = 0; iz < regCells; iz++) {
    const zKm = -HALF_WORLD_Z + (iz + 0.5) * REG_CELL_DZ_KM;
    const inNearZ = Math.abs(zKm - ventZKm) <= NEAR_HALF_SPAN_KM;
    const row0 = iz * DEPOSIT_GRID_RES;
    const row1 = (iz + 1) * DEPOSIT_GRID_RES;
    for (let ix = 0; ix < regCells; ix++) {
      if (inNearZ) {
        const xKm = -HALF_WORLD_X + (ix + 0.5) * REG_CELL_DX_KM;
        if (Math.abs(xKm - ventXKm) <= NEAR_HALF_SPAN_KM) continue;
      }
      const kgM2 =
        0.25 *
        (regGrid[row0 + ix] +
          regGrid[row0 + ix + 1] +
          regGrid[row1 + ix] +
          regGrid[row1 + ix + 1]);
      const cm = kgM2 / kgM2PerCm;
      for (let k = 0; k < thresholdsCm.length; k++) {
        if (cm >= thresholdsCm[k]) areasKm2[k] += CELL_AREA_KM2;
      }
    }
  }

  const out: Record<string, number> = {};
  for (let k = 0; k < thresholdsCm.length; k++) {
    out[`>=${thresholdsCm[k]}cm`] = Math.round(areasKm2[k]);
  }
  return out;
}

/**
 * Computes exact theoretical Hermite-integrated solid mass budget from the forcing schedule
 * using the exact simulation.ts mass conservation formula for cross-verification.
 */
function computeScheduleMassBudget(
  preset: VolcanoPreset,
  ts: LoadedTimeSeries,
  simEndMin: number
): { totalSolidKg: number; airfallSolidKg: number; pdcSolidKg: number } {
  const durations: SimulationDurationConfig = {
    eruptionDurationMin: ts.detectedEruptionEndMin,
    simulationDurationMin: simEndMin,
  };
  const fixedDt = simEndMin >= 120 ? 0.75 : simEndMin > 60 ? 0.5 : 0.25;
  let t = 0;
  let simMinutes = 0;
  let totalSolidKg = 0;
  let airfallSolidKg = 0;
  let pdcSolidKg = 0;

  while (t < simEndMin) {
    const dtMin = Math.min(fixedDt, simEndMin - t);
    t += dtMin;
    simMinutes += dtMin;
    const state = evaluateSimulationState(simMinutes, preset.params, durations, ts, 'hermite');
    const p = state.params;
    if (state.intensity > 0.01 && p.massEruptionRate > 0.005) {
      const gasFrac0 = THREE.MathUtils.clamp(p.gasMassFractionPct / 100, 0.005, 0.15);
      const dM = p.massEruptionRate * 1e7 * state.intensity * (1.0 - gasFrac0) * (dtMin * 60.0);
      const pdcFrac = p.pdcEngineEnabled
        ? THREE.MathUtils.clamp(p.pdcCollapseFractionPct / 100.0, 0, 1)
        : 0;
      totalSolidKg += dM;
      pdcSolidKg += dM * pdcFrac;
      airfallSolidKg += dM * (1.0 - pdcFrac);
    }
  }
  return { totalSolidKg, airfallSolidKg, pdcSolidKg };
}

/**
 * Mirrors Tephra4DSimulation.stepInternal coupled plume solves over the exact scrubTo timesteps
 * to report exact peak & active-time-weighted mean coupled plume top/LNB used during a coupled run.
 */
function computeCoupledPlumeTelemetry(
  preset: VolcanoPreset,
  terrain: HeadlessGebcoTerrain,
  coupledTs: LoadedTimeSeries,
  simEndMin: number
) {
  const durations: SimulationDurationConfig = {
    eruptionDurationMin: coupledTs.detectedEruptionEndMin,
    simulationDurationMin: simEndMin,
  };
  const ventElev = terrain.getVentElevationKmASL();
  const fixedDt = simEndMin >= 120 ? 0.75 : simEndMin > 60 ? 0.5 : 0.25;
  let t = 0;
  let simMinutes = 0;
  let activeSteps = 0;
  let activeTimeMin = 0;
  let collapseSteps = 0;
  let peakFullTopKm = 0;
  let peakFullLnbKm = 0;
  let peakEffTopKm = 0;
  let peakEffLnbKm = 0;
  let sumEffTopDt = 0;
  let sumEffLnbDt = 0;
  let sumFullTopDt = 0;

  while (t < simEndMin) {
    const dtMin = Math.min(fixedDt, simEndMin - t);
    t += dtMin;
    simMinutes += dtMin;
    const state = evaluateSimulationState(
      simMinutes,
      { ...preset.params, coupledBuoyancy: true },
      durations,
      coupledTs,
      'hermite'
    );
    const params = state.params;
    const intensity = state.intensity;
    if (intensity <= 0.01) continue;

    const fullParams = { ...params, massEruptionRate: params.massEruptionRate * intensity };
    const fullSol = solveHotGasPlume(ventElev, fullParams, simMinutes, false, preset.ventXKm, preset.ventZKm);
    const isCollapsing = fullSol.isCollapsing;
    const pdcFraction = params.pdcEngineEnabled
      ? isCollapsing
        ? 1.0
        : THREE.MathUtils.clamp(params.pdcCollapseFractionPct / 100.0, 0, 1)
      : 0;

    let effSol = fullSol;
    if (!isCollapsing && pdcFraction > 0.01 && pdcFraction < 0.99) {
      effSol = solveHotGasPlume(
        ventElev,
        {
          ...fullParams,
          massEruptionRate: Math.max(0.01, fullParams.massEruptionRate * (1.0 - pdcFraction)),
        },
        simMinutes,
        false,
        preset.ventXKm,
        preset.ventZKm
      );
    }

    activeSteps++;
    activeTimeMin += dtMin;
    if (isCollapsing) collapseSteps++;
    if (fullSol.topKmASL > peakFullTopKm) {
      peakFullTopKm = fullSol.topKmASL;
      peakFullLnbKm = fullSol.lnbKmASL;
    }
    if (effSol.topKmASL > peakEffTopKm) {
      peakEffTopKm = effSol.topKmASL;
      peakEffLnbKm = effSol.lnbKmASL;
    }
    sumFullTopDt += fullSol.topKmASL * dtMin;
    sumEffTopDt += effSol.topKmASL * dtMin;
    sumEffLnbDt += effSol.lnbKmASL * dtMin;
  }

  return {
    activeSteps,
    activeTimeMin,
    collapseSteps,
    peakFullTopKm,
    peakFullLnbKm,
    meanFullTopKm: activeTimeMin > 0 ? sumFullTopDt / activeTimeMin : 0,
    peakEffTopKm,
    peakEffLnbKm,
    meanEffTopKm: activeTimeMin > 0 ? sumEffTopDt / activeTimeMin : 0,
    meanEffLnbKm: activeTimeMin > 0 ? sumEffLnbDt / activeTimeMin : 0,
  };
}

interface StationRecord {
  id: string;
  name: string;
  sector: string;
  lat: number;
  lon: number;
  obsCm: number;
  obsKgM2: number;
}

interface ScoredRow {
  id: string;
  name: string;
  sector: string;
  lat: number;
  lon: number;
  xKm: number;
  zKm: number;
  obsCm: number;
  simAirCm: number;
  simTotCm: number;
  simUseCm: number;
  ratio: number;
}

function parsePinatuboStations(): StationRecord[] {
  const lines = fs
    .readFileSync(path.join(ROOT, 'validation', 'pinatubo_1991_station_records.csv'), 'utf-8')
    .trim()
    .split(/\r?\n/);
  const out: StationRecord[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    out.push({
      id: cols[0],
      name: cols[1],
      sector: cols[2],
      lat: Number(cols[3]),
      lon: Number(cols[4]),
      obsCm: Number(cols[5]),
      obsKgM2: Number(cols[7]),
    });
  }
  return out;
}

function parseTaalStations(): StationRecord[] {
  const lines = fs
    .readFileSync(path.join(ROOT, 'validation', 'taal_2020_station_records.csv'), 'utf-8')
    .trim()
    .split(/\r?\n/);
  const out: StationRecord[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    const cm = Number(cols[5]);
    out.push({
      id: cols[0],
      name: cols[1],
      sector: cols[7],
      lat: Number(cols[3]),
      lon: Number(cols[4]),
      obsCm: cm,
      obsKgM2: cm * 10.0,
    });
  }
  return out;
}

function summarizeRows(rows: Array<{ obsCm: number; simUseCm: number }>) {
  const n = rows.length;
  let f2 = 0;
  let f5 = 0;
  let f10 = 0;
  let sumLogRatio = 0;
  let sumSqLogRatio = 0;

  for (const r of rows) {
    const ratio = r.simUseCm / Math.max(1e-6, r.obsCm);
    if (ratio >= 0.5 && ratio <= 2.0) f2++;
    if (ratio >= 0.2 && ratio <= 5.0) f5++;
    if (ratio >= 0.1 && ratio <= 10.0) f10++;
    const lr = Math.log10(Math.max(1e-4, r.simUseCm) / Math.max(1e-4, r.obsCm));
    sumLogRatio += lr;
    sumSqLogRatio += lr * lr;
  }

  return {
    n,
    f2Count: f2,
    f5Count: f5,
    f10Count: f10,
    fac2Pct: n > 0 ? (100 * f2) / n : 0,
    fac5Pct: n > 0 ? (100 * f5) / n : 0,
    fac10Pct: n > 0 ? (100 * f10) / n : 0,
    geomMeanRatio: n > 0 ? Math.pow(10, sumLogRatio / n) : 0,
    log10Rmse: n > 0 ? Math.sqrt(sumSqLogRatio / n) : 0,
  };
}

function evaluateStations(
  stations: StationRecord[],
  sim: Tephra4DSimulation,
  kgM2PerCm: number,
  useTotalForPdc = false
) {
  const rows: ScoredRow[] = [];
  for (const s of stations) {
    const [xKm, zKm] = geoToWorldKm(s.lat, s.lon);
    const simAirKg = sim.sampleAirfallAtWorldKm(xKm, zKm);
    const simTotKg = sim.sampleDepositAtWorldKm(xKm, zKm, 'total');
    const simAirCm = simAirKg / kgM2PerCm;
    const simTotCm = simTotKg / kgM2PerCm;
    const simUseCm = useTotalForPdc && s.sector.toLowerCase().includes('pdc') ? simTotCm : simAirCm;
    const ratio = simUseCm / Math.max(1e-6, s.obsCm);
    rows.push({
      id: s.id,
      name: s.name,
      sector: s.sector,
      lat: s.lat,
      lon: s.lon,
      xKm,
      zKm,
      obsCm: s.obsCm,
      simAirCm,
      simTotCm,
      simUseCm,
      ratio,
    });
  }
  return { ...summarizeRows(rows), rows };
}

/**
 * Collapses spatially co-located station records that lie within the effective local grid
 * resolution (468.75 m inside the ±60 km near nest; ~7.0 km regional cell width outside ±60 km)
 * using single-linkage clustering, replacing each cluster with its arithmetic mean obs & sim.
 */
function deduplicateByGridResolution(
  rows: ScoredRow[],
  ventXKm: number,
  ventZKm: number
) {
  const n = rows.length;
  const visited = new Uint8Array(n);
  const clusters: ScoredRow[][] = [];

  const inNear = (r: ScoredRow) =>
    Math.abs(r.xKm - ventXKm) <= NEAR_HALF_SPAN_KM &&
    Math.abs(r.zKm - ventZKm) <= NEAR_HALF_SPAN_KM;

  const canLink = (a: ScoredRow, b: ScoredRow) => {
    const distKm = Math.hypot(a.xKm - b.xKm, a.zKm - b.zKm);
    const thresholdKm = inNear(a) && inNear(b) ? NEAR_CELL_STEP_KM : 7.0;
    return distKm <= thresholdKm;
  };

  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    const queue = [i];
    visited[i] = 1;
    const group: ScoredRow[] = [];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      group.push(rows[cur]);
      for (let j = 0; j < n; j++) {
        if (!visited[j] && canLink(rows[cur], rows[j])) {
          visited[j] = 1;
          queue.push(j);
        }
      }
    }
    clusters.push(group);
  }

  const dedupRows = clusters.map((grp) => {
    const obsCm = grp.reduce((s, r) => s + r.obsCm, 0) / grp.length;
    const simAirCm = grp.reduce((s, r) => s + r.simAirCm, 0) / grp.length;
    const simTotCm = grp.reduce((s, r) => s + r.simTotCm, 0) / grp.length;
    const simUseCm = grp.reduce((s, r) => s + r.simUseCm, 0) / grp.length;
    return {
      ids: grp.map((r) => r.id),
      sector: grp[0].sector,
      obsCm,
      simAirCm,
      simTotCm,
      simUseCm,
      ratio: simUseCm / Math.max(1e-6, obsCm),
    };
  });

  return {
    summary: summarizeRows(dedupRows),
    mergedClusters: dedupRows.filter((d) => d.ids.length > 1),
    dedupRows,
  };
}

async function runSingleSimulationPass(opts: {
  preset: VolcanoPreset;
  terrain: HeadlessGebcoTerrain;
  ts: LoadedTimeSeries;
  mode: 'prescribed' | 'coupled';
  simEndMin: number;
  targetAirfallKg?: number;
  targetPdcKg?: number;
  isopachThresholdsCm: number[];
  kgM2PerCm: number;
  stations?: StationRecord[];
  useTotalForPdc?: boolean;
  isTaal?: boolean;
  isPinatubo?: boolean;
}) {
  const activeTs = opts.mode === 'coupled' ? stripPrescribedHeight(opts.ts) : opts.ts;
  const baseParams =
    opts.mode === 'coupled'
      ? { ...opts.preset.params, coupledBuoyancy: true }
      : opts.preset.params;
  const durations: SimulationDurationConfig = {
    eruptionDurationMin: activeTs.detectedEruptionEndMin,
    simulationDurationMin: opts.simEndMin,
  };
  const scheduleBudget = computeScheduleMassBudget(
    { ...opts.preset, params: baseParams },
    activeTs,
    opts.simEndMin
  );

  const sim = new Tephra4DSimulation(opts.terrain as never);
  const resolveState = (tMin: number) =>
    evaluateSimulationState(tMin, baseParams, durations, activeTs, 'hermite');

  const t0 = Date.now();
  sim.scrubTo(opts.simEndMin, opts.simEndMin, resolveState);
  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);
  const stats = sim.getStats();

  let airfallMassGridKg = 0;
  const cellAreaM2 = CELL_AREA_KM2 * 1e6;
  for (let i = 0; i < sim.tephraFallGrid.length; i++) {
    airfallMassGridKg += sim.tephraFallGrid[i] * cellAreaM2;
  }
  const bulkDensityAir = opts.kgM2PerCm * 100;
  const airfallVolKm3 = airfallMassGridKg / bulkDensityAir / 1e9;
  const pdcVolKm3 = stats.pdcDepositedMassKg / 1350.0 / 1e9;
  const totalConservedPct = (100 * stats.depositedMassKg) / Math.max(1, stats.eruptedMassKg);
  const schedMatchPct = (100 * stats.eruptedMassKg) / Math.max(1, scheduleBudget.totalSolidKg);

  const modeLabel =
    opts.mode === 'coupled'
      ? 'END-TO-END COUPLED BUOYANCY (no prescribed column_height_km)'
      : 'PRESCRIBED OBSERVED COLUMN HEIGHT';

  console.log(`\n[4D ADS + Voellmy-Salm PDC Run — ${modeLabel}: ${opts.simEndMin} min (erupt=${activeTs.detectedEruptionEndMin} min) in ${elapsedSec}s]`);
  if (opts.mode === 'coupled') {
    const tel = computeCoupledPlumeTelemetry(opts.preset, opts.terrain, activeTs, opts.simEndMin);
    console.log(
      `  Dynamic Coupled Plume  : Active=${tel.activeTimeMin.toFixed(1)} min (${tel.activeSteps} steps, collapseSteps=${tel.collapseSteps})`
    );
    console.log(
      `    Convective (ADS input): Peak Top=${tel.peakEffTopKm.toFixed(2)} km ASL (LNB=${tel.peakEffLnbKm.toFixed(2)} km) | Active-Mean Top=${tel.meanEffTopKm.toFixed(2)} km ASL (LNB=${tel.meanEffLnbKm.toFixed(2)} km)`
    );
    console.log(
      `    Full-MER (pre-PDC)    : Peak Top=${tel.peakFullTopKm.toFixed(2)} km ASL (LNB=${tel.peakFullLnbKm.toFixed(2)} km) | Active-Mean Top=${tel.meanFullTopKm.toFixed(2)} km ASL`
    );
  }
  console.log(`  Schedule solid budget  : Total=${scheduleBudget.totalSolidKg.toExponential(3)} kg (Airfall=${scheduleBudget.airfallSolidKg.toExponential(3)} kg | PDC=${scheduleBudget.pdcSolidKg.toExponential(3)} kg)`);
  if (opts.targetAirfallKg && opts.targetPdcKg) {
    const airErrPct = ((scheduleBudget.airfallSolidKg / opts.targetAirfallKg - 1) * 100).toFixed(2);
    const pdcErrPct = ((scheduleBudget.pdcSolidKg / opts.targetPdcKg - 1) * 100).toFixed(2);
    console.log(`  Target vs Schedule err : Airfall ${airErrPct}% (target ${opts.targetAirfallKg.toExponential(2)} kg) | PDC ${pdcErrPct}% (target ${opts.targetPdcKg.toExponential(2)} kg)`);
  }
  console.log(`  Erupted solid mass     : ${stats.eruptedMassKg.toExponential(3)} kg (${schedMatchPct.toFixed(2)}% exact match to schedule integral)`);
  console.log(`  Deposited mass (total) : ${stats.depositedMassKg.toExponential(3)} kg (${totalConservedPct.toFixed(1)}% conserved in-domain)`);
  console.log(`  Airfall (dry / wet)    : Dry=${(stats.dryDepositedMassKg / 1e12).toFixed(4)} / Wet=${(stats.wetDepositedMassKg / 1e12).toFixed(4)} x 10^12 kg | Est Bulk Vol=${airfallVolKm3.toFixed(4)} km^3`);
  console.log(`  ADS still airborne     : ${stats.adsActivePackets} packets | Peak ADS load=${stats.adsMaxLoadKgM2.toFixed(1)} kg/m^2 (${(stats.adsMaxLoadKgM2 / opts.kgM2PerCm).toFixed(1)} cm, high-res 469m nest)`);
  console.log(`  PDC ignimbrite         : Mass=${(stats.pdcDepositedMassKg / 1e12).toFixed(4)} x 10^12 kg | Bulk Vol=${pdcVolKm3.toFixed(4)} km^3 | Max Runout=${stats.pdcMaxRunoutKm.toFixed(2)} km | Max Valley Fill=${stats.pdcMaxFillMeters.toFixed(1)} m`);

  const airfallIsopachs = computeNestedIsopachAreasKm2(sim, opts.isopachThresholdsCm, opts.kgM2PerCm, 'airfall');
  console.log(`  Airfall Isopach Areas (km^2, nested 469m + regional):`, JSON.stringify(airfallIsopachs));
  if (opts.isTaal) {
    const totalIsopachs = computeNestedIsopachAreasKm2(sim, opts.isopachThresholdsCm, opts.kgM2PerCm, 'total');
    console.log(`  Total (Airfall+PDC) Isopach Areas (km^2, nested 469m + reg):`, JSON.stringify(totalIsopachs));
  }

  if (opts.stations && opts.stations.length > 0) {
    const score = evaluateStations(opts.stations, sim, opts.kgM2PerCm, opts.useTotalForPdc);
    const [ventXKm, ventZKm] = sim.getNearGridCenterWorldXZ();

    console.log(`\n[Ground-Truth Station Validation — ${opts.mode.toUpperCase()} (${score.n} raw records, nested high-res sampler)]`);
    console.log(
      `  Raw All (${score.n})            : Fac-2=${score.fac2Pct.toFixed(1)}% (${score.f2Count}/${score.n}) | Fac-5=${score.fac5Pct.toFixed(1)}% (${score.f5Count}/${score.n}) | Fac-10=${score.fac10Pct.toFixed(1)}% (${score.f10Count}/${score.n}) | GMR=${score.geomMeanRatio.toFixed(2)}x | Log10-RMSE=${score.log10Rmse.toFixed(3)} dex`
    );

    if (opts.isPinatubo) {
      const dedup = deduplicateByGridResolution(score.rows, ventXKm, ventZKm);
      const rawMarine = score.rows.filter((r) => r.sector.toLowerCase().includes('marine'));
      const rawMarineSum = summarizeRows(rawMarine);
      const dedupMarine = dedup.dedupRows.filter((r) => r.sector.toLowerCase().includes('marine'));
      const dedupMarineSum = summarizeRows(dedupMarine);

      console.log(
        `  Deduplicated (${dedup.summary.n})     : Fac-2=${dedup.summary.fac2Pct.toFixed(1)}% (${dedup.summary.f2Count}/${dedup.summary.n}) | Fac-5=${dedup.summary.fac5Pct.toFixed(1)}% (${dedup.summary.f5Count}/${dedup.summary.n}) | Fac-10=${dedup.summary.fac10Pct.toFixed(1)}% (${dedup.summary.f10Count}/${dedup.summary.n}) | GMR=${dedup.summary.geomMeanRatio.toFixed(2)}x | Log10-RMSE=${dedup.summary.log10Rmse.toFixed(3)} dex`
      );
      for (const cl of dedup.mergedClusters) {
        console.log(
          `    Merged cluster (${cl.ids.join(' + ')}): meanObs=${cl.obsCm.toFixed(2)} cm, meanSim=${cl.simUseCm.toFixed(2)} cm (${cl.ratio.toFixed(2)}x)`
        );
      }
      console.log(
        `  Marine Raw (${rawMarineSum.n})        : Fac-2=${rawMarineSum.fac2Pct.toFixed(1)}% (${rawMarineSum.f2Count}/${rawMarineSum.n}) | Fac-5=${rawMarineSum.fac5Pct.toFixed(1)}% (${rawMarineSum.f5Count}/${rawMarineSum.n}) | Fac-10=${rawMarineSum.fac10Pct.toFixed(1)}% (${rawMarineSum.f10Count}/${rawMarineSum.n}) | GMR=${rawMarineSum.geomMeanRatio.toFixed(2)}x | Log10-RMSE=${rawMarineSum.log10Rmse.toFixed(3)} dex`
      );
      console.log(
        `  Marine Dedup (${dedupMarineSum.n})       : Fac-2=${dedupMarineSum.fac2Pct.toFixed(1)}% (${dedupMarineSum.f2Count}/${dedupMarineSum.n}) | Fac-5=${dedupMarineSum.fac5Pct.toFixed(1)}% (${dedupMarineSum.f5Count}/${dedupMarineSum.n}) | Fac-10=${dedupMarineSum.fac10Pct.toFixed(1)}% (${dedupMarineSum.f10Count}/${dedupMarineSum.n}) | GMR=${dedupMarineSum.geomMeanRatio.toFixed(2)}x | Log10-RMSE=${dedupMarineSum.log10Rmse.toFixed(3)} dex`
      );
    }

    if (opts.isTaal) {
      const airAll18 = summarizeRows(score.rows.map((r) => ({ obsCm: r.obsCm, simUseCm: r.simAirCm })));
      const airOnly17Rows = score.rows.filter((r) => !r.sector.toLowerCase().includes('pdc'));
      const airOnly17 = summarizeRows(airOnly17Rows.map((r) => ({ obsCm: r.obsCm, simUseCm: r.simAirCm })));
      const dedupTaal = deduplicateByGridResolution(score.rows, ventXKm, ventZKm);
      console.log(`  --- Taal 3-Way Transparent Scoring ---`);
      console.log(
        `    (a) Strict Airfall-Only (all 18, TVI_SE_COAST on simAir): Fac-2=${airAll18.fac2Pct.toFixed(1)}% (${airAll18.f2Count}/18) | Fac-5=${airAll18.fac5Pct.toFixed(1)}% (${airAll18.f5Count}/18) | Fac-10=${airAll18.fac10Pct.toFixed(1)}% (${airAll18.f10Count}/18) | GMR=${airAll18.geomMeanRatio.toFixed(2)}x | Log10-RMSE=${airAll18.log10Rmse.toFixed(3)} dex`
      );
      console.log(
        `    (b) 17 Airfall-Only Stations (excl. TVI_SE_COAST)       : Fac-2=${airOnly17.fac2Pct.toFixed(1)}% (${airOnly17.f2Count}/17) | Fac-5=${airOnly17.fac5Pct.toFixed(1)}% (${airOnly17.f5Count}/17) | Fac-10=${airOnly17.fac10Pct.toFixed(1)}% (${airOnly17.f10Count}/17) | GMR=${airOnly17.geomMeanRatio.toFixed(2)}x | Log10-RMSE=${airOnly17.log10Rmse.toFixed(3)} dex`
      );
      console.log(
        `    (c) Deposit-Type-Matched (18, TVI_SE_COAST on Air+PDC)  : Fac-2=${score.fac2Pct.toFixed(1)}% (${score.f2Count}/18) | Fac-5=${score.fac5Pct.toFixed(1)}% (${score.f5Count}/18) | Fac-10=${score.fac10Pct.toFixed(1)}% (${score.f10Count}/18) | GMR=${score.geomMeanRatio.toFixed(2)}x | Log10-RMSE=${score.log10Rmse.toFixed(3)} dex`
      );
      if (dedupTaal.mergedClusters.length > 0) {
        console.log(
          `    Taal Dedup (${dedupTaal.summary.n}, merged ${dedupTaal.mergedClusters.map((c) => c.ids.join('+')).join(', ')}): Fac-2=${dedupTaal.summary.fac2Pct.toFixed(1)}% | Fac-5=${dedupTaal.summary.fac5Pct.toFixed(1)}% | Fac-10=${dedupTaal.summary.fac10Pct.toFixed(1)}% | GMR=${dedupTaal.summary.geomMeanRatio.toFixed(2)}x | Log10-RMSE=${dedupTaal.summary.log10Rmse.toFixed(3)} dex`
        );
      }
    }

    const outliers = score.rows.filter((r) => r.ratio < 0.1 || r.ratio > 10.0);
    console.log(`  --- Outliers Off by >10x (ratio < 0.1x or > 10x): ${outliers.length} / ${score.n} sites ---`);
    for (const o of outliers) {
      console.log(
        `    ${o.id.padEnd(14)} | Obs=${o.obsCm.toFixed(2).padStart(6)} cm | Sim=${o.simUseCm.toFixed(2).padStart(6)} cm | Ratio=${o.ratio.toFixed(3).padStart(6)}x | ${o.sector}`
      );
    }

    console.log(`  --- Site-by-Site Comparison (cm) ---`);
    console.log(`  ${'ID'.padEnd(14)} | ${'Obs(cm)'.padStart(7)} | ${'Air(cm)'.padStart(7)} | ${'Tot(cm)'.padStart(7)} | ${'Ratio'.padStart(7)} | Sector`);
    for (const r of score.rows) {
      console.log(
        `  ${r.id.padEnd(14)} | ${r.obsCm.toFixed(2).padStart(7)} | ${r.simAirCm.toFixed(2).padStart(7)} | ${r.simTotCm.toFixed(2).padStart(7)} | ${r.ratio.toFixed(2).padStart(6)}x | ${r.sector}`
      );
    }
  }
}

async function runEventValidation(opts: {
  label: string;
  presetId: string;
  schedulePath: string;
  simEndMin?: number;
  runMode: ValidationRunMode;
  coupledPlumeTest?: {
    peakMer: number;
    magmaTempC: number;
    gasPct: number;
    windSpeedMs: number;
    windDirDeg: number;
    windShearDeg: number;
    rhPct: number;
    pdcPct: number;
  };
  targetAirfallKg?: number;
  targetPdcKg?: number;
  isopachThresholdsCm: number[];
  kgM2PerCm: number;
  stations?: StationRecord[];
  useTotalForPdc?: boolean;
}) {
  const dem = loadFullDemFromDisk();
  const preset = getVolcanoPresetById(opts.presetId);
  const terrain = new HeadlessGebcoTerrain(preset, dem);
  const wrf = getWrfWindModel();
  wrf.syncTerrain(terrain as never, preset);

  console.log(`\n========================================================================`);
  console.log(`EVENT: ${opts.label}`);
  console.log(`Vent: (${preset.lat}N, ${preset.lon}E) | GEBCO vent elev = ${(terrain.getVentElevationKmASL() * 1000).toFixed(0)} m ASL | Mode = ${opts.runMode}`);
  console.log(`========================================================================`);

  // 1. Coupled 1D MTT/Woods/FPLUME buoyancy test (without prescribing column height!)
  if (opts.coupledPlumeTest) {
    const c = opts.coupledPlumeTest;
    const baseP = {
      ...preset.params,
      coupledBuoyancy: true,
      massEruptionRate: c.peakMer,
      magmaTempC: c.magmaTempC,
      gasMassFractionPct: c.gasPct,
      windSpeedMs: c.windSpeedMs,
      windDirectionDeg: c.windDirDeg,
      windShearDeg: c.windShearDeg,
      ambientRelHumidityPct: c.rhPct,
      fplumeMoistThermodynamics: true,
      pdcCollapseFractionPct: c.pdcPct,
    };
    const fullSol = solveHotGasPlume(
      terrain.getVentElevationKmASL(),
      baseP,
      60,
      false,
      preset.ventXKm,
      preset.ventZKm
    );
    const convMer = Math.max(0.01, c.peakMer * (1 - c.pdcPct / 100));
    const convSol = solveHotGasPlume(
      terrain.getVentElevationKmASL(),
      { ...baseP, massEruptionRate: convMer },
      60,
      false,
      preset.ventXKm,
      preset.ventZKm
    );
    console.log(`[1D Coupled Plume Solver — Full MER=${(c.peakMer * 1e7).toExponential(2)} kg/s]`);
    console.log(
      `  Top=${fullSol.topKmASL.toFixed(2)} km ASL | LNB=${fullSol.lnbKmASL.toFixed(2)} km ASL | Collapse=${fullSol.isCollapsing} | LCL=${fullSol.condensationLevelKmASL?.toFixed(2) ?? 'none'} km | Liq=${fullSol.peakLiquidWaterGKg.toFixed(1)} g/kg | Ice=${fullSol.peakIceWaterGKg.toFixed(1)} g/kg`
    );
    if (c.pdcPct > 0) {
      console.log(`[1D Coupled Plume Solver — Convective MER (after ${c.pdcPct}% PDC)=${(convMer * 1e7).toExponential(2)} kg/s]`);
      console.log(
        `  Top=${convSol.topKmASL.toFixed(2)} km ASL | LNB=${convSol.lnbKmASL.toFixed(2)} km ASL | Collapse=${convSol.isCollapsing}`
      );
    }
  }

  // 2. Full 4D Time-Variable Simulation (Prescribed, Coupled, or Both)
  const ts = await loadTimeSeriesFromDisk(opts.schedulePath);
  const simEnd = opts.simEndMin ?? ts.durationMin;
  const modes: Array<'prescribed' | 'coupled'> =
    opts.runMode === 'both' ? ['prescribed', 'coupled'] : [opts.runMode];

  for (const m of modes) {
    await runSingleSimulationPass({
      preset,
      terrain,
      ts,
      mode: m,
      simEndMin: simEnd,
      targetAirfallKg: opts.targetAirfallKg,
      targetPdcKg: opts.targetPdcKg,
      isopachThresholdsCm: opts.isopachThresholdsCm,
      kgM2PerCm: opts.kgM2PerCm,
      stations: opts.stations,
      useTotalForPdc: opts.useTotalForPdc,
      isTaal: opts.presetId === 'taal',
      isPinatubo: opts.presetId === 'pinatubo',
    });
  }
}

async function main() {
  const onlyArg = process.argv.find((a) => a.startsWith('--only='));
  const onlySet = onlyArg
    ? new Set(onlyArg.slice('--only='.length).split(',').map((s) => s.trim().toLowerCase()))
    : null;
  const shouldRun = (id: string) => !onlySet || onlySet.has(id);

  const modeArg = process.argv.find((a) => a.startsWith('--mode='));
  const rawMode = modeArg ? modeArg.slice('--mode='.length).trim().toLowerCase() : 'prescribed';
  const runMode: ValidationRunMode =
    rawMode === 'coupled' || rawMode === 'both' ? rawMode : 'prescribed';

  // 1. Pinatubo 1991 (Run 1800 min = 30 h so distal South China Sea fine ash has time to arrive & settle!)
  if (shouldRun('pinatubo')) {
    await runEventValidation({
      label: 'Mount Pinatubo — June 15, 1991 Climactic Eruption (VEI 6)',
      presetId: 'pinatubo',
      schedulePath: 'validation/pinatubo_1991_forcing_schedule.csv',
      simEndMin: 1800,
      runMode,
      coupledPlumeTest: {
        peakMer: 125,
        magmaTempC: 785,
        gasPct: 6.0,
        windSpeedMs: 32,
        windDirDeg: 145,
        windShearDeg: 150,
        rhPct: 94,
        pdcPct: 65,
      },
      targetAirfallKg: 4.4e12,
      targetPdcKg: 7.4e12,
      isopachThresholdsCm: [30, 15, 10, 2, 1, 0.1],
      kgM2PerCm: 11.0, // Paladio-Melosantos dry bulk density = 1.1 g/cm^3
      stations: parsePinatuboStations(),
    });
  }

  // 2. Taal 2020 (Run 1200 min = 20 h)
  if (shouldRun('taal')) {
    await runEventValidation({
      label: 'Taal Volcano — January 12–13, 2020 Phreatomagmatic Eruption (VEI 4)',
      presetId: 'taal',
      schedulePath: 'validation/taal_2020_forcing_schedule.csv',
      simEndMin: 1200,
      runMode,
      coupledPlumeTest: {
        peakMer: 1.5,
        magmaTempC: 850,
        gasPct: 6.0,
        windSpeedMs: 26,
        windDirDeg: 20,
        windShearDeg: -18,
        rhPct: 87,
        pdcPct: 30,
      },
      targetAirfallKg: 7.5e10,
      targetPdcKg: 2.57e10,
      isopachThresholdsCm: [45, 10, 1.5, 0.5, 0.3, 0.1, 0.05],
      kgM2PerCm: 10.0,
      stations: parseTaalStations(),
      useTotalForPdc: true,
    });
  }

  // 3. Mayon Jan 22-23, 2018
  if (shouldRun('mayon')) {
    await runEventValidation({
      label: 'Mount Mayon — January 22–23, 2018 Phreatomagmatic / Fountaining (VEI 3)',
      presetId: 'mayon',
      schedulePath: 'validation/mayon_2018_jan22_forcing_schedule.csv',
      simEndMin: 480,
      runMode,
      coupledPlumeTest: {
        peakMer: 0.012,
        magmaTempC: 950,
        gasPct: 3.6,
        windSpeedMs: 16,
        windDirDeg: 235,
        windShearDeg: 65,
        rhPct: 82,
        pdcPct: 35,
      },
      isopachThresholdsCm: [5, 1, 0.5, 0.1, 0.05],
      kgM2PerCm: 10.0,
    });
  }

  // 4. Kanlaon Dec 9, 2024
  if (shouldRun('kanlaon')) {
    await runEventValidation({
      label: 'Mount Kanlaon — December 9, 2024 Explosive Vulcanian Eruption',
      presetId: 'kanlaon',
      schedulePath: 'validation/kanlaon_2024_dec09_forcing_schedule.csv',
      simEndMin: 90,
      runMode,
      coupledPlumeTest: {
        peakMer: 0.012,
        magmaTempC: 760,
        gasPct: 2.0,
        windSpeedMs: 20,
        windDirDeg: 266,
        windShearDeg: 10,
        rhPct: 84,
        pdcPct: 45,
      },
      isopachThresholdsCm: [1, 0.5, 0.1, 0.05, 0.01],
      kgM2PerCm: 10.0,
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
