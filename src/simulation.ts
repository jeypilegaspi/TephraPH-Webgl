import * as THREE from 'three';
import {
  DEPOSIT_GRID_RES,
  DepositLayerMode,
  EffectiveSimState,
  NEAR_DEPOSIT_GRID_RES,
  NEAR_DEPOSIT_SPAN_KM,
  SimulationParams,
  SimulationStats,
  WORLD_HEIGHT_KM,
  WORLD_WIDTH_KM,
} from './types';
import { VolcanicTerrain } from './terrain';
import { sampleNestedDepositGrid } from './contours';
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
import { PyroclasticFlowEngine } from './pdcEngine';
import { AdsDepositionSolver } from './adsSolver';

export type SimStateResolver = (tMin: number) => EffectiveSimState;

const MAX_PARTICLES = 48000;
const HALF_WORLD_X = WORLD_WIDTH_KM * 0.5;
const HALF_WORLD_Z = WORLD_HEIGHT_KM * 0.5;
const CELL_SIZE_X_M = (WORLD_WIDTH_KM * 1000.0) / (DEPOSIT_GRID_RES - 1);
const CELL_SIZE_Z_M = (WORLD_HEIGHT_KM * 1000.0) / (DEPOSIT_GRID_RES - 1);
const CELL_AREA_M2 = CELL_SIZE_X_M * CELL_SIZE_Z_M;

// Nested high-resolution near-vent deposit grid (±60 km around active vent -> 468.75 m cells)
const NEAR_HALF_SPAN_KM = NEAR_DEPOSIT_SPAN_KM * 0.5;
const NEAR_CELL_SIZE_M = (NEAR_DEPOSIT_SPAN_KM * 1000.0) / (NEAR_DEPOSIT_GRID_RES - 1);
const NEAR_CELL_AREA_M2 = NEAR_CELL_SIZE_M * NEAR_CELL_SIZE_M;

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
  private hasSpare = false;
  private spare = 0;
  constructor(seed = 42026) {
    this.state = seed >>> 0;
  }
  public reset(seed = 42026): void {
    this.state = seed >>> 0;
    this.hasSpare = false;
    this.spare = 0;
  }
  public next(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  public gaussian(): number {
    if (this.hasSpare) {
      this.hasSpare = false;
      return this.spare;
    }
    const u1 = Math.max(1e-6, this.next());
    const u2 = this.next() * 6.283185307179586;
    const r = Math.sqrt(-2.0 * Math.log(u1));
    this.spare = r * Math.sin(u2);
    this.hasSpare = true;
    return r * Math.cos(u2);
  }
}

export class Tephra4DSimulation {
  public readonly points: THREE.Points;
  public readonly pdcEngine: PyroclasticFlowEngine;
  public readonly adsSolver: AdsDepositionSolver;
  /** Combined total deposit grid (ADS dry + wet airfall tephra + PDC ignimbrite) in kg/m^2 */
  public readonly depositGrid = new Float32Array(DEPOSIT_GRID_RES * DEPOSIT_GRID_RES);
  /** Pure atmospheric ADS tephra-fall deposit grid (dry + wet, excluding PDC ignimbrite) in kg/m^2 */
  public readonly tephraFallGrid = new Float32Array(DEPOSIT_GRID_RES * DEPOSIT_GRID_RES);
  /** FALL3D dry-deposited airfall tephra grid (gravitational settling + optional surface-layer turbulent v_d) in kg/m^2 */
  public readonly dryDepositGrid = new Float32Array(DEPOSIT_GRID_RES * DEPOSIT_GRID_RES);
  /** FALL3D-8.0 wet-deposited airfall tephra grid (below-cloud ABL rainout scavenging for d <= 100 um) in kg/m^2 */
  public readonly wetDepositGrid = new Float32Array(DEPOSIT_GRID_RES * DEPOSIT_GRID_RES);

  /** Nested high-resolution near-vent combined deposit grid (257x257, 468.75 m cells, ±60 km around vent) in kg/m^2 */
  public readonly nearDepositGrid = new Float32Array(NEAR_DEPOSIT_GRID_RES * NEAR_DEPOSIT_GRID_RES);
  /** Nested high-resolution near-vent pure atmospheric ADS tephra-fall grid (257x257, 468.75 m cells) in kg/m^2 */
  public readonly nearTephraFallGrid = new Float32Array(NEAR_DEPOSIT_GRID_RES * NEAR_DEPOSIT_GRID_RES);
  /** Nested high-resolution near-vent dry airfall deposit grid (257x257, 468.75 m cells) in kg/m^2 */
  public readonly nearDryDepositGrid = new Float32Array(NEAR_DEPOSIT_GRID_RES * NEAR_DEPOSIT_GRID_RES);
  /** Nested high-resolution near-vent wet rainout deposit grid (257x257, 468.75 m cells) in kg/m^2 */
  public readonly nearWetDepositGrid = new Float32Array(NEAR_DEPOSIT_GRID_RES * NEAR_DEPOSIT_GRID_RES);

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
  private readonly cachedVTermMs = new Float32Array(MAX_PARTICLES);
  private readonly cachedVTermAltKm = new Float32Array(MAX_PARTICLES);

  private readonly material: THREE.ShaderMaterial;
  private readonly rng = new Mulberry32();
  private readonly terrain: VolcanicTerrain;
  private readonly tmpWind = new THREE.Vector3();

  public simMinutes = 0;
  private ventElevKmASL = 2.2;
  private ventXKm = 0.0;
  private ventZKm = 0.0;
  private spawnCursor = 0;
  private spawnAccumulator = 0;
  private unspawnedMassKg = 0;
  private activeCount = 0;
  private depositedCount = 0;
  private maxDepositKgM2 = 0;
  private eruptedMassKg = 0;
  private pdcAndFallbackDepositedMassKg = 0;
  private lastPhaseLabel = 'Ready';
  private lastIntensity = 0;
  private lastSurfaceRhPct = 0;
  private lastPlumeSolution: PlumeSolution | null = null;
  private lastRawPlumeSolution: PlumeSolution | null = null;
  private maxUsedParticleSlot = 0;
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

    const initDpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uPixelRatio: { value: initDpr },
      },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });

    this.points = new THREE.Points(geometry, this.material);
    this.points.frustumCulled = false;
    this.pdcEngine = new PyroclasticFlowEngine(terrain);
    this.adsSolver = new AdsDepositionSolver(terrain);
    this.reset();
  }

  private readVentXZ(): [number, number] {
    const getVentXZ = (this.terrain as unknown as { getVentWorldXZ?: () => [number, number] }).getVentWorldXZ;
    if (typeof getVentXZ === 'function') {
      return getVentXZ.call(this.terrain);
    }
    const vp = this.terrain.getVentPosition();
    return [vp.x, vp.z];
  }

  public setPixelRatio(dpr: number): void {
    this.material.uniforms.uPixelRatio.value = dpr;
    this.pdcEngine.setPixelRatio(dpr);
  }

  /**
   * Re-projects visual render Y coordinates when Vertical Exaggeration changes,
   * leaving all physical altitudes (physAltKmASL), trajectories, and deposits 100% untouched.
   */
  public syncTerrain(): void {
    this.ventElevKmASL = this.terrain.getVentElevationKmASL();
    [this.ventXKm, this.ventZKm] = this.readVentXZ();
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const st = this.states[i];
      if (st === STATE_INACTIVE || st === STATE_DEPOSITED) continue;
      const idx3 = i * 3;
      const x = this.positions[idx3];
      const z = this.positions[idx3 + 2];
      this.positions[idx3 + 1] = this.terrain.altitudeKmASLToRenderY(x, z, this.physAltKmASL[i]);
    }
    (this.points.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    this.pdcEngine.syncTerrain();
    this.adsSolver.syncTerrain();
  }

  public reset(): void {
    this.ventElevKmASL = this.terrain.getVentElevationKmASL();
    [this.ventXKm, this.ventZKm] = this.readVentXZ();
    this.simMinutes = 0;
    this.spawnCursor = 0;
    this.spawnAccumulator = 0;
    this.unspawnedMassKg = 0;
    this.activeCount = 0;
    this.depositedCount = 0;
    this.maxDepositKgM2 = 0;
    this.eruptedMassKg = 0;
    this.pdcAndFallbackDepositedMassKg = 0;
    this.lastRawPlumeSolution = null;
    this.maxUsedParticleSlot = 0;
    this.rng.reset(42026);
    this.states.fill(STATE_INACTIVE);
    this.alphas.fill(0);
    this.depositGrid.fill(0);
    this.tephraFallGrid.fill(0);
    this.dryDepositGrid.fill(0);
    this.wetDepositGrid.fill(0);
    this.nearDepositGrid.fill(0);
    this.nearTephraFallGrid.fill(0);
    this.nearDryDepositGrid.fill(0);
    this.nearWetDepositGrid.fill(0);
    this.depositDirty = true;
    this.pdcEngine.reset();
    this.adsSolver.reset();
    this.syncGeometry();
  }

  /**
   * Returns the world [ventXKm, ventZKm] anchor center of the nested ±60 km high-resolution near grids.
   */
  public getNearGridCenterWorldXZ(): [number, number] {
    return [this.ventXKm, this.ventZKm];
  }

  /**
   * Unified nested bilinear sampler combining a regional 385x385 grid and a nested 257x257 near-vent grid.
   * Inside ±54 km of the active vent, samples the 468.75 m near grid; across [54 km, 60 km], smoothly
   * blends into the full-GEBCO regional grid; outside ±60 km, samples the regional grid.
   */
  public sampleGridWithNearNest(
    regionalGrid: Float32Array,
    nearGrid: Float32Array,
    xKm: number,
    zKm: number
  ): number {
    return sampleNestedDepositGrid(
      regionalGrid,
      nearGrid,
      this.ventXKm,
      this.ventZKm,
      xKm,
      zKm
    );
  }

  /**
   * Unified nested bilinear deposit sampler (kg/m^2) at full-GEBCO world coordinate (xKm, zKm)
   * for the specified layer ('total' | 'dry' | 'wet' | 'pdc').
   */
  public sampleDepositAtWorldKm(
    xKm: number,
    zKm: number,
    layer: DepositLayerMode = 'total'
  ): number {
    switch (layer) {
      case 'dry':
        return this.sampleGridWithNearNest(this.dryDepositGrid, this.nearDryDepositGrid, xKm, zKm);
      case 'wet':
        return this.sampleGridWithNearNest(this.wetDepositGrid, this.nearWetDepositGrid, xKm, zKm);
      case 'pdc':
        return this.sampleGridWithNearNest(
          this.pdcEngine.pdcDepositGrid,
          this.pdcEngine.getNearPdcDepositGrid(),
          xKm,
          zKm
        );
      default:
        return this.sampleGridWithNearNest(this.depositGrid, this.nearDepositGrid, xKm, zKm);
    }
  }

  /**
   * Unified nested bilinear sampler for pure atmospheric ADS airfall tephra (dry + wet, excluding PDC)
   * in kg/m^2 at full-GEBCO world coordinate (xKm, zKm).
   */
  public sampleAirfallAtWorldKm(xKm: number, zKm: number): number {
    return this.sampleGridWithNearNest(
      this.tephraFallGrid,
      this.nearTephraFallGrid,
      xKm,
      zKm
    );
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

  private getParticleVTermMs(idx: number, altKmASL: number): number {
    if (Math.abs(altKmASL - this.cachedVTermAltKm[idx]) >= 0.45) {
      const atm = sampleTropicalAtmosphere(altKmASL);
      this.cachedVTermMs[idx] = computeTerminalVelocityMs(
        this.diameterM[idx],
        this.clastDensityKgM3[idx],
        atm.densityKgM3,
        atm.viscosityPaS,
        atm.pressurePa,
        atm.tempK
      );
      this.cachedVTermAltKm[idx] = altKmASL;
    }
    return this.cachedVTermMs[idx];
  }

  public scrubTo(
    targetMinutes: number,
    maxSimMinutes: number,
    resolveState: SimStateResolver
  ): void {
    const clamped = THREE.MathUtils.clamp(targetMinutes, 0, Math.max(1, maxSimMinutes));
    this.reset();
    const fixedDt = clamped >= 120 ? 0.75 : clamped > 60 ? 0.5 : 0.25;
    let t = 0;
    while (t < clamped) {
      const step = Math.min(fixedDt, clamped - t);
      this.stepInternal(step, resolveState, true);
      t += step;
    }
    if (clamped === 0) {
      this.refreshPlumePreview(resolveState);
    } else {
      // Project final visual render Y once after fast physics scrub
      this.refreshRenderYOnly();
    }
    this.syncGeometry();
  }

  private refreshRenderYOnly(): void {
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const st = this.states[i];
      if (st === STATE_INACTIVE || st === STATE_DEPOSITED) continue;
      const idx3 = i * 3;
      this.positions[idx3 + 1] = this.terrain.altitudeKmASLToRenderY(
        this.positions[idx3],
        this.positions[idx3 + 2],
        this.physAltKmASL[i]
      );
    }
  }

  /**
   * Re-solves the 1D hot-gas plume telemetry at the current simMinutes without advancing
   * simulation time, so slider/toggle edits immediately update solved height & LNB while paused.
   */
  public refreshPlumePreview(resolveState: SimStateResolver): void {
    const state = resolveState(this.simMinutes);
    const params = state.params;
    const intensity = state.intensity;
    this.lastIntensity = intensity;
    this.lastSurfaceRhPct = params.fplumeMoistThermodynamics ? params.ambientRelHumidityPct : 0;

    const fullPlumeParams =
      intensity > 0.01
        ? { ...params, massEruptionRate: params.massEruptionRate * intensity }
        : params;
    let rawSolution = solveHotGasPlume(
      this.ventElevKmASL,
      fullPlumeParams,
      this.simMinutes,
      !state.isTimeSeriesDriven,
      this.ventXKm,
      this.ventZKm
    );

    const useCoupled = params.coupledBuoyancy && !state.hasExplicitHeightTrack;
    const isCollapsing = useCoupled && rawSolution.isCollapsing;
    const pdcFraction = params.pdcEngineEnabled
      ? isCollapsing
        ? 1.0
        : THREE.MathUtils.clamp(params.pdcCollapseFractionPct / 100.0, 0, 1)
      : 0;

    if (!isCollapsing && pdcFraction > 0.01 && pdcFraction < 0.99 && intensity > 0.01) {
      rawSolution = solveHotGasPlume(
        this.ventElevKmASL,
        {
          ...fullPlumeParams,
          massEruptionRate: Math.max(0.01, fullPlumeParams.massEruptionRate * (1.0 - pdcFraction)),
        },
        this.simMinutes,
        !state.isTimeSeriesDriven,
        this.ventXKm,
        this.ventZKm
      );
    }
    const effColAboveVent = useCoupled
      ? rawSolution.columnHeightAboveVentKm
      : Math.max(1.0, params.columnHeightKm);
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
    this.lastPhaseLabel =
      isCollapsing && intensity > 0.01
        ? 'Column Collapse — Ground-Hugging Pyroclastic Density Currents (PDC)'
        : state.phaseLabel;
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
    let subCount = 0;
    while (remaining > 1e-5) {
      const sub = Math.min(maxSubstep, remaining);
      remaining -= sub;
      const isLast = remaining <= 1e-5;
      this.stepInternal(sub, resolveState, !isLast);
      subCount++;
    }
    if (subCount > 0) {
      this.syncGeometry();
    }
  }

  private stepInternal(dtMin: number, resolveState: SimStateResolver, skipRenderY = false): void {
    this.simMinutes += dtMin;
    const dtSec = dtMin * 60.0;
    const state = resolveState(this.simMinutes);
    const params = state.params;
    const intensity = state.intensity;
    const useNaturalGusts = !state.isTimeSeriesDriven;
    this.lastIntensity = intensity;
    this.lastSurfaceRhPct = params.fplumeMoistThermodynamics ? params.ambientRelHumidityPct : 0;

    // 1. Solve 1D bent-over Woods (1988) hot-gas plume in true km ASL using instantaneous MER (scaled by intensity).
    //    When post-eruption (intensity <= 0.01) and a cached solution exists, reuse it to avoid redundant ODE passes.
    const fullPlumeParams =
      intensity > 0.01
        ? { ...params, massEruptionRate: params.massEruptionRate * intensity }
        : params;
    let rawSolution: PlumeSolution;
    if (intensity <= 0.01 && this.lastRawPlumeSolution) {
      rawSolution = this.lastRawPlumeSolution;
    } else {
      rawSolution = solveHotGasPlume(
        this.ventElevKmASL,
        fullPlumeParams,
        this.simMinutes,
        useNaturalGusts,
        this.ventXKm,
        this.ventZKm
      );
    }

    const useCoupled = params.coupledBuoyancy && !state.hasExplicitHeightTrack;
    const isCollapsing = useCoupled && rawSolution.isCollapsing;

    // Partition solid mass between buoyant Plinian plume and dedicated Voellmy-Salm PDC engine:
    // Full Woods buoyancy failure forces 100% PDC collapse; otherwise uses partial-collapse fraction.
    const pdcFraction = params.pdcEngineEnabled
      ? isCollapsing
        ? 1.0
        : THREE.MathUtils.clamp(params.pdcCollapseFractionPct / 100.0, 0, 1)
      : 0;

    // If partial collapse partitions part of the mass into PDCs, solve the buoyant column for its buoyant MER fraction
    if (!isCollapsing && pdcFraction > 0.01 && pdcFraction < 0.99 && intensity > 0.01) {
      rawSolution = solveHotGasPlume(
        this.ventElevKmASL,
        {
          ...fullPlumeParams,
          massEruptionRate: Math.max(0.01, fullPlumeParams.massEruptionRate * (1.0 - pdcFraction)),
        },
        this.simMinutes,
        useNaturalGusts,
        this.ventXKm,
        this.ventZKm
      );
    }
    this.lastRawPlumeSolution = rawSolution;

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

    this.lastPhaseLabel =
      isCollapsing && intensity > 0.01
        ? 'Column Collapse — Dedicated Voellmy PDC Ignimbrites'
        : pdcFraction > 0.05 && intensity > 0.01
          ? `${state.phaseLabel} + ${Math.round(pdcFraction * 100)}% PDC Flows`
          : state.phaseLabel;

    // 2. Exact Physical Solid-Tephra Mass Conservation during active venting:
    //    dM_solid = MER (kg/s) * intensity * (1 - gasFrac0) * dtSec
    let pdcStepMassKg = 0;
    let plumeStepMassKg = 0;
    if (intensity > 0.01 && params.massEruptionRate > 0.005) {
      const gasFrac0 = THREE.MathUtils.clamp(params.gasMassFractionPct / 100, 0.005, 0.15);
      const totalSolidStepMassKg =
        params.massEruptionRate * 1e7 * intensity * (1.0 - gasFrac0) * dtSec;
      this.eruptedMassKg += totalSolidStepMassKg;

      pdcStepMassKg = totalSolidStepMassKg * pdcFraction;
      plumeStepMassKg = totalSolidStepMassKg - pdcStepMassKg;

      if (plumeStepMassKg > 0) {
        this.unspawnedMassKg += plumeStepMassKg;

        // Keep super-particle spawn rate smooth (~125/min; ~15k puffs over 2 hr) while ADS handles exact deposition
        const particlesPerMin = 125.0 * Math.max(0.25, intensity * (1.0 - pdcFraction * 0.5));
        this.spawnAccumulator += particlesPerMin * dtMin;
        const desiredSpawn = Math.floor(this.spawnAccumulator);
        this.spawnAccumulator -= desiredSpawn;

        if (desiredSpawn > 0) {
          // Reserve only reusable (inactive or already-deposited) slots so airborne mass is never overwritten
          const freeSlots: number[] = [];
          let cursor = this.spawnCursor;
          for (let scanned = 0; scanned < MAX_PARTICLES && freeSlots.length < desiredSpawn; scanned++) {
            const st = this.states[cursor];
            if (st === STATE_INACTIVE || st === STATE_DEPOSITED) {
              freeSlots.push(cursor);
            }
            cursor = (cursor + 1) % MAX_PARTICLES;
          }
          this.spawnCursor = cursor;

          if (freeSlots.length > 0) {
            const massPerParticleKg = this.unspawnedMassKg / freeSlots.length;
            this.unspawnedMassKg = 0;
            for (let s = 0; s < freeSlots.length; s++) {
              this.spawnParticle(
                freeSlots[s],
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
      }
    }

    // 2b. Step dedicated Voellmy-Salm Pyroclastic Flow (PDC) Engine in lockstep
    this.pdcEngine.step(
      dtMin,
      pdcStepMassKg,
      params,
      intensity,
      isCollapsing,
      rawSolution.collapseHeightAboveVentKm,
      {
        onDepositMass: (xKm, zKm, massKg) => {
          this.accumulateDeposit(xKm, zKm, massKg, true);
        },
        onPhoenixAsh: (xKm, zKm, launchAltKmASL, massKg, phi) => {
          this.adsSolver.injectPointPacket(xKm, zKm, launchAltKmASL, massKg, phi);
          this.injectCoIgnimbriteAsh(xKm, zKm, launchAltKmASL, massKg, phi);
        },
      }
    );

    // 2c. Step 4D Stratified Advection-Diffusion-Sedimentation (ADS) Tephra-Fall Solver
    //     Authoritative continuous mass-conserving deposition for near-vent, medial, and distal airfall tephra.
    const adsPlumeStepMassKg = isCollapsing ? 0 : plumeStepMassKg;
    const adsUpdated = this.adsSolver.step(
      dtMin,
      this.simMinutes,
      adsPlumeStepMassKg,
      params,
      rawSolution,
      effColAboveVent,
      effLnbKmASL,
      heightScale,
      useNaturalGusts,
      this.tephraFallGrid,
      this.depositGrid,
      this.dryDepositGrid,
      this.wetDepositGrid,
      this.nearTephraFallGrid,
      this.nearDepositGrid,
      this.nearDryDepositGrid,
      this.nearWetDepositGrid
    );
    if (adsUpdated) {
      this.depositDirty = true;
      const adsMaxCombined = this.adsSolver.getMaxCombinedLoadKgM2();
      if (adsMaxCombined > this.maxDepositKgM2) {
        this.maxDepositKgM2 = adsMaxCombined;
      }
    }

    // 3. Physical Fickian Turbulent Diffusivity (K_h in m^2/s -> sigma in km)
    const sigmaHKm = Math.sqrt(2.0 * Math.max(100, params.eddyDiffusivityM2S) * dtSec) / 1000.0;
    const sigmaZKm = Math.sqrt(2.0 * Math.max(10, params.eddyDiffusivityM2S * 0.02) * dtSec) / 1000.0;

    const umbrellaCoeffM32S = rawSolution.umbrellaCoeffM32S;
    const lnbRadiusM = Math.max(250.0, rawSolution.lnbRadiusKm * 1000.0);
    const umbrellaRadKm = rawSolution.umbrellaRadiusKm;

    let active = 0;
    const loopEnd = this.maxUsedParticleSlot;

    for (let i = 0; i < loopEnd; i++) {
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

        // Local clast terminal velocity vs plume updraft velocity (Ernst et al. 1996; Bonadonna & Phillips 2003)
        const vTermMs = this.getParticleVTermMs(i, altKmASL);

        // Net upward velocity of clast inside convective stem: u_net = u_plume - v_term
        const netUpMs = Math.max(0.5, node.velMs - vTermMs);
        altKmASL += netUpMs * 0.06 * dtMin;

        // Expand toward solved bent-over entrainment radius around wind-bent plume centerline at active vent
        const centerX = this.ventXKm + node.centerOffsetXKm * heightScale;
        const centerZ = this.ventZKm + node.centerOffsetZKm * heightScale;
        const targetRadiusKm = Math.max(0.35, node.radiusKm * 1.15);
        const theta = this.radialAngle[i] + this.ageMin[i] * 0.4;
        const dxC = x - centerX;
        const dzC = z - centerZ;
        const currR = Math.hypot(dxC, dzC);
        const expandKm = Math.max(0, (targetRadiusKm - currR) * 0.9) * dtMin;

        // Pull smoothly toward wind-bent centerline + radial entrainment expansion + turbulence
        x += (centerX - x) * Math.min(0.4, dtMin * 0.45) + Math.cos(theta) * expandKm + this.rng.gaussian() * sigmaHKm * 0.45;
        z += (centerZ - z) * Math.min(0.4, dtMin * 0.45) + Math.sin(theta) * expandKm + this.rng.gaussian() * sigmaHKm * 0.45;

        // Thermal incandescence from real solved mixture temperature T_m(z) (glows above ~520 K)
        this.heats[i] = THREE.MathUtils.clamp((node.tempK - 520.0) / 560.0, 0, 1);
        this.sizes[i] = Math.min(28.0, 5.5 + targetRadiusKm * 4.2);
        this.alphas[i] = 0.72;

        // Grain-size-dependent lower/mid-column margin sedimentation (Carey & Sparks 1986; Ernst et al. 1996;
        // Bonadonna & Phillips 2003): turbulent plumes have a Gaussian radial updraft profile u(r) = u_c * exp(-(r/R)^2),
        // so coarse pumice lapilli and dense lithic fragments reaching the slower column margins detach early
        // and blanket the volcano's proximal slopes first.
        const radialFrac = THREE.MathUtils.clamp(currR / Math.max(0.25, targetRadiusKm), 0, 1.6);
        const localUpdraftMs = Math.max(1.0, node.velMs * Math.exp(-1.25 * radialFrac * radialFrac));
        const supportRatio = vTermMs / localUpdraftMs;

        // Coarse clasts (phi <= 0.5, d >= 0.7 mm) & dense lithics shed readily from lower column margins (> 0.4 km above vent)
        const isCoarseClast = this.phis[i] <= 0.5 || this.clastDensityKgM3[i] >= 2500;
        const minShedAltKm = isCoarseClast ? 0.35 : Math.min(2.0, effColAboveVent * 0.18);
        const canShedFromMargin = !isCollapsing && altAboveVent >= minShedAltKm;

        let shedNow = false;
        if (canShedFromMargin) {
          if (supportRatio >= 0.72) {
            shedNow = true;
          } else {
            // Ernst et al. (1996) turbulent margin-ejection rate scales with v_t / u_local and coarseness
            const coarseBoost = isCoarseClast
              ? 1.0 + 3.2 * THREE.MathUtils.clamp((1.0 - this.phis[i]) / 5.0, 0, 1.3) *
                (this.clastDensityKgM3[i] >= 2500 ? 1.45 : 1.0)
              : 0.45;
            const shedRatePerMin = 1.65 * Math.pow(supportRatio, 1.15) * coarseBoost;
            const shedProb = 1.0 - Math.exp(-shedRatePerMin * dtMin);
            shedNow = this.rng.next() < shedProb;
          }
        }

        if (shedNow) {
          // Place detaching coarse clast on the outer column margin so it falls cleanly onto proximal slopes
          const marginR = Math.max(currR, targetRadiusKm * (0.85 + 0.35 * this.rng.next()));
          x = centerX + Math.cos(theta) * marginR;
          z = centerZ + Math.sin(theta) * marginR;
          this.states[i] = STATE_DISPERSING;
        } else if (altKmASL >= this.overshootAltKmASL[i]) {
          if (isCollapsing) {
            // Hot-gas buoyancy failed! Column collapses radially into ground-hugging PDCs
            // Broad radial speed spectrum (8-52 m/s) captures both proximal lag-breccia impact and fast valley surges
            this.states[i] = STATE_PDC;
            const phiFactor = THREE.MathUtils.clamp((this.phis[i] + 2.0) / 6.0, 0.25, 1.0);
            const collapseSpeedKmMin = (0.45 + 2.65 * this.rng.next()) * (0.65 + 0.35 * phiFactor);
            this.pdcVelXKmMin[i] = Math.cos(this.radialAngle[i]) * collapseSpeedKmMin;
            this.pdcVelZKmMin[i] = Math.sin(this.radialAngle[i]) * collapseSpeedKmMin;
          } else {
            this.states[i] = STATE_UMBRELLA;
            this.capCenterX[i] = centerX;
            this.capCenterZ[i] = centerZ;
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
        if (Math.abs(x) > HALF_WORLD_X || Math.abs(z) > HALF_WORLD_Z) {
          this.states[i] = STATE_INACTIVE;
          this.alphas[i] = 0;
          continue;
        }

        // Progressive basal aggradation (Branney & Kokelaar 2002):
        // PDC continuously deposits ignimbrite along the caldera rim, proximal slopes, and valleys
        // rather than holding 100% of its mass until full arrest.
        const coarseBoost = THREE.MathUtils.clamp((2.5 - this.phis[i]) / 4.5, 0, 1.2);
        const aggradeRatePerMin = 0.24 + 0.28 * coarseBoost + 0.28 / (1.0 + pdcSpeed);
        const depositFrac = 1.0 - Math.exp(-aggradeRatePerMin * dtMin);
        const aggradedMassKg = this.particleMassKg[i] * depositFrac;
        if (aggradedMassKg > 0) {
          this.particleMassKg[i] -= aggradedMassKg;
          this.accumulateDeposit(x, z, aggradedMassKg, true);
        }

        // Fine ash elutriates upward as buoyant co-ignimbrite phoenix cloud; remaining mass deposits on arrest
        if (
          this.phis[i] > 2.6 &&
          this.ageMin[i] > 2.5 &&
          this.particleMassKg[i] > 0 &&
          this.rng.next() < 0.08 * dtMin
        ) {
          altKmASL = groundKm + 1.8 + 2.5 * this.rng.next();
          this.adsSolver.injectPointPacket(x, z, altKmASL, this.particleMassKg[i], this.phis[i]);
          this.particleMassKg[i] = 0;
          this.states[i] = STATE_DISPERSING;
          active++;
        } else if (pdcSpeed < 0.25 || this.ageMin[i] > 18.0 || this.particleMassKg[i] < 1.0) {
          this.states[i] = STATE_DEPOSITED;
          this.alphas[i] = 0;
          this.depositedCount++;
          if (this.particleMassKg[i] > 0) {
            this.accumulateDeposit(x, z, this.particleMassKg[i], true);
            this.particleMassKg[i] = 0;
          }
        } else {
          active++;
        }
      } else if (st === STATE_UMBRELLA) {
        // Gravity-current mushroom cap spreading at Level of Neutral Buoyancy (Sparks et al. 1997 / Costa et al. 2013)
        const atm = sampleTropicalAtmosphere(altKmASL);
        const lnbY = this.lnbAltKmASL[i];
        const vTermUmbMs = this.getParticleVTermMs(i, altKmASL);

        // Restoring stratification pull scales with Brunt-Vaisala frequency N(z), while heavy clasts sink toward umbrella base
        const restoreRate = THREE.MathUtils.clamp(atm.bruntVaisalaN * 28.0, 0.28, 0.75);
        altKmASL +=
          (lnbY - altKmASL) * restoreRate * dtMin -
          vTermUmbMs * 0.025 * dtMin +
          this.rng.gaussian() * sigmaZKm;

        sampleWindVectorKmPerMin(altKmASL, this.simMinutes, params, this.tmpWind, useNaturalGusts, x, z);
        this.capCenterX[i] += this.tmpWind.x * dtMin * 0.92;
        this.capCenterZ[i] += this.tmpWind.z * dtMin * 0.92;

        const rx = x - this.capCenterX[i];
        const rz = z - this.capCenterZ[i];
        const rFromCap = Math.hypot(rx, rz);
        const dirX = rFromCap > 0.05 ? rx / rFromCap : Math.cos(this.radialAngle[i]);
        const dirZ = rFromCap > 0.05 ? rz / rFromCap : Math.sin(this.radialAngle[i]);

        // Exact Costa et al. (2013) gravity-current radial speed: u_r(r) = coeff / sqrt(r_eff)
        const rEffM = Math.max(lnbRadiusM, rFromCap * 1000.0);
        const radialSpeedMs = Math.min(75.0, umbrellaCoeffM32S / Math.sqrt(rEffM));
        const radialSpeed = radialSpeedMs * 0.06;
        x += this.tmpWind.x * dtMin * 0.92 + dirX * radialSpeed * dtMin + this.rng.gaussian() * sigmaHKm * 0.5;
        z += this.tmpWind.z * dtMin * 0.92 + dirZ * radialSpeed * dtMin + this.rng.gaussian() * sigmaHKm * 0.5;

        this.heats[i] *= Math.max(0, 1 - dtMin * 1.4);
        const targetCapSize = Math.min(34, 13.0 + effColAboveVent * 0.72 + rFromCap * 0.45);
        this.sizes[i] = THREE.MathUtils.lerp(this.sizes[i], targetCapSize, Math.min(1, dtMin * 0.9));
        this.alphas[i] = 0.62;

        // Physical sedimentation from umbrella base & margin (Sparks et al. 1997 Eq. 11.12; Bonadonna & Phillips 2003):
        // Fallout rate lambda = v_term / H_umbrella -> coarse lapilli & lithics drop out of the inner umbrella margin
        // rapidly, while fine ash remains suspended and spreads radially outward.
        const hUmbrellaM = Math.max(1200.0, Math.min(6000.0, effColAboveVent * 220.0));
        const umbFalloutProb = 1.0 - Math.exp(-(vTermUmbMs * dtSec) / hUmbrellaM);

        this.umbrellaTimeLeft[i] -= dtMin;
        if (
          this.rng.next() < umbFalloutProb ||
          this.umbrellaTimeLeft[i] <= 0 ||
          rFromCap > umbrellaRadKm * 1.45
        ) {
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
            this.cachedVTermAltKm[i] = -999;
          }
          this.states[i] = STATE_DISPERSING;
        }
        active++;
      } else if (st === STATE_DISPERSING) {
        // True ASL 4D advection + WRF 3D orographic vertical wind + Fickian turbulent dispersion + 3-regime settling
        sampleWindVectorKmPerMin(altKmASL, this.simMinutes, params, this.tmpWind, useNaturalGusts, x, z);

        x += this.tmpWind.x * dtMin + this.rng.gaussian() * sigmaHKm;
        z += this.tmpWind.z * dtMin + this.rng.gaussian() * sigmaHKm;

        // Cached 3-regime Ganser (1993) terminal settling with tropical rho_a(z), mu_a(T), and Cunningham slip C_c(P, T)
        const vTermMs = this.getParticleVTermMs(i, altKmASL);
        altKmASL += (this.tmpWind.y - vTermMs * 0.06) * dtMin + this.rng.gaussian() * sigmaZKm;

        this.heats[i] *= Math.max(0, 1 - dtMin * 0.9);
        const curtainSize = THREE.MathUtils.clamp(9.0 + hFrac * 14.0, 7.0, 28.0);
        this.sizes[i] = THREE.MathUtils.lerp(this.sizes[i], curtainSize, Math.min(1, dtMin * 0.45));
        this.alphas[i] = Math.max(0.16, 0.48 - this.ageMin[i] * 0.002);

        if (Math.abs(x) > HALF_WORLD_X || Math.abs(z) > HALF_WORLD_Z) {
          this.states[i] = STATE_INACTIVE;
          this.alphas[i] = 0;
          continue;
        }

        // Skip DEM lookup when clearly above highest terrain in full GEBCO region (~3.65 km ASL)
        if (altKmASL <= 4.3) {
          const groundKmASL = this.terrain.sampleGroundKmASL(x, z);
          if (altKmASL <= groundKmASL) {
            altKmASL = groundKmASL;
            this.states[i] = STATE_DEPOSITED;
            this.alphas[i] = 0;
            this.depositedCount++;
            // Airfall tephra ground loading is computed continuously by the 4D ADS solver (adsSolver)
          } else {
            active++;
          }
        } else {
          active++;
        }
      }

      this.physAltKmASL[i] = altKmASL;
      this.positions[idx3] = x;
      if (!skipRenderY) {
        this.positions[idx3 + 1] = this.terrain.altitudeKmASLToRenderY(x, z, altKmASL);
      }
      this.positions[idx3 + 2] = z;
    }

    this.activeCount = active;
  }

  private spawnParticle(
    idx: number,
    params: SimulationParams,
    massKg: number,
    effColAboveVent: number,
    effLnbKmASL: number,
    effTopKmASL: number,
    isCollapsing: boolean
  ): void {
    const idx3 = idx * 3;
    const jitterR = 0.35 * Math.sqrt(this.rng.next());
    const jitterA = this.rng.next() * Math.PI * 2;
    const x = this.ventXKm + Math.cos(jitterA) * jitterR;
    const z = this.ventZKm + Math.sin(jitterA) * jitterR;
    const startAltKmASL = this.ventElevKmASL + 0.05;

    this.positions[idx3] = x;
    this.positions[idx3 + 2] = z;
    this.physAltKmASL[idx] = startAltKmASL;
    this.positions[idx3 + 1] = this.terrain.altitudeKmASLToRenderY(x, z, startAltKmASL);

    // Bimodal volcanic Total Grain-Size Distribution (Bonadonna & Houghton 2005; Carey & Sparks 1986):
    // ~22% coarse proximal sub-population (coarse pumice lapilli & dense 2600 kg/m^3 lithic fragments,
    // up to 45 mm / phi -5.5) that fall out of the lower column and umbrella collar onto the flanks,
    // plus ~78% main ash-to-lapilli population centered on params.meanPhi.
    let phi: number;
    let clastRho: number;
    if (this.rng.next() < 0.22) {
      const coarseMean = Math.min(-0.8, params.meanPhi - 2.6);
      phi = THREE.MathUtils.clamp(coarseMean + this.rng.gaussian() * 1.35, -5.5, 0.5);
      // ~38% of coarse proximal clasts are dense juvenile/accidental lithic fragments (~2600 kg/m^3)
      clastRho = this.rng.next() < 0.38 ? 2600.0 : computeClastDensityKgM3(phi);
    } else {
      phi = THREE.MathUtils.clamp(params.meanPhi + this.rng.gaussian() * 1.45, -4.5, 6.5);
      clastRho = computeClastDensityKgM3(phi);
    }
    this.phis[idx] = phi;
    this.diameterM[idx] = Math.pow(2, -phi) * 1e-3;
    this.clastDensityKgM3[idx] = clastRho;
    this.cachedVTermAltKm[idx] = -999;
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
    } else {
      // Buoyant clasts ascend toward LNB & Overshooting Dome; coarse clasts physically detach
      // earlier along the convective stem when v_term becomes comparable to local updraft speed
      this.lnbAltKmASL[idx] = effLnbKmASL + (this.rng.next() - 0.5) * Math.min(2.2, lnbSpan * 0.24);
      this.overshootAltKmASL[idx] =
        this.lnbAltKmASL[idx] + overSpan * (0.45 + 0.65 * this.rng.next() * phiLift);
      this.umbrellaTimeLeft[idx] = (2.5 + 6.2 * phiLift) * (0.65 + 0.7 * this.rng.next());
    }

    this.sizes[idx] = 5.5;
    this.heats[idx] = 1.0;
    this.alphas[idx] = 0.76;
    this.heightFracs[idx] = 0;
    this.ageMin[idx] = 0;
    this.states[idx] = STATE_ASCENDING;
    if (idx + 1 > this.maxUsedParticleSlot) {
      this.maxUsedParticleSlot = idx + 1;
    }
  }

  /**
   * Injects buoyant fine ash elutriated from a hot pyroclastic density current (co-ignimbrite phoenix cloud)
   * directly into the 4D wind advection & settling engine, strictly conserving total mass.
   */
  private injectCoIgnimbriteAsh(
    xKm: number,
    zKm: number,
    launchAltKmASL: number,
    massKg: number,
    phi: number
  ): void {
    let slot = -1;
    let cursor = this.spawnCursor;
    for (let scanned = 0; scanned < MAX_PARTICLES; scanned++) {
      const st = this.states[cursor];
      if (st === STATE_INACTIVE || st === STATE_DEPOSITED) {
        slot = cursor;
        this.spawnCursor = (cursor + 1) % MAX_PARTICLES;
        break;
      }
      cursor = (cursor + 1) % MAX_PARTICLES;
    }
    if (slot === -1) {
      // Visual particle buffer full; physical mass is already conserved inside adsSolver
      return;
    }

    const idx3 = slot * 3;
    this.positions[idx3] = xKm;
    this.positions[idx3 + 2] = zKm;
    this.physAltKmASL[slot] = launchAltKmASL;
    this.positions[idx3 + 1] = this.terrain.altitudeKmASLToRenderY(xKm, zKm, launchAltKmASL);

    this.phis[slot] = phi;
    this.diameterM[slot] = Math.pow(2, -phi) * 1e-3;
    this.clastDensityKgM3[slot] = computeClastDensityKgM3(phi);
    this.cachedVTermAltKm[slot] = -999;
    this.isAggregated[slot] = 0;
    this.particleMassKg[slot] = massKg;

    this.seeds[slot] = this.rng.next();
    this.radialAngle[slot] = this.rng.next() * Math.PI * 2;
    this.sizes[slot] = 11.5;
    this.heats[slot] = 0.25;
    this.alphas[slot] = 0.44;
    this.heightFracs[slot] = 0.25;
    this.ageMin[slot] = 0;
    this.states[slot] = STATE_DISPERSING;
    if (slot + 1 > this.maxUsedParticleSlot) {
      this.maxUsedParticleSlot = slot + 1;
    }
  }

  /**
   * Deposits exact physical mass (kg) onto the tephra load grid (kg/m^2) using a strictly
   * normalized 3x3 binomial kernel (sum = 1.0000) so total deposited mass is conserved.
   */
  private accumulateDeposit(xKm: number, zKm: number, massKg: number, isPdc = false): void {
    this.pdcAndFallbackDepositedMassKg += massKg;
    const loadKgM2 = massKg / CELL_AREA_M2;

    const fx = ((xKm + HALF_WORLD_X) / WORLD_WIDTH_KM) * (DEPOSIT_GRID_RES - 1);
    const fz = ((zKm + HALF_WORLD_Z) / WORLD_HEIGHT_KM) * (DEPOSIT_GRID_RES - 1);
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
        const deltaLoad = loadKgM2 * kernel[dz + 1][dx + 1];
        const updated = this.depositGrid[cellIdx] + deltaLoad;
        this.depositGrid[cellIdx] = updated;
        if (!isPdc) {
          this.tephraFallGrid[cellIdx] += deltaLoad;
        }
        if (updated > this.maxDepositKgM2) {
          this.maxDepositKgM2 = updated;
        }
      }
    }

    // Also mirror exact mass onto the nested 257x257 near-vent grid (468.75 m cells) when inside ±60 km
    const nfx =
      ((xKm - this.ventXKm + NEAR_HALF_SPAN_KM) / NEAR_DEPOSIT_SPAN_KM) *
      (NEAR_DEPOSIT_GRID_RES - 1);
    const nfz =
      ((zKm - this.ventZKm + NEAR_HALF_SPAN_KM) / NEAR_DEPOSIT_SPAN_KM) *
      (NEAR_DEPOSIT_GRID_RES - 1);
    const ncx = Math.round(nfx);
    const ncz = Math.round(nfz);
    if (
      ncx >= -1 &&
      ncx <= NEAR_DEPOSIT_GRID_RES &&
      ncz >= -1 &&
      ncz <= NEAR_DEPOSIT_GRID_RES
    ) {
      const nearLoadKgM2 = massKg / NEAR_CELL_AREA_M2;
      for (let dz = -1; dz <= 1; dz++) {
        const gz = ncz + dz;
        if (gz < 0 || gz >= NEAR_DEPOSIT_GRID_RES) continue;
        const rowOff = gz * NEAR_DEPOSIT_GRID_RES;
        for (let dx = -1; dx <= 1; dx++) {
          const gx = ncx + dx;
          if (gx < 0 || gx >= NEAR_DEPOSIT_GRID_RES) continue;
          const cellIdx = rowOff + gx;
          const deltaLoad = nearLoadKgM2 * kernel[dz + 1][dx + 1];
          const updated = this.nearDepositGrid[cellIdx] + deltaLoad;
          this.nearDepositGrid[cellIdx] = updated;
          if (!isPdc) {
            this.nearTephraFallGrid[cellIdx] += deltaLoad;
          }
          if (updated > this.maxDepositKgM2) {
            this.maxDepositKgM2 = updated;
          }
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
    this.pdcEngine.syncGeometry();
  }

  public getStats(): SimulationStats {
    const ventAtm = sampleTropicalAtmosphere(this.ventElevKmASL, this.lastSurfaceRhPct);
    const pdcStats = this.pdcEngine.getStats();
    const maxDepositKgM2 = Math.max(
      this.maxDepositKgM2,
      pdcStats.maxDepositKgM2,
      this.adsSolver.getMaxCombinedLoadKgM2()
    );
    const maxThicknessCm = maxDepositKgM2 / 10;
    return {
      simMinutes: this.simMinutes,
      activeParticles: this.activeCount + pdcStats.activeParticles,
      depositedParticles: this.depositedCount + pdcStats.depositedParticles,
      maxDepositKgM2,
      maxThicknessCm,
      phaseLabel: this.getPhaseLabel(),
      solvedTopKmASL: this.lastPlumeSolution?.topKmASL ?? this.ventElevKmASL,
      solvedLnbKmASL: this.lastPlumeSolution?.lnbKmASL ?? this.ventElevKmASL,
      isCollapsing: this.lastPlumeSolution?.isCollapsing ?? false,
      eruptedMassKg: this.eruptedMassKg,
      depositedMassKg: this.adsSolver.getDepositedMassKg() + this.pdcAndFallbackDepositedMassKg,
      ventAirDensityKgM3: ventAtm.densityKgM3,
      pdcActiveParticles: pdcStats.activeParticles,
      pdcMaxRunoutKm: pdcStats.maxRunoutKm,
      pdcMaxFillMeters: pdcStats.maxFillMeters,
      pdcDepositedMassKg: pdcStats.depositedMassKg,
      adsActivePackets: this.adsSolver.getActivePacketCount(),
      adsMaxLoadKgM2: this.adsSolver.getMaxAirfallLoadKgM2(),
      condensationLevelKmASL: this.lastPlumeSolution?.condensationLevelKmASL ?? null,
      peakLiquidWaterGKg: this.lastPlumeSolution?.peakLiquidWaterGKg ?? 0,
      peakIceWaterGKg: this.lastPlumeSolution?.peakIceWaterGKg ?? 0,
      dryDepositedMassKg: this.adsSolver.getDryDepositedMassKg(),
      wetDepositedMassKg: this.adsSolver.getWetDepositedMassKg(),
      dryMaxLoadKgM2: this.adsSolver.getDryMaxLoadKgM2(),
      wetMaxLoadKgM2: this.adsSolver.getWetMaxLoadKgM2(),
    };
  }
}
