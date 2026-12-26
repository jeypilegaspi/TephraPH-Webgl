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
  /** Enable dedicated Voellmy-Salm pyroclastic density current (PDC) engine */
  pdcEngineEnabled: boolean;
  /** Partial column-collapse mass fraction partitioned into PDCs (0..100%; forced to 100% on full collapse) */
  pdcCollapseFractionPct: number;
  /** Voellmy-Salm basal Coulomb friction coefficient mu (0.05..0.25; lower = longer fluidized ignimbrite runout) */
  pdcBasalFriction: number;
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
}

export interface DisplayOptions {
  showIsopach: boolean;
  showContours: boolean;
  showWindVectors: boolean;
  showAltitudeRuler: boolean;
  showWireframe: boolean;
  showLandmarks: boolean;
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

export const WORLD_SIZE_KM = 120; // 120 km x 120 km domain
export const WORLD_SCALE = 1; // 1 Three.js unit = 1 km
export const DEFAULT_ERUPTION_MINUTES = 120;
export const DEFAULT_SIM_MINUTES = 180;
export const DEPOSIT_GRID_RES = 160;
