import {
  EffectiveSimState,
  ParameterRates,
  SimulationDurationConfig,
  SimulationParams,
  TimeInterpMode,
  VolcanoPreset,
} from './types';

export interface TimeSeriesKeyframe {
  /** Minutes since T=0 */
  timeMin: number;
  columnHeightKm?: number;
  massEruptionRate?: number;
  meanPhi?: number;
  windSpeedMs?: number;
  windDirectionDeg?: number;
  windShearDeg?: number;
  eddyDiffusivityM2S?: number;
  adsSuzukiA?: number;
  adsFallTimeThresholdSec?: number;
  magmaTempC?: number;
  gasMassFractionPct?: number;
  wetAggregationPct?: number;
  ambientRelHumidityPct?: number;
  precipitationRateMmHr?: number;
  /** Time-variable partial column-collapse PDC mass fraction (0..100% or 0..1) */
  pdcCollapseFractionPct?: number;
  /** Time-variable Voellmy-Salm PDC basal friction coefficient mu (0.05..0.25) */
  pdcBasalFriction?: number;
  /** Optional explicit rates of change (derivatives per minute) */
  dColumnHeightKmPerMin?: number;
  dMerPerMin?: number;
  dWindSpeedMsPerMin?: number;
  dWindDirDegPerMin?: number;
  dWindShearDegPerMin?: number;
}

export interface LoadedTimeSeries {
  fileName: string;
  format: 'CSV/Table' | 'JSON';
  keyframes: TimeSeriesKeyframe[];
  durationMin: number;
  detectedEruptionEndMin: number;
  hasExplicitRates: boolean;
  activeFields: string[];
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function normalizeDeg(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/** Shortest signed angular delta from a to b in (-180, 180]. */
function shortestAngleDeltaDeg(fromDeg: number, toDeg: number): number {
  let d = ((toDeg - fromDeg + 180) % 360) - 180;
  if (d <= -180) d += 360;
  return d;
}

/**
 * Cubic Hermite interpolation of value and exact first derivative dy/dt on [t0, t1].
 */
function evalHermite(
  t: number,
  t0: number,
  t1: number,
  y0: number,
  y1: number,
  m0: number,
  m1: number
): { value: number; rate: number } {
  const dt = t1 - t0;
  if (dt <= 1e-6) return { value: y1, rate: m1 };

  const u = clamp((t - t0) / dt, 0, 1);
  const u2 = u * u;
  const u3 = u2 * u;

  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;

  const value = h00 * y0 + h10 * dt * m0 + h01 * y1 + h11 * dt * m1;

  // Derivative with respect to u, divided by dt => exact dy/dt
  const dh00 = 6 * u2 - 6 * u;
  const dh10 = 3 * u2 - 4 * u + 1;
  const dh01 = -6 * u2 + 6 * u;
  const dh11 = 3 * u2 - 2 * u;

  const rate = (dh00 * y0 + dh01 * y1) / dt + dh10 * m0 + dh11 * m1;
  return { value, rate };
}

/**
 * Evaluates a scalar track across sorted keyframes using Step, Linear, or Cubic Hermite
 * (using explicit derivative columns when provided, or PCHIP-style smooth slopes otherwise).
 */
function evaluateScalarTrack(
  tMin: number,
  keyframes: TimeSeriesKeyframe[],
  getValue: (k: TimeSeriesKeyframe) => number | undefined,
  getExplicitRate: (k: TimeSeriesKeyframe) => number | undefined,
  fallbackValue: number,
  mode: TimeInterpMode,
  isCircularDeg = false
): { value: number; rate: number } {
  // Collect keyframes that define this channel
  const pts: Array<{ t: number; y: number; dy?: number }> = [];
  for (const k of keyframes) {
    const val = getValue(k);
    if (val !== undefined && Number.isFinite(val)) {
      pts.push({ t: k.timeMin, y: val, dy: getExplicitRate(k) });
    }
  }

  if (pts.length === 0) {
    return { value: fallbackValue, rate: 0 };
  }

  // Unwrap angles for continuous interpolation if circular (wind azimuth)
  if (isCircularDeg) {
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1].y;
      pts[i].y = prev + shortestAngleDeltaDeg(normalizeDeg(prev), normalizeDeg(pts[i].y));
    }
  }

  if (pts.length === 1) {
    const p = pts[0];
    const dy = p.dy ?? 0;
    const raw = mode === 'step' ? p.y : p.y + dy * (tMin - p.t);
    return {
      value: isCircularDeg ? normalizeDeg(raw) : raw,
      rate: mode === 'step' ? 0 : dy,
    };
  }

  // Before first timestamp
  if (tMin <= pts[0].t) {
    const p0 = pts[0];
    const rate0 = p0.dy ?? 0;
    return {
      value: isCircularDeg ? normalizeDeg(p0.y) : p0.y,
      rate: rate0,
    };
  }

  // After last timestamp -> hold last value (or honor explicit rate gently? Hold safely to avoid runaway)
  const last = pts[pts.length - 1];
  if (tMin >= last.t) {
    return {
      value: isCircularDeg ? normalizeDeg(last.y) : last.y,
      rate: 0,
    };
  }

  // Find bracketing interval [i, i+1]
  let idx = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    if (tMin >= pts[i].t && tMin <= pts[i + 1].t) {
      idx = i;
      break;
    }
  }

  const p0 = pts[idx];
  const p1 = pts[idx + 1];
  const dt = Math.max(1e-6, p1.t - p0.t);
  const secant = (p1.y - p0.y) / dt;

  if (mode === 'step') {
    return {
      value: isCircularDeg ? normalizeDeg(p0.y) : p0.y,
      rate: 0,
    };
  }

  if (mode === 'linear') {
    const u = (tMin - p0.t) / dt;
    const raw = p0.y + (p1.y - p0.y) * u;
    return {
      value: isCircularDeg ? normalizeDeg(raw) : raw,
      rate: secant,
    };
  }

  // Hermite mode: use explicit derivative if given, otherwise Fritsch-Carlson monotone slope
  const estimateSlope = (i: number): number => {
    const explicit = pts[i].dy;
    if (explicit !== undefined && Number.isFinite(explicit)) return explicit;
    if (i === 0) return (pts[1].y - pts[0].y) / Math.max(1e-6, pts[1].t - pts[0].t);
    if (i === pts.length - 1) {
      return (pts[i].y - pts[i - 1].y) / Math.max(1e-6, pts[i].t - pts[i - 1].t);
    }
    const dPrev = (pts[i].y - pts[i - 1].y) / Math.max(1e-6, pts[i].t - pts[i - 1].t);
    const dNext = (pts[i + 1].y - pts[i].y) / Math.max(1e-6, pts[i + 1].t - pts[i].t);
    if (dPrev * dNext <= 0) return 0; // Preserve local extrema (no overshoot!)
    return (2 * dPrev * dNext) / (dPrev + dNext);
  };

  const m0 = estimateSlope(idx);
  const m1 = estimateSlope(idx + 1);
  const res = evalHermite(tMin, p0.t, p1.t, p0.y, p1.y, m0, m1);
  return {
    value: isCircularDeg ? normalizeDeg(res.value) : res.value,
    rate: res.rate,
  };
}

/**
 * Evaluates the effective simulation parameters, derivatives, and eruption intensity
 * at any simulation timestamp tMin, supporting both manual duration envelopes and
 * imported time-variable schedule files.
 */
export function evaluateSimulationState(
  tMin: number,
  baseParams: SimulationParams,
  durations: SimulationDurationConfig,
  timeSeries: LoadedTimeSeries | null,
  interpMode: TimeInterpMode
): EffectiveSimState {
  const erupDur = Math.max(1, durations.eruptionDurationMin);

  if (!timeSeries || timeSeries.keyframes.length === 0) {
    // Manual envelope driven by eruptionDurationMin & simulationDurationMin
    const waxEnd = Math.min(12, erupDur * 0.14);
    const waneStart = erupDur * 0.82;
    let intensity = 0;
    let phaseLabel = 'Phase 4: Post-Eruption Drift & Tephra Settling';

    if (tMin <= erupDur) {
      if (tMin < waxEnd) {
        intensity = 0.35 + 0.65 * (tMin / Math.max(0.5, waxEnd));
        phaseLabel = 'Phase 1: Vent Opening & Buoyant Column Rise';
      } else if (tMin < waneStart) {
        intensity = 1.0 + 0.08 * Math.sin(tMin * 0.22);
        phaseLabel = 'Phase 2: Sustained Plinian Column & Umbrella Spreading';
      } else {
        const frac = (tMin - waneStart) / Math.max(0.5, erupDur - waneStart);
        intensity = Math.max(0, 1.0 - frac);
        phaseLabel = 'Phase 3: Waning Column & Tephra Advection';
      }
    }

    return {
      params: { ...baseParams },
      rates: {
        dColumnHeightKmPerMin: 0,
        dMerPerMin: 0,
        dWindSpeedMsPerMin: 0,
        dWindDirDegPerMin: 0,
        dWindShearDegPerMin: 0,
      },
      intensity,
      isTimeSeriesDriven: false,
      hasExplicitHeightTrack: false,
      phaseLabel,
    };
  }

  // Time-variable forcing file mode
  const kfs = timeSeries.keyframes;
  const hasExplicitHeightTrack = kfs.some((k) => k.columnHeightKm !== undefined);
  const colH = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.columnHeightKm,
    (k) => k.dColumnHeightKmPerMin,
    baseParams.columnHeightKm,
    interpMode
  );
  const mer = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.massEruptionRate,
    (k) => k.dMerPerMin,
    baseParams.massEruptionRate,
    interpMode
  );
  const phi = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.meanPhi,
    () => undefined,
    baseParams.meanPhi,
    interpMode
  );
  const ws = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.windSpeedMs,
    (k) => k.dWindSpeedMsPerMin,
    baseParams.windSpeedMs,
    interpMode
  );
  const wd = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.windDirectionDeg,
    (k) => k.dWindDirDegPerMin,
    baseParams.windDirectionDeg,
    interpMode,
    true
  );
  const shear = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.windShearDeg,
    (k) => k.dWindShearDegPerMin,
    baseParams.windShearDeg,
    interpMode
  );
  const diff = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.eddyDiffusivityM2S,
    () => undefined,
    baseParams.eddyDiffusivityM2S,
    interpMode
  );
  const suzukiA = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.adsSuzukiA,
    () => undefined,
    baseParams.adsSuzukiA,
    interpMode
  );
  const fttSec = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.adsFallTimeThresholdSec,
    () => undefined,
    baseParams.adsFallTimeThresholdSec,
    interpMode
  );
  const magmaT = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.magmaTempC,
    () => undefined,
    baseParams.magmaTempC,
    interpMode
  );
  const gasPct = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.gasMassFractionPct,
    () => undefined,
    baseParams.gasMassFractionPct,
    interpMode
  );
  const aggPct = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.wetAggregationPct,
    () => undefined,
    baseParams.wetAggregationPct,
    interpMode
  );
  const rhPct = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.ambientRelHumidityPct,
    () => undefined,
    baseParams.ambientRelHumidityPct,
    interpMode
  );
  const precipMmHr = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.precipitationRateMmHr,
    () => undefined,
    baseParams.precipitationRateMmHr,
    interpMode
  );
  const pdcPct = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.pdcCollapseFractionPct,
    () => undefined,
    baseParams.pdcCollapseFractionPct,
    interpMode
  );
  const pdcMu = evaluateScalarTrack(
    tMin,
    kfs,
    (k) => k.pdcBasalFriction,
    () => undefined,
    baseParams.pdcBasalFriction,
    interpMode
  );

  // Enforce manual eruption cutoff duration cleanly
  const effectiveMer = tMin > erupDur ? 0 : Math.max(0, mer.value);
  const effectiveHeight = clamp(colH.value, 0.5, 45);
  const isErupting = tMin <= erupDur && effectiveMer > 0.01 && effectiveHeight > 0.5;
  const effectivePdcPct = tMin > erupDur ? 0 : clamp(pdcPct.value, 0, 100);
  const hasPdcTrack = kfs.some((k) => k.pdcCollapseFractionPct !== undefined);

  const effectiveParams: SimulationParams = {
    columnHeightKm: effectiveHeight,
    coupledBuoyancy: hasExplicitHeightTrack ? false : baseParams.coupledBuoyancy,
    massEruptionRate: effectiveMer,
    magmaTempC: clamp(magmaT.value, 500, 1250),
    gasMassFractionPct: clamp(gasPct.value, 0.5, 12),
    meanPhi: clamp(phi.value, -3, 6),
    wetAggregationPct: clamp(aggPct.value, 0, 100),
    windSpeedMs: clamp(ws.value, 0, 80),
    windDirectionDeg: normalizeDeg(wd.value),
    windShearDeg: clamp(shear.value, -180, 180),
    eddyDiffusivityM2S: clamp(diff.value, 200, 25000),
    adsSuzukiA: clamp(suzukiA.value, 1.0, 10.0),
    adsFallTimeThresholdSec: clamp(fttSec.value, 300, 10800),
    pdcEngineEnabled: hasPdcTrack ? true : baseParams.pdcEngineEnabled,
    pdcCollapseFractionPct: effectivePdcPct,
    pdcBasalFriction: clamp(pdcMu.value, 0.05, 0.25),
    wrfWindMode: baseParams.wrfWindMode,
    wrfPblStability: baseParams.wrfPblStability,
    ambientRelHumidityPct: clamp(rhPct.value, 0, 100),
    fplumeMoistThermodynamics: baseParams.fplumeMoistThermodynamics,
    dryDepositionEnabled: baseParams.dryDepositionEnabled,
    wetDepositionEnabled: baseParams.wetDepositionEnabled,
    precipitationRateMmHr: clamp(precipMmHr.value, 0, 100),
  };

  const rates: ParameterRates = {
    dColumnHeightKmPerMin: tMin > erupDur ? 0 : colH.rate,
    dMerPerMin: tMin > erupDur ? 0 : mer.rate,
    dWindSpeedMsPerMin: ws.rate,
    dWindDirDegPerMin: wd.rate,
    dWindShearDegPerMin: shear.rate,
  };

  let phaseLabel = 'Time-Series: Post-Eruption Drift & Fallout Settling';
  if (isErupting) {
    if (rates.dMerPerMin > 0.015 || rates.dColumnHeightKmPerMin > 0.06) {
      phaseLabel = 'Time-Series: Waxing / Escalating Eruption';
    } else if (rates.dMerPerMin < -0.015 || rates.dColumnHeightKmPerMin < -0.06) {
      phaseLabel = 'Time-Series: Waning Eruption Phase';
    } else {
      phaseLabel = 'Time-Series: Active Sustained Eruption';
    }
  }

  return {
    params: effectiveParams,
    rates,
    intensity: isErupting ? 1.0 : 0.0,
    isTimeSeriesDriven: true,
    hasExplicitHeightTrack,
    phaseLabel,
  };
}

function parseTimestampToken(raw: string, headerLower: string): { numeric?: number; dateMs?: number } {
  const trimmed = raw.trim();
  // Check HH:MM or HH:MM:SS relative format
  const hmsMatch = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (hmsMatch) {
    const h = Number(hmsMatch[1]);
    const m = Number(hmsMatch[2]);
    const s = hmsMatch[3] ? Number(hmsMatch[3]) : 0;
    return { numeric: h * 60 + m + s / 60 };
  }

  const num = Number(trimmed);
  if (Number.isFinite(num)) {
    if (headerLower.includes('sec') || headerLower === 't_s') return { numeric: num / 60 };
    if (headerLower.includes('hour') || headerLower.includes('hr') || headerLower === 't_h') {
      return { numeric: num * 60 };
    }
    return { numeric: num };
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    return { dateMs: parsedMs };
  }

  return {};
}

function finalizeTimeSeries(
  fileName: string,
  format: 'CSV/Table' | 'JSON',
  rawKeyframes: TimeSeriesKeyframe[]
): LoadedTimeSeries {
  if (rawKeyframes.length === 0) {
    throw new Error('Time-variable file contains no valid timestamp rows.');
  }

  // Auto-normalize units if user passed raw kg/s (> 1000) or meters for column height (> 100)
  const maxMer = Math.max(0, ...rawKeyframes.map((k) => k.massEruptionRate ?? 0));
  const merDivisor = maxMer > 1000 ? 1e7 : 1;

  const maxH = Math.max(0, ...rawKeyframes.map((k) => k.columnHeightKm ?? 0));
  const hDivisor = maxH > 100 ? 1000 : 1;

  // Auto-normalize PDC fraction if user supplied 0..1 instead of 0..100%
  const maxPdc = Math.max(0, ...rawKeyframes.map((k) => k.pdcCollapseFractionPct ?? 0));
  const pdcMult = maxPdc > 0 && maxPdc <= 1.0 ? 100 : 1;

  const keyframes = rawKeyframes
    .map((k) => ({
      ...k,
      massEruptionRate:
        k.massEruptionRate !== undefined ? k.massEruptionRate / merDivisor : undefined,
      dMerPerMin: k.dMerPerMin !== undefined ? k.dMerPerMin / merDivisor : undefined,
      columnHeightKm: k.columnHeightKm !== undefined ? k.columnHeightKm / hDivisor : undefined,
      dColumnHeightKmPerMin:
        k.dColumnHeightKmPerMin !== undefined ? k.dColumnHeightKmPerMin / hDivisor : undefined,
      pdcCollapseFractionPct:
        k.pdcCollapseFractionPct !== undefined ? k.pdcCollapseFractionPct * pdcMult : undefined,
    }))
    .sort((a, b) => a.timeMin - b.timeMin);

  // Shift so earliest timestamp starts at 0 if all timestamps are positive offset from an epoch
  const firstT = keyframes[0].timeMin;
  if (firstT < 0) {
    for (const k of keyframes) k.timeMin -= firstT;
  }

  const durationMin = Math.max(10, Math.ceil(keyframes[keyframes.length - 1].timeMin));

  // Detect eruption end: last timestamp where MER > 0.01 (or column height > 0)
  let detectedEruptionEndMin = durationMin;
  const hasMer = keyframes.some((k) => k.massEruptionRate !== undefined);
  if (hasMer) {
    let lastActiveIdx = -1;
    for (let i = 0; i < keyframes.length; i++) {
      if ((keyframes[i].massEruptionRate ?? 0) > 0.01) {
        lastActiveIdx = i;
      }
    }
    if (lastActiveIdx !== -1) {
      // If the very next keyframe drops to 0, eruption ends at that zero timestamp
      const nextIdx = Math.min(keyframes.length - 1, lastActiveIdx + 1);
      detectedEruptionEndMin = Math.max(1, Math.ceil(keyframes[nextIdx].timeMin));
    }
  }

  const hasExplicitRates = keyframes.some(
    (k) =>
      k.dColumnHeightKmPerMin !== undefined ||
      k.dMerPerMin !== undefined ||
      k.dWindSpeedMsPerMin !== undefined ||
      k.dWindDirDegPerMin !== undefined ||
      k.dWindShearDegPerMin !== undefined
  );

  const activeFields: string[] = [];
  if (keyframes.some((k) => k.columnHeightKm !== undefined)) activeFields.push('Column Height');
  if (keyframes.some((k) => k.massEruptionRate !== undefined)) activeFields.push('MER');
  if (keyframes.some((k) => k.windSpeedMs !== undefined)) activeFields.push('Wind Speed');
  if (keyframes.some((k) => k.windDirectionDeg !== undefined)) activeFields.push('Wind Dir');
  if (keyframes.some((k) => k.windShearDeg !== undefined)) activeFields.push('Shear');
  if (keyframes.some((k) => k.pdcCollapseFractionPct !== undefined)) activeFields.push('PDC %');
  if (hasExplicitRates) activeFields.push('d/dt Rates');

  return {
    fileName,
    format,
    keyframes,
    durationMin,
    detectedEruptionEndMin,
    hasExplicitRates,
    activeFields,
  };
}

function parseJsonTimeSeries(text: string, fileName: string): LoadedTimeSeries {
  const parsed = JSON.parse(text) as unknown;
  const rows: Array<Record<string, unknown>> = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { keyframes?: unknown[] }).keyframes)
      ? ((parsed as { keyframes: Array<Record<string, unknown>> }).keyframes)
      : Array.isArray((parsed as { schedule?: unknown[] }).schedule)
        ? ((parsed as { schedule: Array<Record<string, unknown>> }).schedule)
        : [];

  if (rows.length === 0) {
    throw new Error('JSON time-series must be an array or contain a "keyframes" / "schedule" array.');
  }

  const readNum = (obj: Record<string, unknown>, keys: string[]): number | undefined => {
    for (const k of keys) {
      const val = obj[k];
      if (val !== undefined && val !== null && val !== '') {
        const n = Number(val);
        if (Number.isFinite(n)) return n;
      }
    }
    return undefined;
  };

  let baseDateMs: number | null = null;
  const keyframes: TimeSeriesKeyframe[] = [];

  for (const row of rows) {
    const rawTime = row.time_min ?? row.timeMin ?? row.t_min ?? row.minutes ?? row.time ?? row.timestamp;
    if (rawTime === undefined || rawTime === null) continue;
    const parsedT = parseTimestampToken(String(rawTime), 'time_min');
    let timeMin: number;
    if (parsedT.numeric !== undefined) {
      timeMin = parsedT.numeric;
    } else if (parsedT.dateMs !== undefined) {
      if (baseDateMs === null) baseDateMs = parsedT.dateMs;
      timeMin = (parsedT.dateMs - baseDateMs) / 60000;
    } else {
      continue;
    }

    keyframes.push({
      timeMin,
      columnHeightKm: readNum(row, ['column_height_km', 'columnHeightKm', 'column_height', 'height_km', 'plume_height']),
      massEruptionRate: readNum(row, ['mer', 'mass_eruption_rate', 'massEruptionRate', 'eruption_rate']),
      meanPhi: readNum(row, ['mean_phi', 'meanPhi', 'phi']),
      windSpeedMs: readNum(row, ['wind_speed_ms', 'windSpeedMs', 'wind_speed', 'ws']),
      windDirectionDeg: readNum(row, ['wind_dir_deg', 'windDirectionDeg', 'wind_dir', 'wind_azimuth', 'wd']),
      windShearDeg: readNum(row, ['wind_shear_deg', 'windShearDeg', 'wind_shear', 'shear']),
      eddyDiffusivityM2S: readNum(row, ['eddy_diffusivity_m2s', 'eddyDiffusivityM2S', 'kh', 'diffusion']),
      adsSuzukiA: readNum(row, ['suzuki_a', 'adsSuzukiA', 'ads_suzuki_a']),
      adsFallTimeThresholdSec: readNum(row, ['ftt_sec', 'adsFallTimeThresholdSec', 'fall_time_threshold']),
      magmaTempC: readNum(row, ['magma_temp_c', 'magmaTempC', 'temp_c']),
      gasMassFractionPct: readNum(row, ['gas_wt_pct', 'gasMassFractionPct', 'gas_pct']),
      wetAggregationPct: readNum(row, ['wet_agg_pct', 'wetAggregationPct', 'aggregation_pct']),
      ambientRelHumidityPct: readNum(row, ['rh_pct', 'ambientRelHumidityPct', 'humidity_pct', 'rel_humidity']),
      precipitationRateMmHr: readNum(row, ['precip_mm_hr', 'precipitationRateMmHr', 'rain_mm_hr', 'rainfall']),
      pdcCollapseFractionPct: readNum(row, [
        'pdc_pct',
        'pdc_collapse_pct',
        'pdcCollapseFractionPct',
        'pdc_fraction',
        'pdc',
      ]),
      pdcBasalFriction: readNum(row, ['pdc_mu', 'pdcBasalFriction', 'pdc_basal_friction', 'basal_friction']),
      dColumnHeightKmPerMin: readNum(row, [
        'd_column_height_per_min',
        'dColumnHeightKmPerMin',
        'd_height_dt',
        'dh_dt',
        'column_height_rate',
      ]),
      dMerPerMin: readNum(row, ['d_mer_per_min', 'dMerPerMin', 'dmer_dt', 'mer_rate']),
      dWindSpeedMsPerMin: readNum(row, ['d_wind_speed_per_min', 'dWindSpeedMsPerMin', 'dws_dt', 'wind_speed_rate']),
      dWindDirDegPerMin: readNum(row, ['d_wind_dir_per_min', 'dWindDirDegPerMin', 'dwd_dt', 'wind_dir_rate']),
      dWindShearDegPerMin: readNum(row, ['d_wind_shear_per_min', 'dWindShearDegPerMin', 'dwshear_dt', 'wind_shear_rate']),
    });
  }

  return finalizeTimeSeries(fileName, 'JSON', keyframes);
}

function parseTableTimeSeries(text: string, fileName: string): LoadedTimeSeries {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('//'));

  if (lines.length < 2) {
    throw new Error('Time-variable file needs a header row and at least one timestamp row.');
  }

  const splitRow = (line: string): string[] =>
    line.includes(',')
      ? line.split(',').map((s) => s.trim())
      : line.split(/[\t\s]+/).map((s) => s.trim());

  const headers = splitRow(lines[0]).map((h) => h.toLowerCase().replace(/[^a-z0-9_]/g, ''));

  const findCol = (aliases: string[], excludeRate = false): number => {
    for (const a of aliases) {
      const idx = headers.findIndex((h) => {
        if (excludeRate && (h.startsWith('d_') || h.startsWith('d') && h.includes('_dt') || h.includes('rate_of') || h.endsWith('_rate') || h.includes('per_min'))) {
          return false;
        }
        return h === a || h.includes(a);
      });
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const idxTime = findCol(['time_min', 't_min', 'minutes', 'time_sec', 'time_hr', 'timestamp', 'time']);
  if (idxTime === -1) {
    throw new Error('Could not find a time column (expected e.g. time_min, timestamp, or time).');
  }

  const idxRateH = findCol(['d_column_height', 'd_height', 'dh_dt', 'column_height_rate', 'height_rate']);
  const idxRateMer = findCol(['d_mer', 'dmer_dt', 'd_eruption_rate', 'mer_rate']);
  const idxRateWs = findCol(['d_wind_speed', 'dws_dt', 'wind_speed_rate']);
  const idxRateWd = findCol(['d_wind_dir', 'd_wind_azimuth', 'dwd_dt', 'wind_dir_rate']);
  const idxRateShear = findCol(['d_wind_shear', 'dwshear_dt', 'wind_shear_rate']);

  const rateSet = new Set([idxRateH, idxRateMer, idxRateWs, idxRateWd, idxRateShear]);
  const findValCol = (aliases: string[]): number => {
    for (const a of aliases) {
      const idx = headers.findIndex((h, i) => !rateSet.has(i) && (h === a || h.includes(a)));
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const idxH = findValCol(['column_height', 'plume_height', 'height_km', 'col_h', 'height']);
  const idxMer = findValCol(['mass_eruption_rate', 'eruption_rate', 'mer']);
  const idxPhi = findValCol(['mean_phi', 'grain_phi', 'phi']);
  const idxWs = findValCol(['wind_speed', 'ws_ms', 'ws']);
  const idxWd = findValCol(['wind_dir', 'wind_azimuth', 'azimuth', 'wd']);
  const idxShear = findValCol(['wind_shear', 'shear']);
  const idxDiff = findValCol(['eddy_diffusivity', 'kh_m2s', 'diffusion']);
  const idxSuzukiA = findValCol(['suzuki_a', 'ads_suzuki']);
  const idxFtt = findValCol(['ftt_sec', 'fall_time_threshold', 'ftt']);
  const idxTemp = findValCol(['magma_temp', 'temp_c']);
  const idxGas = findValCol(['gas_wt', 'gas_pct', 'gas_fraction']);
  const idxAgg = findValCol(['wet_agg', 'aggregation']);
  const idxRh = findValCol(['rh_pct', 'humidity_pct', 'rel_humidity', 'humidity']);
  const idxPrecip = findValCol(['precip_mm_hr', 'rain_mm_hr', 'precip', 'rainfall']);
  const idxPdcPct = findValCol(['pdc_collapse', 'pdc_pct', 'pdc_frac', 'pdc']);
  const idxPdcMu = findValCol(['pdc_mu', 'pdc_friction', 'basal_friction']);

  const timeHeader = headers[idxTime];
  let baseDateMs: number | null = null;
  const keyframes: TimeSeriesKeyframe[] = [];

  const getOptNum = (cols: string[], idx: number): number | undefined => {
    if (idx < 0 || idx >= cols.length || cols[idx] === '') return undefined;
    const n = Number(cols[idx]);
    return Number.isFinite(n) ? n : undefined;
  };

  for (let i = 1; i < lines.length; i++) {
    const cols = splitRow(lines[i]);
    if (cols.length <= idxTime) continue;

    const parsedT = parseTimestampToken(cols[idxTime], timeHeader);
    let timeMin: number;
    if (parsedT.numeric !== undefined) {
      timeMin = parsedT.numeric;
    } else if (parsedT.dateMs !== undefined) {
      if (baseDateMs === null) baseDateMs = parsedT.dateMs;
      timeMin = (parsedT.dateMs - baseDateMs) / 60000;
    } else {
      continue;
    }

    keyframes.push({
      timeMin,
      columnHeightKm: getOptNum(cols, idxH),
      massEruptionRate: getOptNum(cols, idxMer),
      meanPhi: getOptNum(cols, idxPhi),
      windSpeedMs: getOptNum(cols, idxWs),
      windDirectionDeg: getOptNum(cols, idxWd),
      windShearDeg: getOptNum(cols, idxShear),
      eddyDiffusivityM2S: getOptNum(cols, idxDiff),
      adsSuzukiA: getOptNum(cols, idxSuzukiA),
      adsFallTimeThresholdSec: getOptNum(cols, idxFtt),
      magmaTempC: getOptNum(cols, idxTemp),
      gasMassFractionPct: getOptNum(cols, idxGas),
      wetAggregationPct: getOptNum(cols, idxAgg),
      ambientRelHumidityPct: getOptNum(cols, idxRh),
      precipitationRateMmHr: getOptNum(cols, idxPrecip),
      pdcCollapseFractionPct: getOptNum(cols, idxPdcPct),
      pdcBasalFriction: getOptNum(cols, idxPdcMu),
      dColumnHeightKmPerMin: getOptNum(cols, idxRateH),
      dMerPerMin: getOptNum(cols, idxRateMer),
      dWindSpeedMsPerMin: getOptNum(cols, idxRateWs),
      dWindDirDegPerMin: getOptNum(cols, idxRateWd),
      dWindShearDegPerMin: getOptNum(cols, idxRateShear),
    });
  }

  return finalizeTimeSeries(fileName, 'CSV/Table', keyframes);
}

export async function parseTimeSeriesFile(file: File): Promise<LoadedTimeSeries> {
  const text = await file.text();
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.json') || text.trim().startsWith('[') || text.trim().startsWith('{')) {
    return parseJsonTimeSeries(text, file.name);
  }
  return parseTableTimeSeries(text, file.name);
}

/**
 * Generates a realistic downloadable sample time-variable CSV template tailored
 * to the active Philippine volcano, including explicit rate-of-change (d/dt) columns.
 */
export function buildSampleTimeSeriesCsv(
  preset: VolcanoPreset,
  durations: SimulationDurationConfig
): string {
  const erup = Math.max(30, durations.eruptionDurationMin);
  const sim = Math.max(erup + 30, durations.simulationDurationMin);
  const p = preset.params;

  const t1 = Math.round(erup * 0.15);
  const t2 = Math.round(erup * 0.45);
  const t3 = Math.round(erup * 0.78);
  const t4 = Math.round(erup);
  const t5 = Math.round(sim);

  const wd1 = normalizeDeg(p.windDirectionDeg - 12);
  const wd2 = normalizeDeg(p.windDirectionDeg);
  const wd3 = normalizeDeg(p.windDirectionDeg + 18);
  const wd4 = normalizeDeg(p.windDirectionDeg + 32);
  const wd5 = normalizeDeg(p.windDirectionDeg + 40);

  const climacticPdcByVolcano: Record<string, number> = {
    pinatubo: 45,
    'hibok-hibok': 35,
    taal: 22,
    mayon: 18,
    kanlaon: 12,
    bulusan: 8,
  };
  const peakPdcPct = climacticPdcByVolcano[preset.id] ?? 20;

  const rows = [
    '# TephraPH WebGL Time-Variable Forcing Schedule',
    `# Volcano: ${preset.name} | Units: time_min (min), column_height_km (km), mer (x1e7 kg/s), wind_speed_ms (m/s), wind_dir_deg (deg), pdc_pct (0..100%)`,
    '# PDC flows initiate during the climactic phase (pdc_pct = 0 during vent opening & post-eruption).',
    'time_min,column_height_km,d_column_height_per_min,mer,d_mer_per_min,wind_speed_ms,d_wind_speed_per_min,wind_dir_deg,d_wind_dir_per_min,wind_shear_deg,d_wind_shear_per_min,pdc_pct,pdc_mu',
    `0,${(p.columnHeightKm * 0.35).toFixed(1)},0.35,${(p.massEruptionRate * 0.3).toFixed(2)},0.08,${(p.windSpeedMs * 0.85).toFixed(1)},0.08,${wd1.toFixed(1)},0.35,${p.windShearDeg.toFixed(1)},0.05,0,${p.pdcBasalFriction.toFixed(3)}`,
    `${t1},${(p.columnHeightKm * 0.85).toFixed(1)},0.18,${(p.massEruptionRate * 0.9).toFixed(2)},0.04,${p.windSpeedMs.toFixed(1)},0.10,${wd2.toFixed(1)},0.45,${(p.windShearDeg + 5).toFixed(1)},0.10,0,${p.pdcBasalFriction.toFixed(3)}`,
    `${t2},${(p.columnHeightKm * 1.15).toFixed(1)},0.00,${(p.massEruptionRate * 1.25).toFixed(2)},0.00,${(p.windSpeedMs * 1.2).toFixed(1)},0.02,${wd3.toFixed(1)},0.30,${(p.windShearDeg + 12).toFixed(1)},0.05,${peakPdcPct},${p.pdcBasalFriction.toFixed(3)}`,
    `${t3},${(p.columnHeightKm * 0.72).toFixed(1)},-0.22,${(p.massEruptionRate * 0.55).toFixed(2)},-0.06,${(p.windSpeedMs * 1.05).toFixed(1)},-0.06,${wd4.toFixed(1)},0.20,${(p.windShearDeg + 8).toFixed(1)},-0.08,${Math.round(peakPdcPct * 0.35)},${p.pdcBasalFriction.toFixed(3)}`,
    `${t4},0.5,0.00,0.00,0.00,${(p.windSpeedMs * 0.9).toFixed(1)},-0.04,${wd5.toFixed(1)},0.10,${p.windShearDeg.toFixed(1)},0.00,0,${p.pdcBasalFriction.toFixed(3)}`,
    `${t5},0.5,0.00,0.00,0.00,${(p.windSpeedMs * 0.78).toFixed(1)},0.00,${wd5.toFixed(1)},0.00,${p.windShearDeg.toFixed(1)},0.00,0,${p.pdcBasalFriction.toFixed(3)}`,
  ];

  return rows.join('\n');
}
