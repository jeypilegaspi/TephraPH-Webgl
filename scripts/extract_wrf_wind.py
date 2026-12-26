#!/usr/bin/env python3
"""
WRF-ARW Wind Field Extractor & Namelist Generator for TephraPH WebGL.

1) Extract a compact 4D wind cube (.wrfwind.json) from any NCAR WRF-ARW output file
   (wrfout_d01_*.nc — supports both NetCDF-3 Classic via SciPy and NetCDF-4/HDF5 via netCDF4):
   - Destaggers Arakawa-C horizontal/vertical winds (U, V, W) onto mass points
   - Computes exact geopotential height ASL: Z = (PH + PHB) / 9.81
   - Rotates grid-relative (U, V) to earth-relative (u_east, v_north) via COSALPHA/SINALPHA
   - Keeps the full wrfout extent inside the GEBCO regional domain (0°N–25°N, 110°E–134°E),
     or crops to an optional --domain-km window around the selected volcano

   Example:
     python scripts/extract_wrf_wind.py path/to/wrfout_d01_2020-01-12_06_00_00 --volcano taal

2) Generate a ready-to-run WRF-ARW namelist.input configured for Desktop/WRF/run centered
   on any of the 6 Philippine active volcanoes:

   Example:
     python scripts/extract_wrf_wind.py --generate-namelist mayon --out namelist.input
"""

from __future__ import annotations

import argparse
import json
import math
import pathlib
from typing import Any

import numpy as np

WRF_G = 9.81
KM_PER_DEG_LAT = 111.32
GEBCO_LAT_MIN = 0.0
GEBCO_LAT_MAX = 25.0
GEBCO_LON_MIN = 110.0
GEBCO_LON_MAX = 134.0

VOLCANOES: dict[str, dict[str, Any]] = {
    "mayon": {"name": "Mount Mayon", "lat": 13.257, "lon": 123.685, "elev_m": 2462},
    "taal": {"name": "Taal Volcano", "lat": 14.002, "lon": 120.993, "elev_m": 311},
    "pinatubo": {"name": "Mount Pinatubo", "lat": 15.143, "lon": 120.350, "elev_m": 1486},
    "kanlaon": {"name": "Mount Kanlaon", "lat": 10.412, "lon": 123.132, "elev_m": 2465},
    "bulusan": {"name": "Mount Bulusan", "lat": 12.769, "lon": 124.056, "elev_m": 1565},
    "hibok-hibok": {"name": "Mount Hibok-Hibok", "lat": 9.203, "lon": 124.673, "elev_m": 1332},
}


def open_wrf_dataset(path: pathlib.Path) -> tuple[dict[str, np.ndarray], list[str]]:
    """Reads WRF variables via netCDF4 (if installed) or scipy.io.netcdf_file (NetCDF-3)."""
    var_names = ["U", "V", "W", "PH", "PHB", "XLAT", "XLONG", "COSALPHA", "SINALPHA", "XTIME"]
    data: dict[str, np.ndarray] = {}
    times: list[str] = []

    try:
        import netCDF4  # type: ignore

        with netCDF4.Dataset(str(path), "r") as ds:
            for name in var_names:
                if name in ds.variables:
                    data[name] = np.asarray(ds.variables[name][:], dtype=np.float32)
            if "Times" in ds.variables:
                raw_t = ds.variables["Times"][:]
                for row in raw_t:
                    times.append(b"".join(row).decode("ascii", errors="ignore").strip())
        return data, times
    except ImportError:
        pass

    from scipy.io import netcdf_file

    with netcdf_file(str(path), "r", mmap=False) as nc:
        for name in var_names:
            if name in nc.variables:
                data[name] = np.asarray(nc.variables[name].data, dtype=np.float32)
        if "Times" in nc.variables:
            raw_t = nc.variables["Times"].data
            for row in raw_t:
                times.append(b"".join(row).decode("ascii", errors="ignore").strip())
    return data, times


def extract_wrf_wind(
    wrf_path: pathlib.Path,
    volcano_id: str,
    out_path: pathlib.Path,
    stride_xy: int = 1,
    max_levels: int = 32,
    domain_km: float = 0.0,
) -> None:
    if volcano_id not in VOLCANOES:
        raise ValueError(f"Unknown volcano '{volcano_id}'. Choose from: {', '.join(VOLCANOES)}")

    v_meta = VOLCANOES[volcano_id]
    data, times = open_wrf_dataset(wrf_path)
    if "U" not in data or "V" not in data:
        raise ValueError(f"{wrf_path} does not contain WRF variables U and V.")

    u_stag = data["U"]  # [nt, nz, ny, nx+1]
    v_stag = data["V"]  # [nt, nz, ny+1, nx]
    nt, nz, ny, nx_stag = u_stag.shape
    nx = nx_stag - 1

    # Arakawa-C horizontal destaggering onto mass points
    u_mass = 0.5 * (u_stag[:, :, :, :-1] + u_stag[:, :, :, 1:])
    v_mass = 0.5 * (v_stag[:, :, :-1, :] + v_stag[:, :, 1:, :])

    # Rotate grid-relative -> earth-relative winds using COSALPHA / SINALPHA
    if "COSALPHA" in data and "SINALPHA" in data:
        ca = data["COSALPHA"][:, None, :, :]
        sa = data["SINALPHA"][:, None, :, :]
        u_east = u_mass * ca - v_mass * sa
        v_north = u_mass * sa + v_mass * ca
    else:
        u_east = u_mass
        v_north = v_mass

    # Vertical destaggering for W and geopotential height Z = (PH + PHB) / 9.81
    if "W" in data:
        w_stag = data["W"]
        w_up = 0.5 * (w_stag[:, :-1, :, :] + w_stag[:, 1:, :, :])
    else:
        w_up = np.zeros_like(u_east)

    if "PH" in data and "PHB" in data:
        z_stag = (data["PH"] + data["PHB"]) / WRF_G
        z_km = (0.5 * (z_stag[:, :-1, :, :] + z_stag[:, 1:, :, :])) / 1000.0
    else:
        frac = (np.arange(nz, dtype=np.float32) + 0.5) / nz
        z_1d = 0.1 + 28.0 * np.power(frac, 1.35)
        z_km = np.broadcast_to(z_1d[None, :, None, None], u_east.shape).copy()

    # Keep full wrfout domain inside GEBCO regional bounds (or crop to optional --domain-km around volcano)
    j_slice = slice(0, ny, max(1, stride_xy))
    i_slice = slice(0, nx, max(1, stride_xy))
    min_lat = max_lat = min_lon = max_lon = None
    j_south_to_north = True

    if "XLAT" in data and "XLONG" in data:
        xlat = data["XLAT"][0]
        xlong = data["XLONG"][0]
        j_south_to_north = bool(xlat[-1, 0] >= xlat[0, 0])
        if domain_km > 0.0:
            pad_deg_lat = (domain_km * 0.55) / KM_PER_DEG_LAT
            pad_deg_lon = pad_deg_lat / math.cos(math.radians(v_meta["lat"]))
            mask = (
                (xlat >= v_meta["lat"] - pad_deg_lat)
                & (xlat <= v_meta["lat"] + pad_deg_lat)
                & (xlong >= v_meta["lon"] - pad_deg_lon)
                & (xlong <= v_meta["lon"] + pad_deg_lon)
            )
        else:
            mask = (
                (xlat >= GEBCO_LAT_MIN - 0.5)
                & (xlat <= GEBCO_LAT_MAX + 0.5)
                & (xlong >= GEBCO_LON_MIN - 0.5)
                & (xlong <= GEBCO_LON_MAX + 0.5)
            )
        jj, ii = np.where(mask)
        if len(jj) >= 2 and len(ii) >= 2:
            j_slice = slice(int(jj.min()), int(jj.max()) + 1, max(1, stride_xy))
            i_slice = slice(int(ii.min()), int(ii.max()) + 1, max(1, stride_xy))
        sub_lat = xlat[j_slice, i_slice]
        sub_lon = xlong[j_slice, i_slice]
        min_lat, max_lat = float(sub_lat.min()), float(sub_lat.max())
        min_lon, max_lon = float(sub_lon.min()), float(sub_lon.max())

    # Subsample vertical levels evenly if WRF has > max_levels
    if nz > max_levels:
        k_idx = np.unique(np.linspace(0, nz - 1, max_levels).round().astype(int))
    else:
        k_idx = np.arange(nz)

    u_sub = u_east[:, k_idx, :, :][:, :, j_slice, i_slice]
    v_sub = v_north[:, k_idx, :, :][:, :, j_slice, i_slice]
    w_sub = w_up[:, k_idx, :, :][:, :, j_slice, i_slice]
    z_sub = z_km[:, k_idx, :, :][:, :, j_slice, i_slice]

    nt_o, nz_o, ny_o, nx_o = u_sub.shape

    if "XTIME" in data and len(data["XTIME"]) >= nt_o:
        t_offsets = (data["XTIME"][:nt_o] - data["XTIME"][0]).tolist()
    else:
        t_offsets = [float(t * 60.0) for t in range(nt_o)]

    payload: dict[str, Any] = {
        "source": wrf_path.name,
        "volcano": volcano_id,
        "nx": int(nx_o),
        "ny": int(ny_o),
        "nz": int(nz_o),
        "nt": int(nt_o),
        "jIsSouthToNorth": j_south_to_north,
        "startTimestamp": times[0] if times else "WRF T+0",
        "timeOffsetsMin": [round(float(x), 2) for x in t_offsets],
        "uEastMs": [round(float(x), 3) for x in u_sub.ravel()],
        "vNorthMs": [round(float(x), 3) for x in v_sub.ravel()],
        "wUpMs": [round(float(x), 3) for x in w_sub.ravel()],
        "zKmASL": [round(float(x), 3) for x in z_sub.ravel()],
    }
    if min_lat is not None:
        payload["minLat"] = round(min_lat, 5)
        payload["maxLat"] = round(max_lat, 5)
        payload["minLon"] = round(min_lon, 5)
        payload["maxLon"] = round(max_lon, 5)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload), encoding="utf-8")
    print(
        f"Extracted WRF wind cube -> {out_path} ({nx_o}x{ny_o}x{nz_o}, {nt_o} frames, "
        f"{out_path.stat().st_size / 1024:.1f} KB)"
    )


def build_wrf_namelist(volcano_id: str) -> str:
    if volcano_id not in VOLCANOES:
        raise ValueError(f"Unknown volcano '{volcano_id}'.")
    v = VOLCANOES[volcano_id]
    return f"""! WRF-ARW namelist.input for {v['name']} ({v['lat']} N, {v['lon']} E)
! Matches TephraPH WebGL 120 km x 120 km volcano domain (2 km resolution, 45 vertical eta levels)
! Place in Desktop/WRF/run/ alongside WPS met_em.d01.* files, then extract output with:
!   python scripts/extract_wrf_wind.py wrfout_d01_* --volcano {volcano_id}

&time_control
 run_hours                           = 6,
 history_interval                    = 15,
 frames_per_outfile                  = 25,
 io_form_history                     = 2,
 io_form_input                       = 2,
 io_form_boundary                    = 2,
/

&domains
 time_step                           = 10,
 max_dom                             = 1,
 e_we                                = 65,
 e_sn                                = 65,
 e_vert                              = 45,
 p_top_requested                     = 2000,
 dx                                  = 2000,
 dy                                  = 2000,
/

&physics
 mp_physics                          = 6,
 ra_lw_physics                       = 4,
 ra_sw_physics                       = 4,
 sf_sfclay_physics                   = 1,
 sf_surface_physics                  = 2,
 bl_pbl_physics                      = 1,
 gwd_opt                             = 3,
 cu_physics                          = 0,
/

&dynamics
 hybrid_opt                          = 2,
 w_damping                           = 1,
 diff_opt                            = 2,
 km_opt                              = 4,
 damp_opt                            = 3,
/
"""


def main() -> None:
    parser = argparse.ArgumentParser(description="WRF-ARW Wind Extractor & Namelist Generator")
    parser.add_argument("input", nargs="?", type=pathlib.Path, help="Path to wrfout_d01_*.nc file")
    parser.add_argument("--volcano", default="mayon", choices=sorted(VOLCANOES.keys()))
    parser.add_argument("--out", type=pathlib.Path, default=None)
    parser.add_argument("--stride", type=int, default=1, help="Horizontal subsampling stride")
    parser.add_argument("--max-levels", type=int, default=32, help="Max vertical levels to keep")
    parser.add_argument(
        "--domain-km",
        type=float,
        default=0.0,
        help="Optional crop width (km) around volcano (0 = keep full wrfout within GEBCO range)",
    )
    parser.add_argument(
        "--generate-namelist",
        choices=sorted(VOLCANOES.keys()),
        default=None,
        help="Write a ready-to-run WRF-ARW namelist.input for a Philippine volcano",
    )
    args = parser.parse_args()

    if args.generate_namelist:
        nl = build_wrf_namelist(args.generate_namelist)
        out = args.out or pathlib.Path(f"namelist.input.{args.generate_namelist}")
        out.write_text(nl, encoding="utf-8")
        print(f"Wrote WRF-ARW namelist -> {out}")
        return

    if not args.input:
        parser.error("Provide a wrfout_d01_*.nc file or use --generate-namelist <volcano>.")

    out = args.out or (
        pathlib.Path(__file__).resolve().parent.parent
        / "public"
        / "wrf"
        / f"{args.volcano}_wind.wrfwind.json"
    )
    extract_wrf_wind(
        args.input,
        args.volcano,
        out,
        stride_xy=args.stride,
        max_levels=args.max_levels,
        domain_km=args.domain_km,
    )


if __name__ == "__main__":
    main()
