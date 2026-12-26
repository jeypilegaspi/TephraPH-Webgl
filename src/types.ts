export type WrfWindMode = 'wrf-physics' | 'wrf-netcdf' | 'simple-1d';
export type WrfPblStability = 'unstable' | 'neutral' | 'stable';
export type DepositLayerMode = 'total' | 'dry' | 'wet' | 'pdc';

export interface WrfDiagnostics {
  mode: WrfWindMode;
  sourceLabel: string;
  pblHeightM: number;
  frictionVelMs: number;
  froudeNumber: number;
  coriolisS1: number;
  smagorinskyKhM2S: number;
  loadedFileName: string | null;
  loadedGridSummary: string | null;
}

export interface SimulationParams {
  /** Prescribed column height in km above vent (used when coupledBuoyancy is false or time-series drives height) */
  columnHeightKm: number;
  /** When true, 1D MTT/Woods hot-gas buoyancy solver computes LNB, top height, and collapse dynamically */
  coupledBuoyancy: boolean;
  /** Mass eruption rate (x 1e7 kg/s) */
  massEruptionRate: number;
  /** Magma / erupted gas-ash mixture temperature at vent (°C) */
  magmaTempC: number;
  /** Exsolved volcanic gas (H2O vapor) mass fraction at vent (wt%) */
  gasMassFractionPct: number;
  /** Mean grain size in Krumbein phi scale (-2 coarse lapilli to +5 fine ash) */
  meanPhi: number;
  /** Wet / electrostatic ash aggregation fraction (0..100%) for fine ash (phi > 2.5) */
  wetAggregationPct: number;
  /** Peak upper-tropospheric jet wind speed (m/s) */
  windSpeedMs: number;
  /** Surface-to-mid wind direction in degrees (0 = North, 90 = East) */
  windDirectionDeg: number;
  /** Wind directional shear with altitude (degrees across 0..25 km ASL) */
  windShearDeg: number;
  /** Physical horizontal turbulent eddy diffusivity K_h (m^2/s) */
  eddyDiffusivityM2S: number;
  /** Suzuki (1983) ADS vertical column mass-distribution shape parameter A (1.2..8.0; lower = heavier near-vent lower-column release) */
  adsSuzukiA: number;
  /** Tephra2 (Bonadonna et al. 2005) ADS Fall Time Threshold FTT (s) transitioning Fickian -> power-law turbulent diffusion */
  adsFallTimeThresholdSec: number;
  /** Enable dedicated Voellmy-Salm pyroclastic density current (PDC) engine */
  pdcEngineEnabled: boolean;
  /** Partial column-collapse mass fraction partitioned into PDCs (0..100%; forced to 100% on full collapse) */
  pdcCollapseFractionPct: number;
  /** Voellmy-Salm basal Coulomb friction coefficient mu (0.05..0.25; lower = longer fluidized ignimbrite runout) */
  pdcBasalFriction: number;
  /** Atmospheric 3D wind engine mode: WRF-ARW 3D physics, loaded wrfout NetCDF, or legacy 1D tropical jet */
  wrfWindMode: WrfWindMode;
  /** WRF-ARW YSU/sfclay planetary boundary layer stability regime */
  wrfPblStability: WrfPblStability;
  /** Ambient surface relative humidity (0..100%; 0% = dry air, 75-92% = humid Philippine tropics) */
  ambientRelHumidityPct: number;
  /** Enable FALL3D/FPLUME moist plume thermodynamics (entrained H2O vapor + condensation/freezing latent heat) */
  fplumeMoistThermodynamics: boolean;
  /** Enable FALL3D-8.0 surface-layer turbulent dry deposition velocity v_d for fine ash (<= 200 um) inside the local surface layer; gravitational settling (Ganser+Cunningham v_s) always acts regardless of this flag */
  dryDepositionEnabled: boolean;
  /** Enable FALL3D-8.0 below-cloud wet deposition scavenging (Lambda = A * P^B) strictly for fine ash (<= 100 um) inside the local ABL */
  wetDepositionEnabled: boolean;
  /** Precipitation / rainfall rate (mm/h, 0..100) driving FALL3D wet deposition washout */
  precipitationRateMmHr: number;
}

export interface SimulationStats {
  simMinutes: number;
  activeParticles: number;
  depositedParticles: number;
  maxDepositKgM2: number;
  maxThicknessCm: number;
  phaseLabel: string;
  /** Solved plume top height (km ASL) */
  solvedTopKmASL: number;
  /** Solved Level of Neutral Buoyancy (km ASL) */
  solvedLnbKmASL: number;
  /** True when buoyancy fails and column collapses into ground-hugging PDCs */
  isCollapsing: boolean;
  /** Cumulative physical tephra mass erupted (kg) */
  eruptedMassKg: number;
  /** Cumulative physical tephra mass deposited inside domain (kg) */
  depositedMassKg: number;
  /** Ambient air density at vent elevation (kg/m^3) */
  ventAirDensityKgM3: number;
  /** Active dedicated PDC surge parcels */
  pdcActiveParticles: number;
  /** Maximum radial PDC runout distance from vent (km) */
  pdcMaxRunoutKm: number;
  /** Maximum PDC ignimbrite valley-fill thickness (m, at bulk rho = 1350 kg/m^3) */
  pdcMaxFillMeters: number;
  /** Cumulative solid ignimbrite mass emplaced by PDCs (kg) */
  pdcDepositedMassKg: number;
  /** Active airborne Advection-Diffusion-Sedimentation (ADS) tephra packets */
  adsActivePackets: number;
  /** Peak pure ADS atmospheric airfall tephra load (kg/m^2, excluding PDC ignimbrite) */
  adsMaxLoadKgM2: number;
  /** FPLUME column condensation altitude (km ASL), or null if plume stays unsaturated */
  condensationLevelKmASL: number | null;
  /** Peak FPLUME condensed liquid water content in rising column (g/kg mixture) */
  peakLiquidWaterGKg: number;
  /** Peak FPLUME frozen ice water content in upper column (g/kg mixture) */
  peakIceWaterGKg: number;
  /** Cumulative dry-deposited airfall tephra mass inside domain (kg) */
  dryDepositedMassKg: number;
  /** Cumulative wet-deposited (rainout/washout) tephra mass inside domain (kg) */
  wetDepositedMassKg: number;
  /** Peak dry airfall load (kg/m^2) */
  dryMaxLoadKgM2: number;
  /** Peak wet rainout load (kg/m^2) */
  wetMaxLoadKgM2: number;
}

export interface DisplayOptions {
  showIsopach: boolean;
  showContours: boolean;
  showWindVectors: boolean;
  showAltitudeRuler: boolean;
  showWireframe: boolean;
  showLandmarks: boolean;
  renderDistanceKm?: number;
}

export type VolcanoMorphologyId =
  | 'mayon'
  | 'taal'
  | 'pinatubo'
  | 'kanlaon'
  | 'bulusan'
  | 'hibok-hibok';

export interface VolcanoLandmark {
  name: string;
  /** East (+X) / West (-X) offset from vent in km */
  xKm: number;
  /** South (+Z) / North (-Z) offset from vent in km */
  zKm: number;
}

export interface VolcanoPreset {
  id: VolcanoMorphologyId;
  name: string;
  province: string;
  lat: number;
  lon: number;
  /** Volcano vent world X coordinate (km East of GEBCO_CENTER_LON) on the full GEBCO map */
  ventXKm: number;
  /** Volcano vent world Z coordinate (km South of GEBCO_CENTER_LAT; North = -Z) on the full GEBCO map */
  ventZKm: number;
  coordinates: string;
  elevationM: number;
  volcanoType: string;
  scenarioTitle: string;
  scenarioSummary: string;
  /** Sea / lake water level in scene elevation units (null if no major water body) */
  waterLevel: number | null;
  waterColor: number;
  defaultCameraPos: [number, number, number];
  defaultTarget: [number, number, number];
  params: SimulationParams;
  landmarks: VolcanoLandmark[];
}

export interface SimulationDurationConfig {
  /** Active eruption duration in minutes */
  eruptionDurationMin: number;
  /** Total simulation window in minutes (>= eruptionDurationMin) */
  simulationDurationMin: number;
}

export interface ParameterRates {
  /** km / min */
  dColumnHeightKmPerMin: number;
  /** (x 1e7 kg/s) / min */
  dMerPerMin: number;
  /** (m/s) / min */
  dWindSpeedMsPerMin: number;
  /** deg / min */
  dWindDirDegPerMin: number;
  /** deg / min */
  dWindShearDegPerMin: number;
}

export interface EffectiveSimState {
  params: SimulationParams;
  rates: ParameterRates;
  /** Normalized eruption intensity (0 = post-eruption, >0 = active venting) */
  intensity: number;
  /** Whether a time-variable file is actively driving parameters */
  isTimeSeriesDriven: boolean;
  /** Whether the time-variable file explicitly specifies column_height_km */
  hasExplicitHeightTrack: boolean;
  phaseLabel: string;
}

export type TimeInterpMode = 'hermite' | 'linear' | 'step';

// Full-range GEBCO domain bounds (0°N–25°N, 110°E–134°E) centered on the Philippine archipelago
export const GEBCO_LAT_MIN = 0.0;
export const GEBCO_LAT_MAX = 25.0;
export const GEBCO_LON_MIN = 110.0;
export const GEBCO_LON_MAX = 134.0;
export const GEBCO_CENTER_LAT = (GEBCO_LAT_MIN + GEBCO_LAT_MAX) * 0.5; // 12.5° N
export const GEBCO_CENTER_LON = (GEBCO_LON_MIN + GEBCO_LON_MAX) * 0.5; // 122.0° E
export const WORLD_WIDTH_KM = 2608.351; // Exact full-range GEBCO width (110°E–134°E)
export const WORLD_HEIGHT_KM = 2783.0; // Exact full-range GEBCO height (0°N–25°N)
export const KM_PER_DEG_LAT = WORLD_HEIGHT_KM / (GEBCO_LAT_MAX - GEBCO_LAT_MIN); // 111.32 km/deg
export const KM_PER_DEG_LON = WORLD_WIDTH_KM / (GEBCO_LON_MAX - GEBCO_LON_MIN); // ~108.681 km/deg
/** Compatibility span constant; prefer WORLD_WIDTH_KM / WORLD_HEIGHT_KM for rectangular axes */
export const WORLD_SIZE_KM = Math.max(WORLD_WIDTH_KM, WORLD_HEIGHT_KM);
export const WORLD_SCALE = 1; // 1 Three.js unit = 1 km
export const DEFAULT_ERUPTION_MINUTES = 120;
export const DEFAULT_SIM_MINUTES = 180;
export const DEPOSIT_GRID_RES = 385; // Full-GEBCO deposit grid (~6.8 x 7.2 km cells; exact erf() near-vent mass conservation)
export const NEAR_DEPOSIT_GRID_RES = 257; // Nested high-resolution near-vent deposit grid (468.75 m cells, ±60 km around active vent)
export const NEAR_DEPOSIT_SPAN_KM = 120.0; // Total side length of nested near-vent grid (±60 km centered on [ventXKm, ventZKm])

/**
 * Projects geographic (lat, lon) in degrees to full-GEBCO world (xKm, zKm)
 * centered at (GEBCO_CENTER_LAT, GEBCO_CENTER_LON), where +X = East and +Z = South (-North).
 */
export function geoToWorldKm(lat: number, lon: number): [number, number] {
  const xKm = (lon - GEBCO_CENTER_LON) * KM_PER_DEG_LON;
  const zKm = (GEBCO_CENTER_LAT - lat) * KM_PER_DEG_LAT;
  return [xKm, zKm];
}

/**
 * Inverse projection from full-GEBCO world (xKm, zKm) to geographic (lat, lon) in degrees.
 */
export function worldKmToGeo(xKm: number, zKm: number): [number, number] {
  const lat = GEBCO_CENTER_LAT - zKm / KM_PER_DEG_LAT;
  const lon = GEBCO_CENTER_LON + xKm / KM_PER_DEG_LON;
  return [lat, lon];
}
