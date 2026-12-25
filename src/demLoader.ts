import { VolcanoMorphologyId, WORLD_SIZE_KM } from './types';

export interface DemVolcanoMeta {
  file: string;
  centerLat: number;
  centerLon: number;
  centerElevationM: number;
  minElevationM: number;
  maxElevationM: number;
}

export interface DemManifest {
  source: string;
  resolutionArcSec: number;
  worldSizeKm: number;
  gridSize: number;
  dtype: string;
  units: string;
  volcanoes: Record<string, DemVolcanoMeta>;
}

export interface LoadedDemTile {
  id: VolcanoMorphologyId;
  source: string;
  resolutionArcSec: number;
  gridSize: number;
  worldSizeKm: number;
  /** Row-major Int16 elevation in meters (North->South, West->East) */
  elevationsM: Int16Array;
  meta: DemVolcanoMeta;
}

const HALF_WORLD = WORLD_SIZE_KM * 0.5;

export class GebcoDemStore {
  private manifestPromise: Promise<DemManifest | null> | null = null;
  private tileCache = new Map<VolcanoMorphologyId, LoadedDemTile | null>();

  private async getManifest(): Promise<DemManifest | null> {
    if (!this.manifestPromise) {
      this.manifestPromise = fetch('/dem/manifest.json')
        .then((res) => (res.ok ? (res.json() as Promise<DemManifest>) : null))
        .catch(() => null);
    }
    return this.manifestPromise;
  }

  public async loadTile(id: VolcanoMorphologyId): Promise<LoadedDemTile | null> {
    if (this.tileCache.has(id)) {
      return this.tileCache.get(id) ?? null;
    }

    const manifest = await this.getManifest();
    const meta = manifest?.volcanoes?.[id];
    if (!manifest || !meta) {
      this.tileCache.set(id, null);
      return null;
    }

    try {
      const res = await fetch(`/dem/${meta.file}`);
      if (!res.ok) {
        this.tileCache.set(id, null);
        return null;
      }
      const buffer = await res.arrayBuffer();
      const elevationsM = new Int16Array(buffer);
      if (elevationsM.length !== manifest.gridSize * manifest.gridSize) {
        this.tileCache.set(id, null);
        return null;
      }

      const tile: LoadedDemTile = {
        id,
        source: manifest.source,
        resolutionArcSec: manifest.resolutionArcSec,
        gridSize: manifest.gridSize,
        worldSizeKm: manifest.worldSizeKm,
        elevationsM,
        meta,
      };
      this.tileCache.set(id, tile);
      return tile;
    } catch {
      this.tileCache.set(id, null);
      return null;
    }
  }
}

/**
 * Bilinearly samples real elevation in meters from a loaded GEBCO DEM tile.
 * Coordinates: xKm in [-60, +60] (West->East), zKm in [-60, +60] (North->South).
 */
export function sampleDemMeters(tile: LoadedDemTile, xKm: number, zKm: number): number {
  const n = tile.gridSize;
  const maxIdx = n - 1;
  const fx = Math.max(0, Math.min(maxIdx, ((xKm + HALF_WORLD) / tile.worldSizeKm) * maxIdx));
  const fz = Math.max(0, Math.min(maxIdx, ((zKm + HALF_WORLD) / tile.worldSizeKm) * maxIdx));

  const x0 = Math.floor(fx);
  const z0 = Math.floor(fz);
  const x1 = Math.min(maxIdx, x0 + 1);
  const z1 = Math.min(maxIdx, z0 + 1);
  const tx = fx - x0;
  const tz = fz - z0;

  const data = tile.elevationsM;
  const v00 = data[z0 * n + x0];
  const v10 = data[z0 * n + x1];
  const v01 = data[z1 * n + x0];
  const v11 = data[z1 * n + x1];

  const top = v00 + (v10 - v00) * tx;
  const bottom = v01 + (v11 - v01) * tx;
  return top + (bottom - top) * tz;
}
