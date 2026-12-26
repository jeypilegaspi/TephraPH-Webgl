import './styles.css';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  DEFAULT_ERUPTION_MINUTES,
  DEFAULT_SIM_MINUTES,
  DepositLayerMode,
  DisplayOptions,
  EffectiveSimState,
  SimulationDurationConfig,
  SimulationParams,
  TimeInterpMode,
  VolcanoPreset,
  WrfPblStability,
  WrfWindMode,
} from './types';
import { PHILIPPINE_VOLCANO_PRESETS, getVolcanoPresetById } from './presets';
import { GebcoDemStore, LoadedDemTile, LoadedFullDem } from './demLoader';
import { VolcanicTerrain } from './terrain';
import { Tephra4DSimulation } from './simulation';
import { IGNIMBRITE_BULK_DENSITY_KGM3 } from './pdcEngine';
import { WindFieldVisualizer, wrfWindModel } from './windArrows';
import { parseWrfWindFile } from './wrfWindModel';
import { HolographicAltitudeRuler, RulerClampInfo } from './altitudeRuler';
import { IsopachContourOverlay, sampleDepositGrid } from './contours';
import {
  DepositValueUnit,
  exportDepositGridToCsv,
  ImportedDepositResult,
  parseDepositFile,
  worldKmToLatLon,
} from './depositImport';
import {
  buildSampleTimeSeriesCsv,
  evaluateSimulationState,
  LoadedTimeSeries,
  parseTimeSeriesFile,
} from './timeSeries';
import { export3DPhotoPng, exportTopDownRasterMapPng } from './rasterExport';
import { SimulationVideoRecorder, VideoExportMode, VideoPhase } from './videoExport';

const DEFAULT_RENDER_DISTANCE_KM = 750;
const FULL_REGION_RENDER_DIST_KM = 3200;

function compassLabel(deg: number): string {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  return dirs[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

function formatSimTime(simMinutes: number): string {
  const totalSeconds = Math.floor(simMinutes * 60);
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  return [hrs, mins, secs].map((v) => String(v).padStart(2, '0')).join(':');
}

function formatMerKgS(mer1e7: number): string {
  const kgS = Math.max(0, mer1e7 * 1e7);
  if (kgS < 1e3) return '0 kg/s';
  const exp = Math.floor(Math.log10(kgS));
  const mant = kgS / Math.pow(10, exp);
  return `${mant.toFixed(1)} × 10^${exp} kg/s`;
}

function formatSigned(v: number, digits = 2): string {
  const sign = v > 0.0005 ? '+' : '';
  return `${sign}${v.toFixed(digits)}`;
}

function classifyAshfallHazard(kgM2: number): { label: string; cls: string } {
  if (kgM2 < 0.1) return { label: 'No measurable ashfall', cls: '' };
  if (kgM2 < 1.0) return { label: 'Trace Ashfall (< 1 mm)', cls: 'trace' };
  if (kgM2 < 5.0) return { label: 'Light Ashfall (1–5 mm)', cls: 'light' };
  if (kgM2 < 20.0) return { label: 'Moderate Ashfall (5–20 mm)', cls: 'moderate' };
  if (kgM2 < 100.0) return { label: 'Heavy Ashfall (2–10 cm)', cls: 'heavy' };
  return { label: 'Severe / Roof-Load Hazard (> 10 cm)', cls: 'severe' };
}

function main(): void {
  const canvas = document.getElementById('webgl-canvas') as HTMLCanvasElement;

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x070d19);
  const horizonFog = new THREE.Fog(
    0x070d19,
    DEFAULT_RENDER_DISTANCE_KM * 0.72,
    DEFAULT_RENDER_DISTANCE_KM * 1.12
  );
  scene.fog = horizonFog;

  // Near plane 0.5 provides crisp 24-bit depth precision out to full-archipelago distances (6,500+ km)
  const camera = new THREE.PerspectiveCamera(48, window.innerWidth / window.innerHeight, 0.5, 6500);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.autoRotate = false;
  controls.autoRotateSpeed = 0.15;
  controls.maxPolarAngle = Math.PI * 0.485;
  controls.minDistance = 12;
  controls.maxDistance = 3600;

  // Lighting
  const hemiLight = new THREE.HemisphereLight(0x88b4e8, 0x1e293b, 0.88);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xfff1dc, 1.45);
  sunLight.position.set(600, 950, 400);
  scene.add(sunLight);

  const ventLight = new THREE.PointLight(0xff6b2b, 3.2, 26, 1.6);
  scene.add(ventLight);

  // Core scene systems
  let activePreset: VolcanoPreset = PHILIPPINE_VOLCANO_PRESETS[0];
  let presetRequestToken = 0;
  const demStore = new GebcoDemStore();

  const terrain = new VolcanicTerrain(activePreset);
  scene.add(terrain.group);

  const simulation = new Tephra4DSimulation(terrain);
  scene.add(simulation.points);
  scene.add(simulation.pdcEngine.points);

  const contours = new IsopachContourOverlay();
  scene.add(contours.group);

  const windViz = new WindFieldVisualizer();
  scene.add(windViz.group);

  const altitudeRuler = new HolographicAltitudeRuler();
  scene.add(altitudeRuler.group);

  // 3D hover reticle ring on terrain
  const hoverRingGeom = new THREE.RingGeometry(0.65, 1.05, 32);
  hoverRingGeom.rotateX(-Math.PI / 2);
  const hoverRingMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.9,
    depthTest: false,
  });
  const hoverMarker = new THREE.Mesh(hoverRingGeom, hoverRingMat);
  hoverMarker.visible = false;
  scene.add(hoverMarker);

  // State
  let importedDeposit: ImportedDepositResult | null = null;
  let loadedTimeSeries: LoadedTimeSeries | null = null;
  let timeInterpMode: TimeInterpMode = 'hermite';

  const durations: SimulationDurationConfig = {
    eruptionDurationMin: DEFAULT_ERUPTION_MINUTES,
    simulationDurationMin: DEFAULT_SIM_MINUTES,
  };

  const baseParams: SimulationParams = { ...activePreset.params };

  const display: DisplayOptions = {
    showIsopach: true,
    showContours: true,
    showWindVectors: true,
    showAltitudeRuler: true,
    showWireframe: false,
    showLandmarks: true,
    renderDistanceKm: DEFAULT_RENDER_DISTANCE_KM,
  };
  let renderDistanceKm = DEFAULT_RENDER_DISTANCE_KM;
  let depositLayerMode: DepositLayerMode = 'total';
  let isRulerClampMode = false;

  let isPlaying = false;
  let playbackSpeed = 1;
  // 1x = true real-time (1 real second = 1 simulated second = 1/60 sim minutes)
  const BASE_SIM_MINUTES_PER_SEC = 1 / 60;

  const resolveStateAt = (tMin: number): EffectiveSimState =>
    evaluateSimulationState(tMin, baseParams, durations, loadedTimeSeries, timeInterpMode);

  // HUD references
  const elStatTime = document.getElementById('stat-time')!;
  const elStatActive = document.getElementById('stat-active')!;
  const elStatDeposited = document.getElementById('stat-deposited')!;
  const elStatThickness = document.getElementById('stat-thickness')!;
  const elPhase = document.getElementById('timeline-phase')!;
  const elTimelineEndLabel = document.getElementById('timeline-end-label')!;
  const elCutoffMarker = document.getElementById('eruption-cutoff-marker')!;

  const selectPreset = document.getElementById('volcano-preset') as HTMLSelectElement;
  const elProvince = document.getElementById('volcano-province')!;
  const elElev = document.getElementById('volcano-elev')!;
  const elCoords = document.getElementById('volcano-coords')!;
  const elDemBadge = document.getElementById('dem-badge')!;
  const elScenario = document.getElementById('volcano-scenario')!;
  const elSummary = document.getElementById('volcano-summary')!;

  // Timing & time-variable schedule DOM
  const inputEruptionDur = document.getElementById('param-eruption-dur') as HTMLInputElement;
  const inputSimDur = document.getElementById('param-sim-dur') as HTMLInputElement;
  const timeSeriesInput = document.getElementById('timeseries-file-input') as HTMLInputElement;
  const btnImportTimeSeries = document.getElementById('btn-import-timeseries') as HTMLButtonElement;
  const selectTimeInterp = document.getElementById('timeseries-interp') as HTMLSelectElement;
  const btnSampleTimeSeries = document.getElementById('btn-sample-timeseries') as HTMLButtonElement;
  const btnClearTimeSeries = document.getElementById('btn-clear-timeseries') as HTMLButtonElement;
  const elTimeSeriesStatus = document.getElementById('timeseries-status')!;
  const elSparklineBox = document.getElementById('sparkline-box')!;
  const sparklineCanvas = document.getElementById('timeseries-sparkline') as HTMLCanvasElement;
  const elRateH = document.getElementById('rate-h')!;
  const elRateMer = document.getElementById('rate-mer')!;
  const elRateWs = document.getElementById('rate-ws')!;
  const elRateWd = document.getElementById('rate-wd')!;

  // Buoyancy, FPLUME, PDC, WRF & ADS telemetry DOM
  const toggleCoupledBuoyancy = document.getElementById('toggle-coupled-buoyancy') as HTMLInputElement;
  const toggleFplumeMoist = document.getElementById('toggle-fplume-moist') as HTMLInputElement;
  const elPhysicsTelemetry = document.getElementById('physics-telemetry')!;
  const elPhysLnb = document.getElementById('phys-lnb')!;
  const elPhysRho = document.getElementById('phys-rho')!;
  const elPhysMass = document.getElementById('phys-mass')!;
  const elPhysLcl = document.getElementById('phys-lcl')!;

  const togglePdcEngine = document.getElementById('toggle-pdc-engine') as HTMLInputElement;
  const elPdcRunout = document.getElementById('pdc-runout')!;
  const elPdcFill = document.getElementById('pdc-fill')!;
  const elPdcVol = document.getElementById('pdc-vol')!;

  // WRF-ARW 3D wind controls DOM
  const selectWrfMode = document.getElementById('param-wrf-mode') as HTMLSelectElement;
  const selectWrfStability = document.getElementById('param-wrf-stability') as HTMLSelectElement;
  const wrfFileInput = document.getElementById('wrf-file-input') as HTMLInputElement;
  const btnImportWrf = document.getElementById('btn-import-wrf') as HTMLButtonElement;
  const btnClearWrf = document.getElementById('btn-clear-wrf') as HTMLButtonElement;
  const elWrfStatus = document.getElementById('wrf-status')!;
  const elWrfSource = document.getElementById('wrf-source')!;
  const elWrfPbl = document.getElementById('wrf-pbl')!;
  const elWrfFroude = document.getElementById('wrf-froude')!;
  const elWrfUstar = document.getElementById('wrf-ustar')!;

  const elAdsPeak = document.getElementById('ads-peak')!;
  const elAdsDryWet = document.getElementById('ads-dry-wet')!;
  const elAdsPackets = document.getElementById('ads-packets')!;
  const toggleDryDep = document.getElementById('toggle-dry-dep') as HTMLInputElement;
  const toggleWetDep = document.getElementById('toggle-wet-dep') as HTMLInputElement;
  const selectDepositLayer = document.getElementById('param-deposit-layer') as HTMLSelectElement;

  // Render Distance & Camera HUD DOM
  const inputRenderDist = document.getElementById('param-render-dist') as HTMLInputElement;
  const elValRenderDist = document.getElementById('val-render-dist')!;
  const elRenderChunksInfo = document.getElementById('render-chunks-info')!;
  const btnFullMapHud = document.getElementById('btn-full-map-hud') as HTMLButtonElement;
  const btnFocusVolcanoHud = document.getElementById('btn-focus-volcano-hud') as HTMLButtonElement;
  const btnFullMap = document.getElementById('btn-full-map') as HTMLButtonElement;

  // Hover inspector DOM
  const elHoverBox = document.getElementById('hover-inspector')!;
  const elInspectCoords = document.getElementById('inspect-coords')!;
  const elInspectSource = document.getElementById('inspect-source')!;
  const elInspectDist = document.getElementById('inspect-dist')!;
  const elInspectElev = document.getElementById('inspect-elev')!;
  const elInspectLoad = document.getElementById('inspect-load')!;
  const elInspectThick = document.getElementById('inspect-thick')!;
  const elInspectDryRow = document.getElementById('inspect-dry-row')!;
  const elInspectDry = document.getElementById('inspect-dry')!;
  const elInspectWetRow = document.getElementById('inspect-wet-row')!;
  const elInspectWet = document.getElementById('inspect-wet')!;
  const elInspectAirfallRow = document.getElementById('inspect-airfall-row')!;
  const elInspectAirfall = document.getElementById('inspect-airfall')!;
  const elInspectPdcRow = document.getElementById('inspect-pdc-row')!;
  const elInspectPdc = document.getElementById('inspect-pdc')!;
  const elInspectHazard = document.getElementById('inspect-hazard')!;

  // Deposit import/export DOM
  const fileInput = document.getElementById('deposit-file-input') as HTMLInputElement;
  const btnImportDeposit = document.getElementById('btn-import-deposit') as HTMLButtonElement;
  const selectImportUnit = document.getElementById('import-unit') as HTMLSelectElement;
  const btnExportPhoto = document.getElementById('btn-export-photo') as HTMLButtonElement;
  const btnExportRaster = document.getElementById('btn-export-raster') as HTMLButtonElement;
  const btnRecordVideo = document.getElementById('btn-record-video') as HTMLButtonElement;
  const selectVideoMode = document.getElementById('video-export-mode') as HTMLSelectElement;
  const btnExportCsv = document.getElementById('btn-export-csv') as HTMLButtonElement;
  const elRecPill = document.getElementById('rec-pill')!;
  const elRecLabel = document.getElementById('rec-label')!;
  const btnClearImport = document.getElementById('btn-clear-import') as HTMLButtonElement;
  const elImportStatus = document.getElementById('import-status')!;
  const elDropOverlay = document.getElementById('drop-overlay')!;
  const elClampBanner = document.getElementById('clamp-mode-banner')!;
  const elRulerControls = document.getElementById('ruler-controls')!;
  const btnClampRuler = document.getElementById('btn-clamp-ruler') as HTMLButtonElement;
  const btnSnapRulerVent = document.getElementById('btn-snap-ruler-vent') as HTMLButtonElement;
  const elRulerStatus = document.getElementById('ruler-status')!;
  const btnToggleRulerHud = document.getElementById('btn-toggle-ruler-hud') as HTMLButtonElement;
  const lblToggleRulerHud = document.getElementById('lbl-toggle-ruler-hud')!;
  const btnClampRulerHud = document.getElementById('btn-clamp-ruler-hud') as HTMLButtonElement;
  const toggleAltitudeRuler = document.getElementById('toggle-altitude-ruler') as HTMLInputElement;

  const scrubber = document.getElementById('timeline-scrubber') as HTMLInputElement;
  const btnPlay = document.getElementById('btn-play') as HTMLButtonElement;
  const selectSpeed = document.getElementById('sim-speed') as HTMLSelectElement;
  const btnReset = document.getElementById('btn-reset') as HTMLButtonElement;
  const btnCamera = document.getElementById('btn-camera') as HTMLButtonElement;
  const btnTogglePanel = document.getElementById('btn-toggle-panel') as HTMLButtonElement;
  const panelBody = document.getElementById('panel-body')!;

  // Populate Philippine volcano dropdown
  for (const preset of PHILIPPINE_VOLCANO_PRESETS) {
    const opt = document.createElement('option');
    opt.value = preset.id;
    opt.textContent = `${preset.name} (${preset.province.split(',')[0]})`;
    selectPreset.appendChild(opt);
  }

  const getEffectiveCullDistKm = (): number =>
    renderDistanceKm >= FULL_REGION_RENDER_DIST_KM ? 6500 : renderDistanceKm;

  const applyRenderDistance = (distKm: number): void => {
    renderDistanceKm = THREE.MathUtils.clamp(distKm, 200, FULL_REGION_RENDER_DIST_KM);
    display.renderDistanceKm = renderDistanceKm;
    inputRenderDist.value = String(Math.round(renderDistanceKm));

    if (renderDistanceKm >= FULL_REGION_RENDER_DIST_KM) {
      elValRenderDist.textContent = 'Full Region (3,200 km)';
      camera.far = 7500;
      horizonFog.near = 4400;
      horizonFog.far = 7400;
    } else {
      elValRenderDist.textContent = `${Math.round(renderDistanceKm).toLocaleString()} km`;
      camera.far = Math.max(1200, renderDistanceKm * 1.65);
      horizonFog.near = renderDistanceKm * 0.70;
      horizonFog.far = renderDistanceKm * 1.12;
    }
    camera.updateProjectionMatrix();
    terrain.updateRenderDistance(camera.position, getEffectiveCullDistKm());
  };

  const focusActiveVolcano = (): void => {
    camera.position.set(...activePreset.defaultCameraPos);
    controls.target.set(...activePreset.defaultTarget);
    controls.update();
    terrain.updateRenderDistance(camera.position, getEffectiveCullDistKm());
  };

  const goToFullMapView = (): void => {
    if (renderDistanceKm < FULL_REGION_RENDER_DIST_KM) {
      applyRenderDistance(FULL_REGION_RENDER_DIST_KM);
    }
    controls.target.set(0, 0, 0);
    camera.position.set(0, 2350, 920);
    controls.update();
    terrain.updateRenderDistance(camera.position, getEffectiveCullDistKm());
  };

  inputRenderDist.addEventListener('input', () => {
    applyRenderDistance(parseFloat(inputRenderDist.value));
  });
  btnFullMap.addEventListener('click', goToFullMapView);
  btnFullMapHud.addEventListener('click', goToFullMapView);
  btnFocusVolcanoHud.addEventListener('click', focusActiveVolcano);

  const getActiveDepositGrid = (): Float32Array => {
    if (importedDeposit) return importedDeposit.grid;
    if (depositLayerMode === 'dry') return simulation.dryDepositGrid;
    if (depositLayerMode === 'wet') return simulation.wetDepositGrid;
    if (depositLayerMode === 'pdc') return simulation.pdcEngine.pdcDepositGrid;
    return simulation.depositGrid;
  };

  const getActiveNearDepositGrid = (): Float32Array | null => {
    if (importedDeposit) return null;
    if (depositLayerMode === 'dry') return simulation.nearDryDepositGrid;
    if (depositLayerMode === 'wet') return simulation.nearWetDepositGrid;
    if (depositLayerMode === 'pdc') return simulation.pdcEngine.getNearPdcDepositGrid();
    return simulation.nearDepositGrid;
  };

  const refreshDepositVisuals = (rebuildContours = true): void => {
    const grid = getActiveDepositGrid();
    const nearGrid = getActiveNearDepositGrid();
    terrain.updateIsopachTexture(grid, nearGrid);
    if (rebuildContours) {
      contours.update(
        grid,
        (x, z) => terrain.sampleSurfaceY(x, z),
        terrain.getVentWorldXZ(),
        undefined,
        nearGrid
      );
    }
  };

  const syncTimelineDurations = (): void => {
    durations.eruptionDurationMin = Math.max(5, Math.min(720, durations.eruptionDurationMin));
    durations.simulationDurationMin = Math.max(
      durations.eruptionDurationMin,
      Math.min(1440, durations.simulationDurationMin)
    );

    inputEruptionDur.value = String(Math.round(durations.eruptionDurationMin));
    inputSimDur.value = String(Math.round(durations.simulationDurationMin));

    scrubber.max = String(durations.simulationDurationMin);
    elTimelineEndLabel.textContent = `T+${Math.round(durations.simulationDurationMin)} min`;

    const cutoffPct = Math.min(
      100,
      Math.max(0, (durations.eruptionDurationMin / durations.simulationDurationMin) * 100)
    );
    elCutoffMarker.style.left = `${cutoffPct.toFixed(2)}%`;
    elCutoffMarker.title = `Eruption ends at T+${Math.round(durations.eruptionDurationMin)} min`;

    if (simulation.simMinutes > durations.simulationDurationMin) {
      simulation.scrubTo(
        durations.simulationDurationMin,
        durations.simulationDurationMin,
        resolveStateAt
      );
      refreshDepositVisuals(true);
      simulation.depositDirty = false;
    }
  };

  const renderSparkline = (currentMin: number): void => {
    if (!loadedTimeSeries) return;
    const ctx = sparklineCanvas.getContext('2d');
    if (!ctx) return;

    const w = sparklineCanvas.width;
    const h = sparklineCanvas.height;
    ctx.clearRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    for (let i = 1; i <= 2; i++) {
      const y = (h * i) / 3;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const simMax = Math.max(1, durations.simulationDurationMin);
    const samples = 96;
    const hVals: number[] = [];
    const merVals: number[] = [];
    const wsVals: number[] = [];
    const pdcVals: number[] = [];

    for (let i = 0; i <= samples; i++) {
      const t = (i / samples) * simMax;
      const st = resolveStateAt(t);
      hVals.push(st.params.columnHeightKm);
      merVals.push(st.params.massEruptionRate);
      wsVals.push(st.params.windSpeedMs);
      pdcVals.push(st.params.pdcCollapseFractionPct);
    }

    const maxH = Math.max(5, ...hVals);
    const maxMer = Math.max(1, ...merVals);
    const maxWs = Math.max(10, ...wsVals);
    const maxPdc = Math.max(10, ...pdcVals);

    const drawCurve = (vals: number[], maxV: number, color: string) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (let i = 0; i < vals.length; i++) {
        const x = (i / (vals.length - 1)) * w;
        const y = h - 5 - (vals[i] / maxV) * (h - 10);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    };

    drawCurve(wsVals, maxWs, '#38bdf8');
    drawCurve(merVals, maxMer, '#facc15');
    drawCurve(hVals, maxH, '#f97316');
    if (pdcVals.some((v) => v > 0.5)) {
      drawCurve(pdcVals, maxPdc, '#ef4444');
    }

    const cutX = (Math.min(durations.eruptionDurationMin, simMax) / simMax) * w;
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = 'rgba(249, 115, 22, 0.75)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cutX, 0);
    ctx.lineTo(cutX, h);
    ctx.stroke();
    ctx.restore();

    const playX = (Math.min(currentMin, simMax) / simMax) * w;
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(playX, 0);
    ctx.lineTo(playX, h);
    ctx.stroke();
  };

  interface RangeBinding {
    input: HTMLInputElement;
    label: HTMLElement;
    updateFromValue: (val: number) => void;
    displayOnly: (val: number) => void;
  }

  const bindRange = (
    inputId: string,
    labelId: string,
    format: (val: number) => string,
    onUserChange: (val: number) => void
  ): RangeBinding => {
    const input = document.getElementById(inputId) as HTMLInputElement;
    const label = document.getElementById(labelId)!;
    const updateFromValue = (val: number) => {
      input.value = String(val);
      onUserChange(val);
      label.textContent = format(val);
    };
    const displayOnly = (val: number) => {
      input.value = String(val);
      label.textContent = format(val);
    };
    input.addEventListener('input', () => {
      const v = parseFloat(input.value);
      onUserChange(v);
      label.textContent = format(v);
    });
    return { input, label, updateFromValue, displayOnly };
  };

  const rangeColumnHeight = bindRange(
    'param-column-height',
    'val-column-height',
    (v) => `${v.toFixed(1)} km`,
    (v) => {
      baseParams.columnHeightKm = v;
      if (baseParams.coupledBuoyancy) {
        baseParams.coupledBuoyancy = false;
        toggleCoupledBuoyancy.checked = false;
      }
      if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
    }
  );
  const merInput = document.getElementById('param-mer') as HTMLInputElement;
  const merLabel = document.getElementById('val-mer')!;
  const rangeMer = {
    input: merInput,
    label: merLabel,
    updateFromValue: (mer1e7: number) => {
      baseParams.massEruptionRate = mer1e7;
      const logVal = Math.log10(Math.max(1e5, mer1e7 * 1e7));
      merInput.value = String(THREE.MathUtils.clamp(logVal, 5.3, 9.2));
      merLabel.textContent = formatMerKgS(mer1e7);
    },
    displayOnly: (mer1e7: number) => {
      const logVal = Math.log10(Math.max(1e5, mer1e7 * 1e7));
      merInput.value = String(THREE.MathUtils.clamp(logVal, 5.3, 9.2));
      merLabel.textContent = formatMerKgS(mer1e7);
    },
  };
  merInput.addEventListener('input', () => {
    const kgS = Math.pow(10, parseFloat(merInput.value));
    baseParams.massEruptionRate = kgS / 1e7;
    merLabel.textContent = formatMerKgS(baseParams.massEruptionRate);
    if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
  });
  const rangeMagmaTemp = bindRange(
    'param-magma-temp',
    'val-magma-temp',
    (v) => `${Math.round(v)} °C`,
    (v) => {
      baseParams.magmaTempC = v;
      if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
    }
  );
  const rangeGasPct = bindRange(
    'param-gas-pct',
    'val-gas-pct',
    (v) => `${v.toFixed(1)} wt%`,
    (v) => {
      baseParams.gasMassFractionPct = v;
      if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
    }
  );
  const rangePhi = bindRange(
    'param-phi',
    'val-phi',
    (v) => `${v.toFixed(2)} Φ`,
    (v) => {
      baseParams.meanPhi = v;
    }
  );
  const rangeWetAgg = bindRange(
    'param-wet-agg',
    'val-wet-agg',
    (v) => `${Math.round(v)}%`,
    (v) => {
      baseParams.wetAggregationPct = v;
    }
  );
  const rangeRh = bindRange(
    'param-rh',
    'val-rh',
    (v) => `${Math.round(v)}%${v < 1 ? ' (Dry)' : ''}`,
    (v) => {
      baseParams.ambientRelHumidityPct = v;
      if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
    }
  );
  toggleFplumeMoist.addEventListener('change', () => {
    baseParams.fplumeMoistThermodynamics = toggleFplumeMoist.checked;
    if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
  });
  const rangePrecip = bindRange(
    'param-precip',
    'val-precip',
    (v) => `${v.toFixed(1)} mm/h`,
    (v) => {
      baseParams.precipitationRateMmHr = v;
    }
  );
  toggleDryDep.addEventListener('change', () => {
    baseParams.dryDepositionEnabled = toggleDryDep.checked;
  });
  toggleWetDep.addEventListener('change', () => {
    baseParams.wetDepositionEnabled = toggleWetDep.checked;
  });
  selectDepositLayer.addEventListener('change', () => {
    depositLayerMode = selectDepositLayer.value as DepositLayerMode;
    if (!importedDeposit) {
      refreshDepositVisuals(true);
    }
  });
  const rangePdcFrac = bindRange(
    'param-pdc-frac',
    'val-pdc-frac',
    (v) => `${Math.round(v)}%`,
    (v) => {
      baseParams.pdcCollapseFractionPct = v;
      if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
    }
  );
  const rangePdcMu = bindRange(
    'param-pdc-mu',
    'val-pdc-mu',
    (v) => v.toFixed(3),
    (v) => {
      baseParams.pdcBasalFriction = v;
    }
  );
  togglePdcEngine.addEventListener('change', () => {
    baseParams.pdcEngineEnabled = togglePdcEngine.checked;
    simulation.pdcEngine.points.visible = baseParams.pdcEngineEnabled && !importedDeposit;
    if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
  });

  // WRF-ARW 3D Wind Model Controls
  selectWrfMode.addEventListener('change', () => {
    const nextMode = selectWrfMode.value as WrfWindMode;
    baseParams.wrfWindMode = nextMode;
    if (nextMode === 'wrf-netcdf' && !wrfWindModel.getLoadedWrfGrid()) {
      elWrfStatus.className = 'import-status';
      elWrfStatus.textContent =
        'No wrfout loaded yet — falling back to WRF-ARW 3D Physics until you load a .nc / .wrfwind.json file.';
    } else if (nextMode === 'simple-1d') {
      elWrfStatus.className = 'import-status';
      elWrfStatus.textContent = 'Simple 1D tropical jet + linear shear comparison mode active.';
    } else if (nextMode === 'wrf-physics') {
      elWrfStatus.className = 'import-status';
      elWrfStatus.textContent =
        'WRF-ARW 3D PBL + Orography active · Drop wrfout_d01*.nc or .wrfwind.json to load.';
    }
    if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
  });

  selectWrfStability.addEventListener('change', () => {
    baseParams.wrfPblStability = selectWrfStability.value as WrfPblStability;
    if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
  });

  const handleImportWrfFile = async (file: File): Promise<void> => {
    try {
      elWrfStatus.className = 'import-status';
      elWrfStatus.textContent = `Parsing WRF wind field ${file.name}…`;
      const grid = await parseWrfWindFile(file, activePreset);
      wrfWindModel.setLoadedWrfGrid(grid);

      baseParams.wrfWindMode = 'wrf-netcdf';
      selectWrfMode.value = 'wrf-netcdf';
      btnClearWrf.classList.remove('hidden');
      elWrfStatus.className = 'import-status active';
      elWrfStatus.textContent = `WRF Active: ${grid.fileName} (${grid.nx}×${grid.ny}×${grid.nz}, ${grid.nt} frames · ${grid.startTimestamp})`;

      if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
    } catch (err) {
      elWrfStatus.className = 'import-status error';
      elWrfStatus.textContent =
        err instanceof Error ? err.message : 'Failed to parse WRF NetCDF / JSON wind file.';
    }
  };

  const clearLoadedWrf = (): void => {
    wrfWindModel.setLoadedWrfGrid(null);
    btnClearWrf.classList.add('hidden');
    if (baseParams.wrfWindMode === 'wrf-netcdf') {
      baseParams.wrfWindMode = 'wrf-physics';
      selectWrfMode.value = 'wrf-physics';
    }
    elWrfStatus.className = 'import-status';
    elWrfStatus.textContent =
      'WRF-ARW 3D PBL + Orography active · Drop wrfout_d01*.nc or .wrfwind.json to load.';
    if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
  };

  btnImportWrf.addEventListener('click', () => {
    wrfFileInput.value = '';
    wrfFileInput.click();
  });

  wrfFileInput.addEventListener('change', () => {
    const f = wrfFileInput.files?.[0];
    if (f) void handleImportWrfFile(f);
  });

  btnClearWrf.addEventListener('click', clearLoadedWrf);

  const rangeWindSpeed = bindRange(
    'param-wind-speed',
    'val-wind-speed',
    (v) => `${Math.round(v)} m/s`,
    (v) => {
      baseParams.windSpeedMs = v;
      if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
    }
  );
  const rangeWindDir = bindRange(
    'param-wind-dir',
    'val-wind-dir',
    (v) => `${Math.round(v)}° ${compassLabel(v)}`,
    (v) => {
      baseParams.windDirectionDeg = v;
      if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
    }
  );
  const rangeWindShear = bindRange(
    'param-wind-shear',
    'val-wind-shear',
    (v) => `${v > 0 ? '+' : ''}${Math.round(v)}°`,
    (v) => {
      baseParams.windShearDeg = v;
      if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
    }
  );
  const rangeDiffusion = bindRange(
    'param-diffusion',
    'val-diffusion',
    (v) => `${Math.round(v).toLocaleString()} m²/s`,
    (v) => {
      baseParams.eddyDiffusivityM2S = v;
    }
  );
  const rangeSuzukiA = bindRange(
    'param-suzuki-a',
    'val-suzuki-a',
    (v) => v.toFixed(1),
    (v) => {
      baseParams.adsSuzukiA = v;
    }
  );
  const rangeFtt = bindRange(
    'param-ftt',
    'val-ftt',
    (v) => `${Math.round(v).toLocaleString()} s`,
    (v) => {
      baseParams.adsFallTimeThresholdSec = v;
    }
  );

  toggleCoupledBuoyancy.addEventListener('change', () => {
    baseParams.coupledBuoyancy = toggleCoupledBuoyancy.checked;
    if (!isPlaying) simulation.refreshPlumePreview(resolveStateAt);
  });

  bindRange(
    'param-exag',
    'val-exag',
    (v) => `${v.toFixed(1)}×`,
    (v) => {
      terrain.setVerticalExaggeration(v);
      terrain.updateRenderDistance(camera.position, getEffectiveCullDistKm());
      simulation.syncTerrain();
      altitudeRuler.rebuildScale(terrain);
      const ventPos = terrain.getVentPosition();
      ventLight.position.set(ventPos.x, ventPos.y + 1.4, ventPos.z);
      contours.update(
        getActiveDepositGrid(),
        (x, z) => terrain.sampleSurfaceY(x, z),
        terrain.getVentWorldXZ(),
        undefined,
        getActiveNearDepositGrid()
      );
    }
  );

  // Manual Duration Inputs
  inputEruptionDur.addEventListener('change', () => {
    const val = Number(inputEruptionDur.value);
    if (!Number.isFinite(val)) return;
    durations.eruptionDurationMin = Math.max(5, Math.min(720, val));
    if (durations.simulationDurationMin < durations.eruptionDurationMin) {
      durations.simulationDurationMin = durations.eruptionDurationMin;
    }
    syncTimelineDurations();
    if (!importedDeposit) {
      simulation.scrubTo(
        Math.min(simulation.simMinutes, durations.simulationDurationMin),
        durations.simulationDurationMin,
        resolveStateAt
      );
      refreshDepositVisuals(true);
      simulation.depositDirty = false;
    }
  });

  inputSimDur.addEventListener('change', () => {
    const val = Number(inputSimDur.value);
    if (!Number.isFinite(val)) return;
    durations.simulationDurationMin = Math.max(10, Math.min(1440, val));
    if (durations.eruptionDurationMin > durations.simulationDurationMin) {
      durations.eruptionDurationMin = durations.simulationDurationMin;
    }
    syncTimelineDurations();
  });

  // Time-Variable Forcing Schedule handlers
  const clearTimeSeries = (): void => {
    loadedTimeSeries = null;
    btnClearTimeSeries.classList.add('hidden');
    elSparklineBox.classList.add('hidden');
    elTimeSeriesStatus.className = 'import-status';
    elTimeSeriesStatus.textContent =
      'Manual mode · Load CSV/JSON with timestamps, MER, height, wind & d/dt rates.';

    rangeColumnHeight.displayOnly(baseParams.columnHeightKm);
    rangeMer.displayOnly(baseParams.massEruptionRate);
    rangeMagmaTemp.displayOnly(baseParams.magmaTempC);
    rangeGasPct.displayOnly(baseParams.gasMassFractionPct);
    rangePhi.displayOnly(baseParams.meanPhi);
    rangeWetAgg.displayOnly(baseParams.wetAggregationPct);
    rangeRh.displayOnly(baseParams.ambientRelHumidityPct);
    rangePrecip.displayOnly(baseParams.precipitationRateMmHr);
    rangePdcFrac.displayOnly(baseParams.pdcCollapseFractionPct);
    rangePdcMu.displayOnly(baseParams.pdcBasalFriction);
    rangeWindSpeed.displayOnly(baseParams.windSpeedMs);
    rangeWindDir.displayOnly(baseParams.windDirectionDeg);
    rangeWindShear.displayOnly(baseParams.windShearDeg);
    rangeDiffusion.displayOnly(baseParams.eddyDiffusivityM2S);
    rangeSuzukiA.displayOnly(baseParams.adsSuzukiA);
    rangeFtt.displayOnly(baseParams.adsFallTimeThresholdSec);
  };

  const handleImportTimeSeries = async (file: File): Promise<void> => {
    try {
      elTimeSeriesStatus.className = 'import-status';
      elTimeSeriesStatus.textContent = `Parsing ${file.name}…`;
      const ts = await parseTimeSeriesFile(file);
      loadedTimeSeries = ts;

      durations.simulationDurationMin = Math.max(10, Math.min(1440, ts.durationMin));
      durations.eruptionDurationMin = Math.max(
        5,
        Math.min(durations.simulationDurationMin, ts.detectedEruptionEndMin)
      );
      syncTimelineDurations();

      if (importedDeposit) {
        clearImportedDeposit();
      }

      btnClearTimeSeries.classList.remove('hidden');
      elSparklineBox.classList.remove('hidden');
      elTimeSeriesStatus.className = 'import-status active';
      elTimeSeriesStatus.textContent = `Active: ${ts.fileName} (${ts.keyframes.length} timestamps · ${ts.activeFields.join(', ')})`;

      simulation.scrubTo(
        Math.min(12, durations.simulationDurationMin * 0.15),
        durations.simulationDurationMin,
        resolveStateAt
      );
      refreshDepositVisuals(true);
      simulation.depositDirty = false;
      renderSparkline(simulation.simMinutes);
      isPlaying = true;
      btnPlay.textContent = 'Pause';
    } catch (err) {
      elTimeSeriesStatus.className = 'import-status error';
      elTimeSeriesStatus.textContent =
        err instanceof Error ? err.message : 'Failed to parse time-variable file.';
    }
  };

  btnImportTimeSeries.addEventListener('click', () => {
    timeSeriesInput.value = '';
    timeSeriesInput.click();
  });

  timeSeriesInput.addEventListener('change', () => {
    const f = timeSeriesInput.files?.[0];
    if (f) void handleImportTimeSeries(f);
  });

  selectTimeInterp.addEventListener('change', () => {
    timeInterpMode = selectTimeInterp.value as TimeInterpMode;
    if (loadedTimeSeries && !importedDeposit) {
      simulation.scrubTo(simulation.simMinutes, durations.simulationDurationMin, resolveStateAt);
      refreshDepositVisuals(true);
      simulation.depositDirty = false;
      renderSparkline(simulation.simMinutes);
    }
  });

  btnSampleTimeSeries.addEventListener('click', () => {
    const csv = buildSampleTimeSeriesCsv(activePreset, durations);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tephraph_${activePreset.id}_schedule.csv`;
    a.click();
    URL.revokeObjectURL(url);
  });

  btnClearTimeSeries.addEventListener('click', () => {
    clearTimeSeries();
    if (!importedDeposit) {
      simulation.scrubTo(simulation.simMinutes, durations.simulationDurationMin, resolveStateAt);
      refreshDepositVisuals(true);
      simulation.depositDirty = false;
    }
  });

  // Deposit contour import/export handlers
  const clearImportedDeposit = (): void => {
    importedDeposit = null;
    btnClearImport.classList.add('hidden');
    elImportStatus.className = 'import-status';
    elImportStatus.textContent =
      'Drop or import CSV / Tephra2 / .asc / GeoJSON to render 3D contour map.';
    simulation.points.visible = true;
    simulation.pdcEngine.points.visible = baseParams.pdcEngineEnabled;
    refreshDepositVisuals(true);
  };

  const handleImportDepositFile = async (file: File): Promise<void> => {
    try {
      elImportStatus.className = 'import-status';
      elImportStatus.textContent = `Parsing ${file.name}…`;
      const unit = selectImportUnit.value as DepositValueUnit;
      const result = await parseDepositFile(file, activePreset, unit);

      if (result.inBoundsCount === 0 || result.maxDepositKgM2 <= 0) {
        throw new Error(
          `Parsed ${result.sampleCount} samples, but none fell within the full GEBCO domain (0°N–25°N, 110°E–134°E).`
        );
      }

      importedDeposit = result;
      isPlaying = false;
      btnPlay.textContent = 'Play';
      simulation.points.visible = false;
      simulation.pdcEngine.points.visible = false;

      display.showIsopach = true;
      display.showContours = true;
      toggleIsopach.checked = true;
      toggleContours.checked = true;
      terrain.setIsopachVisible(true);
      contours.group.visible = true;

      refreshDepositVisuals(true);

      btnClearImport.classList.remove('hidden');
      elImportStatus.className = 'import-status active';
      elImportStatus.textContent = `Imported ${result.fileName} (${result.format}, ${result.unitUsed}) · ${result.inBoundsCount.toLocaleString()} pts · Max ${result.maxDepositKgM2.toFixed(1)} kg/m²`;
    } catch (err) {
      elImportStatus.className = 'import-status error';
      elImportStatus.textContent =
        err instanceof Error ? err.message : 'Failed to parse deposit file.';
    }
  };

  btnImportDeposit.addEventListener('click', () => {
    fileInput.value = '';
    fileInput.click();
  });

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) void handleImportDepositFile(file);
  });

  btnClearImport.addEventListener('click', () => {
    clearImportedDeposit();
    isPlaying = true;
    btnPlay.textContent = 'Pause';
  });

  // 3-Act Simulation Video Recorder (FFmpeg 1080p/4K MP4 + Raw 720p WebM fallback)
  const videoRecorder = new SimulationVideoRecorder({
    onPhaseChange: (phase: VideoPhase, statusText: string) => {
      if (phase === 'idle') {
        elRecPill.classList.add('hidden');
        canvas.classList.remove('recording-active');
        btnRecordVideo.classList.remove('recording');
        btnRecordVideo.disabled = false;
        selectVideoMode.disabled = false;
        btnRecordVideo.textContent = '● Record Video';
      } else if (phase === 'recording') {
        elRecPill.classList.remove('hidden');
        canvas.classList.add('recording-active');
        hideHoverInspector();
        btnRecordVideo.classList.add('recording');
        btnRecordVideo.disabled = false;
        selectVideoMode.disabled = true;
        btnRecordVideo.textContent = '■ Finish & Run Outro';
        elImportStatus.className = 'import-status active';
        elImportStatus.textContent = statusText;
      } else {
        elRecPill.classList.remove('hidden');
        canvas.classList.add('recording-active');
        hideHoverInspector();
        btnRecordVideo.classList.add('recording');
        btnRecordVideo.disabled = true;
        selectVideoMode.disabled = true;
        btnRecordVideo.textContent = statusText;
        elImportStatus.className = 'import-status active';
        elImportStatus.textContent = statusText;
      }
    },
    onFinished: (fileName: string) => {
      elImportStatus.className = 'import-status active';
      elImportStatus.textContent = `Saved video: ${fileName}`;
    },
    onError: (msg: string) => {
      elImportStatus.className = 'import-status error';
      elImportStatus.textContent = msg;
    },
  });

  void SimulationVideoRecorder.checkFfmpegAvailable().then((available) => {
    if (!available) {
      selectVideoMode.value = 'raw-720p';
    }
  });

  const triggerVideoOutro = (): void => {
    if (videoRecorder.phase !== 'recording') return;
    refreshDepositVisuals(true);
    simulation.depositDirty = false;
    const stats = simulation.getStats();
    const effectiveStats = importedDeposit
      ? { ...stats, maxThicknessCm: importedDeposit.maxDepositKgM2 / 10 }
      : stats;
    const currentParams = resolveStateAt(stats.simMinutes).params;
    videoRecorder.beginOutro(
      camera,
      controls,
      terrain,
      getActiveDepositGrid(),
      activePreset,
      currentParams,
      effectiveStats,
      formatSimTime(stats.simMinutes),
      importedDeposit?.fileName ?? null
    );
  };

  btnRecordVideo.addEventListener('click', () => {
    if (videoRecorder.phase === 'recording') {
      isPlaying = false;
      btnPlay.textContent = 'Play';
      triggerVideoOutro();
      return;
    }
    if (videoRecorder.phase !== 'idle') return;

    if (!importedDeposit && simulation.simMinutes >= durations.simulationDurationMin) {
      simulation.reset();
      refreshDepositVisuals(true);
      simulation.depositDirty = false;
    }

    const mode = selectVideoMode.value as VideoExportMode;
    btnRecordVideo.disabled = true;
    void videoRecorder
      .start(activePreset, mode, renderer, camera, (dpr) => simulation.setPixelRatio(dpr))
      .then((started) => {
        if (started && !importedDeposit) {
          isPlaying = true;
          btnPlay.textContent = 'Pause';
        } else if (!started) {
          btnRecordVideo.disabled = false;
        }
      });
  });

  btnExportPhoto.addEventListener('click', () => {
    const stats = simulation.getStats();
    const effectiveStats = importedDeposit
      ? { ...stats, maxThicknessCm: importedDeposit.maxDepositKgM2 / 10 }
      : stats;
    const currentParams = resolveStateAt(stats.simMinutes).params;
    export3DPhotoPng(
      renderer,
      scene,
      camera,
      activePreset,
      currentParams,
      effectiveStats,
      formatSimTime(stats.simMinutes),
      importedDeposit?.fileName ?? null
    );
  });

  btnExportRaster.addEventListener('click', () => {
    const stats = simulation.getStats();
    const effectiveStats = importedDeposit
      ? { ...stats, maxThicknessCm: importedDeposit.maxDepositKgM2 / 10 }
      : stats;
    const currentParams = resolveStateAt(stats.simMinutes).params;
    exportTopDownRasterMapPng(
      terrain,
      getActiveDepositGrid(),
      activePreset,
      currentParams,
      effectiveStats,
      formatSimTime(stats.simMinutes),
      importedDeposit?.fileName ?? null,
      getActiveNearDepositGrid()
    );
  });

  btnExportCsv.addEventListener('click', () => {
    const csv = exportDepositGridToCsv(getActiveDepositGrid(), activePreset);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tephraph_${activePreset.id}_deposit.csv`;
    a.click();
    URL.revokeObjectURL(url);
  });

  // Smart drag-and-drop: auto-routes WRF NetCDF/JSON vs time-series schedules vs deposit contour files
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    elDropOverlay.classList.remove('hidden');
  });
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
  });
  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) elDropOverlay.classList.add('hidden');
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    elDropOverlay.classList.add('hidden');
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;

    const lowerName = file.name.toLowerCase();
    const headBytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    const isNetCdfMagic =
      (headBytes.length >= 4 &&
        headBytes[0] === 0x43 &&
        headBytes[1] === 0x44 &&
        headBytes[2] === 0x46 &&
        (headBytes[3] === 1 || headBytes[3] === 2)) ||
      (headBytes.length >= 4 &&
        headBytes[0] === 0x89 &&
        headBytes[1] === 0x48 &&
        headBytes[2] === 0x44 &&
        headBytes[3] === 0x46);

    if (
      isNetCdfMagic ||
      lowerName.endsWith('.nc') ||
      lowerName.endsWith('.cdf') ||
      lowerName.startsWith('wrfout') ||
      lowerName.endsWith('.wrfwind.json') ||
      lowerName.endsWith('.wrfwind')
    ) {
      void handleImportWrfFile(file);
      return;
    }

    const preview = (await file.slice(0, 700).text()).toLowerCase();
    if (preview.includes('"ueastms"') && preview.includes('"zkmasl"')) {
      void handleImportWrfFile(file);
      return;
    }

    const looksLikeTimeSeries =
      (preview.includes('time_min') ||
        preview.includes('timestamp') ||
        preview.includes('column_height') ||
        preview.includes('wind_speed') ||
        preview.includes('eruption_rate')) &&
      !preview.includes('"featurecollection"') &&
      !preview.includes('ncols');

    if (looksLikeTimeSeries) {
      void handleImportTimeSeries(file);
    } else {
      void handleImportDepositFile(file);
    }
  });

  // Live hover-to-inspect & holographic altitude ruler clamp raycaster
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();
  let isPointerDragging = false;
  let pointerDownClientX = 0;
  let pointerDownClientY = 0;
  let pointerInsideCanvas = false;
  let lastPointerClientX = 0;
  let lastPointerClientY = 0;

  const updateRulerStatusText = (info: RulerClampInfo, isPreview = false): void => {
    const [vx, vz] = terrain.getVentWorldXZ();
    const dx = info.xKm - vx;
    const dz = info.zKm - vz;
    const distKm = Math.hypot(dx, dz);
    const elevText =
      info.groundElevM <= 2
        ? '0 m (Sea)'
        : `+${Math.round(info.groundElevM).toLocaleString()} m`;
    const pText = `${Math.round(info.pressureHpa)} hPa`;
    if (distKm < 0.3) {
      elRulerStatus.textContent = `${isPreview ? 'Preview' : 'Clamped'}: Vent Summit · ${elevText} (${pText})`;
    } else {
      const [lat, lon] = worldKmToLatLon(info.xKm, info.zKm, activePreset);
      const brg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
      elRulerStatus.textContent = `${isPreview ? 'Preview' : 'Clamped'}: ${lat.toFixed(3)}°N, ${lon.toFixed(3)}°E (${distKm.toFixed(1)} km ${compassLabel(brg)}) · ${elevText} (${pText})`;
    }
  };

  const setRulerVisibility = (visible: boolean): void => {
    display.showAltitudeRuler = visible;
    toggleAltitudeRuler.checked = visible;
    altitudeRuler.group.visible = visible;
    elRulerControls.classList.toggle('hidden', !visible);
    btnToggleRulerHud.classList.toggle('active', visible);
    lblToggleRulerHud.textContent = visible ? 'Hide Ruler' : 'Show Ruler';
    btnClampRulerHud.classList.toggle('hidden', !visible);
    if (!visible && isRulerClampMode) {
      setRulerClampMode(false, true);
    }
  };

  const setRulerClampMode = (enabled: boolean, cancelToPrevious = true): void => {
    isRulerClampMode = enabled;
    canvas.classList.toggle('clamp-mode', enabled);
    elClampBanner.classList.toggle('hidden', !enabled);
    btnClampRuler.classList.toggle('clamping', enabled);
    btnClampRuler.textContent = enabled ? '✕ Cancel Clamp' : '⊕ Clamp Anywhere';
    btnClampRulerHud.classList.toggle('clamping', enabled);
    btnClampRulerHud.textContent = enabled ? '✕ Cancel' : '⊕ Clamp';
    if (enabled) {
      if (!display.showAltitudeRuler) {
        setRulerVisibility(true);
      }
      hideHoverInspector();
    } else if (cancelToPrevious) {
      const info = altitudeRuler.cancelPreview(terrain);
      updateRulerStatusText(info, false);
    }
  };

  const hideHoverInspector = (): void => {
    elHoverBox.classList.add('hidden');
    hoverMarker.visible = false;
  };

  const updateHoverInspection = (): void => {
    if (!pointerInsideCanvas || isPointerDragging || videoRecorder.isActive()) {
      hideHoverInspector();
      return;
    }

    raycaster.setFromCamera(pointerNdc, camera);
    const hits = raycaster.intersectObjects(terrain.getRaycastTargets(), false);
    if (hits.length === 0) {
      hideHoverInspector();
      return;
    }

    const pt = hits[0].point;
    const xKm = pt.x;
    const zKm = pt.z;

    if (isRulerClampMode) {
      hideHoverInspector();
      const info = altitudeRuler.setPreviewPosition(xKm, zKm, terrain);
      updateRulerStatusText(info, true);
      return;
    }

    const surfaceY = terrain.sampleSurfaceY(xKm, zKm);
    const elevM = terrain.sampleElevationMeters(xKm, zKm);
    const [lat, lon] = worldKmToLatLon(xKm, zKm, activePreset);

    const [vx, vz] = terrain.getVentWorldXZ();
    const dx = xKm - vx;
    const dz = zKm - vz;
    const distKm = Math.hypot(dx, dz);
    const bearingDeg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;

    const depositKgM2 = importedDeposit
      ? sampleDepositGrid(importedDeposit.grid, xKm, zKm)
      : simulation.sampleDepositAtWorldKm(xKm, zKm, depositLayerMode);
    const dryKgM2 = importedDeposit
      ? 0
      : simulation.sampleDepositAtWorldKm(xKm, zKm, 'dry');
    const wetKgM2 = importedDeposit
      ? 0
      : simulation.sampleDepositAtWorldKm(xKm, zKm, 'wet');
    const airfallKgM2 = importedDeposit
      ? 0
      : simulation.sampleAirfallAtWorldKm(xKm, zKm);
    const pdcFillM = importedDeposit
      ? 0
      : simulation.pdcEngine.sampleFillMetersAtWorldKm(xKm, zKm);
    const thicknessMm = depositKgM2;
    const thicknessText =
      thicknessMm >= 1000
        ? `${(thicknessMm / 1000).toFixed(2)} m`
        : thicknessMm >= 10
          ? `${(thicknessMm / 10).toFixed(2)} cm`
          : `${thicknessMm.toFixed(2)} mm`;

    const hazard =
      pdcFillM >= 0.5 && depositLayerMode !== 'dry' && depositLayerMode !== 'wet'
        ? { label: `Ignimbrite Fill / Lahar Source (${pdcFillM.toFixed(1)} m)`, cls: 'severe' }
        : classifyAshfallHazard(depositKgM2);

    hoverMarker.visible = true;
    hoverMarker.position.set(xKm, surfaceY + 0.18, zKm);
    const camDist = camera.position.distanceTo(hoverMarker.position);
    hoverMarker.scale.setScalar(THREE.MathUtils.clamp(camDist / 75, 0.85, 22));
    hoverRingMat.color.setHex(depositKgM2 >= 10 ? 0xf97316 : 0x38bdf8);

    const layerTag =
      depositLayerMode === 'dry'
        ? 'DRY DEP'
        : depositLayerMode === 'wet'
          ? 'WET RAINOUT'
          : depositLayerMode === 'pdc'
            ? 'PDC LAYER'
            : 'ADS SIM';
    elInspectCoords.textContent = `${lat.toFixed(4)}° N, ${lon.toFixed(4)}° E`;
    elInspectSource.textContent = importedDeposit ? 'IMPORTED' : layerTag;
    elInspectSource.className = importedDeposit
      ? 'inspector-source imported'
      : 'inspector-source';
    elInspectDist.textContent =
      distKm < 0.25 ? 'Vent Summit' : `${distKm.toFixed(1)} km ${compassLabel(bearingDeg)}`;
    elInspectElev.textContent =
      elevM >= 0 ? `+${Math.round(elevM).toLocaleString()} m ASL` : `${Math.round(elevM).toLocaleString()} m (Sea)`;
    elInspectLoad.textContent = `${depositKgM2.toFixed(2)} kg/m²`;
    elInspectThick.textContent = thicknessText;
    if (!importedDeposit && (dryKgM2 >= 0.01 || wetKgM2 >= 0.01)) {
      elInspectDryRow.classList.remove('hidden');
      elInspectDry.textContent = `${dryKgM2.toFixed(2)} kg/m²`;
      elInspectWetRow.classList.remove('hidden');
      elInspectWet.textContent = `${wetKgM2.toFixed(2)} kg/m²`;
    } else {
      elInspectDryRow.classList.add('hidden');
      elInspectWetRow.classList.add('hidden');
    }
    if (pdcFillM >= 0.02) {
      elInspectAirfallRow.classList.remove('hidden');
      elInspectAirfall.textContent = `${airfallKgM2.toFixed(2)} kg/m²`;
      elInspectPdcRow.classList.remove('hidden');
      elInspectPdc.textContent =
        pdcFillM >= 1.0 ? `${pdcFillM.toFixed(2)} m` : `${(pdcFillM * 100).toFixed(1)} cm`;
    } else {
      elInspectAirfallRow.classList.add('hidden');
      elInspectPdcRow.classList.add('hidden');
    }
    elInspectHazard.textContent = hazard.label;
    elInspectHazard.className = hazard.cls ? `inspector-hazard ${hazard.cls}` : 'inspector-hazard';

    elHoverBox.classList.remove('hidden');

    const pad = 16;
    const boxW = elHoverBox.offsetWidth || 230;
    const boxH = elHoverBox.offsetHeight || 140;
    let left = lastPointerClientX + 18;
    let top = lastPointerClientY + 18;
    if (left + boxW + pad > window.innerWidth) left = lastPointerClientX - boxW - 18;
    if (top + boxH + pad > window.innerHeight) top = lastPointerClientY - boxH - 18;
    elHoverBox.style.transform = `translate3d(${Math.max(pad, left)}px, ${Math.max(pad, top)}px, 0)`;
  };

  canvas.addEventListener('pointerdown', (e) => {
    isPointerDragging = true;
    pointerDownClientX = e.clientX;
    pointerDownClientY = e.clientY;
    hideHoverInspector();
  });
  window.addEventListener('pointerup', (e) => {
    const wasDragging = isPointerDragging;
    isPointerDragging = false;
    if (!wasDragging || videoRecorder.isActive()) return;

    const moveDist = Math.hypot(e.clientX - pointerDownClientX, e.clientY - pointerDownClientY);
    if (moveDist < 6 && e.button === 0 && e.target === canvas && (isRulerClampMode || e.shiftKey)) {
      const rect = canvas.getBoundingClientRect();
      pointerNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointerNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointerNdc, camera);
      const hits = raycaster.intersectObjects(terrain.getRaycastTargets(), false);
      if (hits.length > 0) {
        const pt = hits[0].point;
        if (!display.showAltitudeRuler) {
          setRulerVisibility(true);
        }
        const info = altitudeRuler.clampAt(pt.x, pt.z, terrain);
        updateRulerStatusText(info, false);
        if (isRulerClampMode) {
          setRulerClampMode(false, false);
        }
      }
    }
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isRulerClampMode) {
      setRulerClampMode(false, true);
    }
  });
  canvas.addEventListener('pointerleave', () => {
    pointerInsideCanvas = false;
    hideHoverInspector();
  });
  canvas.addEventListener('pointermove', (e) => {
    const rect = canvas.getBoundingClientRect();
    pointerInsideCanvas = true;
    lastPointerClientX = e.clientX;
    lastPointerClientY = e.clientY;
    pointerNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    updateHoverInspection();
  });

  const applyVolcanoPreset = async (preset: VolcanoPreset, autoStart = false): Promise<void> => {
    const token = ++presetRequestToken;
    activePreset = preset;
    selectPreset.value = preset.id;

    if (importedDeposit) {
      clearImportedDeposit();
    }

    elProvince.textContent = preset.province;
    elElev.textContent = `${preset.elevationM.toLocaleString()} m`;
    elCoords.textContent = `${preset.coordinates} · ${preset.volcanoType}`;
    elScenario.textContent = preset.scenarioTitle;
    elSummary.textContent = preset.scenarioSummary;
    elDemBadge.textContent = 'DEM: Loading Full-Range GEBCO…';
    elDemBadge.classList.remove('fallback');

    baseParams.coupledBuoyancy = preset.params.coupledBuoyancy;
    toggleCoupledBuoyancy.checked = preset.params.coupledBuoyancy;
    rangeColumnHeight.displayOnly(preset.params.columnHeightKm);
    baseParams.columnHeightKm = preset.params.columnHeightKm;
    rangeMer.updateFromValue(preset.params.massEruptionRate);
    rangeMagmaTemp.updateFromValue(preset.params.magmaTempC);
    rangeGasPct.updateFromValue(preset.params.gasMassFractionPct);
    rangePhi.updateFromValue(preset.params.meanPhi);
    rangeWetAgg.updateFromValue(preset.params.wetAggregationPct);
    baseParams.fplumeMoistThermodynamics = preset.params.fplumeMoistThermodynamics;
    toggleFplumeMoist.checked = preset.params.fplumeMoistThermodynamics;
    rangeRh.updateFromValue(preset.params.ambientRelHumidityPct);
    baseParams.dryDepositionEnabled = preset.params.dryDepositionEnabled;
    toggleDryDep.checked = preset.params.dryDepositionEnabled;
    baseParams.wetDepositionEnabled = preset.params.wetDepositionEnabled;
    toggleWetDep.checked = preset.params.wetDepositionEnabled;
    rangePrecip.updateFromValue(preset.params.precipitationRateMmHr);
    baseParams.pdcEngineEnabled = preset.params.pdcEngineEnabled;
    togglePdcEngine.checked = preset.params.pdcEngineEnabled;
    simulation.pdcEngine.points.visible = preset.params.pdcEngineEnabled;
    rangePdcFrac.updateFromValue(preset.params.pdcCollapseFractionPct);
    rangePdcMu.updateFromValue(preset.params.pdcBasalFriction);
    rangeWindSpeed.updateFromValue(preset.params.windSpeedMs);
    rangeWindDir.updateFromValue(preset.params.windDirectionDeg);
    rangeWindShear.updateFromValue(preset.params.windShearDeg);
    rangeDiffusion.updateFromValue(preset.params.eddyDiffusivityM2S);
    rangeSuzukiA.updateFromValue(preset.params.adsSuzukiA);
    rangeFtt.updateFromValue(preset.params.adsFallTimeThresholdSec);

    // Keep user's loaded WRF NetCDF active if one is loaded; otherwise use preset default WRF mode
    if (!wrfWindModel.getLoadedWrfGrid()) {
      baseParams.wrfWindMode = preset.params.wrfWindMode;
      selectWrfMode.value = preset.params.wrfWindMode;
    }
    baseParams.wrfPblStability = preset.params.wrfPblStability;
    selectWrfStability.value = preset.params.wrfPblStability;

    // Load single unified un-spliced full-range GEBCO DEM (cached after first fetch)
    const fullDem: LoadedFullDem | null = await demStore.loadFullRange();
    if (token !== presetRequestToken) return;

    let activeDem: LoadedFullDem | LoadedDemTile | null = fullDem;
    if (fullDem) {
      elDemBadge.textContent = `DEM: Unified GEBCO ${fullDem.latMin}°–${fullDem.latMax}°N, ${fullDem.lonMin}°–${fullDem.lonMax}°E (${fullDem.gridWidth}×${fullDem.gridHeight}, ${fullDem.resolutionArcSec}″)`;
      elDemBadge.classList.remove('fallback');
    } else {
      activeDem = await demStore.loadTile(preset.id);
      if (token !== presetRequestToken) return;
      if (activeDem) {
        elDemBadge.textContent = `DEM: GEBCO ${activeDem.resolutionArcSec}″ tile (${activeDem.gridSize}×${activeDem.gridSize})`;
        elDemBadge.classList.remove('fallback');
      } else {
        elDemBadge.textContent = 'DEM: Procedural fallback';
        elDemBadge.classList.add('fallback');
      }
    }

    terrain.applyPreset(preset, activeDem);
    terrain.setLandmarksVisible(display.showLandmarks);
    terrain.setIsopachVisible(display.showIsopach);
    terrain.setWireframeVisible(display.showWireframe);

    // Sync WRF-ARW 3D wind engine terrain cache & local wind arrows to active volcano
    wrfWindModel.syncTerrain(terrain, preset);
    const [ventX, ventZ] = terrain.getVentWorldXZ();
    windViz.setVentCenter(ventX, ventZ);

    const ventPos = terrain.getVentPosition();
    ventLight.position.set(ventPos.x, ventPos.y + 1.4, ventPos.z);

    camera.position.set(...preset.defaultCameraPos);
    controls.target.set(...preset.defaultTarget);
    controls.update();
    terrain.updateRenderDistance(camera.position, getEffectiveCullDistKm());

    simulation.syncTerrain();
    simulation.scrubTo(0, durations.simulationDurationMin, resolveStateAt);
    const clampedInfo = altitudeRuler.clampToVent(terrain);
    updateRulerStatusText(clampedInfo, false);
    refreshDepositVisuals(true);
    simulation.depositDirty = false;
    isPlaying = autoStart;
    btnPlay.textContent = isPlaying ? 'Pause' : 'Play';
  };

  selectPreset.addEventListener('change', () => {
    void applyVolcanoPreset(getVolcanoPresetById(selectPreset.value), false);
  });

  const toggleIsopach = document.getElementById('toggle-isopach') as HTMLInputElement;
  toggleIsopach.addEventListener('change', () => {
    display.showIsopach = toggleIsopach.checked;
    terrain.setIsopachVisible(display.showIsopach);
  });

  const toggleContours = document.getElementById('toggle-contours') as HTMLInputElement;
  toggleContours.addEventListener('change', () => {
    display.showContours = toggleContours.checked;
    contours.group.visible = display.showContours;
    if (display.showContours) {
      contours.update(
        getActiveDepositGrid(),
        (x, z) => terrain.sampleSurfaceY(x, z),
        terrain.getVentWorldXZ(),
        undefined,
        getActiveNearDepositGrid()
      );
    }
  });

  const toggleWind = document.getElementById('toggle-wind-vectors') as HTMLInputElement;
  toggleWind.addEventListener('change', () => {
    display.showWindVectors = toggleWind.checked;
    windViz.group.visible = display.showWindVectors;
  });

  toggleAltitudeRuler.addEventListener('change', () => {
    setRulerVisibility(toggleAltitudeRuler.checked);
  });

  btnToggleRulerHud.addEventListener('click', () => {
    setRulerVisibility(!display.showAltitudeRuler);
  });

  btnClampRuler.addEventListener('click', () => {
    setRulerClampMode(!isRulerClampMode, true);
  });

  btnClampRulerHud.addEventListener('click', () => {
    setRulerClampMode(!isRulerClampMode, true);
  });

  btnSnapRulerVent.addEventListener('click', () => {
    if (isRulerClampMode) {
      setRulerClampMode(false, false);
    }
    const info = altitudeRuler.clampToVent(terrain);
    updateRulerStatusText(info, false);
  });

  const toggleLandmarks = document.getElementById('toggle-landmarks') as HTMLInputElement;
  toggleLandmarks.addEventListener('change', () => {
    display.showLandmarks = toggleLandmarks.checked;
    terrain.setLandmarksVisible(display.showLandmarks);
    terrain.updateRenderDistance(camera.position, getEffectiveCullDistKm());
  });

  const toggleWireframe = document.getElementById('toggle-wireframe') as HTMLInputElement;
  toggleWireframe.addEventListener('change', () => {
    display.showWireframe = toggleWireframe.checked;
    terrain.setWireframeVisible(display.showWireframe);
  });

  const toggleAutoOrbit = document.getElementById('toggle-auto-orbit') as HTMLInputElement;
  toggleAutoOrbit.addEventListener('change', () => {
    controls.autoRotate = toggleAutoOrbit.checked;
  });

  btnPlay.addEventListener('click', () => {
    if (importedDeposit) {
      clearImportedDeposit();
    }
    if (simulation.simMinutes >= durations.simulationDurationMin) {
      simulation.reset();
    }
    isPlaying = !isPlaying;
    btnPlay.textContent = isPlaying ? 'Pause' : 'Play';
  });

  selectSpeed.addEventListener('change', () => {
    playbackSpeed = parseFloat(selectSpeed.value);
  });

  scrubber.addEventListener('input', () => {
    if (importedDeposit) {
      clearImportedDeposit();
    }
    const targetMin = parseFloat(scrubber.value);
    simulation.scrubTo(targetMin, durations.simulationDurationMin, resolveStateAt);
    refreshDepositVisuals(true);
    simulation.depositDirty = false;
    renderSparkline(simulation.simMinutes);
  });

  btnReset.addEventListener('click', () => {
    if (importedDeposit) {
      clearImportedDeposit();
    }
    simulation.reset();
    refreshDepositVisuals(true);
    simulation.depositDirty = false;
    isPlaying = true;
    btnPlay.textContent = 'Pause';
  });

  btnCamera.addEventListener('click', focusActiveVolcano);

  btnTogglePanel.addEventListener('click', () => {
    const collapsed = panelBody.classList.toggle('collapsed');
    btnTogglePanel.textContent = collapsed ? '+' : '−';
  });

  syncTimelineDurations();
  applyRenderDistance(DEFAULT_RENDER_DISTANCE_KM);
  void applyVolcanoPreset(activePreset, false);

  window.addEventListener('resize', () => {
    const dpr = Math.min(window.devicePixelRatio, 2);
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(dpr);
    renderer.setSize(window.innerWidth, window.innerHeight);
    simulation.setPixelRatio(dpr);
  });

  const clock = new THREE.Clock();
  let hudAccum = 0;
  let contourAccum = 0;

  function animate(): void {
    requestAnimationFrame(animate);
    const dtSec = Math.min(clock.getDelta(), 0.05);
    const elapsedSec = clock.elapsedTime;

    if (isPlaying && !importedDeposit && !videoRecorder.isBackpressured()) {
      simulation.step(
        dtSec * BASE_SIM_MINUTES_PER_SEC * playbackSpeed,
        durations.simulationDurationMin,
        resolveStateAt
      );
      if (simulation.simMinutes >= durations.simulationDurationMin) {
        isPlaying = false;
        btnPlay.textContent = 'Replay';
        if (videoRecorder.phase === 'recording') {
          triggerVideoOutro();
        }
      }
    }

    contourAccum += dtSec;
    if (!importedDeposit && simulation.depositDirty) {
      const activeGrid = getActiveDepositGrid();
      const activeNearGrid = getActiveNearDepositGrid();
      terrain.updateIsopachTexture(activeGrid, activeNearGrid);
      simulation.depositDirty = false;
      if (display.showContours && contourAccum >= 0.3) {
        contours.update(
          activeGrid,
          (x, z) => terrain.sampleSurfaceY(x, z),
          terrain.getVentWorldXZ(),
          undefined,
          activeNearGrid
        );
        contourAccum = 0;
      }
    }

    const currentState = resolveStateAt(simulation.simMinutes);
    const intensity = importedDeposit ? 0.2 : currentState.intensity;
    terrain.updateVentPulse(elapsedSec, intensity);
    ventLight.intensity = 1.0 + 3.2 * intensity;

    windViz.update(
      simulation.simMinutes,
      currentState.params,
      !currentState.isTimeSeriesDriven
    );
    altitudeRuler.update(
      elapsedSec,
      camera,
      terrain,
      simulation.getLastPlumeSolution()
    );
    if (videoRecorder.phase === 'idle' || videoRecorder.phase === 'recording') {
      controls.update();
    }

    const chunkStats = terrain.updateRenderDistance(camera.position, getEffectiveCullDistKm());
    renderer.render(scene, camera);

    if (videoRecorder.isActive() && !videoRecorder.isBackpressured()) {
      const recStats = simulation.getStats();
      const effectiveRecStats = importedDeposit
        ? { ...recStats, maxThicknessCm: importedDeposit.maxDepositKgM2 / 10 }
        : recStats;
      videoRecorder.captureFrame(
        dtSec,
        renderer,
        scene,
        camera,
        controls,
        activePreset,
        effectiveRecStats,
        formatSimTime(recStats.simMinutes),
        (dpr) => simulation.setPixelRatio(dpr)
      );

      const recSec = Math.floor(videoRecorder.getElapsedRecordSeconds());
      const mm = String(Math.floor(recSec / 60)).padStart(2, '0');
      const ss = String(recSec % 60).padStart(2, '0');
      elRecLabel.textContent =
        videoRecorder.phase === 'recording'
          ? `REC ${mm}:${ss}`
          : videoRecorder.phase === 'outro-pan'
            ? `OUTRO PAN ${mm}:${ss}`
            : videoRecorder.phase === 'outro-snapshot'
              ? `SNAPSHOT ${mm}:${ss}`
              : videoRecorder.phase === 'encoding'
                ? `ENCODING MP4…`
                : `TITLE ${mm}:${ss}`;
    }

    hudAccum += dtSec;
    if (hudAccum >= 0.08) {
      hudAccum = 0;
      const stats = simulation.getStats();
      elStatTime.textContent = importedDeposit ? 'IMPORTED' : formatSimTime(stats.simMinutes);
      elStatActive.textContent = importedDeposit ? '—' : stats.activeParticles.toLocaleString();
      elStatDeposited.textContent = importedDeposit
        ? importedDeposit.inBoundsCount.toLocaleString()
        : stats.depositedParticles.toLocaleString();
      const maxThicknessCm = importedDeposit
        ? importedDeposit.maxDepositKgM2 / 10
        : stats.maxThicknessCm;
      elStatThickness.textContent = `${maxThicknessCm.toFixed(1)} cm`;
      elPhase.textContent = importedDeposit
        ? `${activePreset.name} — Imported Deposit Contour Map (${importedDeposit.fileName})`
        : `${activePreset.name} — ${stats.phaseLabel}`;
      scrubber.value = stats.simMinutes.toFixed(1);

      // Chunk & full-region physics status readout
      elRenderChunksInfo.textContent = `Chunks: ${chunkStats.visibleChunks}/${chunkStats.totalChunks} (${chunkStats.highLodChunks} HD) · Physics/Exports: Full GEBCO`;

      // Live WRF-ARW 3D wind telemetry
      const wrfDiag = wrfWindModel.refreshDiagnostics(
        simulation.simMinutes,
        currentState.params,
        !currentState.isTimeSeriesDriven
      );
      elWrfSource.textContent = wrfDiag.sourceLabel;
      elWrfPbl.textContent = `${Math.round(wrfDiag.pblHeightM).toLocaleString()} m`;
      elWrfFroude.textContent = wrfDiag.froudeNumber.toFixed(2);
      elWrfUstar.textContent = `${wrfDiag.frictionVelMs.toFixed(2)} m/s`;

      // Live hot-gas buoyancy & mass-conservation telemetry
      const depPct =
        stats.eruptedMassKg > 0
          ? Math.min(100, (stats.depositedMassKg / stats.eruptedMassKg) * 100)
          : 0;
      elPhysicsTelemetry.classList.toggle('collapse', stats.isCollapsing);
      elPhysLnb.textContent = stats.isCollapsing
        ? `PDC COLLAPSE (${stats.solvedTopKmASL.toFixed(1)} km)`
        : `${stats.solvedTopKmASL.toFixed(1)} km / ${stats.solvedLnbKmASL.toFixed(1)} km`;
      elPhysRho.textContent = `${stats.ventAirDensityKgM3.toFixed(2)} kg/m³`;
      elPhysMass.textContent =
        stats.eruptedMassKg > 0
          ? `${(stats.eruptedMassKg / 1e9).toFixed(1)} Mt (${depPct.toFixed(0)}% dep)`
          : '0.0 Mt';
      elPhysLcl.textContent =
        stats.condensationLevelKmASL !== null
          ? `${stats.condensationLevelKmASL.toFixed(1)} km · ${(stats.peakLiquidWaterGKg + stats.peakIceWaterGKg).toFixed(1)} g/kg`
          : 'Dry / Unsaturated';

      // Dedicated Voellmy-Salm PDC valley-fill & lahar-source telemetry
      const pdcVolKm3 = stats.pdcDepositedMassKg / (IGNIMBRITE_BULK_DENSITY_KGM3 * 1e9);
      elPdcRunout.textContent = `${stats.pdcMaxRunoutKm.toFixed(1)} km`;
      elPdcFill.textContent =
        stats.pdcMaxFillMeters >= 1.0
          ? `${stats.pdcMaxFillMeters.toFixed(1)} m`
          : `${(stats.pdcMaxFillMeters * 100).toFixed(1)} cm`;
      elPdcVol.textContent =
        pdcVolKm3 >= 0.01
          ? `${pdcVolKm3.toFixed(2)} km³`
          : `${(pdcVolKm3 * 1000).toFixed(1)} ×10⁻³ km³`;

      // 4D ADS + FALL3D dry/wet airfall telemetry
      const fmtLoad = (v: number) =>
        v >= 1000 ? `${(v / 1000).toFixed(2)}t` : `${v.toFixed(1)}`;
      elAdsPeak.textContent = `${fmtLoad(stats.dryMaxLoadKgM2)} / ${fmtLoad(stats.wetMaxLoadKgM2)} kg/m²`;
      elAdsDryWet.textContent = `${(stats.dryDepositedMassKg / 1e9).toFixed(1)} / ${(stats.wetDepositedMassKg / 1e9).toFixed(1)} Mt`;
      elAdsPackets.textContent = stats.adsActivePackets.toLocaleString();

      if (baseParams.coupledBuoyancy && !loadedTimeSeries) {
        const solvedAboveVent = Math.max(
          0.5,
          stats.solvedTopKmASL - terrain.getVentElevationKmASL()
        );
        rangeColumnHeight.displayOnly(solvedAboveVent);
      }

      if (loadedTimeSeries && !importedDeposit) {
        const p = currentState.params;
        const r = currentState.rates;
        rangeColumnHeight.displayOnly(p.columnHeightKm);
        rangeMer.displayOnly(p.massEruptionRate);
        rangeMagmaTemp.displayOnly(p.magmaTempC);
        rangeGasPct.displayOnly(p.gasMassFractionPct);
        rangePhi.displayOnly(p.meanPhi);
        rangeWetAgg.displayOnly(p.wetAggregationPct);
        rangeRh.displayOnly(p.ambientRelHumidityPct);
        rangePrecip.displayOnly(p.precipitationRateMmHr);
        rangePdcFrac.displayOnly(p.pdcCollapseFractionPct);
        rangePdcMu.displayOnly(p.pdcBasalFriction);
        rangeWindSpeed.displayOnly(p.windSpeedMs);
        rangeWindDir.displayOnly(p.windDirectionDeg);
        rangeWindShear.displayOnly(p.windShearDeg);
        rangeDiffusion.displayOnly(p.eddyDiffusivityM2S);
        rangeSuzukiA.displayOnly(p.adsSuzukiA);
        rangeFtt.displayOnly(p.adsFallTimeThresholdSec);

        elRateH.textContent = `${formatSigned(r.dColumnHeightKmPerMin, 2)} km/m`;
        elRateMer.textContent = `${formatSigned(r.dMerPerMin, 3)} /m`;
        elRateWs.textContent = `${formatSigned(r.dWindSpeedMsPerMin, 2)} m/s·m`;
        elRateWd.textContent = `${formatSigned(r.dWindDirDegPerMin, 2)} °/m`;
        renderSparkline(simulation.simMinutes);
      }

      if (pointerInsideCanvas && !isPointerDragging && !importedDeposit) {
        updateHoverInspection();
      }
    }
  }

  animate();
}

main();
