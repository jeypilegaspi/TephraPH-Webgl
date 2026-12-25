import * as THREE from 'three';
import {
  CP_DRY_AIR,
  CP_SILICATE_ASH,
  CP_WATER_VAPOR,
  GRAVITY,
  R_DRY_AIR,
  R_WATER_VAPOR,
  RHO_SOLID_MAGMA,
  sampleTropicalAtmosphere,
} from './atmosphere';
import { SimulationParams } from './types';
import { sampleWindVectorKmPerMin } from './windArrows';

export interface PlumeProfileNode {
  /** True altitude in km ASL */
  zKmASL: number;
  /** Plume radius in km */
  radiusKm: number;
  /** Vertical updraft speed in m/s */
  velMs: number;
  /** Bulk mixture temperature in K */
  tempK: number;
  /** Ambient air temperature in K */
  ambientTempK: number;
  /** Bulk mixture density in kg/m^3 */
  rhoMixKgM3: number;
  /** Ambient air density in kg/m^3 */
  rhoAirKgM3: number;
  /** Buoyant acceleration g * (rho_a - rho_m) / rho_m (m/s^2) */
  buoyancyAccelMs2: number;
  /** Cumulative wind-bent centerline offset (km) */
  centerOffsetXKm: number;
  centerOffsetZKm: number;
}

export interface PlumeSolution {
  ventElevKmASL: number;
  /** Level of Neutral Buoyancy (km ASL) where rho_mix == rho_air */
  lnbKmASL: number;
  /** Overshooting top height (km ASL) where vertical velocity reaches 0 */
  topKmASL: number;
  /** Column height above vent (km) */
  columnHeightAboveVentKm: number;
  /** True when dense gas-thrust jet loses upward momentum before becoming buoyant -> PDC collapse */
  isCollapsing: boolean;
  /** Collapse boil-over height above vent (km) if collapsing */
  collapseHeightAboveVentKm: number;
  /** Characteristic radial gravity-current umbrella velocity scale (km/min) */
  umbrellaVelocityKmMin: number;
  /** Characteristic umbrella spreading radius scale (km) */
  umbrellaRadiusKm: number;
  /** Solved vertical profile from vent to plume top */
  nodes: PlumeProfileNode[];
}

const tmpWind = new THREE.Vector3();

/**
 * 1D Morton-Taylor-Turner / Woods (1988) Hot-Gas Buoyant Volcanic Plume Solver.
 *
 * Integrates conservation of mass (with radial + cross-wind air entrainment),
 * vertical momentum (buoyancy + gravity), and thermal energy (adiabatic expansion +
 * ambient mixing) with Ideal Gas expansion of hot volcanic H2O + entrained air.
 */
export function solveHotGasPlume(
  ventElevKmASL: number,
  params: SimulationParams,
  simMinutes: number,
  useNaturalGusts: boolean
): PlumeSolution {
  const merKgS = Math.max(1e5, params.massEruptionRate * 1e7);
  const magmaTempK = params.magmaTempC + 273.15;
  const gasFrac0 = THREE.MathUtils.clamp(params.gasMassFractionPct / 100, 0.005, 0.15);
  const atm0 = sampleTropicalAtmosphere(ventElevKmASL);

  // Initial mixture density via Ideal Gas Law (volcanic H2O vapor + solid pyroclasts)
  const rhoGas0 = atm0.pressurePa / (R_WATER_VAPOR * magmaTempK);
  const rhoMix0 = 1.0 / ((1.0 - gasFrac0) / RHO_SOLID_MAGMA + gasFrac0 / rhoGas0);

  // Choked vent exit velocity scales physically with gas exsolution pressure & temperature
  // (Woods 1988: u0 ~ sqrt(n0 * R_v * T0 * gamma_eff), typically 90 - 260 m/s)
  let u = THREE.MathUtils.clamp(
    Math.sqrt(gasFrac0 * R_WATER_VAPOR * magmaTempK * 2.15),
    65,
    275
  );

  // Mass conservation at vent: MER = pi * r0^2 * rho_mix0 * u0
  let r = Math.sqrt(merKgS / (Math.PI * rhoMix0 * u)); // meters

  // Track conserved component mass fluxes (kg/s)
  const solidFlux = merKgS * (1.0 - gasFrac0);
  const vaporFlux = merKgS * gasFrac0;
  let airFlux = 0;

  let tempK = magmaTempK;
  let zKm = ventElevKmASL;
  let offsetXKm = 0;
  let offsetZKm = 0;

  const dzM = 180.0; // 180 m vertical integration steps
  const dzKm = dzM / 1000.0;
  const maxSteps = 250; // up to ~45 km above vent

  const alphaRadial = 0.095; // Morton-Taylor-Turner radial entrainment coefficient
  const betaWind = 0.42; // Cross-wind entrainment coefficient (Bursik 2001 / Mastin 2007)

  const nodes: PlumeProfileNode[] = [];
  let everBuoyant = false;
  let lnbKmASL = ventElevKmASL + 1.0;
  let foundLnb = false;
  let peakBuoyancyZ = ventElevKmASL;
  let maxBuoyancy = -1e9;

  for (let step = 0; step <= maxSteps; step++) {
    const atm = sampleTropicalAtmosphere(zKm);
    const totalFlux = solidFlux + vaporFlux + airFlux;

    // Effective gas constant & specific heat of the rising gas-ash mixture
    const totalGasFlux = vaporFlux + airFlux;
    const gasFrac = totalGasFlux / totalFlux;
    const rGas = (vaporFlux * R_WATER_VAPOR + airFlux * R_DRY_AIR) / Math.max(1e-6, totalGasFlux);
    const cpMix =
      (solidFlux * CP_SILICATE_ASH + vaporFlux * CP_WATER_VAPOR + airFlux * CP_DRY_AIR) /
      totalFlux;

    // Ideal Gas Law bulk mixture density
    const rhoMix =
      1.0 / ((1.0 - gasFrac) / RHO_SOLID_MAGMA + (gasFrac * rGas * tempK) / atm.pressurePa);
    const buoyancyAccel = (GRAVITY * (atm.densityKgM3 - rhoMix)) / rhoMix;

    if (buoyancyAccel > 0) {
      everBuoyant = true;
      if (buoyancyAccel > maxBuoyancy) {
        maxBuoyancy = buoyancyAccel;
        peakBuoyancyZ = zKm;
      }
    } else if (everBuoyant && !foundLnb && zKm > peakBuoyancyZ) {
      // Crossed from positive to negative buoyancy -> physical Level of Neutral Buoyancy!
      lnbKmASL = zKm;
      foundLnb = true;
    }

    // Wind vector at true altitude zKm (km/min -> m/s)
    sampleWindVectorKmPerMin(zKm, simMinutes, params, tmpWind, useNaturalGusts);
    const windSpeedMs = tmpWind.length() / 0.06;

    nodes.push({
      zKmASL: zKm,
      radiusKm: r / 1000.0,
      velMs: u,
      tempK,
      ambientTempK: atm.tempK,
      rhoMixKgM3: rhoMix,
      rhoAirKgM3: atm.densityKgM3,
      buoyancyAccelMs2: buoyancyAccel,
      centerOffsetXKm: offsetXKm,
      centerOffsetZKm: offsetZKm,
    });

    if (u <= 2.5 || zKm >= 46.0) break;

    // 1. Air entrainment mass flux increment (MTT radial + cross-wind bent-over entrainment)
    const uEntrain = alphaRadial * u + betaWind * windSpeedMs;
    const dAirFlux = 2.0 * Math.PI * r * atm.densityKgM3 * uEntrain * dzM;

    // 2. Thermal energy balance: mixing with cold ambient air + adiabatic cooling
    const nextTotalFlux = totalFlux + dAirFlux;
    const nextCpMix =
      (solidFlux * CP_SILICATE_ASH +
        vaporFlux * CP_WATER_VAPOR +
        (airFlux + dAirFlux) * CP_DRY_AIR) /
      nextTotalFlux;

    const mixedTemp =
      (totalFlux * cpMix * tempK + dAirFlux * CP_DRY_AIR * atm.tempK) /
      (nextTotalFlux * nextCpMix);
    const adiabaticDrop = (GRAVITY * dzM) / nextCpMix;
    tempK = Math.max(atm.tempK * 0.92, mixedTemp - adiabaticDrop);

    // 3. Momentum balance: d(M * u)/dz = pi * r^2 * g * (rho_a - rho_m)
    const momCurrent = totalFlux * u;
    const buoyantForcePerM = Math.PI * r * r * GRAVITY * (atm.densityKgM3 - rhoMix);
    const momNext = momCurrent + buoyantForcePerM * dzM;
    const uNext = momNext / nextTotalFlux;

    // 4. Centerline bending by horizontal cross-wind during ascent dt = dz / u
    const dtMin = dzM / Math.max(5.0, u) / 60.0;
    const bendCoeff = THREE.MathUtils.clamp(0.18 + 0.45 * (windSpeedMs / (windSpeedMs + u)), 0.15, 0.72);
    offsetXKm += tmpWind.x * dtMin * bendCoeff;
    offsetZKm += tmpWind.z * dtMin * bendCoeff;

    // Advance state
    airFlux += dAirFlux;
    zKm += dzKm;

    if (uNext <= 2.0) {
      u = 0;
      // Record final apex node
      nodes.push({
        zKmASL: zKm,
        radiusKm: r / 1000.0,
        velMs: 0,
        tempK,
        ambientTempK: atm.tempK,
        rhoMixKgM3: rhoMix,
        rhoAirKgM3: atm.densityKgM3,
        buoyancyAccelMs2: buoyancyAccel,
        centerOffsetXKm: offsetXKm,
        centerOffsetZKm: offsetZKm,
      });
      break;
    }

    u = uNext;
    // Recompute plume radius from mass continuity: M_next = pi * r^2 * rho_next * u
    const nextAtm = sampleTropicalAtmosphere(zKm);
    const nextGasFlux = vaporFlux + airFlux;
    const nextGasFrac = nextGasFlux / nextTotalFlux;
    const nextRGas = (vaporFlux * R_WATER_VAPOR + airFlux * R_DRY_AIR) / Math.max(1e-6, nextGasFlux);
    const nextRhoMix =
      1.0 / ((1.0 - nextGasFrac) / RHO_SOLID_MAGMA + (nextGasFrac * nextRGas * tempK) / nextAtm.pressurePa);
    r = Math.sqrt(nextTotalFlux / (Math.PI * nextRhoMix * u));
  }

  const topKmASL = nodes[nodes.length - 1]?.zKmASL ?? ventElevKmASL + 1;
  const isCollapsing = !everBuoyant;
  const colAboveVent = Math.max(0.5, topKmASL - ventElevKmASL);

  if (!foundLnb) {
    lnbKmASL = isCollapsing
      ? ventElevKmASL + colAboveVent * 0.5
      : ventElevKmASL + colAboveVent * 0.78;
  }

  // Gravity-current umbrella spreading velocity scales with (N * Q_umbrella)^(1/3) (Sparks et al. 1997 / Costa et al. 2013)
  const lnbAtm = sampleTropicalAtmosphere(lnbKmASL);
  const lnbNode =
    nodes.find((nd) => nd.zKmASL >= lnbKmASL) ?? nodes[Math.max(0, nodes.length - 2)];
  const volFluxM3S =
    lnbNode && lnbNode.rhoMixKgM3 > 0
      ? (Math.PI * Math.pow(lnbNode.radiusKm * 1000, 2) * Math.max(10, lnbNode.velMs))
      : 1e7;
  // Characteristic radial velocity scale (m/s -> km/min)
  const vUmbMs = THREE.MathUtils.clamp(
    0.45 * Math.pow(lnbAtm.bruntVaisalaN * volFluxM3S, 0.25),
    10,
    55
  );
  const umbrellaVelocityKmMin = vUmbMs * 0.06;
  const umbrellaRadiusKm = THREE.MathUtils.clamp(
    1.8 + colAboveVent * 0.45 * Math.pow(merKgS / 2.5e7, 0.22),
    2.5,
    24.0
  );

  return {
    ventElevKmASL,
    lnbKmASL,
    topKmASL,
    columnHeightAboveVentKm: colAboveVent,
    isCollapsing,
    collapseHeightAboveVentKm: isCollapsing ? colAboveVent : 0,
    umbrellaVelocityKmMin,
    umbrellaRadiusKm,
    nodes,
  };
}

/**
 * Samples solved 1D hot-gas plume properties at any altitude zKmASL by linear interpolation.
 */
export function samplePlumeNodeAtAltitude(
  solution: PlumeSolution,
  zKmASL: number
): PlumeProfileNode {
  const nodes = solution.nodes;
  if (nodes.length === 0) {
    return {
      zKmASL,
      radiusKm: 0.5,
      velMs: 40,
      tempK: 600,
      ambientTempK: 280,
      rhoMixKgM3: 1.0,
      rhoAirKgM3: 1.1,
      buoyancyAccelMs2: 1.0,
      centerOffsetXKm: 0,
      centerOffsetZKm: 0,
    };
  }
  if (zKmASL <= nodes[0].zKmASL) return nodes[0];
  const last = nodes[nodes.length - 1];
  if (zKmASL >= last.zKmASL) return last;

  for (let i = 0; i < nodes.length - 1; i++) {
    const a = nodes[i];
    const b = nodes[i + 1];
    if (zKmASL >= a.zKmASL && zKmASL <= b.zKmASL) {
      const f = (zKmASL - a.zKmASL) / Math.max(1e-6, b.zKmASL - a.zKmASL);
      return {
        zKmASL,
        radiusKm: a.radiusKm + (b.radiusKm - a.radiusKm) * f,
        velMs: a.velMs + (b.velMs - a.velMs) * f,
        tempK: a.tempK + (b.tempK - a.tempK) * f,
        ambientTempK: a.ambientTempK + (b.ambientTempK - a.ambientTempK) * f,
        rhoMixKgM3: a.rhoMixKgM3 + (b.rhoMixKgM3 - a.rhoMixKgM3) * f,
        rhoAirKgM3: a.rhoAirKgM3 + (b.rhoAirKgM3 - a.rhoAirKgM3) * f,
        buoyancyAccelMs2: a.buoyancyAccelMs2 + (b.buoyancyAccelMs2 - a.buoyancyAccelMs2) * f,
        centerOffsetXKm: a.centerOffsetXKm + (b.centerOffsetXKm - a.centerOffsetXKm) * f,
        centerOffsetZKm: a.centerOffsetZKm + (b.centerOffsetZKm - a.centerOffsetZKm) * f,
      };
    }
  }
  return last;
}
