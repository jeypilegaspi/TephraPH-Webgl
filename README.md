# TephraPH WebGL

Interactive 4D Philippine volcanic tephra dispersion, coupled hot-gas plume dynamics, Voellmy–Salm pyroclastic density current (PDC) modeling, and ground deposit (isopach) visualization built with **Vite**, **TypeScript**, and **Three.js (WebGL)**.

See [PHYSICS_REFERENCES.md](PHYSICS_REFERENCES.md) for the complete set of governing equations and peer-reviewed literature citations.

## Features

- **Philippine Active Volcano Presets**: Switch between **Mount Mayon**, **Taal Volcano**, **Mount Pinatubo (1991 VEI 6)**, **Mount Kanlaon**, **Mount Bulusan**, and **Mount Hibok-Hibok**, each with real GEBCO 15″ topography & bathymetry, nearby town markers, and historical eruption + wind defaults.
- **Coupled 1D Bent-Over Hot-Gas Plume & Tropical Atmosphere Physics**: Real-time MTT/Woods/Bursik bent-over buoyant plume solver in true `km ASL` (decoupled from visual vertical exaggeration), Philippine Tropical Standard Atmosphere, Costa et al. umbrella gravity-current spreading, Ganser non-spherical clast drag with Cunningham slip correction, bimodal grain-size column-margin fallout, wet/electrostatic ash aggregation, and exact solid-mass conservation.
- **Dedicated Voellmy–Salm Pyroclastic Density Current (PDC) Engine**: Models partial and full column-collapse ignimbrites and surges with dynamic valley-filling topographic feedback, progressive basal aggradation, lahar-source volume telemetry, adjustable partial collapse (`PDC %`) and basal friction (`μ`), and buoyant co-ignimbrite ("phoenix") fine-ash elutriation.
- **Custom Eruption & Simulation Durations (`1×–100×` Playback)**: Independently set `Eruption (min)` and `Simulation (min)` windows with a live cutoff marker on the 4D timeline, `1×–100×` playback speeds, and an `Auto-Orbit Camera` mode.
- **Time-Variable Forcing Schedule (with `d/dt` Rates of Change)**: Load CSV or JSON schedules (or download a volcano-specific `Sample CSV`) driving column height, MER, wind speed, wind azimuth, wind shear, `pdc_pct`, `pdc_mu`, magma temperature, gas fraction, wet aggregation, grain size (`Φ`), eddy diffusivity (`Kₕ`), and optional explicit `d/dt` derivative columns using **Cubic Hermite**, **Linear**, or **Step** interpolation with a live sparkline chart and instantaneous derivative readouts.
- **Holographic 3D Altitude Ruler**: Minimalist floating vertical true-ASL scale aligned to terrain elevation under any vertical exaggeration (`1×–5×`); clamp anywhere on land or sea via `⊕ Clamp` or `Shift+Click`, snap back to the vent summit, and toggle directly from the HUD.
- **Real-Time Isopach Heatmap, 3D Contours & Wind Vectors**: Dynamic WebGL `DataTexture`, Marching Squares 3D vector isopach contour lines (`0.5 mm` to `40 cm`) draped over GEBCO terrain, altitude-stratified 3D wind field arrows, and terrain contour wireframe toggle.
- **Live Hover-to-Inspect**: Hover anywhere on the 3D map to inspect Lat/Lon, distance & bearing from the vent, GEBCO elevation/depth, tephra load (`kg/m²`), estimated thickness (`mm`/`cm`), PDC valley fill (`m`), and ashfall hazard level.
- **Import / Export Deposit Maps, PNGs & 3-Act HD/4K Video**:
  - Drag-and-drop or import `.csv`, Tephra2/Tephra4D `.txt`/`.dat`, ESRI ASCII Grid `.asc`, or `.geojson` files as 3D isopach contour maps, or export live deposits to georeferenced CSV.
  - Export **3D Photo PNG** snapshots and top-down georeferenced **2D Raster PNG** maps (GEBCO hillshade + isopach contours).
  - Record **3-Act Video** (opening fade-in, live simulation, top-down pan to GEBCO deposit snapshot, and branded outro) in **FFmpeg 1080p MP4** or **FFmpeg 4K MP4** (via the built-in `ffmpeg-static` Vite server middleware), or client-side **Raw 720p WebM**.

## Getting Started

From the repository root:

```bash
npm install
npm run dev
```

*(On Windows PowerShell with restricted script execution policies, use `npm.cmd install` and `npm.cmd run dev`.)*

Then open the local URL printed by Vite (default: `http://localhost:5173`).

## Real GEBCO Topographic DEMs

High-resolution **15 arc-second (~460 m)** `257×257` binary DEM tiles (`public/dem/*.bin` + `public/dem/manifest.json`) are pre-extracted from GEBCO NetCDF bathymetry/topography data across a `120 km × 120 km` domain per volcano. To regenerate tiles from a newer GEBCO `.zip` or `.nc` file:

```bash
python scripts/extract_gebco_dems.py "path/to/GEBCO_archive.zip"
```

## Build & Preview for Production

```bash
npm run build
npm run preview
```

*(Both `npm run dev` and `npm run preview` mount the local `/api/ffmpeg/*` middleware required for FFmpeg 1080p/4K MP4 video exports; static hosting without the middleware automatically supports client-side Raw 720p WebM recording.)*
