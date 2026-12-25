import * as THREE from 'three';
import {
  DEPOSIT_GRID_RES,
  EffectiveSimState,
  SimulationParams,
  SimulationStats,
  WORLD_SIZE_KM,
} from './types';
import { VolcanicTerrain } from './terrain';
import { sampleWindVectorKmPerMin } from './windArrows';
import {
  computeClastDensityKgM3,
  computeTerminalVelocityMs,
  sampleTropicalAtmosphere,
} from './atmosphere';
import {
  PlumeSolution,
  samplePlumeNodeAtAltitude,
  solveHotGasPlume,
} from './plumeSolver';

export type SimStateResolver = (tMin: number) => EffectiveSimState;

const MAX_PARTICLES = 32000;
const HALF_WORLD = WORLD_SIZE_KM * 0.5;
const CELL_SIZE_M = (WORLD_SIZE_KM * 1000.0) / (DEPOSIT_GRID_RES - 1);
const CELL_AREA_M2 = CELL_SIZE_M * CELL_SIZE_M;

// Particle physical lifecycle states
const STATE_INACTIVE = 0;
const STATE_ASCENDING = 1; // 1D MTT/Woods hot-gas convective stem
const STATE_UMBRELLA = 2; // Neutral buoyancy gravity-current mushroom cap
const STATE_DISPERSING = 3; // 4D wind advection + 3-regime settling + Fickian diffusion
const STATE_PDC = 4; // Gravity-driven pyroclastic density current on column collapse
const STATE_DEPOSITED = 5;

const VERTEX_SHADER = /* glsl */ `
  uniform float uPixelRatio;

  attribute float aSize;
  attribute float aHeat;
  attribute float aPhi;
  attribute float aAlpha;
  attribute float aSeed;
  attribute float aHeightFrac;

  varying float vHeat;
  varying float vPhi;
  varying float vAlpha;
  varying float vSeed;
  varying float vHeightFrac;

  void main() {
    vHeat = aHeat;
    vPhi = aPhi;
    vAlpha = aAlpha;
    vSeed = aSeed;
    vHeightFrac = aHeightFrac;

    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    float dist = max(2.0, -mvPosition.z);
    gl_PointSize = clamp(aSize * uPixelRatio * (380.0 / dist), 2.0, 150.0 * uPixelRatio);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  varying float vHeat;
  varying float vPhi;
  varying float vAlpha;
  varying float vSeed;
  varying float vHeightFrac;

  void main() {
    if (vAlpha <= 0.01) discard;

    vec2 centered = gl_PointCoord - vec2(0.5);
    float ang = vSeed * 6.2831853;
    float cs = cos(ang);
    float sn = sin(ang);
    vec2 rotUv = vec2(
      centered.x * cs - centered.y * sn,
      centered.x * sn + centered.y * cs
    );

    float d0 = length(rotUv);
    float d1 = length(rotUv - vec2(0.14, 0.11));
    float d2 = length(rotUv - vec2(-0.15, 0.08));
    float d3 = length(rotUv - vec2(0.03, -0.14));

    float puff =
      smoothstep(0.49, 0.10, d0) * 0.56 +
      smoothstep(0.35, 0.05, d1) * 0.28 +
      smoothstep(0.34, 0.05, d2) * 0.26 +
      smoothstep(0.33, 0.05, d3) * 0.22;

    float alpha = clamp(puff, 0.0, 1.0) * smoothstep(0.5, 0.34, d0);
    if (alpha <= 0.015) discard;

    vec2 nxy = centered * 2.0;
    float nz = sqrt(max(0.0, 1.0 - dot(nxy, nxy)));
    vec3 normal = normalize(vec3(nxy.x, -nxy.y, nz));
    vec3 sunDir = normalize(vec3(0.48, 0.76, 0.44));
    float ndotl = dot(normal, sunDir) * 0.5 + 0.5;

    float billow = 0.88 + 0.16 * sin(rotUv.x * 16.0 + vSeed * 9.0) * cos(rotUv.y * 16.0 - vSeed * 7.0);

    float fineFactor = clamp((vPhi + 2.0) / 7.0, 0.0, 1.0);
    float altLight = clamp(vHeightFrac, 0.0, 1.0);

    vec3 shadowAsh = mix(vec3(0.12, 0.11, 0.12), vec3(0.24, 0.23, 0.25), fineFactor * 0.5 + altLight * 0.5);
    vec3 litAsh = mix(vec3(0.42, 0.39, 0.38), vec3(0.84, 0.80, 0.76), fineFactor * 0.45 + altLight * 0.55);

    vec3 ashColor = mix(shadowAsh, litAsh, smoothstep(0.18, 0.92, ndotl * billow));

    // Thermal incandescence tied directly to physical parcel temperature T_p (K)
    vec3 hotCore = vec3(1.0, 0.42, 0.08);
    float coreGlow = clamp(vHeat, 0.0, 1.0) * smoothstep(0.46, 0.04, d0);
    vec3 finalColor = mix(ashColor, hotCore, coreGlow);

    gl_FragColor = vec4(finalColor, alpha * vAlpha);
  }
`;

class Mulberry32 {
  private state: number;
  constructor(seed = 42026) {
    this.state = seed >>> 0;
  }
  public reset(seed = 42026): void {
    this.state = seed >>> 0;
  }
  public next(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  public gaussian(): number {
    const u1 = Math.max(1e-6, this.next());
    const u2 = this.next();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  }
}

export class Tephra4DSimulation {
  public readonly points: THREE.Points;
  public readonly depositGrid = new Float32Array(DEPOSIT_GRID_RES * DEPOSIT_GRID_RES);

  // Render buffer attributes
  private readonly positions = new Float32Array(MAX_PARTICLES * 3);
  private readonly sizes = new Float32Array(MAX_PARTICLES);
  private readonly heats = new Float32Array(MAX_PARTICLES);
  private readonly phis = new Float32Array(MAX_PARTICLES);
  private readonly alphas = new Float32Array(MAX_PARTICLES);
  private readonly seeds = new Float32Array(MAX_PARTICLES);
  private readonly heightFracs = new Float32Array(MAX_PARTICLES);

  // True physical particle coordinates & thermodynamic/clast state (independent of visual exaggeration!)
  private readonly physAltKmASL = new Float32Array(MAX_PARTICLES);
  private readonly states = new Uint8Array(MAX_PARTICLES);
  private readonly lnbAltKmASL = new Float32Array(MAX_PARTICLES);
  private readonly overshootAltKmASL = new Float32Array(MAX_PARTICLES);
  private readonly radialAngle = new Float32Array(MAX_PARTICLES);
  private readonly umbrellaTimeLeft = new Float32Array(MAX_PARTICLES);
  private readonly capCenterX = new Float32Array(MAX_PARTICLES);
  private readonly capCenterZ = new Float32Array(MAX_PARTICLES);
  private readonly diameterM = new Float32Array(MAX_PARTICLES);
  private readonly clastDensityKgM3 = new Float32Array(MAX_PARTICLES);
  private readonly isAggregated = new Uint8Array(MAX_PARTICLES);
  private readonly particleMassKg = new Float32Array(MAX_PARTICLES);
  private readonly pdcVelXKmMin = new Float32Array(MAX_PARTICLES);
  private readonly pdcVelZKmMin = new Float32Array(MAX_PARTICLES);
  private readonly ageMin = new Float32Array(MAX_PARTICLES);

  private readonly material: THREE.ShaderMaterial;
  private readonly rng = new Mulberry32();
  private readonly terrain: VolcanicTerrain;
  private readonly tmpWind = new THREE.Vector3();

  public simMinutes = 0;
  private ventElevKmASL = 2.2;
  private spawnCursor = 0;
  private spawnAccumulator = 0;
  private unspawnedMassKg = 0;
  private activeCount = 0;
  private depositedCount = 0;
  private maxDepositKgM2 = 0;
  private eruptedMassKg = 0;
  private depositedMassKg = 0;
  private lastPhaseLabel = 'Ready';
  private lastIntensity = 0;
  private lastPlumeSolution: PlumeSolution | null = null;
  public depositDirty = true;

  constructor(terrain: VolcanicTerrain) {
    this.terrain = terrain;
    this.ventElevKmASL = terrain.getVentElevationKmASL();

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    geometry.setAttribute('aSize', new THREE.BufferAttribute(this.sizes, 1));
    geometry.setAttribute('aHeat', new THREE.BufferAttribute(this.heats, 1));
    geometry.setAttribute('aPhi', new THREE.BufferAttribute(this.phis, 1));
    geometry.setAttribute('aAlpha', new THREE.BufferAttribute(this.alphas, 1));
    geometry.setAttribute('aSeed', new THREE.BufferAttribute(this.seeds, 1));
    geometry.setAttribute('aHeightFrac', new THREE.BufferAttribute(this.heightFracs, 1));

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
      },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });

    this.points = new THREE.Points(geometry, this.material);
    this.points.frustumCulled = false;
    this.reset();
  }

  public setPixelRatio(dpr: number): void {
    this.material.uniforms.uPixelRatio.value = dpr;
  }

  /**
   * Re-projects visual render Y coordinates when Vertical Exaggeration changes,
   * leaving all physical altitudes (physAltKmASL), trajectories, and deposits 100% untouched.
   */
  public syncTerrain(): void {
    this.ventElevKmASL = this.terrain.getVentElevationKmASL();
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const st = this.states[i];
      if (st === STATE_INACTIVE || st === STATE_DEPOSITED) continue;
      const idx3 = i * 3;
      const x = this.positions[idx3];
      const z = this.positions[idx3 + 2];
      this.positions[idx3 + 1] = this.terrain.altitudeKmASLToRenderY(x, z, this.physAltKmASL[i]);
    }
    (this.points.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
  }

  public reset(): void {
    this.ventElevKmASL = this.terrain.getVentElevationKmASL();
    this.simMinutes = 0;
    this.spawnCursor = 0;
    this.spawnAccumulator = 0;
    this.unspawnedMassKg = 0;
    this.activeCount = 0;
    this.depositedCount = 0;
    this.maxDepositKgM2 = 0;
    this.eruptedMassKg = 0;
    this.depositedMassKg = 0;
    this.rng.reset(42026);
    this.states.fill(STATE_INACTIVE);
    this.alphas.fill(0);
    this.depositGrid.fill(0);
    this.depositDirty = true;
    this.syncGeometry();
  }

  public getEruptionIntensity(): number {
    return this.lastIntensity;
  }

  public getPhaseLabel(): string {
    return this.lastPhaseLabel;
  }

  public getLastPlumeSolution(): PlumeSolution | null {
    return this.lastPlumeSolution;
  }

  public scrubTo(
    targetMinutes: number,
    maxSimMinutes: number,
    resolveState: SimStateResolver
  ): void {
    const clamped = THREE.MathUtils.clamp(targetMinutes, 0, Math.max(1, maxSimMinutes));
    this.reset();
    const fixedDt = clamped > 360 ? 0.5 : 0.25;
    let t = 0;
    while (t < clamped) {
      const step = Math.min(fixedDt, clamped - t);
      this.stepInternal(step, resolveState);
      t += step;
    }
    if (clamped === 0) {
      const s0 = resolveState(0);
      this.lastIntensity = s0.intensity;
      this.lastPhaseLabel = s0.phaseLabel;
      this.lastPlumeSolution = solveHotGasPlume(
        this.ventElevKmASL,
        s0.params,
        0,
        !s0.isTimeSeriesDriven
      );
    }
    this.syncGeometry();
  }

  public step(
    dtMinutes: number,
    maxSimMinutes: number,
    resolveState: SimStateResolver
  ): void {
    if (dtMinutes <= 0 || this.simMinutes >= maxSimMinutes) return;
    const capped = Math.min(dtMinutes, maxSimMinutes - this.simMinutes);
    const maxSubstep = 0.25;
    let remaining = capped;
    while (remaining > 1e-5) {
      const sub = Math.min(maxSubstep, remaining);
      this.stepInternal(sub, resolveState);
      remaining -= sub;
    }
    this.syncGeometry();
  }

  private stepInternal(dtMin: number, resolveState: SimStateResolver): void {
    this.simMinutes += dtMin;
    const dtSec = dtMin * 60.0;
    const state = resolveState(this.simMinutes);
    const params = state.params;
    const intensity = state.intensity;
    const useNaturalGusts = !state.isTimeSeriesDriven;
    this.lastIntensity = intensity;

    // 1. Solve 1D Morton-Taylor-Turner / Woods hot-gas plume in true km ASL
    const rawSolution = solveHotGasPlume(
      this.ventElevKmASL,
      params,
      this.simMinutes,
      useNaturalGusts
    );

    // Determine effective column top & LNB:
    // - Coupled Hot-Gas Buoyancy (default): strictly driven by 1D thermodynamic buoyancy & collapse
    // - Manual Override / explicit height time-series: rescales vertical height while preserving
    //   tropical atmosphere stratification, 3-regime drag, and exact mass conservation
    const useCoupled = params.coupledBuoyancy && !state.hasExplicitHeightTrack;
    const isCollapsing = useCoupled && rawSolution.isCollapsing;
    const effColAboveVent = useCoupled
      ? rawSolution.columnHeightAboveVentKm
      : Math.max(1.0, params.columnHeightKm);
    const heightScale =
      effColAboveVent / Math.max(0.5, rawSolution.columnHeightAboveVentKm);
    const effTopKmASL = this.ventElevKmASL + effColAboveVent;
    const effLnbKmASL = useCoupled
      ? rawSolution.lnbKmASL
      : this.ventElevKmASL + effColAboveVent * 0.78;

    this.lastPlumeSolution = {
      ...rawSolution,
      lnbKmASL: effLnbKmASL,
      topKmASL: effTopKmASL,
      columnHeightAboveVentKm: effColAboveVent,
      isCollapsing,
    };

    this.lastPhaseLabel = isCollapsing
      ? 'Column Collapse — Ground-Hugging Pyroclastic Density Currents (PDC)'
      : state.phaseLabel;

    // 2. Exact Physical Mass Conservation during active venting:
    //    dM = MER (kg/s) * intensity * dtSec
    if (intensity > 0.01 && params.massEruptionRate > 0.005) {
      const stepMassKg = params.massEruptionRate * 1e7 * intensity * dtSec;
      this.eruptedMassKg += stepMassKg;
      this.unspawnedMassKg += stepMassKg;

      // Keep super-particle spawn rate smooth (~185/min) regardless of MER so mass conservation is exact!
      const particlesPerMin = 185.0 * Math.max(0.25, intensity);
      this.spawnAccumulator += particlesPerMin * dtMin;
      const toSpawn = Math.floor(this.spawnAccumulator);
      this.spawnAccumulator -= toSpawn;

      if (toSpawn > 0) {
        const massPerParticleKg = this.unspawnedMassKg / toSpawn;
        this.unspawnedMassKg = 0;
        for (let s = 0; s < toSpawn; s++) {
          this.spawnParticle(
            params,
            massPerParticleKg,
            effColAboveVent,
            effLnbKmASL,
            effTopKmASL,
            isCollapsing
          );
        }
      }
    }

    // 3. Physical Fickian Turbulent Diffusivity (K_h in m^2/s -> sigma in km)
    const sigmaHKm = Math.sqrt(2.0 * Math.max(100, params.eddyDiffusivityM2S) * dtSec) / 1000.0;
    const sigmaZKm = Math.sqrt(2.0 * Math.max(10, params.eddyDiffusivityM2S * 0.02) * dtSec) / 1000.0;

    const umbrellaVelKmMin = rawSolution.umbrellaVelocityKmMin;
    const umbrellaRadKm = rawSolution.umbrellaRadiusKm;

    let active = 0;

    for (let i = 0; i < MAX_PARTICLES; i++) {
      const st = this.states[i];
      if (st === STATE_INACTIVE || st === STATE_DEPOSITED) continue;

      const idx3 = i * 3;
      let x = this.positions[idx3];
      let z = this.positions[idx3 + 2];
      let altKmASL = this.physAltKmASL[i];

      this.ageMin[i] += dtMin;
      const altAboveVent = Math.max(0, altKmASL - this.ventElevKmASL);
      const hFrac = THREE.MathUtils.clamp(altAboveVent / Math.max(1.0, effColAboveVent), 0, 1.2);
      this.heightFracs[i] = hFrac;

      if (st === STATE_ASCENDING) {
        // Sample real 1D hot-gas plume velocity, temperature, radius, and wind-bent axis
        const mappedSolverZ = this.ventElevKmASL + altAboveVent / Math.max(0.1, heightScale);
        const node = samplePlumeNodeAtAltitude(rawSolution, mappedSolverZ);

        // True physical vertical ascent speed (m/s -> km/min)
        const riseRateKmMin = Math.max(0.35, node.velMs * 0.06);
        altKmASL += riseRateKmMin * dtMin;

        // Expand toward solved MTT/Woods entrainment radius around wind-bent plume centerline
        const centerX = node.centerOffsetXKm * heightScale;
        const centerZ = node.centerOffsetZKm * heightScale;
        const targetRadiusKm = Math.max(0.35, node.radiusKm * 1.15);
        const theta = this.radialAngle[i] + this.ageMin[i] * 0.4;
        const dxC = x - centerX;
        const dzC = z - centerZ;
        const currR = Math.hypot(dxC, dzC);
        const expandKm = Math.max(0, (targetRadiusKm - currR) * 0.9) * dtMin;

        // Pull smoothly toward wind-bent centerline + radial entrainment expansion + turbulence
        x += (centerX - x) * Math.min(0.4, dtMin * 0.45) + Math.cos(theta) * expandKm + this.rng.gaussian() * sigmaHKm * 0.45;
        z += (centerZ - z) * Math.min(0.4, dtMin * 0.45) + Math.sin(theta) * expandKm + this.rng.gaussian() * sigmaHKm * 0.45;

        // Thermal incandescence from real solved mixture temperature T_m(z) (glows above ~500 K)
        this.heats[i] = THREE.MathUtils.clamp((node.tempK - 520.0) / 560.0, 0, 1);
        this.sizes[i] = Math.min(28.0, 5.5 + targetRadiusKm * 4.2);
        this.alphas[i] = 0.72;

        if (altKmASL >= this.overshootAltKmASL[i]) {
          if (isCollapsing) {
            // Hot-gas buoyancy failed! Column collapses radially into ground-hugging PDCs
            this.states[i] = STATE_PDC;
            const collapseSpeedKmMin = 1.8 + 1.4 * this.rng.next(); // ~30-55 m/s PDC speed
            this.pdcVelXKmMin[i] = Math.cos(this.radialAngle[i]) * collapseSpeedKmMin;
            this.pdcVelZKmMin[i] = Math.sin(this.radialAngle[i]) * collapseSpeedKmMin;
          } else {
            this.states[i] = STATE_UMBRELLA;
            this.capCenterX[i] = x;
            this.capCenterZ[i] = z;
          }
        }
        active++;
      } else if (st === STATE_PDC) {
        // Gravity-driven Pyroclastic Density Current hugging real GEBCO slopes
        const groundKm = this.terrain.sampleGroundKmASL(x, z);
        const [gradX, gradZ] = this.terrain.sampleTerrainGradient(x, z);

        // Downslope gravitational acceleration (-g' * grad) + basal turbulent friction
        const reducedG = 14.5; // km/min^2 effective reduced-gravity slope drive
        this.pdcVelXKmMin[i] += -gradX * reducedG * dtMin;
        this.pdcVelZKmMin[i] += -gradZ * reducedG * dtMin;

        const dragDecay = Math.exp(-0.42 * dtMin);
        this.pdcVelXKmMin[i] *= dragDecay;
        this.pdcVelZKmMin[i] *= dragDecay;

        x += this.pdcVelXKmMin[i] * dtMin + this.rng.gaussian() * sigmaHKm * 0.35;
        z += this.pdcVelZKmMin[i] * dtMin + this.rng.gaussian() * sigmaHKm * 0.35;

        // Slump rapidly to hug the volcanic slope (~0.25 km thick pyroclastic surge)
        const targetPdcAlt = groundKm + 0.18 + 0.15 * this.rng.next();
        altKmASL = THREE.MathUtils.lerp(altKmASL, targetPdcAlt, Math.min(1, dtMin * 1.4));

        this.heats[i] = Math.max(0.08, this.heats[i] * Math.exp(-0.22 * dtMin));
        this.sizes[i] = Math.min(20.0, this.sizes[i] + dtMin * 1.6);
        this.alphas[i] = 0.72;

        const pdcSpeed = Math.hypot(this.pdcVelXKmMin[i], this.pdcVelZKmMin[i]);
        if (Math.abs(x) > HALF_WORLD || Math.abs(z) > HALF_WORLD) {
          this.states[i] = STATE_INACTIVE;
          this.alphas[i] = 0;
          continue;
        }

        // Fine ash elutriates upward as buoyant co-ignimbrite phoenix cloud; coarse mass deposits!
        if (this.phis[i] > 2.6 && this.ageMin[i] > 2.5 && this.rng.next() < 0.08 * dtMin) {
          altKmASL = groundKm + 1.8 + 2.5 * this.rng.next();
          this.states[i] = STATE_DISPERSING;
          active++;
        } else if (pdcSpeed < 0.25 || this.ageMin[i] > 18.0) {
          this.states[i] = STATE_DEPOSITED;
          this.alphas[i] = 0;
          this.depositedCount++;
          this.accumulateDeposit(x, z, this.particleMassKg[i]);
        } else {
          active++;
        }
      } else if (st === STATE_UMBRELLA) {
        // Gravity-current mushroom cap spreading at Level of Neutral Buoyancy (Sparks et al. 1997 / Costa et al. 2013)
        const atm = sampleTropicalAtmosphere(altKmASL);
        const lnbY = this.lnbAltKmASL[i];
        // Restoring stratification pull scales with Brunt-Vaisala frequency N(z)
        const restoreRate = THREE.MathUtils.clamp(atm.bruntVaisalaN * 28.0, 0.28, 0.75);
        altKmASL += (lnbY - altKmASL) * restoreRate * dtMin + this.rng.gaussian() * sigmaZKm;

        sampleWindVectorKmPerMin(altKmASL, this.simMinutes, params, this.tmpWind, useNaturalGusts);
        this.capCenterX[i] += this.tmpWind.x * dtMin * 0.92;
        this.capCenterZ[i] += this.tmpWind.z * dtMin * 0.92;

        const rx = x - this.capCenterX[i];
        const rz = z - this.capCenterZ[i];
        const rFromCap = Math.hypot(rx, rz);
        const dirX = rFromCap > 0.05 ? rx / rFromCap : Math.cos(this.radialAngle[i]);
        const dirZ = rFromCap > 0.05 ? rz / rFromCap : Math.sin(this.radialAngle[i]);

        const radialSpeed = umbrellaVelKmMin / (1.0 + rFromCap / Math.max(2.0, umbrellaRadKm * 0.45));
        x += this.tmpWind.x * dtMin * 0.92 + dirX * radialSpeed * dtMin + this.rng.gaussian() * sigmaHKm * 0.5;
        z += this.tmpWind.z * dtMin * 0.92 + dirZ * radialSpeed * dtMin + this.rng.gaussian() * sigmaHKm * 0.5;

        this.heats[i] *= Math.max(0, 1 - dtMin * 1.4);
        const targetCapSize = Math.min(34, 13.0 + effColAboveVent * 0.72 + rFromCap * 0.45);
        this.sizes[i] = THREE.MathUtils.lerp(this.sizes[i], targetCapSize, Math.min(1, dtMin * 0.9));
        this.alphas[i] = 0.62;

        this.umbrellaTimeLeft[i] -= dtMin;
        if (this.umbrellaTimeLeft[i] <= 0 || rFromCap > umbrellaRadKm * 1.45) {
          // Check wet / electrostatic ash aggregation upon exiting the humid umbrella (Costa et al. 2010)
          if (
            this.isAggregated[i] === 0 &&
            this.phis[i] >= 2.5 &&
            params.wetAggregationPct > 0 &&
            this.rng.next() < params.wetAggregationPct / 100.0
          ) {
            this.isAggregated[i] = 1;
            // Accretionary lapilli / porous wet ash aggregate: d ~ 0.35-0.85 mm, rho ~ 650 kg/m^3
            this.diameterM[i] = (0.35 + 0.5 * this.rng.next()) * 1e-3;
            this.clastDensityKgM3[i] = 650.0;
          }
          this.states[i] = STATE_DISPERSING;
        }
        active++;
      } else if (st === STATE_DISPERSING) {
        // True ASL 4D advection + Fickian turbulent dispersion + 3-regime Stokes/Intermediate/Newton settling
        const atm = sampleTropicalAtmosphere(altKmASL);
        sampleWindVectorKmPerMin(altKmASL, this.simMinutes, params, this.tmpWind, useNaturalGusts);

        x += this.tmpWind.x * dtMin + this.rng.gaussian() * sigmaHKm;
        z += this.tmpWind.z * dtMin + this.rng.gaussian() * sigmaHKm;

        // Exact 3-regime terminal settling using tropical air density rho_a(z) AND viscosity mu_a(T(z))
        const vTermMs = computeTerminalVelocityMs(
          this.diameterM[i],
          this.clastDensityKgM3[i],
          atm.densityKgM3,
          atm.viscosityPaS
        );
        altKmASL -= vTermMs * 0.06 * dtMin + this.rng.gaussian() * sigmaZKm;

        this.heats[i] *= Math.max(0, 1 - dtMin * 0.9);
        const curtainSize = THREE.MathUtils.clamp(9.0 + hFrac * 14.0, 7.0, 28.0);
        this.sizes[i] = THREE.MathUtils.lerp(this.sizes[i], curtainSize, Math.min(1, dtMin * 0.45));
        this.alphas[i] = Math.max(0.16, 0.48 - this.ageMin[i] * 0.002);

        if (Math.abs(x) > HALF_WORLD || Math.abs(z) > HALF_WORLD) {
          this.states[i] = STATE_INACTIVE;
          this.alphas[i] = 0;
          continue;
        }

        const groundKmASL = this.terrain.sampleGroundKmASL(x, z);
        if (altKmASL <= groundKmASL) {
          altKmASL = groundKmASL;
          this.states[i] = STATE_DEPOSITED;
          this.alphas[i] = 0;
          this.depositedCount++;
          this.accumulateDeposit(x, z, this.particleMassKg[i]);
        } else {
          active++;
        }
      }

      this.physAltKmASL[i] = altKmASL;
      this.positions[idx3] = x;
      this.positions[idx3 + 1] = this.terrain.altitudeKmASLToRenderY(x, z, altKmASL);
      this.positions[idx3 + 2] = z;
    }

    this.activeCount = active;
  }

  private spawnParticle(
    params: SimulationParams,
    massKg: number,
    effColAboveVent: number,
    effLnbKmASL: number,
    effTopKmASL: number,
    isCollapsing: boolean
  ): void {
    const idx = this.spawnCursor;
    this.spawnCursor = (this.spawnCursor + 1) % MAX_PARTICLES;

    const idx3 = idx * 3;
    const jitterR = 0.35 * Math.sqrt(this.rng.next());
    const jitterA = this.rng.next() * Math.PI * 2;
    const x = Math.cos(jitterA) * jitterR;
    const z = Math.sin(jitterA) * jitterR;
    const startAltKmASL = this.ventElevKmASL + 0.05;

    this.positions[idx3] = x;
    this.positions[idx3 + 2] = z;
    this.physAltKmASL[idx] = startAltKmASL;
    this.positions[idx3 + 1] = this.terrain.altitudeKmASLToRenderY(x, z, startAltKmASL);

    // Krumbein phi grain-size distribution -> physical diameter (m) & density (kg/m^3)
    const phi = THREE.MathUtils.clamp(params.meanPhi + this.rng.gaussian() * 1.45, -3, 6.5);
    this.phis[idx] = phi;
    this.diameterM[idx] = Math.pow(2, -phi) * 1e-3;
    this.clastDensityKgM3[idx] = computeClastDensityKgM3(phi);
    this.isAggregated[idx] = 0;
    this.particleMassKg[idx] = massKg;

    this.seeds[idx] = this.rng.next();
    this.radialAngle[idx] = this.rng.next() * Math.PI * 2;

    const phiLift = THREE.MathUtils.clamp((phi + 1.5) / 6.0, 0.2, 1.0);
    const lnbSpan = Math.max(0.4, effLnbKmASL - this.ventElevKmASL);
    const overSpan = Math.max(0.2, effTopKmASL - effLnbKmASL);

    if (isCollapsing) {
      this.lnbAltKmASL[idx] = effLnbKmASL;
      this.overshootAltKmASL[idx] =
        this.ventElevKmASL + effColAboveVent * (0.72 + 0.32 * this.rng.next());
      this.umbrellaTimeLeft[idx] = 0;
    } else if (this.rng.next() < 0.78) {
      // Main buoyant fraction reaches the Neutral Buoyancy Umbrella & Overshooting Dome
      this.lnbAltKmASL[idx] = effLnbKmASL + (this.rng.next() - 0.5) * Math.min(2.2, lnbSpan * 0.24);
      this.overshootAltKmASL[idx] =
        this.lnbAltKmASL[idx] + overSpan * (0.45 + 0.65 * this.rng.next() * phiLift);
      this.umbrellaTimeLeft[idx] = (2.5 + 6.2 * phiLift) * (0.65 + 0.7 * this.rng.next());
    } else {
      // Early-shedding coarse clasts exiting lower convective column margins
      const midAlt = this.ventElevKmASL + lnbSpan * (0.42 + 0.48 * this.rng.next());
      this.lnbAltKmASL[idx] = midAlt;
      this.overshootAltKmASL[idx] = midAlt + 0.4;
      this.umbrellaTimeLeft[idx] = 0.6 + 1.4 * this.rng.next();
    }

    this.sizes[idx] = 5.5;
    this.heats[idx] = 1.0;
    this.alphas[idx] = 0.76;
    this.heightFracs[idx] = 0;
    this.ageMin[idx] = 0;
    this.states[idx] = STATE_ASCENDING;
  }

  /**
   * Deposits exact physical mass (kg) onto the tephra load grid (kg/m^2) using a strictly
   * normalized 3x3 binomial kernel (sum = 1.0000) so total deposited mass is conserved.
   */
  private accumulateDeposit(xKm: number, zKm: number, massKg: number): void {
    this.depositedMassKg += massKg;
    const loadKgM2 = massKg / CELL_AREA_M2;

    const fx = ((xKm + HALF_WORLD) / WORLD_SIZE_KM) * (DEPOSIT_GRID_RES - 1);
    const fz = ((zKm + HALF_WORLD) / WORLD_SIZE_KM) * (DEPOSIT_GRID_RES - 1);
    const cx = Math.round(fx);
    const cz = Math.round(fz);

    const kernel = [
      [0.0625, 0.125, 0.0625],
      [0.125, 0.25, 0.125],
      [0.0625, 0.125, 0.0625],
    ];

    for (let dz = -1; dz <= 1; dz++) {
      const gz = cz + dz;
      if (gz < 0 || gz >= DEPOSIT_GRID_RES) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const gx = cx + dx;
        if (gx < 0 || gx >= DEPOSIT_GRID_RES) continue;
        const cellIdx = gz * DEPOSIT_GRID_RES + gx;
        const updated = this.depositGrid[cellIdx] + loadKgM2 * kernel[dz + 1][dx + 1];
        this.depositGrid[cellIdx] = updated;
        if (updated > this.maxDepositKgM2) {
          this.maxDepositKgM2 = updated;
        }
      }
    }

    this.depositDirty = true;
  }

  private syncGeometry(): void {
    const geom = this.points.geometry;
    (geom.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (geom.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
    (geom.attributes.aHeat as THREE.BufferAttribute).needsUpdate = true;
    (geom.attributes.aPhi as THREE.BufferAttribute).needsUpdate = true;
    (geom.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;
    (geom.attributes.aSeed as THREE.BufferAttribute).needsUpdate = true;
    (geom.attributes.aHeightFrac as THREE.BufferAttribute).needsUpdate = true;
  }

  public getStats(): SimulationStats {
    const maxThicknessCm = this.maxDepositKgM2 / 10;
    const ventAtm = sampleTropicalAtmosphere(this.ventElevKmASL);
    return {
      simMinutes: this.simMinutes,
      activeParticles: this.activeCount,
      depositedParticles: this.depositedCount,
      maxDepositKgM2: this.maxDepositKgM2,
      maxThicknessCm,
      phaseLabel: this.getPhaseLabel(),
      solvedTopKmASL: this.lastPlumeSolution?.topKmASL ?? this.ventElevKmASL,
      solvedLnbKmASL: this.lastPlumeSolution?.lnbKmASL ?? this.ventElevKmASL,
      isCollapsing: this.lastPlumeSolution?.isCollapsing ?? false,
      eruptedMassKg: this.eruptedMassKg,
      depositedMassKg: this.depositedMassKg,
      ventAirDensityKgM3: ventAtm.densityKgM3,
    };
  }
}
