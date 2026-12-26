import { VolcanoMorphologyId } from './types';

export const KM_PER_DEG_LAT = 111.32;

export interface DemVolcanoMeta {
  file: string;
  centerLat: number;
  centerLon: number;
  centerElevationM: number;
  minElevationM: number;
  maxElevationM: number;
}

export interface DemFullRangeBounds {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
  centerLat: number;
  centerLon: number;
  worldWidthKm: number;
  worldHeightKm: number;
}

export interface DemFullRangeMeta extends DemFullRangeBounds {
  file: string;
  gridWidth: number;
  gridHeight: number;
  minElevationM: number;
  maxElevationM: number;
  resolutionArcSec?: number;
}

export interface DemManifest {
  source: string;
  resolutionArcSec: number;
  nativeResolutionArcSec?: number;
  worldSizeKm: number;
  gridSize: number;
  dtype: string;
  units: string;
  unified?: boolean;
  fullRange?: DemFullRangeMeta;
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
  /** Precomputed local km per degree longitude at meta.centerLat */
  kmPerDegLon?: number;
}

export interface LoadedFullDem extends DemFullRangeBounds {
  kind: 'full-range';
  source: string;
  resolutionArcSec: number;
  gridWidth: number;
  gridHeight: number;
  /** Single continuous un-spliced row-major Int16 elevation grid in meters (North->South, West->East) */
  elevationsM: Int16Array;
  meta: DemFullRangeMeta;
  /** Always empty for the unified un-spliced full-range DEM (kept for API compatibility) */
  detailTiles: LoadedDemTile[];
}

/**
 * Default full-range GEBCO bounds matching public/dem/manifest.json
 * (gebco_2019_n25.0_s0.0_w110.0_e134.0.nc: 0°N–25°N, 110°E–134°E).
 */
export const DEFAULT_FULL_RANGE_BOUNDS: DemFullRangeBounds = {
  latMin: 0.0,
  latMax: 25.0,
  lonMin: 110.0,
  lonMax: 134.0,
  centerLat: 12.5,
  centerLon: 122.0,
  worldWidthKm: 2608.351,
  worldHeightKm: 2783.0,
};

/**
 * Converts geographic (lat, lon) in degrees to full-range GEBCO world coordinates [xKm, zKm].
 * World origin (0, 0) is at (bounds.centerLat, bounds.centerLon):
 *   xKm in [-worldWidthKm/2, +worldWidthKm/2] (West -> East)
 *   zKm in [-worldHeightKm/2, +worldHeightKm/2] (North -> South)
 */
export function latLonToFullWorldKm(
  lat: number,
  lon: number,
  bounds: DemFullRangeBounds = DEFAULT_FULL_RANGE_BOUNDS
): [number, number] {
  const lonSpan = bounds.lonMax - bounds.lonMin;
  const latSpan = bounds.latMax - bounds.latMin;
  const xKm = ((lon - bounds.centerLon) / lonSpan) * bounds.worldWidthKm;
  const zKm = -((lat - bounds.centerLat) / latSpan) * bounds.worldHeightKm;
  return [xKm, zKm];
}

/**
 * Converts full-range GEBCO world coordinates (xKm, zKm) back to geographic { lat, lon } in degrees.
 * Exact inverse of latLonToFullWorldKm.
 */
export function fullWorldKmToLatLon(
  xKm: number,
  zKm: number,
  bounds: DemFullRangeBounds = DEFAULT_FULL_RANGE_BOUNDS
): { lat: number; lon: number } {
  const lonSpan = bounds.lonMax - bounds.lonMin;
  const latSpan = bounds.latMax - bounds.latMin;
  const lon = bounds.centerLon + (xKm / bounds.worldWidthKm) * lonSpan;
  const lat = bounds.centerLat - (zKm / bounds.worldHeightKm) * latSpan;
  return { lat, lon };
}

export function isFullDem(dem: LoadedFullDem | LoadedDemTile): dem is LoadedFullDem {
  return (dem as LoadedFullDem).kind === 'full-range';
}

export class GebcoDemStore {
  private manifestPromise: Promise<DemManifest | null> | null = null;
  private fullDemPromise: Promise<LoadedFullDem | null> | null = null;

  public async getManifest(): Promise<DemManifest | null> {
    if (!this.manifestPromise) {
      this.manifestPromise = fetch('/dem/manifest.json')
        .then((res) => (res.ok ? (res.json() as Promise<DemManifest>) : null))
        .catch(() => null);
    }
    return this.manifestPromise;
  }

  /**
   * Legacy single-tile loader retained for API compatibility only.
   * Returns null under the unified un-spliced full-range DEM pipeline; callers should use loadFullRange().
   */
  public async loadTile(_id: VolcanoMorphologyId): Promise<LoadedDemTile | null> {
    return null;
  }

  /**
   * Legacy helper retained for API compatibility only (no separate spliced tiles are used).
   */
  public async loadAllDetailTiles(): Promise<LoadedDemTile[]> {
    return [];
  }

  /**
   * Loads the single, unified, un-spliced full-range GEBCO DEM binary (`public/dem/gebco_full.bin`)
   * covering the entire source NetCDF extent without any spliced overlay tiles.
   * The optional parameter is accepted for signature compatibility and ignored.
   */
  public async loadFullRange(
    _detailIds: VolcanoMorphologyId[] | 'all' | 'none' = 'none'
  ): Promise<LoadedFullDem | null> {
    if (!this.fullDemPromise) {
      this.fullDemPromise = (async () => {
        const manifest = await this.getManifest();
        const fullMeta = manifest?.fullRange;
        if (!manifest || !fullMeta) {
          return null;
        }
        try {
          const res = await fetch(`/dem/${fullMeta.file}`);
          if (!res.ok) {
            return null;
          }
          const buffer = await res.arrayBuffer();
          const elevationsM = new Int16Array(buffer);
          if (elevationsM.length !== fullMeta.gridWidth * fullMeta.gridHeight) {
            return null;
          }
          return {
            kind: 'full-range' as const,
            source: manifest.source,
            resolutionArcSec: fullMeta.resolutionArcSec ?? manifest.resolutionArcSec,
            gridWidth: fullMeta.gridWidth,
            gridHeight: fullMeta.gridHeight,
            worldWidthKm: fullMeta.worldWidthKm,
            worldHeightKm: fullMeta.worldHeightKm,
            latMin: fullMeta.latMin,
            latMax: fullMeta.latMax,
            lonMin: fullMeta.lonMin,
            lonMax: fullMeta.lonMax,
            centerLat: fullMeta.centerLat,
            centerLon: fullMeta.centerLon,
            elevationsM,
            meta: fullMeta,
            detailTiles: [],
          };
        } catch {
          return null;
        }
      })();
    }
    return this.fullDemPromise;
  }
}

/**
 * Bilinearly samples elevation in meters from a legacy square LoadedDemTile.
 */
export function sampleDetailTileMeters(
  tile: LoadedDemTile,
  localXKm: number,
  localZKm: number
): number {
  const n = tile.gridSize;
  const maxIdx = n - 1;
  const halfWorld = tile.worldSizeKm * 0.5;
  const fx = Math.max(0, Math.min(maxIdx, ((localXKm + halfWorld) / tile.worldSizeKm) * maxIdx));
  const fz = Math.max(0, Math.min(maxIdx, ((localZKm + halfWorld) / tile.worldSizeKm) * maxIdx));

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

/**
 * Bilinearly samples elevation in meters directly from the single continuous un-spliced
 * full-range GEBCO DEM grid (`gebco_full.bin`).
 * Coordinates: xKm in [-worldWidthKm/2, +worldWidthKm/2], zKm in [-worldHeightKm/2, +worldHeightKm/2].
 */
export function sampleFullDemBaseMeters(dem: LoadedFullDem, xKm: number, zKm: number): number {
  const w = dem.gridWidth;
  const h = dem.gridHeight;
  const maxX = w - 1;
  const maxZ = h - 1;
  const halfW = dem.worldWidthKm * 0.5;
  const halfH = dem.worldHeightKm * 0.5;

  const fx = Math.max(0, Math.min(maxX, ((xKm + halfW) / dem.worldWidthKm) * maxX));
  const fz = Math.max(0, Math.min(maxZ, ((zKm + halfH) / dem.worldHeightKm) * maxZ));

  const x0 = Math.floor(fx);
  const z0 = Math.floor(fz);
  const x1 = Math.min(maxX, x0 + 1);
  const z1 = Math.min(maxZ, z0 + 1);
  const tx = fx - x0;
  const tz = fz - z0;

  const data = dem.elevationsM;
  const row0 = z0 * w;
  const row1 = z1 * w;
  const v00 = data[row0 + x0];
  const v10 = data[row0 + x1];
  const v01 = data[row1 + x0];
  const v11 = data[row1 + x1];

  const top = v00 + (v10 - v00) * tx;
  const bottom = v01 + (v11 - v01) * tx;
  return top + (bottom - top) * tz;
}

/**
 * Bilinearly samples real elevation in meters from the loaded GEBCO DEM.
 * For LoadedFullDem, samples ONLY the single continuous un-spliced `gebco_full.bin` grid
 * directly (no spliced overlay tiles or radial feather-blending).
 */
export function sampleDemMeters(
  dem: LoadedFullDem | LoadedDemTile,
  xKm: number,
  zKm: number
): number {
  if (!isFullDem(dem)) {
    return sampleDetailTileMeters(dem, xKm, zKm);
  }
  return sampleFullDemBaseMeters(dem, xKm, zKm);
}
