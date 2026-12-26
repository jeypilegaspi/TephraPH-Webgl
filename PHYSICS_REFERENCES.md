# TephraPH WebGL — Physics Model & Peer-Reviewed References

This document summarizes every physical equation implemented in **TephraPH WebGL** and cites the peer-reviewed volcanology and atmospheric physics literature each component is based on.

---

## 1. Philippine Tropical Moist/Dry Standard Atmosphere (`src/atmosphere.ts`)
- **Hydrostatic Temperature, Pressure, Humidity & Moist Air Density Profiles** ($T_a(z), P_a(z), RH(z), q_a(z), \rho_a(z)$):
  - Sea-level tropical base ($T_0 = 300.15\text{ K}$, $P_0 = 101325\text{ Pa}$), tropospheric lapse rate $\Gamma = -6.5\text{ K/km}$ up to the tropical cold-point tropopause ($16.5\text{–}18.0\text{ km}$ ASL, $T_{\text{tp}} \approx 192.9\text{ K}$), and stratospheric thermal inversion ($+2.2\text{ K/km}$) acting as a physical buoyancy cap.
  - **Moist Air Thermodynamics**: Tetens–Bolton (1980) / Murray saturation vapor pressure $e_s(T)$ with smooth mixed-phase liquid/ice blend across $253.15\text{–}273.15\text{ K}$, specific humidity $q_a = \varepsilon e_a / [P_a - (1-\varepsilon)e_a]$ ($\varepsilon = R_d / R_v = 0.622$), virtual temperature $T_v = T_a(1 + 0.608\, q_a)$, moist air density $\rho_a(z) = P_a(z) / (R_d T_v(z))$, and moist specific heat $c_{p,a} = (1-q_a)c_{p,d} + q_a c_{p,v}$. Setting $RH = 0\%$ reproduces the dry atmosphere identically.
  - Brunt–Väisälä stratification frequency: $N(z) = \sqrt{\frac{g}{T_v}\left(\frac{dT_a}{dz} + \frac{g}{c_{p,a}}\right)}$.
  - **References**:
    - NOAA, NASA & U.S. Air Force (1976). *U.S. Standard Atmosphere, 1976*. NOAA-S/T 76-1562.
    - Fueglistaler, S., Dessler, A. E., Dunkerton, T. J., Folkins, I., Fu, Q., & Mote, P. W. (2009). *Tropical tropopause layer*. Reviews of Geophysics, 47(1), RG1004.

- **Air Dynamic Viscosity (Sutherland's Law) & Mean Free Path**:
  $$\mu_a(T) = 1.458 \times 10^{-6}\frac{T^{3/2}}{T + 110.4}\text{ Pa}\cdot\text{s}, \qquad \lambda(T, P) = \frac{\mu_a}{P_a}\sqrt{\frac{\pi R_d T_a}{2}}$$
  - **References**:
    - Sutherland, W. (1893). *The viscosity of gases and molecular force*. Philosophical Magazine, 36(223), 507–531.
    - Jennings, S. G. (1988). *The mean free path in air*. Journal of Aerosol Science, 19(2), 159–166.

- **4D WRF-ARW 3D Atmospheric Wind Model (`src/wrfWindModel.ts`, `src/windArrows.ts`, `scripts/extract_wrf_wind.py`)**:
  - **Mode 1 — WRF-ARW 3D Physics (ported from `Desktop/WRF` Fortran modules)**:
    - *Model Constants & Coriolis* (`Desktop/WRF/share/module_model_constants.F`): $g = 9.81\text{ m/s}^2$, $R_d = 287.0\text{ J/(kg}\cdot\text{K)}$, $c_p = 1004.5\text{ J/(kg}\cdot\text{K)}$, $\kappa = 0.4$, $\Omega_E = 7.2921\times 10^{-5}\text{ rad/s}$, Coriolis parameter $f = 2\Omega_E\sin\phi$.
    - *Monin–Obukhov Surface Layer* (`Desktop/WRF/phys/module_sf_sfclay.F`): Land-use/Charnock aerodynamic roughness $z_0$ ($0.0012\text{ m}$ over sea, $0.35\text{–}0.85\text{ m}$ over tropical lowland/montane forest/volcanic rock), friction velocity $u_* = \kappa U / [\ln(h_{\text{PBL}}/z_0) - \psi_m(h_{\text{PBL}}/L)]$, and stability correction $\psi_m(z/L)$ (Paulson 1970 unstable Regime 4; Blackadar/Holtslag–DeBruin stable Regimes 1–2).
    - *YSU/MRF Planetary Boundary Layer & Ekman Turning* (`Desktop/WRF/phys/module_bl_ysu.F`, `module_bl_mrf.F`): Stability-dependent PBL depth $h_{\text{PBL}}$ (`unstable` Tropical Daytime $1350\text{ m}$ land / $680\text{ m}$ sea, `neutral` $950\text{ m}$ / $560\text{ m}$, `stable` Nocturnal $440\text{ m}$ / $380\text{ m}$) with Northern Hemisphere Coriolis–Ekman counterclockwise cross-isobaric backing toward the surface.
    - *Orographic Blocking, Beljaars TOFD & Kinematic Vertical Velocity* (`Desktop/WRF/phys/module_bl_gwdo_gsl.F`, `dyn_em/module_em.F`): Mountain Froude number $\text{Fr} = U / (N H)$ governing subcritical windward flow splitting and leeward wake shelter ($\text{Fr} < 1.25$), Beljaars et al. (2004) turbulent orographic form drag ($H_{\text{efold}} = 1.5\text{ km}$), and terrain-following vertical velocity $w_{\text{oro}} = (\mathbf{u}_h \cdot \nabla h)\exp(-z_{\text{AGL}}/H_{\text{dec}})$ coupled directly into plume bending, ADS tephra settling, and 3D particle advection.
    - *2D Smagorinsky Horizontal Deformation Diffusivity* (`Desktop/WRF/dyn_em/module_diffusion_em.F`, `km_opt = 4`): $K_{h,\text{smag}} = (c_s \Delta x)^2 |D|$ with $c_s = 0.25$.
  - **Mode 2 — Direct WRF-ARW NetCDF-3 (`wrfout_d01_*`) & `.wrfwind.json` 4D Wind Cubes**:
    - Pure TypeScript NetCDF-3 (CDF-1 / CDF-2) reader and Python extractor (`scripts/extract_wrf_wind.py`, with `--generate-namelist`) performing Arakawa-C horizontal/vertical destaggering of `U`, `V`, `W`, geopotential height $Z = (\text{PH} + \text{PHB})/g$, grid-to-earth wind rotation via `COSALPHA`/`SINALPHA`, and 4D quadrilinear $(x, z, z_{\text{ASL}}, t)$ interpolation.
  - **Mode 3 — Simple 1D Tropical Jet (Comparison Baseline)**:
    - Gaussian upper-tropospheric jet peaking at $15\text{ km}$ ASL beneath the tropical tropopause: $f_{\text{jet}}(z) = 0.23 + 0.77\exp\big(-((z - 15)/8.5)^2\big)$, combined with linear directional wind shear across $0\text{–}25\text{ km}$ ASL.
  - **References**:
    - Skamarock, W. C., Klemp, J. B., Dudhia, J., Gill, D. O., Liu, Z., Berner, J., Wang, W., Powers, J. G., Duda, M. G., Barker, D. M., & Huang, X.-Y. (2019). *A Description of the Advanced Research WRF Model Version 4*. NCAR Technical Note NCAR/TN-556+STR, 145 pp.
    - Hong, S.-Y., Noh, Y., & Dudhia, J. (2006). *A new vertical diffusion package with an explicit treatment of entrainment processes (YSU PBL)*. Monthly Weather Review, 134(9), 2318–2341.
    - Jiménez, P. A., Dudhia, J., González-Rouco, J. F., Navarro, J., Montávez, J. P., & García-Bustamante, E. (2012). *A revised scheme for the WRF surface layer formulation*. Monthly Weather Review, 140(3), 898–918.
    - Beljaars, A. C. M., Brown, A. R., & Wood, N. (2004). *A new parametrization of turbulent orographic form drag*. Quarterly Journal of the Royal Meteorological Society, 130(599), 1327–1347.
    - Paulson, C. A. (1970). *The mathematical representation of wind speed and temperature profiles in the unstable atmospheric surface layer*. Journal of Applied Meteorology, 9(6), 857–861.
    - Smagorinsky, J. (1963). *General circulation experiments with the primitive equations: I. The basic experiment*. Monthly Weather Review, 91(3), 99–164.

---

## 2. 1D Bent-Over Moist Hot-Gas Plume Solver — FPLUME / Plumeria / Woods (`src/plumeSolver.ts`)
Integrates conservation of mass, 3D momentum, multiphase water (vapor, liquid droplets, ice crystals), and steady-flow thermal energy along the bent plume centerline arc length $ds$ from true vent elevation (`km ASL`) upward (with adaptive spatial stepping $\Delta s = \text{clamp}(0.35 r, 5, 45)\text{ m}$):
- **Decompressed Vent Exit Velocity & Radius**:
  $$c_s = \sqrt{n_0 R_v T_0 \gamma_{\text{eff}}}, \qquad u_0 = \text{clamp}(1.45\, c_s,\ 65,\ 275)\text{ m/s}, \qquad r_0 = \sqrt{\frac{\text{MER}}{\pi \rho_{\text{mix},0} u_0}}$$
- **Moist Air Entrainment** (radial + cross-wind bent-over entrainment along $ds$, $\alpha = 0.09$, $\beta = 0.50$):
  $$\frac{dM_{\text{air}}}{ds} = 2\pi r \rho_a(z, RH) \left(\alpha |U - W_\parallel| + \beta W_\perp\right), \qquad dM_{\text{dry}} = (1 - q_a) dM_{\text{air}}, \qquad dM_{v,\text{amb}} = q_a dM_{\text{air}}$$
- **FPLUME Multiphase Water Equilibrium & Latent Heat Release**:
  - When the rising plume cools below saturation, excess water vapor condenses into liquid ($T \ge 273.15\text{ K}$), mixed-phase liquid+ice ($253.15 < T < 273.15\text{ K}$), or ice ($T \le 253.15\text{ K}$), releasing latent heat of condensation ($L_v = 2.501\text{ MJ/kg}$) and fusion ($L_f = 0.334\text{ MJ/kg}$) to boost buoyancy in humid tropical air, and computing the column condensation level (LCL) and liquid/ice mass fractions driving wet aggregation.
- **Multiphase Ideal-Gas Bulk Mixture Density** (silicate pyroclasts + liquid water + ice + magmatic/entrained $\text{H}_2\text{O}$ vapor + entrained dry air at $P_a(z)$):
  $$\frac{1}{\rho_{\text{mix}}} = \frac{n_s}{\rho_s} + \frac{n_l}{\rho_w} + \frac{n_i}{\rho_{\text{ice}}} + \frac{n_g R_{\text{gas}} T_m(z)}{P_a(z)}$$
- **Vertical & Horizontal Momentum Balance**:
  $$\frac{d(M w)}{ds} = \pi r^2 g \big(\rho_a(z) - \rho_{\text{mix}}(z)\big), \qquad \frac{d(M \mathbf{u}_h)}{ds} = \mathbf{W}_h \frac{dM_{\text{air}}}{ds}$$
- **Exact Steady-Flow Thermal Energy Balance** (ambient mixing, hydrostatic barometric expansion work $v\,dP = -(\rho_a/\rho_m)g\,dz$, and shear kinetic-energy dissipation):
  $$M \frac{d(c_p T_m)}{ds} = (c_{p,a} T_a - c_p T_m)\frac{dM_{\text{air}}}{ds} - M g \frac{\rho_a}{\rho_{\text{mix}}}\frac{dz}{ds} + \frac{1}{2}|\mathbf{U} - \mathbf{W}|^2 \frac{dM_{\text{air}}}{ds}$$
  - Computes the exact **Level of Neutral Buoyancy (LNB)** where $\rho_{\text{mix}} = \rho_a$, the **Overshooting Top** where $w \to 0$, and **Buoyancy Failure / Column Collapse** (triggering gravity-driven **Pyroclastic Density Currents**) when upward momentum exhausts before $\rho_{\text{mix}} < \rho_a$.
- **References**:
  - Morton, B. R., Taylor, G. I., & Turner, J. S. (1956). *Turbulent gravitational convection from maintained and instantaneous sources*. Proceedings of the Royal Society A, 234(1196), 1–23.
  - Hewett, T. A., Fay, J. A., & Hoult, D. P. (1971). *Laboratory experiments of smokestack plumes in a stable atmosphere*. Atmospheric Environment, 5(9), 767–789.
  - Kieffer, S. W. (1981). *Fluid dynamics of the May 18 blast at Mount St. Helens*. U.S. Geological Survey Professional Paper 1250, 379–400.
  - Woods, A. W. (1988). *The fluid dynamics and thermodynamics of eruption columns*. Bulletin of Volcanology, 50(3), 169–193.
  - Sparks, R. S. J., Bursik, M. I., Carey, S. N., Gilbert, J. S., Glaze, L. S., Sigurdsson, H., & Woods, A. W. (1997). *Volcanic Plumes*. John Wiley & Sons.
  - Bursik, M. (2001). *Effect of wind on the rise height of volcanic plumes*. Geophysical Research Letters, 28(18), 3621–3624.
  - Mastin, L. G. (2007). *A user-friendly one-dimensional model for wet volcanic plumes (Plumeria)*. Geochemistry, Geophysics, Geosystems, 8(3), Q03014.
  - Mastin, L. G., et al. (2009). *A multidisciplinary effort to assign realistic source parameters to models of volcanic ash-cloud transport and dispersion during eruptions*. Journal of Volcanology and Geothermal Research, 186(1–2), 10–21.
  - Woodhouse, M. J., Hogg, A. J., Phillips, J. C., & Sparks, R. S. J. (2013). *Interaction between volcanic plumes and wind during the 2010 Eyjafjallajökull eruption, Iceland*. Journal of Geophysical Research: Solid Earth, 118(1), 92–109.
  - Folch, A., Costa, A., & Macedonio, G. (2016). *FPLUME-1.0: An integral volcanic plume model accounting for ash aggregation*. Geoscientific Model Development, 9(1), 431–450.
  - Folch, A., Mingari, L., Gutierrez, N., Hanzich, M., Macedonio, G., & Costa, A. (2020). *FALL3D-8.0: A computational model for atmospheric transport and deposition of particles, aerosols and radionuclides — Part 1: Model physics and numerics*. Geoscientific Model Development, 13(3), 1431–1458.

---

## 3. Umbrella Gravity-Current Spreading (`src/simulation.ts`, `src/plumeSolver.ts`)
At the Level of Neutral Buoyancy, radial intrusion front $R(t) = (3\lambda N Q / 2\pi)^{1/3} t^{2/3}$ ($\lambda = 0.2$) yields the radial gravity-current velocity field:
$$u_r(r) = \frac{2}{3}\left(\frac{3\lambda N Q}{2\pi}\right)^{1/2} r^{-1/2}$$
- **References**:
  - Sparks, R. S. J., et al. (1997). *Volcanic Plumes*, Ch. 11 (Umbrella Cloud Spreading).
  - Costa, A., Folch, A., & Macedonio, G. (2013). *Density-driven transport in the umbrella region of volcanic clouds: Implications for tephra dispersion models*. Geophysical Research Letters, 40(18), 4823–4827.

---

## 4. 3-Regime Volcanic Clast Settling, Ganser Drag & Cunningham Slip (`src/atmosphere.ts`, `src/simulation.ts`)
- **Clast Density Transition** ($\rho_p(\Phi)$ from $1000\text{ kg/m}^3$ vesicular pumice at $\Phi \le -1$ to $2450\text{ kg/m}^3$ dense glass shards at $\Phi \ge 3$):
  - **Reference**: Bonadonna, C., & Phillips, J. C. (2003). *Sedimentation from strong volcanic plumes*. Journal of Geophysical Research: Solid Earth, 108(B7), 2340.
- **Ganser (1993) Non-Spherical Pyroclast Drag** ($\Psi = 0.78$, $K_1 = (1/3 + \frac{2}{3}\Psi^{-1/2})^{-1}$, $K_2 = 10^{1.8148(-\log_{10}\Psi)^{0.5743}}$, $Re_g = Re\,K_1 K_2$) with **Cunningham Slip Correction** ($C_c = 1 + Kn[1.257 + 0.4\exp(-1.1/Kn)]$ for low-pressure stratospheric fine ash):
  $$C_D(Re) = K_2\left[\frac{24}{Re_g}\left(1 + 0.1118\,Re_g^{0.6567}\right) + \frac{0.4305}{1 + 3305 / Re_g}\right]$$
- **Grain-Size-Dependent Column-Margin & Umbrella-Base Sedimentation**:
  - Bimodal volcanic TGSD including a coarse proximal sub-population (`22%`: vesicular pumice lapilli + dense `2600 kg/m³` lithic fragments up to `45 mm`, $\Phi = -5.5$).
  - Gaussian radial plume updraft profile $u(r,z) = u_c(z)\exp(-1.25 (r/R)^2)$ lets heavy lithics and coarse lapilli detach from lower-column margins ($> 0.35\text{ km}$ above vent) to blanket proximal slopes first.
  - Umbrella-base gravity fallout follows $P_{\text{fallout}} = 1 - \exp(-v_t \Delta t / H_{\text{umb}})$ (Sparks et al. 1997, Eq. 11.12).
  - **References**:
    - Carey, S., & Sparks, R. S. J. (1986). *Quantitative models of the fallout and dispersal of tephra from volcanic eruption columns*. Bulletin of Volcanology, 48(2–3), 109–125.
    - Allen, M. D., & Raabe, O. G. (1985). *Slip correction measurements of spherical solid aerosol particles in an improved Millikan apparatus*. Aerosol Science and Technology, 4(3), 269–286.
    - Ganser, G. H. (1993). *A rational approach to drag prediction of spherical and nonspherical particles*. Powder Technology, 77(2), 143–152.
    - Ernst, G. G. J., Sparks, R. S. J., Carey, S. N., & Bursik, M. I. (1996). *Sedimentation from turbulent jets and plumes*. Journal of Geophysical Research: Solid Earth, 101(B3), 5575–5589.
    - Bonadonna, C., Ernst, G. G. J., & Sparks, R. S. J. (1998). *Thickness variations and volume estimates of tephra fall deposits: the importance of particle Reynolds number*. Journal of Volcanology and Geothermal Research, 81(3–4), 173–187.
    - Bonadonna, C., & Houghton, B. F. (2005). *Total grain-size distribution and volume of tephra-fall deposits*. Bulletin of Volcanology, 67(5), 441–456.
    - Folch, A., Costa, A., & Macedonio, G. (2009). *FALL3D: A computational model for transport and deposition of volcanic ash*. Computers & Geosciences, 35(6), 1334–1342.
    - Seinfeld, J. H., & Pandis, S. N. (2006). *Atmospheric Chemistry and Physics* (2nd ed.). Wiley.

---

## 5. 4D Stratified Advection–Diffusion–Sedimentation (ADS) Deposition Model (`src/adsSolver.ts`, `src/simulation.ts`)
Replaces stochastic particle binning for airfall tephra with a continuous, mass-conserving **4D Advection–Diffusion–Sedimentation (ADS)** equation solved across discrete grain-size & density classes $j$ on the full-range GEBCO regional grid (`385 × 385` spanning $2608.35 \times 2783.0\text{ km}$):
$$\frac{\partial C_j}{\partial t} + u_x(y, t)\frac{\partial C_j}{\partial x} + u_z(y, t)\frac{\partial C_j}{\partial z} - \frac{\partial}{\partial y}\big(v_{s,j}(y)\, C_j\big) = K_h(t)\left(\frac{\partial^2 C_j}{\partial x^2} + \frac{\partial^2 C_j}{\partial z^2}\right) + S_j(x, y, z, t)$$
- **Coupled Near-Vent & Column Source Term $S_j(x,y,z,t)$**:
  - Discretizes the solved 1D bent-over Woods/MTT plume into 16 stretched vertical source layers (concentrated in the lower 35% of the column for accurate near-vent flank deposition) carrying exact wind-bent centerline offsets $(x_c(z_k), z_c(z_k))$ and finite initial plume radius variance $\sigma_0^2(z_k) = R_{\text{plume}}^2(z_k)$.
  - Combines **Ernst et al. (1996) / Bursik et al. (1992)** turbulent column-margin sedimentation ($\frac{dQ_j}{dz} = -\frac{p_s v_{s,j}}{r w} Q_j$) and **Carey & Sparks (1986)** clast support ceiling ($v_{s,j} \ge 0.85\, w$) with the **Suzuki (1983) / Pfeiffer et al. (2005)** vertical mass-release distribution:
    $$f_{\text{Suzuki}}(\zeta) \propto \left[(1 - \zeta)\exp\big(A(\zeta - 1)\big)\right]^\lambda, \qquad \zeta = \frac{z - z_v}{H_{\text{col}}}$$
  - Umbrella-zone layers spread radially via **Costa et al. (2013)** gravity-current expansion during their **Sparks et al. (1997)** umbrella residence timescale $\tau_{\text{umb}} = H_{\text{umb}} / v_{s,j}$, capturing upwind & proximal collar fallout.
- **Two-Regime Horizontal Turbulent Diffusion (Suzuki 1983; Bonadonna et al. 2005 *Tephra2*)**:
  - Linear **Fickian regime** ($t < \text{FTT}$, near-vent coarse clasts): $\frac{d\sigma^2}{dt} = 4 K_h$ ($\sigma^2 = \sigma_0^2 + 4 K_h t$).
  - $C^1$-continuous **atmospheric power-law regime** ($t \ge \text{FTT}$, medial/distal fine ash): $\frac{d\sigma^2}{dt} = 4 C_{\text{diff}}\, t^{3/2}$ with $C_{\text{diff}} = K_h / \text{FTT}^{3/2}$ ($\sigma^2 \sim \frac{8}{5} C_{\text{diff}} t^{5/2}$).
- **Topography-Aware Separable `erf()` Cell Integration & Exact Mass Conservation**:
  - Each descending ADS tephra sheet intersects every 500 m DEM grid cell at its exact true elevation $h_{\text{DEM}}(x,z)$ using the exact 2D analytical cell integral $P_x(gx)\cdot P_z(gz)$ via $\operatorname{erf}(\cdot)$, guaranteeing alias-free, machine-precision mass conservation even when $\sigma < \Delta x$ near the summit vent ($dM_{\text{solid}} = \text{MER}\cdot I(t)\cdot(1 - n_{g0})\,\Delta t$; estimated tephra-fall thickness assumes $\rho_{\text{dep}} = 1000\text{ kg/m}^3$, i.e. $1\text{ kg/m}^2 = 1\text{ mm}$).
- **FALL3D-8.0 Dry & Wet Deposition Pathways (`dryDepositGrid`, `wetDepositGrid`, Folch et al. 2020, GMD 13, 1431–1458)**:
  - **Gravitational Settling + Surface-Layer Turbulent Dry Deposition (Section 2.4)**: 3-regime Ganser (1993) + Cunningham gravitational sedimentation $v_s(z)$ **always** acts at 100% speed and deposits onto `dryDepositGrid` / `tephraFallGrid` / `depositGrid`. The `dryDepositionEnabled` toggle controls only the extra surface-layer turbulent dry deposition velocity $v_d = (R_a + R_b + R_a R_b v_s)^{-1}\cdot(1 - z_{\text{AGL}}/h_{\text{sl}})$ for fine ash ($d \le 200\,\mu\text{m}$), strictly confined to the local atmospheric surface layer $z_{\text{AGL}} \le h_{\text{sl}} = \min(0.20\text{ km},\ 0.15\,h_{\text{PBL}})$ above local ground/sea elevation $h_{\text{DEM}}(x,z)$, distinguishing smooth sea ($z_0 = 0.0012\text{ m}$) vs rough tropical land ($z_0 = 0.5\text{ m}$) with WRF Monin–Obukhov friction velocity $u_*$ and aerodynamic resistance $R_a$ (Zhang et al. 2001; Feng 2008).
  - **Below-Cloud Wet Deposition (Section 2.5)**: Precipitation rate $P$ ($\text{mm/h}$) scavenges airborne ash at first-order rate $\Lambda(d, P) = A_{\text{wet}}\, P^{B_{\text{wet}}}$ with FALL3D-8.0 constants $A_{\text{wet}} = 8.4\times 10^{-5}\text{ s}^{-1}$ and $B_{\text{wet}} = 0.79$ (Folch et al. 2020 Section 2.5; Jung & Shao 2006), **strictly limited** to fine ash with diameter $d \le 100\,\mu\text{m}$ ($\Phi \ge 3.32$; zero wet scavenging for $d > 100\,\mu\text{m}$) inside the **local WRF Atmospheric Boundary Layer** ($z_{\text{AGL}} \le h_{\text{PBL}}(\text{stability}, \text{land/sea})$), washing scavenged mass onto `wetDepositGrid` with strict mass conservation.
- **Wet / Electrostatic Fine-Ash Aggregation** ($\Phi \ge 2.5$ binding into porous accretionary lapilli, $d_{\text{agg}} \approx 0.55\text{ mm}$, $\rho_{\text{agg}} \approx 650\text{ kg/m}^3$ upon exiting the humid umbrella, modulated by FPLUME condensed liquid/ice availability):
  - **References**:
    - Suzuki, T. (1983). *A theoretical model for dispersion of tephra*. In *Arc Volcanism: Physics and Tectonics*, 95–113. Terra Scientific Publishing.
    - Armienti, P., Macedonio, G., & Pareschi, M. T. (1988). *A numerical model for simulation of tephra transport and deposition: Applications to May 18, 1980, Mount St. Helens eruption*. Journal of Geophysical Research: Solid Earth, 93(B6), 6463–6476.
    - Bursik, M. I., Sparks, R. S. J., Gilbert, J. S., & Carey, S. N. (1992). *Sedimentation of tephra by volcanic plumes: I. Theory and its comparison with a study of the Fogo A Plinian deposit, Sao Miguel (Azores)*. Bulletin of Volcanology, 54(4), 329–344.
    - Pfeiffer, T., Costa, A., & Macedonio, G. (2005). *A model for the numerical simulation of tephra fall deposits*. Journal of Volcanology and Geothermal Research, 140(4), 273–294.
    - Bonadonna, C., Connor, C. B., Houghton, B. F., Connor, L., Byrne, M., Laing, A., & Hincks, T. K. (2005). *Probabilistic modeling of tephra dispersal: Hazard assessment of a multiphase rhyolitic eruption at Tarawera, New Zealand (Tephra2)*. Journal of Geophysical Research: Solid Earth, 110(B3), B03203.
    - Connor, L. J., & Connor, C. B. (2006). *Inversion is the key to dispersion: understanding eruption dynamics by inverting tephra fallout*. In *Statistics in Volcanology*, Geological Society of London, 231–242.
    - Cornell, W., Carey, S., & Sigurdsson, H. (1983). *Computer simulation of transport and deposition of the Campanian Y-5 ash*. Journal of Volcanology and Geothermal Research, 17(1–4), 89–109.
    - Costa, A., Folch, A., & Macedonio, G. (2010). *A model for wet aggregation of ash particles in volcanic plumes and clouds: 1. Theoretical formulation*. Journal of Geophysical Research: Solid Earth, 115(B9), B09201.
- **Philippine Historical Eruption Calibration**:
  - Newhall, C. G., & Punongbayan, R. S. (Eds.) (1996). *Fire and Mud: Eruptions and Lahars of Mount Pinatubo, Philippines*. PHIVOLCS & University of Washington Press.
  - Scott, W. E., Hoblitt, R. P., Torres, R. C., Self, S., Martinez, M. M. L., & Nillos, T. (1996). *Pyroclastic flows of the June 15, 1991, climactic eruption of Mount Pinatubo*. In *Fire and Mud*, 545–570.
  - PHIVOLCS (2020). *Taal Volcano January 2020 Eruption Reports & Ashfall Distribution Summaries*. DOST-PHIVOLCS.

---

## 6. Dedicated Voellmy–Salm Pyroclastic Density Current (PDC) Engine (`src/pdcEngine.ts`)
Models partial and full column-collapse ignimbrites & surges separately from buoyant plume tephra dispersion:
- **Exact Slope Gravity & Voellmy–Salm Basal Resistance**:
  $$\mathbf{a}_g = -g'\frac{\nabla h_{\text{eff}}}{1 + |\nabla h_{\text{eff}}|^2}, \qquad a_r = \mu\, g'\cos\theta + \frac{g\,|\mathbf{v}|^2}{\xi\, H_{\text{flow}}}$$
  where $g' = g(\rho_{\text{pdc}} - \rho_a(z))/\rho_{\text{pdc}}$ couples to barometric air density $\rho_a(z)$ (with bulk flow density $\rho_{\text{pdc}} = 18\text{ kg/m}^3$, turbulent drag parameter $\xi = 600\text{ m/s}^2$, and user-tunable Coulomb basal friction $\mu \in [0.05, 0.25]$), and $h_{\text{eff}}(x,z) = h_{\text{DEM}} + h_{\text{ignimbrite}}$ provides dynamic valley-filling topographic feedback as channels fill and subsequent pulses overtop.
- **Progressive Basal Aggradation & Co-Ignimbrite Elutriation**: Continuously deposits ignimbrite along proximal caldera walls, flanks, and valleys (bulk $\rho_{\text{ign}} = 1350\text{ kg/m}^3$, tracking unconsolidated lahar-source volume) while elutriating hot fine ash ($\Phi \ge 2.3$) upward into the 4D wind field. *(When the dedicated Voellmy–Salm PDC toggle is disabled during full column collapse, `src/simulation.ts` falls back to a simplified reduced-gravity linear-drag PDC mode.)*
- **References**:
  - Voellmy, A. (1955). *Über die Zerstörungskraft von Lawinen*. Schweizerische Bauzeitung, 73, 159–162.
  - Sheridan, M. F., & Macías, J. L. (1995). *Estimation of risk probability for gravity-driven pyroclastic flows at Volcán Colima, Mexico*. Journal of Volcanology and Geothermal Research, 66(1–4), 251–256.
  - Branney, M. J., & Kokelaar, P. (2002). *Pyroclastic Density Currents and the Sedimentation of Ignimbrites*. Geological Society of London, Memoir 27.
  - Kelfoun, K., & Druitt, T. H. (2005). *Numerical modeling of the emplacement of Socompa rock avalanche, Chile*. Journal of Geophysical Research: Solid Earth, 110(B12), B12202.
  - Ogburn, S. E., & Calder, E. S. (2017). *The relative effectiveness of empirical and physical models for simulating the dense undercurrent of pyroclastic flows under different emplacement conditions*. Frontiers in Earth Science, 5, 83.

---

## 7. Full-Range Unified GEBCO Regional Bathymetry & Topography (`src/demLoader.ts`, `src/terrain.ts`, `scripts/extract_gebco_dems.py`)
- **Full-Domain Regional Coverage**: Uses the entire GEBCO 2019 NetCDF extent (`gebco_2019_n25.0_s0.0_w110.0_e134.0.nc`, $0^\circ\text{N}\text{–}25^\circ\text{N}$, $110^\circ\text{E}\text{–}134^\circ\text{E}$, $2608.351 \times 2783.0\text{ km}$) as a single continuous, un-spliced uniform $30''$ ($2881 \times 3001$, $\sim 906 \times 928\text{ m}$) elevation/bathymetry grid (`public/dem/gebco_full.bin`, Int16 LE meters, capturing deep ocean trenches down to $-10,013\text{ m}$ in the Philippine Trench through high peaks up to $+3,917\text{ m}$).
- **Exact World-Coordinate Projection**: Centered at $(12.5^\circ\text{N}, 122.0^\circ\text{E})$ with $+X$ East ($\Delta x = 2608.351\text{ km}$) and $+Z$ South ($\Delta z = 2783.0\text{ km}$). Every Philippine volcano (Mayon, Taal, Pinatubo, Kanlaon, Bulusan, Hibok-Hibok), its surrounding towns, plumes, PDCs, and distal ashfall transport operate at their true geographic positions across the archipelago.
- **Seamless 16×16 Chunked WebGL Rendering & 3D Render Distance**: Decouples GPU viewport rendering from regional hazard physics via a unified $16 \times 16$ spatial chunk grid with watertight $5{:}1$ LOD edge-stitching ($160 \times 160$ ~1 km chunks near camera, $32 \times 32$ chunks at distance) and user-adjustable 3D Render Distance culling + horizon fog, while ADS/PDC deposition, CSV export, and 2D cartographic Raster PNG export always evaluate the entire GEBCO domain.
- **Reference**:
  - GEBCO Bathymetric Compilation Group (2019). *The GEBCO_2019 Grid — a continuous terrain model of the global oceans and land*. British Oceanographic Data Centre, National Oceanography Centre, NERC, UK. doi:10.5285/836f016a-33be-6ddc-e053-6c86abc0788e.
