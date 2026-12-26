import * as THREE from 'three';
import { sampleTropicalAtmosphere } from './atmosphere';
import { VolcanicTerrain } from './terrain';
import {
  GEBCO_CENTER_LAT,
  geoToWorldKm,
  KM_PER_DEG_LAT,
  SimulationParams,
  VolcanoPreset,
  WORLD_HEIGHT_KM,
  WORLD_WIDTH_KM,
  WrfDiagnostics,
  WrfPblStability,
  WrfWindMode,
} from './types';

export type { WrfDiagnostics };

// Exact physical constants from Desktop/WRF/share/module_model_constants.F
export const WRF_G = 9.81; // m/s^2
export const WRF_RD = 287.0; // J/(kg*K)
export const WRF_CP = 1004.5; // J/(kg*K)
export const WRF_KARMAN = 0.4; // von Karman constant
export const WRF_EOMEG = 7.2921e-5; // Earth angular velocity (rad/s)
// Beljaars et al. (2004) / WRF GSL TOFD e-folding height from phys/module_bl_gwdo_gsl.F
const WRF_TOFD_HEFOLD_KM = 1.5;
// WRF 2D Smagorinsky constant c_s (km_opt = 4 in dyn_em/module_diffusion_em.F)
const WRF_SMAG_CS = 0.25;

interface PblRegimeParams {
  readonly pblHeightM: number;
  readonly moninObukhovL: number;
  readonly maxEkmanDeg: number;
}

const PBL_UNSTABLE_WATER: PblRegimeParams = { pblHeightM: 680, moninObukhovL: -220, maxEkmanDeg: 10 };
const PBL_UNSTABLE_LAND: PblRegimeParams = { pblHeightM: 1350, moninObukhovL: -120, maxEkmanDeg: 18 };
const PBL_NEUTRAL_WATER: PblRegimeParams = { pblHeightM: 560, moninObukhovL: 1e6, maxEkmanDeg: 12 };
const PBL_NEUTRAL_LAND: PblRegimeParams = { pblHeightM: 950, moninObukhovL: 1e6, maxEkmanDeg: 24 };
const PBL_STABLE_WATER: PblRegimeParams = { pblHeightM: 380, moninObukhovL: 280, maxEkmanDeg: 14 };
const PBL_STABLE_LAND: PblRegimeParams = { pblHeightM: 440, moninObukhovL: 160, maxEkmanDeg: 30 };

const HALF_WORLD_X_KM = WORLD_WIDTH_KM * 0.5;
const HALF_WORLD_Z_KM = WORLD_HEIGHT_KM * 0.5;
// Dual-nest WRF terrain cache:
// - d01 Regional full-GEBCO domain (129x129 across ~2608 x 2783 km -> ~20 km synoptic spacing)
// - d02 Volcano mesoscale nest (65x65 across 120 x 120 km centered on active vent -> 1.875 km spacing)
const REGIONAL_CACHE_RES = 129;
const NEST_CACHE_RES = 65;
const NEST_SIZE_KM = 120.0;
const NEST_HALF_KM = NEST_SIZE_KM * 0.5;
const NEST_BLEND_KM = 12.0;

export interface LoadedWrfWindGrid {
  fileName: string;
  format: 'WRF NetCDF-3 (wrfout)' | 'WRF Extracted JSON (.wrfwind)';
  nx: number;
  ny: number;
  nz: number;
  nt: number;
  /** Simulation offsets in minutes from t=0 for each WRF frame */
  timeOffsetsMin: Float32Array;
  /** Bounds in Tephra4D world coordinates (km): X = East, Z = South (-North) */
  xMinKm: number;
  xMaxKm: number;
  zMinKm: number;
  zMaxKm: number;
  /** Destaggered earth-relative winds in m/s: flat [t][k][j][i] where j runs South->North (increasing lat) or North->South */
  uEastMs: Float32Array;
  vNorthMs: Float32Array;
  wUpMs: Float32Array;
  /** Mass-level geopotential height ASL in km: flat [t][k][j][i] */
  zKmASL: Float32Array;
  /** True if j=0 is South (WRF standard south_north increasing latitude); false if j=0 is North */
  jIsSouthToNorth: boolean;
  /** Optional timestamps for UI display */
  startTimestamp: string;
}

/**
 * WRF-ARW 3D/4D Atmospheric Wind Model Engine.
 *
 * Supports two WRF operational modes + legacy 1D comparison mode:
 *  1. 'wrf-physics': Port of NCAR WRF-ARW atmospheric wind modules from Desktop/WRF:
 *     - share/module_model_constants.F (WRF physical constants & Coriolis f = 2*Omega*sin(lat))
 *     - phys/module_sf_sfclay.F (Monin-Obukhov similarity surface layer, Charnock/land z0, psi_m)
 *     - phys/module_bl_ysu.F & module_bl_mrf.F (YSU/MRF PBL depth, cubic K-profile & Ekman turning)
 *     - phys/module_bl_gwdo_gsl.F & dyn_em/module_em.F (Mountain Froude blocking, Beljaars TOFD drag,
 *       and kinematic terrain-following vertical velocity w_oro = u·grad(h) exp(-z_AGL/H))
 *     - dyn_em/module_diffusion_em.F (2D Smagorinsky deformation diagnostic K_h)
 *  2. 'wrf-netcdf': Direct 4D quadrilinear interpolation of loaded WRF-ARW wrfout_d01_*.nc
 *     (NetCDF-3 Classic / 64-bit Offset) or extracted .wrfwind.json wind fields with Arakawa-C
 *     destaggering and COSALPHA/SINALPHA grid-to-earth rotation.
 *  3. 'simple-1d': 1D tropical tropopause jet (sustained stratospheric flow above 15 km)
 *     + tropospheric directional shear capped at the 18 km tropopause.
 */
export class WrfWindModel {
  // d01 Full-GEBCO regional terrain & slope cache (129x129 across WORLD_WIDTH_KM x WORLD_HEIGHT_KM)
  private readonly regElevKm = new Float32Array(REGIONAL_CACHE_RES * REGIONAL_CACHE_RES);
  private readonly regGradX = new Float32Array(REGIONAL_CACHE_RES * REGIONAL_CACHE_RES);
  private readonly regGradZ = new Float32Array(REGIONAL_CACHE_RES * REGIONAL_CACHE_RES);
  private readonly regIsWater = new Uint8Array(REGIONAL_CACHE_RES * REGIONAL_CACHE_RES);

  // d02 High-resolution 120 km mesoscale nest centered on active volcano (ventXKm, ventZKm)
  private readonly nestElevKm = new Float32Array(NEST_CACHE_RES * NEST_CACHE_RES);
  private readonly nestGradX = new Float32Array(NEST_CACHE_RES * NEST_CACHE_RES);
  private readonly nestGradZ = new Float32Array(NEST_CACHE_RES * NEST_CACHE_RES);
  private readonly nestIsWater = new Uint8Array(NEST_CACHE_RES * NEST_CACHE_RES);

  private ventXKm = 183.128;
  private ventZKm = -84.269;
  private coriolisF = 2.0 * WRF_EOMEG * Math.sin((13.257 * Math.PI) / 180.0);
  private peakReliefKm = 2.4;
  private loadedGrid: LoadedWrfWindGrid | null = null;

  // Zero-allocation scratch fields for sampleCacheGrid (hot loop in simulation & ADS)
  private tmpH = 0;
  private tmpGx = 0;
  private tmpGz = 0;
  private tmpW = 0;

  // Cached diagnostics updated from representative vent/flank flow
  private lastDiag: WrfDiagnostics = {
    mode: 'wrf-physics',
    sourceLabel: 'WRF-ARW 3D PBL + Orography',
    pblHeightM: 1200,
    frictionVelMs: 0.45,
    froudeNumber: 0.65,
    coriolisS1: 3.34e-5,
    smagorinskyKhM2S: 1200,
    loadedFileName: null,
    loadedGridSummary: null,
  };

  public getVentWorldXZ(): [number, number] {
    return [this.ventXKm, this.ventZKm];
  }

  /**
   * Rebuilds both the full-GEBCO regional (d01) and 120 km volcano-centered mesoscale (d02)
   * elevation, land/water mask, and slope gradient caches whenever a volcano preset or DEM loads.
   */
  public syncTerrain(terrain: VolcanicTerrain, preset: VolcanoPreset): void {
    this.coriolisF = 2.0 * WRF_EOMEG * Math.sin((preset.lat * Math.PI) / 180.0);

    const getVentXZ = (terrain as unknown as { getVentWorldXZ?: () => [number, number] }).getVentWorldXZ;
    const [vx, vz] =
      typeof getVentXZ === 'function' ? getVentXZ.call(terrain) : [preset.ventXKm, preset.ventZKm];
    this.ventXKm = vx;
    this.ventZKm = vz;

    const waterM = preset.id === 'taal' ? 4 : 0;

    // 1. Build d01 regional full-GEBCO cache (WORLD_WIDTH_KM x WORLD_HEIGHT_KM)
    const regCellXKm = WORLD_WIDTH_KM / (REGIONAL_CACHE_RES - 1);
    const regCellZKm = WORLD_HEIGHT_KM / (REGIONAL_CACHE_RES - 1);
    for (let j = 0; j < REGIONAL_CACHE_RES; j++) {
      const zKm = -HALF_WORLD_Z_KM + j * regCellZKm;
      const row = j * REGIONAL_CACHE_RES;
      for (let i = 0; i < REGIONAL_CACHE_RES; i++) {
        const xKm = -HALF_WORLD_X_KM + i * regCellXKm;
        const elevM = terrain.sampleElevationMeters(xKm, zKm);
        const hKm = Math.max(elevM, 0) / 1000.0;
        this.regElevKm[row + i] = hKm;
        this.regIsWater[row + i] = elevM <= 1.5 ? 1 : 0;
      }
    }
    this.computeGradients(
      this.regElevKm,
      this.regGradX,
      this.regGradZ,
      REGIONAL_CACHE_RES,
      regCellXKm,
      regCellZKm
    );

    // 2. Build d02 high-resolution 120 km volcano nest centered on (ventXKm, ventZKm)
    const nestCellKm = NEST_SIZE_KM / (NEST_CACHE_RES - 1);
    let maxElev = 0;
    let minElev = 10;
    for (let j = 0; j < NEST_CACHE_RES; j++) {
      const zKm = this.ventZKm - NEST_HALF_KM + j * nestCellKm;
      const row = j * NEST_CACHE_RES;
      for (let i = 0; i < NEST_CACHE_RES; i++) {
        const xKm = this.ventXKm - NEST_HALF_KM + i * nestCellKm;
        const elevM = terrain.sampleElevationMeters(xKm, zKm);
        const hKm = Math.max(elevM, waterM) / 1000.0;
        this.nestElevKm[row + i] = hKm;
        this.nestIsWater[row + i] = elevM <= waterM + 1.5 ? 1 : 0;
        if (hKm > maxElev) maxElev = hKm;
        if (hKm < minElev) minElev = hKm;
      }
    }
    this.computeGradients(
      this.nestElevKm,
      this.nestGradX,
      this.nestGradZ,
      NEST_CACHE_RES,
      nestCellKm,
      nestCellKm
    );

    this.peakReliefKm = Math.max(0.25, maxElev - minElev);
  }

  private computeGradients(
    elev: Float32Array,
    gxOut: Float32Array,
    gzOut: Float32Array,
    res: number,
    cellXKm: number,
    cellZKm: number
  ): void {
    for (let j = 0; j < res; j++) {
      const j0 = Math.max(0, j - 1);
      const j1 = Math.min(res - 1, j + 1);
      const dzDenom = Math.max(1e-4, (j1 - j0) * cellZKm);
      const row = j * res;
      for (let i = 0; i < res; i++) {
        const i0 = Math.max(0, i - 1);
        const i1 = Math.min(res - 1, i + 1);
        const dxDenom = Math.max(1e-4, (i1 - i0) * cellXKm);
        gxOut[row + i] = (elev[row + i1] - elev[row + i0]) / dxDenom;
        gzOut[row + i] = (elev[j1 * res + i] - elev[j0 * res + i]) / dzDenom;
      }
    }
  }

  private sampleCacheGrid(
    elev: Float32Array,
    gradX: Float32Array,
    gradZ: Float32Array,
    isWater: Uint8Array,
    res: number,
    uNorm: number,
    vNorm: number
  ): void {
    const maxIdx = res - 1;
    const fx = uNorm <= 0 ? 0 : uNorm >= 1 ? maxIdx : uNorm * maxIdx;
    const fz = vNorm <= 0 ? 0 : vNorm >= 1 ? maxIdx : vNorm * maxIdx;
    const i0 = fx | 0;
    const j0 = fz | 0;
    const i1 = i0 < maxIdx ? i0 + 1 : maxIdx;
    const j1 = j0 < maxIdx ? j0 + 1 : maxIdx;
    const tx = fx - i0;
    const tz = fz - j0;

    const r0 = j0 * res;
    const r1 = j1 * res;
    const idx00 = r0 + i0;
    const idx10 = r0 + i1;
    const idx01 = r1 + i0;
    const idx11 = r1 + i1;
    const w00 = (1 - tx) * (1 - tz);
    const w10 = tx * (1 - tz);
    const w01 = (1 - tx) * tz;
    const w11 = tx * tz;

    this.tmpH = elev[idx00] * w00 + elev[idx10] * w10 + elev[idx01] * w01 + elev[idx11] * w11;
    this.tmpGx = gradX[idx00] * w00 + gradX[idx10] * w10 + gradX[idx01] * w01 + gradX[idx11] * w11;
    this.tmpGz = gradZ[idx00] * w00 + gradZ[idx10] * w10 + gradZ[idx01] * w01 + gradZ[idx11] * w11;
    this.tmpW = isWater[idx00] * w00 + isWater[idx10] * w10 + isWater[idx01] * w01 + isWater[idx11] * w11;
  }

  public setLoadedWrfGrid(grid: LoadedWrfWindGrid | null): void {
    this.loadedGrid = grid;
  }

  public getLoadedWrfGrid(): LoadedWrfWindGrid | null {
    return this.loadedGrid;
  }

  public getDiagnostics(): WrfDiagnostics {
    return this.lastDiag;
  }

  /**
   * Computes diagnostic WRF boundary-layer & orographic flow metrics for HUD telemetry.
   */
  public refreshDiagnostics(
    simMinutes: number,
    params: SimulationParams,
    useNaturalGusts: boolean
  ): WrfDiagnostics {
    const mode = params.wrfWindMode;
    const effectiveMode: WrfWindMode =
      mode === 'wrf-netcdf' && !this.loadedGrid ? 'wrf-physics' : mode;

    // Sample free-atmosphere reference speed at 2.5 km ASL near the volcano
    const zRef = Math.max(2.0, this.peakReliefKm + 0.5);
    const tmp = new THREE.Vector3();
    this.sampleFreeAtmosphereKmMin(zRef, simMinutes, params, tmp, useNaturalGusts);
    const uRefMs = Math.hypot(tmp.x, tmp.z) / 0.06;

    const atmRef = sampleTropicalAtmosphere(zRef);
    const froude = uRefMs / Math.max(0.5, atmRef.bruntVaisalaN * this.peakReliefKm * 1000.0);

    const pbl = this.getPblParams(params.wrfPblStability, false);
    const z0 = 0.55;
    const denom = Math.max(1.5, Math.log(pbl.pblHeightM / z0) - this.wrfPsiM(pbl.pblHeightM / pbl.moninObukhovL));
    const uStar = (WRF_KARMAN * Math.max(0.5, uRefMs)) / denom;

    // Estimate 2D Smagorinsky horizontal eddy diffusivity K_h = (c_s * dx)^2 * |D| (module_diffusion_em.F)
    const dxM = (NEST_SIZE_KM * 1000.0) / (NEST_CACHE_RES - 1);
    const vE = new THREE.Vector3();
    const vW = new THREE.Vector3();
    const vS = new THREE.Vector3();
    const vN = new THREE.Vector3();
    const probeH = Math.max(0.8, this.peakReliefKm * 0.75);
    const stepKm = 2.0;
    this.sampleWindKmPerMin(this.ventXKm + stepKm, this.ventZKm, probeH, simMinutes, params, vE, useNaturalGusts);
    this.sampleWindKmPerMin(this.ventXKm - stepKm, this.ventZKm, probeH, simMinutes, params, vW, useNaturalGusts);
    this.sampleWindKmPerMin(this.ventXKm, this.ventZKm + stepKm, probeH, simMinutes, params, vS, useNaturalGusts);
    this.sampleWindKmPerMin(this.ventXKm, this.ventZKm - stepKm, probeH, simMinutes, params, vN, useNaturalGusts);

    const inv2Dx = 1.0 / (2.0 * stepKm * 1000.0 * 0.06); // converts km/min diff over 2*stepKm -> s^-1
    const dudx = (vE.x - vW.x) * inv2Dx;
    const dvdy = -(vS.z - vN.z) * inv2Dx;
    const dudy = -(vS.x - vN.x) * inv2Dx;
    const dvdx = (vE.z - vW.z) * inv2Dx;
    const defT = dudx - dvdy;
    const defS = dudy + dvdx;
    const deformMag = Math.hypot(defT, defS);
    const smagKh = Math.pow(WRF_SMAG_CS * dxM, 2) * deformMag;

    this.lastDiag = {
      mode: effectiveMode,
      sourceLabel:
        effectiveMode === 'wrf-netcdf' && this.loadedGrid
          ? `WRF NetCDF (${this.loadedGrid.nx}×${this.loadedGrid.ny}×${this.loadedGrid.nz})`
          : effectiveMode === 'wrf-physics'
            ? 'WRF-ARW 3D PBL + Orography'
            : 'Simple 1D Tropical Jet',
      pblHeightM: pbl.pblHeightM,
      frictionVelMs: uStar,
      froudeNumber: Math.min(9.99, froude),
      coriolisS1: this.coriolisF,
      smagorinskyKhM2S: smagKh,
      loadedFileName: this.loadedGrid?.fileName ?? null,
      loadedGridSummary: this.loadedGrid
        ? `${this.loadedGrid.nx}×${this.loadedGrid.ny}×${this.loadedGrid.nz} · ${this.loadedGrid.nt} frames`
        : null,
    };
    return this.lastDiag;
  }

  /**
   * Samples the full 3D atmospheric wind vector (vx East, vy Up, vz South) in km/min
   * at world coordinate (xKm, zKm), true altitude altKmASL, and simulation time simMinutes.
   */
  public sampleWindKmPerMin(
    xKm: number,
    zKm: number,
    altKmASL: number,
    simMinutes: number,
    params: SimulationParams,
    out: THREE.Vector3,
    useNaturalGusts = true
  ): THREE.Vector3 {
    const mode = params.wrfWindMode;

    // Mode 2: Real 4D WRF-ARW NetCDF (wrfout_d01_*) wind field
    if (mode === 'wrf-netcdf' && this.loadedGrid) {
      return this.sampleLoadedWrfGrid(this.loadedGrid, xKm, zKm, altKmASL, simMinutes, out);
    }

    // Mode 3: 1D tropical jet (sustained stratospheric floor) + tropospheric directional shear capped at 18 km
    if (mode === 'simple-1d') {
      return this.sampleFreeAtmosphereKmMin(altKmASL, simMinutes, params, out, useNaturalGusts);
    }

    // Mode 1 (Default): WRF-ARW 3D Atmospheric Wind Physics (Desktop/WRF)
    // Step 1: Free-atmosphere synoptic/geostrophic background wind at altKmASL
    this.sampleFreeAtmosphereKmMin(altKmASL, simMinutes, params, out, useNaturalGusts);
    let vx = out.x;
    let vz = out.z;
    const speedKmMin = Math.hypot(vx, vz);
    if (speedKmMin < 1e-6) {
      return out.set(0, 0, 0);
    }

    // Fast exit for high stratosphere well above max possible topography + PBL/orographic influence
    const maxOroInfluenceKm = Math.max(4.5, this.peakReliefKm * 3.0);
    if (altKmASL > maxOroInfluenceKm + 4.2) {
      return out.set(vx, 0, vz);
    }

    // Step 2: Bilinearly sample dual-nest terrain height, slope, and land/water mask (zero heap alloc)
    // Uses high-res 1.875 km volcano nest (d02) inside 120 km of active vent, smoothly blending
    // into full-GEBCO regional domain (d01) across the outer 12 km nest collar.
    const dxNest = xKm - this.ventXKm;
    const dzNest = zKm - this.ventZKm;
    const maxNestDist = Math.max(Math.abs(dxNest), Math.abs(dzNest));

    let hKm: number;
    let gx: number;
    let gz: number;
    let waterFrac: number;

    if (maxNestDist <= NEST_HALF_KM - NEST_BLEND_KM) {
      this.sampleCacheGrid(
        this.nestElevKm,
        this.nestGradX,
        this.nestGradZ,
        this.nestIsWater,
        NEST_CACHE_RES,
        (dxNest + NEST_HALF_KM) / NEST_SIZE_KM,
        (dzNest + NEST_HALF_KM) / NEST_SIZE_KM
      );
      hKm = this.tmpH;
      gx = this.tmpGx;
      gz = this.tmpGz;
      waterFrac = this.tmpW;
    } else if (maxNestDist >= NEST_HALF_KM) {
      this.sampleCacheGrid(
        this.regElevKm,
        this.regGradX,
        this.regGradZ,
        this.regIsWater,
        REGIONAL_CACHE_RES,
        (xKm + HALF_WORLD_X_KM) / WORLD_WIDTH_KM,
        (zKm + HALF_WORLD_Z_KM) / WORLD_HEIGHT_KM
      );
      hKm = this.tmpH;
      gx = this.tmpGx;
      gz = this.tmpGz;
      waterFrac = this.tmpW;
    } else {
      const blendT = (maxNestDist - (NEST_HALF_KM - NEST_BLEND_KM)) / NEST_BLEND_KM;
      this.sampleCacheGrid(
        this.nestElevKm,
        this.nestGradX,
        this.nestGradZ,
        this.nestIsWater,
        NEST_CACHE_RES,
        (dxNest + NEST_HALF_KM) / NEST_SIZE_KM,
        (dzNest + NEST_HALF_KM) / NEST_SIZE_KM
      );
      const nh = this.tmpH;
      const ngx = this.tmpGx;
      const ngz = this.tmpGz;
      const nw = this.tmpW;
      this.sampleCacheGrid(
        this.regElevKm,
        this.regGradX,
        this.regGradZ,
        this.regIsWater,
        REGIONAL_CACHE_RES,
        (xKm + HALF_WORLD_X_KM) / WORLD_WIDTH_KM,
        (zKm + HALF_WORLD_Z_KM) / WORLD_HEIGHT_KM
      );
      hKm = nh + (this.tmpH - nh) * blendT;
      gx = ngx + (this.tmpGx - ngx) * blendT;
      gz = ngz + (this.tmpGz - ngz) * blendT;
      waterFrac = nw + (this.tmpW - nw) * blendT;
    }

    const zAglKm = Math.max(0.01, altKmASL - hKm);
    const zAglM = zAglKm * 1000.0;

    if (zAglKm > maxOroInfluenceKm) {
      return out.set(vx, 0, vz);
    }

    // Step 3: WRF Surface Layer (module_sf_sfclay.F) + YSU/MRF PBL (module_bl_ysu.F)
    const isOverWater = waterFrac > 0.5;
    const pbl = this.getPblParams(params.wrfPblStability, isOverWater);
    if (zAglM < pbl.pblHeightM) {
      // Aerodynamic roughness z0 (m) from WRF LANDUSE.TBL / Charnock over water
      const z0 = isOverWater
        ? 0.0012
        : hKm < 0.35
          ? 0.35
          : hKm < 1.3
            ? 0.85
            : 0.45;
      const zClamped = Math.max(z0 * 2.5, zAglM);
      const etaPbl = THREE.MathUtils.clamp(zAglM / pbl.pblHeightM, 0, 1);

      // Monin-Obukhov similarity wind speed profile matching u_g smoothly at z_AGL = h_PBL
      const psiTop = this.wrfPsiM(pbl.pblHeightM / pbl.moninObukhovL);
      const psiLoc = this.wrfPsiM(zClamped / pbl.moninObukhovL);
      const logTop = Math.max(1.5, Math.log(pbl.pblHeightM / z0) - psiTop);
      const logLoc = Math.max(0.35, Math.log(zClamped / z0) - psiLoc);
      const pblSpeedFactor = THREE.MathUtils.clamp(logLoc / logTop, 0.22, 1.0);

      // Northern Hemisphere Coriolis-Ekman cross-isobaric backing (counterclockwise near surface)
      // Scaled by local latitude across the full GEBCO 0°N–25°N range relative to 15°N baseline
      const localLatDeg = THREE.MathUtils.clamp(GEBCO_CENTER_LAT - zKm / KM_PER_DEG_LAT, 0.5, 45.0);
      const coriolisScale = THREE.MathUtils.clamp(Math.sin((localLatDeg * Math.PI) / 180.0) / 0.2588, 0.15, 1.35);
      const ekmanTurnRad =
        THREE.MathUtils.degToRad(pbl.maxEkmanDeg * coriolisScale) * (1.0 - etaPbl) * (1.0 - etaPbl);
      const cs = Math.cos(ekmanTurnRad);
      const sn = Math.sin(ekmanTurnRad);

      // Rotate (vx, vz) counterclockwise when viewed from above (North = -Z, East = +X):
      // Azimuth decreases by ekmanTurnRad > 0: sin(az - d) = vx*cos + vz*sin, -cos(az - d) = -vx*sin + vz*cos
      const rvx = vx * cs + vz * sn;
      const rvz = -vx * sn + vz * cs;
      vx = rvx * pblSpeedFactor;
      vz = rvz * pblSpeedFactor;
    }

    // Step 4: WRF-ARW Orographic Blocking, Beljaars TOFD Drag & Kinematic Vertical Velocity
    // (phys/module_bl_gwdo_gsl.F & dyn_em/module_em.F)
    const slopeSq = gx * gx + gz * gz;
    let vy = 0;
    if (slopeSq > 1e-5) {
      const slopeMag = Math.sqrt(slopeSq);
      const speedMs = Math.hypot(vx, vz) / 0.06;
      const atm = sampleTropicalAtmosphere(altKmASL);
      const hReliefM = Math.max(250.0, this.peakReliefKm * 1000.0);
      const froude = speedMs / Math.max(0.5, atm.bruntVaisalaN * hReliefM);

      // Beljaars et al. (2004) Turbulent Orographic Form Drag (Hefold = 1.5 km from module_bl_gwdo_gsl.F)
      const rTofd = zAglKm / WRF_TOFD_HEFOLD_KM;
      const tofdDecay = Math.exp(-(rTofd * Math.sqrt(rTofd)));
      const tofdFactor = 1.0 - THREE.MathUtils.clamp(slopeMag * 1.15, 0, 0.28) * tofdDecay;
      vx *= tofdFactor;
      vz *= tofdFactor;

      // Mountain flow splitting / low-level blocking when Fr < 1.2
      const invSlope = 1.0 / slopeMag;
      const nx = gx * invSlope;
      const nz = gz * invSlope;
      const uDotN = vx * nx + vz * nz; // > 0 = upslope (windward), < 0 = downslope (leeward)

      const blockDecay = Math.exp(-zAglKm / Math.max(0.5, 0.75 * this.peakReliefKm));
      const froudeBlock = THREE.MathUtils.clamp((1.25 - froude) / 1.25, 0, 0.72);
      const slopeWeight = Math.min(1.0, slopeMag / 0.14);
      const betaBlock = froudeBlock * blockDecay * slopeWeight;

      if (uDotN > 0 && betaBlock > 1e-3) {
        // Subcritical windward air deflects tangentially around the volcanic edifice
        const tangBoost = 1.0 + 0.18 * betaBlock;
        const uTanX = vx - uDotN * nx;
        const uTanZ = vz - uDotN * nz;
        vx = uTanX * tangBoost + uDotN * (1.0 - betaBlock) * nx;
        vz = uTanZ * tangBoost + uDotN * (1.0 - betaBlock) * nz;
      } else if (uDotN < 0 && betaBlock > 1e-3) {
        // Leeward wake shelter behind steep volcanic slopes
        const leeShelter = 1.0 - 0.24 * betaBlock;
        vx *= leeShelter;
        vz *= leeShelter;
      }

      // Exact WRF-ARW kinematic terrain-following vertical velocity:
      // w_sfc = u_x * dh/dx + u_z * dh/dz, decaying exponentially with z_AGL / H_dec
      const wDecay = Math.exp(-zAglKm / Math.max(1.2, 1.35 * this.peakReliefKm));
      const wKmMin = (vx * gx + vz * gz) * wDecay;
      // Clamp vertical orographic velocity to physical mesoscale range [-4.5, +4.5] m/s (+/- 0.27 km/min)
      vy = THREE.MathUtils.clamp(wKmMin, -0.27, 0.27);
    }

    return out.set(vx, vy, vz);
  }

  /**
   * Monin-Obukhov momentum stability correction psi_m(z/L) from WRF phys/module_sf_sfclay.F
   * (Paulson 1970 for unstable Regime 4; Blackadar/Holtslag-DeBruin for stable Regimes 1-2).
   */
  private wrfPsiM(zol: number): number {
    if (Math.abs(zol) < 1e-4) return 0;
    if (zol > 0) {
      // Stable surface layer (module_sf_sfclay.F Regimes 1-2)
      return -Math.min(10.0, 5.0 * zol);
    }
    // Unstable convective surface layer (Paulson 1970 / module_sf_sfclay.F Regime 4)
    const zClamped = Math.max(-5.0, zol);
    const x = Math.pow(1.0 - 16.0 * zClamped, 0.25);
    return (
      2.0 * Math.log(0.5 * (1.0 + x)) +
      Math.log(0.5 * (1.0 + x * x)) -
      2.0 * Math.atan(x) +
      Math.PI * 0.5
    );
  }

  /**
   * Returns the WRF YSU/MRF planetary boundary layer height h_PBL (m AGL)
   * for the active stability regime and surface type (land vs sea).
   * Shared with AdsDepositionSolver so FALL3D wet scavenging and surface-layer
   * turbulent dry deposition use the exact same local ABL depth.
   */
  public getPblHeightM(stability: WrfPblStability, isWater: boolean): number {
    return this.getPblParams(stability, isWater).pblHeightM;
  }

  /**
   * Computes WRF surface-layer friction velocity u* (m/s) consistent with
   * phys/module_sf_sfclay.F (Monin-Obukhov similarity with Paulson/Blackadar psi_m).
   */
  public computeSurfaceFrictionVelMs(
    windSpeedMs: number,
    zRefM: number,
    z0M: number,
    stability: WrfPblStability,
    isWater: boolean
  ): number {
    const pbl = this.getPblParams(stability, isWater);
    const zClamped = Math.max(z0M * 2.5, zRefM);
    const denom = Math.max(
      1.5,
      Math.log(zClamped / z0M) - this.wrfPsiM(zClamped / pbl.moninObukhovL)
    );
    return Math.max(0.03, (WRF_KARMAN * Math.max(0.4, windSpeedMs)) / denom);
  }

  /**
   * Computes WRF surface-layer aerodynamic resistance R_a (s/m) at height zRefM (m AGL)
   * using Monin-Obukhov similarity (consistent with module_sf_sfclay.F & Zhang et al. 2001).
   */
  public computeAerodynamicResistanceSm(
    uStarMs: number,
    zRefM: number,
    z0M: number,
    stability: WrfPblStability,
    isWater: boolean
  ): number {
    const pbl = this.getPblParams(stability, isWater);
    const zClamped = Math.max(z0M * 2.5, zRefM);
    const zol = zClamped / pbl.moninObukhovL;
    let psiH = 0;
    if (zol > 1e-4) {
      psiH = -Math.min(10.0, 5.0 * zol);
    } else if (zol < -1e-4) {
      const x = Math.pow(1.0 - 16.0 * Math.max(-5.0, zol), 0.25);
      psiH = 2.0 * Math.log(0.5 * (1.0 + x * x));
    }
    const denom = Math.max(1.5, Math.log(zClamped / z0M) - psiH);
    return denom / (WRF_KARMAN * Math.max(0.03, uStarMs));
  }

  private getPblParams(
    stability: WrfPblStability,
    isWater: boolean
  ): PblRegimeParams {
    if (stability === 'unstable') {
      return isWater ? PBL_UNSTABLE_WATER : PBL_UNSTABLE_LAND;
    }
    if (stability === 'stable') {
      return isWater ? PBL_STABLE_WATER : PBL_STABLE_LAND;
    }
    // neutral
    return isWater ? PBL_NEUTRAL_WATER : PBL_NEUTRAL_LAND;
  }

  /**
   * Free-atmosphere synoptic/geostrophic tropical jet wind profile (km/min).
   * - Speed profile (C^1-continuous at the 15 km tropical tropopause jet peak):
   *   - Troposphere (z <= 15 km): 0.23 + 0.77 * exp(-((z - 15) / 8.5)^2)
   *   - Stratosphere (z > 15 km): 0.70 + 0.30 * exp(-((z - 15) / 7.5)^2),
   *     sustaining a realistic ~70% stratospheric wind floor across 25-38 km ASL.
   * - Directional shear: linear across the troposphere (0-18 km) and capped at 1.0
   *   above 18 km ASL so windDirectionDeg + windShearDeg is the exact stratospheric
   *   azimuth for all z >= 18 km.
   */
  private sampleFreeAtmosphereKmMin(
    altitudeKmASL: number,
    simMinutes: number,
    params: SimulationParams,
    out: THREE.Vector3,
    useNaturalGusts: boolean
  ): THREE.Vector3 {
    const z = altitudeKmASL > 0 ? altitudeKmASL : 0;
    let jetFactor: number;
    if (z <= 15.0) {
      const dzJet = (z - 15.0) * 0.11764705882352941; // / 8.5
      jetFactor = 0.23 + 0.77 * Math.exp(-(dzJet * dzJet));
    } else {
      const dzStrat = (z - 15.0) * 0.13333333333333333; // / 7.5
      jetFactor = 0.7 + 0.3 * Math.exp(-(dzStrat * dzStrat));
    }
    const gustMod = useNaturalGusts
      ? 1.0 + 0.1 * Math.sin(simMinutes * 0.065 + z * 0.25)
      : 1.0;
    const speedKmPerMin = params.windSpeedMs * jetFactor * gustMod * 0.06;

    const altRatio = z >= 18.0 ? 1.0 : z / 18.0;
    const temporalShiftDeg = useNaturalGusts ? 8.0 * Math.sin(simMinutes * 0.035) : 0.0;
    const azimuthRad =
      (params.windDirectionDeg + params.windShearDeg * altRatio + temporalShiftDeg) *
      0.017453292519943295;

    return out.set(
      Math.sin(azimuthRad) * speedKmPerMin,
      0,
      -Math.cos(azimuthRad) * speedKmPerMin
    );
  }

  /**
   * 4D quadrilinear interpolation of a loaded WRF-ARW wrfout wind cube (x, z, altKmASL, simMinutes).
   */
  private sampleLoadedWrfGrid(
    grid: LoadedWrfWindGrid,
    xKm: number,
    zKm: number,
    altKmASL: number,
    simMinutes: number,
    out: THREE.Vector3
  ): THREE.Vector3 {
    // 1. Temporal bracket [t0, t1]
    let t0 = 0;
    let t1 = 0;
    let ft = 0;
    if (grid.nt > 1) {
      const times = grid.timeOffsetsMin;
      if (simMinutes <= times[0]) {
        t0 = 0;
        t1 = 0;
        ft = 0;
      } else if (simMinutes >= times[grid.nt - 1]) {
        t0 = grid.nt - 1;
        t1 = grid.nt - 1;
        ft = 0;
      } else {
        for (let m = 0; m < grid.nt - 1; m++) {
          if (simMinutes >= times[m] && simMinutes <= times[m + 1]) {
            t0 = m;
            t1 = m + 1;
            const dt = Math.max(1e-6, times[t1] - times[t0]);
            ft = (simMinutes - times[t0]) / dt;
            break;
          }
        }
      }
    }

    // 2. Horizontal bracket (i, j)
    const uNorm = THREE.MathUtils.clamp(
      (xKm - grid.xMinKm) / Math.max(1e-5, grid.xMaxKm - grid.xMinKm),
      0,
      1
    );
    const vNormRaw = THREE.MathUtils.clamp(
      (zKm - grid.zMinKm) / Math.max(1e-5, grid.zMaxKm - grid.zMinKm),
      0,
      1
    );
    // If j runs South->North (increasing lat), zKm = zMaxKm (South) maps to j = 0, zKm = zMinKm (North) maps to j = ny-1
    const vNorm = grid.jIsSouthToNorth ? 1.0 - vNormRaw : vNormRaw;

    const fx = uNorm * (grid.nx - 1);
    const fy = vNorm * (grid.ny - 1);
    const i0 = Math.floor(fx);
    const j0 = Math.floor(fy);
    const i1 = Math.min(grid.nx - 1, i0 + 1);
    const j1 = Math.min(grid.ny - 1, j0 + 1);
    const tx = fx - i0;
    const ty = fy - j0;

    const sampleAtTime = (tIdx: number): [number, number, number] => {
      const planeStride = grid.nx * grid.ny;
      const timeStride = grid.nz * planeStride;
      const tOff = tIdx * timeStride;

      // Sample vertical column at each of the 4 horizontal corners using true geopotential height zKmASL
      const sampleCorner = (ci: number, cj: number): [number, number, number] => {
        const ij = cj * grid.nx + ci;
        let k0 = 0;
        let k1 = 0;
        let fk = 0;
        const zBot = grid.zKmASL[tOff + ij];
        const zTop = grid.zKmASL[tOff + (grid.nz - 1) * planeStride + ij];
        if (altKmASL <= zBot) {
          k0 = 0;
          k1 = 0;
          fk = 0;
        } else if (altKmASL >= zTop) {
          k0 = grid.nz - 1;
          k1 = grid.nz - 1;
          fk = 0;
        } else {
          // Binary search vertical geopotential height levels
          let lo = 0;
          let hi = grid.nz - 1;
          while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (grid.zKmASL[tOff + mid * planeStride + ij] <= altKmASL) lo = mid;
            else hi = mid;
          }
          k0 = lo;
          k1 = hi;
          const za = grid.zKmASL[tOff + k0 * planeStride + ij];
          const zb = grid.zKmASL[tOff + k1 * planeStride + ij];
          fk = (altKmASL - za) / Math.max(1e-5, zb - za);
        }

        const idxA = tOff + k0 * planeStride + ij;
        const idxB = tOff + k1 * planeStride + ij;
        const u = grid.uEastMs[idxA] + (grid.uEastMs[idxB] - grid.uEastMs[idxA]) * fk;
        const v = grid.vNorthMs[idxA] + (grid.vNorthMs[idxB] - grid.vNorthMs[idxA]) * fk;
        const w = grid.wUpMs[idxA] + (grid.wUpMs[idxB] - grid.wUpMs[idxA]) * fk;
        return [u, v, w];
      };

      const c00 = sampleCorner(i0, j0);
      const c10 = sampleCorner(i1, j0);
      const c01 = sampleCorner(i0, j1);
      const c11 = sampleCorner(i1, j1);

      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;

      return [
        c00[0] * w00 + c10[0] * w10 + c01[0] * w01 + c11[0] * w11,
        c00[1] * w00 + c10[1] * w10 + c01[1] * w01 + c11[1] * w11,
        c00[2] * w00 + c10[2] * w10 + c01[2] * w01 + c11[2] * w11,
      ];
    };

    const a = sampleAtTime(t0);
    let uEast = a[0];
    let vNorth = a[1];
    let wUp = a[2];
    if (t1 !== t0 && ft > 1e-5) {
      const b = sampleAtTime(t1);
      uEast += (b[0] - a[0]) * ft;
      vNorth += (b[1] - a[1]) * ft;
      wUp += (b[2] - a[2]) * ft;
    }

    // Convert earth-relative (u_east, v_north, w_up) m/s -> Tephra4D world (+X East, +Y Up, +Z South) km/min
    return out.set(uEast * 0.06, wUp * 0.06, -vNorth * 0.06);
  }
}

// ============================================================================
// Direct Browser WRF-ARW NetCDF-3 (wrfout_d01_*) & Extracted .wrfwind.json Parser
// ============================================================================

interface NcVarHeader {
  name: string;
  dimIds: number[];
  ncType: number;
  vsize: number;
  begin: number;
  isRecord: boolean;
}

const NC_BYTE = 1;
const NC_CHAR = 2;
const NC_SHORT = 3;
const NC_INT = 4;
const NC_FLOAT = 5;
const NC_DOUBLE = 6;

function ncTypeSize(ncType: number): number {
  switch (ncType) {
    case NC_BYTE:
    case NC_CHAR:
      return 1;
    case NC_SHORT:
      return 2;
    case NC_INT:
    case NC_FLOAT:
      return 4;
    case NC_DOUBLE:
      return 8;
    default:
      return 1;
  }
}

function parseWrfTimestampMs(str: string): number | null {
  const cleaned = str.trim().replace('_', 'T');
  if (!cleaned) return null;
  const ms = Date.parse(cleaned.endsWith('Z') ? cleaned : `${cleaned}Z`);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Pure TypeScript parser for NCAR WRF-ARW NetCDF-3 Classic (CDF-1) and 64-bit Offset (CDF-2)
 * wrfout_d01_*.nc files. Automatically destaggers Arakawa-C U/V/W, computes geopotential height
 * Z = (PH + PHB) / 9.81, and rotates grid-relative (U, V) to earth-relative winds via COSALPHA/SINALPHA.
 */
export function parseWrfNetCdf3Buffer(
  buffer: ArrayBuffer,
  fileName: string,
  preset: VolcanoPreset
): LoadedWrfWindGrid {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  if (buffer.byteLength < 16) {
    throw new Error('File is too small to be a valid WRF NetCDF file.');
  }

  // Detect HDF5 / NetCDF-4 magic header (\x89HDF) and provide clear extraction instructions
  if (bytes[0] === 0x89 && bytes[1] === 0x48 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    throw new Error(
      'This wrfout file uses NetCDF-4/HDF5 compression. Convert it to a browser-ready .wrfwind.json file with: python scripts/extract_wrf_wind.py <wrfout_file>'
    );
  }

  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2]);
  const version = bytes[3];
  if (magic !== 'CDF' || (version !== 1 && version !== 2)) {
    throw new Error('Unsupported file header. Expected WRF NetCDF-3 (CDF1/CDF2) or .wrfwind.json.');
  }
  const is64BitOffset = version === 2;

  let offset = 4;
  const readU32 = (): number => {
    const v = view.getUint32(offset, false);
    offset += 4;
    return v;
  };
  const readOffset = (): number => {
    if (!is64BitOffset) return readU32();
    const hi = view.getUint32(offset, false);
    const lo = view.getUint32(offset + 4, false);
    offset += 8;
    return hi * 4294967296 + lo;
  };
  const pad4 = (n: number): number => (n + 3) & ~3;
  const readNcString = (): string => {
    const len = readU32();
    let s = '';
    for (let i = 0; i < len; i++) {
      const ch = bytes[offset + i];
      if (ch !== 0) s += String.fromCharCode(ch);
    }
    offset += pad4(len);
    return s;
  };
  const skipAttList = (): void => {
    const tag = readU32();
    const count = readU32();
    if (tag === 0) return; // ABSENT
    for (let a = 0; a < count; a++) {
      readNcString(); // name
      const ncType = readU32();
      const nelems = readU32();
      offset += pad4(nelems * ncTypeSize(ncType));
    }
  };

  const numRecs = readU32();

  // 1. Dimension list
  const dimTag = readU32();
  const dimCount = readU32();
  const dims: Array<{ name: string; length: number; isUnlimited: boolean }> = [];
  if (dimTag !== 0) {
    for (let d = 0; d < dimCount; d++) {
      const name = readNcString();
      const len = readU32();
      dims.push({ name, length: len === 0 ? numRecs : len, isUnlimited: len === 0 });
    }
  }

  // 2. Global attributes (skip)
  skipAttList();

  // 3. Variable list
  const varTag = readU32();
  const varCount = readU32();
  const vars = new Map<string, NcVarHeader>();
  let recordSize = 0;

  if (varTag !== 0) {
    for (let v = 0; v < varCount; v++) {
      const name = readNcString();
      const ndims = readU32();
      const dimIds: number[] = [];
      for (let d = 0; d < ndims; d++) dimIds.push(readU32());
      skipAttList();
      const ncType = readU32();
      const vsize = readU32();
      const begin = readOffset();
      const isRecord = dimIds.length > 0 && dims[dimIds[0]]?.isUnlimited === true;
      if (isRecord) recordSize += vsize;
      vars.set(name, { name, dimIds, ncType, vsize, begin, isRecord });
    }
  }

  const readFloatVar = (name: string): Float32Array | null => {
    const hdr = vars.get(name);
    if (!hdr) return null;
    const shape = hdr.dimIds.map((id) => dims[id].length);
    const totalElems = shape.reduce((a, b) => a * b, 1);
    const out = new Float32Array(totalElems);
    const elemSize = ncTypeSize(hdr.ncType);

    if (!hdr.isRecord) {
      let pos = hdr.begin;
      for (let i = 0; i < totalElems; i++) {
        out[i] =
          hdr.ncType === NC_DOUBLE
            ? view.getFloat64(pos, false)
            : hdr.ncType === NC_FLOAT
              ? view.getFloat32(pos, false)
              : hdr.ncType === NC_INT
                ? view.getInt32(pos, false)
                : view.getInt16(pos, false);
        pos += elemSize;
      }
    } else {
      const recCount = shape[0];
      const elemsPerRec = totalElems / Math.max(1, recCount);
      for (let r = 0; r < recCount; r++) {
        let pos = hdr.begin + r * recordSize;
        const dstBase = r * elemsPerRec;
        for (let i = 0; i < elemsPerRec; i++) {
          out[dstBase + i] =
            hdr.ncType === NC_DOUBLE
              ? view.getFloat64(pos, false)
              : hdr.ncType === NC_FLOAT
                ? view.getFloat32(pos, false)
                : hdr.ncType === NC_INT
                  ? view.getInt32(pos, false)
                  : view.getInt16(pos, false);
          pos += elemSize;
        }
      }
    }
    return out;
  };

  const readTimesStrings = (): string[] => {
    const hdr = vars.get('Times');
    if (!hdr || hdr.dimIds.length !== 2) return [];
    const nt = dims[hdr.dimIds[0]].length;
    const strLen = dims[hdr.dimIds[1]].length;
    const res: string[] = [];
    for (let r = 0; r < nt; r++) {
      const pos = hdr.isRecord ? hdr.begin + r * recordSize : hdr.begin + r * strLen;
      let s = '';
      for (let c = 0; c < strLen; c++) {
        const ch = bytes[pos + c];
        if (ch !== 0) s += String.fromCharCode(ch);
      }
      res.push(s.trim());
    }
    return res;
  };

  const uHdr = vars.get('U');
  const vHdr = vars.get('V');
  if (!uHdr || !vHdr) {
    throw new Error('NetCDF file does not contain WRF horizontal wind variables U and V.');
  }

  const nt = dims[uHdr.dimIds[0]].length;
  const nz = dims[uHdr.dimIds[1]].length;
  const ny = dims[uHdr.dimIds[2]].length;
  const nxStag = dims[uHdr.dimIds[3]].length;
  const nx = nxStag - 1;
  const nyStag = dims[vHdr.dimIds[2]].length;

  if (nx < 2 || ny < 2 || nz < 2 || nt < 1 || nyStag !== ny + 1) {
    throw new Error(
      `Invalid WRF Arakawa-C dimensions: nt=${nt}, nz=${nz}, ny=${ny}, nx=${nx}, ny_stag=${nyStag}.`
    );
  }

  const uStag = readFloatVar('U')!;
  const vStag = readFloatVar('V')!;
  const wStag = readFloatVar('W');
  const ph = readFloatVar('PH');
  const phb = readFloatVar('PHB');
  const cosAlpha = readFloatVar('COSALPHA');
  const sinAlpha = readFloatVar('SINALPHA');
  const xlat = readFloatVar('XLAT');
  const xlong = readFloatVar('XLONG');
  const xtime = readFloatVar('XTIME');
  const timeStrings = readTimesStrings();

  // Compute time offsets in minutes
  const timeOffsetsMin = new Float32Array(nt);
  if (xtime && xtime.length >= nt) {
    const t0 = xtime[0];
    for (let t = 0; t < nt; t++) timeOffsetsMin[t] = xtime[t] - t0;
  } else if (timeStrings.length >= nt) {
    const ms0 = parseWrfTimestampMs(timeStrings[0]);
    for (let t = 0; t < nt; t++) {
      const msi = parseWrfTimestampMs(timeStrings[t]);
      timeOffsetsMin[t] = ms0 !== null && msi !== null ? (msi - ms0) / 60000.0 : t * 60.0;
    }
  } else {
    for (let t = 0; t < nt; t++) timeOffsetsMin[t] = t * 60.0;
  }

  // Determine spatial bounds in full-GEBCO Tephra4D world coordinates (centered at GEBCO_CENTER_LAT/LON)
  let xMinKm = preset.ventXKm - NEST_HALF_KM;
  let xMaxKm = preset.ventXKm + NEST_HALF_KM;
  let zMinKm = preset.ventZKm - NEST_HALF_KM;
  let zMaxKm = preset.ventZKm + NEST_HALF_KM;
  let jIsSouthToNorth = true;

  if (xlat && xlong && xlat.length >= nx * ny && xlong.length >= nx * ny) {
    const lat00 = xlat[0];
    const latTop = xlat[(ny - 1) * nx];
    jIsSouthToNorth = latTop >= lat00;

    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLon = Infinity;
    let maxLon = -Infinity;
    for (let idx = 0; idx < nx * ny; idx++) {
      if (xlat[idx] < minLat) minLat = xlat[idx];
      if (xlat[idx] > maxLat) maxLat = xlat[idx];
      if (xlong[idx] < minLon) minLon = xlong[idx];
      if (xlong[idx] > maxLon) maxLon = xlong[idx];
    }
    const [wMinX, wMinZ] = geoToWorldKm(maxLat, minLon);
    const [wMaxX, wMaxZ] = geoToWorldKm(minLat, maxLon);
    xMinKm = wMinX;
    xMaxKm = wMaxX;
    // North = -Z => maxLat maps to zMinKm (most negative Z), minLat maps to zMaxKm
    zMinKm = wMinZ;
    zMaxKm = wMaxZ;
  }

  const totalMass = nt * nz * ny * nx;
  const uEastMs = new Float32Array(totalMass);
  const vNorthMs = new Float32Array(totalMass);
  const wUpMs = new Float32Array(totalMass);
  const zKmASL = new Float32Array(totalMass);

  const planeMass = nx * ny;
  const planeU = nxStag * ny;
  const planeV = nx * nyStag;
  const hasGeoPot = ph !== null && phb !== null;
  const hasRot = cosAlpha !== null && sinAlpha !== null;

  // Destagger U, V, W and PH+PHB onto mass points, rotating grid-relative -> earth-relative
  for (let t = 0; t < nt; t++) {
    const tMassBase = t * nz * planeMass;
    const tUBase = t * nz * planeU;
    const tVBase = t * nz * planeV;
    const tWBase = t * (nz + 1) * planeMass;
    const t2dBase = t * planeMass;

    for (let k = 0; k < nz; k++) {
      const kMassBase = tMassBase + k * planeMass;
      const kUBase = tUBase + k * planeU;
      const kVBase = tVBase + k * planeV;
      const kW0 = tWBase + k * planeMass;
      const kW1 = tWBase + (k + 1) * planeMass;

      for (let j = 0; j < ny; j++) {
        const jMass = kMassBase + j * nx;
        const jU = kUBase + j * nxStag;
        const jV0 = kVBase + j * nx;
        const jV1 = kVBase + (j + 1) * nx;
        const j2d = t2dBase + j * nx;

        for (let i = 0; i < nx; i++) {
          const dst = jMass + i;
          // Arakawa-C horizontal destaggering
          const uGrid = 0.5 * (uStag[jU + i] + uStag[jU + i + 1]);
          const vGrid = 0.5 * (vStag[jV0 + i] + vStag[jV1 + i]);

          // Grid-to-earth rotation (Desktop/WRF/phys/module_bl_gwdo_gsl.F lines 179-180)
          const ca = hasRot ? cosAlpha![j2d + i] : 1.0;
          const sa = hasRot ? sinAlpha![j2d + i] : 0.0;
          uEastMs[dst] = uGrid * ca - vGrid * sa;
          vNorthMs[dst] = uGrid * sa + vGrid * ca;

          // Vertical destaggering for W and geopotential height Z = (PH + PHB) / g
          const ij = j * nx + i;
          wUpMs[dst] = wStag ? 0.5 * (wStag[kW0 + ij] + wStag[kW1 + ij]) : 0.0;
          if (hasGeoPot) {
            const z0 = (ph![kW0 + ij] + phb![kW0 + ij]) / WRF_G;
            const z1 = (ph![kW1 + ij] + phb![kW1 + ij]) / WRF_G;
            zKmASL[dst] = (0.5 * (z0 + z1)) / 1000.0;
          } else {
            // Fallback stretched eta-like vertical heights (0.1..28 km)
            const frac = (k + 0.5) / nz;
            zKmASL[dst] = 0.1 + 28.0 * Math.pow(frac, 1.35);
          }
        }
      }
    }
  }

  return {
    fileName,
    format: 'WRF NetCDF-3 (wrfout)',
    nx,
    ny,
    nz,
    nt,
    timeOffsetsMin,
    xMinKm,
    xMaxKm,
    zMinKm,
    zMaxKm,
    uEastMs,
    vNorthMs,
    wUpMs,
    zKmASL,
    jIsSouthToNorth,
    startTimestamp: timeStrings[0] ?? 'WRF T+0',
  };
}

/**
 * Parses an extracted .wrfwind.json wind cube created by scripts/extract_wrf_wind.py.
 */
export function parseWrfExtractedJson(
  text: string,
  fileName: string,
  preset: VolcanoPreset
): LoadedWrfWindGrid {
  const raw = JSON.parse(text) as Record<string, unknown>;
  const nx = Number(raw.nx);
  const ny = Number(raw.ny);
  const nz = Number(raw.nz);
  const nt = Number(raw.nt);
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz) || !Number.isFinite(nt)) {
    throw new Error('Invalid .wrfwind.json: missing nx, ny, nz, or nt dimensions.');
  }

  const uArr = raw.uEastMs as number[];
  const vArr = raw.vNorthMs as number[];
  const wArr = raw.wUpMs as number[] | undefined;
  const zArr = raw.zKmASL as number[];
  const tArr = raw.timeOffsetsMin as number[];
  const expected = nt * nz * ny * nx;

  if (!Array.isArray(uArr) || !Array.isArray(vArr) || !Array.isArray(zArr) || uArr.length !== expected) {
    throw new Error(`Invalid .wrfwind.json: expected ${expected} wind values.`);
  }

  let xMinKm = Number(raw.xMinKm ?? preset.ventXKm - NEST_HALF_KM);
  let xMaxKm = Number(raw.xMaxKm ?? preset.ventXKm + NEST_HALF_KM);
  let zMinKm = Number(raw.zMinKm ?? preset.ventZKm - NEST_HALF_KM);
  let zMaxKm = Number(raw.zMaxKm ?? preset.ventZKm + NEST_HALF_KM);

  if (
    raw.minLat !== undefined &&
    raw.maxLat !== undefined &&
    raw.minLon !== undefined &&
    raw.maxLon !== undefined
  ) {
    const [wMinX, wMinZ] = geoToWorldKm(Number(raw.maxLat), Number(raw.minLon));
    const [wMaxX, wMaxZ] = geoToWorldKm(Number(raw.minLat), Number(raw.maxLon));
    xMinKm = wMinX;
    xMaxKm = wMaxX;
    zMinKm = wMinZ;
    zMaxKm = wMaxZ;
  } else if (
    raw.xMinKm !== undefined &&
    raw.xMaxKm !== undefined &&
    Math.abs(Number(raw.xMaxKm) - Number(raw.xMinKm)) <= 240 &&
    Math.abs(Number(raw.xMinKm) + Number(raw.xMaxKm)) < 1e-3 &&
    (Math.abs(preset.ventXKm) > 1 || Math.abs(preset.ventZKm) > 1)
  ) {
    // Legacy volcano-centered .wrfwind.json without lat/lon bounds -> shift to active volcano world position
    xMinKm += preset.ventXKm;
    xMaxKm += preset.ventXKm;
    zMinKm += preset.ventZKm;
    zMaxKm += preset.ventZKm;
  }

  return {
    fileName,
    format: 'WRF Extracted JSON (.wrfwind)',
    nx,
    ny,
    nz,
    nt,
    timeOffsetsMin: Float32Array.from(tArr ?? Array.from({ length: nt }, (_, i) => i * 60)),
    xMinKm,
    xMaxKm,
    zMinKm,
    zMaxKm,
    uEastMs: Float32Array.from(uArr),
    vNorthMs: Float32Array.from(vArr),
    wUpMs: wArr ? Float32Array.from(wArr) : new Float32Array(expected),
    zKmASL: Float32Array.from(zArr),
    jIsSouthToNorth: raw.jIsSouthToNorth !== false,
    startTimestamp: String(raw.startTimestamp ?? 'WRF T+0'),
  };
}

/**
 * Loads either a raw WRF NetCDF-3 file (wrfout_d01_*) or an extracted .wrfwind.json file.
 */
export async function parseWrfWindFile(
  file: File,
  preset: VolcanoPreset
): Promise<LoadedWrfWindGrid> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.json') || lower.endsWith('.wrfwind')) {
    const text = await file.text();
    return parseWrfExtractedJson(text, file.name, preset);
  }
  const buf = await file.arrayBuffer();
  return parseWrfNetCdf3Buffer(buf, file.name, preset);
}
