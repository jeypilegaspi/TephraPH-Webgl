#!/usr/bin/env python3
"""
Extracts a SINGLE, unified, un-spliced full-range topographic & bathymetric
GEBCO DEM binary directly from a GEBCO NetCDF (.nc or .zip) archive covering
the ENTIRE dataset lat/lon extent (e.g., 0°N–25°N, 110°E–134°E):

Outputs:
  public/dem/gebco_full.bin   (little-endian Int16 elevation in meters,
                               row-major North->South, West->East,
                               default 2881x3001 = 30 arc-sec / ~925 m uniform)
  public/dem/manifest.json    (fullRange bounds & volcano reference metadata)
"""

from __future__ import annotations

import argparse
import io
import json
import math
import pathlib
import zipfile
import numpy as np
from scipy.io import netcdf_file
from scipy.interpolate import RegularGridInterpolator

# Exact stride-2 uniform downsample of GEBCO 15-arcsec (5760 lon x 6000 lat)
# -> 2881 x 3001 vertices at exact 30.0 arc-sec (~906 m x 928 m) everywhere, ~16.5 MiB Int16 LE.
FULL_GRID_WIDTH = 2881
FULL_GRID_HEIGHT = 3001
KM_PER_DEG_LAT = 111.32

VOLCANOES = [
    {"id": "mayon", "name": "Mount Mayon", "lat": 13.257, "lon": 123.685},
    {"id": "taal", "name": "Taal Volcano", "lat": 14.002, "lon": 120.993},
    {"id": "pinatubo", "name": "Mount Pinatubo", "lat": 15.143, "lon": 120.350},
    {"id": "kanlaon", "name": "Mount Kanlaon", "lat": 10.412, "lon": 123.132},
    {"id": "bulusan", "name": "Mount Bulusan", "lat": 12.769, "lon": 124.056},
    {"id": "hibok-hibok", "name": "Mount Hibok-Hibok", "lat": 9.203, "lon": 124.673},
]


def load_netcdf_bytes(input_path: pathlib.Path) -> tuple[bytes, str]:
    if input_path.suffix.lower() == ".zip":
        with zipfile.ZipFile(input_path, "r") as zf:
            nc_names = [n for n in zf.namelist() if n.lower().endswith(".nc")]
            if not nc_names:
                raise FileNotFoundError(f"No .nc file found inside {input_path}")
            source_name = nc_names[0]
            return zf.read(source_name), source_name
    return input_path.read_bytes(), input_path.name


def resolve_axis_outer_bounds(axis: np.ndarray) -> tuple[float, float, float]:
    """
    Resolves exact outer lat/lon bounds for GEBCO NetCDF axes.
    GEBCO grids are pixel-registered (cell centers at min + 0.5*step .. max - 0.5*step),
    so expanding by 0.5*step recovers the exact dataset domain (e.g. 0.0..25.0, 110.0..134.0).
    """
    step = abs(float(axis[1] - axis[0]))
    a_min = float(axis.min())
    a_max = float(axis.max())
    edge_min = a_min - 0.5 * step
    edge_max = a_max + 0.5 * step

    if (
        abs(edge_min - round(edge_min, 4)) < 1e-6
        and abs(edge_max - round(edge_max, 4)) < 1e-6
    ):
        return round(edge_min, 6), round(edge_max, 6), step
    return round(a_min, 6), round(a_max, 6), step


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Extract a single unified un-spliced full-range GEBCO DEM for TephraPH WebGL"
    )
    parser.add_argument(
        "input",
        type=pathlib.Path,
        help="Path to GEBCO .zip or .nc file",
    )
    parser.add_argument(
        "--out-dir",
        type=pathlib.Path,
        default=pathlib.Path(__file__).resolve().parent.parent / "public" / "dem",
        help="Output directory for gebco_full.bin and manifest.json",
    )
    parser.add_argument(
        "--full-width",
        type=int,
        default=FULL_GRID_WIDTH,
        help=f"Unified full-range DEM grid width in vertices (default: {FULL_GRID_WIDTH})",
    )
    parser.add_argument(
        "--full-height",
        type=int,
        default=FULL_GRID_HEIGHT,
        help=f"Unified full-range DEM grid height in vertices (default: {FULL_GRID_HEIGHT})",
    )
    args = parser.parse_args()

    raw_bytes, source_name = load_netcdf_bytes(args.input)
    args.out_dir.mkdir(parents=True, exist_ok=True)

    with netcdf_file(io.BytesIO(raw_bytes), "r", mmap=False) as nc:
        lat = np.asarray(nc.variables["lat"].data, dtype=np.float64)
        lon = np.asarray(nc.variables["lon"].data, dtype=np.float64)
        elev = np.asarray(nc.variables["elevation"].data, dtype=np.float32)

    # Ensure ascending axes for RegularGridInterpolator
    if lat[0] > lat[-1]:
        lat = lat[::-1]
        elev = elev[::-1, :]
    if lon[0] > lon[-1]:
        lon = lon[::-1]
        elev = elev[:, ::-1]

    lat_min, lat_max, dlat = resolve_axis_outer_bounds(lat)
    lon_min, lon_max, dlon = resolve_axis_outer_bounds(lon)
    native_arcsec = round(dlat * 3600.0, 2)

    center_lat_full = round(0.5 * (lat_min + lat_max), 6)
    center_lon_full = round(0.5 * (lon_min + lon_max), 6)
    km_per_deg_lon_full = KM_PER_DEG_LAT * math.cos(math.radians(center_lat_full))
    world_width_km = round((lon_max - lon_min) * km_per_deg_lon_full, 3)
    world_height_km = round((lat_max - lat_min) * KM_PER_DEG_LAT, 3)

    interp = RegularGridInterpolator(
        (lat, lon),
        elev,
        method="linear",
        bounds_error=False,
        fill_value=0.0,
    )

    # Extract ONE single, unified, un-spliced full-range regional DEM
    # Row-major North->South (lat_max -> lat_min), West->East (lon_min -> lon_max)
    full_w = int(args.full_width)
    full_h = int(args.full_height)
    full_lats = np.clip(np.linspace(lat_max, lat_min, full_h), float(lat[0]), float(lat[-1]))
    full_lons = np.clip(np.linspace(lon_min, lon_max, full_w), float(lon[0]), float(lon[-1]))
    full_grid_lat, full_grid_lon = np.meshgrid(full_lats, full_lons, indexing="ij")
    full_pts = np.stack([full_grid_lat.ravel(), full_grid_lon.ravel()], axis=-1)
    full_sampled = interp(full_pts).reshape((full_h, full_w))

    full_elev_i16 = np.clip(np.rint(full_sampled), -12000, 9000).astype("<i2")
    full_bin_name = "gebco_full.bin"
    full_out_bin = args.out_dir / full_bin_name
    full_out_bin.write_bytes(full_elev_i16.tobytes())

    full_min_elev = int(full_elev_i16.min())
    full_max_elev = int(full_elev_i16.max())
    full_res_arcsec = round(((lat_max - lat_min) / (full_h - 1)) * 3600.0, 2)

    print(
        f"Extracted UNIFIED FULL RANGE -> {full_bin_name} "
        f"({full_w}x{full_h}, {full_out_bin.stat().st_size / (1024 * 1024):.2f} MiB, "
        f"res={full_res_arcsec}\" from native {native_arcsec}\", "
        f"lat=[{lat_min}, {lat_max}], lon=[{lon_min}, {lon_max}], "
        f"world={world_width_km:.3f}x{world_height_km:.3f} km, "
        f"min={full_min_elev}m, max={full_max_elev}m)"
    )

    # Sample reference elevation stats for each volcano directly from the unified grid
    unified_interp = RegularGridInterpolator(
        (full_lats[::-1], full_lons),
        full_elev_i16[::-1, :].astype(np.float32),
        method="linear",
        bounds_error=False,
        fill_value=0.0,
    )

    manifest = {
        "source": source_name,
        "resolutionArcSec": full_res_arcsec,
        "nativeResolutionArcSec": native_arcsec,
        "worldSizeKm": max(world_width_km, world_height_km),
        "gridSize": full_w,
        "dtype": "int16",
        "units": "meters",
        "unified": True,
        "fullRange": {
            "file": full_bin_name,
            "latMin": lat_min,
            "latMax": lat_max,
            "lonMin": lon_min,
            "lonMax": lon_max,
            "gridWidth": full_w,
            "gridHeight": full_h,
            "centerLat": center_lat_full,
            "centerLon": center_lon_full,
            "worldWidthKm": world_width_km,
            "worldHeightKm": world_height_km,
            "minElevationM": full_min_elev,
            "maxElevationM": full_max_elev,
            "resolutionArcSec": full_res_arcsec,
        },
        "volcanoes": {},
    }

    for v in VOLCANOES:
        center_lat = v["lat"]
        center_lon = v["lon"]
        center_elev = int(round(float(unified_interp([[center_lat, center_lon]])[0])))
        # Local ~60 km window stats directly from unified grid (no separate spliced tile)
        lat_mask = (full_lats >= center_lat - 0.54) & (full_lats <= center_lat + 0.54)
        lon_mask = (full_lons >= center_lon - 0.55) & (full_lons <= center_lon + 0.55)
        window = full_elev_i16[np.ix_(lat_mask, lon_mask)]
        min_elev = int(window.min()) if window.size else center_elev
        max_elev = int(window.max()) if window.size else center_elev

        manifest["volcanoes"][v["id"]] = {
            "file": full_bin_name,
            "centerLat": center_lat,
            "centerLon": center_lon,
            "centerElevationM": center_elev,
            "minElevationM": min_elev,
            "maxElevationM": max_elev,
        }
        print(
            f"Volcano {v['id']:12s} (unified 30\"): "
            f"center={center_elev:4d}m, local_min={min_elev:5d}m, local_max={max_elev:4d}m"
        )

    manifest_path = args.out_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote unified manifest to {manifest_path}")


if __name__ == "__main__":
    main()
