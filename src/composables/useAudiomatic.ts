import { reactive, ref } from 'vue'

export interface AudiomaticBinding {
  enabled: boolean
  bandA: number   // freq bin index 0–1023
  bandB: number   // freq bin index 0–1023
  gain: number    // multiplier (0–5 for most params, 0–0.1 for scale)
  easing: boolean
  easingSmooth: number  // 0 = instant, 0.99 = very smooth
}

// Binding for arbitrary GUI controls (e.g. waveSpiromotionRadius1)
export interface AudiomaticControlBinding {
  enabled: boolean
  bandA: number
  bandB: number
  gain: number
  gainMax: number  // slider range maximum for the popup widget (log space: log10 of actual max)
  gainMin: number  // slider range minimum (used when logarithmic; log10 of actual min)
  logarithmic: boolean  // gain slider uses log10 mapping: slider pos → 10^pos → actual gain
  baseValue: number  // user-set rest value; audio modulation is additive on top
  cumulative: boolean  // if true, audio offset accumulates into baseValue each frame
  easing: boolean
  easingSmooth: number
  // Optional polarity reversal at min/max bounds (same mechanic as AudiomaticScaleBinding)
  min?: number
  max?: number
  polarity?: number
  // Direct single-bin mode: output = freqData[bandA]/255 (no gain, no differential, no base offset)
  singleBin?: boolean
  // Registration-time flag: control is naturally 0-1, enabling the singleBin option in the popup
  normalized?: boolean
}

// Scale bindings add min/max thresholds and auto-reversing polarity
export interface AudiomaticScaleBinding extends AudiomaticBinding {
  min: number      // scale rebound threshold (lower)
  max: number      // scale rebound threshold (upper)
  polarity: number // 1 or -1, reverses on threshold hit
}

// Boolean bindings — single-band, edge-trigger: toggles the value on each rising edge
export interface AudiomaticBooleanBinding {
  enabled: boolean
  bandA: number  // single band (no differential)
  gain: number   // sensitivity: signal = freqData[bandA]/255 * gain; fires when > 0.5
}

// Shape key bindings
export interface AudiomaticShapeKeyBinding extends AudiomaticBinding {
  polarity: number
  direct: boolean   // true = write value directly; false = delta on top of user-set baseValue
  baseValue: number // rest value used in delta mode
  min: number       // lower stop (clamped, default -1)
  max: number       // upper stop (clamped, default  1)
}

export const PARAM_KEYS = [
  'env0Rotation',
  'env0Scale',
  'env0PositionX',
  'env0PositionY',
  'env0ScaleX',
  'env0ScaleY',
  'env0ZPosition',
  'env0TrackballX',
  'env0TrackballY',
  'env1Rotation',
  'env1Scale',
  'env1PositionX',
  'env1PositionY',
  'env1ScaleX',
  'env1ScaleY',
  'env1ZPosition',
  'env1TrackballX',
  'env1TrackballY',
] as const

export type AudiomaticParam = (typeof PARAM_KEYS)[number]

// Scale params get lower gain range (0–0.1) and rebound thresholds
const SCALE_PARAMS = new Set<AudiomaticParam>([
  'env0Scale', 'env0ScaleX', 'env0ScaleY',
  'env1Scale', 'env1ScaleX', 'env1ScaleY',
])

export const isScaleParam = (key: AudiomaticParam): boolean => SCALE_PARAMS.has(key)

function makeBinding(): AudiomaticBinding {
  return { enabled: false, bandA: 512, bandB: 513, gain: 1, easing: false, easingSmooth: 0.8 }
}

function makeScaleBinding(): AudiomaticScaleBinding {
  return { enabled: false, bandA: 512, bandB: 513, gain: 0.01, min: 0.4, max: 1, polarity: 1, easing: false, easingSmooth: 0.8 }
}

function makeShapeKeyBinding(): AudiomaticShapeKeyBinding {
  return { enabled: false, bandA: 512, bandB: 513, gain: 1, polarity: 1, direct: true, baseValue: 0, min: -1, max: 1, easing: false, easingSmooth: 0.8 }
}

// Shape key binding key format: "sk_env0_KeyName" / "sk_env1_KeyName"
export const shapeKeyBindingKey = (envId: string, name: string) => `sk_${envId}_${name}`

// ── MIDI learn (module-level singleton — shared across the one useAudiomatic instance) ──
export interface MIDIBinding {
  enabled: boolean
  channel: number | null
  cc: number | null
}

export const midiBindings = reactive<Record<string, MIDIBinding>>({})
export const midiLearningKey = ref<string | null>(null)
export const midiAvailable = ref(false)

let _midiCtrlRef: Record<string, AudiomaticControlBinding> | null = null
let _midiAccessObj: any = null
// Offset-based affine params (same units as tick() output)
export const midiAffineValues = reactive<Partial<Record<AudiomaticParam, number>>>({})
// Shape key MIDI values: sk_env0_Name → value in [-1, 1]
const _midiShapeKeyValues = new Map<string, number>()
// Rotation: absolute target → per-frame delta so rotation drift accumulates on top
const _midiRotationTarget = new Map<string, number>()
const _midiRotationPrev   = new Map<string, number | null>()
// Control params that use the same delta approach (drift accumulates on top)
export const midiDeltaControlKeys = new Set<string>(['spiroAngleInc1', 'spiroAngleInc2'])
const _midiCtrlDeltaTarget = new Map<string, number>()
const _midiCtrlDeltaPrev   = new Map<string, number | null>()

const _paramKeySet = new Set<string>(PARAM_KEYS)
const _rotationParams = new Set<string>(['env0Rotation', 'env1Rotation'])

const _onMIDICC = (channel: number, cc: number, value: number) => {
  if (midiLearningKey.value !== null) {
    const learnKey = midiLearningKey.value
    midiBindings[learnKey] = { enabled: true, channel, cc }
    if (_rotationParams.has(learnKey)) _midiRotationPrev.set(learnKey, null)
    if (midiDeltaControlKeys.has(learnKey)) _midiCtrlDeltaPrev.set(learnKey, null)
    midiLearningKey.value = null
    saveMIDIToStorage()
  }
  const ctrlRef = _midiCtrlRef
  const t = value / 127
  const centered = t * 2 - 1
  for (const [key, mb] of Object.entries(midiBindings)) {
    if (!mb.enabled || mb.cc !== cc || mb.channel !== channel) continue
    if (_rotationParams.has(key)) {
      _midiRotationTarget.set(key, t * 360 - 180)
    } else if (midiDeltaControlKeys.has(key)) {
      // Delta-mode control: compute absolute target, delta applied in tickMIDIDelta()
      if (!ctrlRef) continue
      const ctrl: AudiomaticControlBinding | undefined = ctrlRef[key]
      if (!ctrl) continue
      const target = ctrl.min !== undefined && ctrl.max !== undefined
        ? ctrl.min + t * (ctrl.max - ctrl.min)
        : t * ctrl.gainMax
      _midiCtrlDeltaTarget.set(key, target)
    } else if (key.startsWith('sk_')) {
      // Shape key — map CC 0-127 to [-1, 1]
      _midiShapeKeyValues.set(key, t * 2 - 1)
    } else if (_paramKeySet.has(key)) {
      const gainMax = isScaleParam(key as AudiomaticParam) ? 0.1 : 5
      midiAffineValues[key as AudiomaticParam] = centered * gainMax
    } else if (ctrlRef) {
      const ctrl: AudiomaticControlBinding | undefined = ctrlRef[key]
      if (!ctrl) continue
      ctrl.baseValue = ctrl.min !== undefined && ctrl.max !== undefined
        ? ctrl.min + t * (ctrl.max - ctrl.min)
        : t * ctrl.gainMax
    }
  }
}

export const initMIDI = async () => {
  if (_midiAccessObj) return
  if (!('requestMIDIAccess' in navigator)) return
  try {
    _midiAccessObj = await (navigator as any).requestMIDIAccess()
    midiAvailable.value = true
    const attach = (input: any) => {
      input.onmidimessage = (ev: any) => {
        const d: Uint8Array = ev.data
        if (!d || d.length < 3 || (d[0] & 0xF0) !== 0xB0) return
        _onMIDICC((d[0] & 0x0F) + 1, d[1], d[2])
      }
    }
    _midiAccessObj.inputs.forEach(attach)
    _midiAccessObj.onstatechange = (ev: any) => {
      if (ev.port?.type === 'input' && ev.port?.state === 'connected') attach(ev.port)
    }
  } catch (e) {
    console.warn('MIDI access denied:', e)
  }
}

export const startMIDILearn = (key: string) => {
  if (!midiBindings[key]) midiBindings[key] = { enabled: false, channel: null, cc: null }
  midiLearningKey.value = key
}

export const clearMIDIBinding = (key: string) => {
  midiBindings[key] = { enabled: false, channel: null, cc: null }
  if (midiLearningKey.value === key) midiLearningKey.value = null
  if (_rotationParams.has(key)) _midiRotationPrev.set(key, null)
  if (midiDeltaControlKeys.has(key)) _midiCtrlDeltaPrev.set(key, null)
  saveMIDIToStorage()
}

const MIDI_STORAGE_KEY = 'afg-midi-bindings'

export const saveMIDIToStorage = () => {
  try {
    const toSave: Record<string, MIDIBinding> = {}
    for (const [key, mb] of Object.entries(midiBindings)) {
      if (mb.enabled && mb.cc !== null) toSave[key] = { enabled: true, channel: mb.channel, cc: mb.cc }
    }
    localStorage.setItem(MIDI_STORAGE_KEY, JSON.stringify(toSave))
  } catch {}
}

const loadMIDIFromStorage = () => {
  try {
    const raw = localStorage.getItem(MIDI_STORAGE_KEY)
    if (!raw) return
    const saved = JSON.parse(raw) as Record<string, MIDIBinding>
    for (const [key, mb] of Object.entries(saved)) {
      if (mb.enabled && mb.cc !== null) {
        midiBindings[key] = { enabled: true, channel: mb.channel, cc: mb.cc }
        if (_rotationParams.has(key)) _midiRotationPrev.set(key, null)
        if (midiDeltaControlKeys.has(key)) _midiCtrlDeltaPrev.set(key, null)
      }
    }
  } catch {}
}

// Auto-restore MIDI on module load — if stored bindings exist, trigger permission prompt immediately
loadMIDIFromStorage()
if (Object.values(midiBindings).some(mb => mb.enabled)) initMIDI()
// ── end MIDI ──────────────────────────────────────────────────────────────────

export function useAudiomatic() {
  const bindings = reactive(
    Object.fromEntries(PARAM_KEYS.map(k =>
      [k, SCALE_PARAMS.has(k) ? makeScaleBinding() : makeBinding()],
    )),
  ) as Record<AudiomaticParam, AudiomaticBinding | AudiomaticScaleBinding>

  // Bindings for arbitrary GUI controls (label-click audiomatic widget)
  const controlBindings = reactive<Record<string, AudiomaticControlBinding>>({})
  _midiCtrlRef = controlBindings  // register with module-level MIDI handler

  const registerControl = (key: string, initialValue: number, opts?: { gainMax?: number; gainMin?: number; logarithmic?: boolean; min?: number; max?: number; normalized?: boolean }) => {
    if (!controlBindings[key]) {
      controlBindings[key] = {
        enabled: false,
        bandA: 512,
        bandB: 513,
        gain: 1,
        gainMax: opts?.gainMax ?? 5,
        gainMin: opts?.gainMin ?? 0,
        logarithmic: opts?.logarithmic ?? false,
        baseValue: initialValue,
        cumulative: false,
        easing: false,
        easingSmooth: 0.8,
        singleBin: false,
        normalized: opts?.normalized ?? false,
        ...(opts?.min !== undefined ? { min: opts.min, max: opts.max ?? opts.min, polarity: 1 } : {}),
      }
    } else {
      // Keep existing settings but update gainMax / baseValue / bounds from fresh registration
      controlBindings[key].gainMax = opts?.gainMax ?? controlBindings[key].gainMax
      if (opts?.gainMin !== undefined) controlBindings[key].gainMin = opts.gainMin
      if (opts?.logarithmic !== undefined) controlBindings[key].logarithmic = opts.logarithmic
      controlBindings[key].baseValue = initialValue
      // Always refresh normalized flag from registration (it's a control property, not user state)
      controlBindings[key].normalized = opts?.normalized ?? false
      if (opts?.min !== undefined) {
        controlBindings[key].min = opts.min
        controlBindings[key].max = opts.max ?? opts.min
        if (controlBindings[key].polarity === undefined) controlBindings[key].polarity = 1
      }
    }
  }

  const updateControlBase = (key: string, value: number) => {
    if (controlBindings[key]) controlBindings[key].baseValue = value
  }

  const getControlBinding = (key: string): AudiomaticControlBinding | undefined =>
    controlBindings[key]

  // Apply audio offsets to registered GUI controls.
  // Must be called AFTER tick() so freqData is already populated.
  const tickControls = (analyser: AnalyserNode | null | undefined): Record<string, number> => {
    const result: Record<string, number> = {}
    if (!analyser) return result
    // Ensure freqData is populated (tick() may not have run if no transform bindings enabled)
    if (!freqData || freqData.length !== analyser.frequencyBinCount) freqData = new Uint8Array(analyser.frequencyBinCount)
    analyser.getByteFrequencyData(freqData)
    for (const [key, binding] of Object.entries(controlBindings)) {
      if (!binding.enabled) continue
      let raw: number
      if (binding.singleBin) {
        // Direct single-bin: map freqData[bandA] → 0-gainMax, no gain or differential
        raw = ((freqData[binding.bandA] ?? 0) / 255) * binding.gainMax
      } else {
        const a = (freqData[binding.bandA] ?? 0) / 255
        const b = (freqData[binding.bandB] ?? 0) / 255
        const offset = (a - b) * binding.gain
        if (binding.cumulative) {
          binding.baseValue += offset
          if (binding.min !== undefined && binding.max !== undefined) {
            binding.baseValue = Math.max(binding.min, Math.min(binding.max, binding.baseValue))
          }
          raw = binding.baseValue
        } else if (binding.min !== undefined && binding.max !== undefined && binding.polarity !== undefined) {
          const projected = binding.baseValue + offset * binding.polarity
          if (projected <= binding.min || projected >= binding.max) binding.polarity *= -1
          raw = binding.baseValue + offset * binding.polarity
        } else {
          raw = binding.baseValue + offset
        }
      }
      result[key] = applyEasing(key, raw, binding)
    }
    return result
  }

  // Emit MIDI-driven offsets for affine transform params (same format as tick() output).
  // Rotation params use delta-from-prev so drift accumulates naturally on top.
  const tickMIDIAffine = (): Partial<Record<AudiomaticParam, number>> => {
    const result: Partial<Record<AudiomaticParam, number>> = {}
    for (const key of PARAM_KEYS) {
      const mb = midiBindings[key]
      if (!mb?.enabled || mb.cc === null) continue
      if (_rotationParams.has(key)) {
        const target = _midiRotationTarget.get(key)
        if (target === undefined) continue
        const prev = _midiRotationPrev.get(key)
        if (prev === null || prev === undefined) {
          _midiRotationPrev.set(key, target)  // first message: initialise, no delta
          continue
        }
        const delta = target - prev
        _midiRotationPrev.set(key, target)
        if (delta !== 0) result[key as AudiomaticParam] = delta
      } else {
        const v = midiAffineValues[key]
        if (v !== undefined) result[key] = v
      }
    }
    return result
  }

  // Emit values for MIDI-active controls whose audio binding is disabled.
  // Delta-mode keys are excluded — they are handled by tickMIDIDelta().
  const tickMIDI = (): Record<string, number> => {
    const result: Record<string, number> = {}
    for (const [key, mb] of Object.entries(midiBindings)) {
      if (!mb.enabled || mb.cc === null) continue
      if (midiDeltaControlKeys.has(key)) continue  // handled by tickMIDIDelta
      const ctrl = controlBindings[key]
      if (!ctrl || ctrl.enabled) continue
      result[key] = applyEasing(key, ctrl.baseValue, ctrl)
    }
    return result
  }

  // Per-frame deltas for control params that need drift accumulation (e.g. spiroAngleInc).
  // Apply additively to controls.value so other per-frame modifiers (drift) are not overwritten.
  const tickMIDIDelta = (): Record<string, number> => {
    const result: Record<string, number> = {}
    for (const key of midiDeltaControlKeys) {
      const mb = midiBindings[key]
      if (!mb?.enabled || mb.cc === null) continue
      const target = _midiCtrlDeltaTarget.get(key)
      if (target === undefined) continue
      const prev = _midiCtrlDeltaPrev.get(key)
      if (prev === null || prev === undefined) {
        _midiCtrlDeltaPrev.set(key, target)
        continue
      }
      const delta = target - prev
      _midiCtrlDeltaPrev.set(key, target)
      if (delta !== 0) result[key] = delta
    }
    return result
  }

  // Shape key MIDI — returns values for MIDI-mapped shape keys (key → value in [-1,1]).
  // Only emits keys whose audio binding is not already enabled (to avoid doubling up).
  const tickMIDIShapeKeys = (): Record<string, number> => {
    const result: Record<string, number> = {}
    for (const [key, value] of _midiShapeKeyValues) {
      const mb = midiBindings[key]
      if (!mb?.enabled || mb.cc === null) continue
      const skb = shapeKeyBindings[key]
      if (skb?.enabled) continue  // audio binding active — let tick() handle it
      result[key] = value
    }
    return result
  }

  // Boolean bindings — edge-trigger toggle keyed by control key (e.g. 'waveOnTop')
  const booleanBindings = reactive<Record<string, AudiomaticBooleanBinding>>({})
  const booleanEdgeState = new Map<string, boolean>()  // key → was signal above threshold last frame

  const registerBooleanBinding = (key: string) => {
    if (!booleanBindings[key]) {
      booleanBindings[key] = { enabled: false, bandA: 512, gain: 2 }
    }
  }

  const tickBooleans = (analyser: AnalyserNode | null | undefined): string[] => {
    const toToggle: string[] = []
    if (!analyser || !freqData) return toToggle
    for (const [key, b] of Object.entries(booleanBindings)) {
      if (!b.enabled) continue
      const signal = (freqData[b.bandA] ?? 0) / 255 * b.gain
      const triggered = signal > 0.5
      const wasTriggered = booleanEdgeState.get(key) ?? false
      if (triggered && !wasTriggered) toToggle.push(key)
      booleanEdgeState.set(key, triggered)
    }
    return toToggle
  }

  // Dynamic shape key bindings — keyed by "sk_env0_KeyName"
  const shapeKeyBindings = reactive<Record<string, AudiomaticShapeKeyBinding>>({})

  // Track shape key names per envelope for iteration
  const shapeKeyNames: Record<string, string[]> = { env0: [], env1: [] }

  const addShapeKeyBindings = (envId: 'env0' | 'env1', names: string[]) => {
    // Remove old bindings for this envelope
    removeShapeKeyBindings(envId)
    shapeKeyNames[envId] = names
    for (const name of names) {
      const key = shapeKeyBindingKey(envId, name)
      shapeKeyBindings[key] = makeShapeKeyBinding()
    }
  }

  const removeShapeKeyBindings = (envId: 'env0' | 'env1') => {
    for (const name of shapeKeyNames[envId]) {
      delete shapeKeyBindings[shapeKeyBindingKey(envId, name)]
    }
    shapeKeyNames[envId] = []
  }

  // Easing state — keyed by binding key string, stores current eased value
  const easedValues = new Map<string, number>()

  const applyEasing = (key: string, raw: number, b: AudiomaticBinding): number => {
    if (!b.easing) { easedValues.delete(key); return raw }
    const prev = easedValues.has(key) ? easedValues.get(key)! : raw
    const eased = prev * b.easingSmooth + raw * (1 - b.easingSmooth)
    easedValues.set(key, eased)
    return eased
  }

  // Reusable buffer — allocated once on first tick
  let freqData: Uint8Array | null = null

  const tick = (
    analyser: AnalyserNode | null | undefined,
    currentScales?: { scale?: number; scaleX?: number; scaleY?: number; scale2?: number; scaleX2?: number; scaleY2?: number },
    currentShapeKeys?: Record<string, Record<string, number>>,
  ): Record<string, number> => {
    const offsets: Record<string, number> = {}
    if (!analyser) return offsets

    if (!freqData || freqData.length !== analyser.frequencyBinCount) {
      freqData = new Uint8Array(analyser.frequencyBinCount)
    }
    analyser.getByteFrequencyData(freqData)

    // Process static param bindings
    for (const key of PARAM_KEYS) {
      const b = bindings[key]
      if (!b.enabled) continue
      const a = (freqData[b.bandA] ?? 0) / 255
      const bVal = (freqData[b.bandB] ?? 0) / 255
      const rawOffset = (a - bVal) * b.gain

      let raw: number
      if (SCALE_PARAMS.has(key)) {
        const sb = b as AudiomaticScaleBinding
        const currentVal = getCurrentScaleValue(key, currentScales)
        const projected = currentVal + rawOffset * sb.polarity
        if (projected <= sb.min || projected >= sb.max) sb.polarity *= -1
        raw = rawOffset * sb.polarity
      } else {
        raw = rawOffset
      }
      offsets[key] = applyEasing(key, raw, b)
    }

    // Process shape key bindings
    for (const envId of ['env0', 'env1'] as const) {
      for (const name of shapeKeyNames[envId]) {
        const bKey = shapeKeyBindingKey(envId, name)
        const b = shapeKeyBindings[bKey]
        if (!b || !b.enabled) continue

        const a = (freqData[b.bandA] ?? 0) / 255
        const bVal = (freqData[b.bandB] ?? 0) / 255
        const audioSignal = (a - bVal) * b.gain
        const driven = b.direct ? audioSignal : b.baseValue + audioSignal
        // Apply min/max stops then clamp to morph-target range [-1, 1]
        const raw = Math.max(-1, Math.min(1, Math.max(b.min, Math.min(b.max, driven))))
        // Delta mode: advance baseValue to the clamped position each frame so
        // silence (audioSignal≈0) holds the value rather than snapping back.
        if (!b.direct) b.baseValue = raw
        offsets[bKey] = applyEasing(bKey, raw, b)
      }
    }

    return offsets
  }

  // Serialize only enabled bindings (for snapshot save)
  const getState = (): AudiomaticState => {
    const params: Record<string, any> = {}
    for (const key of PARAM_KEYS) {
      const b = bindings[key]
      if (b.enabled) params[key] = { ...b }
    }
    const sk: Record<string, any> = {}
    for (const key of Object.keys(shapeKeyBindings)) {
      const b = shapeKeyBindings[key]
      if (b.enabled) sk[key] = { ...b }
    }
    const ctrl: Record<string, any> = {}
    for (const [key, b] of Object.entries(controlBindings)) {
      // Save binding settings (not baseValue — that comes from the control's own snapshot value)
      if (b.enabled) ctrl[key] = {
        enabled: b.enabled, bandA: b.bandA, bandB: b.bandB, gain: b.gain, cumulative: b.cumulative,
        easing: b.easing, easingSmooth: b.easingSmooth,
        gainMin: b.gainMin, logarithmic: b.logarithmic,
        ...(b.singleBin ? { singleBin: true } : {}),
        ...(b.polarity !== undefined ? { polarity: b.polarity } : {}),
      }
    }
    const bools: Record<string, any> = {}
    for (const [key, b] of Object.entries(booleanBindings)) {
      if (b.enabled) bools[key] = { ...b }
    }
    const midi: Record<string, MIDIBinding> = {}
    for (const [key, mb] of Object.entries(midiBindings)) {
      if (mb.enabled && mb.cc !== null) midi[key] = { enabled: true, channel: mb.channel, cc: mb.cc }
    }
    return {
      params: Object.keys(params).length > 0 ? params : undefined,
      shapeKeys: Object.keys(sk).length > 0 ? sk : undefined,
      controls: Object.keys(ctrl).length > 0 ? ctrl : undefined,
      booleans: Object.keys(bools).length > 0 ? bools : undefined,
      midi: Object.keys(midi).length > 0 ? midi : undefined,
    }
  }

  // Restore from snapshot (applies on top of current defaults)
  const setState = (state: AudiomaticState | undefined) => {
    easedValues.clear()
    booleanEdgeState.clear()
    // Reset all bindings to disabled
    for (const key of PARAM_KEYS) {
      const b = bindings[key]
      b.enabled = false
    }
    for (const key of Object.keys(shapeKeyBindings)) {
      shapeKeyBindings[key].enabled = false
    }
    for (const key of Object.keys(controlBindings)) {
      controlBindings[key].enabled = false
    }
    for (const key of Object.keys(booleanBindings)) {
      booleanBindings[key].enabled = false
    }
    if (!state) return

    // Restore param bindings
    if (state.params) {
      for (const [key, saved] of Object.entries(state.params)) {
        const b = bindings[key as AudiomaticParam]
        if (b) Object.assign(b, saved)
      }
    }
    // Restore shape key bindings
    if (state.shapeKeys) {
      for (const [key, saved] of Object.entries(state.shapeKeys)) {
        if (shapeKeyBindings[key]) {
          Object.assign(shapeKeyBindings[key], saved)
        }
      }
    }
    // Restore control bindings (baseValue is not restored — set from control value after load)
    if (state.controls) {
      for (const [key, saved] of Object.entries(state.controls)) {
        const b = controlBindings[key]
        if (b) {
          b.enabled = saved.enabled
          b.bandA = saved.bandA
          b.bandB = saved.bandB
          b.gain = saved.gain
          if (saved.cumulative !== undefined) b.cumulative = saved.cumulative
          if (saved.polarity !== undefined) b.polarity = saved.polarity
          if (saved.easing !== undefined) b.easing = saved.easing
          if (saved.easingSmooth !== undefined) b.easingSmooth = saved.easingSmooth
          if (saved.gainMin !== undefined) b.gainMin = saved.gainMin
          if (saved.logarithmic !== undefined) b.logarithmic = saved.logarithmic
          if (saved.singleBin !== undefined) b.singleBin = saved.singleBin
        }
      }
    }
    // Restore boolean bindings
    if (state.booleans) {
      for (const [key, saved] of Object.entries(state.booleans)) {
        if (booleanBindings[key]) Object.assign(booleanBindings[key], saved)
      }
    }
    // Restore MIDI bindings
    if (state.midi) {
      for (const [key, mb] of Object.entries(state.midi)) {
        if (mb.enabled && mb.cc !== null) {
          midiBindings[key] = { enabled: true, channel: mb.channel, cc: mb.cc }
          if (_rotationParams.has(key)) _midiRotationPrev.set(key, null)
          if (midiDeltaControlKeys.has(key)) _midiCtrlDeltaPrev.set(key, null)
        }
      }
      saveMIDIToStorage()
      initMIDI()  // prompt for permission if not yet granted
    }
  }

  return {
    bindings, tick, PARAM_KEYS, isScaleParam,
    shapeKeyBindings, shapeKeyNames, addShapeKeyBindings, removeShapeKeyBindings, tickMIDIShapeKeys,
    controlBindings, registerControl, updateControlBase, getControlBinding, tickControls, tickMIDI, tickMIDIDelta, tickMIDIAffine,
    booleanBindings, registerBooleanBinding, tickBooleans,
    getState, setState,
  }
}

export interface AudiomaticState {
  params?: Record<string, any>
  shapeKeys?: Record<string, any>
  controls?: Record<string, any>
  booleans?: Record<string, any>
  midi?: Record<string, MIDIBinding>
}

// Map audiomatic param key → current scale value from gesture transforms
function getCurrentScaleValue(
  key: AudiomaticParam,
  currentScales?: { scale?: number; scaleX?: number; scaleY?: number; scale2?: number; scaleX2?: number; scaleY2?: number },
): number {
  if (!currentScales) return 1
  switch (key) {
    case 'env0Scale': return currentScales.scale ?? 1
    case 'env0ScaleX': return currentScales.scaleX ?? 1
    case 'env0ScaleY': return currentScales.scaleY ?? 1
    case 'env1Scale': return currentScales.scale2 ?? 1
    case 'env1ScaleX': return currentScales.scaleX2 ?? 1
    case 'env1ScaleY': return currentScales.scaleY2 ?? 1
    default: return 1
  }
}
