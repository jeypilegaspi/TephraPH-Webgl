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

- **Air Dynamic Viscosity (Sutherland's Law)**:
  $$\mu_a(T) = 1.458 \times 10^{-6}\frac{T^{3/2}}{T + 110.4}\text{ Pa}\cdot\text{s}$$
  - **Reference**:
    - Sutherland, W. (1893). *The viscosity of gases and molecular force*. Philosophical Magazine, 36(223), 507–531.

---

## 2. 1D Hot-Gas Buoyant Plume & Column Collapse Solver (`src/plumeSolver.ts`)
Integrates conservation of mass, vertical momentum, and thermal energy from true vent elevation (`km ASL`) upward:
- **Air Entrainment** (radial + cross-wind bent-over entrainment):
  $$\frac{dM_{\text{air}}}{dz} = 2\pi r \rho_a (\alpha_e u_z + \beta_w |u_{\text{wind}}|)$$
- **Ideal-Gas Bulk Mixture Density** (silicate pyroclasts + magmatic $\text{H}_2\text{O}$ vapor + entrained dry air):
  $$\frac{1}{\rho_{\text{mix}}} = \frac{1 - n_g}{\rho_s} + \frac{n_g R_{\text{gas}} T_m(z)}{P_a(z)}$$
- **Buoyant Momentum Balance**:
  $$\frac{d(M u_z)}{dz} = \pi r^2 g \big(\rho_a(z) - \rho_{\text{mix}}(z)\big)$$
  - Computes the exact **Level of Neutral Buoyancy (LNB)** where $\rho_{\text{mix}} = \rho_a$, the **Overshooting Top** where $u_z \to 0$, and **Buoyancy Failure / Column Collapse** (triggering gravity-driven **Pyroclastic Density Currents**) when upward momentum exhausts before $\rho_{\text{mix}} < \rho_a$.
- **References**:
  - Morton, B. R., Taylor, G. I., & Turner, J. S. (1956). *Turbulent gravitational convection from maintained and instantaneous sources*. Proceedings of the Royal Society A, 234(1196), 1–23.
  - Woods, A. W. (1988). *The fluid dynamics and thermodynamics of eruption columns*. Bulletin of Volcanology, 50(3), 169–193.
  - Sparks, R. S. J., Bursik, M. I., Carey, S. N., Gilbert, J. S., Glaze, L. S., Sigurdsson, H., & Woods, A. W. (1997). *Volcanic Plumes*. John Wiley & Sons.
  - Bursik, M. (2001). *Effect of wind on the rise height of volcanic plumes*. Geophysical Research Letters, 28(18), 3621–3624.
  - Mastin, L. G. (2007). *A user-friendly one-dimensional model for wet volcanic plumes (Plumeria)*. Geochemistry, Geophysics, Geosystems, 8(3), Q03014.
  - Mastin, L. G., et al. (2009). *A multidisciplinary effort to assign realistic source parameters to models of volcanic ash-cloud transport and dispersion during eruptions*. Journal of Volcanology and Geothermal Research, 186(1–2), 10–21.

---

## 3. Umbrella Gravity-Current Spreading (`src/simulation.ts`, `src/plumeSolver.ts`)
At the Level of Neutral Buoyancy, radial intrusion speed scales with stratification $N$ and umbrella volumetric flux $Q_u$:
- **References**:
  - Sparks, R. S. J., et al. (1997). *Volcanic Plumes*, Ch. 11 (Umbrella Cloud Spreading).
  - Costa, A., Folch, A., & Macedonio, G. (2013). *Density-driven transport in the umbrella region of volcanic clouds: Implications for tephra dispersion models*. Geophysical Research Letters, 40(18), 4823–4827.

---

## 4. 3-Regime Volcanic Clast Settling & Density (`src/atmosphere.ts`, `src/simulation.ts`)
- **Clast Density Transition** ($\rho_p(\Phi)$ from $1000\text{ kg/m}^3$ vesicular pumice at $\Phi \le -1$ to $2450\text{ kg/m}^3$ dense glass shards at $\Phi \ge 3$):
  - **Reference**: Bonadonna, C., & Phillips, J. C. (2003). *Sedimentation from strong volcanic plumes*. Journal of Geophysical Research: Solid Earth, 108(B7), 2340.
- **Drag Coefficient $C_D(Re)$ across Stokes, Intermediate, and Turbulent Newton Regimes** (with non-spherical volcanic shard shape factor):
  $$C_D(Re) = \psi_{\text{shape}}\left[\frac{24}{Re}\left(1 + 0.15 Re^{0.687}\right) + \frac{0.42}{1 + 42500\,Re^{-1.16}}\right]$$
  - **References**:
    - Clift, R., Grace, J. R., & Weber, M. E. (1978). *Bubbles, Drops, and Particles*. Academic Press.
    - Ganser, G. H. (1993). *A rational approach to drag prediction of spherical and nonspherical particles*. Powder Technology, 77(2), 143–152.
    - Bonadonna, C., Ernst, G. G. J., & Sparks, R. S. J. (1998). *Thickness variations and volume estimates of tephra fall deposits: the importance of particle Reynolds number*. Journal of Volcanology and Geothermal Research, 81(3–4), 173–187.

---

## 5. Advection–Diffusion, Mass Conservation & Wet Ash Aggregation (`src/simulation.ts`)
- **Stochastic Fickian Turbulent Diffusion** ($\Delta x = \mathcal{N}(0, 1)\sqrt{2 K_h \Delta t}$ with physical $K_h$ in $\text{m}^2/\text{s}$) & **Exact Mass Conservation** ($\sigma = m_p / A_{\text{cell}}$ in $\text{kg/m}^2$):
  - **Reference**: Bonadonna, C., Connor, C. B., Houghton, B. F., Connor, L., Byrne, M., Laing, A., & Hincks, T. K. (2005). *Probabilistic modeling of tephra dispersal: Hazard assessment of a multiphase rhyolitic eruption at Tarawera, New Zealand (Tephra2)*. Journal of Geophysical Research: Solid Earth, 110(B3), B03203.
- **Wet / Electrostatic Fine-Ash Aggregation** ($\Phi \ge 2.5$ binding into porous accretionary lapilli, $d_{\text{agg}} \approx 0.35\text{–}0.85\text{ mm}$, $\rho_{\text{agg}} \approx 650\text{ kg/m}^3$):
  - **References**:
    - Cornell, W., Carey, S., & Sigurdsson, H. (1983). *Computer simulation of transport and deposition of the Campanian Y-5 ash*. Journal of Volcanology and Geothermal Research, 17(1–4), 89–109.
    - Costa, A., Folch, A., & Macedonio, G. (2010). *A model for wet aggregation of ash particles in volcanic plumes and clouds: 1. Theoretical formulation*. Journal of Geophysical Research: Solid Earth, 115(B9), B09201.
- **Philippine Historical Eruption Calibration**:
  - Newhall, C. G., & Punongbayan, R. S. (Eds.) (1996). *Fire and Mud: Eruptions and Lahars of Mount Pinatubo, Philippines*. PHIVOLCS & University of Washington Press.
  - PHIVOLCS (2020). *Taal Volcano January 2020 Eruption Reports & Ashfall Distribution Summaries*. DOST-PHIVOLCS.
