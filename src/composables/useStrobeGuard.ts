import { type ShallowRef } from 'vue'
import * as THREE from 'three'

interface StrobeGuardState {
  exposure: number
  flashRate: number
  isAttenuating: boolean
  avgDelta: number
  hueCyclingHz: number // max per-cell hue cycling rate detected (cycles/sec)
  hueCyclingMultiplier: number // multiplier to apply to wave hue drift (1.0 = no correction)
  feedbackHueCyclingMultiplier: number // multiplier to apply to feedback hue rotation (capped at 1 Hz)
  feedbackOpacityMultiplier: number // multiplier to apply to feedback opacity (flushes accumulated cycling)
}

export function useStrobeGuard(
  canvasEl:
    | ShallowRef<HTMLCanvasElement | null>
    | { value: HTMLCanvasElement | null },
  renderer: ShallowRef<THREE.WebGLRenderer | null>,
) {
  const GRID_SIZE = 7
  const NUM_CELLS = GRID_SIZE * GRID_SIZE // 49
  const FLASH_THRESHOLD = 0.08 // min avg luminance delta to count as flash
  const MAX_FLASHES_PER_SEC = 3 // WCAG 2.3.1 limit
  const ATTENUATION_RATE = 0.15 // how fast to dim per frame (lerp factor)
  const RECOVERY_RATE = 0.005 // how fast to restore per frame (lerp factor)
  const MIN_EXPOSURE = 0.05 // floor — never fully black

  // Hue cycling thresholds (cycles per second)
  const HUE_DANGER_HZ = 1 // ≥3 Hz cycling triggers correction (WCAG general threshold)
  const HUE_TARGET_HZ = 1.5 // target rate for wave hue drift after correction
  const HUE_FB_TARGET_HZ = 1.0 // tighter target for feedback hue rotation
  const HUE_ATTENUATION_RATE = 0.12 // how fast to apply correction (lerp factor)
  const HUE_RECOVERY_RATE = 0.0005 // how fast multipliers recover per frame
  // Short smoothing window for hue velocity (frames)
  const HUE_SMOOTH_FRAMES = 8

  // Internal state (plain vars for perf — called 60fps)
  let enabled = true
  let sampleCanvas: OffscreenCanvas | null = null
  let sampleCtx: OffscreenCanvasRenderingContext2D | null = null
  let prevLuminance: Float32Array | null = null
  let flashTimestamps: number[] = []
  let currentExposure = 1.0
  let currentLuminance: Float32Array | null = null
  let lastAvgDelta = 0
  let exposureOverride: number | null = null

  // Per-cell hue state — 49 cells, track consecutive-frame delta and EMA velocity
  const prevCellHue = new Float32Array(NUM_CELLS).fill(-1) // -1 = no data yet
  const cellHueVelocityEma = new Float32Array(NUM_CELLS) // exponential moving average
  // Short ring buffer for smoothing the detected peak Hz value
  const peakHzHistory = new Float32Array(HUE_SMOOTH_FRAMES)
  let peakHzHistoryIdx = 0
  let currentHueCyclingHz = 0
  let currentHueCyclingMultiplier = 1.0
  let currentFeedbackHueCyclingMultiplier = 1.0
  let currentFeedbackOpacityMultiplier = 1.0

  function setEnabled(value: boolean) {
    enabled = value
    if (!value) {
      currentExposure = 1.0
      flashTimestamps = []
      lastAvgDelta = 0
      prevCellHue.fill(-1)
      cellHueVelocityEma.fill(0)
      peakHzHistory.fill(0)
      currentHueCyclingHz = 0
      currentHueCyclingMultiplier = 1.0
      currentFeedbackHueCyclingMultiplier = 1.0
      currentFeedbackOpacityMultiplier = 1.0
    }
  }

  function setExposureOverride(value: number | null) {
    exposureOverride = value
  }

  function ensureCanvas() {
    if (!sampleCanvas) {
      sampleCanvas = new OffscreenCanvas(GRID_SIZE, GRID_SIZE)
      sampleCtx = sampleCanvas.getContext('2d')!
    }
  }

  /** Compute hue (0–1) for a single cell pixel. Returns -1 for near-achromatic. */
  function cellHue(pixels: Uint8ClampedArray, cellIdx: number): number {
    const off = cellIdx * 4
    const r = pixels[off] / 255
    const g = pixels[off + 1] / 255
    const b = pixels[off + 2] / 255
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    const delta = max - min
    if (delta < 0.08) return -1 // achromatic — skip
    let h: number
    if (max === r) h = ((g - b) / delta) % 6
    else if (max === g) h = (b - r) / delta + 2
    else h = (r - g) / delta + 4
    return (((h / 6) % 1) + 1) % 1
  }

  /** Call once per frame, after composer.render() */
  function analyzeFrame(): StrobeGuardState {
    const canvas = canvasEl.value
    const r = renderer.value
    const noData: StrobeGuardState = {
      exposure: 1,
      flashRate: 0,
      isAttenuating: false,
      avgDelta: 0,
      hueCyclingHz: 0,
      hueCyclingMultiplier: 1,
      feedbackHueCyclingMultiplier: 1,
      feedbackOpacityMultiplier: 1,
    }
    if (!canvas || !r) return noData

    ensureCanvas()

    // Downsample full canvas → 7×7
    sampleCtx!.drawImage(canvas, 0, 0, GRID_SIZE, GRID_SIZE)
    const imageData = sampleCtx!.getImageData(0, 0, GRID_SIZE, GRID_SIZE)
    const pixels = imageData.data

    // ── Luminance pass ─────────────────────────────────────────────────────
    const luminance = new Float32Array(NUM_CELLS)
    for (let i = 0; i < NUM_CELLS; i++) {
      const off = i * 4
      luminance[i] =
        0.2126 * (pixels[off] / 255) +
        0.7152 * (pixels[off + 1] / 255) +
        0.0722 * (pixels[off + 2] / 255)
    }
    currentLuminance = luminance

    if (!enabled) {
      prevLuminance = luminance
      return {
        exposure: 1,
        flashRate: 0,
        isAttenuating: false,
        avgDelta: 0,
        hueCyclingHz: 0,
        hueCyclingMultiplier: 1,
        feedbackHueCyclingMultiplier: 1,
        feedbackOpacityMultiplier: 1,
      }
    }

    // ── Per-cell hue cycling detection ────────────────────────────────────
    // Measure hue velocity per cell using shortest-arc delta from previous frame.
    // Take the maximum across all cells — a small region cycling fast is still dangerous.
    let peakHueDelta = 0
    const EMA_ALPHA = 0.4 // smoothing factor for per-cell velocity
    for (let i = 0; i < NUM_CELLS; i++) {
      const h = cellHue(pixels, i)
      if (h < 0 || prevCellHue[i] < 0) {
        prevCellHue[i] = h
        continue
      }
      let d = h - prevCellHue[i]
      if (d > 0.5) d -= 1 // shortest arc on hue circle
      if (d < -0.5) d += 1
      const absD = Math.abs(d)
      // EMA of absolute velocity per cell
      cellHueVelocityEma[i] =
        cellHueVelocityEma[i] * (1 - EMA_ALPHA) + absD * EMA_ALPHA
      if (cellHueVelocityEma[i] > peakHueDelta)
        peakHueDelta = cellHueVelocityEma[i]
      prevCellHue[i] = h
    }

    // Convert delta/frame → cycles/sec (assume ~60 fps)
    const instantHz = peakHueDelta * 60
    peakHzHistory[peakHzHistoryIdx] = instantHz
    peakHzHistoryIdx = (peakHzHistoryIdx + 1) % HUE_SMOOTH_FRAMES

    // Smooth peak Hz over the short window
    let smoothedHz = 0
    for (let i = 0; i < HUE_SMOOTH_FRAMES; i++) smoothedHz += peakHzHistory[i]
    smoothedHz /= HUE_SMOOTH_FRAMES
    currentHueCyclingHz = smoothedHz

    // Apply correction when in danger zone
    if (smoothedHz >= HUE_DANGER_HZ) {
      // Wave hue drift: lerp toward proportional target (1.5 Hz)
      const waveTarget = Math.max(0.05, HUE_TARGET_HZ / smoothedHz)
      currentHueCyclingMultiplier =
        currentHueCyclingMultiplier +
        (waveTarget - currentHueCyclingMultiplier) * HUE_ATTENUATION_RATE
      // Feedback hue: snap to zero immediately — proportional reduction can't outrun
      // the accumulated cycling already in the feedback buffer (with 0.95 opacity the
      // buffer decays over ~100 frames; only zeroing new contributions stops it faster)
      currentFeedbackHueCyclingMultiplier = 0
    } else {
      currentHueCyclingMultiplier = Math.min(
        1.0,
        currentHueCyclingMultiplier + HUE_RECOVERY_RATE,
      )
      currentFeedbackHueCyclingMultiplier = Math.min(
        1.0,
        currentFeedbackHueCyclingMultiplier + HUE_RECOVERY_RATE,
      )
      currentFeedbackOpacityMultiplier = Math.min(
        1.0,
        currentFeedbackOpacityMultiplier + HUE_RECOVERY_RATE,
      )
    }

    // ── Luminance flash detection ──────────────────────────────────────────
    if (prevLuminance) {
      let totalDelta = 0
      for (let i = 0; i < NUM_CELLS; i++) {
        totalDelta += Math.abs(luminance[i] - prevLuminance[i])
      }
      const avgDelta = totalDelta / NUM_CELLS
      lastAvgDelta = avgDelta

      const now = performance.now()
      if (avgDelta > FLASH_THRESHOLD) flashTimestamps.push(now)
      flashTimestamps = flashTimestamps.filter(t => now - t < 1000)
      const flashRate = flashTimestamps.length

      if (flashRate > MAX_FLASHES_PER_SEC) {
        currentExposure =
          currentExposure + (MIN_EXPOSURE - currentExposure) * ATTENUATION_RATE
      } else {
        currentExposure =
          currentExposure + (1.0 - currentExposure) * RECOVERY_RATE
      }

      const effectiveExposure =
        exposureOverride !== null ? exposureOverride : currentExposure
      prevLuminance = luminance

      return {
        exposure: effectiveExposure,
        flashRate,
        isAttenuating: flashRate > MAX_FLASHES_PER_SEC,
        avgDelta,
        hueCyclingHz: currentHueCyclingHz,
        hueCyclingMultiplier: currentHueCyclingMultiplier,
        feedbackHueCyclingMultiplier: currentFeedbackHueCyclingMultiplier,
        feedbackOpacityMultiplier: currentFeedbackOpacityMultiplier,
      }
    }

    prevLuminance = luminance
    return {
      exposure: currentExposure,
      flashRate: 0,
      isAttenuating: false,
      avgDelta: 0,
      hueCyclingHz: currentHueCyclingHz,
      hueCyclingMultiplier: currentHueCyclingMultiplier,
      feedbackHueCyclingMultiplier: currentFeedbackHueCyclingMultiplier,
      feedbackOpacityMultiplier: currentFeedbackOpacityMultiplier,
    }
  }

  function getGridData(): { luminance: Float32Array | null; gridSize: number } {
    return { luminance: currentLuminance, gridSize: GRID_SIZE }
  }

  function dispose() {
    sampleCanvas = null
    sampleCtx = null
    prevLuminance = null
    currentLuminance = null
    lastAvgDelta = 0
    flashTimestamps = []
    currentExposure = 1.0
    exposureOverride = null
    prevCellHue.fill(-1)
    cellHueVelocityEma.fill(0)
    peakHzHistory.fill(0)
    currentHueCyclingHz = 0
    currentHueCyclingMultiplier = 1.0
    currentFeedbackHueCyclingMultiplier = 1.0
    currentFeedbackOpacityMultiplier = 1.0
  }

  return { analyzeFrame, getGridData, dispose, setEnabled, setExposureOverride }
}
