#!/usr/bin/env python3
"""
Extracts 120 km x 120 km real-world topographic & bathymetric DEM tiles
for Philippine active volcanoes from a GEBCO NetCDF (.nc or .zip) archive.

Outputs:
  public/dem/<volcano_id>.bin   (little-endian Int16 elevation grid in meters,
                                 row-major North->South, West->East)
  public/dem/manifest.json      (metadata for the WebGL terrain loader)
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

WORLD_SIZE_KM = 120.0
GRID_SIZE = 257  # 256 segments -> 257x257 vertices (~469 m spacing, matches GEBCO 15 arc-sec)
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


def main() -> None:
    parser = argparse.ArgumentParser(description="Extract GEBCO DEM tiles for TephraPH WebGL")
    parser.add_argument(
        "input",
        type=pathlib.Path,
        help="Path to GEBCO .zip or .nc file",
    )
    parser.add_argument(
        "--out-dir",
        type=pathlib.Path,
        default=pathlib.Path(__file__).resolve().parent.parent / "public" / "dem",
        help="Output directory for binary DEM tiles",
    )
    args = parser.parse_args()

    raw_bytes, source_name = load_netcdf_bytes(args.input)
    args.out_dir.mkdir(parents=True, exist_ok=True)

    with netcdf_file(io.BytesIO(raw_bytes), "r", mmap=False) as nc:
        lat = np.asarray(nc.variables["lat"].data, dtype=np.float64)
        lon = np.asarray(nc.variables["lon"].data, dtype=np.float64)
        elev = np.asarray(nc.variables["elevation"].data, dtype=np.float32)

    lat_step_arcsec = abs(float(lat[1] - lat[0])) * 3600.0
    interp = RegularGridInterpolator(
        (lat, lon),
        elev,
        method="linear",
        bounds_error=False,
        fill_value=0.0,
    )

    half_km = WORLD_SIZE_KM * 0.5
    # Three.js PlaneGeometry vertex order: Z from -half_km (North) to +half_km (South)
    z_km = np.linspace(-half_km, half_km, GRID_SIZE)
    x_km = np.linspace(-half_km, half_km, GRID_SIZE)

    manifest = {
        "source": source_name,
        "resolutionArcSec": round(lat_step_arcsec, 2),
        "worldSizeKm": WORLD_SIZE_KM,
        "gridSize": GRID_SIZE,
        "dtype": "int16",
        "units": "meters",
        "volcanoes": {},
    }

    for v in VOLCANOES:
        center_lat = v["lat"]
        center_lon = v["lon"]
        km_per_deg_lon = KM_PER_DEG_LAT * math.cos(math.radians(center_lat))

        # North = -z_km => lat increases when z_km decreases
        target_lats = center_lat - (z_km / KM_PER_DEG_LAT)
        target_lons = center_lon + (x_km / km_per_deg_lon)

        grid_lat, grid_lon = np.meshgrid(target_lats, target_lons, indexing="ij")
        sample_pts = np.stack([grid_lat.ravel(), grid_lon.ravel()], axis=-1)
        sampled = interp(sample_pts).reshape((GRID_SIZE, GRID_SIZE))

        elev_i16 = np.clip(np.rint(sampled), -12000, 9000).astype("<i2")
        out_bin = args.out_dir / f"{v['id']}.bin"
        out_bin.write_bytes(elev_i16.tobytes())

        center_idx = GRID_SIZE // 2
        center_elev = int(elev_i16[center_idx, center_idx])
        min_elev = int(elev_i16.min())
        max_elev = int(elev_i16.max())

        manifest["volcanoes"][v["id"]] = {
            "file": f"{v['id']}.bin",
            "centerLat": center_lat,
            "centerLon": center_lon,
            "centerElevationM": center_elev,
            "minElevationM": min_elev,
            "maxElevationM": max_elev,
        }
        print(
            f"Extracted {v['id']:12s} -> {out_bin.name} "
            f"(center={center_elev:4d}m, min={min_elev:5d}m, max={max_elev:4d}m)"
        )

    manifest_path = args.out_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"Wrote manifest to {manifest_path}")


if __name__ == "__main__":
    main()
