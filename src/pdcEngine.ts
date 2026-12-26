import * as THREE from 'three';
import { GRAVITY, sampleTropicalAtmosphere } from './atmosphere';
import { sampleNestedDepositGrid } from './contours';
import { VolcanicTerrain } from './terrain';
import {
  DEPOSIT_GRID_RES,
  NEAR_DEPOSIT_GRID_RES,
  NEAR_DEPOSIT_SPAN_KM,
  SimulationParams,
  WORLD_HEIGHT_KM,
  WORLD_WIDTH_KM,
} from './types';

export const IGNIMBRITE_BULK_DENSITY_KGM3 = 1350.0; // Unconsolidated Pinatubo-type valley ignimbrite (kg/m^3)
const PDC_BULK_FLOW_DENSITY_KGM3 = 18.0; // Effective density of dense pyroclastic flow + basal surge (kg/m^3)
const VOELLMY_TURBULENCE_XI_MS2 = 600.0; // Voellmy-Salm Chezy-like turbulent drag parameter xi (m/s^2)

const MAX_PDC_PARTICLES = 16000;
const HALF_WORLD_X = WORLD_WIDTH_KM * 0.5;
const HALF_WORLD_Z = WORLD_HEIGHT_KM * 0.5;
const CELL_SIZE_X_M = (WORLD_WIDTH_KM * 1000.0) / (DEPOSIT_GRID_RES - 1);
const CELL_SIZE_Z_M = (WORLD_HEIGHT_KM * 1000.0) / (DEPOSIT_GRID_RES - 1);
const CELL_AREA_M2 = CELL_SIZE_X_M * CELL_SIZE_Z_M;

// Nested high-resolution near-vent PDC ignimbrite grid (±60 km around active vent -> 468.75 m cells)
const NEAR_HALF_SPAN_KM = NEAR_DEPOSIT_SPAN_KM * 0.5;
const NEAR_CELL_SIZE_M = (NEAR_DEPOSIT_SPAN_KM * 1000.0) / (NEAR_DEPOSIT_GRID_RES - 1);
const NEAR_CELL_AREA_M2 = NEAR_CELL_SIZE_M * NEAR_CELL_SIZE_M;

const PDC_INACTIVE = 0;
const PDC_BOILING = 1; // Collapsing collar / fountain slumping onto crater rim & upper flanks
const PDC_FLOWING = 2; // Valley-channelized Voellmy-Salm ground-hugging pyroclastic density current

const PDC_VERTEX_SHADER = /* glsl */ `
  uniform float uPixelRatio;

  attribute float aSize;
  attribute float aHeat;
  attribute float aAlpha;
  attribute float aSeed;

  varying float vHeat;
  varying float vAlpha;
  varying float vSeed;

  void main() {
    vHeat = aHeat;
    vAlpha = aAlpha;
    vSeed = aSeed;

    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    float dist = max(2.0, -mvPosition.z);
    gl_PointSize = clamp(aSize * uPixelRatio * (360.0 / dist), 2.5, 130.0 * uPixelRatio);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const PDC_FRAGMENT_SHADER = /* glsl */ `
  varying float vHeat;
  varying float vAlpha;
  varying float vSeed;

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
    float d1 = length(rotUv - vec2(0.15, 0.09));
    float d2 = length(rotUv - vec2(-0.14, 0.11));
    float d3 = length(rotUv - vec2(0.02, -0.15));

    float billow =
      smoothstep(0.49, 0.12, d0) * 0.6 +
      smoothstep(0.35, 0.06, d1) * 0.28 +
      smoothstep(0.34, 0.06, d2) * 0.26 +
      smoothstep(0.33, 0.06, d3) * 0.24;

    float alpha = clamp(billow, 0.0, 1.0) * smoothstep(0.5, 0.32, d0);
    if (alpha <= 0.015) discard;

    // Dense turbulent pyroclastic surge shading: dark charcoal-ochre exterior + fiery incandescent core
    vec2 nxy = centered * 2.0;
    float nz = sqrt(max(0.0, 1.0 - dot(nxy, nxy)));
    vec3 normal = normalize(vec3(nxy.x, -nxy.y, nz));
    vec3 sunDir = normalize(vec3(0.48, 0.76, 0.44));
    float ndotl = dot(normal, sunDir) * 0.5 + 0.5;

    float turb = 0.85 + 0.2 * sin(rotUv.x * 18.0 + vSeed * 11.0) * cos(rotUv.y * 18.0 - vSeed * 8.0);
    vec3 darkSurge = vec3(0.13, 0.10, 0.09);
    vec3 litSurge = vec3(0.44, 0.36, 0.31);
    vec3 surgeCol = mix(darkSurge, litSurge, smoothstep(0.18, 0.92, ndotl * turb));

    vec3 emberGlow = vec3(1.0, 0.36, 0.05);
    float core = clamp(vHeat, 0.0, 1.0) * smoothstep(0.45, 0.05, d0);
    vec3 finalCol = mix(surgeCol, emberGlow, core * 0.88);

    gl_FragColor = vec4(finalCol, alpha * vAlpha);
  }
`;

class PdcRng {
  private state: number;
  constructor(seed = 910615) {
    this.state = seed >>> 0;
  }
  public reset(seed = 910615): void {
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

export interface PdcStepCallbacks {
  /** Called whenever PDC progressively aggrades or arrests mass onto the ground (kg) */
  onDepositMass: (xKm: number, zKm: number, massKg: number) => void;
  /** Called when hot turbulent PDC elutriates fine ash upward into a co-ignimbrite phoenix cloud */
  onPhoenixAsh: (xKm: number, zKm: number, launchAltKmASL: number, massKg: number, phi: number) => void;
}

export interface PdcStats {
  activeParticles: number;
  depositedParticles: number;
  maxRunoutKm: number;
  maxDepositKgM2: number;
  maxFillMeters: number;
  eruptedMassKg: number;
  depositedMassKg: number;
  elutriatedMassKg: number;
}

/**
 * Dedicated Valley-Channelized Voellmy-Salm Pyroclastic Density Current (PDC) Engine.
 *
 * Models partial and full column-collapse ignimbrites & surges separately from buoyant plume
 * tephra dispersion:
 *  - Exact slope gravity: a_g = -g' * grad(h) / (1 + |grad(h)|^2)
 *  - Voellmy-Salm basal resistance: a_r = mu * g' * cos(theta) + g * |v|^2 / (xi * H_flow)
 *  - Dynamic valley-filling feedback (accumulated ignimbrite raises local elevation so
 *    subsequent pulses overtop filled valleys and fan out onto adjacent aprons)
 *  - Progressive basal aggradation (Branney & Kokelaar 2002) preserving exact mass conservation
 *  - Buoyant co-ignimbrite ("phoenix") fine-ash elutriation back into the 4D wind field.
 */
export class PyroclasticFlowEngine {
  public readonly points: THREE.Points;
  /** Regional full-GEBCO PDC ignimbrite mass-load grid (kg/m^2) — future lahar source material */
  public readonly pdcDepositGrid = new Float32Array(DEPOSIT_GRID_RES * DEPOSIT_GRID_RES);
  /** Nested high-resolution near-vent PDC ignimbrite mass-load grid (257x257, 468.75 m cells, ±60 km around vent) */
  public readonly nearPdcDepositGrid = new Float32Array(
    NEAR_DEPOSIT_GRID_RES * NEAR_DEPOSIT_GRID_RES
  );

  private readonly positions = new Float32Array(MAX_PDC_PARTICLES * 3);
  private readonly sizes = new Float32Array(MAX_PDC_PARTICLES);
  private readonly heats = new Float32Array(MAX_PDC_PARTICLES);
  private readonly alphas = new Float32Array(MAX_PDC_PARTICLES);
  private readonly seeds = new Float32Array(MAX_PDC_PARTICLES);

  private readonly states = new Uint8Array(MAX_PDC_PARTICLES);
  private readonly physAltKmASL = new Float32Array(MAX_PDC_PARTICLES);
  private readonly velXMs = new Float32Array(MAX_PDC_PARTICLES);
  private readonly velZMs = new Float32Array(MAX_PDC_PARTICLES);
  private readonly massKg = new Float32Array(MAX_PDC_PARTICLES);
  private readonly phis = new Float32Array(MAX_PDC_PARTICLES);
  private readonly tempK = new Float32Array(MAX_PDC_PARTICLES);
  private readonly flowThickM = new Float32Array(MAX_PDC_PARTICLES);
  private readonly ageMin = new Float32Array(MAX_PDC_PARTICLES);
  private readonly boilTargetAltKm = new Float32Array(MAX_PDC_PARTICLES);
  private readonly radialAngle = new Float32Array(MAX_PDC_PARTICLES);

  private readonly material: THREE.ShaderMaterial;
  private readonly rng = new PdcRng();
  private readonly terrain: VolcanicTerrain;

  private ventElevKmASL = 1.0;
  private ventXKm = 0.0;
  private ventZKm = 0.0;
  private spawnCursor = 0;
  private spawnAccumulator = 0;
  private unspawnedMassKg = 0;

  private activeCount = 0;
  private depositedCount = 0;
  private maxRunoutKm = 0;
  private maxDepositKgM2 = 0;
  private eruptedMassKg = 0;
  private depositedMassKg = 0;
  private elutriatedMassKg = 0;

  constructor(terrain: VolcanicTerrain) {
    this.terrain = terrain;
    this.ventElevKmASL = terrain.getVentElevationKmASL();

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    geometry.setAttribute('aSize', new THREE.BufferAttribute(this.sizes, 1));
    geometry.setAttribute('aHeat', new THREE.BufferAttribute(this.heats, 1));
    geometry.setAttribute('aAlpha', new THREE.BufferAttribute(this.alphas, 1));
    geometry.setAttribute('aSeed', new THREE.BufferAttribute(this.seeds, 1));

    const initDpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uPixelRatio: { value: initDpr },
      },
      vertexShader: PDC_VERTEX_SHADER,
      fragmentShader: PDC_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });

    this.points = new THREE.Points(geometry, this.material);
    this.points.frustumCulled = false;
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
  }

  public syncTerrain(): void {
    this.ventElevKmASL = this.terrain.getVentElevationKmASL();
    [this.ventXKm, this.ventZKm] = this.readVentXZ();
    for (let i = 0; i < MAX_PDC_PARTICLES; i++) {
      if (this.states[i] === PDC_INACTIVE) continue;
      const idx3 = i * 3;
      const x = this.positions[idx3];
      const z = this.positions[idx3 + 2];
      this.positions[idx3 + 1] = this.terrain.altitudeKmASLToRenderY(x, z, this.physAltKmASL[i]);
    }
    (this.points.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
  }

  public reset(): void {
    this.ventElevKmASL = this.terrain.getVentElevationKmASL();
    [this.ventXKm, this.ventZKm] = this.readVentXZ();
    this.spawnCursor = 0;
    this.spawnAccumulator = 0;
    this.unspawnedMassKg = 0;
    this.activeCount = 0;
    this.depositedCount = 0;
    this.maxRunoutKm = 0;
    this.maxDepositKgM2 = 0;
    this.eruptedMassKg = 0;
    this.depositedMassKg = 0;
    this.elutriatedMassKg = 0;
    this.rng.reset(910615);
    this.states.fill(PDC_INACTIVE);
    this.alphas.fill(0);
    this.pdcDepositGrid.fill(0);
    this.nearPdcDepositGrid.fill(0);
    this.syncGeometry();
  }

  /**
   * Returns the nested high-resolution near-vent PDC ignimbrite load grid (257x257, kg/m^2).
   */
  public getNearPdcDepositGrid(): Float32Array {
    return this.nearPdcDepositGrid;
  }

  /**
   * Bilinearly samples accumulated PDC ignimbrite fill thickness (meters) at world (xKm, zKm),
   * using the 468.75 m near-vent nest inside ±54 km, smoothly blended across [54, 60] km
   * into the full-GEBCO regional grid.
   */
  public sampleFillMetersAtWorldKm(xKm: number, zKm: number): number {
    const loadKgM2 = sampleNestedDepositGrid(
      this.pdcDepositGrid,
      this.nearPdcDepositGrid,
      this.ventXKm,
      this.ventZKm,
      xKm,
      zKm
    );
    return loadKgM2 / IGNIMBRITE_BULK_DENSITY_KGM3;
  }

  /**
   * Bilinearly samples accumulated PDC ignimbrite thickness (meters) at (xKm, zKm).
   * Delegates to the unified nested high-resolution near-vent / regional sampler.
   */
  public sampleIgnimbriteThicknessM(xKm: number, zKm: number): number {
    return this.sampleFillMetersAtWorldKm(xKm, zKm);
  }

  /**
   * Effective ground elevation (km ASL) including accumulated ignimbrite valley fill,
   * so deep channels gradually fill and subsequent PDC pulses overtop and fan outward.
   */
  private sampleEffectiveGroundKmASL(xKm: number, zKm: number): number {
    return (
      this.terrain.sampleGroundKmASL(xKm, zKm) +
      this.sampleIgnimbriteThicknessM(xKm, zKm) / 1000.0
    );
  }

  private sampleEffectiveGradient(xKm: number, zKm: number): [number, number] {
    const h = 0.45; // ~1 GEBCO 15" cell in km
    const gx =
      (this.sampleEffectiveGroundKmASL(xKm + h, zKm) -
        this.sampleEffectiveGroundKmASL(xKm - h, zKm)) /
      (2 * h);
    const gz =
      (this.sampleEffectiveGroundKmASL(xKm, zKm + h) -
        this.sampleEffectiveGroundKmASL(xKm, zKm - h)) /
      (2 * h);
    return [gx, gz];
  }

  public step(
    dtMin: number,
    pdcMassInStepKg: number,
    params: SimulationParams,
    intensity: number,
    isFullCollapse: boolean,
    collapseHeightKm: number,
    callbacks: PdcStepCallbacks
  ): void {
    const dtSec = dtMin * 60.0;
    const mu = THREE.MathUtils.clamp(params.pdcBasalFriction, 0.04, 0.35);

    // 1. Spawn dedicated PDC parcels representing the exact partitioned PDC mass
    if (pdcMassInStepKg > 0 && intensity > 0.01) {
      this.eruptedMassKg += pdcMassInStepKg;
      this.unspawnedMassKg += pdcMassInStepKg;

      const merScale = THREE.MathUtils.clamp(Math.log10(Math.max(1e5, params.massEruptionRate * 1e7)) - 5.0, 0.5, 4.2);
      const particlesPerMin = (isFullCollapse ? 130.0 : 95.0) * Math.max(0.3, intensity);
      this.spawnAccumulator += particlesPerMin * dtMin;
      const desired = Math.floor(this.spawnAccumulator);
      this.spawnAccumulator -= desired;

      if (desired > 0) {
        const freeSlots: number[] = [];
        let cursor = this.spawnCursor;
        for (let scanned = 0; scanned < MAX_PDC_PARTICLES && freeSlots.length < desired; scanned++) {
          if (this.states[cursor] === PDC_INACTIVE) {
            freeSlots.push(cursor);
          }
          cursor = (cursor + 1) % MAX_PDC_PARTICLES;
        }
        this.spawnCursor = cursor;

        if (freeSlots.length > 0) {
          const massPerParcel = this.unspawnedMassKg / freeSlots.length;
          this.unspawnedMassKg = 0;
          const baseCollarKm = isFullCollapse
            ? Math.max(0.55, collapseHeightKm)
            : THREE.MathUtils.clamp(0.45 + 0.35 * merScale, 0.55, 2.1);

          for (let s = 0; s < freeSlots.length; s++) {
            this.spawnParcel(freeSlots[s], massPerParcel, params, baseCollarKm, merScale);
          }
        }
      }
    }

    // 2. Integrate Voellmy-Salm valley-channelized flow with sub-stepping (<= 3 s per substep)
    const substeps = Math.max(1, Math.ceil(dtSec / 3.0));
    const subDtSec = dtSec / substeps;
    const subDtMin = dtMin / substeps;
    let active = 0;

    for (let i = 0; i < MAX_PDC_PARTICLES; i++) {
      const st = this.states[i];
      if (st === PDC_INACTIVE) continue;

      const idx3 = i * 3;
      let x = this.positions[idx3];
      let z = this.positions[idx3 + 2];
      let altKm = this.physAltKmASL[i];
      let vx = this.velXMs[i];
      let vz = this.velZMs[i];
      this.ageMin[i] += dtMin;

      if (st === PDC_BOILING) {
        // Boiling-over collapse collar ascending briefly above crater before collapsing onto flanks
        const riseSpeedMs = 28.0 + 18.0 * this.rng.next();
        altKm += (riseSpeedMs * dtSec) / 1000.0;
        const ang = this.radialAngle[i];
        const spreadMs = 14.0 + 16.0 * this.rng.next();
        x += (Math.cos(ang) * spreadMs * dtSec) / 1000.0;
        z += (Math.sin(ang) * spreadMs * dtSec) / 1000.0;

        this.heats[i] = THREE.MathUtils.clamp((this.tempK[i] - 480.0) / 560.0, 0.15, 1.0);
        this.sizes[i] = Math.min(20.0, this.sizes[i] + dtMin * 4.5);
        this.alphas[i] = 0.78;

        if (altKm >= this.boilTargetAltKm[i] || this.ageMin[i] > 0.75) {
          this.states[i] = PDC_FLOWING;
          // Potential-to-kinetic collapse impulse: v_init ~ sqrt(2 * g' * H_collar) modulated by grain size
          const hCollarM = Math.max(180.0, (altKm - this.ventElevKmASL) * 1000.0);
          const phiFactor = THREE.MathUtils.clamp((this.phis[i] + 2.5) / 6.5, 0.25, 1.0);
          const vCollapse = Math.sqrt(2.0 * 0.42 * GRAVITY * hCollarM) * (0.35 + 0.85 * this.rng.next()) * (0.65 + 0.35 * phiFactor);
          vx = Math.cos(ang) * vCollapse;
          vz = Math.sin(ang) * vCollapse;
        }

        this.physAltKmASL[i] = altKm;
        this.positions[idx3] = x;
        this.positions[idx3 + 1] = this.terrain.altitudeKmASLToRenderY(x, z, altKm);
        this.positions[idx3 + 2] = z;
        this.velXMs[i] = vx;
        this.velZMs[i] = vz;
        active++;
        continue;
      }

      // STATE: PDC_FLOWING (Voellmy-Salm valley-channelized pyroclastic density current)
      let stopped = false;
      let exited = false;
      let elutriated = false;

      for (let sub = 0; sub < substeps; sub++) {
        const effGroundKm = this.sampleEffectiveGroundKmASL(x, z);
        const [gx, gz] = this.sampleEffectiveGradient(x, z);
        const atm = sampleTropicalAtmosphere(effGroundKm);

        const slopeSq = gx * gx + gz * gz;
        const cosTheta = 1.0 / Math.sqrt(1.0 + slopeSq);
        const gPrime =
          GRAVITY *
          Math.max(0.25, (PDC_BULK_FLOW_DENSITY_KGM3 - atm.densityKgM3) / PDC_BULK_FLOW_DENSITY_KGM3);

        // Downslope gravity acceleration along true slope projection (sin(theta) * cos(theta))
        const axGrav = (-gPrime * gx) / (1.0 + slopeSq);
        const azGrav = (-gPrime * gz) / (1.0 + slopeSq);

        // Apply gravitational acceleration
        vx += axGrav * subDtSec;
        vz += azGrav * subDtSec;

        // Voellmy-Salm basal resistance: dry Coulomb friction + turbulent Chezy drag
        const vMag = Math.hypot(vx, vz);
        const aCoulomb = mu * gPrime * cosTheta;
        const aTurb =
          (GRAVITY * vMag * vMag) /
          (VOELLMY_TURBULENCE_XI_MS2 * Math.max(2.5, this.flowThickM[i]));
        const dvResist = (aCoulomb + aTurb) * subDtSec;

        if (vMag <= dvResist) {
          const gravMag = Math.hypot(axGrav, azGrav);
          if (gravMag <= aCoulomb * 1.02) {
            vx = 0;
            vz = 0;
          } else {
            vx *= 0.25;
            vz *= 0.25;
          }
        } else if (vMag > 1e-4) {
          const scale = (vMag - dvResist) / vMag;
          vx *= scale;
          vz *= scale;
        }

        // Mild turbulent lateral spreading inside valleys
        const turbLat = (1.5 + 0.06 * vMag) * Math.sqrt(subDtSec);
        x += (vx * subDtSec + this.rng.gaussian() * turbLat) / 1000.0;
        z += (vz * subDtSec + this.rng.gaussian() * turbLat) / 1000.0;

        if (Math.abs(x) > HALF_WORLD_X || Math.abs(z) > HALF_WORLD_Z) {
          exited = true;
          break;
        }

        // Slump rapidly to hug the valley topography (~80-220 m dense surge + ash cloud body)
        const targetAltKm = effGroundKm + 0.09 + Math.min(0.22, this.flowThickM[i] * 0.004);
        altKm = THREE.MathUtils.lerp(altKm, targetAltKm, Math.min(1.0, subDtMin * 2.2));

        // Progressive basal aggradation (Branney & Kokelaar 2002):
        // Continuously builds proximal caldera/flank & valley-fill ignimbrite along entire flow path
        const vCur = Math.hypot(vx, vz);
        const distFromVentKm = Math.hypot(x - this.ventXKm, z - this.ventZKm);
        if (distFromVentKm > this.maxRunoutKm) {
          this.maxRunoutKm = distFromVentKm;
        }

        const coarseFactor = THREE.MathUtils.clamp((2.2 - this.phis[i]) / 4.2, 0, 1.3);
        const slowFactor = 0.45 / (1.0 + vCur / 12.0);
        const aggradeRatePerMin = 0.22 + 0.34 * coarseFactor + slowFactor;
        const depFrac = 1.0 - Math.exp(-aggradeRatePerMin * subDtMin);
        const aggradedKg = this.massKg[i] * depFrac;

        if (aggradedKg > 0) {
          this.massKg[i] -= aggradedKg;
          this.recordPdcDeposit(x, z, aggradedKg, callbacks);
        }

        // Turbulent air entrainment & radiative cooling
        const coolRate = 0.09 + 0.003 * vCur;
        this.tempK[i] = Math.max(
          atm.tempK + 30.0,
          atm.tempK + (this.tempK[i] - atm.tempK) * Math.exp(-coolRate * subDtMin)
        );
        // Flow thins gradually as mass aggrades onto the valley floor
        this.flowThickM[i] = Math.max(2.5, this.flowThickM[i] * (1.0 - depFrac * 0.35));

        // Buoyant co-ignimbrite ("phoenix") fine-ash elutriation from hot flowing valleys
        if (
          this.phis[i] >= 2.3 &&
          this.ageMin[i] > 1.4 &&
          this.tempK[i] > 420.0 &&
          this.massKg[i] > 10.0 &&
          this.rng.next() < 0.14 * subDtMin
        ) {
          const elutFrac = 0.45 + 0.35 * this.rng.next();
          const elutMass = this.massKg[i] * elutFrac;
          this.massKg[i] -= elutMass;
          this.elutriatedMassKg += elutMass;
          const launchAlt = effGroundKm + 1.4 + 2.6 * this.rng.next();
          callbacks.onPhoenixAsh(x, z, launchAlt, elutMass, this.phis[i]);
          if (this.massKg[i] < 10.0) {
            elutriated = true;
            break;
          }
        }

        // Arrest check: Coulomb stop or depleted mass or max flow duration
        if (vCur < 1.8 || this.ageMin[i] > 22.0 || this.massKg[i] < 10.0) {
          if (this.massKg[i] > 0) {
            this.recordPdcDeposit(x, z, this.massKg[i], callbacks);
            this.massKg[i] = 0;
          }
          stopped = true;
          break;
        }
      }

      if (exited || stopped || elutriated) {
        this.states[i] = PDC_INACTIVE;
        this.alphas[i] = 0;
        if (stopped) this.depositedCount++;
        continue;
      }

      this.physAltKmASL[i] = altKm;
      this.positions[idx3] = x;
      this.positions[idx3 + 1] = this.terrain.altitudeKmASLToRenderY(x, z, altKm);
      this.positions[idx3 + 2] = z;
      this.velXMs[i] = vx;
      this.velZMs[i] = vz;

      this.heats[i] = THREE.MathUtils.clamp((this.tempK[i] - 460.0) / 560.0, 0.04, 1.0);
      this.sizes[i] = Math.min(24.0, this.sizes[i] + dtMin * 1.4);
      this.alphas[i] = Math.max(0.28, 0.78 - this.ageMin[i] * 0.024);
      active++;
    }

    this.activeCount = active;
  }

  private spawnParcel(
    idx: number,
    parcelMassKg: number,
    params: SimulationParams,
    collarHeightKm: number,
    merScale: number
  ): void {
    const idx3 = idx * 3;
    const jitterR = (0.3 + 0.35 * merScale) * Math.sqrt(this.rng.next());
    const angle = this.rng.next() * Math.PI * 2;
    const x = this.ventXKm + Math.cos(angle) * jitterR;
    const z = this.ventZKm + Math.sin(angle) * jitterR;
    const startAlt = this.ventElevKmASL + 0.08;

    this.positions[idx3] = x;
    this.positions[idx3 + 2] = z;
    this.physAltKmASL[idx] = startAlt;
    this.positions[idx3 + 1] = this.terrain.altitudeKmASLToRenderY(x, z, startAlt);

    // PDC grain-size distribution skews slightly coarser than buoyant plume due to dense-collar enrichment
    const phi = THREE.MathUtils.clamp(params.meanPhi - 0.65 + this.rng.gaussian() * 1.55, -3.0, 5.5);
    this.phis[idx] = phi;
    this.massKg[idx] = parcelMassKg;
    this.tempK[idx] = params.magmaTempC + 273.15;
    // Flow thickness scales physically with MER (~6 m for Vulcanian up to ~45 m for Pinatubo VEI 6 ignimbrites)
    this.flowThickM[idx] = THREE.MathUtils.clamp(
      5.0 + 10.5 * merScale * (0.6 + 0.8 * this.rng.next()),
      5.0,
      55.0
    );
    this.velXMs[idx] = 0;
    this.velZMs[idx] = 0;
    this.ageMin[idx] = 0;
    this.radialAngle[idx] = angle;
    this.boilTargetAltKm[idx] =
      this.ventElevKmASL + collarHeightKm * (0.55 + 0.55 * this.rng.next());

    this.seeds[idx] = this.rng.next();
    this.sizes[idx] = 7.0 + merScale * 1.8;
    this.heats[idx] = 1.0;
    this.alphas[idx] = 0.82;
    this.states[idx] = PDC_BOILING;
  }

  private recordPdcDeposit(
    xKm: number,
    zKm: number,
    massKg: number,
    callbacks: PdcStepCallbacks
  ): void {
    this.depositedMassKg += massKg;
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
        const updated = this.pdcDepositGrid[cellIdx] + loadKgM2 * kernel[dz + 1][dx + 1];
        this.pdcDepositGrid[cellIdx] = updated;
        if (updated > this.maxDepositKgM2) {
          this.maxDepositKgM2 = updated;
        }
      }
    }

    // Mirror exact mass onto the nested 257x257 near-vent grid (468.75 m cells) for true
    // canyon valley-filling topographic feedback and high-resolution fill thickness telemetry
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
          const updated = this.nearPdcDepositGrid[cellIdx] + nearLoadKgM2 * kernel[dz + 1][dx + 1];
          this.nearPdcDepositGrid[cellIdx] = updated;
          if (updated > this.maxDepositKgM2) {
            this.maxDepositKgM2 = updated;
          }
        }
      }
    }

    callbacks.onDepositMass(xKm, zKm, massKg);
  }

  public syncGeometry(): void {
    const geom = this.points.geometry;
    (geom.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (geom.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
    (geom.attributes.aHeat as THREE.BufferAttribute).needsUpdate = true;
    (geom.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;
    (geom.attributes.aSeed as THREE.BufferAttribute).needsUpdate = true;
  }

  public getStats(): PdcStats {
    return {
      activeParticles: this.activeCount,
      depositedParticles: this.depositedCount,
      maxRunoutKm: this.maxRunoutKm,
      maxDepositKgM2: this.maxDepositKgM2,
      maxFillMeters: this.maxDepositKgM2 / IGNIMBRITE_BULK_DENSITY_KGM3,
      eruptedMassKg: this.eruptedMassKg,
      depositedMassKg: this.depositedMassKg,
      elutriatedMassKg: this.elutriatedMassKg,
    };
  }
}
