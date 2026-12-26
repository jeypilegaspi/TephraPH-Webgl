# TephraPH WebGL — Physics Model & Peer-Reviewed References

This document summarizes every physical equation implemented in **TephraPH WebGL** and cites the peer-reviewed volcanology and atmospheric physics literature each component is based on.

---

## 1. Philippine Tropical Standard Atmosphere (`src/atmosphere.ts`)
- **Hydrostatic Temperature, Pressure & Density Profiles** ($T_a(z), P_a(z), \rho_a(z)$):
  - Sea-level tropical base ($T_0 = 300.15\text{ K}$, $P_0 = 101325\text{ Pa}$), tropospheric lapse rate $\Gamma = -6.5\text{ K/km}$ up to the tropical cold-point tropopause ($16.5\text{–}18.0\text{ km}$ ASL, $T_{\text{tp}} \approx 192.9\text{ K}$), and stratospheric thermal inversion ($+2.2\text{ K/km}$) acting as a physical buoyancy cap.
  - Ideal Gas Law: $\rho_a(z) = P_a(z) / (R_d T_a(z))$, $R_d = 287.05\text{ J/(kg}\cdot\text{K)}$.
  - Brunt–Väisälä stratification frequency: $N(z) = \sqrt{\frac{g}{T_a}\left(\frac{dT_a}{dz} + \frac{g}{c_p}\right)}$.
  - **References**:
    - NOAA, NASA & U.S. Air Force (1976). *U.S. Standard Atmosphere, 1976*. NOAA-S/T 76-1562.
    - Fueglistaler, S., Dessler, A. E., Dunkerton, T. J., Folkins, I., Fu, Q., & Mote, P. W. (2009). *Tropical tropopause layer*. Reviews of Geophysics, 47(1), RG1004.

- **Air Dynamic Viscosity (Sutherland's Law) & Mean Free Path**:
  $$\mu_a(T) = 1.458 \times 10^{-6}\frac{T^{3/2}}{T + 110.4}\text{ Pa}\cdot\text{s}, \qquad \lambda(T, P) = \frac{\mu_a}{P_a}\sqrt{\frac{\pi R_d T_a}{2}}$$
  - **References**:
    - Sutherland, W. (1893). *The viscosity of gases and molecular force*. Philosophical Magazine, 36(223), 507–531.
    - Jennings, S. G. (1988). *The mean free path in air*. Journal of Aerosol Science, 19(2), 159–166.

- **4D Tropical Wind Profile (`src/windArrows.ts`)**:
  - Gaussian upper-tropospheric jet peaking at $15\text{ km}$ ASL beneath the tropical tropopause: $f_{\text{jet}}(z) = 0.23 + 0.77\exp\big(-((z - 15)/8.5)^2\big)$, combined with linear directional wind shear across $0\text{–}25\text{ km}$ ASL and optional mild sinusoidal gust/azimuth modulation when running in manual mode (disabled when time-series forcing is active).

---

## 2. 1D Bent-Over Hot-Gas Buoyant Plume & Column Collapse Solver (`src/plumeSolver.ts`)
Integrates conservation of mass, 3D momentum, and steady-flow thermal energy along the bent plume centerline arc length $ds$ from true vent elevation (`km ASL`) upward (with adaptive spatial stepping $\Delta s = \text{clamp}(0.35 r, 5, 45)\text{ m}$):
- **Decompressed Vent Exit Velocity & Radius**:
  $$c_s = \sqrt{n_0 R_v T_0 \gamma_{\text{eff}}}, \qquad u_0 = \text{clamp}(1.45\, c_s,\ 65,\ 275)\text{ m/s}, \qquad r_0 = \sqrt{\frac{\text{MER}}{\pi \rho_{\text{mix},0} u_0}}$$
- **Air Entrainment** (radial + cross-wind bent-over entrainment along $ds$, $\alpha = 0.09$, $\beta = 0.50$):
  $$\frac{dM_{\text{air}}}{ds} = 2\pi r \rho_a \left(\alpha |U - W_\parallel| + \beta W_\perp\right)$$
- **Ideal-Gas Bulk Mixture Density** (silicate pyroclasts + magmatic $\text{H}_2\text{O}$ vapor + entrained dry air at hydrostatic barometric pressure $P_a(z)$):
  $$\frac{1}{\rho_{\text{mix}}} = \frac{1 - n_g}{\rho_s} + \frac{n_g R_{\text{gas}} T_m(z)}{P_a(z)}$$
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

## 5. Advection–Diffusion, Solid Mass Conservation & Wet Ash Aggregation (`src/simulation.ts`)
- **Stochastic Fickian Turbulent Diffusion** ($\Delta x = \mathcal{N}(0, 1)\sqrt{2 K_h \Delta t}$ with physical $K_h$ in $\text{m}^2/\text{s}$ and vertical eddy diffusivity $K_z = 0.02 K_h$) & **Exact Solid-Tephra Mass Conservation** ($dM_{\text{solid}} = \text{MER}\cdot I(t)\cdot(1 - n_{g0})\,\Delta t$, $\sigma = m_p / A_{\text{cell}}$ in $\text{kg/m}^2$; estimated tephra-fall thickness assumes bulk deposit density $\rho_{\text{dep}} = 1000\text{ kg/m}^3$, i.e. $1\text{ kg/m}^2 = 1\text{ mm}$):
  - **Reference**: Bonadonna, C., Connor, C. B., Houghton, B. F., Connor, L., Byrne, M., Laing, A., & Hincks, T. K. (2005). *Probabilistic modeling of tephra dispersal: Hazard assessment of a multiphase rhyolitic eruption at Tarawera, New Zealand (Tephra2)*. Journal of Geophysical Research: Solid Earth, 110(B3), B03203.
- **Wet / Electrostatic Fine-Ash Aggregation** ($\Phi \ge 2.5$ binding into porous accretionary lapilli, $d_{\text{agg}} \approx 0.35\text{–}0.85\text{ mm}$, $\rho_{\text{agg}} \approx 650\text{ kg/m}^3$):
  - **References**:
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
