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
  /** Plume radius at LNB (km) */
  lnbRadiusKm: number;
  /** Costa et al. (2013) umbrella radial velocity coefficient: u_r(r) = coeff / sqrt(r) [m^(3/2)/s] */
  umbrellaCoeffM32S: number;
  /** Characteristic radial gravity-current umbrella velocity scale at LNB edge (km/min) */
  umbrellaVelocityKmMin: number;
  /** Characteristic umbrella spreading radius scale (km) */
  umbrellaRadiusKm: number;
  /** Solved vertical profile from vent to plume top */
  nodes: PlumeProfileNode[];
}

const tmpWind = new THREE.Vector3();

/**
 * 1D Bent-Over Hot-Gas Buoyant Volcanic Plume Solver
 * (Morton-Taylor-Turner 1956; Woods 1988; Bursik 2001; Woodhouse et al. 2013).
 *
 * Integrates along the bent plume centerline arc length ds:
 *  - Mass conservation with radial + cross-wind entrainment: dMa/ds = 2*pi*r*rho_a*(alpha*|U - W_par| + beta*W_perp)
 *  - Vertical & horizontal momentum conservation: d(M*w)/ds = pi*r^2*g*(rho_a - rho_m), d(M*u_h)/ds = W_h * dMa/ds
 *  - Exact steady-flow thermal energy conservation (Woods 1988):
 *      M d(c_p T)/ds = (c_pa T_a - c_p T) dMa/ds - M g (rho_a/rho_m) dz/ds + 0.5 |U - W|^2 dMa/ds
 *  - Ideal-gas expansion of hot magmatic H2O vapor + entrained air under hydrostatic barometric pressure P_a(z).
 */
export function solveHotGasPlume(
  ventElevKmASL: number,
  params: SimulationParams,
  simMinutes: number,
  useNaturalGusts: boolean,
  ventXKm = 0,
  ventZKm = 0
): PlumeSolution {
  const merKgS = Math.max(1e5, params.massEruptionRate * 1e7);
  const magmaTempK = params.magmaTempC + 273.15;
  const gasFrac0 = THREE.MathUtils.clamp(params.gasMassFractionPct / 100, 0.005, 0.15);
  const atm0 = sampleTropicalAtmosphere(ventElevKmASL);

  // Pressure-balanced vent mixture density via Ideal Gas Law (volcanic H2O vapor + solid pyroclasts)
  const rhoGas0 = atm0.pressurePa / (R_WATER_VAPOR * magmaTempK);
  const rhoMix0 = 1.0 / ((1.0 - gasFrac0) / RHO_SOLID_MAGMA + gasFrac0 / rhoGas0);

  // Decompressed vent exit velocity: dusty-gas sound speed c_s = sqrt(n0 * R_v * T0 * gamma_eff)
  // multiplied by a moderate decompression Mach factor (~1.45x, Kieffer 1981 / Woods 1988; ~65-275 m/s)
  const cp0 = (1.0 - gasFrac0) * CP_SILICATE_ASH + gasFrac0 * CP_WATER_VAPOR;
  const gammaEff = 1.0 + (gasFrac0 * R_WATER_VAPOR) / Math.max(1.0, cp0 - gasFrac0 * R_WATER_VAPOR);
  const dustySoundSpeed = Math.sqrt(gasFrac0 * R_WATER_VAPOR * magmaTempK * gammaEff);
  let w = THREE.MathUtils.clamp(1.45 * dustySoundSpeed, 65, 275);
  let ux = 0;
  let uz = 0;
  let uMag = w;

  // Mass conservation at vent: MER = pi * r0^2 * rho_mix0 * u0
  let r = Math.sqrt(merKgS / (Math.PI * rhoMix0 * uMag)); // meters

  // Track conserved component mass fluxes (kg/s)
  const solidFlux = merKgS * (1.0 - gasFrac0);
  const vaporFlux = merKgS * gasFrac0;
  let airFlux = 0;

  let tempK = magmaTempK;
  let zKm = ventElevKmASL;
  let offsetXKm = 0;
  let offsetZKm = 0;

  const maxSteps = 4000;
  const alphaRadial = 0.09; // Morton-Taylor-Turner / Woods (1988) radial entrainment coefficient
  const betaWind = 0.5; // Cross-wind entrainment coefficient (Bursik 2001; Woodhouse et al. 2013)

  const nodes: PlumeProfileNode[] = [];
  let lastRecordedZ = -1e9;
  let everBuoyant = false;
  let lnbKmASL = ventElevKmASL + 1.0;
  let lnbRadiusM = r;
  let lnbVolFluxM3S = merKgS / rhoMix0;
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

    // Ideal Gas Law bulk mixture density at local hydrostatic barometric pressure P_a(z)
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
      lnbRadiusM = r;
      lnbVolFluxM3S = totalFlux / Math.max(1e-5, rhoMix);
      foundLnb = true;
    }

    // Record compact altitude nodes (~every 180 m) for fast interpolation in simulation.ts
    if (step === 0 || zKm - lastRecordedZ >= 0.18 || w <= 1.5 || zKm >= 48.0) {
      nodes.push({
        zKmASL: zKm,
        radiusKm: r / 1000.0,
        velMs: w,
        tempK,
        ambientTempK: atm.tempK,
        rhoMixKgM3: rhoMix,
        rhoAirKgM3: atm.densityKgM3,
        buoyancyAccelMs2: buoyancyAccel,
        centerOffsetXKm: offsetXKm,
        centerOffsetZKm: offsetZKm,
      });
      lastRecordedZ = zKm;
    }

    if (w <= 1.5 || zKm >= 48.0) break;

    // Adaptive arc-length step resolves narrow vents accurately (ds ~ 0.35*r, clamped 5..45 m)
    const dsM = THREE.MathUtils.clamp(r * 0.35, 5.0, 45.0);

    // Ambient 3D WRF wind vector at bent plume centerline world (x, z) and true altitude zKm (km/min -> m/s)
    sampleWindVectorKmPerMin(
      zKm,
      simMinutes,
      params,
      tmpWind,
      useNaturalGusts,
      ventXKm + offsetXKm,
      ventZKm + offsetZKm
    );
    const wx = tmpWind.x / 0.06;
    const wy = tmpWind.y / 0.06;
    const wz = tmpWind.z / 0.06;
    const windSpeedSq = wx * wx + wz * wz;

    // Decompose ambient wind into components parallel and perpendicular to bent plume axis
    const invUMag = 1.0 / Math.max(1e-3, uMag);
    const wPar = (ux * wx + uz * wz) * invUMag;
    const wPerp = Math.sqrt(Math.max(0, windSpeedSq - wPar * wPar));

    // 1. Air entrainment mass flux increment along arc length ds (Hewett 1971 / Bursik 2001 / Woodhouse 2013)
    const uEntrain = alphaRadial * Math.abs(uMag - wPar) + betaWind * wPerp;
    const dAirFlux = 2.0 * Math.PI * r * atm.densityKgM3 * uEntrain * dsM;

    // Centerline geometry step
    const dzM = w * invUMag * dsM;
    const dxM = ux * invUMag * dsM;
    const dzHorizM = uz * invUMag * dsM;

    // 2. Exact Woods (1988) steady-flow thermal energy conservation:
    //    M d(c_p T) = (c_pa T_a - c_p T) dMa - M g (rho_a/rho_m) dz + 0.5 |U - W|^2 dMa
    const nextTotalFlux = totalFlux + dAirFlux;
    const nextCpMix =
      (solidFlux * CP_SILICATE_ASH +
        vaporFlux * CP_WATER_VAPOR +
        (airFlux + dAirFlux) * CP_DRY_AIR) /
      nextTotalFlux;

    const dvx = ux - wx;
    const dvz = uz - wz;
    const relVelSq = dvx * dvx + dvz * dvz + w * w;

    const mixedEnthalpy = totalFlux * cpMix * tempK + dAirFlux * CP_DRY_AIR * atm.tempK;
    const expansionWork = totalFlux * GRAVITY * (atm.densityKgM3 / rhoMix) * dzM;
    const keDissipation = 0.5 * relVelSq * dAirFlux;
    tempK = Math.max(50.0, (mixedEnthalpy - expansionWork + keDissipation) / (nextTotalFlux * nextCpMix));

    // 3. Vertical & horizontal momentum conservation along arc length ds (including entrained WRF vertical wind wy)
    const buoyantForcePerM = Math.PI * r * r * GRAVITY * (atm.densityKgM3 - rhoMix);
    const wNext = (totalFlux * w + buoyantForcePerM * dsM + wy * dAirFlux) / nextTotalFlux;
    const uxNext = (totalFlux * ux + wx * dAirFlux) / nextTotalFlux;
    const uzNext = (totalFlux * uz + wz * dAirFlux) / nextTotalFlux;

    // Advance state
    airFlux += dAirFlux;
    zKm += dzM / 1000.0;
    offsetXKm += dxM / 1000.0;
    offsetZKm += dzHorizM / 1000.0;

    if (wNext <= 1.5) {
      w = 0;
      const apexAtm = sampleTropicalAtmosphere(zKm);
      const apexGasFlux = vaporFlux + airFlux;
      const apexGasFrac = apexGasFlux / nextTotalFlux;
      const apexRGas = (vaporFlux * R_WATER_VAPOR + airFlux * R_DRY_AIR) / Math.max(1e-6, apexGasFlux);
      const apexRhoMix =
        1.0 /
        ((1.0 - apexGasFrac) / RHO_SOLID_MAGMA +
          (apexGasFrac * apexRGas * tempK) / apexAtm.pressurePa);
      nodes.push({
        zKmASL: zKm,
        radiusKm: r / 1000.0,
        velMs: 0,
        tempK,
        ambientTempK: apexAtm.tempK,
        rhoMixKgM3: apexRhoMix,
        rhoAirKgM3: apexAtm.densityKgM3,
        buoyancyAccelMs2: (GRAVITY * (apexAtm.densityKgM3 - apexRhoMix)) / apexRhoMix,
        centerOffsetXKm: offsetXKm,
        centerOffsetZKm: offsetZKm,
      });
      break;
    }

    w = wNext;
    ux = uxNext;
    uz = uzNext;
    uMag = Math.sqrt(ux * ux + uz * uz + w * w);

    // Recompute plume radius from mass continuity along bent axis: M_next = pi * r^2 * rho_next * U
    const nextAtm = sampleTropicalAtmosphere(zKm);
    const nextGasFlux = vaporFlux + airFlux;
    const nextGasFrac = nextGasFlux / nextTotalFlux;
    const nextRGas = (vaporFlux * R_WATER_VAPOR + airFlux * R_DRY_AIR) / Math.max(1e-6, nextGasFlux);
    const nextRhoMix =
      1.0 /
      ((1.0 - nextGasFrac) / RHO_SOLID_MAGMA +
        (nextGasFrac * nextRGas * tempK) / nextAtm.pressurePa);
    r = Math.sqrt(nextTotalFlux / (Math.PI * nextRhoMix * Math.max(1.0, uMag)));
  }

  const topKmASL = nodes[nodes.length - 1]?.zKmASL ?? ventElevKmASL + 1;
  const isCollapsing = !everBuoyant;
  const colAboveVent = Math.max(0.5, topKmASL - ventElevKmASL);

  if (!foundLnb) {
    lnbKmASL = isCollapsing
      ? ventElevKmASL + colAboveVent * 0.5
      : ventElevKmASL + colAboveVent * 0.78;
    const fallbackNode =
      nodes.find((nd) => nd.zKmASL >= lnbKmASL) ?? nodes[Math.max(0, nodes.length - 2)];
    if (fallbackNode) {
      lnbRadiusM = fallbackNode.radiusKm * 1000.0;
      lnbVolFluxM3S =
        Math.PI * lnbRadiusM * lnbRadiusM * Math.max(5.0, fallbackNode.velMs);
    }
  }

  // Costa et al. (2013) / Sparks et al. (1997) gravity-current umbrella spreading:
  //   R(t) = (3 * lambda * N * Q / (2 * pi))^(1/3) * t^(2/3)
  //   u_r(r) = (2/3) * (3 * lambda * N * Q / (2 * pi))^(1/2) * r^(-1/2)  [m/s]
  const lnbAtm = sampleTropicalAtmosphere(lnbKmASL);
  const lambdaUmbrella = 0.2; // Empirical gravity-current Froude constant (Costa et al. 2013)
  const kUmb = (3.0 * lambdaUmbrella * lnbAtm.bruntVaisalaN * Math.max(1e5, lnbVolFluxM3S)) / (2.0 * Math.PI);
  const umbrellaCoeffM32S = (2.0 / 3.0) * Math.sqrt(kUmb); // m^(3/2) / s

  const lnbRadiusKm = Math.max(0.25, lnbRadiusM / 1000.0);
  const vUmbEdgeMs = THREE.MathUtils.clamp(
    umbrellaCoeffM32S / Math.sqrt(Math.max(250.0, lnbRadiusM)),
    4.0,
    75.0
  );
  const umbrellaVelocityKmMin = vUmbEdgeMs * 0.06;

  // Characteristic umbrella spreading radius after ~15 min gravity-current intrusion
  const charRadiusKm = (Math.cbrt(kUmb) * Math.pow(900.0, 2.0 / 3.0)) / 1000.0;
  const umbrellaRadiusKm = THREE.MathUtils.clamp(charRadiusKm, 2.5, 34.0);

  return {
    ventElevKmASL,
    lnbKmASL,
    topKmASL,
    columnHeightAboveVentKm: colAboveVent,
    isCollapsing,
    collapseHeightAboveVentKm: isCollapsing ? colAboveVent : 0,
    lnbRadiusKm,
    umbrellaCoeffM32S,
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
