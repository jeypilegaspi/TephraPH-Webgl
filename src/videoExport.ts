import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { SimulationParams, SimulationStats, VolcanoPreset } from './types';
import { VolcanicTerrain } from './terrain';
import { buildTopDownRasterMapCanvas } from './rasterExport';

function compassLabel(deg: number): string {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  return dirs[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

export type VideoPhase =
  | 'idle'
  | 'recording'
  | 'outro-pan'
  | 'outro-snapshot'
  | 'outro-brand'
  | 'encoding';

export type VideoExportMode = 'ffmpeg-1080p' | 'ffmpeg-4k' | 'raw-720p';

export interface VideoRecorderCallbacks {
  onPhaseChange: (phase: VideoPhase, statusText: string) => void;
  onFinished: (fileName: string) => void;
  onError: (message: string) => void;
}

function easeInOutCubic(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

function pickSupportedMimeType(): { mimeType: string; ext: string } {
  const candidates: Array<{ mimeType: string; ext: string }> = [
    { mimeType: 'video/webm;codecs=vp9', ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp8', ext: 'webm' },
    { mimeType: 'video/webm', ext: 'webm' },
    { mimeType: 'video/mp4', ext: 'mp4' },
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c.mimeType)) {
      return c;
    }
  }
  return { mimeType: '', ext: 'webm' };
}

function canvasToJpegBlob(canvas: HTMLCanvasElement, quality = 0.96): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Failed to encode frame JPEG'));
      },
      'image/jpeg',
      quality
    );
  });
}

/**
 * Dual-Pipeline 3-Act Video Exporter for TephraPH WebGL:
 *  - FFmpeg HQ MP4 (1080p Full HD or 4K UHD): renders WebGL at exact native HD/4K resolution
 *    and pipes deterministic 30fps frames to native FFmpeg (libx264 CRF 17 MP4) via Vite server.
 *  - Raw Capture WebM (720p): 100% client-side MediaRecorder screen capture (no server required).
 *
 * All modes share the same 3-Act choreography:
 *   Opening fade-in from #324a87 -> Live Simulation -> Smooth Pan to Top View ->
 *   GEBCO Final Deposit Snapshot -> Branded "TephraPH WebGL" Outro with #324a87 fade-out.
 */
export class SimulationVideoRecorder {
  public phase: VideoPhase = 'idle';
  public activeMode: VideoExportMode = 'ffmpeg-1080p';

  private readonly compCanvas: HTMLCanvasElement;
  private readonly compCtx: CanvasRenderingContext2D;

  // Raw MediaRecorder state
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private ext = 'webm';

  // FFmpeg server pipe state
  private ffmpegSessionId: string | null = null;
  private ffmpegUploadChain: Promise<void> = Promise.resolve();
  private ffmpegPendingFrames = 0;
  private ffmpegFrameCount = 0;
  private readonly targetFps = 30;
  private ffmpegFrameAccumSec = 0;

  // Saved viewport state for restoring after HD/4K offscreen sizing
  private savedViewportW = 0;
  private savedViewportH = 0;
  private savedPixelRatio = 1;
  private savedCamAspect = 16 / 9;
  private resizedForFfmpeg = false;

  private recordingStartPerfMs = 0;
  private phaseElapsedSec = 0;

  // Saved camera state to restore cleanly after outro completes
  private savedCamPos = new THREE.Vector3();
  private savedTarget = new THREE.Vector3();
  private savedAutoRotate = false;

  // Top-down nadir camera target (tiny +Z offset avoids gimbal lock so North stays UP)
  private readonly topCamPos = new THREE.Vector3(0, 128, 0.8);
  private readonly topTarget = new THREE.Vector3(0, 0, 0);

  private snapshotCanvas: HTMLCanvasElement | null = null;
  private activePreset: VolcanoPreset | null = null;
  private outroParams: SimulationParams | null = null;
  private callbacks: VideoRecorderCallbacks;

  private readonly INTRO_FADE_SEC = 0.95;
  private readonly PAN_DURATION_SEC = 2.2;
  private readonly SNAPSHOT_DURATION_SEC = 2.6;
  private readonly BRAND_DURATION_SEC = 2.8;

  constructor(callbacks: VideoRecorderCallbacks) {
    this.callbacks = callbacks;
    this.compCanvas = document.createElement('canvas');
    this.compCanvas.width = 1920;
    this.compCanvas.height = 1080;
    this.compCtx = this.compCanvas.getContext('2d')!;
  }

  public static async checkFfmpegAvailable(): Promise<boolean> {
    try {
      const res = await fetch('/api/ffmpeg/status');
      if (!res.ok) return false;
      const data = (await res.json()) as { available?: boolean };
      return Boolean(data.available);
    } catch {
      return false;
    }
  }

  public isActive(): boolean {
    return this.phase !== 'idle';
  }

  public isFfmpegMode(): boolean {
    return this.activeMode === 'ffmpeg-1080p' || this.activeMode === 'ffmpeg-4k';
  }

  public getElapsedRecordSeconds(): number {
    if (this.phase === 'idle') return 0;
    if (this.isFfmpegMode()) {
      return this.ffmpegFrameCount / this.targetFps;
    }
    return (performance.now() - this.recordingStartPerfMs) / 1000;
  }

  public async start(
    preset: VolcanoPreset,
    mode: VideoExportMode,
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    onPixelRatioChange: (dpr: number) => void
  ): Promise<boolean> {
    if (this.phase !== 'idle') return false;

    this.activePreset = preset;
    this.activeMode = mode;
    this.snapshotCanvas = null;
    this.phaseElapsedSec = 0;
    this.ffmpegFrameAccumSec = 0;
    this.ffmpegFrameCount = 0;
    this.ffmpegPendingFrames = 0;
    this.ffmpegUploadChain = Promise.resolve();

    const targetW = mode === 'ffmpeg-4k' ? 3840 : mode === 'ffmpeg-1080p' ? 1920 : 1280;
    const targetH = mode === 'ffmpeg-4k' ? 2160 : mode === 'ffmpeg-1080p' ? 1080 : 720;
    this.compCanvas.width = targetW;
    this.compCanvas.height = targetH;

    if (mode === 'raw-720p') {
      if (typeof MediaRecorder === 'undefined' || !this.compCanvas.captureStream) {
        this.callbacks.onError('MediaRecorder raw capture is not supported in this browser.');
        return false;
      }

      this.chunks = [];
      const { mimeType, ext } = pickSupportedMimeType();
      this.ext = ext;

      try {
        const stream = this.compCanvas.captureStream(30);
        const options: MediaRecorderOptions = { videoBitsPerSecond: 6_500_000 };
        if (mimeType) options.mimeType = mimeType;

        this.recorder = new MediaRecorder(stream, options);
        this.recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) this.chunks.push(ev.data);
        };
        this.recorder.onstop = () => {
          const blob = new Blob(this.chunks, { type: mimeType || 'video/webm' });
          const fileName = `tephraph_${this.activePreset?.id ?? 'sim'}_720p_raw.${this.ext}`;
          this.triggerDownload(blob, fileName);
          this.chunks = [];
          this.callbacks.onFinished(fileName);
        };

        this.recorder.start(250);
        this.recordingStartPerfMs = performance.now();
        this.phase = 'recording';
        this.callbacks.onPhaseChange('recording', 'Recording Raw 720p WebM…');
        return true;
      } catch (err) {
        this.callbacks.onError(
          err instanceof Error ? err.message : 'Failed to start raw screen recorder.'
        );
        return false;
      }
    }

    // FFmpeg HQ MP4 mode (1080p or 4K)
    try {
      const startRes = await fetch('/api/ffmpeg/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fps: this.targetFps,
          crf: mode === 'ffmpeg-4k' ? 16 : 17,
        }),
      });
      if (!startRes.ok) {
        const text = await startRes.text();
        throw new Error(text || 'FFmpeg encoder endpoint unavailable (run via npm run dev/preview).');
      }
      const { sessionId } = (await startRes.json()) as { sessionId: string };
      this.ffmpegSessionId = sessionId;

      // Resize WebGL render buffer to exact native 1080p or 4K without shifting on-screen CSS layout
      const size = renderer.getSize(new THREE.Vector2());
      this.savedViewportW = size.x;
      this.savedViewportH = size.y;
      this.savedPixelRatio = renderer.getPixelRatio();
      this.savedCamAspect = camera.aspect;

      renderer.setPixelRatio(1);
      renderer.setSize(targetW, targetH, false);
      camera.aspect = targetW / targetH;
      camera.updateProjectionMatrix();
      onPixelRatioChange(targetW / 1280);
      this.resizedForFfmpeg = true;

      this.recordingStartPerfMs = performance.now();
      this.phase = 'recording';
      const label = mode === 'ffmpeg-4k' ? '4K UHD MP4' : '1080p HD MP4';
      this.callbacks.onPhaseChange('recording', `Recording FFmpeg ${label}…`);
      return true;
    } catch (err) {
      this.callbacks.onError(
        err instanceof Error
          ? err.message
          : 'Failed to initialize FFmpeg encoder. Switch to Raw 720p Capture.'
      );
      return false;
    }
  }

  public beginOutro(
    camera: THREE.PerspectiveCamera,
    controls: OrbitControls,
    terrain: VolcanicTerrain,
    depositGrid: Float32Array,
    preset: VolcanoPreset,
    params: SimulationParams,
    stats: SimulationStats,
    simTimeText: string,
    importedName: string | null
  ): void {
    if (this.phase !== 'recording') return;

    this.activePreset = preset;
    this.outroParams = { ...params };
    this.savedCamPos.copy(camera.position);
    this.savedTarget.copy(controls.target);
    this.savedAutoRotate = controls.autoRotate;

    const [ventX, ventZ] = terrain.getVentWorldXZ();
    this.topTarget.set(ventX, 0, ventZ);
    this.topCamPos.set(ventX, 220, ventZ + 1.5);

    controls.autoRotate = false;
    controls.enabled = false;

    this.snapshotCanvas = buildTopDownRasterMapCanvas(
      terrain,
      depositGrid,
      preset,
      params,
      stats,
      simTimeText,
      importedName
    );

    this.phase = 'outro-pan';
    this.phaseElapsedSec = 0;
    this.callbacks.onPhaseChange('outro-pan', 'Outro: Panning to top view…');
  }

  /**
   * Returns true if the recorder wants the caller to skip stepping simulation this frame
   * (used for gentle backpressure when encoding 4K frames to FFmpeg).
   */
  public isBackpressured(): boolean {
    return this.isFfmpegMode() && this.ffmpegPendingFrames >= 4;
  }

  public captureFrame(
    dtSec: number,
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    controls: OrbitControls,
    preset: VolcanoPreset,
    stats: SimulationStats,
    simTimeText: string,
    onPixelRatioChange: (dpr: number) => void
  ): void {
    if (this.phase === 'idle' || this.phase === 'encoding') return;

    // In FFmpeg mode, sample cleanly at 30fps (1/30s fixed interval) so 60Hz/144Hz monitors
    // produce true 1x smooth 30fps video!
    let effectiveDt = dtSec;
    if (this.isFfmpegMode()) {
      if (this.phase === 'recording') {
        this.ffmpegFrameAccumSec += dtSec;
        if (this.ffmpegFrameAccumSec < 1 / this.targetFps - 0.002) {
          return;
        }
        this.ffmpegFrameAccumSec = Math.min(
          this.ffmpegFrameAccumSec - 1 / this.targetFps,
          1 / this.targetFps
        );
      }
      // Fixed exact 1/30s cadence for butter-smooth deterministic outro animations
      effectiveDt = 1 / this.targetFps;
    }

    const w = this.compCanvas.width;
    const h = this.compCanvas.height;
    const ctx = this.compCtx;

    if (this.phase === 'recording') {
      this.phaseElapsedSec += effectiveDt;
      this.drawWebGLFit(ctx, renderer.domElement, w, h);
      this.drawScaledHud(ctx, w, h, preset, stats, simTimeText, 'SIMULATION');

      // Smooth opening fade-in from #324a87 (rgb(50, 74, 135))
      if (this.phaseElapsedSec < this.INTRO_FADE_SEC) {
        const alpha = 1 - easeInOutCubic(this.phaseElapsedSec / this.INTRO_FADE_SEC);
        ctx.fillStyle = `rgba(50, 74, 135, ${alpha.toFixed(4)})`;
        ctx.fillRect(0, 0, w, h);
      }

      this.enqueueFfmpegFrameIfNeeded();
      return;
    }

    this.phaseElapsedSec += effectiveDt;

    if (this.phase === 'outro-pan') {
      const t = Math.min(1, this.phaseElapsedSec / this.PAN_DURATION_SEC);
      const e = easeInOutCubic(t);
      camera.position.lerpVectors(this.savedCamPos, this.topCamPos, e);
      controls.target.lerpVectors(this.savedTarget, this.topTarget, e);
      camera.lookAt(controls.target);
      renderer.render(scene, camera);

      this.drawWebGLFit(ctx, renderer.domElement, w, h);
      this.drawScaledHud(ctx, w, h, preset, stats, simTimeText, 'TOP-DOWN DEPOSIT VIEW');
      this.enqueueFfmpegFrameIfNeeded();

      if (t >= 1) {
        this.phase = 'outro-snapshot';
        this.phaseElapsedSec = 0;
        this.callbacks.onPhaseChange('outro-snapshot', 'Outro: Showing deposit snapshot…');
      }
      return;
    }

    if (this.phase === 'outro-snapshot') {
      const t = Math.min(1, this.phaseElapsedSec / this.SNAPSHOT_DURATION_SEC);
      const fadeIn = easeInOutCubic(Math.min(1, t / 0.28));

      this.drawWebGLFit(ctx, renderer.domElement, w, h);
      if (this.snapshotCanvas) {
        ctx.save();
        ctx.globalAlpha = fadeIn;
        this.drawScaledSnapshotSlide(ctx, this.snapshotCanvas, w, h, preset, stats, simTimeText);
        ctx.restore();
      }
      this.enqueueFfmpegFrameIfNeeded();

      if (t >= 1) {
        this.phase = 'outro-brand';
        this.phaseElapsedSec = 0;
        this.callbacks.onPhaseChange('outro-brand', 'Outro: Rendering TephraPH WebGL clip…');
      }
      return;
    }

    if (this.phase === 'outro-brand') {
      const t = Math.min(1, this.phaseElapsedSec / this.BRAND_DURATION_SEC);
      const fadeFromSnap = easeInOutCubic(Math.min(1, t / 0.25));

      if (fadeFromSnap < 1 && this.snapshotCanvas) {
        this.drawScaledSnapshotSlide(ctx, this.snapshotCanvas, w, h, preset, stats, simTimeText);
      }

      ctx.save();
      ctx.globalAlpha = fadeFromSnap;
      this.drawScaledBrandOutroCard(ctx, w, h, preset, t);
      ctx.restore();
      this.enqueueFfmpegFrameIfNeeded();

      if (t >= 1) {
        void this.finalize(renderer, camera, controls, onPixelRatioChange);
      }
    }
  }

  private enqueueFfmpegFrameIfNeeded(): void {
    if (!this.isFfmpegMode() || !this.ffmpegSessionId) return;
    const sessionId = this.ffmpegSessionId;
    this.ffmpegFrameCount++;
    this.ffmpegPendingFrames++;

    // Snapshot frame immediately before next render overwrites compCanvas
    const quality = this.activeMode === 'ffmpeg-4k' ? 0.94 : 0.96;
    const blobPromise = canvasToJpegBlob(this.compCanvas, quality);

    this.ffmpegUploadChain = this.ffmpegUploadChain
      .then(async () => {
        const blob = await blobPromise;
        const res = await fetch(`/api/ffmpeg/frame?id=${encodeURIComponent(sessionId)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'image/jpeg' },
          body: blob,
        });
        if (!res.ok) {
          throw new Error(`FFmpeg frame upload failed (${res.status})`);
        }
      })
      .finally(() => {
        this.ffmpegPendingFrames = Math.max(0, this.ffmpegPendingFrames - 1);
      });
  }

  private async finalize(
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    controls: OrbitControls,
    onPixelRatioChange: (dpr: number) => void
  ): Promise<void> {
    // Restore user's camera, controls, and original WebGL viewport resolution
    camera.position.copy(this.savedCamPos);
    controls.target.copy(this.savedTarget);
    controls.autoRotate = this.savedAutoRotate;
    controls.enabled = true;

    if (this.resizedForFfmpeg) {
      renderer.setPixelRatio(this.savedPixelRatio);
      renderer.setSize(this.savedViewportW, this.savedViewportH, false);
      camera.aspect = this.savedCamAspect;
      camera.updateProjectionMatrix();
      onPixelRatioChange(this.savedPixelRatio);
      this.resizedForFfmpeg = false;
    }
    controls.update();
    this.snapshotCanvas = null;

    if (!this.isFfmpegMode()) {
      this.phase = 'idle';
      if (this.recorder && this.recorder.state !== 'inactive') {
        this.recorder.stop();
      }
      this.recorder = null;
      this.callbacks.onPhaseChange('idle', 'Raw video saved.');
      return;
    }

    // Finalize FFmpeg H.264 MP4 encoding
    const sessionId = this.ffmpegSessionId;
    this.ffmpegSessionId = null;
    this.phase = 'encoding';
    const resTag = this.activeMode === 'ffmpeg-4k' ? '4k' : '1080p';
    this.callbacks.onPhaseChange('encoding', `FFmpeg encoding ${resTag.toUpperCase()} MP4…`);

    try {
      await this.ffmpegUploadChain;
      if (!sessionId) throw new Error('Missing FFmpeg session ID.');

      const res = await fetch(`/api/ffmpeg/finish?id=${encodeURIComponent(sessionId)}`, {
        method: 'POST',
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || 'FFmpeg finalization failed.');
      }

      const mp4Blob = await res.blob();
      const fileName = `tephraph_${this.activePreset?.id ?? 'sim'}_${resTag}_hq.mp4`;
      this.triggerDownload(mp4Blob, fileName);
      this.phase = 'idle';
      this.callbacks.onPhaseChange('idle', `Saved ${fileName}`);
      this.callbacks.onFinished(fileName);
    } catch (err) {
      this.phase = 'idle';
      this.callbacks.onPhaseChange('idle', 'FFmpeg export failed.');
      this.callbacks.onError(
        err instanceof Error ? err.message : 'FFmpeg MP4 encoding failed.'
      );
    }
  }

  private triggerDownload(blob: Blob, fileName: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  }

  private drawWebGLFit(
    ctx: CanvasRenderingContext2D,
    src: HTMLCanvasElement,
    w: number,
    h: number
  ): void {
    ctx.fillStyle = '#070d19';
    ctx.fillRect(0, 0, w, h);

    const srcAspect = src.width / Math.max(1, src.height);
    const dstAspect = w / h;
    let drawW = w;
    let drawH = h;
    let ox = 0;
    let oy = 0;

    if (srcAspect > dstAspect) {
      drawH = w / srcAspect;
      oy = (h - drawH) / 2;
    } else {
      drawW = h * srcAspect;
      ox = (w - drawW) / 2;
    }
    ctx.drawImage(src, ox, oy, drawW, drawH);
  }

  private drawScaledHud(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    preset: VolcanoPreset,
    stats: SimulationStats,
    simTimeText: string,
    modeTag: string
  ): void {
    ctx.save();
    ctx.scale(w / 1280, h / 720);
    this.drawBroadcastHud(ctx, 1280, 720, preset, stats, simTimeText, modeTag);
    ctx.restore();
  }

  private drawScaledSnapshotSlide(
    ctx: CanvasRenderingContext2D,
    snap: HTMLCanvasElement,
    w: number,
    h: number,
    preset: VolcanoPreset,
    stats: SimulationStats,
    simTimeText: string
  ): void {
    ctx.save();
    ctx.scale(w / 1280, h / 720);
    this.drawSnapshotSlide(ctx, snap, 1280, 720, preset, stats, simTimeText);
    ctx.restore();
  }

  private drawScaledBrandOutroCard(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    preset: VolcanoPreset,
    t: number
  ): void {
    ctx.save();
    ctx.scale(w / 1280, h / 720);
    this.drawBrandOutroCard(ctx, 1280, 720, preset, t);
    ctx.restore();
  }

  private drawBroadcastHud(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    preset: VolcanoPreset,
    stats: SimulationStats,
    simTimeText: string,
    modeTag: string
  ): void {
    ctx.fillStyle = 'rgba(7, 13, 25, 0.78)';
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(22, 20, 355, 58, 10);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#f97316';
    ctx.beginPath();
    ctx.arc(40, 41, 5, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = '700 17px Inter, Segoe UI, system-ui, sans-serif';
    ctx.fillStyle = '#f8fafc';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('TephraPH ', 53, 40);
    const w1 = ctx.measureText('TephraPH ').width;
    ctx.fillStyle = '#f97316';
    ctx.fillText('WebGL', 53 + w1, 40);

    ctx.font = '500 12px Inter, Segoe UI, system-ui, sans-serif';
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(`${preset.name} · ${preset.province}`, 53, 61);

    ctx.fillStyle = 'rgba(7, 13, 25, 0.78)';
    ctx.beginPath();
    ctx.roundRect(w - 374, 20, 352, 58, 10);
    ctx.fill();
    ctx.stroke();

    ctx.font = '700 11px Inter, Segoe UI, system-ui, sans-serif';
    ctx.fillStyle = '#38bdf8';
    ctx.textAlign = 'left';
    ctx.fillText(modeTag, w - 356, 37);

    ctx.font = '600 15px Inter, Segoe UI, system-ui, sans-serif';
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(
      `T+${simTimeText}   ·   Max ${stats.maxThicknessCm.toFixed(1)} cm   ·   Top ${stats.solvedTopKmASL.toFixed(1)} km`,
      w - 356,
      59
    );

    const legW = 240;
    const legX = w - legW - 24;
    const legY = h - 42;
    ctx.fillStyle = 'rgba(7, 13, 25, 0.78)';
    ctx.beginPath();
    ctx.roundRect(legX - 12, legY - 24, legW + 24, 48, 8);
    ctx.fill();

    ctx.font = '600 10px Inter, Segoe UI, system-ui, sans-serif';
    ctx.fillStyle = '#cbd5e1';
    ctx.textAlign = 'left';
    ctx.fillText('Tephra Deposit Load (kg/m²)', legX, legY - 11);

    const grad = ctx.createLinearGradient(legX, 0, legX + legW, 0);
    grad.addColorStop(0, '#38bdf8');
    grad.addColorStop(0.28, '#22d3ee');
    grad.addColorStop(0.54, '#facc15');
    grad.addColorStop(0.8, '#f97316');
    grad.addColorStop(1, '#ef4444');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(legX, legY - 2, legW, 7, 4);
    ctx.fill();

    ctx.fillStyle = '#94a3b8';
    ctx.font = '500 9px Inter, Segoe UI, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('0.1', legX, legY + 14);
    ctx.textAlign = 'center';
    ctx.fillText('10', legX + legW * 0.35, legY + 14);
    ctx.fillText('100', legX + legW * 0.7, legY + 14);
    ctx.textAlign = 'right';
    ctx.fillText('500+', legX + legW, legY + 14);
  }

  private drawSnapshotSlide(
    ctx: CanvasRenderingContext2D,
    snap: HTMLCanvasElement,
    w: number,
    h: number,
    preset: VolcanoPreset,
    stats: SimulationStats,
    simTimeText: string
  ): void {
    const bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, '#050914');
    bg.addColorStop(1, '#0b1326');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    const pad = 28;
    const mapBoxH = h - pad * 2;
    const mapBoxW = Math.round((snap.width / snap.height) * mapBoxH);
    const mapX = 48;
    const mapY = pad;

    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = 24;
    ctx.drawImage(snap, mapX, mapY, mapBoxW, mapBoxH);
    ctx.restore();

    ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
    ctx.lineWidth = 2;
    ctx.strokeRect(mapX, mapY, mapBoxW, mapBoxH);

    const infoX = mapX + mapBoxW + 46;
    const infoW = w - infoX - 42;

    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#38bdf8';
    ctx.font = '700 13px Inter, Segoe UI, system-ui, sans-serif';
    ctx.fillText('FINAL DEPOSIT SNAPSHOT', infoX, 82);

    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 34px Inter, Segoe UI, system-ui, sans-serif';
    ctx.fillText(preset.name, infoX, 110);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '500 15px Inter, Segoe UI, system-ui, sans-serif';
    ctx.fillText(`${preset.province}`, infoX, 156);
    ctx.fillText(`${preset.coordinates} · ${preset.elevationM.toLocaleString()} m`, infoX, 180);

    const p = this.outroParams ?? preset.params;
    const shearSign = p.windShearDeg > 0 ? '+' : '';
    const metrics: Array<[string, string]> = [
      [
        'Column Height / LNB',
        stats.isCollapsing
          ? `PDC Collapse (${stats.solvedTopKmASL.toFixed(1)} km)`
          : `${stats.solvedTopKmASL.toFixed(1)} km / ${stats.solvedLnbKmASL.toFixed(1)} km ASL`,
      ],
      [
        'Wind Speed & Direction',
        `${Math.round(p.windSpeedMs)} m/s · ${Math.round(p.windDirectionDeg)}° ${compassLabel(p.windDirectionDeg)} (Shear ${shearSign}${Math.round(p.windShearDeg)}°)`,
      ],
      ['Peak Tephra Load', `${(stats.maxThicknessCm * 10).toFixed(1)} kg/m²`],
      ['Peak Ash Thickness', `${stats.maxThicknessCm.toFixed(1)} cm`],
      ['Simulation End Time', `T+${simTimeText}`],
      ['Total Mass Erupted', `${(stats.eruptedMassKg / 1e9).toFixed(2)} Mt`],
    ];

    let cardY = 236;
    for (const [k, v] of metrics) {
      ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(infoX, cardY, infoW, 56, 10);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 11px Inter, Segoe UI, system-ui, sans-serif';
      ctx.fillText(k.toUpperCase(), infoX + 16, cardY + 11);

      ctx.fillStyle = '#f8fafc';
      ctx.font = '700 16px Inter, Segoe UI, system-ui, sans-serif';
      ctx.fillText(v, infoX + 16, cardY + 29);
      cardY += 68;
    }
  }

  private drawBrandOutroCard(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    preset: VolcanoPreset,
    t: number
  ): void {
    ctx.fillStyle = '#050811';
    ctx.fillRect(0, 0, w, h);

    const glowRadius = 260 + 80 * Math.sin(t * Math.PI);
    const rad = ctx.createRadialGradient(w / 2, h / 2 - 20, 10, w / 2, h / 2 - 20, glowRadius);
    rad.addColorStop(0, 'rgba(249, 115, 22, 0.24)');
    rad.addColorStop(0.5, 'rgba(56, 189, 248, 0.08)');
    rad.addColorStop(1, 'rgba(5, 8, 17, 0)');
    ctx.fillStyle = rad;
    ctx.fillRect(0, 0, w, h);

    const scale = 0.94 + 0.06 * easeInOutCubic(Math.min(1, t / 0.55));
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.scale(scale, scale);

    ctx.fillStyle = '#f97316';
    ctx.beginPath();
    ctx.roundRect(-36, -92, 72, 4, 2);
    ctx.fill();

    ctx.font = '800 68px Inter, Segoe UI, system-ui, sans-serif';
    const partA = 'TephraPH ';
    const partB = 'WebGL';
    const wA = ctx.measureText(partA).width;
    const wB = ctx.measureText(partB).width;
    const totalW = wA + wB;

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(partA, -totalW / 2, -28);
    ctx.fillStyle = '#f97316';
    ctx.fillText(partB, -totalW / 2 + wA, -28);

    ctx.textAlign = 'center';
    ctx.fillStyle = '#cbd5e1';
    ctx.font = '500 21px Inter, Segoe UI, system-ui, sans-serif';
    ctx.fillText('4D Philippine Volcanic Plume & Tephra Fallout Model', 0, 34);

    ctx.fillStyle = '#64748b';
    ctx.font = '500 14px Inter, Segoe UI, system-ui, sans-serif';
    ctx.fillText(
      `${preset.name} · ${preset.province} · Full-Range GEBCO DEM · WRF-ARW 3D Wind · MTT/Woods Physics`,
      0,
      78
    );

    ctx.restore();

    // Smooth fade-out to #324a87 during final 20% of the outro clip
    if (t > 0.8) {
      const fadeOut = easeInOutCubic((t - 0.8) / 0.2);
      ctx.fillStyle = `rgba(50, 74, 135, ${Math.min(1, fadeOut).toFixed(4)})`;
      ctx.fillRect(0, 0, w, h);
    }
  }
}
