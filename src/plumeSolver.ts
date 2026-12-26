import * as THREE from 'three';
import {
  computeSaturationVaporPressurePa,
  CP_DRY_AIR,
  CP_ICE,
  CP_LIQUID_WATER,
  CP_SILICATE_ASH,
  CP_WATER_VAPOR,
  EPSILON_MOIST,
  GRAVITY,
  LATENT_HEAT_FUSION,
  LATENT_HEAT_VAPOR,
  R_DRY_AIR,
  R_WATER_VAPOR,
  RHO_ICE,
  RHO_LIQUID_WATER,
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
  /** Ambient moist air density in kg/m^3 */
  rhoAirKgM3: number;
  /** Buoyant acceleration g * (rho_a - rho_m) / rho_m (m/s^2) */
  buoyancyAccelMs2: number;
  /** Cumulative wind-bent centerline offset (km) */
  centerOffsetXKm: number;
  centerOffsetZKm: number;
  /** Condensed liquid water mass fraction in plume (g/kg) */
  liquidWaterGKg: number;
  /** Frozen ice mass fraction in plume (g/kg) */
  iceWaterGKg: number;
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
  /** Altitude where plume water vapor first condenses (km ASL), or null if dry/unsaturated */
  condensationLevelKmASL: number | null;
  /** Peak condensed liquid water content in rising column (g/kg) */
  peakLiquidWaterGKg: number;
  /** Peak frozen ice water content in upper column (g/kg) */
  peakIceWaterGKg: number;
  /** FPLUME moisture-driven wet-aggregation availability factor (0..1) */
  fplumeWetAggFactor: number;
  /** Solved vertical profile from vent to plume top */
  nodes: PlumeProfileNode[];
}

const tmpWind = new THREE.Vector3();

/**
 * Computes FPLUME-style bulk mixture density (kg/m^3) including solid silicate ash,
 * condensed liquid water droplets, ice crystals, water vapor, and entrained dry air.
 */
function computeMoistMixtureDensity(
  solidFlux: number,
  dryAirFlux: number,
  vaporFlux: number,
  liquidFlux: number,
  iceFlux: number,
  tempK: number,
  pressurePa: number
): number {
  const totalFlux = Math.max(1e-6, solidFlux + dryAirFlux + vaporFlux + liquidFlux + iceFlux);
  const gasFlux = dryAirFlux + vaporFlux;
  const nSolid = solidFlux / totalFlux;
  const nLiq = liquidFlux / totalFlux;
  const nIce = iceFlux / totalFlux;
  const nGas = gasFlux / totalFlux;
  const rGas =
    gasFlux > 1e-6
      ? (vaporFlux * R_WATER_VAPOR + dryAirFlux * R_DRY_AIR) / gasFlux
      : R_DRY_AIR;
  return (
    1.0 /
    (nSolid / RHO_SOLID_MAGMA +
      nLiq / RHO_LIQUID_WATER +
      nIce / RHO_ICE +
      (nGas * rGas * tempK) / Math.max(10.0, pressurePa))
  );
}

/**
 * 1D Bent-Over Moist Hot-Gas Buoyant Volcanic Plume Solver (FPLUME-1.0 / Plumeria / Woods 1988)
 * (Morton-Taylor-Turner 1956; Woods 1988; Bursik 2001; Mastin 2007; Woodhouse et al. 2013;
 *  Folch et al. 2016 FPLUME-1.0).
 *
 * Integrates conservation of mass, 3D momentum, water phases (vapor/liquid/ice), and thermal energy
 * along the bent plume centerline arc length ds:
 *  - Moist air entrainment: dMa/ds = 2*pi*r*rho_a(z,RH)*(alpha*|U - W_par| + beta*W_perp),
 *    entraining both dry air (1 - q_a) and ambient tropical water vapor (q_a)
 *  - FPLUME water phase equilibrium & latent heat release (L_v condensation, L_f freezing,
 *    L_s deposition across 253.15–273.15 K mixed-phase zone) boosting column buoyancy in humid air
 *  - Ideal-gas + multiphase bulk density & hydrostatic expansion work under P_a(z).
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
  const moistEnabled = params.fplumeMoistThermodynamics !== false;
  const surfaceRhPct = moistEnabled
    ? THREE.MathUtils.clamp(params.ambientRelHumidityPct ?? 0, 0, 100)
    : 0;
  const atm0 = sampleTropicalAtmosphere(ventElevKmASL, surfaceRhPct);

  // Pressure-balanced vent mixture density via Ideal Gas Law (volcanic H2O vapor + solid pyroclasts)
  const rhoGas0 = atm0.pressurePa / (R_WATER_VAPOR * magmaTempK);
  const rhoMix0 = 1.0 / ((1.0 - gasFrac0) / RHO_SOLID_MAGMA + gasFrac0 / rhoGas0);

  // Decompressed vent exit velocity: dusty-gas sound speed c_s = sqrt(n0 * R_v * T0 * gamma_eff)
  const cp0 = (1.0 - gasFrac0) * CP_SILICATE_ASH + gasFrac0 * CP_WATER_VAPOR;
  const gammaEff = 1.0 + (gasFrac0 * R_WATER_VAPOR) / Math.max(1.0, cp0 - gasFrac0 * R_WATER_VAPOR);
  const dustySoundSpeed = Math.sqrt(gasFrac0 * R_WATER_VAPOR * magmaTempK * gammaEff);
  let w = THREE.MathUtils.clamp(1.45 * dustySoundSpeed, 65, 275);
  let ux = 0;
  let uz = 0;
  let uMag = w;

  // Mass conservation at vent: MER = pi * r0^2 * rho_mix0 * u0
  let r = Math.sqrt(merKgS / (Math.PI * rhoMix0 * uMag)); // meters

  // Track conserved component mass fluxes (kg/s) — FPLUME multiphase water budget
  const solidFlux = merKgS * (1.0 - gasFrac0);
  let dryAirFlux = 0;
  let vaporFlux = merKgS * gasFrac0;
  let liquidFlux = 0;
  let iceFlux = 0;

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

  // FPLUME moisture & condensation diagnostics
  let condensationLevelKmASL: number | null = null;
  let peakLiquidWaterGKg = 0;
  let peakIceWaterGKg = 0;

  for (let step = 0; step <= maxSteps; step++) {
    const atm = sampleTropicalAtmosphere(zKm, surfaceRhPct);
    const totalFlux = solidFlux + dryAirFlux + vaporFlux + liquidFlux + iceFlux;

    const cpMix =
      (solidFlux * CP_SILICATE_ASH +
        dryAirFlux * CP_DRY_AIR +
        vaporFlux * CP_WATER_VAPOR +
        liquidFlux * CP_LIQUID_WATER +
        iceFlux * CP_ICE) /
      totalFlux;

    const rhoMix = computeMoistMixtureDensity(
      solidFlux,
      dryAirFlux,
      vaporFlux,
      liquidFlux,
      iceFlux,
      tempK,
      atm.pressurePa
    );
    const buoyancyAccel = (GRAVITY * (atm.densityKgM3 - rhoMix)) / rhoMix;

    const liqGKg = (liquidFlux / totalFlux) * 1000.0;
    const iceGKg = (iceFlux / totalFlux) * 1000.0;
    if (liqGKg > peakLiquidWaterGKg) peakLiquidWaterGKg = liqGKg;
    if (iceGKg > peakIceWaterGKg) peakIceWaterGKg = iceGKg;
    if (condensationLevelKmASL === null && (liqGKg + iceGKg) > 0.05) {
      condensationLevelKmASL = zKm;
    }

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
        liquidWaterGKg: liqGKg,
        iceWaterGKg: iceGKg,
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

    // 1. Moist air entrainment mass flux increment along arc length ds (Bursik 2001 / FPLUME)
    const uEntrain = alphaRadial * Math.abs(uMag - wPar) + betaWind * wPerp;
    const dAirFlux = 2.0 * Math.PI * r * atm.densityKgM3 * uEntrain * dsM;
    const dDryAir = dAirFlux * (1.0 - atm.specificHumidityKgKg);
    const dAmbVapor = dAirFlux * atm.specificHumidityKgKg;

    // Centerline geometry step
    const dzM = w * invUMag * dsM;
    const dxM = ux * invUMag * dsM;
    const dzHorizM = uz * invUMag * dsM;

    // 2. Steady-flow thermal energy conservation (Woods 1988 / Mastin 2007 / FPLUME)
    const nextDryAirFlux = dryAirFlux + dDryAir;
    let nextVaporFlux = vaporFlux + dAmbVapor;
    let nextLiquidFlux = liquidFlux;
    let nextIceFlux = iceFlux;
    const nextTotalFlux = solidFlux + nextDryAirFlux + nextVaporFlux + nextLiquidFlux + nextIceFlux;

    const nextCpBase =
      (solidFlux * CP_SILICATE_ASH +
        nextDryAirFlux * CP_DRY_AIR +
        nextVaporFlux * CP_WATER_VAPOR +
        nextLiquidFlux * CP_LIQUID_WATER +
        nextIceFlux * CP_ICE) /
      nextTotalFlux;

    const dvx = ux - wx;
    const dvz = uz - wz;
    const relVelSq = dvx * dvx + dvz * dvz + w * w;

    const mixedEnthalpy = totalFlux * cpMix * tempK + dAirFlux * atm.cpAirJKgK * atm.tempK;
    const expansionWork = totalFlux * GRAVITY * (atm.densityKgM3 / rhoMix) * dzM;
    const keDissipation = 0.5 * relVelSq * dAirFlux;
    let nextTempK = Math.max(
      140.0,
      (mixedEnthalpy - expansionWork + keDissipation) / (nextTotalFlux * nextCpBase)
    );

    // 2b. FPLUME Water Phase Equilibrium & Latent Heat Release (Folch et al. 2016; Mastin 2007)
    //     Only triggers once plume cools below ~373 K so hot gas-thrust core stays pure vapor
    const nextZKm = zKm + dzM / 1000.0;
    const nextAtm = sampleTropicalAtmosphere(nextZKm, surfaceRhPct);

    if (moistEnabled && nextTempK < 373.15 && nextDryAirFlux > 1.0) {
      const totalWaterFlux = nextVaporFlux + nextLiquidFlux + nextIceFlux;
      // 3 damped saturation-adjustment iterations for exact self-consistent (T, M_v, M_l, M_i)
      for (let it = 0; it < 3; it++) {
        const esPa = computeSaturationVaporPressurePa(nextTempK);
        // Saturation vapor mass flux supported by dry air at (nextTempK, P_a)
        const maxSatVapor =
          esPa < nextAtm.pressurePa * 0.92
            ? (nextDryAirFlux * EPSILON_MOIST * esPa) / Math.max(50.0, nextAtm.pressurePa - esPa)
            : totalWaterFlux;

        const targetVapor = Math.min(totalWaterFlux, maxSatVapor);
        const condensedTotal = Math.max(0, totalWaterFlux - targetVapor);

        // FPLUME mixed-phase partitioning between 273.15 K (0 °C) and 253.15 K (-20 °C)
        const fracLiq = THREE.MathUtils.clamp((nextTempK - 253.15) / 20.0, 0, 1);
        const targetLiq = condensedTotal * fracLiq;
        const targetIce = condensedTotal * (1.0 - fracLiq);

        const dLiq = targetLiq - nextLiquidFlux;
        const dIce = targetIce - nextIceFlux;
        const dVap = targetVapor - nextVaporFlux;

        // Latent heat released (>0 on condensation/freezing, <0 on evaporation/melting):
        // Vapor -> Liquid releases L_v; Vapor -> Ice releases L_s; Liquid -> Ice releases L_f
        const latentReleaseW =
          -(dVap * LATENT_HEAT_VAPOR) + dIce * LATENT_HEAT_FUSION;

        const iterCp =
          (solidFlux * CP_SILICATE_ASH +
            nextDryAirFlux * CP_DRY_AIR +
            targetVapor * CP_WATER_VAPOR +
            targetLiq * CP_LIQUID_WATER +
            targetIce * CP_ICE) /
          nextTotalFlux;

        // Damped update prevents oscillation near saturation boundary
        const dTemp = latentReleaseW / (nextTotalFlux * iterCp);
        const damp = it === 0 ? 0.65 : 0.5;
        const appliedDTemp = THREE.MathUtils.clamp(dTemp * damp, -25.0, 25.0);
        nextTempK = Math.max(150.0, nextTempK + appliedDTemp);

        nextVaporFlux += dVap * damp;
        nextLiquidFlux += dLiq * damp;
        nextIceFlux += dIce * damp;

        // Guard exact water conservation
        const wSum = nextVaporFlux + nextLiquidFlux + nextIceFlux;
        if (wSum > 0) {
          const wScale = totalWaterFlux / wSum;
          nextVaporFlux *= wScale;
          nextLiquidFlux *= wScale;
          nextIceFlux *= wScale;
        }
        if (Math.abs(appliedDTemp) < 0.05) break;
      }
    }

    // 3. Vertical & horizontal momentum conservation along arc length ds (including entrained WRF vertical wind wy)
    const buoyantForcePerM = Math.PI * r * r * GRAVITY * (atm.densityKgM3 - rhoMix);
    const wNext = (totalFlux * w + buoyantForcePerM * dsM + wy * dAirFlux) / nextTotalFlux;
    const uxNext = (totalFlux * ux + wx * dAirFlux) / nextTotalFlux;
    const uzNext = (totalFlux * uz + wz * dAirFlux) / nextTotalFlux;

    // Advance state
    dryAirFlux = nextDryAirFlux;
    vaporFlux = nextVaporFlux;
    liquidFlux = nextLiquidFlux;
    iceFlux = nextIceFlux;
    tempK = nextTempK;
    zKm = nextZKm;
    offsetXKm += dxM / 1000.0;
    offsetZKm += dzHorizM / 1000.0;

    if (wNext <= 1.5) {
      w = 0;
      const apexRhoMix = computeMoistMixtureDensity(
        solidFlux,
        dryAirFlux,
        vaporFlux,
        liquidFlux,
        iceFlux,
        tempK,
        nextAtm.pressurePa
      );
      const apexLiqGKg = (liquidFlux / nextTotalFlux) * 1000.0;
      const apexIceGKg = (iceFlux / nextTotalFlux) * 1000.0;
      if (apexLiqGKg > peakLiquidWaterGKg) peakLiquidWaterGKg = apexLiqGKg;
      if (apexIceGKg > peakIceWaterGKg) peakIceWaterGKg = apexIceGKg;
      nodes.push({
        zKmASL: zKm,
        radiusKm: r / 1000.0,
        velMs: 0,
        tempK,
        ambientTempK: nextAtm.tempK,
        rhoMixKgM3: apexRhoMix,
        rhoAirKgM3: nextAtm.densityKgM3,
        buoyancyAccelMs2: (GRAVITY * (nextAtm.densityKgM3 - apexRhoMix)) / apexRhoMix,
        centerOffsetXKm: offsetXKm,
        centerOffsetZKm: offsetZKm,
        liquidWaterGKg: apexLiqGKg,
        iceWaterGKg: apexIceGKg,
      });
      break;
    }

    w = wNext;
    ux = uxNext;
    uz = uzNext;
    uMag = Math.sqrt(ux * ux + uz * uz + w * w);

    // Recompute plume radius from mass continuity along bent axis: M_next = pi * r^2 * rho_next * U
    const nextRhoMix = computeMoistMixtureDensity(
      solidFlux,
      dryAirFlux,
      vaporFlux,
      liquidFlux,
      iceFlux,
      tempK,
      nextAtm.pressurePa
    );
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

  // Costa et al. (2013) / Sparks et al. (1997) gravity-current umbrella spreading
  const lnbAtm = sampleTropicalAtmosphere(lnbKmASL, surfaceRhPct);
  const lambdaUmbrella = 0.2;
  const kUmb = (3.0 * lambdaUmbrella * lnbAtm.bruntVaisalaN * Math.max(1e5, lnbVolFluxM3S)) / (2.0 * Math.PI);
  const umbrellaCoeffM32S = (2.0 / 3.0) * Math.sqrt(kUmb);

  const lnbRadiusKm = Math.max(0.25, lnbRadiusM / 1000.0);
  const vUmbEdgeMs = THREE.MathUtils.clamp(
    umbrellaCoeffM32S / Math.sqrt(Math.max(250.0, lnbRadiusM)),
    4.0,
    75.0
  );
  const umbrellaVelocityKmMin = vUmbEdgeMs * 0.06;

  const charRadiusKm = (Math.cbrt(kUmb) * Math.pow(900.0, 2.0 / 3.0)) / 1000.0;
  const umbrellaRadiusKm = THREE.MathUtils.clamp(charRadiusKm, 2.5, 34.0);

  // FPLUME moisture-driven wet-aggregation availability (Costa et al. 2010 / Folch et al. 2016):
  // Liquid water coatings (strongest) + mixed-phase ice crystals promote ash aggregation
  const fplumeWetAggFactor = moistEnabled
    ? THREE.MathUtils.clamp((peakLiquidWaterGKg * 0.55 + peakIceWaterGKg * 0.18) / 2.2, 0.08, 1.0)
    : 1.0;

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
    condensationLevelKmASL,
    peakLiquidWaterGKg,
    peakIceWaterGKg,
    fplumeWetAggFactor,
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
      liquidWaterGKg: 0,
      iceWaterGKg: 0,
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
        liquidWaterGKg: a.liquidWaterGKg + (b.liquidWaterGKg - a.liquidWaterGKg) * f,
        iceWaterGKg: a.iceWaterGKg + (b.iceWaterGKg - a.iceWaterGKg) * f,
      };
    }
  }
  return last;
}
