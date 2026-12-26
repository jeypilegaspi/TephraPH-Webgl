import * as THREE from 'three';
import { SimulationParams, WORLD_HEIGHT_KM, WORLD_WIDTH_KM } from './types';
import { WrfWindModel } from './wrfWindModel';

/**
 * Shared singleton WRF-ARW 3D atmospheric wind model used by plumeSolver, adsSolver,
 * simulation particles, and 3D wind vector arrows.
 */
export const wrfWindModel = new WrfWindModel();

export function getWrfWindModel(): WrfWindModel {
  return wrfWindModel;
}

/**
 * Samples the full 3D atmospheric wind velocity vector (vx East, vy Up, vz South) in km/min
 * at true altitude (km ASL), simulation time (min), and optional full-GEBCO world coordinates (xKm, zKm).
 * Routes through the active WRF-ARW 3D wind engine (WRF physics, loaded wrfout NetCDF, or simple-1d).
 */
export function sampleWindVectorKmPerMin(
  altitudeKmASL: number,
  simMinutes: number,
  params: SimulationParams,
  out: THREE.Vector3,
  useNaturalGusts = true,
  xKm?: number,
  zKm?: number
): THREE.Vector3 {
  let sx = xKm;
  let sz = zKm;
  if (sx === undefined || sz === undefined) {
    const [vx, vz] = wrfWindModel.getVentWorldXZ();
    sx = sx ?? vx;
    sz = sz ?? vz;
  }
  return wrfWindModel.sampleWindKmPerMin(
    sx,
    sz,
    altitudeKmASL,
    simMinutes,
    params,
    out,
    useNaturalGusts
  );
}

interface WindArrowEntry {
  arrow: THREE.ArrowHelper;
  altitudeKm: number;
  /** Offset from vent when isLocal = true, or absolute full-GEBCO world coords when isLocal = false */
  baseX: number;
  baseZ: number;
  isLocal: boolean;
  lengthScale: number;
  minLen: number;
  maxLen: number;
}

/**
 * Renders 3D altitude-stratified wind field arrows both around the active volcano
 * (showing low-level WRF mountain deflection & 3D orographic tilting) and across the
 * full-range Philippine GEBCO archipelago.
 */
export class WindFieldVisualizer {
  public readonly group = new THREE.Group();
  private readonly arrows: WindArrowEntry[] = [];
  private readonly tmpWind = new THREE.Vector3();
  private ventXKm = 183.128;
  private ventZKm = -84.269;

  constructor() {
    // 1. Near-volcano stratified wind perimeter arrows (follow active volcano vent)
    const localAltitudes = [4, 9, 14, 20];
    const localAnchors: Array<[number, number]> = [
      [-34, -34],
      [34, -34],
      [-34, 34],
      [34, 34],
    ];

    for (const alt of localAltitudes) {
      const hue = THREE.MathUtils.lerp(0.56, 0.08, (alt - 2) / 18);
      const color = new THREE.Color().setHSL(hue, 0.85, 0.62);
      for (const [dx, dz] of localAnchors) {
        const arrow = new THREE.ArrowHelper(
          new THREE.Vector3(1, 0, 0),
          new THREE.Vector3(this.ventXKm + dx, alt, this.ventZKm + dz),
          6,
          color.getHex(),
          1.4,
          0.9
        );
        this.group.add(arrow);
        this.arrows.push({
          arrow,
          altitudeKm: alt,
          baseX: dx,
          baseZ: dz,
          isLocal: true,
          lengthScale: 4.5,
          minLen: 1.8,
          maxLen: 12.5,
        });
      }
    }

    // 2. Low-level volcano flank probes (2.6 km ASL) highlighting 3D WRF orographic deflection & vertical lift (vy)
    const flankOffsets: Array<[number, number]> = [
      [-12, 0],
      [12, 0],
      [0, -12],
      [0, 12],
    ];
    const flankColor = new THREE.Color().setHSL(0.54, 0.9, 0.66);
    for (const [dx, dz] of flankOffsets) {
      const arrow = new THREE.ArrowHelper(
        new THREE.Vector3(1, 0, 0),
        new THREE.Vector3(this.ventXKm + dx, 2.6, this.ventZKm + dz),
        5,
        flankColor.getHex(),
        1.2,
        0.8
      );
      this.group.add(arrow);
      this.arrows.push({
        arrow,
        altitudeKm: 2.6,
        baseX: dx,
        baseZ: dz,
        isLocal: true,
        lengthScale: 4.2,
        minLen: 1.6,
        maxLen: 10.5,
      });
    }

    // 3. Regional full-GEBCO archipelago synoptic arrows (visible when zoomed out across 0°N–25°N, 110°E–134°E)
    const regAlts = [5, 14];
    const regXs = [-WORLD_WIDTH_KM * 0.34, 0, WORLD_WIDTH_KM * 0.34];
    const regZs = [-WORLD_HEIGHT_KM * 0.34, 0, WORLD_HEIGHT_KM * 0.34];

    for (const alt of regAlts) {
      const hue = alt < 10 ? 0.53 : 0.16;
      const color = new THREE.Color().setHSL(hue, 0.78, 0.56);
      for (const rz of regZs) {
        for (const rx of regXs) {
          const arrow = new THREE.ArrowHelper(
            new THREE.Vector3(1, 0, 0),
            new THREE.Vector3(rx, alt + 2.0, rz),
            45,
            color.getHex(),
            12,
            7
          );
          this.group.add(arrow);
          this.arrows.push({
            arrow,
            altitudeKm: alt,
            baseX: rx,
            baseZ: rz,
            isLocal: false,
            lengthScale: 42.0,
            minLen: 22.0,
            maxLen: 120.0,
          });
        }
      }
    }
  }

  /**
   * Repositions near-volcano wind probes around the active volcano's true full-GEBCO world position.
   */
  public setVentCenter(ventXKm: number, ventZKm: number): void {
    this.ventXKm = ventXKm;
    this.ventZKm = ventZKm;
    for (const entry of this.arrows) {
      if (entry.isLocal) {
        entry.arrow.position.set(
          this.ventXKm + entry.baseX,
          entry.altitudeKm,
          this.ventZKm + entry.baseZ
        );
      }
    }
  }

  public update(simMinutes: number, params: SimulationParams, useNaturalGusts = true): void {
    if (!this.group.visible) return;
    for (const entry of this.arrows) {
      const xKm = entry.isLocal ? this.ventXKm + entry.baseX : entry.baseX;
      const zKm = entry.isLocal ? this.ventZKm + entry.baseZ : entry.baseZ;

      sampleWindVectorKmPerMin(
        entry.altitudeKm,
        simMinutes,
        params,
        this.tmpWind,
        useNaturalGusts,
        xKm,
        zKm
      );
      const mag = this.tmpWind.length();
      if (mag > 0.001) {
        // Exaggerate vertical orographic tilt slightly (2.0x) on local arrows for clear 3D readability
        if (entry.isLocal) {
          this.tmpWind.y *= 2.0;
        }
        this.tmpWind.normalize();
        entry.arrow.setDirection(this.tmpWind);
        const visualLen = THREE.MathUtils.clamp(
          mag * entry.lengthScale,
          entry.minLen,
          entry.maxLen
        );
        entry.arrow.setLength(visualLen, visualLen * 0.24, visualLen * 0.14);
        entry.arrow.visible = true;
      } else {
        entry.arrow.visible = false;
      }
    }
  }
}
