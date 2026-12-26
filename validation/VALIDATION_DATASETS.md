# TephraPH WebGL — Real Event Parameters & Field Validation Records

This directory contains peer-reviewed **Eruption Source Parameters (ESPs)**, **actual observed field/marine tephra records**, **pyroclastic density current (PDC) records**, **actual WMO/NOAA IGRA2 upper-air radiosonde soundings**, and **ERA5 hourly meteorological records** for validating **TephraPH WebGL** (`Tephra4D WebGL`) against four historical Philippine eruptions:

1. **Mount Pinatubo — June 15, 1991 Climactic Eruption (VEI 6)** *(Primary Regional + Stratospheric + PDC + Wet Deposition Benchmark)*
2. **Taal Volcano — January 12–13, 2020 Phreatomagmatic Eruption (VEI 4)** *(Primary Phreatomagmatic + Wet Aggregation + Base Surge Benchmark)*
3. **Mount Mayon — January 22–23, 2018 Phreatomagmatic / Lava-Fountaining Sequence (VEI 3)** *(Vulcanian–Subplinian + Valley PDC Benchmark)*
4. **Mount Kanlaon — June 3 & December 9, 2024 Explosive Vulcanian Eruptions** *(Short-Duration Explosive Plume + Proximal PDC Benchmark)*

---

## Ready-to-Import Validation Files

| File | Purpose | How to Use in TephraPH WebGL |
| :--- | :--- | :--- |
| [pinatubo_1991_forcing_schedule.csv](pinatubo_1991_forcing_schedule.csv) | 9-hour climactic forcing schedule (13:42–22:42 PHT + 3 h settling) | Select **Mount Pinatubo** -> **Time-Variable Forcing** -> Load CSV |
| [pinatubo_1991_observed_deposit.csv](pinatubo_1991_observed_deposit.csv) | 59 real Layer C thickness/mass points (48 Luzon + 11 South China Sea) | **Import Deposit Map** (strictly numeric CSV for `depositImport.ts`) |
| [pinatubo_1991_station_records.csv](pinatubo_1991_station_records.csv) | Annotated station metadata, ranges, grain size ($Md_\phi, \sigma_\phi$), max pumice | Reference table for point-by-point error metrics |
| [taal_2020_forcing_schedule.csv](taal_2020_forcing_schedule.csv) | 16-hour Jan 12–13 forcing schedule calibrated to Tanay 98433 sounding | Select **Taal Volcano** -> **Time-Variable Forcing** -> Load CSV |
| [taal_2020_observed_deposit.csv](taal_2020_observed_deposit.csv) | 18 real observed field/vetted thickness sites (TVI to Quezon City) | **Import Deposit Map** (strictly numeric CSV for `depositImport.ts`) |
| [taal_2020_station_records.csv](taal_2020_station_records.csv) | Annotated site metadata, distances, and Balangue-Tarriela/Lagmay notes | Reference table for point-by-point validation |
| [mayon_2018_jan22_forcing_schedule.csv](mayon_2018_jan22_forcing_schedule.csv) | Jan 22–23 eruptive pulse schedule calibrated to Legazpi 98444 sounding | Select **Mount Mayon** -> **Time-Variable Forcing** -> Load CSV |
| [kanlaon_2024_dec09_forcing_schedule.csv](kanlaon_2024_dec09_forcing_schedule.csv) | Dec 9 15:03 PHT (3 min 55 s) explosive Vulcanian schedule + ERA5 wind | Select **Mount Kanlaon** -> **Time-Variable Forcing** -> Load CSV |
| [philippine_eruption_radiosondes.csv](philippine_eruption_radiosondes.csv) | Actual WMO/NOAA IGRA2 soundings + Cubi Point June 15 profile | Reference vertical $T(z)$ & wind profiles for atmosphere/WRF validation |

> **Coupled Buoyancy vs. Prescribed Height Tip:** In `src/timeSeries.ts`, supplying a `column_height_km` column automatically prescribes the observed column height (`coupledBuoyancy = false`) to isolate **ADS dispersion & deposition validation**. To validate the **1D MTT/Woods/FPLUME coupled plume height solver** itself, remove the `column_height_km` column from the forcing CSV so the simulator predicts LNB and top height purely from `mer`, `magma_temp_c`, `gas_wt_pct`, and atmospheric humidity/wind.

---

## Key Calibration Findings & Integrated Mass-Conservation Table (`validation/*.csv` & `src/presets.ts`)

### Calibrated Forcing-Schedule Mass Budget (Exact Hermite Integration in `simulation.ts`)

| Event | Schedule Duration (Active) | Peak MER ($\times 10^7\text{ kg/s}$) | Coupled 1D Plume Top (Full / Conv.) | Total Solid Mass (kg) | Airfall Solid Mass & Bulk Vol (Sim vs. Obs) | PDC Solid Mass & Bulk Vol (Sim vs. Obs) |
| :--- | :--- | :---: | :---: | :---: | :--- | :--- |
| **Pinatubo 1991 (VEI 6)** | `545 min` (`544.5 min`) | `125.0` (`1.25×10⁹ kg/s`) | `35.53` / `28.42 km ASL` *(obs 34–40 km)* | `1.177 × 10¹³` | **`4.46 × 10¹² kg`** (`4.06 km³` @ 1100 kg/m³; **+1.4%** vs `4.40 × 10¹²`, obs `3.4–4.4 km³`) | **`7.31 × 10¹² kg`** (`5.41 km³` @ 1350 kg/m³; **-1.2%** vs `7.40 × 10¹²`, obs `5.5 ± 0.5 km³`) |
| **Taal 2020 (VEI 4)** | `960 min` (`948.0 min`, 4 bursts) | `1.50` (`1.50×10⁷ kg/s`) | `16.51` / `15.19 km ASL` *(obs 16–21 km)* | `1.004 × 10¹¹` | **`7.48 × 10¹⁰ kg`** (`0.0748 km³` @ 1000 kg/m³; **-0.3%** vs `7.50 × 10¹⁰`, obs `0.057–0.090 km³`) | **`2.56 × 10¹⁰ kg`** (`0.0190 km³` @ 1350 kg/m³; **-0.3%** vs `2.57 × 10¹⁰`, obs `0.019 ± 0.003 km³`) |
| **Mayon Jan 22–23, 2018 (VEI 3)** | `360 min` (`355.5 min`) | `0.012` (`1.20×10⁵ kg/s`) | `7.45` / `7.11 km ASL` *(obs ~7.5 km ASL)* | `2.306 × 10⁹` | **`1.69 × 10⁹ kg`** (`0.0017 km³` @ 1000 kg/m³; sustained 2.5–3.0 km fountaining + 5 km pulses) | **`6.21 × 10⁸ kg`** (`0.0005 km³` @ 1350 kg/m³; `pdc_pct = 25–35%`, `mu = 0.14`) |
| **Kanlaon Dec 9, 2024** | `4.0 min` (`3 min 55 s`) | `0.012` (`1.20×10⁵ kg/s`) | `6.47` / `6.13 km ASL` *(obs ~6.5 km ASL)* | `2.356 × 10⁷` | **`1.39 × 10⁷ kg`** (`~1.4 × 10⁻⁵ km³`; 4 km above-summit WSW Vulcanian blast) | **`9.70 × 10⁶ kg`** (`~7.2 × 10⁻⁶ km³`; `pdc_pct = 35–45%`, `mu = 0.16`) |

1. **Pinatubo June 15, 1991 Wind Shear & Typhoon Yunya Passage:** In `src/wrfWindModel.ts`, `windDirectionDeg` is the azimuth the wind blows **TOWARD** at $z = 0\text{ km}$, `windShearDeg` adds linearly across the troposphere ($0\text{–}18\text{ km}$ ASL) and caps at `1.0` above $18\text{ km}$ ASL (so `windDirectionDeg + windShearDeg` is the exact stratospheric azimuth), while stratospheric wind speeds sustain a `~70%` floor above $15\text{ km}$ ASL. During the June 15 climax, Typhoon Yunya passed 75 km NE of Pinatubo moving WNW (Paladio-Melosantos et al., 1996, Fig. 14C; Oswalt et al., 1996), swinging low-level cyclonic winds clockwise from **SSE (`155°`)** -> **SSW (`190°–195°`)** -> **WSW (`215°–225°`)** beneath steady **W/WSW stratospheric easterlies** so density-weighted fine-ash trajectories land across the South China Sea cores (`17921–17923`, `17953`, `SCS-C` at 586 km WSW) without over-dumping on Olongapo/Subic.
2. **Taal Jan 12, 2020 Pulsating Paroxysm & Tanay 98433 Wind Reversal:** The actual PAGASA Tanay WMO 98433 sounding at **2020-01-12 12:00 UTC (8:00 PM PHT, peak paroxysm)** confirms why Taal's deposit had a dual SW proximal / NNE medial-distal footprint: winds below 3.1 km blew **TOWARD SW (`190°–220°`)** at 2–3 m/s, while winds from 5.9 to 16.6 km blew **TOWARD NNE–N (`350°–55°`)** peaking at **26 m/s at 150 hPa (14.27 km)**, with the tropical cold-point tropopause at **16.61 km ASL (`-81.5 °C`)** — matching `src/atmosphere.ts` (`16.5 km`, `192.9 K`) within 0.1 km and 1.2 K! Modeling the 10-hour paroxysm as **four discrete `0.90–1.55 × 10⁷ kg/s` bursts** separated by `0.12–0.15 × 10⁷ kg/s` troughs with `wetAggregationPct = 38–40%` reproduces both the `16.6–18 km` peak umbrella height and the observed VEI 4 fallout (`0.075 km³`) + base-surge (`0.019 km³`) mass budget.
3. **PDC Mobility Ratios ($H/L \approx \mu$):**
   - **Pinatubo 1991:** Measured vertical-fall-to-runout ratio $H/L = 1{:}11\text{ to }1{:}14$ ($0.071\text{–}0.091$; Scott et al., 1996) directly validates `pdcBasalFriction = 0.08`, with concurrent PDC collapse partitioning `~62%` (`5.41 km³` ignimbrite vs `4.06 km³` Layer C fall).
   - **Taal 2020:** Measured base-surge fountain height $H = 360\text{ m}$ and runout $L = 2{,}858\text{ m}$ ($H/L = 0.126$; Lagmay et al., 2021) directly validates `pdcBasalFriction = 0.126` and `pdcCollapseFractionPct ≈ 25%` (`0.0194 km³` base surges out of `0.094 km³` total).

---

## Event 1: Mount Pinatubo — June 15, 1991 Climactic Eruption (VEI 6)

### 1.1 Real Eruption Source Parameters (ESPs)

| Parameter | Literature / Observed Value | Model Field (`src/types.ts`) | Recommended Value | Primary Source |
| :--- | :--- | :--- | :--- | :--- |
| Vent coordinates & pre-collapse summit | `15.143°N, 120.350°E`, `1,745 m` pre-1991 (`1,486 m` caldera rim) | `ventXKm`, `ventZKm` | Preset `pinatubo` | Wolfe & Hoblitt (1996) |
| Climactic onset & duration | **13:42 PHT** (05:42 UTC); **3–3.5 h** intense peak + **6 h** waning (~9 h total) | `eruptionDurationMin` | `540 min` (peak `180–210 min`) | Paladio-Melosantos et al. (1996); Koyaguchi (1996) |
| Peak column height | **34–40 km ASL** (center 34 km at 15:40 PHT; overshooting top 35–40 km) | `columnHeightKm` | `34–38 km` | Koyaguchi (1996); Lynch & Stephens (1996); Costa et al. (2016) |
| Umbrella LNB & thickness | **25–30 km ASL** spreading zone; thickness ~3–6 km | `solvedLnbKmASL` (output) | Target `25–28 km ASL` | Wiesner & Wang (1996); Koyaguchi (1996) |
| Mass Eruption Rate (MER) | **$4\times 10^8$ to $2\times 10^9\text{ kg/s}$** (peak ~$1.2\text{–}1.5\times 10^9\text{ kg/s}$) | `massEruptionRate` ($\times 10^7\text{ kg/s}$) | `120–140` peak (`40–140` range) | Koyaguchi (1996); Costa et al. (2016) |
| Magma temperature | **780 °C** (`760–800 °C`, `1053–1070 K`; dacite at 200–220 MPa) | `magmaTempC` | `785 °C` (`780–800 °C`) | Rutherford & Devine (1996); Costa et al. (2016) |
| Exsolved magmatic $\text{H}_2\text{O}$ | **5.1–6.4 wt%** (ion probe melt inclusions 5.5–6.5 wt%) | `gasMassFractionPct` | `5.8–6.0 wt%` | Rutherford & Devine (1996); Koyaguchi (1996) |
| Grain-size distribution ($\Phi$) | Proximal/medial Layer C $Md_\phi = -1.11\text{ to }+1.76$ ($\sigma_\phi = 1.01\text{–}1.93$); distal bimodal $11\,\mu\text{m}$ & $88\,\mu\text{m}$ | `meanPhi` | `1.4–1.8` (peak) -> `2.8–3.2` (waning) | Paladio-Melosantos et al. (1996) Table 2; Wiesner & Wang (1996) |
| Wet / fine-ash aggregation | Strong bimodal rain-flushed + marine aggregation (58 h transit to 3,730 m trap) | `wetAggregationPct` | `35%` | Wiesner & Wang (1996); Paladio-Melosantos et al. (1996) |
| Ambient wind speed & shear | Low-level Typhoon Yunya SE/SSE (`135°–150°` peak -> `200°` waning); 20–30 km W/WSW easterlies 18–24 m/s (core 35–45 m/s) | `windSpeedMs`, `windDirectionDeg`, `windShearDeg` | `31–32 m/s`, `145°`, `+150°` | Paladio-Melosantos et al. (1996) Fig. 14C; Wiesner & Wang (1996); Lynch & Stephens (1996) |
| Ambient RH & Yunya rainfall | Surface RH **91–97%** (ERA5); Clark AB **150 mm** (June 15–17); heavy afternoon convective rain | `ambientRelHumidityPct`, `precipitationRateMmHr` | `94–95%`, `18–30 mm/h` | Oswalt et al. (1996); ERA5 1991-06-15 |
| Concurrent PDC collapse & $\mu$ | **5.5 ± 0.5 km³** PDC vs **3.4–4.4 km³** fall (~62% mass); $H/L = 1{:}11\text{–}1{:}14$ | `pdcCollapseFractionPct`, `pdcBasalFriction` | `60–65%` climax (`62%` default), `0.08` | Scott et al. (1996) Table 1 |

### 1.2 Actual Observed Records (Validation Targets)

#### A. Satellite Umbrella Cloud Growth (Koyaguchi, 1996; Lynch & Stephens, 1996)
- **14:40 PHT (+58 min):** Disc-shaped umbrella cloud **280 km diameter** (`60,000 km²`), center ~30 km W of vent; initial radial expansion velocity ~100–125 m/s.
- **15:40 PHT (+118 min):** Umbrella **400 km diameter** (`120,000 km²`), edge altitude **25 km**, center dome **34 km ASL**; radial expansion ~14 m/s.
- **19:40 PHT (+358 min):** Umbrella reached **250 km upwind (NE)**, total area **300,000 km²**; volumetric flow rate $Q = 3\text{–}10 \times 10^{10}\text{ m}^3/\text{s}$.
- **+12 h / +24 h / +36 h (Lynch & Stephens Table 2):** Stratospheric canopy `1,000,000 km²` (12 h), `2,200,000 km²` (24 h), `2,700,000 km²` (36 h).

#### B. Observed Layer C Tephra-Fall Volumes & Isopachs (Paladio-Melosantos et al., 1996; Wiesner & Wang, 1996)
- **Max measured thickness:** **33 cm** at 10.5 km SW of vent (Buag / west of Marella River); extrapolated vent thickness $T_0 = 39\text{ cm}$.
- **Dry bulk density:** Mean **1.1 g/cm³ (`1,100 kg/m³`)** on land & in SCS sediment trap (wet Clark samples `1.5–2.0 g/cm³`; Spence et al., 1996).
- **Isopach areas:**
  - `≥ 10 cm` (on-land densely settled): **~2,000 km²**
  - `≥ 1 cm` (on-land): **~7,500 km²** (on-land bulk volume `~0.7 km³`)
  - `≥ 2 cm` (South China Sea + Luzon): **36,100 ± 5,000 km²**
  - `≥ 1 cm` (South China Sea + Luzon): **61,500 ± 5,000 km²**
  - `≥ 0.1 cm` (1 mm, South China Sea lobe): **~300,000–370,000 km²** (`10°–16°N, 111°–120°E`)
  - Trace distal fallout (Vietnam, Malaysia, Borneo, Singapore): **3.1–3.8 × 10⁶ km²**
- **Total Layer C bulk volume:** **3.4–4.4 km³** (`1.6–2.0 km³` DRE at magma $\rho = 2.4\text{ g/cm}^3$).
- **Key benchmark station loads** (full 59-station table in [pinatubo_1991_station_records.csv](pinatubo_1991_station_records.csv)):
  - Buag (10.5 km SW): **33 cm** (`~363 kg/m²`) | Gumain (9 km SE): **32 cm** | Castillejos (27 km SW): **20 cm** (`~220 kg/m²` dry; ~300 kg/m² wet) | San Narciso (32 km WSW): **18 cm** | San Marcelino: **17 cm** | Olongapo / Subic Bay (39 km SSW): **15–20 cm** | Clark AB SW (`CAB 1`): **15 cm** | Clark AB N (`CAB 2`): **10 cm** | Angeles City: **9 cm** | San Fernando: **2.5 cm** | Metro Manila (95 km SE): **0.4 cm (4 mm)** | South China Sea Core 1 (`14.91°N, 119.54°E`): **6.2 cm** | Core 3 (`15.42°N, 117.46°E`): **2.0 cm** | Sediment Trap `SCS-C` (`14.60°N, 115.11°E`, 586 km WSW): **0.8 cm** (**9.0 kg/m²** direct trap catch within 58 h!).

#### C. Observed Pyroclastic Density Current (PDC) Valley Fills (W.E. Scott et al., 1996, Table 1)
- **Maximum runout distance:** **12–16 km** radially in all sectors; total impacted area **~400 km²** (`176.1 km²` thick valley fills + `~150 km²` thin distal veneer).
- **Valley-fill breakdown:**
  - **Balin Baquero, Maraunot & Bucao (W/NW):** USACOE `3.00 km³` (mean thicknesses `21–44 m`, max ponded **~200 m**)
  - **Marella & Maloma (SW):** `21.6 km²`, mean `58 m`, `1.26 km³` (USACOE `1.40 km³`; max ponded **~200 m**)
  - **Sacobia, Abacan & Pasig (E):** `21.8 km²`, mean `48 m`, `1.05 km³` (USACOE `0.60 + 0.30 km³`; max runout ~15 km)
  - **O'Donnell (N):** `7.1 km²`, mean `39 m`, `0.28 km³` (USACOE `0.24 km³`)
- **Total PDC bulk volume:** **5.5 ± 0.5 km³** (mean thickness `29.0 m` over `176.1 km²`; DRE `2.1–3.3 km³` at bulk $\rho = 1.0\text{–}1.3\text{ g/cm}^3$).

---

## Event 2: Taal Volcano — January 12–13, 2020 Phreatomagmatic Eruption (VEI 4)

### 2.1 Real Eruption Source Parameters (ESPs)

| Parameter | Literature / Observed Value | Model Field (`src/types.ts`) | Recommended Value | Primary Source |
| :--- | :--- | :--- | :--- | :--- |
| Vent coordinates & elevation | `14.002°N, 120.993°E`, Main Crater Lake (`~116–311 m` rim) | `ventXKm`, `ventZKm` | Preset `taal` | PHIVOLCS / Balangue-Tarriela et al. (2022) |
| Timeline & duration | Onset **13:00 PHT** Jan 12; intense seismic paroxysm **17:00–03:00 PHT (~10 h)**; lava fountaining 02:49–04:28 PHT Jan 13 | `eruptionDurationMin` | `960 min` (peak `600 min`) | Balangue-Tarriela et al. (2022) Table 2 & Fig. 2 |
| Peak column height | **17–21 km ASL** (Perttu et al. 16–17 km; CIMSS 20–21 km; TephraFits Weibull median **17.8 km**, 14.2–21.3 km) | `columnHeightKm` | `17.8 km` (peak `19 km`) | Balangue-Tarriela et al. (2022); Perttu et al. (2020); Lagmay et al. (2021) |
| Mass Eruption Rate (MER) | Order **$10^7\text{ kg/s}$** bursts (`0.85–1.50 × 10^7 kg/s` peaks, `0.11–0.14 × 10^7` troughs -> `0.094 km³` over 16 h) | `massEruptionRate` ($\times 10^7\text{ kg/s}$) | `1.50` peak (`~0.25` 10 h mean) | Lagmay et al. (2021); Balangue-Tarriela et al. (2022) |
| Magma composition, effective vent $T$ & external water | **Andesitic** juvenile magma (LMV-UCA in-situ glass analyses show alkali-rich andesite, 83–90% vitric shards; Balangue-Tarriela et al., 2022 Fig. 11) interacting with **42 × 10⁶ m³** Main Crater Lake water. *(Neither Balangue-Tarriela et al. 2022 nor Lagmay et al. 2021 reports magmatic $T$ or $\text{H}_2\text{O}\text{ wt\%}$; arc andesite storage is typically $\sim 950\text{–}1{,}100\,^\circ\text{C}$, whereas `850 °C` and `5.8–6.0 wt%` are **assumed / model-chosen effective phreatomagmatic vent parameters** reflecting crater-lake cooling and external steam entrainment.)* | `magmaTempC`, `gasMassFractionPct` | `850 °C`, `5.8–6.0 wt%` *(model-chosen effective vent values)* | Composition & lake volume: Balangue-Tarriela et al. (2022); $T$ & gas $\text{wt\%}$: **model-assumed** |
| Grain size & wet aggregation | Unimodal **125–190 μm (`3.0–3.5 φ`)** S–SW; **125–500 μm (`1–3 φ`)** distal; abundant **accretionary lapilli** & wet clumps | `meanPhi`, `wetAggregationPct` | `3.0–3.1 φ`, `35%` | Balangue-Tarriela et al. (2022) Fig. 8–9, 12 |
| Actual wind profile (Tanay 98433) | **2020-01-12 12Z (20:00 PHT):** 0.8–3.1 km: **TO SW (190°–220°)** 2–3 m/s; 5.9–12.5 km: **TO NNE (15°–55°)** 6–22 m/s; 14.3–16.6 km: **TO N (350°–0°)** **26 m/s**; tropopause **16.61 km (`-81.5 °C`)** | `windSpeedMs`, `windDirectionDeg`, `windShearDeg` | `26 m/s`, `20°`, `-18°` (peak NNE); shifts `215°–225°` (Jan 13 low plume) | NOAA IGRA2 Tanay WMO 98433 |
| Ambient RH & rainfall | ERA5 RH **69% (14:00 PHT) -> 92% (22:00–04:00 PHT)**; ambient rain **0.0–0.4 mm/h** (ash wetness was volcanic/lake-sourced!) | `ambientRelHumidityPct`, `precipitationRateMmHr` | `82–92%`, `0.0–0.4 mm/h` | Open-Meteo ERA5 2020-01-12/13 |
| Base-surge PDCs & friction $\mu$ | Volume **$19 \pm 3 \times 10^6\text{ m}^3$** (`0.019 km³`, ~25% of total); $H = 360\text{ m}$, $L = 2{,}858\text{ m}$ -> **$H/L = 0.126$** | `pdcCollapseFractionPct`, `pdcBasalFriction` | `25–30%`, `0.126` | Lagmay et al. (2021) |

### 2.2 Actual Observed Records (Validation Targets)

#### A. Official Isopach & Isopleth Areas (Balangue-Tarriela et al., 2022, Table 3)

| Isopach Thickness (cm) | Observed Area (km²) | Isopleth Max Clast (cm) | Observed Area (km²) |
| :---: | :---: | :---: | :---: |
| **45.0** | `22.90` | **1.650** | `216.57` |
| **10.0** | `123.24` | **0.325** | `699.98` |
| **1.50** | `436.77` | **0.130** | `1,092.35` |
| **0.50** | `764.24` | **0.075** | `1,307.47` |
| **0.30** | `1,107.91` | — | — |
| **0.10** | `2,285.22` | — | — |
| **0.05** | `3,864.89` | Total mapped footprint | **`8,605 km²`** |

- **Thinning half-distances:** Downwind $b_t = 1.40\text{ km}$ (proximal), $9.49\text{ km}$ (distal); crosswind $1.28\text{ km}$ (proximal), $1.50\text{ km}$ (distal).
- **Fallout volume:** `0.057 km³` (exponential), `0.042 km³` (power-law), `0.090 km³` (Weibull; 95th percentile `0.097 km³`). Total with `0.019 km³` base surges = **`0.061–0.116 km³`** (VEI 4).
- **Base Surge Kinematics (Lagmay et al., 2021):** Rim velocity `50–60 m/s` -> mid-slope `36–40 m/s` (dynamic pressure `1.7–3.5 kPa`) -> coast `14 m/s` (`2.2 km` from vent) -> offshore termination `~600 m` into Taal Lake (`L = 2.86 km`); thickness max `12 m` / avg `4.7 m` upper slope, `0.9 m` avg (`max 5.8 m`) at lower slopes near the coast.
- **18-Station Provenance Breakdown ([taal_2020_station_records.csv](taal_2020_station_records.csv)):** Only **`7/18`** sites carry explicit numeric measurements in the primary text or figure captions (`TVI_N_SHORE` Fig. 3g `400–500 mm`, `TVI_SE_COAST` Lagmay et al. `0.9 m` lower-slope DTM average, `AGONCILLO` Fig. 3f `110 mm`, `TALISAY` Fig. 3e `40 mm`, `SILANG_WGH` Fig. 3d `5 mm`, `LIPA` Fig. 3c `2.5 mm`, `QUEZON_CITY` Fig. 3a–b `≤ 1 mm`). Another **`2/18`** (`TAGAYTAY`, `TANAUAN`) are read from Fig. 4 within a 4-municipality text group range (`1–4 cm`), and **`9/18`** (`LAUREL`, `SAN_NICOLAS`, `LEMERY`, `CALAMBA`, `DASMARINAS`, `STA_ROSA`, `MUNTINLUPA`, `TAYTAY`, `QUEZON_CITY_N`) have no site-specific numeric thickness in the text and are **read from the Fig. 4 isopach map** within Table 3's contour bounds (`45, 10, 1.50, 0.50, 0.30, 0.10, 0.05 cm`).
- **Public Raw Dataset Repository (Balangue-Tarriela et al., 2022 / Lagmay et al., 2021):** `https://tinyurl.com/z74usc32` and Phil-LiDAR Taal portal `https://phillidar-dad.github.io/taal-open-lidar.html`.

---

## Event 3: Mount Mayon — January 22–23, 2018 Phreatomagmatic / Lava-Fountaining Sequence (VEI 3)

### 3.1 Real Event Parameters & Actual Records
- **Eruption Chronology (PHIVOLCS Bulletins, Jan 22–23, 2018):**
  - **Jan 22, 2018:** 8-minute phreatomagmatic blast & episodic intense lava fountaining (`500–700 m` fountains); Alert Level raised to **4**.
  - **Jan 23, 2018:** Dense short-lived eruption column reached **5.0 km above summit (~7.5 km ASL)**; sustained fountaining fed **2.5–3.0 km** ash plumes above crater.
  - **PDCs:** Multiple channelized PDCs descended **3–5 km** down the **Mi-isi, Bonga, and Basud** gullies.
  - **Ashfall Impact Footprint:** Prevailing Amihan easterlies/northeasterlies blanketed **Camalig** (Brgys. Anoling, Sua, Quirangay, Tumpa, Ilawod, Salugan), **Guinobatan** (Tandarora, Maninila, Travesia), **Ligao City**, **Oas**, and **Polangui** (trace to several mm in lowlands; thicker proximal deposits near upper gullies).
- **Actual PAGASA Legazpi Radiosonde (WMO 98444, 14 km SSE of vent; NOAA IGRA2):**
  - **2018-01-22 12Z & 2018-01-23 00Z:** Surface–1.5 km blowing **TOWARD SW–WSW (`220°–245°`)** at `5–9 m/s`; 3.1–7.6 km veering **TOWARD W–NW (`250°–315°`)** at `5–9 m/s`; 12.5 km peak `13.4 m/s` toward `325°–330°`.
  - **ERA5 Hourly Meteorology (Jan 22–23, 2018):** RH `74–96%`, precip `0.0–1.1 mm/h`, 100 m wind `3.0–4.9 m/s` blowing toward `220°–250°`.
- **Recommended `SimulationParams`:** `columnHeightKm = 5.0` (peak) / `2.8` (sustained), `massEruptionRate = 0.011–0.012` (`1.1–1.2 × 10⁵ kg/s` -> coupled top `7.45 km ASL` full / `7.11 km ASL` convective), `magmaTempC = 950`, `gasMassFractionPct = 3.5–3.6` *(assumed effective vent mixture parameters; Mayon basaltic-andesite storage is $\sim 1{,}050 \pm 25\,^\circ\text{C}$)*, `meanPhi = 1.5–1.8`, `windSpeedMs = 15–16`, `windDirectionDeg = 235`, `windShearDeg = +65`, `pdcCollapseFractionPct = 25–35`, `pdcBasalFriction = 0.14`, `ambientRelHumidityPct = 82`, `precipitationRateMmHr = 0.1`.

---

## Event 4: Mount Kanlaon — June 3 & December 9, 2024 Explosive Vulcanian Eruptions

### 4.1 Real Event Parameters & Actual Records (PHIVOLCS Bulletins)
- **June 3, 2024 (18:51 PHT, 6 min duration):**
  - Plume: **5.0 km** above 2.465 km summit (~7.5 km ASL), voluminous & incandescent.
  - PDCs: Descended **2.0–3.0 km** down southern slopes.
  - Ashfall: Coarse ashfall & sulfur odor in **La Castellana, La Carlota City, Bago City**, and **Canlaon City**; Alert Level raised to 2.
  - **Actual Mactan WMO 98646 Sounding (2024-06-03 12Z / 20:00 PHT):** 0–3.2 km light variable `2–4 m/s` (`50°–170°`), turning **TOWARD W–WNW (`250°–295°`)** at `4–5 m/s` across 5.9–9.8 km, `19.5 m/s` toward `235°` at 16.7 km.
- **December 9, 2024 (15:03 PHT, 3 min 55 s duration):**
  - Plume: **4.0 km** above vent (~6.5 km ASL), drifting **WSW**.
  - PDCs: Descended **2.0–3.4 km** down south-southeastern slopes (reaching **Brgy. Masolog, La Castellana**); Alert Level raised to 3.
  - Ashfall: Widespread ashfall across **La Castellana, La Carlota City, and Bago City** west-southwest of the edifice.
  - **ERA5 Hourly Meteorology (2024-12-09 14:00–16:00 PHT):** Steady easterlies blowing **TOWARD `265°–267°` (WSW)**, RH `82–88%`, precip `0.4 mm/h`.

---

## Suggested Quantitative Validation Metrics in TephraPH WebGL

After running a validation schedule and exporting the simulated deposit (`Export Deposit CSV`), compute:
1. **Factor-of-2 / Factor-of-5 Station Hit Rate:** Fraction of observed stations in `pinatubo_1991_station_records.csv` (59 sites) or `taal_2020_station_records.csv` (18 sites) where simulated load/thickness falls within $0.5\times\text{–}2\times$ (or $0.2\times\text{–}5\times$) of observed values.
2. **Isopach Area & Volume Agreement:** Compare total simulated tephra-fall area enclosed by `10 cm`, `1 cm`, and `0.1 cm` contours against Paladio-Melosantos et al. / Wiesner & Wang (Pinatubo) and Balangue-Tarriela et al. Table 3 (Taal).
3. **Plume Altitude & LNB Check (Coupled Buoyancy Mode):** Remove `column_height_km` from the forcing CSV and check that solved LNB & top height match Pinatubo (`25–28 km` LNB / `34–39 km` top) and Taal (`14–16 km` LNB / `17–21 km` top).
4. **PDC Runout & Valley-Fill Check:** Check `pdcMaxRunoutKm` and `pdcMaxFillMeters` against Pinatubo (`12–16 km`, up to `200 m` valley ponds, `~5.5 km³`) and Taal (`2.86 km`, `4.7–12 m` upper slope, `0.9 m` coast, `0.019 km³`).

---

## Primary Peer-Reviewed & Official Sources

1. **Paladio-Melosantos, M. L. O., et al. (1996).** *Tephra falls of the 1991 eruptions of Mount Pinatubo.* In *Fire and Mud*, USGS/PHIVOLCS. `https://pubs.usgs.gov/pinatubo/paladio/`
2. **Wiesner, M. G., & Wang, Y. (1996).** *Dispersal of the 1991 Pinatubo tephra in the South China Sea.* In *Fire and Mud*, USGS/PHIVOLCS. `https://pubs.usgs.gov/pinatubo/wiesner/`
3. **Scott, W. E., et al. (1996).** *Pyroclastic flows of the June 15, 1991, climactic eruption of Mount Pinatubo.* In *Fire and Mud*, USGS/PHIVOLCS. `https://pubs.usgs.gov/pinatubo/wescott/`
4. **Koyaguchi, T. (1996).** *Volume estimation of tephra-fall deposits from the June 15, 1991, eruption of Mount Pinatubo by theoretical and geological methods.* In *Fire and Mud*, USGS/PHIVOLCS. `https://pubs.usgs.gov/pinatubo/koya/`
5. **Oswalt, J. S., Nichols, W., & O'Hara, J. F. (1996).** *Meteorological observations of the 1991 Mount Pinatubo eruption.* In *Fire and Mud*, USGS/PHIVOLCS. `https://pubs.usgs.gov/pinatubo/oswalt/`
6. **Lynch, J. S., & Stephens, G. (1996).** *Mount Pinatubo: A satellite perspective of the June 1991 eruptions.* In *Fire and Mud*, USGS/PHIVOLCS. `https://pubs.usgs.gov/pinatubo/lynch/`
7. **Spence, R. J. S., et al. (1996).** *Building damage caused by the Mount Pinatubo eruption of June 15, 1991.* In *Fire and Mud*, USGS/PHIVOLCS. `https://pubs.usgs.gov/pinatubo/spence/`
8. **Rutherford, M. J., & Devine, J. D. (1996).** *Preeruption pressure-temperature conditions and volatiles in the 1991 dacitic magma of Mount Pinatubo.* In *Fire and Mud*, USGS/PHIVOLCS, 751–766.
9. **Costa, A., et al. (2016).** *Results of the eruptive column model inter-comparison study.* JVGR, 326, 2–25.
10. **Balangue-Tarriela, M. I. R., et al. (2022).** *Analysis of the 2020 Taal Volcano tephra fall deposits from crowdsourced information and field data.* Bulletin of Volcanology, 84:35. `https://pmc.ncbi.nlm.nih.gov/articles/PMC8889389/`
11. **Lagmay, A. M. F., et al. (2021).** *Hazardous base surges of Taal's 2020 eruption.* Scientific Reports, 11:15703. `https://pmc.ncbi.nlm.nih.gov/articles/PMC8333357/`
12. **Perttu, A., et al. (2020).** *Estimates of plume height from infrasound for regional volcano monitoring (Taal 2020).* JVGR, 402, 106997.
13. **NOAA NCEI Integrated Global Radiosonde Archive (IGRA v2):** Stations `RPM00098433` (Tanay), `RPM00098444` (Legazpi), `RPM00098646` (Mactan). `https://www.ncei.noaa.gov/data/integrated-global-radiosonde-archive/`
14. **ECMWF ERA5 Reanalysis** via Open-Meteo Historical Weather API (hourly surface/100m wind, RH, precipitation at exact volcano coordinates).
15. **DOST-PHIVOLCS Volcano Bulletins** (Mayon Jan 2018; Taal Jan 2020; Kanlaon June 3 & Dec 9, 2024).
