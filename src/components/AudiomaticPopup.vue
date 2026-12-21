<script setup lang="ts">
import { ref, computed, watch, onUnmounted, nextTick } from 'vue'
import type { AudiomaticBinding, AudiomaticScaleBinding, AudiomaticControlBinding, AudiomaticShapeKeyBinding, AudiomaticBooleanBinding } from '../composables/useAudiomatic'
import { midiBindings, midiLearningKey, midiAvailable, initMIDI, startMIDILearn, clearMIDIBinding } from '../composables/useAudiomatic'

type AnyBinding = AudiomaticBinding | AudiomaticScaleBinding | AudiomaticControlBinding | AudiomaticShapeKeyBinding | AudiomaticBooleanBinding

const visible = ref(false)
const panelX = ref(0)
const panelY = ref(0)
const panelW = ref(240)
const title = ref('')
const currentBinding = ref<AnyBinding | null>(null)
const currentGainMax = ref(5)
const currentGainMin = ref(0)
const currentGainStep = ref(0.01)
const currentAnalyser = ref<AnalyserNode | null>(null)
const bandUnit = ref<'band' | 'freq' | 'note'>('band')
const controlKey = ref<string | null>(null)

// ── MIDI computed ─────────────────────────────────────────────────────────────
const currentMIDIBinding = computed(() =>
  controlKey.value ? midiBindings[controlKey.value] : null
)
const isLearning = computed(() =>
  controlKey.value !== null && midiLearningKey.value === controlKey.value
)

// ── Binding type guards ───────────────────────────────────────────────────────

const isScaleBinding = computed(() =>
  currentBinding.value !== null && 'min' in currentBinding.value,
)
const isControlBoundsBinding = computed(() =>
  currentBinding.value !== null &&
  'min' in currentBinding.value &&
  'cumulative' in currentBinding.value,
)
const isControlBinding = computed(() =>
  currentBinding.value !== null && 'cumulative' in currentBinding.value,
)
const isShapeKeyBinding = computed(() =>
  currentBinding.value !== null && 'direct' in currentBinding.value,
)
const isLogGain = computed(() =>
  isControlBinding.value && (currentBinding.value as AudiomaticControlBinding).logarithmic === true,
)
// Boolean bindings have no bandB
const isBooleanBinding = computed(() =>
  currentBinding.value !== null && !('bandB' in currentBinding.value),
)
// Control bindings on naturally-0-1 parameters can use direct single-bin mapping
const isSingleBinCapable = computed(() =>
  isControlBinding.value && !!(currentBinding.value as AudiomaticControlBinding).normalized,
)
const isSingleBinActive = computed(() =>
  isSingleBinCapable.value && !!(currentBinding.value as AudiomaticControlBinding).singleBin,
)
// Fixed bounds for polarity-bounce min/max sliders — must not depend on mutable binding.min/max
const boundsSliderMin = computed(() => {
  if (!isControlBoundsBinding.value) return 0.01
  const b = currentBinding.value as AudiomaticControlBinding
  return b.normalized ? 0 : -(b.gainMax * 2)
})
const boundsSliderMax = computed(() => {
  if (!isControlBoundsBinding.value) return 10
  const b = currentBinding.value as AudiomaticControlBinding
  return b.normalized ? b.gainMax : b.gainMax * 2
})
const boundsSliderStep = computed(() => {
  if (!isControlBoundsBinding.value) return 0.01
  return Math.max(0.01, (currentBinding.value as AudiomaticControlBinding).gainMax / 100)
})

// ── Band unit formatting ──────────────────────────────────────────────────────

const formatBandVal = (bin: number): string => {
  const analyser = currentAnalyser.value
  const fftSize = analyser?.fftSize ?? 2048
  const sr = analyser?.context.sampleRate ?? 44100
  if (bandUnit.value === 'freq') {
    const hz = Math.round(bin * sr / fftSize)
    return hz >= 1000 ? (hz / 1000).toFixed(1) + 'k' : String(hz)
  }
  if (bandUnit.value === 'note') {
    const hz = bin * sr / fftSize
    if (hz < 20) return '--'
    const noteNum = Math.round(12 * Math.log2(hz / 440) + 69)
    const names = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B']
    const oct = Math.floor(noteNum / 12) - 1
    return names[((noteNum % 12) + 12) % 12] + oct
  }
  return String(bin)
}

const bandLabel = computed(() =>
  bandUnit.value === 'freq' ? 'Hz' : bandUnit.value === 'note' ? 'note' : 'bin',
)

// ── Spectrum canvas ───────────────────────────────────────────────────────────

const spectrumCanvas = ref<HTMLCanvasElement | null>(null)
let spectrumRafId: number | null = null
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let freqBuf: any = null

const drawSpectrumFrame = () => {
  const canvas = spectrumCanvas.value
  const analyser = currentAnalyser.value
  const binding = currentBinding.value
  if (!canvas || !analyser || !binding) return

  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const binCount = analyser.frequencyBinCount
  if (!freqBuf || freqBuf.length !== binCount) freqBuf = new Uint8Array(binCount)
  analyser.getByteFrequencyData(freqBuf)

  const W = canvas.width, H = canvas.height
  ctx.clearRect(0, 0, W, H)

  const barW = W / binCount
  for (let i = 0; i < binCount; i++) {
    const energy = freqBuf[i] / 255
    const h = energy * H
    ctx.fillStyle = `rgba(64,160,220,${0.35 + energy * 0.65})`
    ctx.fillRect(i * barW, H - h, barW + 0.5, h)
  }

  // Band A marker (orange)
  const xA = (binding.bandA / 1023) * W
  ctx.strokeStyle = '#ff8c00'
  ctx.lineWidth = 1.5
  ctx.beginPath(); ctx.moveTo(xA, 0); ctx.lineTo(xA, H); ctx.stroke()

  // Band B marker (cyan) — omitted for boolean bindings (single-band)
  if ('bandB' in binding) {
    const xB = ((binding as { bandB: number }).bandB / 1023) * W
    ctx.strokeStyle = '#00cfff'
    ctx.lineWidth = 1.5
    ctx.beginPath(); ctx.moveTo(xB, 0); ctx.lineTo(xB, H); ctx.stroke()
  }
}

const startSpectrum = () => {
  if (spectrumRafId !== null) return
  const loop = () => {
    if (!visible.value) { spectrumRafId = null; return }
    drawSpectrumFrame()
    spectrumRafId = requestAnimationFrame(loop)
  }
  spectrumRafId = requestAnimationFrame(loop)
}

const stopSpectrum = () => {
  if (spectrumRafId !== null) { cancelAnimationFrame(spectrumRafId); spectrumRafId = null }
  freqBuf = null
}

// Resize canvas pixel width when panel width changes
watch(panelW, () => {
  nextTick(() => {
    if (spectrumCanvas.value) {
      spectrumCanvas.value.width = spectrumCanvas.value.offsetWidth || panelW.value - 24
    }
  })
})

// ── Open / close ─────────────────────────────────────────────────────────────

const open = (
  label: string,
  binding: AnyBinding,
  anchorEl: HTMLElement,
  gainMax?: number,
  analyser?: AnalyserNode | null,
  key?: string,
) => {
  title.value = label
  currentBinding.value = binding
  controlKey.value = key ?? null
  bandInterval = 'bandB' in binding ? (binding as { bandB: number }).bandB - binding.bandA : 0
  currentAnalyser.value = analyser ?? null

  if ('gainMax' in binding) {
    const cb = binding as AudiomaticControlBinding
    currentGainMax.value = cb.gainMax
    currentGainMin.value = cb.gainMin ?? 0
    currentGainStep.value = cb.logarithmic ? 0.01 : cb.gainMax / 100
  } else if ('min' in binding) {
    currentGainMax.value = gainMax ?? 0.1
    currentGainStep.value = 0.001
  } else {
    currentGainMax.value = gainMax ?? 5
    currentGainStep.value = 0.01
  }

  const rect = anchorEl.getBoundingClientRect()
  const spaceRight = window.innerWidth - rect.right
  panelX.value = spaceRight >= panelW.value + 8
    ? rect.right + 8
    : Math.max(4, rect.left - panelW.value - 8)
  panelY.value = Math.max(4, Math.min(window.innerHeight - 360, rect.top + window.scrollY))

  visible.value = true
  nextTick(() => {
    if (spectrumCanvas.value) {
      spectrumCanvas.value.width = spectrumCanvas.value.offsetWidth || panelW.value - 24
    }
    startSpectrum()
  })
}

const close = () => {
  visible.value = false
  stopSpectrum()
}

// ── Slider handlers ───────────────────────────────────────────────────────────

let bandInterval = 0

function onBandAInput(e: Event) {
  if (!currentBinding.value) return
  const newA = Number((e.target as HTMLInputElement).value)
  currentBinding.value.bandA = newA
  if ('bandB' in currentBinding.value && !isSingleBinActive.value) {
    (currentBinding.value as { bandB: number }).bandB = Math.max(0, Math.min(1023, newA + bandInterval))
  }
}

function onBandBInput(e: Event) {
  if (!currentBinding.value || !('bandB' in currentBinding.value)) return
  const b = currentBinding.value as { bandA: number; bandB: number }
  const newB = Number((e.target as HTMLInputElement).value)
  b.bandB = newB
  bandInterval = newB - b.bandA
}

function onGainInput(e: Event) {
  if (!currentBinding.value) return
  const pos = Number((e.target as HTMLInputElement).value)
  currentBinding.value.gain = isLogGain.value
    ? currentGainMin.value * Math.pow(currentGainMax.value / currentGainMin.value, pos)
    : pos
}

function onMinInput(e: Event) {
  if (!currentBinding.value || !isScaleBinding.value) return
  ;(currentBinding.value as AudiomaticScaleBinding).min = Number((e.target as HTMLInputElement).value)
}

function onMaxInput(e: Event) {
  if (!currentBinding.value || !isScaleBinding.value) return
  ;(currentBinding.value as AudiomaticScaleBinding).max = Number((e.target as HTMLInputElement).value)
}

// ── Resize handle (left edge) ─────────────────────────────────────────────────

let resizeDragging = false
let resizeRightEdge = 0

function onResizeDown(e: PointerEvent) {
  resizeDragging = true
  resizeRightEdge = panelX.value + panelW.value
  ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
  e.preventDefault()
}
function onResizeMove(e: PointerEvent) {
  if (!resizeDragging) return
  const newW = Math.max(200, resizeRightEdge - e.clientX)
  panelW.value = newW
  panelX.value = resizeRightEdge - newW
}
function onResizeUp() { resizeDragging = false }

// ── Draggable header ──────────────────────────────────────────────────────────

let dragOffsetX = 0, dragOffsetY = 0, headerDragging = false

function onHeaderDown(e: PointerEvent) {
  if ((e.target as Element).closest('.am-close')) return
  headerDragging = true
  dragOffsetX = e.clientX - panelX.value
  dragOffsetY = e.clientY - panelY.value
  ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
  e.preventDefault()
}
function onHeaderMove(e: PointerEvent) {
  if (!headerDragging) return
  panelX.value = e.clientX - dragOffsetX
  panelY.value = e.clientY - dragOffsetY
}
function onHeaderUp() { headerDragging = false }

// ── Outside-click to close ────────────────────────────────────────────────────

const panelEl = ref<HTMLElement | null>(null)

function onDocMouseDown(e: MouseEvent) {
  if (panelEl.value && !panelEl.value.contains(e.target as Node)) close()
}

watch(visible, (v) => {
  if (v) document.addEventListener('mousedown', onDocMouseDown, true)
  else   document.removeEventListener('mousedown', onDocMouseDown, true)
})

onUnmounted(() => {
  document.removeEventListener('mousedown', onDocMouseDown, true)
  stopSpectrum()
})

defineExpose({ open, close, visible })
</script>

<template>
  <Teleport to="body">
    <div
      v-if="visible && currentBinding"
      ref="panelEl"
      class="am-panel"
      :style="{ left: panelX + 'px', top: panelY + 'px', width: panelW + 'px' }"
    >
      <!-- Resize handle on left edge -->
      <div
        class="am-resize"
        @pointerdown="onResizeDown"
        @pointermove="onResizeMove"
        @pointerup="onResizeUp"
      />

      <!-- Header -->
      <div
        class="am-header"
        @pointerdown="onHeaderDown"
        @pointermove="onHeaderMove"
        @pointerup="onHeaderUp"
      >
        <span class="am-title">⋮ {{ title }}</span>
        <button class="am-close" @click="close">×</button>
      </div>

      <!-- Unit toggle -->
      <div class="am-unit-row">
        <button :class="['am-unit-btn', bandUnit === 'band' && 'active']" @click="bandUnit = 'band'">BAND</button>
        <button :class="['am-unit-btn', bandUnit === 'freq' && 'active']" @click="bandUnit = 'freq'">FREQ</button>
        <button :class="['am-unit-btn', bandUnit === 'note' && 'active']" @click="bandUnit = 'note'">NOTE</button>
      </div>

      <!-- Spectrum canvas -->
      <div class="am-spectrum-wrap">
        <canvas ref="spectrumCanvas" class="am-spectrum" height="48" />
      </div>

      <!-- Enabled -->
      <div class="am-row">
        <label class="am-check-label">
          <input type="checkbox" v-model="currentBinding.enabled" />
          <span>enabled</span>
        </label>
      </div>

      <!-- Band A -->
      <div class="am-row">
        <span class="am-label">{{ bandLabel }} A</span>
        <input
          type="range" class="am-slider"
          min="0" max="1023" step="1"
          :value="currentBinding.bandA"
          @input="onBandAInput"
        />
        <span class="am-val">{{ formatBandVal(currentBinding.bandA) }}</span>
      </div>

      <!-- Band B (hidden for boolean bindings and when single-bin mode is active) -->
      <div class="am-row" v-if="!isBooleanBinding && !isSingleBinActive">
        <span class="am-label">{{ bandLabel }} B</span>
        <input
          type="range" class="am-slider"
          min="0" max="1023" step="1"
          :value="(currentBinding as any).bandB"
          @input="onBandBInput"
        />
        <span class="am-val">{{ formatBandVal((currentBinding as any).bandB) }}</span>
      </div>

      <!-- Gain (hidden when single-bin mode is active) -->
      <div class="am-row" v-if="!isSingleBinActive">
        <span class="am-label">gain</span>
        <input
          v-if="isLogGain"
          type="range" class="am-slider"
          min="0" max="1" step="0.005"
          :value="Math.log(Math.max(1e-10, currentBinding.gain) / currentGainMin) / Math.log(currentGainMax / currentGainMin)"
          @input="onGainInput"
        />
        <input
          v-else
          type="range" class="am-slider"
          min="0" :max="currentGainMax" :step="currentGainStep"
          :value="currentBinding.gain"
          @input="onGainInput"
        />
        <span class="am-val">{{ isLogGain ? currentBinding.gain.toFixed(3) : currentBinding.gain.toFixed(currentGainStep < 0.01 ? 3 : 1) }}</span>
      </div>

      <!-- Cumulative (control bindings only, hidden in single-bin mode) -->
      <div class="am-row" v-if="isControlBinding && !isSingleBinActive">
        <label class="am-check-label">
          <input type="checkbox" v-model="(currentBinding as any).cumulative" />
          <span>cumulative</span>
        </label>
      </div>

      <!-- Direct bin (normalized 0-1 controls only) -->
      <div class="am-row" v-if="isSingleBinCapable">
        <label class="am-check-label">
          <input type="checkbox" v-model="(currentBinding as any).singleBin" />
          <span>direct bin <span class="am-hint">(single freq → 0–1)</span></span>
        </label>
      </div>

      <!-- Min / Max stops -->
      <div class="am-row" v-if="isScaleBinding">
        <span class="am-label">min</span>
        <input
          type="range" class="am-slider"
          :min="isShapeKeyBinding ? -1 : boundsSliderMin"
          :max="isShapeKeyBinding ? 1 : boundsSliderMax"
          :step="isControlBoundsBinding ? boundsSliderStep : 0.01"
          :value="(currentBinding as any).min"
          @input="onMinInput"
        />
        <span class="am-val">{{ (currentBinding as any).min.toFixed(2) }}</span>
      </div>
      <div class="am-row" v-if="isScaleBinding">
        <span class="am-label">max</span>
        <input
          type="range" class="am-slider"
          :min="isShapeKeyBinding ? -1 : boundsSliderMin"
          :max="isShapeKeyBinding ? 1 : boundsSliderMax"
          :step="isControlBoundsBinding ? boundsSliderStep : 0.01"
          :value="(currentBinding as any).max"
          @input="onMaxInput"
        />
        <span class="am-val">{{ (currentBinding as any).max.toFixed(2) }}</span>
      </div>

      <!-- Direct / delta toggle (shape key bindings only) -->
      <div class="am-row" v-if="isShapeKeyBinding">
        <label class="am-check-label">
          <input type="checkbox" v-model="(currentBinding as any).direct" />
          <span>direct <span class="am-hint">(off = delta on slider)</span></span>
        </label>
      </div>

      <!-- Easing -->
      <div class="am-row">
        <label class="am-check-label">
          <input type="checkbox" v-model="(currentBinding as any).easing" />
          <span>easing</span>
        </label>
      </div>
      <div class="am-row" v-if="(currentBinding as any).easing">
        <span class="am-label">smooth</span>
        <input
          type="range" class="am-slider"
          min="0" max="0.99" step="0.01"
          v-model.number="(currentBinding as any).easingSmooth"
        />
        <span class="am-val">{{ ((currentBinding as any).easingSmooth ?? 0).toFixed(2) }}</span>
      </div>

      <!-- MIDI -->
      <template v-if="controlKey">
        <div class="am-divider">MIDI</div>
        <div class="am-row">
          <template v-if="!midiAvailable">
            <button class="am-btn am-btn-full" @click="initMIDI()">enable MIDI</button>
          </template>
          <template v-else-if="isLearning">
            <span class="am-midi-status am-midi-learning">waiting for CC…</span>
            <button class="am-btn am-btn-sm" @click="clearMIDIBinding(controlKey!)">✕</button>
          </template>
          <template v-else-if="currentMIDIBinding?.enabled">
            <span class="am-midi-status">CC {{ currentMIDIBinding.cc }} / Ch {{ currentMIDIBinding.channel }}</span>
            <button class="am-btn am-btn-sm" @click="startMIDILearn(controlKey!)">relearn</button>
            <button class="am-btn am-btn-sm" @click="clearMIDIBinding(controlKey!)">✕</button>
          </template>
          <template v-else>
            <button class="am-btn am-btn-full" @click="startMIDILearn(controlKey!)">learn MIDI CC</button>
          </template>
        </div>
      </template>
    </div>
  </Teleport>
</template>

<style scoped>
.am-panel {
  position: fixed;
  z-index: 10000;
  background: #1a1a1a;
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 6px;
  padding: 10px 12px 12px;
  min-width: 200px;
  user-select: none;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.7);
  font-family: 'Lucida Grande', 'Lucida Sans Unicode', Arial, sans-serif;
  font-size: 11px;
  color: #eee;
  box-sizing: border-box;
}

/* Invisible resize grab strip on left edge */
.am-resize {
  position: absolute;
  left: 0;
  top: 0;
  width: 6px;
  height: 100%;
  cursor: ew-resize;
  border-radius: 6px 0 0 6px;
  touch-action: none;
  z-index: 0;
}
.am-resize:hover { background: rgba(255,255,255,0.06); }

/* All content sits above the resize handle in the stacking order */
.am-header, .am-unit-row, .am-spectrum-wrap, .am-row {
  position: relative;
  z-index: 1;
}

.am-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 7px;
  cursor: grab;
  touch-action: none;
}
.am-header:active { cursor: grabbing; }

.am-title {
  font-size: 11px;
  font-weight: 500;
  color: #ccc;
  letter-spacing: 0.02em;
}

.am-close {
  background: none;
  border: 1px solid rgba(255, 255, 255, 0.2);
  color: #eee;
  width: 20px;
  height: 20px;
  border-radius: 3px;
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.am-close:hover { background: rgba(255, 255, 255, 0.1); }

/* Unit toggle buttons */
.am-unit-row {
  display: flex;
  gap: 4px;
  margin-bottom: 7px;
}
.am-unit-btn {
  flex: 1;
  background: rgba(255,255,255,0.06);
  border: 1px solid rgba(255,255,255,0.15);
  color: #888;
  border-radius: 3px;
  cursor: pointer;
  font-size: 9px;
  font-family: inherit;
  padding: 3px 0;
  letter-spacing: 0.04em;
  transition: background 0.1s, color 0.1s;
}
.am-unit-btn:hover { background: rgba(255,255,255,0.12); color: #ccc; }
.am-unit-btn.active { background: rgba(100,180,255,0.18); color: #7dcfff; border-color: rgba(100,180,255,0.35); }

/* Spectrum canvas */
.am-spectrum-wrap {
  margin-bottom: 8px;
  border-radius: 3px;
  overflow: hidden;
  background: #111;
}
.am-spectrum {
  display: block;
  width: 100%;
  height: 48px;
}

.am-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}
.am-row:last-child { margin-bottom: 0; }

.am-check-label {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  color: #aaa;
}
.am-check-label input { cursor: pointer; }

.am-label {
  width: 46px;
  flex-shrink: 0;
  color: #888;
  font-size: 10px;
}

.am-hint {
  color: #555;
  font-size: 9px;
}

.am-slider {
  -webkit-appearance: none;
  appearance: none;
  flex: 1;
  height: 4px;
  border-radius: 2px;
  background: #444;
  outline: none;
  cursor: pointer;
  min-width: 0;
}
.am-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 10px;
  height: 16px;
  background: #ccc;
  border-radius: 2px;
  cursor: pointer;
}
.am-slider::-moz-range-thumb {
  width: 10px;
  height: 16px;
  background: #ccc;
  border-radius: 2px;
  border: none;
  cursor: pointer;
}

.am-val {
  width: 32px;
  text-align: right;
  flex-shrink: 0;
  color: #888;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}

.am-divider {
  font-size: 9px;
  letter-spacing: 0.08em;
  color: #555;
  text-transform: uppercase;
  border-top: 1px solid rgba(255,255,255,0.07);
  margin: 8px 0 6px;
  padding-top: 6px;
}

.am-btn {
  background: rgba(255,255,255,0.07);
  border: 1px solid rgba(255,255,255,0.15);
  color: #aaa;
  border-radius: 3px;
  cursor: pointer;
  font-size: 10px;
  font-family: inherit;
  padding: 3px 7px;
  white-space: nowrap;
}
.am-btn:hover { background: rgba(255,255,255,0.13); color: #ddd; }
.am-btn-full { flex: 1; text-align: center; }
.am-btn-sm { padding: 2px 5px; font-size: 9px; }

.am-midi-status {
  flex: 1;
  color: #7dcfff;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}
.am-midi-learning {
  color: #f0a040;
  animation: am-blink 0.9s ease-in-out infinite;
}
@keyframes am-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
</style>
