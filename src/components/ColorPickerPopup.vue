<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'

const PANEL_WIDTH = 292  // must match .cp-panel width in CSS

const props = defineProps<{
  modelValue: string  // '#rrggbbaa' (8-char hex)
  visible: boolean
  label?: string
  initialTop?: number  // viewport Y to align panel top with (e.g. swatch button Y)
}>()

const emit = defineEmits<{
  'update:modelValue': [v: string]
  close: []
}>()

// ── Color conversion utilities ────────────────────────────────────────────────

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const hi = Math.floor(h / 60) % 6
  const f = h / 60 - Math.floor(h / 60)
  const p = v * (1 - s)
  const q = v * (1 - f * s)
  const t = v * (1 - (1 - f) * s)
  const table: [number, number, number][] = [
    [v, t, p], [q, v, p], [p, v, t],
    [p, q, v], [t, p, v], [v, p, q],
  ]
  const [r, g, b] = table[hi]
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)]
}

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  r /= 255; g /= 255; b /= 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min
  const v = max
  const s = max === 0 ? 0 : d / max
  let h = 0
  if (d !== 0) {
    if (max === r) h = ((g - b) / d + 6) % 6
    else if (max === g) h = (b - r) / d + 2
    else h = (r - g) / d + 4
    h *= 60
  }
  return [h, s, v]
}

function parseHex8(hex: string): [number, number, number, number] {
  const raw = hex.replace(/^#/, '')
  if (raw.length === 6) {
    const r = parseInt(raw.slice(0, 2), 16)
    const g = parseInt(raw.slice(2, 4), 16)
    const b = parseInt(raw.slice(4, 6), 16)
    return [r, g, b, 255]
  }
  if (raw.length === 8) {
    const r = parseInt(raw.slice(0, 2), 16)
    const g = parseInt(raw.slice(2, 4), 16)
    const b = parseInt(raw.slice(4, 6), 16)
    const a = parseInt(raw.slice(6, 8), 16)
    return [r, g, b, a]
  }
  return [0, 0, 0, 255]
}

function toHex8(r: number, g: number, b: number, a: number): string {
  return '#' + [r, g, b, a].map(v => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('')
}

// ── Internal state (HSV + alpha) ──────────────────────────────────────────────

const hue = ref(0)         // 0–360
const sat = ref(0)         // 0–1
const bri = ref(1)         // 0–1  (HSV value)
const alpha = ref(1)       // 0–1

// Hex displayed in the text field — always 8 chars
const hexDisplay = ref('#000000ff')

function syncFromModel(hex: string) {
  const [r, g, b, a] = parseHex8(hex || '#000000ff')
  const [h, s, v] = rgbToHsv(r, g, b)
  hue.value = h
  sat.value = s
  if (v > 0) bri.value = v  // keep brightness at current value (default 1) for pure black
  alpha.value = a / 255
  hexDisplay.value = toHex8(r, g, b, a)
}

watch(() => props.modelValue, (newVal) => {
  // Only sync if the value actually differs from our current output
  const [r, g, b] = hsvToRgb(hue.value, sat.value, bri.value)
  const current = toHex8(r, g, b, Math.round(alpha.value * 255))
  const incoming = toHex8(...parseHex8(newVal || '#000000ff'))
  if (incoming !== current) syncFromModel(newVal)
}, { immediate: true })

watch(() => props.visible, (v) => {
  if (v) drawWheel()
}, { flush: 'post' })

function emitCurrent() {
  const [r, g, b] = hsvToRgb(hue.value, sat.value, bri.value)
  const a = Math.round(alpha.value * 255)
  const hex = toHex8(r, g, b, a)
  hexDisplay.value = hex
  emit('update:modelValue', hex)
}

// ── Colorwheel canvas ─────────────────────────────────────────────────────────

const WHEEL_SIZE = 220
const wheelCanvas = ref<HTMLCanvasElement | null>(null)

function drawWheel() {
  const canvas = wheelCanvas.value
  if (!canvas) return
  const ctx = canvas.getContext('2d')!
  const size = WHEEL_SIZE
  const cx = size / 2, cy = size / 2, r = size / 2 - 1
  const img = ctx.createImageData(size, size)
  const v = bri.value
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - cx, dy = y - cy
      const dist = Math.sqrt(dx * dx + dy * dy)
      if (dist > r) continue
      const h = ((Math.atan2(dy, dx) * 180 / Math.PI) + 360) % 360
      const s = dist / r
      const [ri, gi, bi] = hsvToRgb(h, s, v)
      const idx = (y * size + x) * 4
      img.data[idx]     = ri
      img.data[idx + 1] = gi
      img.data[idx + 2] = bi
      img.data[idx + 3] = 255
    }
  }
  ctx.putImageData(img, 0, 0)
}

onMounted(() => drawWheel())

// Marker overlay position (in CSS px relative to wheel container)
const markerLeft = computed(() => {
  const r = WHEEL_SIZE / 2 - 1
  return WHEEL_SIZE / 2 + sat.value * r * Math.cos(hue.value * Math.PI / 180)
})
const markerTop = computed(() => {
  const r = WHEEL_SIZE / 2 - 1
  return WHEEL_SIZE / 2 + sat.value * r * Math.sin(hue.value * Math.PI / 180)
})

// ── Wheel pointer interaction ─────────────────────────────────────────────────

let wheelDragging = false

function pickFromPointer(e: PointerEvent) {
  const canvas = wheelCanvas.value!
  const rect = canvas.getBoundingClientRect()
  const cx = WHEEL_SIZE / 2, cy = WHEEL_SIZE / 2, r = WHEEL_SIZE / 2 - 1
  const dx = e.clientX - rect.left - cx
  const dy = e.clientY - rect.top - cy
  hue.value = ((Math.atan2(dy, dx) * 180 / Math.PI) + 360) % 360
  sat.value = Math.min(1, Math.sqrt(dx * dx + dy * dy) / r)
  emitCurrent()
}

function onWheelDown(e: PointerEvent) {
  wheelDragging = true
  ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
  pickFromPointer(e)
}
function onWheelMove(e: PointerEvent) { if (wheelDragging) pickFromPointer(e) }
function onWheelUp() { wheelDragging = false }

// ── Brightness slider ─────────────────────────────────────────────────────────

// Gradient from black → pure hue at full saturation
const brightnessGradient = computed(() => {
  const [r, g, b] = hsvToRgb(hue.value, sat.value, 1)
  return `linear-gradient(to right, #000, rgb(${r},${g},${b}))`
})

function onBrightnessInput(e: Event) {
  bri.value = parseFloat((e.target as HTMLInputElement).value)
  drawWheel()
  emitCurrent()
}

// ── Alpha slider ──────────────────────────────────────────────────────────────

// Gradient from transparent → current opaque color
const alphaGradient = computed(() => {
  const [r, g, b] = hsvToRgb(hue.value, sat.value, bri.value)
  return `linear-gradient(to right, transparent, rgb(${r},${g},${b}))`
})

function onAlphaInput(e: Event) {
  alpha.value = parseFloat((e.target as HTMLInputElement).value)
  emitCurrent()
}

// ── Hex text field ────────────────────────────────────────────────────────────

function onHexInput(e: Event) {
  hexDisplay.value = (e.target as HTMLInputElement).value
}

function onHexCommit() {
  let v = hexDisplay.value.trim()
  if (!v.startsWith('#')) v = '#' + v
  // Accept 6-char (#rrggbb) or 8-char (#rrggbbaa)
  if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(v)) {
    syncFromModel(v)
    emit('update:modelValue', toHex8(...parseHex8(v)))
  } else {
    // Restore valid display
    const [r, g, b] = hsvToRgb(hue.value, sat.value, bri.value)
    hexDisplay.value = toHex8(r, g, b, Math.round(alpha.value * 255))
  }
}

// ── Draggable panel position ──────────────────────────────────────────────────

const panelX = ref(0)
const panelY = ref(0)

// Set initial position whenever the panel opens
watch(() => props.visible, (v) => {
  if (!v) return
  panelX.value = Math.max(0, window.innerWidth - 250 - PANEL_WIDTH)
  panelY.value = props.initialTop ?? Math.max(0, window.innerHeight / 2 - 200)
}, { immediate: true })

// Also update X if initialTop changes while open
watch(() => props.initialTop, (top) => {
  if (props.visible && top !== undefined) panelY.value = top
})

let dragOffsetX = 0, dragOffsetY = 0, headerDragging = false

function onHeaderDown(e: PointerEvent) {
  // Ignore clicks on the close button
  if ((e.target as Element).closest('.cp-close')) return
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
  if (panelEl.value && !panelEl.value.contains(e.target as Node)) {
    emit('close')
  }
}

watch(() => props.visible, (v) => {
  if (v) {
    // nextTick not needed — listener fires on the NEXT mousedown after open
    document.addEventListener('mousedown', onDocMouseDown, true)
  } else {
    document.removeEventListener('mousedown', onDocMouseDown, true)
  }
})

onUnmounted(() => {
  document.removeEventListener('mousedown', onDocMouseDown, true)
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="visible"
      ref="panelEl"
      class="cp-panel"
      :style="{ left: panelX + 'px', top: panelY + 'px' }"
    >
        <div
          class="cp-header"
          @pointerdown="onHeaderDown"
          @pointermove="onHeaderMove"
          @pointerup="onHeaderUp"
        >
          <span>{{ label ?? 'Color' }}</span>
          <button class="cp-close" @click="emit('close')">×</button>
        </div>

        <!-- Colorwheel -->
        <div class="cp-wheel-wrap">
          <canvas
            ref="wheelCanvas"
            :width="WHEEL_SIZE"
            :height="WHEEL_SIZE"
            class="cp-wheel"
            @pointerdown="onWheelDown"
            @pointermove="onWheelMove"
            @pointerup="onWheelUp"
          />
          <div
            class="cp-marker"
            :style="{ left: markerLeft + 'px', top: markerTop + 'px' }"
          />
        </div>

        <!-- Brightness -->
        <div class="cp-row">
          <span class="cp-label">Brightness</span>
          <input
            type="range" class="cp-slider"
            min="0" max="1" step="0.001"
            :value="bri"
            :style="{ background: brightnessGradient }"
            @input="onBrightnessInput"
          />
        </div>

        <!-- Alpha -->
        <div class="cp-row">
          <span class="cp-label">Alpha</span>
          <div class="cp-alpha-track">
            <input
              type="range" class="cp-slider cp-slider-alpha"
              min="0" max="1" step="0.001"
              :value="alpha"
              :style="{ '--alpha-gradient': alphaGradient }"
              @input="onAlphaInput"
            />
          </div>
        </div>

        <!-- Hex + swatch -->
        <div class="cp-row cp-hex-row">
          <span class="cp-label">Hex</span>
          <input
            class="cp-hex-input"
            type="text"
            :value="hexDisplay"
            @input="onHexInput"
            @blur="onHexCommit"
            @keydown.enter.prevent="onHexCommit"
            maxlength="9"
            spellcheck="false"
          />
          <!-- Checkerboard wrapper shows transparency; inner div carries the color -->
          <div class="cp-swatch-wrap">
            <div
              class="cp-swatch"
              :style="{ background: `rgba(${hsvToRgb(hue, sat, bri).join(',')},${alpha})` }"
            />
          </div>
        </div>

    </div>
  </Teleport>
</template>

<style scoped>
.cp-panel {
  position: fixed;
  z-index: 10000;
  background: #1a1a1a;
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 6px;
  padding: 12px;
  width: 292px;
  user-select: none;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.7);
  font-family: 'Lucida Grande', 'Lucida Sans Unicode', Arial, sans-serif;
  font-size: 11px;
  color: #eee;
}

.cp-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: grab;
  touch-action: none;
}
.cp-header:active { cursor: grabbing; }

.cp-close {
  background: none;
  border: 1px solid rgba(255, 255, 255, 0.2);
  color: #eee;
  width: 22px;
  height: 22px;
  border-radius: 3px;
  cursor: pointer;
  font-size: 16px;
  line-height: 1;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
.cp-close:hover { background: rgba(255, 255, 255, 0.1); }

.cp-wheel-wrap {
  position: relative;
  width: 220px;
  height: 220px;
  margin: 0 auto 12px;
}

.cp-wheel {
  display: block;
  border-radius: 50%;
  cursor: crosshair;
  touch-action: none;
}

.cp-marker {
  position: absolute;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 2px solid white;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.6);
  transform: translate(-50%, -50%);
  pointer-events: none;
}

.cp-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.cp-label {
  width: 58px;
  flex-shrink: 0;
  color: #aaa;
}

/* Shared range input styling */
.cp-slider {
  -webkit-appearance: none;
  appearance: none;
  flex: 1;
  height: 12px;
  border-radius: 6px;
  outline: none;
  cursor: pointer;
  border: 1px solid rgba(255, 255, 255, 0.15);
}
.cp-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 12px;
  height: 20px;
  background: white;
  border-radius: 2px;
  cursor: pointer;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.4);
}
.cp-slider::-moz-range-thumb {
  width: 12px;
  height: 20px;
  background: white;
  border-radius: 2px;
  cursor: pointer;
  border: none;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.4);
}

/* Alpha slider: checkerboard + gradient overlay */
.cp-alpha-track {
  flex: 1;
  position: relative;
  height: 12px;
  border-radius: 6px;
  /* Checkerboard for transparency indication */
  background-image:
    linear-gradient(45deg, #666 25%, transparent 25%),
    linear-gradient(-45deg, #666 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, #666 75%),
    linear-gradient(-45deg, transparent 75%, #666 75%);
  background-size: 8px 8px;
  background-position: 0 0, 0 4px, 4px -4px, -4px 0;
  background-color: #333;
  border: 1px solid rgba(255, 255, 255, 0.15);
  overflow: hidden;
}

.cp-slider-alpha {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border-radius: 6px;
  border: none;
  background: var(--alpha-gradient);
}

.cp-hex-row { margin-bottom: 0; }

.cp-hex-input {
  flex: 1;
  background: #2c2c2c;
  border: 1px solid rgba(255, 255, 255, 0.2);
  border-radius: 3px;
  color: #eee;
  font-family: monospace;
  font-size: 12px;
  padding: 3px 6px;
  outline: none;
  text-transform: uppercase;
  min-width: 0;
}
.cp-hex-input:focus { border-color: rgba(255, 255, 255, 0.4); }

/* Checkerboard container behind the color swatch */
.cp-swatch-wrap {
  width: 28px;
  height: 22px;
  border-radius: 3px;
  border: 1px solid rgba(255, 255, 255, 0.2);
  flex-shrink: 0;
  background-image:
    linear-gradient(45deg, #666 25%, transparent 25%),
    linear-gradient(-45deg, #666 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, #666 75%),
    linear-gradient(-45deg, transparent 75%, #666 75%);
  background-size: 6px 6px;
  background-position: 0 0, 0 3px, 3px -3px, -3px 0;
  background-color: #333;
  overflow: hidden;
}

.cp-swatch {
  width: 100%;
  height: 100%;
}
</style>
