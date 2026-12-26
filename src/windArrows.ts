import * as THREE from 'three';
import { SimulationParams } from './types';

/**
 * Computes the 4D atmospheric wind velocity vector (in km/min) at a given altitude (km) and time (min).
 * Includes altitude-dependent jet stream profile, directional wind shear, and mild temporal oscillation.
 */
export function sampleWindVectorKmPerMin(
  altitudeKmASL: number,
  simMinutes: number,
  params: SimulationParams,
  out: THREE.Vector3,
  useNaturalGusts = true
): THREE.Vector3 {
  // Tropical Philippine upper-tropospheric jet peaks at 1.00x windSpeedMs near 15 km ASL
  // (just beneath the ~16.5 km tropical tropopause), tapering toward surface (~0.26x) and stratosphere
  const z = Math.max(0, altitudeKmASL);
  const jetFactor = 0.23 + 0.77 * Math.exp(-Math.pow((z - 15.0) / 8.5, 2));
  const gustMod = useNaturalGusts
    ? 1.0 + 0.1 * Math.sin(simMinutes * 0.065 + z * 0.25)
    : 1.0;
  const speedMs = params.windSpeedMs * jetFactor * gustMod;

  // Convert m/s -> km/min (1 m/s = 0.06 km/min)
  const speedKmPerMin = speedMs * 0.06;

  // Directional shear rotates wind azimuth smoothly with true ASL altitude across 0..25 km
  const altRatio = THREE.MathUtils.clamp(z / 25, 0, 1.45);
  const temporalShiftDeg = useNaturalGusts ? 8 * Math.sin(simMinutes * 0.035) : 0;
  const azimuthRad = THREE.MathUtils.degToRad(
    params.windDirectionDeg + params.windShearDeg * altRatio + temporalShiftDeg
  );

  // Downwind transport azimuth (blowing TOWARD): 0° = North (-Z), 90° = East (+X)
  const vx = Math.sin(azimuthRad) * speedKmPerMin;
  const vz = -Math.cos(azimuthRad) * speedKmPerMin;

  return out.set(vx, 0, vz);
}

/**
 * Renders 3D altitude-stratified wind field arrows around the volcano perimeter.
 */
export class WindFieldVisualizer {
  public readonly group = new THREE.Group();
  private readonly arrows: Array<{ arrow: THREE.ArrowHelper; altitudeKm: number }> = [];
  private readonly tmpWind = new THREE.Vector3();

  constructor() {
    const altitudes = [4, 9, 14, 20];
    const anchors: Array<[number, number]> = [
      [-34, -34],
      [34, -34],
      [-34, 34],
      [34, 34],
    ];

    for (const alt of altitudes) {
      const hue = THREE.MathUtils.lerp(0.56, 0.08, (alt - 4) / 16);
      const color = new THREE.Color().setHSL(hue, 0.85, 0.62);

      for (const [x, z] of anchors) {
        const arrow = new THREE.ArrowHelper(
          new THREE.Vector3(1, 0, 0),
          new THREE.Vector3(x, alt, z),
          6,
          color.getHex(),
          1.4,
          0.9
        );
        this.group.add(arrow);
        this.arrows.push({ arrow, altitudeKm: alt });
      }
    }
  }

  public update(simMinutes: number, params: SimulationParams, useNaturalGusts = true): void {
    if (!this.group.visible) return;
    for (const entry of this.arrows) {
      sampleWindVectorKmPerMin(entry.altitudeKm, simMinutes, params, this.tmpWind, useNaturalGusts);
      const mag = this.tmpWind.length();
      if (mag > 0.001) {
        this.tmpWind.normalize();
        entry.arrow.setDirection(this.tmpWind);
        const visualLen = THREE.MathUtils.clamp(mag * 4.2, 1.5, 11.5);
        entry.arrow.setLength(visualLen, visualLen * 0.24, visualLen * 0.14);
        entry.arrow.visible = true;
      } else {
        entry.arrow.visible = false;
      }
    }
  }
}
