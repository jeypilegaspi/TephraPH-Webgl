/**
 * Philippine Tropical Standard Atmosphere & 3-Regime Volcanic Clast Drag Model.
 *
 * All altitudes are strictly in true kilometers above mean sea level (km ASL),
 * completely decoupled from WebGL visual vertical exaggeration.
 */

export const GRAVITY = 9.80665; // m/s^2
export const R_DRY_AIR = 287.05; // J / (kg * K)
export const R_WATER_VAPOR = 461.5; // J / (kg * K)
export const CP_DRY_AIR = 1004.0; // J / (kg * K)
export const CP_WATER_VAPOR = 1996.0; // J / (kg * K)
export const CP_SILICATE_ASH = 1100.0; // J / (kg * K)
export const RHO_SOLID_MAGMA = 2500.0; // kg / m^3

// Philippine tropical atmospheric structure (9°N - 16°N)
export const TROPICAL_SURFACE_TEMP_K = 300.15; // 27.0 °C
export const TROPICAL_SURFACE_PRESSURE_PA = 101325.0;
export const TROPOSPHERE_LAPSE_K_PER_KM = -6.5;
export const TROPOPAUSE_BASE_KM = 16.5; // Cold-point tropical tropopause
export const TROPOPAUSE_TOP_KM = 18.0;
export const STRATOSPHERE_LAPSE_K_PER_KM = 2.2; // Strong thermal inversion lid

export interface AtmosphereState {
  altitudeKmASL: number;
  tempK: number;
  pressurePa: number;
  densityKgM3: number;
  viscosityPaS: number;
  /** Brunt-Vaisala stratification frequency N (s^-1) */
  bruntVaisalaN: number;
}

// Precompute tropopause boundary constants
const T_TROPOPAUSE = TROPICAL_SURFACE_TEMP_K + TROPOSPHERE_LAPSE_K_PER_KM * TROPOPAUSE_BASE_KM; // 192.9 K
const LAPSE_TROP_SI = TROPOSPHERE_LAPSE_K_PER_KM / 1000.0;
const P_TROPOPAUSE_BASE =
  TROPICAL_SURFACE_PRESSURE_PA *
  Math.pow(T_TROPOPAUSE / TROPICAL_SURFACE_TEMP_K, -GRAVITY / (R_DRY_AIR * LAPSE_TROP_SI));
const P_TROPOPAUSE_TOP =
  P_TROPOPAUSE_BASE *
  Math.exp((-GRAVITY * (TROPOPAUSE_TOP_KM - TROPOPAUSE_BASE_KM) * 1000.0) / (R_DRY_AIR * T_TROPOPAUSE));
const LAPSE_STRAT_SI = STRATOSPHERE_LAPSE_K_PER_KM / 1000.0;

/**
 * Samples the Philippine tropical atmosphere at true altitude zKmASL (0 to 50 km).
 */
export function sampleTropicalAtmosphere(zKmASL: number): AtmosphereState {
  const z = Math.max(0, Math.min(50, zKmASL));
  let tempK: number;
  let pressurePa: number;
  let dTdzSI: number;

  if (z <= TROPOPAUSE_BASE_KM) {
    tempK = TROPICAL_SURFACE_TEMP_K + TROPOSPHERE_LAPSE_K_PER_KM * z;
    pressurePa =
      TROPICAL_SURFACE_PRESSURE_PA *
      Math.pow(tempK / TROPICAL_SURFACE_TEMP_K, -GRAVITY / (R_DRY_AIR * LAPSE_TROP_SI));
    dTdzSI = LAPSE_TROP_SI;
  } else if (z <= TROPOPAUSE_TOP_KM) {
    tempK = T_TROPOPAUSE;
    pressurePa =
      P_TROPOPAUSE_BASE *
      Math.exp((-GRAVITY * (z - TROPOPAUSE_BASE_KM) * 1000.0) / (R_DRY_AIR * T_TROPOPAUSE));
    dTdzSI = 0;
  } else {
    const dzKm = z - TROPOPAUSE_TOP_KM;
    tempK = T_TROPOPAUSE + STRATOSPHERE_LAPSE_K_PER_KM * dzKm;
    pressurePa =
      P_TROPOPAUSE_TOP *
      Math.pow(tempK / T_TROPOPAUSE, -GRAVITY / (R_DRY_AIR * LAPSE_STRAT_SI));
    dTdzSI = LAPSE_STRAT_SI;
  }

  const densityKgM3 = pressurePa / (R_DRY_AIR * tempK);
  // Sutherland's formula for dynamic viscosity of air (Pa*s)
  const viscosityPaS = (1.458e-6 * Math.pow(tempK, 1.5)) / (tempK + 110.4);
  // Brunt-Vaisala frequency N = sqrt((g/T) * (dT/dz + g/c_p))
  const nSq = Math.max(1e-6, (GRAVITY / tempK) * (dTdzSI + GRAVITY / CP_DRY_AIR));
  const bruntVaisalaN = Math.sqrt(nSq);

  return {
    altitudeKmASL: z,
    tempK,
    pressurePa,
    densityKgM3,
    viscosityPaS,
    bruntVaisalaN,
  };
}

/**
 * Grain-size dependent volcanic clast density (Bonadonna & Phillips 2003 / Tephra2):
 * Coarse vesicular pumice/scoria lapilli (~1000 kg/m^3) transitioning to dense glass shards (~2450 kg/m^3).
 */
export function computeClastDensityKgM3(phi: number): number {
  if (phi <= -1) return 1000;
  if (phi >= 3) return 2450;
  const t = (phi + 1) / 4; // 0..1 across phi [-1, 3]
  return 1000 + t * 1450;
}

/**
 * Solves terminal settling velocity (m/s) across Stokes, Intermediate, and Turbulent Newton regimes
 * using the Schiller-Naumann / Clift-Gauvin drag law adjusted for non-spherical volcanic clasts
 * (angular ash/pumice drag multiplier ~1.28, matching Bonadonna et al. 1998 & Ganser 1993).
 */
export function computeTerminalVelocityMs(
  diameterM: number,
  clastDensityKgM3: number,
  airDensityKgM3: number,
  airViscosityPaS: number
): number {
  const d = Math.max(1e-6, diameterM);
  const deltaRho = Math.max(10, clastDensityKgM3 - airDensityKgM3);

  // Start with exact Stokes velocity as initial guess
  const vStokes = (deltaRho * GRAVITY * d * d) / (18.0 * airViscosityPaS);
  let v = Math.min(vStokes, 22.0);

  // Fast 5-step Newton/fixed-point convergence across all Reynolds regimes (Re 1e-4 to 1e5)
  const shapeFactor = 1.28; // Non-spherical volcanic pyroclast drag enhancement
  const numer = (4.0 * deltaRho * GRAVITY * d) / (3.0 * airDensityKgM3);

  for (let iter = 0; iter < 5; iter++) {
    const re = Math.max(1e-5, (airDensityKgM3 * v * d) / airViscosityPaS);
    const cdSphere =
      (24.0 / re) * (1.0 + 0.15 * Math.pow(re, 0.687)) +
      0.42 / (1.0 + 42500.0 * Math.pow(re, -1.16));
    const cd = cdSphere * shapeFactor;
    const vNext = Math.sqrt(numer / cd);
    v = 0.5 * v + 0.5 * vNext;
  }

  return Math.max(0.015, Math.min(28.0, v));
}
