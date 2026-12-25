# TephraPH WebGL

Interactive 4D Philippine volcanic tephra dispersion, plume dynamics, and ground deposit (isopach) visualization built with **Vite**, **TypeScript**, and **Three.js (WebGL)**.

## Features
- **Philippine Active Volcano Presets**: Switch between **Mount Mayon**, **Taal Volcano**, **Mount Pinatubo (1991 VEI 6)**, **Mount Kanlaon**, **Mount Bulusan**, and **Mount Hibok-Hibok**, each with real GEBCO 15″ topography & bathymetry, nearby town markers, and historical eruption + wind defaults.
- **Custom Eruption & Simulation Durations**: Independently set how long the volcano erupts (`Eruption min`) and the total simulation window (`Simulation min`), with a live cutoff marker on the 4D timeline.
- **Time-Variable Forcing Schedule (with `d/dt` Rates of Change)**: Load CSV or JSON schedules defining column height, mass eruption rate (MER), wind speed, wind azimuth, wind shear, and optional explicit rate-of-change (`d_*_per_min`) derivatives per timestamp using **Cubic Hermite**, **Linear**, or **Step** interpolation, complete with a live sparkline chart and instantaneous `d/dt` readout.
- **Real-Time Isopach Heatmap & 3D Contours**: Dynamic WebGL `DataTexture` plus Marching Squares 3D vector isopach contour lines draped over the GEBCO terrain (`0.5 mm` to `40 cm`).
- **Live Hover-to-Inspect**: Hover anywhere on the 3D map to inspect Lat/Lon, distance & bearing from the vent, GEBCO elevation/depth, tephra load (`kg/m²`), estimated thickness (`mm`/`cm`), and ashfall hazard level.
- **Import / Export Deposit Contour Maps**: Drag-and-drop or import `.csv`, Tephra2/Tephra4D `.txt`/`.dat`, ESRI ASCII Grid `.asc`, or `.geojson` files to render as 3D isopach contour maps, or export the live deposit to georeferenced CSV.

## Getting Started

```powershell
cd "C:\Users\John Paul\Desktop\TephraPH WebGL"
npm.cmd install
npm.cmd run dev
```

Then open the local URL printed by Vite (default: `http://localhost:5173`).

## Real GEBCO Topographic DEMs
High-resolution **15 arc-second (~460 m)** `257×257` binary DEM tiles (`public/dem/*.bin` + `public/dem/manifest.json`) are pre-extracted from GEBCO NetCDF bathymetry/topography data. To regenerate tiles from a newer GEBCO `.zip` or `.nc` file:

```powershell
python scripts/extract_gebco_dems.py "path\to\GEBCO_archive.zip"
```

## Build for Production

```powershell
npm.cmd run build
```
