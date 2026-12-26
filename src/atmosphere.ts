/**
 * Philippine Tropical Moist/Dry Standard Atmosphere & 3-Regime Volcanic Clast Drag Model.
 *
 * Supports both dry air (RH = 0%) and humid tropical atmospheres (RH > 0%) with
 * Tetens–Bolton saturation vapor pressure, virtual temperature, moist air density,
 * and FALL3D/FPLUME water-phase thermodynamic constants (Folch et al. 2016; Mastin 2007).
 *
 * All altitudes are strictly in true kilometers above mean sea level (km ASL),
 * completely decoupled from WebGL visual vertical exaggeration.
 */

export const GRAVITY = 9.80665; // m/s^2
export const R_DRY_AIR = 287.05; // J / (kg * K)
export const R_WATER_VAPOR = 461.5; // J / (kg * K)
export const EPSILON_MOIST = R_DRY_AIR / R_WATER_VAPOR; // 0.62199 (M_v / M_d)
export const CP_DRY_AIR = 1004.0; // J / (kg * K)
export const CP_WATER_VAPOR = 1996.0; // J / (kg * K)
export const CP_LIQUID_WATER = 4186.0; // J / (kg * K)
export const CP_ICE = 2106.0; // J / (kg * K)
export const CP_SILICATE_ASH = 1100.0; // J / (kg * K)
export const LATENT_HEAT_VAPOR = 2.501e6; // J / kg (L_v at 0 °C)
export const LATENT_HEAT_FUSION = 3.337e5; // J / kg (L_f at 0 °C)
export const LATENT_HEAT_SUBLIMATION = LATENT_HEAT_VAPOR + LATENT_HEAT_FUSION; // 2.8347e6 J / kg
export const RHO_SOLID_MAGMA = 2500.0; // kg / m^3
export const RHO_LIQUID_WATER = 1000.0; // kg / m^3
export const RHO_ICE = 917.0; // kg / m^3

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
  /** Virtual temperature T_v = T * (1 + 0.608 * q) accounting for water vapor buoyancy (K) */
  virtualTempK: number;
  pressurePa: number;
  /** Ambient moist air density rho_a = P / (R_d * T_v) (kg/m^3) */
  densityKgM3: number;
  viscosityPaS: number;
  /** Brunt-Vaisala stratification frequency N (s^-1) */
  bruntVaisalaN: number;
  /** Ambient relative humidity at altitude z (%) */
  relativeHumidityPct: number;
  /** Ambient specific humidity q_a (kg water vapor / kg moist air) */
  specificHumidityKgKg: number;
  /** Ambient water vapor partial pressure e_a (Pa) */
  vaporPressurePa: number;
  /** Moist ambient air specific heat c_pa (J/(kg*K)) */
  cpAirJKgK: number;
  /** Moist ambient air gas constant R_a (J/(kg*K)) */
  rAirJKgK: number;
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
 * Computes saturation vapor pressure e_s(T) in Pascals (Bolton 1980 / Tetens over liquid water
 * for T >= 273.15 K, Murray over ice for T <= 253.15 K, smooth mixed-phase blend in between,
 * matching FALL3D/FPLUME-1.0 Folch et al. 2016).
 */
export function computeSaturationVaporPressurePa(tempK: number): number {
  const tC = Math.max(-100.0, Math.min(100.0, tempK - 273.15));
  const esWater = 611.2 * Math.exp((17.67 * tC) / (tC + 243.5));
  if (tempK >= 273.15) return esWater;
  const esIce = 611.2 * Math.exp((21.875 * tC) / (tC + 265.5));
  if (tempK <= 253.15) return esIce;
  const fracLiq = (tempK - 253.15) / 20.0;
  return esIce + (esWater - esIce) * fracLiq;
}

/**
 * Samples the Philippine tropical atmosphere at true altitude zKmASL (0 to 50 km),
 * optionally incorporating moist air thermodynamics given surface relative humidity (0..100%).
 * Passing surfaceRhPct = 0 reproduces the dry standard tropical atmosphere identically.
 */
export function sampleTropicalAtmosphere(zKmASL: number, surfaceRhPct = 0): AtmosphereState {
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

  // Tropical vertical humidity profile: humid boundary layer tapering gently across troposphere
  // and drying rapidly above the tropical cold-point tropopause (16.5 km)
  const rh0 = Math.max(0, Math.min(100, surfaceRhPct));
  let relativeHumidityPct = 0;
  if (rh0 > 0.01) {
    if (z <= TROPOPAUSE_BASE_KM) {
      relativeHumidityPct = rh0 * (1.0 - 0.35 * (z / TROPOPAUSE_BASE_KM));
    } else {
      relativeHumidityPct = rh0 * 0.65 * Math.exp(-(z - TROPOPAUSE_BASE_KM) / 1.5);
    }
  }

  let vaporPressurePa = 0;
  let specificHumidityKgKg = 0;
  if (relativeHumidityPct > 0.01) {
    const esPa = computeSaturationVaporPressurePa(tempK);
    vaporPressurePa = Math.min(pressurePa * 0.45, (relativeHumidityPct / 100.0) * esPa);
    specificHumidityKgKg =
      (EPSILON_MOIST * vaporPressurePa) /
      Math.max(1.0, pressurePa - (1.0 - EPSILON_MOIST) * vaporPressurePa);
  }

  // Moist virtual temperature & ideal-gas moist air density (FPLUME Eq. 3)
  const virtualTempK = tempK * (1.0 + 0.608 * specificHumidityKgKg);
  const densityKgM3 = pressurePa / (R_DRY_AIR * virtualTempK);
  const cpAirJKgK =
    (1.0 - specificHumidityKgKg) * CP_DRY_AIR + specificHumidityKgKg * CP_WATER_VAPOR;
  const rAirJKgK =
    (1.0 - specificHumidityKgKg) * R_DRY_AIR + specificHumidityKgKg * R_WATER_VAPOR;

  // Sutherland's formula for dynamic viscosity of air (Pa*s)
  const viscosityPaS = (1.458e-6 * Math.pow(tempK, 1.5)) / (tempK + 110.4);
  // Brunt-Vaisala frequency N = sqrt((g/T_v) * (dT/dz + g/c_pa))
  const nSq = Math.max(1e-6, (GRAVITY / virtualTempK) * (dTdzSI + GRAVITY / cpAirJKgK));
  const bruntVaisalaN = Math.sqrt(nSq);

  return {
    altitudeKmASL: z,
    tempK,
    virtualTempK,
    pressurePa,
    densityKgM3,
    viscosityPaS,
    bruntVaisalaN,
    relativeHumidityPct,
    specificHumidityKgKg,
    vaporPressurePa,
    cpAirJKgK,
    rAirJKgK,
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
 * Computes air mean free path (m) from dynamic viscosity, temperature, and barometric pressure
 * (Jennings 1988; Seinfeld & Pandis 2006):
 *   lambda = (mu / P) * sqrt(pi * R_d * T / 2)
 */
export function computeAirMeanFreePathM(
  tempK: number,
  pressurePa: number,
  viscosityPaS: number
): number {
  const p = Math.max(1.0, pressurePa);
  return (viscosityPaS / p) * Math.sqrt((Math.PI * R_DRY_AIR * Math.max(50, tempK)) / 2.0);
}

/**
 * Cunningham slip correction factor C_c(Kn) for fine stratospheric ash at low barometric pressure
 * (Allen & Raabe 1985; Seinfeld & Pandis 2006). Approaches 1.0 for coarse clasts / sea level.
 */
export function computeCunninghamSlipFactor(diameterM: number, meanFreePathM: number): number {
  const kn = (2.0 * meanFreePathM) / Math.max(1e-7, diameterM);
  if (kn < 1e-4) return 1.0;
  return 1.0 + kn * (1.257 + 0.4 * Math.exp(-1.1 / kn));
}

// Ganser (1993) shape factors for angular isometric volcanic pyroclasts (sphericity Psi = 0.78,
// consistent with FALL3D / Folch et al. 2009 & Wilson & Huang 1979 volcanic clast measurements).
export const VOLCANIC_CLAST_SPHERICITY = 0.78;
const GANSER_K1 = 1.0 / (1.0 / 3.0 + (2.0 / 3.0) * Math.pow(VOLCANIC_CLAST_SPHERICITY, -0.5));
const GANSER_K2 = Math.pow(
  10.0,
  1.8148 * Math.pow(-Math.log10(VOLCANIC_CLAST_SPHERICITY), 0.5743)
);

/**
 * Solves terminal settling velocity (m/s) across Stokes, Intermediate, and Turbulent Newton regimes
 * using the Ganser (1993) non-spherical volcanic pyroclast drag correlation with Cunningham slip
 * correction at low stratospheric barometric pressure.
 *
 * Iterates to < 1e-4 relative convergence across all Reynolds numbers (Re 1e-5 to 1e5).
 */
export function computeTerminalVelocityMs(
  diameterM: number,
  clastDensityKgM3: number,
  airDensityKgM3: number,
  airViscosityPaS: number,
  airPressurePa?: number,
  airTempK?: number
): number {
  const d = Math.max(1e-6, diameterM);
  const rhoA = Math.max(1e-4, airDensityKgM3);
  const deltaRho = Math.max(10.0, clastDensityKgM3 - rhoA);

  // Apply Cunningham slip correction when pressure & temperature are supplied
  let muEff = airViscosityPaS;
  if (airPressurePa !== undefined && airTempK !== undefined) {
    const lambdaM = computeAirMeanFreePathM(airTempK, airPressurePa, airViscosityPaS);
    const slipCc = computeCunninghamSlipFactor(d, lambdaM);
    muEff = airViscosityPaS / slipCc;
  }

  // Exact Ganser Stokes-regime limit as initial guess: v_Stokes = K1 * deltaRho * g * d^2 / (18 * mu_eff)
  const vStokes = (GANSER_K1 * deltaRho * GRAVITY * d * d) / (18.0 * muEff);
  const numer = (4.0 * deltaRho * GRAVITY * d) / (3.0 * rhoA);
  // Turbulent Newton-regime limit as upper initial bracket: C_D -> 0.4305 * K2
  const vNewton = Math.sqrt(numer / (0.4305 * GANSER_K2));
  let v = Math.min(vStokes, vNewton);

  const k1k2 = GANSER_K1 * GANSER_K2;
  for (let iter = 0; iter < 24; iter++) {
    const re = Math.max(1e-7, (rhoA * v * d) / muEff);
    const reG = re * k1k2;
    const cd =
      GANSER_K2 *
      ((24.0 / reG) * (1.0 + 0.1118 * Math.pow(reG, 0.6567)) +
        0.4305 / (1.0 + 3305.0 / reG));
    const vNext = Math.sqrt(numer / cd);
    const next = 0.5 * v + 0.5 * vNext;
    if (Math.abs(vNext - v) <= 1e-4 * Math.max(1e-4, next)) {
      v = vNext;
      break;
    }
    v = next;
  }

  return Math.max(1e-4, Math.min(120.0, v));
}
