import * as THREE from 'three';
import {
  computeClastDensityKgM3,
  computeTerminalVelocityMs,
  sampleTropicalAtmosphere,
} from './atmosphere';
import { PlumeSolution, samplePlumeNodeAtAltitude } from './plumeSolver';
import { VolcanicTerrain } from './terrain';
import {
  DEPOSIT_GRID_RES,
  NEAR_DEPOSIT_GRID_RES,
  NEAR_DEPOSIT_SPAN_KM,
  SimulationParams,
  WORLD_HEIGHT_KM,
  WORLD_WIDTH_KM,
  WrfPblStability,
} from './types';
import { getWrfWindModel, sampleWindVectorKmPerMin } from './windArrows';

const HALF_WORLD_X_KM = WORLD_WIDTH_KM * 0.5;
const HALF_WORLD_Z_KM = WORLD_HEIGHT_KM * 0.5;
const HALF_WORLD_X_M = HALF_WORLD_X_KM * 1000.0;
const HALF_WORLD_Z_M = HALF_WORLD_Z_KM * 1000.0;
const CELL_SIZE_X_M = (WORLD_WIDTH_KM * 1000.0) / (DEPOSIT_GRID_RES - 1);
const CELL_SIZE_Z_M = (WORLD_HEIGHT_KM * 1000.0) / (DEPOSIT_GRID_RES - 1);
const CELL_AREA_M2 = CELL_SIZE_X_M * CELL_SIZE_Z_M;

// Nested high-resolution near-vent grid (±60 km around active vent -> 468.75 m cells)
const NEAR_HALF_SPAN_KM = NEAR_DEPOSIT_SPAN_KM * 0.5;
const NEAR_CELL_SIZE_KM = NEAR_DEPOSIT_SPAN_KM / (NEAR_DEPOSIT_GRID_RES - 1);
const NEAR_CELL_SIZE_M = NEAR_CELL_SIZE_KM * 1000.0;
const NEAR_CELL_AREA_M2 = NEAR_CELL_SIZE_M * NEAR_CELL_SIZE_M;

// Coarse spatial tiling over DEM elevations so terrain-crossing ADS deposition
// skips tiles whose elevation range does not intersect [yNew, yOld)
const TILE_SIZE = 16;
const TILES_PER_SIDE = Math.ceil(DEPOSIT_GRID_RES / TILE_SIZE);
const NEAR_TILES_PER_SIDE = Math.ceil(NEAR_DEPOSIT_GRID_RES / TILE_SIZE);

// 12 stretched vertical release layers (zeta = (z - z_vent) / H_col), with 5 layers in the
// lowest 35% of the column to resolve near-vent gas-thrust & lower-column sedimentation
const ZETA_EDGES = [
  0.0, 0.04, 0.09, 0.16, 0.24, 0.34, 0.46, 0.58, 0.70, 0.80, 0.89, 0.96, 1.0,
];
const NUM_Z_LAYERS = ZETA_EDGES.length - 1;

// Suzuki (1983) / Pfeiffer et al. (2005) concentration exponent lambda
const SUZUKI_LAMBDA = 2.0;

// Ernst et al. (1996) turbulent plume-margin escape probability parameter
const MARGIN_SEDIMENTATION_P = 0.32;

// FALL3D-8.0 (Folch et al. 2020, GMD 13, 1431-1458, Section 2.5) wet deposition scavenging
// constants: Lambda = A * P^B (s^-1), strictly limited to d <= 100 um inside the local ABL
const FALL3D_WET_A = 8.4e-5; // s^-1 per (mm/h)^B
const FALL3D_WET_B = 0.79;
const FALL3D_WET_MAX_DIAM_M = 1.0e-4; // 100 um strict wet-scavenging cut-off

// Surface-layer turbulent dry deposition cut-off for fine ash (Zhang et al. 2001 / Feng 2008)
const FALL3D_TURB_DRY_MAX_DIAM_M = 2.0e-4; // 200 um

// Maximum airborne ADS packets pooled (Struct-of-Arrays for zero GC churn)
const MAX_ADS_PACKETS = 10000;

// Fixed volcanic grain-size & density catalog with precomputed 0..50 km ASL Ganser+Cunningham LUTs
const ALT_LUT_BINS = 51; // 0, 1, 2, ..., 50 km ASL

interface CatalogClastSpec {
  id: number;
  phi: number;
  diameterM: number;
  densityKgM3: number;
  isLithic: boolean;
  isAggregateTarget: boolean;
  /** Precomputed Ganser (1993) + Cunningham terminal velocity (m/s) at z = 0..50 km ASL */
  vTermLut: Float32Array;
}

// Main pumice/glass-shard spectrum (9 bins): phi 3.5 (88.4 um), 4.5 (44.2 um), 5.5 (22.1 um) <= 100 um
const MAIN_PHIS = [-4.25, -3.0, -1.75, -0.5, 0.75, 2.0, 3.5, 4.5, 5.5];
const COARSE_LITHIC_PHIS = [-5.0, -3.5, -2.0, -0.5];

function buildVTermLut(diameterM: number, densityKgM3: number): Float32Array {
  const lut = new Float32Array(ALT_LUT_BINS);
  for (let z = 0; z < ALT_LUT_BINS; z++) {
    const atm = sampleTropicalAtmosphere(z);
    lut[z] = computeTerminalVelocityMs(
      diameterM,
      densityKgM3,
      atm.densityKgM3,
      atm.viscosityPaS,
      atm.pressurePa,
      atm.tempK
    );
  }
  return lut;
}

const CLAST_CATALOG: CatalogClastSpec[] = (() => {
  const list: CatalogClastSpec[] = [];
  let id = 0;
  // Main pumice/glass-shard spectrum (9 bins: phi -4.25 to +5.5)
  for (const phi of MAIN_PHIS) {
    const d = Math.pow(2.0, -phi) * 1e-3;
    const rho = computeClastDensityKgM3(phi);
    list.push({
      id: id++,
      phi,
      diameterM: d,
      densityKgM3: rho,
      isLithic: false,
      isAggregateTarget: false,
      vTermLut: buildVTermLut(d, rho),
    });
  }
  // Dense proximal lithic fragments (4 bins: 2600 kg/m^3, phi -5.0 to -0.5)
  for (const phi of COARSE_LITHIC_PHIS) {
    const d = Math.pow(2.0, -phi) * 1e-3;
    list.push({
      id: id++,
      phi,
      diameterM: d,
      densityKgM3: 2600.0,
      isLithic: true,
      isAggregateTarget: false,
      vTermLut: buildVTermLut(d, 2600.0),
    });
  }
  // Wet / electrostatic accretionary-lapilli aggregate target (Costa et al. 2010: d = 0.55 mm, rho = 650 kg/m^3)
  list.push({
    id: id++,
    phi: 0.86,
    diameterM: 0.55e-3,
    densityKgM3: 650.0,
    isLithic: false,
    isAggregateTarget: true,
    vTermLut: buildVTermLut(0.55e-3, 650.0),
  });
  return list;
})();

const AGGREGATE_CATALOG_ID = CLAST_CATALOG.length - 1;
const FINE_ASH_PRE_AGG_CATALOG_ID = MAIN_PHIS.indexOf(3.5); // Pre-umbrella fine-ash ascent proxy (88.4 um)

function sampleCatalogVTermMs(catalogId: number, altKmASL: number): number {
  const lut = CLAST_CATALOG[catalogId].vTermLut;
  const clamped = altKmASL <= 0 ? 0 : altKmASL >= ALT_LUT_BINS - 1 ? ALT_LUT_BINS - 1 : altKmASL;
  const i0 = clamped | 0;
  const i1 = i0 < ALT_LUT_BINS - 1 ? i0 + 1 : i0;
  const frac = clamped - i0;
  return lut[i0] + (lut[i1] - lut[i0]) * frac;
}

/**
 * Fast high-accuracy error function erf(x) (Abramowitz & Stegun 7.1.26, max error < 1.5e-7).
 * Used for exact separable 2D Gaussian integration over discrete DEM grid cells, ensuring
 * alias-free, machine-precision mass conservation even for narrow near-vent deposits (sigma < dx).
 */
function erfApprox(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  if (ax >= 6.0) return sign;
  const t = 1.0 / (1.0 + 0.3275911 * ax);
  const poly =
    t *
    (0.254829592 +
      t *
        (-0.284496736 +
          t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return sign * (1.0 - poly * Math.exp(-ax * ax));
}

/**
 * 4D Time-Dependent Stratified Advection–Diffusion–Sedimentation (ADS) Deposition Solver
 * (Suzuki 1983; Bursik et al. 1992; Ernst et al. 1996; Bonadonna et al. 2005 Tephra2;
 *  Pfeiffer et al. 2005; Folch et al. 2009 FALL3D; Costa et al. 2013).
 *
 * Solves the 3D+t ADS transport & deposition equation across discrete volcanic grain-size
 * & density classes (vesicular pumice lapilli, dense lithics, fine glass shards, and
 * wet-aggregated accretionary lapilli):
 *   dC_j/dt + u(z,t)·grad_h(C_j) - d(v_sj(z) C_j)/dz = K_h(t) laplacian_h(C_j) + S_j(x,y,z,t)
 */
export class AdsDepositionSolver {
  private readonly terrain: VolcanicTerrain;
  private readonly tmpWind = new THREE.Vector3();

  // Cached DEM ground elevation (km ASL) on the full-GEBCO regional grid + coarse tile min/max bounds
  private readonly demElevKmASL = new Float32Array(DEPOSIT_GRID_RES * DEPOSIT_GRID_RES);
  private readonly tileMinKm = new Float32Array(TILES_PER_SIDE * TILES_PER_SIDE);
  private readonly tileMaxKm = new Float32Array(TILES_PER_SIDE * TILES_PER_SIDE);
  // Cached DEM ground elevation (km ASL) on the 257x257 near-vent grid (468.75 m cells) + 16x16 tiles
  private readonly nearDemElevKmASL = new Float32Array(NEAR_DEPOSIT_GRID_RES * NEAR_DEPOSIT_GRID_RES);
  private readonly nearTileMinKm = new Float32Array(NEAR_TILES_PER_SIDE * NEAR_TILES_PER_SIDE);
  private readonly nearTileMaxKm = new Float32Array(NEAR_TILES_PER_SIDE * NEAR_TILES_PER_SIDE);
  private maxDemKmASL = 3.0;
  private minDemKmASL = 0.0;
  private ventElevKmASL = 2.0;
  private ventXKm = 0.0;
  private ventZKm = 0.0;

  // Struct-of-Arrays pool for active 4D ADS packets
  private readonly active = new Uint8Array(MAX_ADS_PACKETS);
  private readonly xKm = new Float32Array(MAX_ADS_PACKETS);
  private readonly zKm = new Float32Array(MAX_ADS_PACKETS);
  private readonly altKmASL = new Float32Array(MAX_ADS_PACKETS);
  private readonly prevCheckedAltKm = new Float32Array(MAX_ADS_PACKETS);
  private readonly massKg = new Float32Array(MAX_ADS_PACKETS);
  private readonly catalogId = new Int16Array(MAX_ADS_PACKETS);
  private readonly customDiamM = new Float32Array(MAX_ADS_PACKETS);
  private readonly customRho = new Float32Array(MAX_ADS_PACKETS);
  private readonly cachedVTermMs = new Float32Array(MAX_ADS_PACKETS);
  private readonly cachedVTermAltKm = new Float32Array(MAX_ADS_PACKETS);
  private readonly sigmaSqM2 = new Float32Array(MAX_ADS_PACKETS);
  private readonly fallTimeSec = new Float32Array(MAX_ADS_PACKETS);
  private readonly umbTimeLeftSec = new Float32Array(MAX_ADS_PACKETS);
  private readonly umbAgeSec = new Float32Array(MAX_ADS_PACKETS);
  private readonly umbK = new Float32Array(MAX_ADS_PACKETS);
  private readonly umbMaxVarM2 = new Float32Array(MAX_ADS_PACKETS);
  private readonly becomesAggregated = new Uint8Array(MAX_ADS_PACKETS);
  private readonly wetPendingMassKg = new Float32Array(MAX_ADS_PACKETS);
  private readonly wetPendingAgeSec = new Float32Array(MAX_ADS_PACKETS);

  private allocCursor = 0;
  private maxUsedSlot = 0;
  private activePacketCount = 0;

  // Emission accumulator (batches substeps into clean ADS releases while conserving every kg)
  private emitAccumMassKg = 0;
  private emitAccumMin = 0;

  // Accounting (separated into FALL3D dry vs wet deposition)
  private dryDepositedMassKg = 0;
  private wetDepositedMassKg = 0;
  private dryMaxLoadKgM2 = 0;
  private wetMaxLoadKgM2 = 0;
  private maxAirfallLoadKgM2 = 0;
  private maxCombinedLoadKgM2 = 0;

  // Pre-allocated scratch buffers for zero-GC execution
  private readonly pxBuf = new Float32Array(DEPOSIT_GRID_RES);
  private readonly pzBuf = new Float32Array(DEPOSIT_GRID_RES);
  private readonly nearPxBuf = new Float32Array(NEAR_DEPOSIT_GRID_RES);
  private readonly nearPzBuf = new Float32Array(NEAR_DEPOSIT_GRID_RES);
  private readonly layerReleaseBuf = new Float32Array(NUM_Z_LAYERS);
  private readonly suzukiWeightsBuf = new Float32Array(NUM_Z_LAYERS);
  private readonly classWeightsBuf = new Float32Array(CLAST_CATALOG.length);

  private readonly layerAltKm = new Float32Array(NUM_Z_LAYERS);
  private readonly layerDzM = new Float32Array(NUM_Z_LAYERS);
  private readonly layerVelMs = new Float32Array(NUM_Z_LAYERS);
  private readonly layerRadM = new Float32Array(NUM_Z_LAYERS);
  private readonly layerCxKm = new Float32Array(NUM_Z_LAYERS);
  private readonly layerCzKm = new Float32Array(NUM_Z_LAYERS);
  private readonly layerUmbWeight = new Float32Array(NUM_Z_LAYERS);

  constructor(terrain: VolcanicTerrain) {
    this.terrain = terrain;
    this.syncTerrain();
  }

  /**
   * Rebuilds the cached full-GEBCO DEM elevation grid and coarse tile min/max bounds
   * whenever a new volcano preset or DEM tile is loaded.
   */
  public syncTerrain(): void {
    this.ventElevKmASL = this.terrain.getVentElevationKmASL();
    const getVentXZ = (this.terrain as unknown as { getVentWorldXZ?: () => [number, number] }).getVentWorldXZ;
    if (typeof getVentXZ === 'function') {
      [this.ventXKm, this.ventZKm] = getVentXZ.call(this.terrain);
    } else {
      const vp = this.terrain.getVentPosition();
      this.ventXKm = vp.x;
      this.ventZKm = vp.z;
    }

    this.tileMinKm.fill(1e9);
    this.tileMaxKm.fill(-1e9);
    let globalMin = 1e9;
    let globalMax = -1e9;

    const cellXKm = WORLD_WIDTH_KM / (DEPOSIT_GRID_RES - 1);
    const cellZKm = WORLD_HEIGHT_KM / (DEPOSIT_GRID_RES - 1);
    for (let gz = 0; gz < DEPOSIT_GRID_RES; gz++) {
      const z = -HALF_WORLD_Z_KM + gz * cellZKm;
      const tz = Math.floor(gz / TILE_SIZE);
      const rowOff = gz * DEPOSIT_GRID_RES;
      for (let gx = 0; gx < DEPOSIT_GRID_RES; gx++) {
        const x = -HALF_WORLD_X_KM + gx * cellXKm;
        const hKm = this.terrain.sampleGroundKmASL(x, z);
        this.demElevKmASL[rowOff + gx] = hKm;

        if (hKm < globalMin) globalMin = hKm;
        if (hKm > globalMax) globalMax = hKm;

        const tx = Math.floor(gx / TILE_SIZE);
        const tIdx = tz * TILES_PER_SIDE + tx;
        if (hKm < this.tileMinKm[tIdx]) this.tileMinKm[tIdx] = hKm;
        if (hKm > this.tileMaxKm[tIdx]) this.tileMaxKm[tIdx] = hKm;
      }
    }

    // Rebuild nested 257x257 near-vent DEM cache & 16x16 min/max tiles around [ventXKm, ventZKm]
    this.nearTileMinKm.fill(1e9);
    this.nearTileMaxKm.fill(-1e9);
    let nearMin = 1e9;
    let nearMax = -1e9;
    const nearOriginXKm = this.ventXKm - NEAR_HALF_SPAN_KM;
    const nearOriginZKm = this.ventZKm - NEAR_HALF_SPAN_KM;

    for (let gz = 0; gz < NEAR_DEPOSIT_GRID_RES; gz++) {
      const z = nearOriginZKm + gz * NEAR_CELL_SIZE_KM;
      const tz = Math.floor(gz / TILE_SIZE);
      const rowOff = gz * NEAR_DEPOSIT_GRID_RES;
      for (let gx = 0; gx < NEAR_DEPOSIT_GRID_RES; gx++) {
        const x = nearOriginXKm + gx * NEAR_CELL_SIZE_KM;
        const hKm = this.terrain.sampleGroundKmASL(x, z);
        this.nearDemElevKmASL[rowOff + gx] = hKm;

        if (hKm < nearMin) nearMin = hKm;
        if (hKm > nearMax) nearMax = hKm;

        const tx = Math.floor(gx / TILE_SIZE);
        const tIdx = tz * NEAR_TILES_PER_SIDE + tx;
        if (hKm < this.nearTileMinKm[tIdx]) this.nearTileMinKm[tIdx] = hKm;
        if (hKm > this.nearTileMaxKm[tIdx]) this.nearTileMaxKm[tIdx] = hKm;
      }
    }

    this.minDemKmASL = Math.min(globalMin, nearMin);
    this.maxDemKmASL = Math.max(globalMax, nearMax);
  }

  public reset(): void {
    this.active.fill(0);
    this.allocCursor = 0;
    this.maxUsedSlot = 0;
    this.activePacketCount = 0;
    this.emitAccumMassKg = 0;
    this.emitAccumMin = 0;
    this.dryDepositedMassKg = 0;
    this.wetDepositedMassKg = 0;
    this.dryMaxLoadKgM2 = 0;
    this.wetMaxLoadKgM2 = 0;
    this.maxAirfallLoadKgM2 = 0;
    this.maxCombinedLoadKgM2 = 0;
  }

  public getActivePacketCount(): number {
    return this.activePacketCount;
  }

  public getDepositedMassKg(): number {
    return this.dryDepositedMassKg + this.wetDepositedMassKg;
  }

  public getDryDepositedMassKg(): number {
    return this.dryDepositedMassKg;
  }

  public getWetDepositedMassKg(): number {
    return this.wetDepositedMassKg;
  }

  public getDryMaxLoadKgM2(): number {
    return this.dryMaxLoadKgM2;
  }

  public getWetMaxLoadKgM2(): number {
    return this.wetMaxLoadKgM2;
  }

  public getMaxAirfallLoadKgM2(): number {
    return this.maxAirfallLoadKgM2;
  }

  public getMaxCombinedLoadKgM2(): number {
    return this.maxCombinedLoadKgM2;
  }

  /**
   * Injects a localized airborne tephra packet (e.g., co-ignimbrite phoenix ash elutriated
   * from a hot Voellmy-Salm pyroclastic density current) directly into the 4D ADS solver.
   */
  public injectPointPacket(
    xKm: number,
    zKm: number,
    launchAltKmASL: number,
    massKg: number,
    phi: number,
    initialRadiusM = 650.0
  ): void {
    if (massKg <= 0) return;
    const slot = this.allocateSlot();
    if (slot === -1) return;

    const diamM = Math.pow(2.0, -phi) * 1e-3;
    const rho = computeClastDensityKgM3(phi);
    const alt = Math.max(this.terrain.sampleGroundKmASL(xKm, zKm) + 0.05, launchAltKmASL);

    this.active[slot] = 1;
    this.xKm[slot] = xKm;
    this.zKm[slot] = zKm;
    this.altKmASL[slot] = alt;
    this.prevCheckedAltKm[slot] = Infinity;
    this.massKg[slot] = massKg;
    this.catalogId[slot] = -1;
    this.customDiamM[slot] = diamM;
    this.customRho[slot] = rho;
    this.cachedVTermMs[slot] = 0;
    this.cachedVTermAltKm[slot] = -999;
    this.sigmaSqM2[slot] = Math.max(120.0 * 120.0, initialRadiusM * initialRadiusM);
    this.fallTimeSec[slot] = 0;
    this.umbTimeLeftSec[slot] = 0;
    this.umbAgeSec[slot] = 0;
    this.umbK[slot] = 0;
    this.umbMaxVarM2[slot] = 0;
    this.becomesAggregated[slot] = 0;
    this.wetPendingMassKg[slot] = 0;
    this.wetPendingAgeSec[slot] = 0;
  }

  /**
   * Advances the 4D ADS model by dtMin:
   *  1. Emits column-distributed ADS packets when active buoyant plume mass has accumulated.
   *  2. Evolves umbrella gravity-current spreading, 4D sheared wind advection, Ganser+Cunningham
   *     settling, and two-regime Fickian/power-law turbulent diffusion for all airborne packets.
   *  3. Deposits exact cell-integrated Gaussian mass loads onto tephraFallGrid & depositGrid
   *     as each descending tephra sheet intersects the 3D GEBCO volcano topography.
   */
  public step(
    dtMin: number,
    simMinutes: number,
    plumeStepMassKg: number,
    params: SimulationParams,
    plumeSolution: PlumeSolution,
    effColAboveVentKm: number,
    effLnbKmASL: number,
    heightScale: number,
    useNaturalGusts: boolean,
    tephraFallGrid: Float32Array,
    depositGrid: Float32Array,
    dryDepositGrid?: Float32Array,
    wetDepositGrid?: Float32Array,
    nearTephraFallGrid?: Float32Array,
    nearDepositGrid?: Float32Array,
    nearDryDepositGrid?: Float32Array,
    nearWetDepositGrid?: Float32Array
  ): boolean {
    const dtSec = dtMin * 60.0;
    const wetRatePerSecBase =
      params.wetDepositionEnabled && params.precipitationRateMmHr > 0.01
        ? FALL3D_WET_A * Math.pow(params.precipitationRateMmHr, FALL3D_WET_B)
        : 0;
    // Controls ONLY the extra surface-layer turbulent dry deposition velocity v_d for fine ash;
    // gravitational settling (v_s) ALWAYS acts at 100% speed and deposits onto the ground.
    const turbDryEnabled = params.dryDepositionEnabled !== false;

    // 1. Accumulate and emit column-distributed ADS packets
    if (plumeStepMassKg > 0) {
      this.emitAccumMassKg += plumeStepMassKg;
      this.emitAccumMin += dtMin;
    }

    // Responsive early cadence (0.5 min for first 5 min, 1.0 min up to 15 min, 1.5 min sustained),
    // and immediate flush when venting stops so zero erupted mass is ever left un-emitted.
    const emitCadenceMin = simMinutes < 5.0 ? 0.5 : simMinutes < 15.0 ? 1.0 : 1.5;
    const shouldEmit =
      this.emitAccumMassKg > 0 &&
      (this.emitAccumMin >= emitCadenceMin || plumeStepMassKg <= 0);

    if (shouldEmit) {
      this.emitColumnPackets(
        this.emitAccumMassKg,
        params,
        plumeSolution,
        effColAboveVentKm,
        effLnbKmASL,
        heightScale
      );
      this.emitAccumMassKg = 0;
      this.emitAccumMin = 0;
    }

    // 2. Step all airborne ADS packets through 4D wind, umbrella spreading, diffusion & DEM deposition
    const kh = Math.max(100.0, params.eddyDiffusivityM2S);
    const fttSec = Math.max(180.0, params.adsFallTimeThresholdSec);
    // C^1-continuous Suzuki/Tephra2 power-law diffusivity coefficient matching 4*K_h at t = FTT:
    const cPowerLaw = kh / Math.pow(fttSec, 1.5);

    let activeCount = 0;
    let dirty = false;
    const loopEnd = this.maxUsedSlot;

    for (let i = 0; i < loopEnd; i++) {
      if (this.active[i] === 0) continue;

      let x = this.xKm[i];
      let z = this.zKm[i];
      let alt = this.altKmASL[i];
      let sigSq = this.sigmaSqM2[i];

      if (this.umbTimeLeftSec[i] > 0) {
        // Phase A: Gravity-current radial umbrella spreading at LNB (Costa et al. 2013)
        const umbStepSec = Math.min(dtSec, this.umbTimeLeftSec[i]);
        const umbStepMin = umbStepSec / 60.0;

        sampleWindVectorKmPerMin(alt, simMinutes, params, this.tmpWind, useNaturalGusts, x, z);
        x += this.tmpWind.x * umbStepMin * 0.92;
        z += this.tmpWind.z * umbStepMin * 0.92;

        // R_umb(t) = k^(1/3) * t^(2/3) => d(R^2)/dt = (4/3) * k^(2/3) * t^(1/3)
        const tMid = this.umbAgeSec[i] + 0.5 * umbStepSec;
        const kUmb = this.umbK[i];
        const dUmbVar =
          kUmb > 0
            ? (4.0 / 3.0) * Math.pow(kUmb, 2.0 / 3.0) * Math.cbrt(Math.max(1.0, tMid)) * umbStepSec * 0.42
            : 0;
        sigSq = Math.min(this.umbMaxVarM2[i], sigSq + dUmbVar) + 4.0 * kh * umbStepSec * 0.5;

        this.umbAgeSec[i] += umbStepSec;
        this.umbTimeLeftSec[i] -= umbStepSec;

        // Upon exiting the humid umbrella, apply Costa et al. (2010) wet ash aggregation
        if (this.umbTimeLeftSec[i] <= 0 && this.becomesAggregated[i] === 1) {
          this.becomesAggregated[i] = 0;
          this.catalogId[i] = AGGREGATE_CATALOG_ID;
        }

        const remSec = dtSec - umbStepSec;
        if (remSec > 1e-3) {
          const res = this.advanceSettlingAndDeposit(
            i,
            x,
            z,
            alt,
            sigSq,
            remSec,
            simMinutes,
            params,
            useNaturalGusts,
            kh,
            fttSec,
            cPowerLaw,
            turbDryEnabled,
            wetRatePerSecBase,
            tephraFallGrid,
            depositGrid,
            dryDepositGrid,
            wetDepositGrid,
            nearTephraFallGrid,
            nearDepositGrid,
            nearDryDepositGrid,
            nearWetDepositGrid
          );
          if (res.dirty) dirty = true;
          if (!res.retired) activeCount++;
        } else {
          this.xKm[i] = x;
          this.zKm[i] = z;
          this.altKmASL[i] = alt;
          this.sigmaSqM2[i] = sigSq;
          activeCount++;
        }
      } else {
        // Phase B: Gravitational sedimentation + FALL3D dry/wet deposition + 4D advection + diffusion
        const res = this.advanceSettlingAndDeposit(
          i,
          x,
          z,
          alt,
          sigSq,
          dtSec,
          simMinutes,
          params,
          useNaturalGusts,
          kh,
          fttSec,
          cPowerLaw,
          turbDryEnabled,
          wetRatePerSecBase,
          tephraFallGrid,
          depositGrid,
          dryDepositGrid,
          wetDepositGrid,
          nearTephraFallGrid,
          nearDepositGrid,
          nearDryDepositGrid,
          nearWetDepositGrid
        );
        if (res.dirty) dirty = true;
        if (!res.retired) activeCount++;
      }
    }

    this.activePacketCount = activeCount;
    return dirty;
  }

  private getPacketDiameterM(idx: number): number {
    const cid = this.catalogId[idx];
    return cid >= 0 ? CLAST_CATALOG[cid].diameterM : this.customDiamM[idx];
  }

  private getPacketVTermMs(idx: number, altKmASL: number): number {
    const cid = this.catalogId[idx];
    if (cid >= 0) {
      return sampleCatalogVTermMs(cid, altKmASL);
    }
    // Custom (co-ignimbrite phoenix) packet: cache Ganser+Cunningham every 0.4 km of descent
    if (Math.abs(altKmASL - this.cachedVTermAltKm[idx]) >= 0.4) {
      const atm = sampleTropicalAtmosphere(altKmASL);
      this.cachedVTermMs[idx] = computeTerminalVelocityMs(
        this.customDiamM[idx],
        this.customRho[idx],
        atm.densityKgM3,
        atm.viscosityPaS,
        atm.pressurePa,
        atm.tempK
      );
      this.cachedVTermAltKm[idx] = altKmASL;
    }
    return this.cachedVTermMs[idx];
  }

  /**
   * O(1) bilinear lookup of cached local ground/sea elevation (km ASL) at world (xKm, zKm).
   * Uses the 468.75 m near-vent DEM cache inside ±60 km of the active volcano, and the full-GEBCO
   * regional cache outside. Returns 0.0 over ocean/sea and true DEM height over land.
   */
  private sampleDemElevKmAt(xKm: number, zKm: number): number {
    const dx = xKm - this.ventXKm;
    const dz = zKm - this.ventZKm;
    if (Math.abs(dx) <= NEAR_HALF_SPAN_KM && Math.abs(dz) <= NEAR_HALF_SPAN_KM) {
      const maxNear = NEAR_DEPOSIT_GRID_RES - 1;
      const fx = ((dx + NEAR_HALF_SPAN_KM) / NEAR_DEPOSIT_SPAN_KM) * maxNear;
      const fz = ((dz + NEAR_HALF_SPAN_KM) / NEAR_DEPOSIT_SPAN_KM) * maxNear;
      const cx = fx <= 0 ? 0 : fx >= maxNear ? maxNear : fx;
      const cz = fz <= 0 ? 0 : fz >= maxNear ? maxNear : fz;
      const i0 = cx | 0;
      const j0 = cz | 0;
      const i1 = i0 < maxNear ? i0 + 1 : maxNear;
      const j1 = j0 < maxNear ? j0 + 1 : maxNear;
      const tx = cx - i0;
      const tz = cz - j0;
      const r0 = j0 * NEAR_DEPOSIT_GRID_RES;
      const r1 = j1 * NEAR_DEPOSIT_GRID_RES;
      const h0 = this.nearDemElevKmASL[r0 + i0] * (1.0 - tx) + this.nearDemElevKmASL[r0 + i1] * tx;
      const h1 = this.nearDemElevKmASL[r1 + i0] * (1.0 - tx) + this.nearDemElevKmASL[r1 + i1] * tx;
      return h0 * (1.0 - tz) + h1 * tz;
    }

    const maxIdx = DEPOSIT_GRID_RES - 1;
    const fx = ((xKm + HALF_WORLD_X_KM) / WORLD_WIDTH_KM) * maxIdx;
    const fz = ((zKm + HALF_WORLD_Z_KM) / WORLD_HEIGHT_KM) * maxIdx;
    const cx = fx <= 0 ? 0 : fx >= maxIdx ? maxIdx : fx;
    const cz = fz <= 0 ? 0 : fz >= maxIdx ? maxIdx : fz;
    const i0 = cx | 0;
    const j0 = cz | 0;
    const i1 = i0 < maxIdx ? i0 + 1 : maxIdx;
    const j1 = j0 < maxIdx ? j0 + 1 : maxIdx;
    const tx = cx - i0;
    const tz = cz - j0;
    const r0 = j0 * DEPOSIT_GRID_RES;
    const r1 = j1 * DEPOSIT_GRID_RES;
    const h0 = this.demElevKmASL[r0 + i0] * (1.0 - tx) + this.demElevKmASL[r0 + i1] * tx;
    const h1 = this.demElevKmASL[r1 + i0] * (1.0 - tx) + this.demElevKmASL[r1 + i1] * tx;
    return h0 * (1.0 - tz) + h1 * tz;
  }

  /**
   * FALL3D-8.0 (Folch et al. 2020 Section 2.4; Zhang et al. 2001; Feng 2008) surface-layer
   * turbulent dry deposition velocity increment v_d (m/s) for fine ash (d <= 200 um).
   *
   * Strictly confined to the local atmospheric surface layer above local ground/sea:
   *   z_AGL <= surfLayerTopKm = min(0.20 km, 0.15 * h_PBL)
   * smoothly tapering to 0 at surfLayerTopKm and strictly 0 everywhere aloft.
   * Uses WRF Monin-Obukhov friction velocity u* and aerodynamic resistance R_a with
   * sea (z0 = 0.0012 m) vs rough tropical land (z0 = 0.5 m) distinction.
   */
  private computeSurfaceDryDepVelocityMs(
    diamM: number,
    vTermMs: number,
    zAglKm: number,
    pblHeightKm: number,
    isOverWater: boolean,
    localWindMs: number,
    stability: WrfPblStability
  ): number {
    if (diamM > FALL3D_TURB_DRY_MAX_DIAM_M) return 0;
    const surfLayerTopKm = Math.min(0.2, pblHeightKm * 0.15);
    if (zAglKm >= surfLayerTopKm || surfLayerTopKm <= 1e-4) return 0;

    const wrf = getWrfWindModel();
    const z0M = isOverWater ? 0.0012 : 0.5;
    const zAglM = Math.max(10.0, zAglKm * 1000.0);
    const zRaM = Math.min(50.0, zAglM);

    const uStar = wrf.computeSurfaceFrictionVelMs(localWindMs, zAglM, z0M, stability, isOverWater);
    const ra = wrf.computeAerodynamicResistanceSm(uStar, zRaM, z0M, stability, isOverWater);

    let eImp: number;
    let eInt: number;
    let eBrown: number;
    let rebound: number;

    if (isOverWater) {
      // Smooth ocean/water surface (Zhang et al. 2001 Eq. 7a / Slinn & Slinn 1980)
      const stokes = (vTermMs * uStar * uStar) / (9.81 * 1.5e-5);
      eImp = stokes > 1e-4 ? Math.pow(10.0, -3.0 / stokes) : 0;
      eInt = 0;
      eBrown = 1.0e-3;
      rebound = 1.0; // Wet sea surface prevents particle rebound
    } else {
      // Rough tropical land / vegetated canopy (Zhang et al. 2001 Eq. 7b-10, A_col = 5 mm)
      const aColM = 0.005;
      const stokes = (vTermMs * uStar) / (9.81 * aColM);
      eImp = Math.pow(stokes / (1.0 + stokes), 2.0);
      eInt = 0.5 * Math.pow(Math.min(1.0, diamM / aColM), 2.0);
      eBrown = 2.0e-3;
      rebound = Math.exp(-Math.sqrt(Math.max(0, stokes)));
    }

    const rb = 1.0 / Math.max(1e-4, 3.0 * uStar * (eBrown + eImp + eInt) * rebound);
    const vdSurface = 1.0 / (ra + rb + ra * rb * vTermMs);
    const taper = 1.0 - zAglKm / surfLayerTopKm;
    return vdSurface * taper;
  }

  private advanceSettlingAndDeposit(
    idx: number,
    xStart: number,
    zStart: number,
    altStart: number,
    sigSqStart: number,
    stepSec: number,
    simMinutes: number,
    params: SimulationParams,
    useNaturalGusts: boolean,
    kh: number,
    fttSec: number,
    cPowerLaw: number,
    turbDryEnabled: boolean,
    wetRatePerSecBase: number,
    tephraFallGrid: Float32Array,
    depositGrid: Float32Array,
    dryDepositGrid?: Float32Array,
    wetDepositGrid?: Float32Array,
    nearTephraFallGrid?: Float32Array,
    nearDepositGrid?: Float32Array,
    nearDryDepositGrid?: Float32Array,
    nearWetDepositGrid?: Float32Array
  ): { retired: boolean; dirty: boolean } {
    const wrfModel = getWrfWindModel();
    const vTermBase = this.getPacketVTermMs(idx, altStart);
    const diamM = this.getPacketDiameterM(idx);
    const dropKmEst = (vTermBase * stepSec) / 1000.0;
    const altEndEst = altStart - dropKmEst;

    // Split fast-falling packets inside the terrain elevation band into <= 0.45 km vertical slices
    const inTerrainBand = altEndEst <= this.maxDemKmASL;
    const numSub = inTerrainBand && dropKmEst > 0.45 ? Math.min(6, Math.ceil(dropKmEst / 0.45)) : 1;
    const subSec = stepSec / numSub;
    const subMin = subSec / 60.0;

    // FALL3D-8.0 (Folch et al. 2020 Section 2.5) strict 100 um cut-off for below-cloud wet scavenging:
    // E_scav(d) = 1 for d <= 100 um, 0 strictly for d > 100 um.
    const wetEff = wetRatePerSecBase > 0 && diamM <= FALL3D_WET_MAX_DIAM_M ? 1.0 : 0.0;
    const lambdaWet = wetRatePerSecBase * wetEff;

    let x = xStart;
    let z = zStart;
    let alt = altStart;
    let sigSq = sigSqStart;
    let tFall = this.fallTimeSec[idx];
    let dirty = false;

    for (let s = 0; s < numSub; s++) {
      const sVBase = s === 0 ? vTermBase : this.getPacketVTermMs(idx, alt);
      const yOld = alt;
      const yMidEst = Math.max(0, yOld - 0.5 * ((sVBase * subSec) / 1000.0));

      // Sample 4D WRF-ARW 3D wind (vx, vy, vz) at packet world position (x, z) and midpoint altitude
      sampleWindVectorKmPerMin(yMidEst, simMinutes, params, this.tmpWind, useNaturalGusts, x, z);

      // Local ground elevation & height above ground (AGL) for surface-layer dry dep & ABL wet scavenging
      const hLocalKm = this.sampleDemElevKmAt(x, z);
      const isOverWater = hLocalKm <= 0.005;
      const pblHeightKm = wrfModel.getPblHeightM(params.wrfPblStability, isOverWater) * 0.001;
      const zAglOldKm = Math.max(0, yOld - hLocalKm);

      // Gravitational settling (sVBase) ALWAYS acts at 100% speed; turbDryEnabled toggles ONLY
      // the extra surface-layer turbulent dry deposition velocity v_d for fine ash (d <= 200 um).
      let vDryTurbMs = 0;
      if (turbDryEnabled && diamM <= FALL3D_TURB_DRY_MAX_DIAM_M) {
        const localWindMs = Math.hypot(this.tmpWind.x, this.tmpWind.z) / 0.06;
        vDryTurbMs = this.computeSurfaceDryDepVelocityMs(
          diamM,
          sVBase,
          zAglOldKm,
          pblHeightKm,
          isOverWater,
          localWindMs,
          params.wrfPblStability
        );
      }
      const sVTerm = sVBase + vDryTurbMs;

      const xNew = x + this.tmpWind.x * subMin;
      const zNew = z + this.tmpWind.z * subMin;
      // Net settling velocity incorporates WRF kinematic orographic vertical wind vy (km/min -> m/s)
      const wOroMs = this.tmpWind.y / 0.06;
      const netFallMs = sVTerm - wOroMs;
      const yNew = yOld - (netFallMs * subSec) / 1000.0;

      // Exact two-regime Tephra2 / Suzuki horizontal variance growth (Bonadonna et al. 2005)
      const tMid = tFall + 0.5 * subSec;
      const dSigSq =
        tMid < fttSec
          ? 4.0 * kh * subSec
          : 4.0 * cPowerLaw * Math.pow(tMid, 1.5) * subSec;
      const sigSqNew = sigSq + dSigSq;

      // FALL3D-8.0 Wet Deposition (below-cloud precipitation scavenging, Folch et al. 2020 Section 2.5):
      // Strictly limited to fine ash (d <= 100 um) inside the local Atmospheric Boundary Layer (z_AGL <= h_PBL).
      if (lambdaWet > 0 && this.massKg[idx] > 1.0) {
        const xMid = 0.5 * (x + xNew);
        const zMid = 0.5 * (z + zNew);
        const yMidActual = 0.5 * (yOld + yNew);
        const hMidKm = this.sampleDemElevKmAt(xMid, zMid);
        const isMidWater = hMidKm <= 0.005;
        const pblMidKm = wrfModel.getPblHeightM(params.wrfPblStability, isMidWater) * 0.001;
        const zAglMidKm = Math.max(0, yMidActual - hMidKm);

        if (zAglMidKm <= pblMidKm) {
          const wetFrac = 1.0 - Math.exp(-lambdaWet * subSec);
          const scavMass = this.massKg[idx] * wetFrac;
          this.massKg[idx] -= scavMass;
          this.wetPendingMassKg[idx] += scavMass;
          this.wetPendingAgeSec[idx] += subSec;

          const shouldFlushWet =
            this.wetPendingMassKg[idx] >= 0.04 * (this.massKg[idx] + this.wetPendingMassKg[idx]) ||
            this.wetPendingAgeSec[idx] >= 90.0 ||
            this.massKg[idx] <= 1.0;

          if (shouldFlushWet && this.wetPendingMassKg[idx] > 0) {
            const cxMidM = xMid * 1000.0;
            const czMidM = zMid * 1000.0;
            const sigmaMidM = Math.sqrt(Math.max(6400.0, 0.5 * (sigSq + sigSqNew)));
            const didWet = this.depositSliceOntoDem(
              cxMidM,
              czMidM,
              sigmaMidM,
              this.wetPendingMassKg[idx],
              -1e9,
              1e9,
              true,
              tephraFallGrid,
              depositGrid,
              dryDepositGrid,
              wetDepositGrid,
              nearTephraFallGrid,
              nearDepositGrid,
              nearDryDepositGrid,
              nearWetDepositGrid
            );
            if (didWet) dirty = true;
            this.wetPendingMassKg[idx] = 0;
            this.wetPendingAgeSec[idx] = 0;
          }

          if (this.massKg[idx] <= 1.0 && this.wetPendingMassKg[idx] <= 0) {
            this.active[idx] = 0;
            return { retired: true, dirty };
          }
        } else if (this.wetPendingMassKg[idx] > 0) {
          // Packet rose out of local PBL: flush any previously scavenged wet mass right away
          const cxMidM = xMid * 1000.0;
          const czMidM = zMid * 1000.0;
          const sigmaMidM = Math.sqrt(Math.max(6400.0, 0.5 * (sigSq + sigSqNew)));
          const didWet = this.depositSliceOntoDem(
            cxMidM,
            czMidM,
            sigmaMidM,
            this.wetPendingMassKg[idx],
            -1e9,
            1e9,
            true,
            tephraFallGrid,
            depositGrid,
            dryDepositGrid,
            wetDepositGrid,
            nearTephraFallGrid,
            nearDepositGrid,
            nearDryDepositGrid,
            nearWetDepositGrid
          );
          if (didWet) dirty = true;
          this.wetPendingMassKg[idx] = 0;
          this.wetPendingAgeSec[idx] = 0;
        }
      }

      // Check full-GEBCO domain exit (centroid + 3.2*sigma completely outside rectangular GEBCO range)
      const sigmaKm = Math.sqrt(sigSqNew) / 1000.0;
      const marginXKm = HALF_WORLD_X_KM + 3.2 * sigmaKm;
      const marginZKm = HALF_WORLD_Z_KM + 3.2 * sigmaKm;
      if (Math.abs(xNew) > marginXKm || Math.abs(zNew) > marginZKm) {
        if (this.wetPendingMassKg[idx] > 0) {
          const didWet = this.depositSliceOntoDem(
            x * 1000.0,
            z * 1000.0,
            Math.sqrt(Math.max(6400.0, sigSq)),
            this.wetPendingMassKg[idx],
            -1e9,
            1e9,
            true,
            tephraFallGrid,
            depositGrid,
            dryDepositGrid,
            wetDepositGrid,
            nearTephraFallGrid,
            nearDepositGrid,
            nearDryDepositGrid,
            nearWetDepositGrid
          );
          if (didWet) dirty = true;
          this.wetPendingMassKg[idx] = 0;
        }
        this.active[idx] = 0;
        return { retired: true, dirty };
      }

      // Topography-aware gravitational (+ surface dry) deposition onto DEM: ALWAYS active!
      if (yNew <= this.maxDemKmASL) {
        const upperBoundKm = this.prevCheckedAltKm[idx];
        const isFinalSlice = yNew <= this.minDemKmASL;
        const minSliceKm = Math.min(0.45, Math.max(0.1, sigmaKm * 0.06));
        const shouldCheckDem =
          isFinalSlice ||
          upperBoundKm === Infinity ||
          upperBoundKm - yNew >= minSliceKm;

        if (shouldCheckDem) {
          const lowerBoundKm = isFinalSlice ? -1e9 : yNew;
          if (upperBoundKm > lowerBoundKm && this.massKg[idx] > 0) {
            const cxMidM = 0.5 * (x + xNew) * 1000.0;
            const czMidM = 0.5 * (z + zNew) * 1000.0;
            const sigmaMidM = Math.sqrt(Math.max(6400.0, 0.5 * (sigSq + sigSqNew)));

            const didDeposit = this.depositSliceOntoDem(
              cxMidM,
              czMidM,
              sigmaMidM,
              this.massKg[idx],
              lowerBoundKm,
              upperBoundKm,
              false,
              tephraFallGrid,
              depositGrid,
              dryDepositGrid,
              wetDepositGrid,
              nearTephraFallGrid,
              nearDepositGrid,
              nearDryDepositGrid,
              nearWetDepositGrid
            );
            if (didDeposit) dirty = true;
            this.prevCheckedAltKm[idx] = lowerBoundKm;
          }

          if (isFinalSlice) {
            // Flush any tiny un-deposited wet mass before retiring
            if (this.wetPendingMassKg[idx] > 0) {
              const didWet = this.depositSliceOntoDem(
                0.5 * (x + xNew) * 1000.0,
                0.5 * (z + zNew) * 1000.0,
                Math.sqrt(Math.max(6400.0, 0.5 * (sigSq + sigSqNew))),
                this.wetPendingMassKg[idx],
                -1e9,
                1e9,
                true,
                tephraFallGrid,
                depositGrid,
                dryDepositGrid,
                wetDepositGrid,
                nearTephraFallGrid,
                nearDepositGrid,
                nearDryDepositGrid,
                nearWetDepositGrid
              );
              if (didWet) dirty = true;
              this.wetPendingMassKg[idx] = 0;
            }
            this.active[idx] = 0;
            return { retired: true, dirty };
          }
        }
      }

      x = xNew;
      z = zNew;
      alt = yNew;
      sigSq = sigSqNew;
      tFall += subSec;
    }

    this.xKm[idx] = x;
    this.zKm[idx] = z;
    this.altKmASL[idx] = alt;
    this.sigmaSqM2[idx] = sigSq;
    this.fallTimeSec[idx] = tFall;
    return { retired: false, dirty };
  }

  /**
   * Evaluates the exact separable 2D Gaussian integral via erf() over every grid cell
   * within 3.2*sigma whose cached DEM elevation lies in [lowerBoundKm, upperBoundKm).
   * Runs both on the full-GEBCO regional grid (canonical mass conservation accounting)
   * and, when provided and overlapping ±60 km around the vent, on the nested 257x257
   * high-resolution near-vent grid (468.75 m cells) without double-counting total mass.
   */
  private depositSliceOntoDem(
    cxM: number,
    czM: number,
    sigmaM: number,
    massKg: number,
    lowerBoundKm: number,
    upperBoundKm: number,
    isWet: boolean,
    tephraFallGrid: Float32Array,
    depositGrid: Float32Array,
    dryDepositGrid?: Float32Array,
    wetDepositGrid?: Float32Array,
    nearTephraFallGrid?: Float32Array,
    nearDepositGrid?: Float32Array,
    nearDryDepositGrid?: Float32Array,
    nearWetDepositGrid?: Float32Array
  ): boolean {
    const invSigma = 1.0 / sigmaM;
    let updatedAny = false;
    let addedMassKg = 0;

    // 1. Canonical full-GEBCO regional 385x385 pass (drives global mass conservation accounting)
    const reachXM = Math.max(CELL_SIZE_X_M * 1.5, 3.2 * sigmaM);
    const reachZM = Math.max(CELL_SIZE_Z_M * 1.5, 3.2 * sigmaM);

    const minX = Math.max(0, Math.floor((cxM - reachXM + HALF_WORLD_X_M) / CELL_SIZE_X_M));
    const maxX = Math.min(DEPOSIT_GRID_RES - 1, Math.ceil((cxM + reachXM + HALF_WORLD_X_M) / CELL_SIZE_X_M));
    const minZ = Math.max(0, Math.floor((czM - reachZM + HALF_WORLD_Z_M) / CELL_SIZE_Z_M));
    const maxZ = Math.min(DEPOSIT_GRID_RES - 1, Math.ceil((czM + reachZM + HALF_WORLD_Z_M) / CELL_SIZE_Z_M));

    if (minX <= maxX && minZ <= maxZ) {
      const minTileZ = Math.floor(minZ / TILE_SIZE);
      const maxTileZ = Math.floor(maxZ / TILE_SIZE);
      const minTileX = Math.floor(minX / TILE_SIZE);
      const maxTileX = Math.floor(maxX / TILE_SIZE);

      let anyTileOverlaps = false;
      for (let tz = minTileZ; tz <= maxTileZ && !anyTileOverlaps; tz++) {
        const tileRow = tz * TILES_PER_SIDE;
        for (let tx = minTileX; tx <= maxTileX; tx++) {
          const tIdx = tileRow + tx;
          if (this.tileMaxKm[tIdx] >= lowerBoundKm && this.tileMinKm[tIdx] < upperBoundKm) {
            anyTileOverlaps = true;
            break;
          }
        }
      }

      if (anyTileOverlaps) {
        // Precompute exact 1D cell-integrated Gaussian probabilities along rectangular X and Z axes:
        // P_x(gx) = 0.5 * [erf((x_right - cx)/sigma) - erf((x_left - cx)/sigma)]
        let prevErf = erfApprox((-HALF_WORLD_X_M + (minX - 0.5) * CELL_SIZE_X_M - cxM) * invSigma);
        for (let gx = minX; gx <= maxX; gx++) {
          const nextErf = erfApprox((-HALF_WORLD_X_M + (gx + 0.5) * CELL_SIZE_X_M - cxM) * invSigma);
          this.pxBuf[gx] = 0.5 * (nextErf - prevErf);
          prevErf = nextErf;
        }

        prevErf = erfApprox((-HALF_WORLD_Z_M + (minZ - 0.5) * CELL_SIZE_Z_M - czM) * invSigma);
        for (let gz = minZ; gz <= maxZ; gz++) {
          const nextErf = erfApprox((-HALF_WORLD_Z_M + (gz + 0.5) * CELL_SIZE_Z_M - czM) * invSigma);
          this.pzBuf[gz] = 0.5 * (nextErf - prevErf);
          prevErf = nextErf;
        }

        const loadScale = massKg / CELL_AREA_M2;

        for (let tz = minTileZ; tz <= maxTileZ; tz++) {
          const tileRow = tz * TILES_PER_SIDE;
          const gzStart = Math.max(minZ, tz * TILE_SIZE);
          const gzEnd = Math.min(maxZ, (tz + 1) * TILE_SIZE - 1);

          for (let tx = minTileX; tx <= maxTileX; tx++) {
            const tIdx = tileRow + tx;
            if (this.tileMaxKm[tIdx] < lowerBoundKm || this.tileMinKm[tIdx] >= upperBoundKm) {
              continue;
            }

            const gxStart = Math.max(minX, tx * TILE_SIZE);
            const gxEnd = Math.min(maxX, (tx + 1) * TILE_SIZE - 1);

            for (let gz = gzStart; gz <= gzEnd; gz++) {
              const pz = this.pzBuf[gz];
              if (pz <= 1e-9) continue;
              const rowOff = gz * DEPOSIT_GRID_RES;
              const zFactor = loadScale * pz;

              for (let gx = gxStart; gx <= gxEnd; gx++) {
                const cellIdx = rowOff + gx;
                const hKm = this.demElevKmASL[cellIdx];
                if (hKm >= lowerBoundKm && hKm < upperBoundKm) {
                  const deltaLoad = zFactor * this.pxBuf[gx];
                  if (deltaLoad > 1e-10) {
                    const newAirfall = tephraFallGrid[cellIdx] + deltaLoad;
                    const newCombined = depositGrid[cellIdx] + deltaLoad;
                    tephraFallGrid[cellIdx] = newAirfall;
                    depositGrid[cellIdx] = newCombined;
                    if (isWet) {
                      if (wetDepositGrid) {
                        const nw = wetDepositGrid[cellIdx] + deltaLoad;
                        wetDepositGrid[cellIdx] = nw;
                        if (nw > this.wetMaxLoadKgM2) this.wetMaxLoadKgM2 = nw;
                      }
                    } else {
                      if (dryDepositGrid) {
                        const nd = dryDepositGrid[cellIdx] + deltaLoad;
                        dryDepositGrid[cellIdx] = nd;
                        if (nd > this.dryMaxLoadKgM2) this.dryMaxLoadKgM2 = nd;
                      }
                    }
                    addedMassKg += deltaLoad * CELL_AREA_M2;
                    if (newAirfall > this.maxAirfallLoadKgM2) {
                      this.maxAirfallLoadKgM2 = newAirfall;
                    }
                    if (newCombined > this.maxCombinedLoadKgM2) {
                      this.maxCombinedLoadKgM2 = newCombined;
                    }
                    updatedAny = true;
                  }
                }
              }
            }
          }
        }
      }
    }

    if (addedMassKg > 0) {
      if (isWet) {
        this.wetDepositedMassKg += addedMassKg;
      } else {
        this.dryDepositedMassKg += addedMassKg;
      }
    }

    // 2. Nested high-resolution 257x257 near-vent pass (±60 km around active vent, 468.75 m cells).
    //    Uses exact separable erf() integration without double-counting global dry/wet mass totals.
    if (nearTephraFallGrid && nearDepositGrid) {
      const nearOriginXM = (this.ventXKm - NEAR_HALF_SPAN_KM) * 1000.0;
      const nearOriginZM = (this.ventZKm - NEAR_HALF_SPAN_KM) * 1000.0;
      const reachNearM = Math.max(NEAR_CELL_SIZE_M * 1.5, 3.2 * sigmaM);

      const nMinX = Math.max(0, Math.floor((cxM - reachNearM - nearOriginXM) / NEAR_CELL_SIZE_M));
      const nMaxX = Math.min(
        NEAR_DEPOSIT_GRID_RES - 1,
        Math.ceil((cxM + reachNearM - nearOriginXM) / NEAR_CELL_SIZE_M)
      );
      const nMinZ = Math.max(0, Math.floor((czM - reachNearM - nearOriginZM) / NEAR_CELL_SIZE_M));
      const nMaxZ = Math.min(
        NEAR_DEPOSIT_GRID_RES - 1,
        Math.ceil((czM + reachNearM - nearOriginZM) / NEAR_CELL_SIZE_M)
      );

      if (nMinX <= nMaxX && nMinZ <= nMaxZ) {
        const minTileZ = Math.floor(nMinZ / TILE_SIZE);
        const maxTileZ = Math.floor(nMaxZ / TILE_SIZE);
        const minTileX = Math.floor(nMinX / TILE_SIZE);
        const maxTileX = Math.floor(nMaxX / TILE_SIZE);

        let anyNearTileOverlaps = false;
        for (let tz = minTileZ; tz <= maxTileZ && !anyNearTileOverlaps; tz++) {
          const tileRow = tz * NEAR_TILES_PER_SIDE;
          for (let tx = minTileX; tx <= maxTileX; tx++) {
            const tIdx = tileRow + tx;
            if (this.nearTileMaxKm[tIdx] >= lowerBoundKm && this.nearTileMinKm[tIdx] < upperBoundKm) {
              anyNearTileOverlaps = true;
              break;
            }
          }
        }

        if (anyNearTileOverlaps) {
          let prevErf = erfApprox((nearOriginXM + (nMinX - 0.5) * NEAR_CELL_SIZE_M - cxM) * invSigma);
          for (let gx = nMinX; gx <= nMaxX; gx++) {
            const nextErf = erfApprox((nearOriginXM + (gx + 0.5) * NEAR_CELL_SIZE_M - cxM) * invSigma);
            this.nearPxBuf[gx] = 0.5 * (nextErf - prevErf);
            prevErf = nextErf;
          }

          prevErf = erfApprox((nearOriginZM + (nMinZ - 0.5) * NEAR_CELL_SIZE_M - czM) * invSigma);
          for (let gz = nMinZ; gz <= nMaxZ; gz++) {
            const nextErf = erfApprox((nearOriginZM + (gz + 0.5) * NEAR_CELL_SIZE_M - czM) * invSigma);
            this.nearPzBuf[gz] = 0.5 * (nextErf - prevErf);
            prevErf = nextErf;
          }

          const nearLoadScale = massKg / NEAR_CELL_AREA_M2;

          for (let tz = minTileZ; tz <= maxTileZ; tz++) {
            const tileRow = tz * NEAR_TILES_PER_SIDE;
            const gzStart = Math.max(nMinZ, tz * TILE_SIZE);
            const gzEnd = Math.min(nMaxZ, (tz + 1) * TILE_SIZE - 1);

            for (let tx = minTileX; tx <= maxTileX; tx++) {
              const tIdx = tileRow + tx;
              if (this.nearTileMaxKm[tIdx] < lowerBoundKm || this.nearTileMinKm[tIdx] >= upperBoundKm) {
                continue;
              }

              const gxStart = Math.max(nMinX, tx * TILE_SIZE);
              const gxEnd = Math.min(nMaxX, (tx + 1) * TILE_SIZE - 1);

              for (let gz = gzStart; gz <= gzEnd; gz++) {
                const pz = this.nearPzBuf[gz];
                if (pz <= 1e-9) continue;
                const rowOff = gz * NEAR_DEPOSIT_GRID_RES;
                const zFactor = nearLoadScale * pz;

                for (let gx = gxStart; gx <= gxEnd; gx++) {
                  const cellIdx = rowOff + gx;
                  const hKm = this.nearDemElevKmASL[cellIdx];
                  if (hKm >= lowerBoundKm && hKm < upperBoundKm) {
                    const deltaLoad = zFactor * this.nearPxBuf[gx];
                    if (deltaLoad > 1e-10) {
                      const newAirfall = nearTephraFallGrid[cellIdx] + deltaLoad;
                      const newCombined = nearDepositGrid[cellIdx] + deltaLoad;
                      nearTephraFallGrid[cellIdx] = newAirfall;
                      nearDepositGrid[cellIdx] = newCombined;
                      if (isWet) {
                        if (nearWetDepositGrid) {
                          const nw = nearWetDepositGrid[cellIdx] + deltaLoad;
                          nearWetDepositGrid[cellIdx] = nw;
                          if (nw > this.wetMaxLoadKgM2) this.wetMaxLoadKgM2 = nw;
                        }
                      } else {
                        if (nearDryDepositGrid) {
                          const nd = nearDryDepositGrid[cellIdx] + deltaLoad;
                          nearDryDepositGrid[cellIdx] = nd;
                          if (nd > this.dryMaxLoadKgM2) this.dryMaxLoadKgM2 = nd;
                        }
                      }
                      if (newAirfall > this.maxAirfallLoadKgM2) {
                        this.maxAirfallLoadKgM2 = newAirfall;
                      }
                      if (newCombined > this.maxCombinedLoadKgM2) {
                        this.maxCombinedLoadKgM2 = newCombined;
                      }
                      updatedAny = true;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    return updatedAny;
  }

  /**
   * Computes normalized bimodal Total Grain-Size Distribution weights across CLAST_CATALOG
   * (Bonadonna & Houghton 2005; Carey & Sparks 1986; Costa et al. 2010):
   *  - 78% main ash-to-lapilli mode centered on params.meanPhi (sigma = 1.45 phi)
   *  - 22% coarse proximal mode (62% vesicular pumice lapilli + 38% dense 2600 kg/m^3 lithics)
   *  - Wet/electrostatic aggregation redirects wetAggregationPct% of fine ash (phi >= 2.5)
   *    into the unified accretionary-lapilli aggregate class upon umbrella exit.
   */
  private computeCatalogWeights(params: SimulationParams, fplumeWetAggFactor: number): void {
    this.classWeightsBuf.fill(0);

    // 1. Main mode across MAIN_PHIS (indices 0..MAIN_PHIS.length - 1)
    const mainSigma = 1.45;
    let mainSum = 0;
    for (let i = 0; i < MAIN_PHIS.length; i++) {
      const d = (MAIN_PHIS[i] - params.meanPhi) / mainSigma;
      const w = Math.exp(-0.5 * d * d);
      this.classWeightsBuf[i] = w;
      mainSum += w;
    }

    // Couple wet aggregation to FPLUME condensed liquid/ice availability when moist thermodynamics is active
    const userAggFrac = THREE.MathUtils.clamp(params.wetAggregationPct / 100.0, 0, 1);
    const aggFrac = params.fplumeMoistThermodynamics
      ? userAggFrac * (0.25 + 0.75 * fplumeWetAggFactor)
      : userAggFrac;
    let aggWeightSum = 0;
    for (let i = 0; i < MAIN_PHIS.length; i++) {
      const wBase = 0.78 * (this.classWeightsBuf[i] / Math.max(1e-9, mainSum));
      if (MAIN_PHIS[i] >= 2.5 && aggFrac > 0.005) {
        this.classWeightsBuf[i] = wBase * (1.0 - aggFrac);
        aggWeightSum += wBase * aggFrac;
      } else {
        this.classWeightsBuf[i] = wBase;
      }
    }
    this.classWeightsBuf[AGGREGATE_CATALOG_ID] = aggWeightSum;

    // 2. Coarse proximal mode (22%): split 62% into coarse vesicular pumice bins & 38% dense lithics
    const coarseMean = Math.min(-0.8, params.meanPhi - 2.6);
    const coarseSigma = 1.35;

    // 2a. Coarse vesicular pumice lapilli added to the coarse end of MAIN_PHIS (phi <= 0.75)
    let pumiceSum = 0;
    const coarsePumiceCount = 4; // MAIN_PHIS indices 0..3: -4.25, -3.0, -1.75, -0.5
    const tmpPum = new Float32Array(coarsePumiceCount);
    for (let i = 0; i < coarsePumiceCount; i++) {
      const d = (MAIN_PHIS[i] - coarseMean) / coarseSigma;
      tmpPum[i] = Math.exp(-0.5 * d * d);
      pumiceSum += tmpPum[i];
    }
    for (let i = 0; i < coarsePumiceCount; i++) {
      this.classWeightsBuf[i] += 0.22 * 0.62 * (tmpPum[i] / Math.max(1e-9, pumiceSum));
    }

    // 2b. Dense accidental / juvenile lithics (2600 kg/m^3)
    const lithicOffset = MAIN_PHIS.length;
    let lithicSum = 0;
    for (let i = 0; i < COARSE_LITHIC_PHIS.length; i++) {
      const d = (COARSE_LITHIC_PHIS[i] - coarseMean) / coarseSigma;
      const w = Math.exp(-0.5 * d * d);
      this.classWeightsBuf[lithicOffset + i] = w;
      lithicSum += w;
    }
    for (let i = 0; i < COARSE_LITHIC_PHIS.length; i++) {
      this.classWeightsBuf[lithicOffset + i] =
        0.22 * 0.38 * (this.classWeightsBuf[lithicOffset + i] / Math.max(1e-9, lithicSum));
    }

    // Exact normalization to 1.000000
    let totalW = 0;
    for (let i = 0; i < this.classWeightsBuf.length; i++) totalW += this.classWeightsBuf[i];
    if (totalW > 0) {
      for (let i = 0; i < this.classWeightsBuf.length; i++) this.classWeightsBuf[i] /= totalW;
    }
  }

  /**
   * Discretizes the solved 1D bent-over Woods/MTT plume into 12 stretched vertical layers
   * and emits mass-conserving ADS packets across all TGSD grain-size & density classes.
   */
  private emitColumnPackets(
    totalMassKg: number,
    params: SimulationParams,
    plumeSolution: PlumeSolution,
    effColAboveVentKm: number,
    effLnbKmASL: number,
    heightScale: number
  ): void {
    const colH = Math.max(0.5, effColAboveVentKm);
    const lnbZeta = THREE.MathUtils.clamp((effLnbKmASL - this.ventElevKmASL) / colH, 0.2, 0.92);
    const suzukiA = THREE.MathUtils.clamp(params.adsSuzukiA, 1.0, 10.0);

    // 1. Sample 1D bent-over Woods/MTT plume profile at the 12 stretched vertical release layers
    for (let k = 0; k < NUM_Z_LAYERS; k++) {
      const z0 = ZETA_EDGES[k];
      const z1 = ZETA_EDGES[k + 1];
      const zeta = 0.5 * (z0 + z1);
      const dZeta = z1 - z0;
      const altAboveVent = Math.max(0.06, zeta * colH);
      const altKm = this.ventElevKmASL + altAboveVent;
      const mappedSolverZ = this.ventElevKmASL + altAboveVent / Math.max(0.1, heightScale);
      const node = samplePlumeNodeAtAltitude(plumeSolution, mappedSolverZ);

      this.layerAltKm[k] = altKm;
      this.layerDzM[k] = dZeta * colH * 1000.0;
      this.layerVelMs[k] = Math.max(1.5, node.velMs);
      this.layerRadM[k] = Math.max(90.0, node.radiusKm * 1000.0);
      this.layerCxKm[k] = this.ventXKm + node.centerOffsetXKm * heightScale;
      this.layerCzKm[k] = this.ventZKm + node.centerOffsetZKm * heightScale;

      this.layerUmbWeight[k] = THREE.MathUtils.smoothstep(zeta, lnbZeta - 0.16, lnbZeta - 0.02);

      // Suzuki (1983) / Pfeiffer et al. (2005) vertical PDF weight:
      // f(zeta) = [(1 - zeta) * exp(A * (zeta - 1))]^lambda * dZeta
      const oneMinusZ = Math.max(1e-4, 1.0 - zeta);
      this.suzukiWeightsBuf[k] =
        Math.pow(oneMinusZ * Math.exp(suzukiA * (zeta - 1.0)), SUZUKI_LAMBDA) * dZeta;
    }

    const kUmb = Math.pow(plumeSolution.umbrellaCoeffM32S * 1.5, 2.0);
    const hUmbrellaM = THREE.MathUtils.clamp(colH * 220.0, 1200.0, 6000.0);
    const maxUmbVarM2 = Math.pow(Math.max(1.5, plumeSolution.umbrellaRadiusKm * 1.3) * 1000.0, 2.0);

    this.computeCatalogWeights(params, plumeSolution.fplumeWetAggFactor ?? 1.0);

    const pendingLayer: number[] = [];
    const pendingCatalogId: number[] = [];
    const pendingMass: number[] = [];
    const pendingVTerm: number[] = [];
    const pendingBecomesAgg: number[] = [];
    let keptMassSum = 0;

    const minPacketMass = totalMassKg * 0.0012;

    for (let cid = 0; cid < CLAST_CATALOG.length; cid++) {
      const weight = this.classWeightsBuf[cid];
      if (weight < 1e-4) continue;
      const classMassKg = totalMassKg * weight;

      const isAggClass = cid === AGGREGATE_CATALOG_ID;
      // Wet-aggregated fine ash rises as unaggregated fine ash until exiting the humid umbrella
      const ascentCatalogId = isAggClass ? FINE_ASH_PRE_AGG_CATALOG_ID : cid;

      this.layerReleaseBuf.fill(0);
      let remaining = 1.0;
      let maxSupportedLayer = NUM_Z_LAYERS - 1;

      // Step 2a: Ernst et al. (1996) / Carey & Sparks (1986) convective-stem margin sedimentation
      for (let k = 0; k < NUM_Z_LAYERS; k++) {
        if (remaining <= 1e-6) break;
        const vTerm = sampleCatalogVTermMs(ascentCatalogId, this.layerAltKm[k]);
        const wUp = this.layerVelMs[k];
        const supportRatio = vTerm / wUp;

        if (supportRatio >= 0.85) {
          this.layerReleaseBuf[k] += remaining;
          remaining = 0;
          maxSupportedLayer = k;
          break;
        }

        if (this.layerUmbWeight[k] < 0.85) {
          const rM = this.layerRadM[k];
          const effRatePerM =
            ((MARGIN_SEDIMENTATION_P * vTerm) / (rM * wUp)) *
            (1.0 + 1.8 * supportRatio * supportRatio);
          const shedFrac = remaining * (1.0 - Math.exp(-effRatePerM * this.layerDzM[k]));
          this.layerReleaseBuf[k] += shedFrac;
          remaining -= shedFrac;
        }
      }

      // Step 2b: Distribute remaining suspended mass via Suzuki (1983) up to maxSupportedLayer
      if (remaining > 1e-6) {
        let suzSum = 0;
        for (let k = 0; k <= maxSupportedLayer; k++) {
          suzSum += this.suzukiWeightsBuf[k];
        }
        if (suzSum > 1e-12) {
          for (let k = 0; k <= maxSupportedLayer; k++) {
            this.layerReleaseBuf[k] += remaining * (this.suzukiWeightsBuf[k] / suzSum);
          }
        } else {
          this.layerReleaseBuf[maxSupportedLayer] += remaining;
        }
      }

      for (let k = 0; k < NUM_Z_LAYERS; k++) {
        const m = classMassKg * this.layerReleaseBuf[k];
        if (m < minPacketMass) continue;
        const vTerm = sampleCatalogVTermMs(ascentCatalogId, this.layerAltKm[k]);
        pendingLayer.push(k);
        pendingCatalogId.push(ascentCatalogId);
        pendingMass.push(m);
        pendingVTerm.push(vTerm);
        pendingBecomesAgg.push(isAggClass ? 1 : 0);
        keptMassSum += m;
      }
    }

    if (keptMassSum <= 0) return;
    const massNorm = totalMassKg / keptMassSum;

    for (let p = 0; p < pendingLayer.length; p++) {
      const slot = this.allocateSlot();
      if (slot === -1) break;

      const k = pendingLayer[p];
      const vTerm = pendingVTerm[p];
      const rPlumeM = this.layerRadM[k];
      const umbW = this.layerUmbWeight[k];
      const becomesAgg = pendingBecomesAgg[p];

      const umbResidenceSec =
        umbW > 0.05
          ? umbW * THREE.MathUtils.clamp(hUmbrellaM / Math.max(0.05, vTerm), 20.0, 660.0)
          : 0;

      // If aggregated fine ash was shed from lower stem (umbResidenceSec == 0), keep it as fine ash;
      // if it exits the humid umbrella (umbResidenceSec > 0), it binds into accretionary lapilli!
      this.active[slot] = 1;
      this.xKm[slot] = this.layerCxKm[k];
      this.zKm[slot] = this.layerCzKm[k];
      this.altKmASL[slot] = this.layerAltKm[k];
      this.prevCheckedAltKm[slot] = Infinity;
      this.massKg[slot] = pendingMass[p] * massNorm;
      this.catalogId[slot] = pendingCatalogId[p];
      this.sigmaSqM2[slot] = rPlumeM * rPlumeM;
      this.fallTimeSec[slot] = 0;
      this.umbTimeLeftSec[slot] = umbResidenceSec;
      this.umbAgeSec[slot] = 0;
      this.umbK[slot] = kUmb * umbW;
      this.umbMaxVarM2[slot] = Math.max(rPlumeM * rPlumeM * 2.0, maxUmbVarM2);
      this.becomesAggregated[slot] = umbResidenceSec > 0 ? becomesAgg : 0;
      this.wetPendingMassKg[slot] = 0;
      this.wetPendingAgeSec[slot] = 0;
    }
  }

  private allocateSlot(): number {
    let cursor = this.allocCursor;
    for (let scanned = 0; scanned < MAX_ADS_PACKETS; scanned++) {
      if (this.active[cursor] === 0) {
        this.allocCursor = (cursor + 1) % MAX_ADS_PACKETS;
        if (cursor + 1 > this.maxUsedSlot) {
          this.maxUsedSlot = cursor + 1;
        }
        return cursor;
      }
      cursor = (cursor + 1) % MAX_ADS_PACKETS;
    }
    return -1;
  }
}
