import { onMounted, onUnmounted, ref, watchEffect } from 'vue'
import * as dat from 'dat.gui'
import seedImageFiles from 'virtual:seed-images'
import {
  useAudiomatic,
  type AudiomaticBinding,
  type AudiomaticScaleBinding,
  type AudiomaticControlBinding,
  type AudiomaticBooleanBinding,
  type AudiomaticParam,
  isScaleParam,
  shapeKeyBindingKey,
} from './useAudiomatic'

// Pure-JS HSL→hex (avoids THREE dependency in composable)
function guiHslToHex(h: number, s: number, l: number): string {
  const hue2rgb = (p: number, q: number, t: number) => {
    if (t < 0) t += 1
    if (t > 1) t -= 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  let r: number, g: number, b: number
  if (s === 0) {
    r = g = b = l
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s
    const p = 2 * l - q
    r = hue2rgb(p, q, h + 1 / 3)
    g = hue2rgb(p, q, h)
    b = hue2rgb(p, q, h - 1 / 3)
  }
  const byte = (x: number) =>
    Math.round(Math.max(0, Math.min(1, x)) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${byte(r)}${byte(g)}${byte(b)}`
}

// Extract HSL from a #rrggbb[aa] hex string
function guiExtractHsl(hex: string): { h: number; s: number; l: number } {
  const raw = hex.replace(/^#/, '')
  const r = parseInt(raw.slice(0, 2), 16) / 255
  const g = parseInt(raw.slice(2, 4), 16) / 255
  const b = parseInt(raw.slice(4, 6), 16) / 255
  const max = Math.max(r, g, b),
    min = Math.min(r, g, b)
  let h = 0,
    s = 0
  const l = (max + min) / 2
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    switch (max) {
      case r:
        h = ((g - b) / d + (g < b ? 6 : 0)) / 6
        break
      case g:
        h = ((b - r) / d + 2) / 6
        break
      default:
        h = ((r - g) / d + 4) / 6
    }
  }
  return { h, s, l }
}

// Single shared tooltip element — only one tooltip is ever visible at a time.
let sharedTooltip: HTMLDivElement | null = null
let tooltipTimeout: number | null = null

const ensureTooltip = () => {
  if (sharedTooltip) return
  const style = document.createElement('style')
  style.textContent = `
    #gui-tooltip {
      position: fixed;
      background: rgba(0, 0, 0, 0.9);
      color: #fff;
      padding: 6px 10px;
      border-radius: 4px;
      font-size: 11px;
      pointer-events: none;
      opacity: 0;
      transition: opacity 0.2s;
      max-width: 200px;
      z-index: 100001;
    }
    #gui-tooltip::after {
      content: '';
      position: absolute;
      left: 100%;
      top: 50%;
      transform: translateY(-50%);
      border: 5px solid transparent;
      border-left-color: rgba(0, 0, 0, 0.9);
    }
  `
  document.head.appendChild(style)
  sharedTooltip = document.createElement('div')
  sharedTooltip.id = 'gui-tooltip'
  document.body.appendChild(sharedTooltip)
}

const addTooltip = (controller: dat.GUIController, text: string) => {
  ensureTooltip()
  const li = controller.domElement.closest('li')
  if (!li || !sharedTooltip) return

  li.addEventListener('mouseenter', () => {
    tooltipTimeout = window.setTimeout(() => {
      if (li.offsetParent === null) return // inside a closed folder
      const rect = li.getBoundingClientRect()
      sharedTooltip!.textContent = text
      sharedTooltip!.style.top = `${rect.top + rect.height / 2}px`
      sharedTooltip!.style.right = `${window.innerWidth - rect.left + 8}px`
      sharedTooltip!.style.transform = 'translateY(-50%)'
      sharedTooltip!.style.opacity = '1'
    }, 1000)
  })

  li.addEventListener('mouseleave', () => {
    if (tooltipTimeout) {
      clearTimeout(tooltipTimeout)
      tooltipTimeout = null
    }
    sharedTooltip!.style.opacity = '0'
  })
}

// Hide the tooltip (called when GUI is hidden or UI is swiped off)
export const hideAllTooltips = () => {
  if (tooltipTimeout) {
    clearTimeout(tooltipTimeout)
    tooltipTimeout = null
  }
  if (sharedTooltip) sharedTooltip.style.opacity = '0'
}

// Envelope tab activator — set in setupGUI, called by selectEnvTab
let envTabActivator: ((envIndex: 0 | 1) => void) | null = null
// Fired on user-initiated tab clicks (not programmatic selectEnvTab calls)
let envTabSelectCallback: ((envIndex: 0 | 1) => void) | null = null
export const setOnEnvTabSelect = (cb: ((envIndex: 0 | 1) => void) | null) => {
  envTabSelectCallback = cb
}

// Local file loader — set by FractalScene in onMounted, fired when user picks a file
let onLocalFileCallback: ((file: File) => void) | null = null
export const setOnLocalFile = (cb: ((file: File) => void) | null) => {
  onLocalFileCallback = cb
}

// Strobe exposure override — set via setStrobeExposureOverride, called from GUI drag
let strobeExposureOverrideFn: ((value: number | null) => void) | null = null
let isExposureDragging = false

// Auto iris callbacks — set via setAutoIrisCallbacks, called from GUI controls
let autoIrisSetEnabledFn: ((value: boolean) => void) | null = null
let autoIrisSetTargetFn: ((value: number) => void) | null = null

// Target element for the dat.GUI panel (set by App.vue via setDatGuiZone).
// When set, setupGUI immediately reparents autoPlaceContainer into this element
// after every new dat.GUI() call — covering HMR and rebuildGUI cases.
let _datGuiZone: HTMLElement | null = null
export function setDatGuiZone(el: HTMLElement | null) {
  _datGuiZone = el
}

// Watch for dat.gui visibility changes and hide tooltips when GUI is hidden
let guiObserver: MutationObserver | null = null
const setupGuiVisibilityObserver = () => {
  if (guiObserver) return

  // Find the dat.gui container
  const guiElement = document.querySelector('.dg.main')
  if (!guiElement) return

  guiObserver = new MutationObserver(mutations => {
    mutations.forEach(mutation => {
      if (
        mutation.type === 'attributes' &&
        mutation.attributeName === 'style'
      ) {
        const target = mutation.target as HTMLElement
        const isHidden =
          target.style.display === 'none' ||
          target.style.visibility === 'hidden' ||
          target.style.opacity === '0'
        if (isHidden) {
          hideAllTooltips()
        }
      }
    })
  })

  // Observe the parent that gets hidden (likely a wrapper div)
  const guiParent = guiElement.parentElement
  if (guiParent) {
    guiObserver.observe(guiParent, {
      attributes: true,
      attributeFilter: ['style'],
    })
  }
  guiObserver.observe(guiElement, {
    attributes: true,
    attributeFilter: ['style'],
  })

  // Hide all tooltips when any folder title is clicked (open/close)
  // — mouseleave doesn't fire reliably when folder contents shift
  guiElement.addEventListener('click', e => {
    if ((e.target as HTMLElement).classList?.contains('title')) {
      hideAllTooltips()
    }
  })
}

// Patch dat.gui NumberControllerBox and NumberControllerSlider so updateDisplay()
// skips overwriting the input value while the user has the input focused.
// dat.gui's .listen() interval calls updateDisplay() ~every 65ms, which resets
// input.value and repositions the cursor, making direct text entry impossible.
const patchDatGuiUpdateDisplay = (() => {
  let done = false
  return (gui: dat.GUI) => {
    if (done) return
    done = true
    // Create one controller of each type to reach their prototypes.
    const tempObj: Record<string, number> = { _box: 0, _slider: 0 }
    const boxCtrl = gui.add(tempObj, '_box')              // NumberControllerBox
    const sliderCtrl = gui.add(tempObj, '_slider', 0, 1)  // NumberControllerSlider
    for (const ctrl of [boxCtrl, sliderCtrl]) {
      type WithInput = dat.GUIController & { __input?: HTMLInputElement }
      const proto = Object.getPrototypeOf(ctrl) as { updateDisplay?: (this: WithInput) => dat.GUIController }
      if (typeof proto.updateDisplay === 'function') {
        const orig = proto.updateDisplay
        proto.updateDisplay = function(this: WithInput) {
          // Only block when the user has actually started typing (data-user-editing='1').
          // Checking activeElement alone is too broad: on iOS, an input stays focused
          // after the keyboard is dismissed, which would permanently block audio-driven
          // display updates for that parameter.
          if (this.__input && (this.__input as HTMLInputElement).dataset.userEditing === '1') return this
          return orig.call(this)
        }
      }
    }
    // Do NOT use gui.remove() — its cleanup runs in a setTimeout and calls
    // __listening.splice(indexOf(ctrl), 1); since these temp controllers never
    // called .listen(), indexOf returns -1 and splice(-1,1) removes the LAST
    // real controller from __listening after setupGUI has populated it.
    // Instead remove directly from DOM and __controllers.
    type AnyGui = { __controllers: dat.GUIController[] }
    const controllers = (gui as unknown as AnyGui).__controllers
    for (const ctrl of [boxCtrl, sliderCtrl]) {
      const li = (ctrl as unknown as { __li?: HTMLElement }).__li
      li?.parentNode?.removeChild(li)
      const idx = controllers.indexOf(ctrl)
      if (idx >= 0) controllers.splice(idx, 1)
    }
  }
})()

// Add touch support for dat.gui number field scrubbing.
// dat.gui's NumberControllerBox listens for mousedown on the input then
// mousemove/mouseup on window — so we synthesise those events directly
// rather than reimplementing its step/clamp logic ourselves.
//
// iOS-specific design:
//  - touchstart is non-passive + preventDefault so iOS doesn't immediately focus
//    the input (which would trigger the keyboard to slide up and cancel the touch
//    sequence before touchmove ever fires)
//  - on a short tap with no drag, we programmatically focus+select from touchend
//    (iOS still allows focus() from a touchend user-gesture handler)
//  - a CSS rule overrides dat.gui's -webkit-user-select:none so text entry works
//    once the input is focused
let touchDragStylesAdded = false
const addTouchDragSupport = () => {
  if (touchDragStylesAdded) return
  touchDragStylesAdded = true

  // dat.gui sets user-select:none on .dg; iOS inherits this into <input> children,
  // preventing text entry even when focused. Override it here.
  const style = document.createElement('style')
  style.textContent = `.dg input[type=text] { -webkit-user-select: text !important; user-select: text !important; }`
  document.head.appendChild(style)

  const DRAG_THRESHOLD_PX = 6
  let touchTarget: HTMLInputElement | null = null
  let touchStartY = 0
  let dragging = false

  const isDatGuiNumberInput = (el: HTMLElement) =>
    el.tagName === 'INPUT' &&
    el.getAttribute('type') === 'text' &&
    !!el.closest('.dg.main')

  // Track when the user is actively typing so patchDatGuiUpdateDisplay only
  // skips updateDisplay() during actual edits, not just while focused.
  // This prevents audio-driven updates from being blocked on iOS where an input
  // can remain document.activeElement long after the keyboard is dismissed.
  document.addEventListener('input', e => {
    const target = e.target as HTMLElement
    if (isDatGuiNumberInput(target)) (target as HTMLInputElement).dataset.userEditing = '1'
  }, { capture: true })
  document.addEventListener('blur', e => {
    const target = e.target as HTMLElement
    if (isDatGuiNumberInput(target)) delete (target as HTMLInputElement).dataset.userEditing
  }, { capture: true })

  document.addEventListener('touchstart', e => {
    const target = e.target as HTMLElement
    if (!isDatGuiNumberInput(target)) return
    touchTarget = target as HTMLInputElement
    touchStartY = e.touches[0].clientY
    dragging = false
    // Prevent iOS from immediately focusing the input so the keyboard doesn't
    // slide up and cause iOS to cancel the touch sequence before touchmove fires.
    // We manually focus on tap-end below.
    e.preventDefault()
  // capture:true so this fires before setupGUI's stopPropagation on .dg.main,
  // which would otherwise block this handler entirely on iOS
  }, { passive: false, capture: true })

  document.addEventListener('touchmove', e => {
    if (!touchTarget) return
    const touch = e.touches[0]
    const deltaY = Math.abs(touch.clientY - touchStartY)

    if (!dragging) {
      if (deltaY < DRAG_THRESHOLD_PX) return
      dragging = true
      touchTarget.dispatchEvent(new MouseEvent('mousedown', {
        bubbles: true, cancelable: true,
        clientX: touch.clientX, clientY: touchStartY,
      }))
    }

    window.dispatchEvent(new MouseEvent('mousemove', {
      bubbles: true, cancelable: true,
      clientX: touch.clientX, clientY: touch.clientY,
    }))

    e.preventDefault()
  }, { passive: false })

  document.addEventListener('touchend', () => {
    if (!touchTarget) return
    if (dragging) {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }))
    } else {
      // Short tap — activate the input for text entry.
      // click() triggers the browser's full activation sequence (focus + cursor
      // placement + keyboard routing), which focus() alone skips on iOS after
      // a touchstart.preventDefault(). select() pre-selects the value so the
      // user can type a replacement immediately.
      const input = touchTarget
      input.click()
      input.select()
    }
    touchTarget = null
    dragging = false
  })

  document.addEventListener('touchcancel', () => {
    if (dragging) window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }))
    touchTarget = null
    dragging = false
  })
}

// Three.js Blend Mode Presets
// Maps blend mode names to Three.js constants and WebGL equation values
// Equation: 100=Add, 101=Subtract, 102=ReverseSubtract, 103=Min, 104=Max
// Factors: 200=Zero, 201=One, 202=SrcColor, 203=OneMinusSrcColor, 204=SrcAlpha,
//          205=OneMinusSrcAlpha, 206=DstAlpha, 207=OneMinusDstAlpha, 208=DstColor, 209=OneMinusDstColor
export const blendModePresets = {
  None: { threeMode: 0, equation: 100, src: 201, dst: 200 }, // NoBlending
  Normal: { threeMode: 1, equation: 100, src: 204, dst: 205 }, // NormalBlending: Add, SrcAlpha, OneMinusSrcAlpha
  Additive: { threeMode: 2, equation: 100, src: 201, dst: 201 }, // AdditiveBlending: Add, One, One
  Subtractive: { threeMode: 3, equation: 102, src: 201, dst: 201 }, // SubtractiveBlending: ReverseSubtract, One, One
  Multiply: { threeMode: 4, equation: 100, src: 208, dst: 200 }, // MultiplyBlending: Add, DstColor, Zero
  Screen: { threeMode: 5, equation: 100, src: 201, dst: 209 }, // CustomBlending: Add, One, OneMinusSrcColor
  Darken: { threeMode: 5, equation: 103, src: 201, dst: 201 }, // CustomBlending: Min, One, One
  Lighten: { threeMode: 5, equation: 104, src: 201, dst: 201 }, // CustomBlending: Max, One, One
  Difference: { threeMode: 5, equation: 102, src: 201, dst: 201 }, // CustomBlending: ReverseSubtract, One, One (approximation)
  Custom: { threeMode: 5, equation: 100, src: 204, dst: 205 }, // CustomBlending: user-defined
}

// Name mappings for numeric WebGL constants
export const blendEquationNames: Record<number, string> = {
  100: 'AddEquation',
  101: 'SubtractEquation',
  102: 'ReverseSubtractEquation',
  103: 'MinEquation',
  104: 'MaxEquation',
}

export const blendFactorNames: Record<number, string> = {
  200: 'ZeroFactor',
  201: 'OneFactor',
  202: 'SrcColorFactor',
  203: 'OneMinusSrcColorFactor',
  204: 'SrcAlphaFactor',
  205: 'OneMinusSrcAlphaFactor',
  206: 'DstAlphaFactor',
  207: 'OneMinusDstAlphaFactor',
  208: 'DstColorFactor',
  209: 'OneMinusDstColorFactor',
  210: 'SrcAlphaSaturateFactor',
}

export interface GUIControls {
  // Canvas controls
  canvasResolution: string
  screenSize: string
  canvasScale: number

  // Interaction target — which element the mouse/touch controls.
  // Replaces the old binary interactionMode; radio buttons in each section's
  // titlebar select the active target.
  interactionTarget:
    | 'env-affine'
    | 'env-trackball'
    | 'wave-affine'
    | 'wave-trackball'
    | 'wave-trail'
    | 'seed-affine'

  // Wave controls
  waveMode: 'circle' | 'spirowave' | 'spirowave3d' | 'spirowave3dplus' | 'trail'
  spiromotion: boolean
  waveSpiromotionRadius1: number
  waveSpiromotionRadius2: number
  waveSpiromotionSpeed1: number
  waveSpiromotionSpeed2: number
  waveSpiromotionAngle1: number // live-sync only, not in snapshots
  waveSpiromotionAngle2: number // live-sync only, not in snapshots
  particleSpiromotionAngle1: number // live-sync only, not in snapshots
  particleSpiromotionAngle2: number // live-sync only, not in snapshots
  spiroAngle1: number // live-sync only, not in snapshots
  spiroAngle2: number // live-sync only, not in snapshots
  spiroHueAccum: number // live-sync only, not in snapshots
  trailSize: number
  trailFadeTime: number
  trailInputEnabled: boolean
  waveVisible: boolean
  waveOnTop: boolean
  waveLayer: number
  waveX: number
  waveY: number
  waveRotation: number
  waveScale: number
  waveZ: number
  waveopacity: number
  amplify: number
  huedrift: number
  waveHueShift: number // accumulated hue offset (not shown in GUI, party-synced)
  thickness: number
  waveRadius: number
  waveSeamBlend: number
  spiroRadius1: number
  spiroRadius2: number
  spiroAngleInc1: number
  spiroAngleInc2: number
  spiroAngle1Drift: number
  spiroAngle2Drift: number
  spiroDriftCubic: boolean
  spiroPhaseLock: boolean
  spiroDrawCount: number
  spiroHueCycle: number
  waveRepetitions: number
  spiro3dAngle1: number // live-sync only, not in snapshots
  spiro3dAngle2: number // live-sync only, not in snapshots
  spiro3dAngle3: number // live-sync only, not in snapshots
  spiro3dRadius1: number
  spiro3dRadius2: number
  spiro3dRadius3: number
  spiro3dAngleInc1: number
  spiro3dAngleInc2: number
  spiro3dAngleInc3: number
  spiro3dAngle1Drift: number
  spiro3dAngle2Drift: number
  spiro3dAngle3Drift: number
  spiroAngleMult: number
  spiro3dAngleMult: number
  spiro3dQuatDriftX: number // Quaternion drift around X axis (trackball)
  spiro3dQuatDriftY: number // Quaternion drift around Y axis (trackball)
  particlesVisible: boolean
  particlesOnTop: boolean
  particleLayer: number
  particlesSpiromotion: boolean
  particleSpiromotionRadius1: number
  particleSpiromotionRadius2: number
  particleSpiromotionSpeed1: number
  particleSpiromotionSpeed2: number
  particleCount: number
  particleLifetime: number
  particleSpawnRate: number
  particleSize: number
  particleSpeed: number
  particleColorVariance: number
  particleSizeVariance: number
  particleAudioEnabled: boolean
  particleAudioBirthGain: number
  particleAudioBirthDecay: number
  particleAudioPulseGain: number
  particleTurbFriction: number
  particleTurbFrequency: number
  particleTurbAmplitude: number
  particleTurbOctaves: number
  particleTurbLacunarity: number
  particleTurbGain: number
  particleBloomThreshold: number
  particleBloomStrength: number
  particleBloomRadius: number
  bloomEnabled: boolean

  // Layer controls
  bgBlend: string
  bgColor: string // '#rrggbbaa' — solid background color with alpha
  bgColorHue: number
  bgColorSat: number
  bgColorLit: number
  bgColorAlpha: number
  bgvideopacity: number
  bgopacity: number
  mixClearEnabled: boolean // true = standard clear each frame; false = accumulation mode
  mixClearColor: string // color faded toward in accumulation mode
  mixClearAlpha: number // 0 = no fade (full accumulation), 1 = full replacement per frame
  waveColor: string
  waveColorHue: number
  waveColorSat: number
  waveColorLit: number
  waveColorAlpha: number
  particleColor: string
  particleColorHue: number
  particleColorSat: number
  particleColorLit: number
  particleColorAlpha: number
  seedImageColor: string
  seedImageColorHue: number
  seedImageColorSat: number
  seedImageColorLit: number
  seedImageColorAlpha: number
  seedImageFollowHueDrift: boolean
  seedopacity: number
  videoOnTop: boolean
  seedImageLayer: number
  seedMask: boolean
  seedBrightness: number
  seedContrast: number
  seedLumaMask: boolean
  seedLumaMaskInvert: boolean
  seedLumaGamma: number
  seedLumaBlackPoint: number
  seedLumaWhitePoint: number

  // Feedback controls
  vertexJitterEnabled: boolean
  feedbackopacity: number
  fbBrightness: number
  fbContrast: number
  fbHue: number
  fbSaturation: number
  lumaMask: boolean
  lumaMaskInvert: boolean
  lumaGamma: number
  lumaBlackPoint: number
  lumaWhitePoint: number
  feedbackNegative: boolean
  fbGamma: number
  fbBlendMode: string // Changed from number to string for named presets
  fbBlendEquation: number
  fbBlendSrc: number
  fbBlendDst: number
  fbBlendEquationLabel: string // Dynamic label showing equation name
  fbBlendSrcLabel: string // Dynamic label showing src factor name
  fbBlendDstLabel: string // Dynamic label showing dst factor name

  // Seed Image
  seedImageVisible: boolean
  seedImagePreset: string
  seedImageUrl: string
  seedImageOpacity: number
  seedImageGifFps: number

  // Camera
  cameraEnabled: boolean
  camera: string
  cameraZ: number
  videoScale: number
  seedImageX: number
  seedImageY: number
  seedImageRotation: number // Affine-gesture-driven rotation in degrees
  seedImageScale: number // Affine-gesture-driven uniform scale multiplier

  // Audio
  audioEnabled: boolean
  audioInput: string
  fftSize: number

  // Troubleshoot
  showEvents: boolean

  // Envelope controls (per feedback plane)
  env0AmbientRotation: number
  env0QuatDriftX: number // Quaternion drift around X axis
  env0QuatDriftY: number // Quaternion drift around Y axis
  env0Rotation: number // Gesture rotation in degrees
  env0Scale: number // Gesture uniform scale
  env0PositionX: number // Gesture translateX pixels
  env0PositionY: number // Gesture translateY pixels
  env0ScaleX: number
  env0ScaleY: number
  env0ZPosition: number
  env0UseGLB: boolean
  env1AmbientRotation: number
  env1QuatDriftX: number // Quaternion drift around X axis
  env1QuatDriftY: number // Quaternion drift around Y axis
  env1Rotation: number // Gesture rotation in degrees
  env1Scale: number // Gesture uniform scale
  env1PositionX: number // Gesture translateX pixels
  env1PositionY: number // Gesture translateY pixels
  env1ScaleX: number
  env1ScaleY: number
  env1ZPosition: number
  env1UseGLB: boolean

  // Global envelope controls
  showEnvelopeBorders: boolean
  envelopeBorderOpacity: number
  driftFriction: number
  bounceRadius: number

  // Beat sync controls
  beatSyncEnabled: boolean
  beatsPerAdvance: number
  bpmDisplay: number // Read-only display
  beatThreshold: number
  transitionTime: number // Snapshot transition duration in seconds

  // Party sync display (read-only)
  partyUsers: number
  partyLocks: string

  // Party voice + chat + sync
  partyAudioHost: boolean
  partyPeerAudio: boolean
  partyMicrophone: boolean
  partyShareUsername: boolean
  partyUsername: string

  // Strobe guard controls
  strobeGuardEnabled: boolean
  strobeGuardHueEnabled: boolean
  strobeGuardExposure: number
  strobeGuardLuminanceDelta: number
  fps: number
  strobeGuardHueCyclingHz: number
  strobeGuardEffectiveHueDrift: number
  strobeGuardEffectiveFbHue: number
  strobeGuardEffectiveFeedbackOpacity: number

  // Auto iris controls
  autoIrisEnabled: boolean
  autoIrisTarget: number
  autoIrisGamma: number

  // Palette remap controls
  paletteRemapEnabled: boolean
  palettePreset: string
  paletteBlend: number
  paletteHueOffset: number
  paletteHueOffsetDrift: number
  paletteAr: number
  paletteAg: number
  paletteAb: number
  paletteBr: number
  paletteBg: number
  paletteBb: number
  paletteCr: number
  paletteCg: number
  paletteCb: number
  paletteDr: number
  paletteDg: number
  paletteDb: number
}

const PERSIST_KEY = 'touchfractal-state'
const FOLDER_STATES_KEY = 'touchfractal-folder-states'
const PERSIST_SKIP = new Set<keyof GUIControls>([
  // Accumulated animation state — meaningless across sessions
  'waveHueShift',
  'spiroHueAccum',
  'waveSpiromotionAngle1',
  'waveSpiromotionAngle2',
  'particleSpiromotionAngle1',
  'particleSpiromotionAngle2',
  'spiroAngle1',
  'spiroAngle2',
  'spiro3dAngle1',
  'spiro3dAngle2',
  'spiro3dAngle3',
  // Read-only display labels (derived, never user-set)
  'fbBlendEquationLabel',
  'fbBlendSrcLabel',
  'fbBlendDstLabel',
  'bpmDisplay',
  // Party sync display (server-driven, read-only)
  'partyUsers',
  'partyLocks',
  // Already persisted under their own keys by App.vue
  'partyUsername',
  'partyShareUsername',
  // AffineGesture-driven — always reset to 0 by the gesture's init emission;
  // persisting them causes a visible jitter before the gesture resets them
  'waveX',
  'waveY',
  'seedImageX',
  'seedImageY',
  // Debug-only
  'showEvents',
])

function loadPersistedState(): Partial<GUIControls> {
  try {
    const raw = localStorage.getItem(PERSIST_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Partial<GUIControls>
    for (const k of PERSIST_SKIP) delete parsed[k]
    return parsed
  } catch {
    return {}
  }
}

function saveFolderStates(g: dat.GUI): void {
  const states: Record<string, boolean> = {}
  function walk(folder: dat.GUI, prefix: string) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const [name, child] of Object.entries((folder as any).__folders ?? {})) {
      const key = prefix ? `${prefix}>${name}` : name
      states[key] = (child as dat.GUI).closed
      walk(child as dat.GUI, key)
    }
  }
  walk(g, '')
  localStorage.setItem(FOLDER_STATES_KEY, JSON.stringify(states))
}

function restoreFolderStates(g: dat.GUI): void {
  const raw = localStorage.getItem(FOLDER_STATES_KEY)
  if (!raw) return
  let states: Record<string, boolean>
  try {
    states = JSON.parse(raw) as Record<string, boolean>
  } catch {
    return
  }
  function walk(folder: dat.GUI, prefix: string) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const [name, child] of Object.entries((folder as any).__folders ?? {})) {
      const key = prefix ? `${prefix}>${name}` : name
      if (key in states) {
        if (states[key]) (child as dat.GUI).close()
        else (child as dat.GUI).open()
      }
      walk(child as dat.GUI, key)
    }
  }
  walk(g, '')
}

export function useGUI() {
  const gui = ref<dat.GUI | null>(null)
  const audiomatic = useAudiomatic()

  // Callback registered by FractalScene to open the AudiomaticPopup for a control or param binding
  type AudiomaticAnyBinding =
    | AudiomaticBinding
    | AudiomaticScaleBinding
    | AudiomaticControlBinding
    | AudiomaticBooleanBinding

  let audiomaticLabelOpenerFn:
    | ((
        label: string,
        binding: AudiomaticAnyBinding,
        anchorEl: HTMLElement,
        gainMax?: number,
        analyser?: AnalyserNode | null,
        controlKey?: string,
      ) => void)
    | null = null

  const registerAudiomaticLabelOpener = (
    fn: (
      label: string,
      binding: AudiomaticAnyBinding,
      anchorEl: HTMLElement,
      gainMax?: number,
      analyser?: AnalyserNode | null,
      controlKey?: string,
    ) => void,
  ) => {
    audiomaticLabelOpenerFn = fn
  }

  // Store callbacks so they can be triggered programmatically
  let storedCallbacks: Partial<
    Record<keyof GUIControls, (value: any) => void>
  > | null = null

  // Shape keys folders and controllers (per envelope)
  const shapeKeyFolders: Record<string, dat.GUI | null> = {
    env0: null,
    env1: null,
  }
  const shapeKeyControllers: Record<string, dat.GUIController[]> = {
    env0: [],
    env1: [],
  }
  const shapeKeyValues = ref<Record<string, Record<string, number>>>({
    env0: {},
    env1: {},
  })
  const shapeKeyCallbacks: Record<
    string,
    ((index: number, value: number) => void) | null
  > = { env0: null, env1: null }

  const getDefaultControls = (): GUIControls => ({
    canvasResolution: '1024x1024',
    screenSize: 'actual size',
    canvasScale: 100,

    waveMode: 'circle' as const,
    spiromotion: false,
    waveSpiromotionRadius1: 200,
    waveSpiromotionRadius2: 100,
    waveSpiromotionSpeed1: 0.1,
    waveSpiromotionSpeed2: 0.3,
    waveSpiromotionAngle1: 0,
    waveSpiromotionAngle2: 0,
    particleSpiromotionAngle1: 0,
    particleSpiromotionAngle2: 0,
    spiroAngle1: 0,
    spiroAngle2: 0,
    spiroHueAccum: 0,
    trailSize: 2048,
    trailFadeTime: 10,
    trailInputEnabled: false,
    waveVisible: true,

    waveOnTop: true,
    waveLayer: 2,
    waveX: 0,
    waveY: 0,
    waveRotation: 0,
    waveScale: 1,
    waveZ: 0.25,
    waveopacity: 1,
    amplify: 6,
    huedrift: 0,
    waveHueShift: 0,
    thickness: 1,
    waveRadius: 200,
    waveSeamBlend: 90,
    spiroRadius1: 200,
    spiroRadius2: 100,
    spiroAngleInc1: 1,
    spiroAngleInc2: 3,
    spiroAngle1Drift: 0,
    spiroAngle2Drift: 0,
    spiroDriftCubic: false,
    spiroPhaseLock: false,
    spiroDrawCount: 2048,
    spiroHueCycle: 0,
    waveRepetitions: 1,
    spiro3dAngle1: 0,
    spiro3dAngle2: 0,
    spiro3dAngle3: 0,
    spiro3dRadius1: 200,
    spiro3dRadius2: 100,
    spiro3dRadius3: 50,
    spiro3dAngleInc1: 1,
    spiro3dAngleInc2: 3,
    spiro3dAngleInc3: 0.5,
    spiro3dAngle1Drift: 0,
    spiro3dAngle2Drift: 0,
    spiro3dAngle3Drift: 0,
    spiroAngleMult: 1,
    spiro3dAngleMult: 1,
    spiro3dQuatDriftX: 0,
    spiro3dQuatDriftY: 0,
    particlesVisible: false,
    particlesOnTop: false,
    particleLayer: 3,
    particlesSpiromotion: false,
    particleSpiromotionRadius1: 200,
    particleSpiromotionRadius2: 100,
    particleSpiromotionSpeed1: 0.1,
    particleSpiromotionSpeed2: 0.3,
    particleCount: 1000,
    particleLifetime: 3,
    particleSpawnRate: 15,
    particleSize: 8,
    particleSpeed: 1,
    particleColorVariance: 0,
    particleSizeVariance: 0,
    particleAudioEnabled: false,
    particleAudioBirthGain: 1,
    particleAudioBirthDecay: 3,
    particleAudioPulseGain: 0,
    particleTurbFriction: 0.97,
    particleTurbFrequency: 1.0,
    particleTurbAmplitude: 0.5,
    particleTurbOctaves: 4,
    particleTurbLacunarity: 2.0,
    particleTurbGain: 0.5,
    particleBloomThreshold: 0.1,
    particleBloomStrength: 0,
    particleBloomRadius: 0.85,
    bloomEnabled: false,

    bgBlend: 'none',
    bgColor: '#000000ff',
    bgColorHue: 0,
    bgColorSat: 0,
    bgColorLit: 0,
    bgColorAlpha: 0,
    bgvideopacity: 0,
    bgopacity: 0,
    mixClearEnabled: true,
    mixClearColor: '#000000',
    mixClearAlpha: 0,
    waveColor: '#ff0000',
    waveColorHue: 0,
    waveColorSat: 1,
    waveColorLit: 0.5,
    waveColorAlpha: 1,
    particleColor: '#ff0000',
    particleColorHue: 0,
    particleColorSat: 1,
    particleColorLit: 0.5,
    particleColorAlpha: 1,
    seedImageColor: '#ff000000',
    seedImageColorHue: 0,
    seedImageColorSat: 1,
    seedImageColorLit: 0.5,
    seedImageColorAlpha: 0,
    seedImageFollowHueDrift: false,
    seedopacity: 1,
    videoOnTop: false,
    seedImageLayer: 1,
    seedMask: true,

    vertexJitterEnabled: false,
    seedBrightness: 0,
    seedContrast: 0,
    seedLumaMask: false,
    seedLumaMaskInvert: false,
    seedLumaGamma: 1.0,
    seedLumaBlackPoint: 0,
    seedLumaWhitePoint: 1,

    feedbackopacity: 0.95,
    fbBrightness: 0,
    fbContrast: 0,
    fbHue: 0,
    fbSaturation: 0,
    lumaMask: false,
    lumaMaskInvert: false,
    lumaGamma: 1.0,
    lumaBlackPoint: 0,
    lumaWhitePoint: 1,
    feedbackNegative: false,
    fbGamma: 1,
    fbBlendMode: 'Normal',
    fbBlendEquation: 100,
    fbBlendSrc: 204,
    fbBlendDst: 205,
    fbBlendEquationLabel: 'AddEquation',
    fbBlendSrcLabel: 'SrcAlphaFactor',
    fbBlendDstLabel: 'OneMinusSrcAlphaFactor',

    seedImageVisible: true,
    seedImagePreset: '',
    seedImageUrl: '',
    seedImageOpacity: 1,
    seedImageGifFps: 0,

    cameraEnabled: false,
    camera: '',
    cameraZ: 0,
    videoScale: 100,
    seedImageX: 0,
    seedImageY: 0,
    seedImageRotation: 0,
    seedImageScale: 1,

    audioEnabled: true,
    audioInput: '',
    fftSize: 2048,

    showEvents: false,

    interactionTarget: 'env-affine' as GUIControls['interactionTarget'],
    env0AmbientRotation: 0,
    env0QuatDriftX: 0,
    env0QuatDriftY: 0,
    env0Rotation: 0,
    env0Scale: 1,
    env0PositionX: 0,
    env0PositionY: 0,
    env0ScaleX: 1,
    env0ScaleY: 1,
    env0ZPosition: 0,
    env0UseGLB: false,
    env1AmbientRotation: 0,
    env1QuatDriftX: 0,
    env1QuatDriftY: 0,
    env1Rotation: 0,
    env1Scale: 1,
    env1PositionX: 0,
    env1PositionY: 0,
    env1ScaleX: 1,
    env1ScaleY: 1,
    env1ZPosition: 0,
    env1UseGLB: false,

    showEnvelopeBorders: false,
    envelopeBorderOpacity: 0.5,
    driftFriction: 0.25,
    bounceRadius: 500,

    beatSyncEnabled: false,
    beatsPerAdvance: 4,
    bpmDisplay: 0,
    beatThreshold: 1.2,
    transitionTime: 1.0,

    partyUsers: 0,
    partyLocks: 'none',
    partyAudioHost: false,
    partyPeerAudio: false,
    partyMicrophone: false,
    partyShareUsername: false,
    partyUsername: '',

    strobeGuardEnabled: true,
    strobeGuardHueEnabled: false,
    strobeGuardExposure: 1.0,
    strobeGuardLuminanceDelta: 0,
    fps: 0,
    strobeGuardHueCyclingHz: 0,
    strobeGuardEffectiveHueDrift: 0,
    strobeGuardEffectiveFbHue: 0,
    strobeGuardEffectiveFeedbackOpacity: 0.95,

    autoIrisEnabled: false,
    autoIrisTarget: 0.5,
    autoIrisGamma: 1.0,

    paletteRemapEnabled: false,
    palettePreset: 'rainbow',
    paletteBlend: 1.0,
    paletteHueOffset: 0.0,
    paletteHueOffsetDrift: 0.0,
    paletteAr: 0.5,
    paletteAg: 0.5,
    paletteAb: 0.5,
    paletteBr: 0.5,
    paletteBg: 0.5,
    paletteBb: 0.5,
    paletteCr: 1.0,
    paletteCg: 1.0,
    paletteCb: 1.0,
    paletteDr: 0.0,
    paletteDg: 0.333,
    paletteDb: 0.667,
  })

  const controls = ref<GUIControls>({
    ...getDefaultControls(),
    ...loadPersistedState(),
  })

  // Beat indicator element (created in setupGUI, flashed from outside)
  let beatIndicatorEl: HTMLElement | null = null
  let beatIndicatorTimeout: ReturnType<typeof setTimeout> | null = null

  // Strobe guard grid canvas (created in setupGUI)
  let strobeGridCanvas: HTMLCanvasElement | null = null
  let strobeGridCtx: CanvasRenderingContext2D | null = null
  // fbHue slider <li> element (grabbed in setupGUI for attenuation class toggling)
  let fbHueLi: HTMLElement | null = null
  // Seed image position sliders — held at useGUI scope so triggerCallbacks can update their range
  let seedImageXCtrl: dat.GUIController | null = null
  let seedImageYCtrl: dat.GUIController | null = null

  const updateStrobeGuardDisplay = (
    luminance: Float32Array | null,
    gridSize: number,
    avgDelta: number,
    exposure: number,
    hueCyclingHz = 0,
  ) => {
    // Draw 7x7 grid onto canvas
    if (strobeGridCanvas && strobeGridCtx && luminance) {
      const imageData = strobeGridCtx.createImageData(gridSize, gridSize)
      for (let i = 0; i < gridSize * gridSize; i++) {
        const v = Math.round(luminance[i] * 255)
        const off = i * 4
        imageData.data[off] = v
        imageData.data[off + 1] = v
        imageData.data[off + 2] = v
        imageData.data[off + 3] = 255
      }
      strobeGridCtx.putImageData(imageData, 0, 0)
    }
    // Update read-only control values (dat.gui .listen() picks them up)
    controls.value.strobeGuardLuminanceDelta = avgDelta
    controls.value.strobeGuardHueCyclingHz =
      Math.round(hueCyclingHz * 100) / 100
    // Don't fight the user's drag — skip auto-update while dragging
    if (!isExposureDragging) {
      controls.value.strobeGuardExposure = exposure
    }
  }

  const flashBeatIndicator = () => {
    if (!beatIndicatorEl || !controls.value.beatSyncEnabled) return
    beatIndicatorEl.style.background = '#fff'
    if (beatIndicatorTimeout) clearTimeout(beatIndicatorTimeout)
    beatIndicatorTimeout = setTimeout(() => {
      if (beatIndicatorEl) beatIndicatorEl.style.background = 'transparent'
      beatIndicatorTimeout = null
    }, 50)
  }

  // Optional callback for when any control changes (for party sync broadcasting)
  let onControlChangeCallback:
    | ((key: string, value: unknown, immediate: boolean) => void)
    | null = null

  // Set the onControlChange callback
  const setOnControlChange = (
    callback:
      | ((key: string, value: unknown, immediate: boolean) => void)
      | null,
  ) => {
    onControlChangeCallback = callback
  }

  // Set the strobe exposure override function (from useStrobeGuard)
  const setStrobeExposureOverride = (
    fn: ((value: number | null) => void) | null,
  ) => {
    strobeExposureOverrideFn = fn
  }

  // Set auto iris callbacks (from useAutoIris)
  const setAutoIrisCallbacks = (callbacks: {
    setEnabled: (v: boolean) => void
    setTargetLuminance: (v: number) => void
  }) => {
    autoIrisSetEnabledFn = callbacks.setEnabled
    autoIrisSetTargetFn = callbacks.setTargetLuminance
  }

  // Update auto iris gamma display (called from render loop)
  const updateAutoIrisDisplay = (gamma: number) => {
    controls.value.autoIrisGamma = gamma
  }

  // Color fbHue slider red when strobe guard is attenuating it, blue when not
  const setFbHueAttenuating = (active: boolean) => {
    fbHueLi?.classList.toggle('fb-hue-guard-active', active)
  }

  // --- Party Chat ---
  let onAudioHostChangeCb: ((enabled: boolean) => void) | null = null
  let onPeerAudioChangeCb: ((enabled: boolean) => void) | null = null
  let onMicrophoneChangeCb: ((enabled: boolean) => void) | null = null
  let onShareUsernameChangeCb: ((enabled: boolean) => void) | null = null
  let onUsernameChangeCb: ((username: string) => void) | null = null
  let onMessageSendCb: ((text: string, toClientId?: string) => void) | null =
    null
  let chatUserListDiv: HTMLDivElement | null = null
  let chatRecipientSelect: HTMLSelectElement | null = null
  let chatMessageLog: HTMLDivElement | null = null
  let chatUsernameLi: HTMLElement | null = null
  let chatToastContainer: HTMLDivElement | null = null
  let chatStylesAdded = false
  let micJoinBtn: HTMLButtonElement | null = null
  let micMuteBtn: HTMLButtonElement | null = null
  let micLeaveBtn: HTMLButtonElement | null = null
  let micPeersSpan: HTMLSpanElement | null = null
  let onToggleMuteCb: (() => void) | null = null

  const setOnAudioHostChange = (cb: (enabled: boolean) => void) => {
    onAudioHostChangeCb = cb
  }
  const setOnPeerAudioChange = (cb: (enabled: boolean) => void) => {
    onPeerAudioChangeCb = cb
  }
  const setOnMicrophoneChange = (cb: (enabled: boolean) => void) => {
    onMicrophoneChangeCb = cb
  }
  const setOnToggleMute = (cb: () => void) => {
    onToggleMuteCb = cb
  }

  const updateVoiceUI = (
    active: boolean,
    muted: boolean,
    peerCount: number,
  ) => {
    if (!micJoinBtn) return
    micJoinBtn.style.visibility = active ? 'hidden' : 'visible'
    if (micMuteBtn) {
      micMuteBtn.style.visibility = active ? 'visible' : 'hidden'
      micMuteBtn.textContent = muted ? '🔇' : '🎙'
      micMuteBtn.style.opacity = muted ? '0.55' : '1'
    }
    if (micLeaveBtn)
      micLeaveBtn.style.visibility = active ? 'visible' : 'hidden'
    if (micPeersSpan) {
      micPeersSpan.style.visibility =
        active && peerCount > 0 ? 'visible' : 'hidden'
      micPeersSpan.textContent =
        peerCount > 0
          ? `${peerCount} peer${peerCount !== 1 ? 's' : ''}`
          : '\u00a0'
    }
  }
  const setOnShareUsernameChange = (cb: (enabled: boolean) => void) => {
    onShareUsernameChangeCb = cb
  }
  const setOnUsernameChange = (cb: (username: string) => void) => {
    onUsernameChangeCb = cb
  }
  const setOnMessageSend = (
    cb: (text: string, toClientId?: string) => void,
  ) => {
    onMessageSendCb = cb
  }

  const setSeedImageAnimated = (isAnimated: boolean) => {
    if (seedImageGifFpsLi)
      seedImageGifFpsLi.style.display = isAnimated ? '' : 'none'
  }

  const registerBgColorOpener = (fn: () => void) => {
    bgColorPickerOpener = fn
  }

  const updateBgColorSwatch = (hex8: string) => {
    if (bgColorSwatchEl) bgColorSwatchEl.style.background = hex8
  }

  const getBgColorSwatchTop = (): number | undefined =>
    bgColorSwatchEl?.getBoundingClientRect().top

  const registerMixClearColorOpener = (fn: () => void) => {
    mixClearColorPickerOpener = fn
  }
  const updateMixClearColorSwatch = (hex: string) => {
    if (mixClearColorSwatchEl) mixClearColorSwatchEl.style.background = hex
  }
  const getMixClearColorSwatchTop = (): number | undefined =>
    mixClearColorSwatchEl?.getBoundingClientRect().top

  const registerWaveColorOpener = (fn: () => void) => {
    waveColorPickerOpener = fn
  }
  const updateWaveColorSwatch = (hex: string) => {
    if (waveColorSwatchEl) waveColorSwatchEl.style.background = hex
  }
  const getWaveColorSwatchTop = (): number | undefined =>
    waveColorSwatchEl?.getBoundingClientRect().top

  const registerParticleColorOpener = (fn: () => void) => {
    particleColorPickerOpener = fn
  }
  const updateParticleColorSwatch = (hex: string) => {
    if (particleColorSwatchEl) particleColorSwatchEl.style.background = hex
  }
  const getParticleColorSwatchTop = (): number | undefined =>
    particleColorSwatchEl?.getBoundingClientRect().top

  const registerSeedImageColorOpener = (fn: () => void) => {
    seedImageColorPickerOpener = fn
  }
  const updateSeedImageColorSwatch = (hex: string) => {
    if (seedImageColorSwatchEl) seedImageColorSwatchEl.style.background = hex
  }
  const getSeedImageColorSwatchTop = (): number | undefined =>
    seedImageColorSwatchEl?.getBoundingClientRect().top

  const ensureChatStyles = () => {
    if (chatStylesAdded) return
    chatStylesAdded = true
    const style = document.createElement('style')
    style.textContent = `
      #chat-toast-container {
        position: fixed;
        top: 16px;
        left: 16px;
        z-index: 100000;
        pointer-events: none;
        display: flex;
        flex-direction: column;
        gap: 6px;
        max-width: 320px;
      }
      .chat-toast {
        background: rgba(0,0,0,0.85);
        color: #fff;
        padding: 8px 12px;
        border-radius: 6px;
        font-size: 12px;
        font-family: monospace;
        opacity: 0;
        transition: opacity 0.3s;
        word-break: break-word;
      }
      .chat-toast.visible { opacity: 1; }
      .chat-toast .chat-dm-tag { color: #ff6b9d; font-weight: bold; }
      .chat-toast .chat-sender { color: #00e5ff; font-weight: bold; }
      .dg li.cr.chat-custom-li { height: auto !important; }
      .dg .closed li.chat-custom-li { height: 0 !important; overflow: hidden !important; border: 0 !important; }
      #chat-message-log {
        max-height: 300px;
        overflow-y: auto;
        background: rgba(0,0,0,0.5);
        padding: 4px 6px;
        font-size: 10px;
        font-family: monospace;
        line-height: 1.4;
        color: #ccc;
      }
      #chat-message-log .chat-dm-tag { color: #ff6b9d; font-weight: bold; }
      #chat-message-log .chat-sender { color: #00e5ff; }
      #chat-user-list {
        font-size: 10px;
        font-family: monospace;
        color: #aaa;
        padding: 2px 4px;
        max-height: 80px;
        overflow-y: auto;
      }
      #chat-user-list .chat-user-entry {
        cursor: pointer;
        padding: 1px 2px;
      }
      #chat-user-list .chat-user-entry:hover {
        color: #fff;
        background: rgba(255,255,255,0.1);
      }
      #chat-user-list .chat-user-self {
        color: #00e5ff;
        cursor: default;
      }
      #chat-user-list .chat-user-self:hover {
        background: none;
        color: #00e5ff;
      }
      .chat-send-row {
        display: flex;
        gap: 4px;
      }
      .chat-send-row input {
        flex: 1;
        background: rgba(0,0,0,0.4);
        border: 1px solid #555;
        color: #fff;
        padding: 3px 6px;
        font-size: 11px;
        font-family: monospace;
        border-radius: 3px;
        outline: none;
      }
      .chat-send-row input:focus { border-color: #00e5ff; }
      .chat-send-row button {
        background: #00e5ff;
        color: #000;
        border: none;
        padding: 3px 8px;
        font-size: 11px;
        font-weight: bold;
        border-radius: 3px;
        cursor: pointer;
      }
      .chat-send-row button:hover { background: #00c8e0; }
      #chat-recipient-select {
        width: 100%;
        background: rgba(0,0,0,0.4);
        border: 1px solid #555;
        color: #fff;
        padding: 2px 4px;
        font-size: 10px;
        font-family: monospace;
        border-radius: 3px;
      }
    `
    document.head.appendChild(style)
  }

  const showToast = (from: string, text: string, isDirect: boolean) => {
    if (!chatToastContainer) {
      chatToastContainer = document.createElement('div')
      chatToastContainer.id = 'chat-toast-container'
      document.body.appendChild(chatToastContainer)
    }
    const toast = document.createElement('div')
    toast.className = 'chat-toast'
    toast.innerHTML = `${isDirect ? '<span class="chat-dm-tag">[DM] </span>' : ''}<span class="chat-sender">${escapeHtml(from)}:</span> ${escapeHtml(text)}`
    chatToastContainer.appendChild(toast)
    requestAnimationFrame(() => toast.classList.add('visible'))
    setTimeout(() => {
      toast.classList.remove('visible')
      setTimeout(() => toast.remove(), 300)
    }, 5000)
  }

  const escapeHtml = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

  const updateClientList = (
    clients: Array<{ id: string; username?: string }>,
    selfId: string,
  ) => {
    if (chatUserListDiv) {
      chatUserListDiv.innerHTML = clients
        .map(c => {
          const display = c.username || c.id.slice(0, 8)
          const isSelf = c.id === selfId
          return `<div class="chat-user-entry${isSelf ? ' chat-user-self' : ''}" data-client-id="${c.id}">${escapeHtml(display)}${isSelf ? ' (you)' : ''}</div>`
        })
        .join('')

      // Click to select as DM recipient
      chatUserListDiv
        .querySelectorAll('.chat-user-entry:not(.chat-user-self)')
        .forEach(el => {
          el.addEventListener('click', () => {
            const cid = (el as HTMLElement).dataset.clientId
            if (chatRecipientSelect && cid) {
              chatRecipientSelect.value = cid
            }
          })
        })
    }

    // Rebuild recipient dropdown
    if (chatRecipientSelect) {
      const currentValue = chatRecipientSelect.value
      chatRecipientSelect.innerHTML = '<option value="">everyone</option>'
      clients.forEach(c => {
        if (c.id === selfId) return
        const opt = document.createElement('option')
        opt.value = c.id
        opt.textContent = c.username || c.id.slice(0, 8)
        chatRecipientSelect!.appendChild(opt)
      })
      // Restore selection if still valid
      if (
        currentValue &&
        chatRecipientSelect.querySelector(`option[value="${currentValue}"]`)
      ) {
        chatRecipientSelect.value = currentValue
      }
    }
  }

  const addChatMessage = (from: string, text: string, isDirect: boolean) => {
    // Add to log
    if (chatMessageLog) {
      const entry = document.createElement('div')
      entry.innerHTML = `${isDirect ? '<span class="chat-dm-tag">[DM] </span>' : ''}<span class="chat-sender">${escapeHtml(from)}:</span> ${escapeHtml(text)}`
      chatMessageLog.appendChild(entry)
      chatMessageLog.scrollTop = chatMessageLog.scrollHeight
    }
    // Show toast
    showToast(from, text, isDirect)
  }

  // Factory function to create onChange handlers that also broadcast
  const makeOnChange = <K extends keyof GUIControls>(
    key: K,
    immediate = false,
  ) => {
    return (value: GUIControls[K]) => {
      storedCallbacks?.[key]?.(value)
      onControlChangeCallback?.(key, value, immediate)
    }
  }

  // Proxy updaters for non-linear sliders (called from triggerCallbacks/updateControl)
  let lumaGammaProxyUpdate: ((gamma: number) => void) | null = null
  let seedLumaGammaProxyUpdate: ((gamma: number) => void) | null = null
  // DOM elements for luma mask sub-controls (show/hide from triggerCallbacks)
  let lumaMaskInvertLi: HTMLElement | null = null
  let lumaGammaLi: HTMLElement | null = null
  let lumaBlackPointLi: HTMLElement | null = null
  let lumaWhitePointLi: HTMLElement | null = null
  // DOM elements for seed luma mask sub-controls
  let seedLumaMaskInvertLi: HTMLElement | null = null
  let seedLumaGammaLi: HTMLElement | null = null
  let seedLumaBlackPointLi: HTMLElement | null = null
  let seedLumaWhitePointLi: HTMLElement | null = null
  // Folder reference for auto-opening Video folder when camera is enabled
  let videoFolder: dat.GUI | null = null
  // Spirowave folder visibility toggler (set during setupGUI, called from triggerCallbacks)
  let setSpiroDrawCountVisible: (mode: string) => void = () => {}
  // Interaction-target radio sync (set during setupGUI, called from triggerCallbacks)
  let updateInteractionTargetRadios: () => void = () => {}
  // DOM element for gif fps slider (shown only when animated GIF is loaded)
  let seedImageGifFpsLi: HTMLElement | null = null
  // Background color swatch button (injected into Seed Layers folder)
  let bgColorSwatchEl: HTMLDivElement | null = null
  let bgColorPickerOpener: (() => void) | null = null
  // Mix clear color swatch button (injected into Seed Layers folder)
  let mixClearColorSwatchEl: HTMLDivElement | null = null
  let mixClearColorPickerOpener: (() => void) | null = null
  // Per-element color swatch buttons
  let waveColorSwatchEl: HTMLDivElement | null = null
  let waveColorPickerOpener: (() => void) | null = null
  let particleColorSwatchEl: HTMLDivElement | null = null
  let particleColorPickerOpener: (() => void) | null = null
  let seedImageColorSwatchEl: HTMLDivElement | null = null
  let seedImageColorPickerOpener: (() => void) | null = null
  // Seed luma preview canvas (shown while scrubbing sd luma gamma slider)
  let seedLumaPreviewCanvas: HTMLCanvasElement | null = null
  let seedLumaPreviewCtx: CanvasRenderingContext2D | null = null
  let seedLumaScrubbing = false

  let onAboutClick: (() => void) | null = null

  // Registry of folder toggle checkboxes and their folders, keyed by GUIControls key
  const folderToggleCheckboxes = new Map<keyof GUIControls, HTMLInputElement>()
  const folderToggleFolders = new Map<keyof GUIControls, dat.GUI>()

  // Programmatically set a folder toggle checkbox state and open/close the folder
  const setFolderToggle = (key: keyof GUIControls, value: boolean) => {
    const checkbox = folderToggleCheckboxes.get(key)
    if (checkbox) checkbox.checked = value
    const folder = folderToggleFolders.get(key)
    if (folder) {
      if (value) folder.open()
      else folder.close()
    }
  }

  // Injects a visibility checkbox into a folder's title bar.
  // The folder closes when unchecked and opens when checked (user can still close manually).
  const addFolderToggle = (
    folder: dat.GUI,
    key: keyof GUIControls,
    onChange: (value: boolean) => void,
  ) => {
    const li = folder.domElement.parentElement as HTMLElement
    const titleEl = li.querySelector('.title') as HTMLElement
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.checked = !!(controls.value[key] as boolean)
    checkbox.style.cssText =
      'margin: 0 6px 0 0; cursor: pointer; vertical-align: middle; flex-shrink: 0;'
    folderToggleCheckboxes.set(key, checkbox)
    folderToggleFolders.set(key, folder)
    // Prevent click from toggling the folder open/close
    checkbox.addEventListener('click', e => e.stopPropagation())
    checkbox.addEventListener('change', () => {
      const checked = checkbox.checked
      ;(controls.value as Record<string, unknown>)[key as string] = checked
      onChange(checked)
      if (checked) folder.open()
      else folder.close()
      if (gui.value) saveFolderStates(gui.value)
    })
    titleEl.style.cssText += '; display: flex; align-items: center;'
    titleEl.insertBefore(checkbox, titleEl.firstChild)
    // Start closed if initially unchecked
    if (!checkbox.checked) folder.close()
  }

  // Injects interaction-target radio buttons into a folder's title bar.
  const _base = import.meta.env.BASE_URL
  const _iconAffine = `${_base}assets/images/AffineTransform.svg`
  const _iconTrackball = `${_base}assets/images/TrackballTransform.svg`

  // All radios share name="interaction-target" so only one can be selected app-wide.
  // Returns the injected radio <input> elements so callers can show/hide them.
  const injectRadioGroup = (
    folder: dat.GUI,
    entries: Array<{
      value: GUIControls['interactionTarget']
      iconSrc: string
      label: string
    }>,
  ): HTMLInputElement[] => {
    const li = folder.domElement.parentElement as HTMLElement
    const titleEl = li.querySelector('.title') as HTMLElement
    if (!titleEl) return []

    const wrapper = document.createElement('span')
    wrapper.className = 'it-radios'
    wrapper.style.cssText =
      'display:inline-flex;align-items:center;gap:4px;margin-left:auto;padding-right:4px;'
    wrapper.addEventListener('click', e => e.stopPropagation())
    wrapper.addEventListener('mousedown', e => e.stopPropagation())
    wrapper.addEventListener('touchstart', e => e.stopPropagation())

    const radios: HTMLInputElement[] = []
    for (const entry of entries) {
      const label = document.createElement('label')
      label.className = 'it-radio-label'
      label.title = entry.label
      label.style.cssText =
        'display:inline-flex;align-items:center;gap:2px;cursor:pointer;'

      // Use a span with background-image so we can crop to the arrows-only
      // portion (right side) of the SVG — each SVG has a shared square on
      // the left and the unique arrows on the right; background-position:right
      // clips the left square out of view.
      const icon = document.createElement('span')
      icon.className = 'it-icon'
      icon.setAttribute('aria-label', entry.label)
      icon.style.backgroundImage = `url(${JSON.stringify(entry.iconSrc)})`

      const radio = document.createElement('input')
      radio.type = 'radio'
      radio.name = 'interaction-target'
      radio.value = entry.value
      radio.checked = controls.value.interactionTarget === entry.value
      radio.style.cssText =
        'cursor:pointer;margin:0 4px;accent-color:#aaa;zoom:1.5;'
      radio.addEventListener('change', () => {
        if (radio.checked) {
          controls.value.interactionTarget = entry.value
          makeOnChange('interactionTarget', true)(entry.value)
        }
      })
      // Toggle off: clicking the active non-default radio reverts to env-affine
      if (entry.value !== 'env-affine') {
        radio.addEventListener('click', () => {
          if (controls.value.interactionTarget === entry.value) {
            controls.value.interactionTarget = 'env-affine'
            makeOnChange('interactionTarget', true)('env-affine')
            updateInteractionTargetRadios()
          }
        })
      }

      label.appendChild(icon)
      label.appendChild(radio)
      wrapper.appendChild(label)
      radios.push(radio)
    }

    titleEl.style.cssText += '; display: flex; align-items: center;'
    titleEl.appendChild(wrapper)
    return radios
  }

  const setupGUI = (
    callbacks?: Partial<Record<keyof GUIControls, (value: any) => void>> & {
      spiro3dTrackballReset?: (value: unknown) => void
    },
    cameraDevices?: { deviceId: string; label: string }[],
    currentCameraId?: string,
    audioInputDevices?: { deviceId: string; label: string }[],
    currentAudioInputId?: string,
    aboutClickCallback?: () => void,
    isPartyMode?: boolean,
    onJoinParty?: (roomId: string) => void,
  ) => {
    onAboutClick = aboutClickCallback ?? null
    // Store callbacks for programmatic triggering
    if (callbacks) {
      storedCallbacks = callbacks
    }

    if (gui.value) {
      gui.value.destroy()
    } else {
      // HMR case: gui ref is a fresh null (new module instance) so destroy() was
      // skipped, but the singleton autoPlaceContainer (.dg.ac) still holds a stale
      // .dg.main from the previous useGUI instance. Clear it so the new GUI is the
      // only child — the container stays in the DOM wherever it was reparented.
      const ac = document.querySelector('.dg.ac')
      if (ac) Array.from(ac.children).forEach(child => ac.removeChild(child))
    }

    const guiInstance = new dat.GUI()
    gui.value = guiInstance

    // Patch NumberControllerBox and NumberControllerSlider prototypes so that
    // updateDisplay() — called every ~65ms by dat.gui's .listen() interval —
    // skips overwriting the input value while the user is actively editing it.
    // We access the prototypes via temporary controllers, then remove them.
    // The done-flag ensures we only patch once regardless of setupGUI call count.
    patchDatGuiUpdateDisplay(guiInstance)

    // Immediately reparent the singleton autoPlaceContainer (.dg.ac) into the
    // registered zone. closest() traverses up from domElement so it finds the
    // container even when it is currently detached from the live document.
    if (_datGuiZone) {
      const ac = guiInstance.domElement.closest('.dg.ac') as HTMLElement | null
      if (ac && ac.parentElement !== _datGuiZone) {
        ac.parentElement?.removeChild(ac)
        _datGuiZone.appendChild(ac)
        requestAnimationFrame(() => {
          if (_datGuiZone) {
            const w = ac.offsetWidth
            if (w > 0) _datGuiZone.style.width = `${w}px`
          }
        })
      }
    }

    // Stop "down" events on the GUI panel from bubbling to document-level gesture handlers
    // on underlying elements (e.g. AffineGesture). We stop only down events — "up" events
    // must still reach window so dat.GUI's own slider-release handlers keep working.
    const guiContainer = guiInstance.domElement.closest(
      '.dg.main',
    ) as HTMLElement | null
    if (guiContainer) {
      const stopDown = (e: Event) => e.stopPropagation()
      guiContainer.addEventListener('mousedown', stopDown)
      guiContainer.addEventListener('touchstart', stopDown, { passive: true })
      guiContainer.addEventListener('pointerdown', stopDown)
    }

    // Use the hardcoded initial values for click-to-reset on labels
    // (controls.value may have been mutated by snapshot/party sync before GUI setup)
    const defaults = getDefaultControls()
    // Build display label for an audiomatic param (env0→env1, env1→env2, camelCase→words)
    const audiomaticParamDisplayLabel = (paramKey: AudiomaticParam): string =>
      paramKey
        .replace(/^env0/, 'env1 ')
        .replace(/^env1/, 'env2 ')
        .replace(/([A-Z])/g, c => ' ' + c)
        .replace(/\s+/g, ' ')
        .trim()

    const addLabelReset = <K extends keyof GUIControls>(
      ctrl: dat.GUIController,
      key: K,
      neutral?: GUIControls[K],
      audiomaticParamKey?: AudiomaticParam,
    ) => {
      const label = ctrl.domElement
        .closest('li')
        ?.querySelector('.property-name') as HTMLElement | null
      if (!label) return
      label.style.cursor = 'pointer'
      const resetValue = neutral !== undefined ? neutral : defaults[key]
      const reset = (e: Event) => {
        e.preventDefault()
        controls.value[key] = resetValue
        ctrl.updateDisplay()
        makeOnChange(key)(resetValue)
        // If this control has an active audiomatic binding, update the base so delta
        // mode accumulates from the reset position rather than immediately snapping back.
        audiomatic.updateControlBase(key as string, resetValue as number)
      }

      // Single-click/tap: open audiomatic popup (debounced to avoid firing on dblclick)
      let singleClickTimer: ReturnType<typeof setTimeout> | null = null
      const openAudiomatic = (anchorEl: HTMLElement) => {
        const binding = audiomatic.getControlBinding(key as string)
        if (!binding || !audiomaticLabelOpenerFn) return
        audiomaticLabelOpenerFn(
          label.textContent?.trim() || String(key),
          binding,
          anchorEl,
          undefined,
          undefined,
          key as string,
        )
      }

      label.addEventListener('click', (e: MouseEvent) => {
        const hasBinding = audiomaticParamKey
          ? true
          : !!audiomatic.getControlBinding(key as string)
        if (!hasBinding) return
        if (singleClickTimer) {
          clearTimeout(singleClickTimer)
          singleClickTimer = null
        }
        singleClickTimer = setTimeout(() => {
          singleClickTimer = null
          if (audiomaticParamKey) {
            if (!audiomaticLabelOpenerFn) return
            const binding = audiomatic.bindings[audiomaticParamKey]
            const gainMax = isScaleParam(audiomaticParamKey) ? 0.1 : 5
            audiomaticLabelOpenerFn(
              audiomaticParamDisplayLabel(audiomaticParamKey),
              binding,
              label,
              gainMax,
              undefined,
              audiomaticParamKey,
            )
          } else {
            openAudiomatic(label)
          }
        }, 220)
      })

      label.addEventListener('dblclick', (e: MouseEvent) => {
        if (singleClickTimer) {
          clearTimeout(singleClickTimer)
          singleClickTimer = null
        }
        reset(e)
      })

      // Touch: single tap → audiomatic popup, double tap → reset
      let lastTap = 0
      let touchStartY = 0
      label.addEventListener('touchstart', (e: TouchEvent) => {
        touchStartY = e.touches[0]?.clientY ?? 0
      }, { passive: true })
      label.addEventListener('touchend', (e: TouchEvent) => {
        // Ignore if the finger moved enough to be a scroll gesture
        const movedY = Math.abs((e.changedTouches[0]?.clientY ?? touchStartY) - touchStartY)
        if (movedY > 8) return
        const now = Date.now()
        if (now - lastTap < 300) {
          // Double tap: reset
          if (singleClickTimer) {
            clearTimeout(singleClickTimer)
            singleClickTimer = null
          }
          reset(e)
          lastTap = 0
        } else {
          lastTap = now
          // Single tap: open audiomatic (debounced)
          const hasTapBinding = audiomaticParamKey
            ? true
            : !!audiomatic.getControlBinding(key as string)
          if (hasTapBinding) {
            if (singleClickTimer) {
              clearTimeout(singleClickTimer)
              singleClickTimer = null
            }
            singleClickTimer = setTimeout(() => {
              singleClickTimer = null
              if (audiomaticParamKey) {
                if (!audiomaticLabelOpenerFn) return
                const binding = audiomatic.bindings[audiomaticParamKey]
                const gainMax = isScaleParam(audiomaticParamKey) ? 0.1 : 5
                audiomaticLabelOpenerFn(
                  audiomaticParamDisplayLabel(audiomaticParamKey),
                  binding,
                  label,
                  gainMax,
                  undefined,
                  audiomaticParamKey,
                )
              } else {
                openAudiomatic(label)
              }
            }, 220)
          }
        }
      })

      // Inject a reactive indicator dot — lights up when binding is enabled
      const dotBinding = audiomaticParamKey
        ? audiomatic.bindings[audiomaticParamKey]
        : audiomatic.getControlBinding(key as string)
      if (dotBinding) {
        const dot = document.createElement('span')
        dot.title = 'audiomatic active'
        dot.style.cssText =
          'display:inline-block;width:5px;height:5px;border-radius:50%;' +
          'background:#4CAF50;margin-left:5px;vertical-align:middle;' +
          'opacity:0;transition:opacity 0.2s;pointer-events:none;'
        label.appendChild(dot)
        watchEffect(() => {
          dot.style.opacity = dotBinding.enabled ? '1' : '0'
        })
      }
    }

    // Add touch support for fine-grained slider control on mobile/tablet
    addTouchDragSupport()

    // Set current camera in controls if provided
    if (currentCameraId) {
      controls.value.camera = currentCameraId
    }

    // Set current audio input in controls if provided
    if (currentAudioInputId) {
      controls.value.audioInput = currentAudioInputId
    }

    // CSS Blend modes for canvas
    const cssBlendModes = [
      'none',
      'normal',
      'darken',
      'multiply',
      'color-burn',
      'lighten',
      'screen',
      'color-dodge',
      'overlay',
      'soft-light',
      'hard-light',
      'difference',
      'exclusion',
      'hue',
      'saturation',
      'color',
      'luminosity',
    ]

    // Spectral folder colors — applied in order via CSS nth-of-type
    // Keep in spectral order so reordering folders preserves the rainbow
    const folderColors = [
      '#fe4362', // red
      '#ffa200', // orange
      '#d7d701', // yellow
      '#77ed00', // yellow-green
      '#00dfba', // teal
      '#00e5ff', // cyan
      '#00aaff', // blue
      '#485dfe', // indigo
      '#962cff', // purple
      '#ff00fc', // magenta
    ]

    // Style folder title with colored background and white difference-blended text
    const styleFolderTitle = (folder: dat.GUI, color: string) => {
      const title = folder.domElement.querySelector('.title') as HTMLElement
      if (title) {
        title.style.backgroundColor = color
        title.style.color = 'black'
        title.style.fontWeight = 'bold'
        title.style.fontSize = '.75rem'
        title.style.textShadow =
          '#ffffff 0px 0px 1px, #ffffff 0px 0px 4px, #ffffff 0px 0px 6px'
      }
    }

    // --- Party folder (magenta, at top) ---
    if (!isPartyMode) {
      // Not in a party — show a join prompt instead of party controls
      const party = guiInstance.addFolder('Join the Party!')
      styleFolderTitle(party, '#ff00fc')
      const titleEl = party.domElement.querySelector('.title') as HTMLElement
      if (titleEl) {
        titleEl.addEventListener(
          'click',
          e => {
            e.stopImmediatePropagation()
            const roomId = window.prompt('party', 'public')
            if (roomId !== null && roomId.trim()) {
              onJoinParty?.(roomId.trim())
            }
          },
          true,
        )
      }
    } else {
      const party = guiInstance.addFolder('Party')
      styleFolderTitle(party, '#ff00fc')

      const partyUsersCtrl = party
        .add(controls.value, 'partyUsers')
        .name('party users')
        .listen()
      partyUsersCtrl.domElement.style.pointerEvents = 'none'
      partyUsersCtrl.domElement.style.opacity = '0.7'
      const partyLocksCtrl = party
        .add(controls.value, 'partyLocks')
        .name('party locks')
        .listen()
      partyLocksCtrl.domElement.style.pointerEvents = 'none'
      partyLocksCtrl.domElement.style.opacity = '0.7'

      // Audio host toggle — this client's audio drives the party
      party
        .add(controls.value, 'partyAudioHost')
        .name('audio host')
        .onChange((value: boolean) => {
          onAudioHostChangeCb?.(value)
        })

      // Peer audio — use received voice stream as spectrum source instead of local mic
      party
        .add(controls.value, 'partyPeerAudio')
        .name('peer audio')
        .onChange((value: boolean) => {
          onPeerAudioChangeCb?.(value)
        })

      // --- Party Chat UI ---
      ensureChatStyles()

      // Share mic (voice chat) — custom button row
      const micLi = document.createElement('li')
      micLi.className = 'cr'
      micLi.style.cssText =
        'display:flex;align-items:center;padding:0 4px;gap:4px'

      const micLabel = document.createElement('span')
      micLabel.className = 'property-name'
      micLabel.textContent = 'share mic'
      micLabel.style.cssText = 'flex:0.675;color:#eee;font-size:11px'
      micLi.appendChild(micLabel)

      const micBtnRow = document.createElement('div')
      micBtnRow.style.cssText = 'display:flex;align-items:left;gap:4px'

      micJoinBtn = document.createElement('button')
      micJoinBtn.textContent = '🎙'
      micJoinBtn.title = 'Join voice chat'
      micJoinBtn.style.cssText =
        'background:none;border:none;cursor:pointer;font-size:16px;padding:1px 3px;border-radius:4px;line-height:1'
      micJoinBtn.addEventListener('click', () => onMicrophoneChangeCb?.(true))

      micMuteBtn = document.createElement('button')
      micMuteBtn.textContent = '🎙'
      micMuteBtn.title = 'Toggle mute'
      micMuteBtn.style.cssText =
        'background:none;border:none;cursor:pointer;font-size:16px;padding:1px 3px;border-radius:4px;line-height:1;visibility:hidden'
      micMuteBtn.addEventListener('click', () => onToggleMuteCb?.())

      micLeaveBtn = document.createElement('button')
      micLeaveBtn.textContent = '📵'
      micLeaveBtn.title = 'Leave voice chat'
      micLeaveBtn.style.cssText =
        'background:none;border:none;cursor:pointer;font-size:16px;padding:1px 3px;border-radius:4px;line-height:1;opacity:0.75;visibility:hidden'
      micLeaveBtn.addEventListener('click', () => onMicrophoneChangeCb?.(false))

      micPeersSpan = document.createElement('span')
      micPeersSpan.style.cssText =
        'font-size:10px;color:rgba(255,255,255,0.6);white-space:nowrap;visibility:hidden'

      micBtnRow.appendChild(micJoinBtn)
      micBtnRow.appendChild(micMuteBtn)
      micBtnRow.appendChild(micLeaveBtn)
      micBtnRow.appendChild(micPeersSpan)
      micLi.appendChild(micBtnRow)

      const partyUlEarly = (party as any).__ul as HTMLUListElement
      partyUlEarly.appendChild(micLi)

      // Share username checkbox
      const shareUsernameCtrl = party
        .add(controls.value, 'partyShareUsername')
        .name('share username')
        .onChange((value: boolean) => {
          if (chatUsernameLi) chatUsernameLi.style.display = value ? '' : 'none'
          onShareUsernameChangeCb?.(value)
        })

      // Username text input (hidden initially)
      const usernameCtrl = party
        .add(controls.value, 'partyUsername')
        .name('username')
        .onChange((value: string) => {
          onUsernameChangeCb?.(value)
        })
      chatUsernameLi = usernameCtrl.domElement.closest('li') as HTMLElement
      if (chatUsernameLi)
        chatUsernameLi.style.display = controls.value.partyShareUsername
          ? ''
          : 'none'

      // Connected users list
      const userListLi = document.createElement('li')
      userListLi.className = 'cr chat-custom-li'
      userListLi.innerHTML =
        '<div class="property-name" style="width:100%;color:#888;font-size:10px">connected:</div>'
      chatUserListDiv = document.createElement('div')
      chatUserListDiv.id = 'chat-user-list'
      chatUserListDiv.textContent = '(none)'
      userListLi.appendChild(chatUserListDiv)
      const partyUl = (party as any).__ul as HTMLUListElement
      partyUl.appendChild(userListLi)

      // Recipient dropdown
      const recipientLi = document.createElement('li')
      recipientLi.className = 'cr'
      recipientLi.innerHTML =
        '<div class="property-name" style="width:40%">send to</div>'
      const recipientC = document.createElement('div')
      recipientC.className = 'c'
      recipientC.style.width = '60%'
      chatRecipientSelect = document.createElement('select')
      chatRecipientSelect.id = 'chat-recipient-select'
      chatRecipientSelect.innerHTML = '<option value="">everyone</option>'
      recipientC.appendChild(chatRecipientSelect)
      recipientLi.appendChild(recipientC)
      partyUl.appendChild(recipientLi)

      // Message input + send button
      const messageLi = document.createElement('li')
      messageLi.className = 'cr'
      const sendRow = document.createElement('div')
      sendRow.className = 'chat-send-row'
      sendRow.style.width = '100%'
      sendRow.style.padding = '2px 0'
      const msgInput = document.createElement('input')
      msgInput.type = 'text'
      msgInput.placeholder = 'message...'
      msgInput.maxLength = 280
      const sendBtn = document.createElement('button')
      sendBtn.textContent = 'Send'
      const doSend = () => {
        const text = msgInput.value.trim()
        if (!text) return
        const toClientId = chatRecipientSelect?.value || undefined
        onMessageSendCb?.(text, toClientId)
        msgInput.value = ''
      }
      sendBtn.addEventListener('click', doSend)
      msgInput.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault()
          doSend()
        }
      })
      sendRow.appendChild(msgInput)
      sendRow.appendChild(sendBtn)
      messageLi.appendChild(sendRow)
      partyUl.appendChild(messageLi)

      // Message log
      const logLi = document.createElement('li')
      logLi.className = 'cr chat-custom-li'
      chatMessageLog = document.createElement('div')
      chatMessageLog.id = 'chat-message-log'
      logLi.appendChild(chatMessageLog)
      partyUl.appendChild(logLi)
    }

    // Info folder (about, troubleshoot, fps only)
    const info = guiInstance.addFolder('Info')
    styleFolderTitle(info, folderColors[0])
    const aboutObj = {
      about: () => {
        onAboutClick?.()
      },
    }
    const aboutCtrl = info.add(aboutObj, 'about').name('about')
    addTooltip(aboutCtrl, 'Show keyboard shortcuts and app info')
    const troubleshootCtrl = info
      .add(controls.value, 'showEvents')
      .name('troubleshoot')
      .onChange(makeOnChange('showEvents', true))
    addTooltip(troubleshootCtrl, 'Show debug data overlay')
    const fpsCtrl = info
      .add(controls.value, 'fps', 0, 120)
      .step(1)
      .name('fps')
      .listen()
    fpsCtrl.domElement.style.pointerEvents = 'none'
    fpsCtrl.domElement.style.opacity = '0.7'

    // Canvas Size folder
    const scr = guiInstance.addFolder('Canvas Size')
    styleFolderTitle(scr, folderColors[1])
    const resolutionOptions = ['1024x1024', '2048x2048']
    const resolutionCtrl = scr
      .add(controls.value, 'canvasResolution', resolutionOptions)
      .name('resolution')
      .onChange((value: boolean | number | string) => {
        callbacks?.canvasResolution?.(value)
      })
    addTooltip(resolutionCtrl, 'Internal render resolution of feedback texture')
    const screenSizeOptions = ['actual size', '100% height', '100% width']
    const resizeModeCtrl = scr
      .add(controls.value, 'screenSize', screenSizeOptions)
      .name('resize mode')
      .onChange((value: boolean | number | string) => {
        callbacks?.screenSize?.(value)
      })
    addTooltip(resizeModeCtrl, 'How canvas scales to fit the window')
    const canvasScaleCtrl = scr
      .add(controls.value, 'canvasScale', 10, 200)
      .step(1)
      .name('scale %')
      .listen()
      .onChange((value: number) => {
        const container = document.getElementById('scaledContainer')
        if (container) {
          container.style.transform = `scale(${value / 100})`
          setTimeout(() => {
            window.dispatchEvent(new CustomEvent('containerScaleChanged'))
          }, 10)
        }
      })
    addTooltip(canvasScaleCtrl, 'CSS scale of canvas (10% to 200%)')
    addLabelReset(canvasScaleCtrl, 'canvasScale')

    // Sync scale % slider whenever resize mode recomputes the transform
    window.addEventListener('containerScaleChanged', () => {
      const container = document.getElementById('scaledContainer')
      if (!container) return
      const match = container.style.transform.match(/scale\(([\d.]+)\)/)
      if (match) {
        controls.value.canvasScale = Math.round(parseFloat(match[1]) * 100)
      }
    })

    // A/V Sources folder (flat structure)
    const avSources = guiInstance.addFolder('A/V Sources')
    styleFolderTitle(avSources, folderColors[2])

    // Audio enable toggle (first)
    const audioEnabledCtrl = avSources
      .add(controls.value, 'audioEnabled')
      .name('audio on')
      .onChange((value: boolean | number | string) => {
        callbacks?.audioEnabled?.(value)
      })
    addTooltip(audioEnabledCtrl, 'Enable/disable audio input')

    // Audio source selector (second)
    if (audioInputDevices && audioInputDevices.length > 0) {
      const audioOptions: Record<string, string> = {}
      audioInputDevices.forEach(device => {
        audioOptions[device.label] = device.deviceId
      })

      const audioInputCtrl = avSources
        .add(controls.value, 'audioInput', audioOptions)
        .name('audio source')
        .onChange((value: boolean | number | string) => {
          // Selecting an audio source turns audio on
          if (value && !controls.value.audioEnabled) {
            controls.value.audioEnabled = true
            audioEnabledCtrl.updateDisplay()
            callbacks?.audioEnabled?.(true)
          }
          callbacks?.audioInput?.(value)
        })
      addTooltip(
        audioInputCtrl,
        'Choose which microphone to use for audio input',
      )
    }

    // FFT size selector — lower = less latency, less frequency resolution
    const fftSizeCtrl = avSources
      .add(controls.value, 'fftSize', { '256': 256, '512': 512, '1024': 1024, '2048': 2048, '4096': 4096 })
      .name('FFT size')
      .onChange(makeOnChange('fftSize'))
    addTooltip(fftSizeCtrl, 'Analyser FFT size — lower values reduce audio latency at the cost of frequency resolution')

    // We need to reference cameraSelectCtrl from the camera enabled onChange
    let cameraSelectCtrl: dat.GUIController | null = null

    // Get first camera device ID for auto-selection
    const firstCameraId =
      cameraDevices && cameraDevices.length > 0 ? cameraDevices[0].deviceId : ''

    // Camera enable toggle
    const cameraEnabledCtrl = avSources
      .add(controls.value, 'cameraEnabled')
      .name('camera on')
      .onChange((value: boolean | number | string) => {
        // If turning on and no camera selected, auto-select first camera
        if (value && !controls.value.camera && firstCameraId) {
          controls.value.camera = firstCameraId
          cameraSelectCtrl?.updateDisplay()
          callbacks?.camera?.(firstCameraId)
        }
        callbacks?.cameraEnabled?.(value)
      })
    addTooltip(cameraEnabledCtrl, 'Enable/disable camera video feed')

    // Camera selector
    if (cameraDevices && cameraDevices.length > 0) {
      const cameraOptions: Record<string, string> = {}
      cameraDevices.forEach(device => {
        cameraOptions[device.label] = device.deviceId
      })

      cameraSelectCtrl = avSources
        .add(controls.value, 'camera', cameraOptions)
        .name('video source')
        .onChange((value: boolean | number | string) => {
          // Selecting a camera turns the toggle on
          if (value && !controls.value.cameraEnabled) {
            controls.value.cameraEnabled = true
            cameraEnabledCtrl.updateDisplay()
            callbacks?.cameraEnabled?.(true)
          }
          callbacks?.camera?.(value)
        })
      addTooltip(cameraSelectCtrl, 'Choose which camera to use as video input')
    }

    // Strobe Guard folder
    const strobeFolder = guiInstance.addFolder('Strobe Guard')
    styleFolderTitle(strobeFolder, folderColors[3])
    addFolderToggle(strobeFolder, 'strobeGuardEnabled', v => {
      makeOnChange('strobeGuardEnabled', true)(v)
    })
    strobeFolder.open()

    // 7x7 grid canvas: inject via a dummy controller
    const strobeGridObj = { _grid: '' }
    const strobeGridCtrl = strobeFolder
      .add(strobeGridObj, '_grid')
      .name('luminance')
    // Replace the controller's value cell with a canvas
    const strobeGridValueCell =
      strobeGridCtrl.domElement.querySelector('.c') || strobeGridCtrl.domElement
    strobeGridCanvas = document.createElement('canvas')
    strobeGridCanvas.width = 7
    strobeGridCanvas.height = 7
    strobeGridCanvas.style.cssText =
      'width:70px;height:70px;image-rendering:pixelated;display:block;margin:2px 0;'
    strobeGridCtx = strobeGridCanvas.getContext('2d')!
    // Clear the value container and insert the canvas
    const strobeInputEl = strobeGridCtrl.domElement.querySelector('input')
    if (strobeInputEl) {
      strobeInputEl.style.display = 'none'
      strobeInputEl.parentElement!.appendChild(strobeGridCanvas)
    }
    const strobeGridLi = strobeGridCtrl.domElement.closest('li') as HTMLElement | null
    if (strobeGridLi) strobeGridLi.style.height = '70px'

    // Luminance delta display (VU meter style)
    const strobeDeltaCtrl = strobeFolder
      .add(controls.value, 'strobeGuardLuminanceDelta', 0, 0.5)
      .step(0.001)
      .name('flash delta')
      .listen()
    strobeDeltaCtrl.domElement.style.pointerEvents = 'none'
    strobeDeltaCtrl.domElement.style.opacity = '0.7'

    // Hue cycling rate readout (0 = safe, ≥10 Hz = guard active)
    const strobeHueCyclingCtrl = strobeFolder
      .add(controls.value, 'strobeGuardHueCyclingHz', 0, 30)
      .step(0.01)
      .name('hue cycle Hz')
      .listen()
    strobeHueCyclingCtrl.domElement.style.pointerEvents = 'none'
    strobeHueCyclingCtrl.domElement.style.opacity = '0.7'
    addTooltip(
      strobeHueCyclingCtrl,
      'Hue cycling rate — hue guard slows drift when ≥3 Hz (requires hue guard enabled)',
    )

    // Hue guard toggle
    strobeFolder
      .add(controls.value, 'strobeGuardHueEnabled')
      .name('hue guard')
      .onChange(makeOnChange('strobeGuardHueEnabled', true))

    // Effective (post-attenuation) hue drift readout
    const strobeEffHueDriftCtrl = strobeFolder
      .add(controls.value, 'strobeGuardEffectiveHueDrift', -0.02, 0.02)
      .step(0.0001)
      .name('eff. hue drift')
      .listen()
    strobeEffHueDriftCtrl.domElement.style.pointerEvents = 'none'
    strobeEffHueDriftCtrl.domElement.style.opacity = '0.7'
    addTooltip(
      strobeEffHueDriftCtrl,
      'Actual hue drift applied after guard attenuation',
    )

    // Effective (post-attenuation) feedback hue readout
    const strobeEffFbHueCtrl = strobeFolder
      .add(controls.value, 'strobeGuardEffectiveFbHue', -0.5, 0.5)
      .step(0.001)
      .name('eff. fb hue')
      .listen()
    strobeEffFbHueCtrl.domElement.style.pointerEvents = 'none'
    strobeEffFbHueCtrl.domElement.style.opacity = '0.7'
    addTooltip(
      strobeEffFbHueCtrl,
      'Actual feedback hue rotation per pass after guard attenuation',
    )

    // Effective (post-attenuation) feedback opacity readout
    const strobeEffFbOpacityCtrl = strobeFolder
      .add(controls.value, 'strobeGuardEffectiveFeedbackOpacity', 0, 1)
      .step(0.01)
      .name('eff. fb opacity')
      .listen()
    strobeEffFbOpacityCtrl.domElement.style.pointerEvents = 'none'
    strobeEffFbOpacityCtrl.domElement.style.opacity = '0.7'
    addTooltip(
      strobeEffFbOpacityCtrl,
      'Actual feedback opacity applied after guard attenuation',
    )

    // Exposure slider (draggable for manual override, auto-updates when not dragging)
    const strobeExposureCtrl = strobeFolder
      .add(controls.value, 'strobeGuardExposure', 0, 1)
      .step(0.01)
      .name('exposure')
      .listen()
      .onChange((value: number) => {
        isExposureDragging = true
        strobeExposureOverrideFn?.(value)
      })
    strobeExposureCtrl.domElement.style.opacity = '0.7'
    // Release override on mouseup/touchend on the slider's <li>
    const exposureLi = strobeExposureCtrl.domElement.closest('li')
    if (exposureLi) {
      const releaseOverride = () => {
        isExposureDragging = false
        strobeExposureOverrideFn?.(null)
      }
      exposureLi.addEventListener('mouseup', releaseOverride)
      exposureLi.addEventListener('touchend', releaseOverride)
    }

    // Auto Iris folder
    const irisFolder = guiInstance.addFolder('Auto Iris')
    styleFolderTitle(irisFolder, folderColors[4])
    addFolderToggle(irisFolder, 'autoIrisEnabled', v => {
      autoIrisSetEnabledFn?.(v)
      makeOnChange('autoIrisEnabled', true)(v)
    })
    irisFolder.open()
    const autoIrisTargetCtrl = irisFolder
      .add(controls.value, 'autoIrisTarget', 0, 1)
      .step(0.01)
      .name('target')
      .onChange((value: number) => {
        autoIrisSetTargetFn?.(value)
        makeOnChange('autoIrisTarget')(value)
      })
    addTooltip(
      autoIrisTargetCtrl,
      'Target average luminance (0=dark, 1=bright)',
    )
    addLabelReset(autoIrisTargetCtrl, 'autoIrisTarget')
    const autoIrisGammaCtrl = irisFolder
      .add(controls.value, 'autoIrisGamma', 0.1, 3)
      .step(0.01)
      .name('gamma')
      .listen()
    autoIrisGammaCtrl.domElement.style.pointerEvents = 'none'
    autoIrisGammaCtrl.domElement.style.opacity = '0.7'

    // Snapshots folder (beat sync and transition controls)
    const snap = guiInstance.addFolder('Snapshots')
    styleFolderTitle(snap, folderColors[5])
    const transitionCtrl = snap
      .add(controls.value, 'transitionTime', 0, 30)
      .step(0.1)
      .name('transition (s)')
      .onChange(makeOnChange('transitionTime'))
    addTooltip(
      transitionCtrl,
      'Duration of animated transition between snapshots',
    )
    addLabelReset(transitionCtrl, 'transitionTime')
    const beatSyncCtrl = snap
      .add(controls.value, 'beatSyncEnabled')
      .name('beat sync')
      .onChange(makeOnChange('beatSyncEnabled', true))
    addTooltip(beatSyncCtrl, 'Auto-advance snapshots on detected beats')

    // Beat indicator: small block next to the checkbox that flashes white on detected beats
    const checkbox = beatSyncCtrl.domElement.querySelector(
      'input[type="checkbox"]',
    )
    if (checkbox) {
      const indicator = document.createElement('span')
      const cb = checkbox as HTMLElement
      const h = cb.offsetHeight || 15
      indicator.style.cssText = `display:inline-block;width:${h * 3}px;height:${h}px;vertical-align:middle;margin-left:4px;background:transparent;transition:none;`
      indicator.dataset.beatIndicator = '1'
      cb.parentElement!.appendChild(indicator)
      beatIndicatorEl = indicator
    }
    const beatsAdvCtrl = snap
      .add(controls.value, 'beatsPerAdvance', 1, 16)
      .step(1)
      .name('beats/advance')
      .onChange(makeOnChange('beatsPerAdvance'))
    addTooltip(
      beatsAdvCtrl,
      'Number of beats before advancing to next snapshot',
    )
    addLabelReset(beatsAdvCtrl, 'beatsPerAdvance')
    const sensitivityCtrl = snap
      .add(controls.value, 'beatThreshold', 0, 2.5)
      .step(0.1)
      .name('sensitivity')
      .onChange((value: number) => {
        makeOnChange('beatThreshold')(value)
        // Toggle BPM slider between read-only (audio) and interactive (manual)
        if (value === 0) {
          bpmController.min(0.5).max(120).step(0.5)
          bpmController.domElement.style.pointerEvents = ''
          bpmController.domElement.style.opacity = '1'
        } else {
          bpmController.min(0).max(300).step(1)
          bpmController.domElement.style.pointerEvents = 'none'
          bpmController.domElement.style.opacity = '0.7'
        }
      })
    addTooltip(
      sensitivityCtrl,
      'Beat detection sensitivity (0 = manual BPM mode)',
    )
    addLabelReset(sensitivityCtrl, 'beatThreshold')
    const bpmController = snap
      .add(controls.value, 'bpmDisplay', 0, 300)
      .name('BPM')
      .listen()
      .onChange((value: number) => {
        // Only handle user-set BPM values (not the -1 tap sentinel)
        if (value > 0) {
          storedCallbacks?.bpmDisplay?.(value)
        }
      })
    addTooltip(bpmController, 'Beats per minute')
    // Start read-only (audio mode)
    bpmController.domElement.style.pointerEvents = 'none'
    bpmController.domElement.style.opacity = '0.7'

    // Tap tempo button (using a dummy control)
    const tapTempoObj = { tapTempo: () => callbacks?.bpmDisplay?.(-1) } // -1 signals tap
    const tapTempoCtrl = snap.add(tapTempoObj, 'tapTempo').name('tap tempo')
    addTooltip(tapTempoCtrl, 'Tap repeatedly to set BPM manually')

    // Helper: add an HSLA subfolder with audiomatic-wired hue/saturation/lightness/alpha sliders
    const addHslaSubfolder = (
      parentFolder: dat.GUI,
      hueKey: keyof GUIControls,
      satKey: keyof GUIControls,
      litKey: keyof GUIControls,
      alphaKey: keyof GUIControls,
    ) => {
      const hslaFolder = parentFolder.addFolder('HSLA')
      const addHslaCtrl = (key: keyof GUIControls, label: string) => {
        audiomatic.registerControl(key as string, defaults[key] as number, {
          min: 0,
          max: 1,
          gainMax: 1,
          normalized: true,
        })
        /* eslint-disable @typescript-eslint/no-explicit-any */
        const ctrl = (
          hslaFolder.add(
            controls.value as any,
            key as string,
            0,
            1,
          ) as dat.GUIController
        )
          .step(0.001)
          .name(label)
          .listen()
          .onChange((v: number) => {
            makeOnChange(key)(v as any)
            audiomatic.updateControlBase(key as string, v)
          })
        /* eslint-enable @typescript-eslint/no-explicit-any */
        addLabelReset(ctrl, key)
      }
      addHslaCtrl(hueKey, 'hue')
      addHslaCtrl(satKey, 'saturation')
      addHslaCtrl(litKey, 'lightness')
      addHslaCtrl(alphaKey, 'alpha')
      return hslaFolder
    }

    // Seed Layers folder
    const lyr = guiInstance.addFolder('Seed Layers')
    styleFolderTitle(lyr, folderColors[6])
    const bgBlendCtrl = lyr
      .add(controls.value, 'bgBlend', cssBlendModes)
      .name('bgBlend')
      .onChange(makeOnChange('bgBlend', true))
    addTooltip(bgBlendCtrl, 'CSS blend mode for background layer')

    // Inject a color swatch button row after bgBlend (before bg opacity)
    {
      const li = document.createElement('li')
      li.style.cssText =
        'display:flex;align-items:center;border-bottom:1px solid rgba(255,255,255,0.08);padding:0 4px 0 8px;box-sizing:border-box;'
      const label = document.createElement('span')
      label.textContent = 'bg color'
      label.style.cssText =
        'flex:0.55;color:#eee;font-size:11px;font-family:"Lucida Grande","Lucida Sans Unicode",Arial,sans-serif;'
      const swatch = document.createElement('div')
      swatch.style.cssText = `width:60px;height:16px;background:${controls.value.bgColor};border:1px solid rgba(255,255,255,0.3);border-radius:2px;cursor:pointer;flex-shrink:0;`
      bgColorSwatchEl = swatch
      swatch.addEventListener('click', () => bgColorPickerOpener?.())
      li.appendChild(label)
      li.appendChild(swatch)
      // Insert directly after the bgBlend controller row
      bgBlendCtrl.domElement.closest('li')?.after(li)
    }
    addHslaSubfolder(
      lyr,
      'bgColorHue',
      'bgColorSat',
      'bgColorLit',
      'bgColorAlpha',
    )

    const bgOpacityCtrl = lyr
      .add(controls.value, 'bgopacity', 0, 1)
      .name('bg opacity')
      .onChange(makeOnChange('bgopacity'))
    addTooltip(bgOpacityCtrl, 'Opacity of solid background color')
    addLabelReset(bgOpacityCtrl, 'bgopacity')

    const mixClearEnabledCtrl = lyr
      .add(controls.value, 'mixClearEnabled')
      .name('clear canvas')
      .onChange(makeOnChange('mixClearEnabled'))
    addTooltip(
      mixClearEnabledCtrl,
      'When off, the render buffer is not cleared each frame — content accumulates',
    )
    addLabelReset(mixClearEnabledCtrl, 'mixClearEnabled')

    // Inject clear color swatch row after the "clear canvas" toggle (same pattern as bgColor)
    {
      const li = document.createElement('li')
      li.style.cssText =
        'display:flex;align-items:center;border-bottom:1px solid rgba(255,255,255,0.08);padding:0 4px 0 8px;box-sizing:border-box;'
      const label = document.createElement('span')
      label.textContent = 'clear color'
      label.style.cssText =
        'flex:0.55;color:#eee;font-size:11px;font-family:"Lucida Grande","Lucida Sans Unicode",Arial,sans-serif;'
      const swatch = document.createElement('div')
      swatch.style.cssText = `width:60px;height:16px;background:${controls.value.mixClearColor};border:1px solid rgba(255,255,255,0.3);border-radius:2px;cursor:pointer;flex-shrink:0;`
      mixClearColorSwatchEl = swatch
      swatch.addEventListener('click', () => mixClearColorPickerOpener?.())
      li.appendChild(label)
      li.appendChild(swatch)
      mixClearEnabledCtrl.domElement.closest('li')?.after(li)
    }

    const mixClearAlphaCtrl = lyr
      .add(controls.value, 'mixClearAlpha', 0, 0.05)
      .step(0.001)
      .name('clear fade')
      .onChange(makeOnChange('mixClearAlpha'))
    addTooltip(
      mixClearAlphaCtrl,
      'Fade rate per frame toward transparent. Min effective value ≈ 0.004 (1/255). Only active when "clear canvas" is off.',
    )
    addLabelReset(mixClearAlphaCtrl, 'mixClearAlpha')

    const hueDriftCtrl = lyr
      .add(controls.value, 'huedrift', -0.02, 0.02)
      .step(0.0001)
      .name('hue drift')
      .onChange(makeOnChange('huedrift'))
    addTooltip(
      hueDriftCtrl,
      'Continuous hue rotation over time — affects wave, particles, and optionally seed image',
    )
    addLabelReset(hueDriftCtrl, 'huedrift')

    // Seed Image folder (unified: webcam + static images/GIFs)
    const imgFolder = lyr.addFolder('Seed Image')
    videoFolder = imgFolder // keep reference for auto-open when camera enabled
    addFolderToggle(imgFolder, 'seedImageVisible', v => {
      callbacks?.seedImageVisible?.(v)
      onControlChangeCallback?.('seedImageVisible', v, true)
    })
    imgFolder.open()
    injectRadioGroup(imgFolder, [
      {
        value: 'seed-affine',
        iconSrc: _iconAffine,
        label: 'Seed image affine',
      },
    ])
    const videoOnTopCtrl = imgFolder
      .add(controls.value, 'videoOnTop')
      .name('image on top')
      .onChange(makeOnChange('videoOnTop', true))
    addTooltip(videoOnTopCtrl, 'Render seed layer above or below feedback')
    const seedImageLayerCtrl = imgFolder
      .add(controls.value, 'seedImageLayer', 1, 9)
      .step(1)
      .name('layer')
      .onChange(makeOnChange('seedImageLayer'))
    {
      const li = document.createElement('li')
      li.style.cssText =
        'display:flex;align-items:center;border-bottom:1px solid rgba(255,255,255,0.08);padding:0 4px 0 8px;box-sizing:border-box;'
      const label = document.createElement('span')
      label.textContent = 'color'
      label.style.cssText =
        'flex:0.55;color:#eee;font-size:11px;font-family:"Lucida Grande","Lucida Sans Unicode",Arial,sans-serif;'
      const swatch = document.createElement('div')
      swatch.style.cssText = `width:60px;height:16px;background:${controls.value.seedImageColor};border:1px solid rgba(255,255,255,0.3);border-radius:2px;cursor:pointer;flex-shrink:0;`
      seedImageColorSwatchEl = swatch
      swatch.addEventListener('click', () => seedImageColorPickerOpener?.())
      li.appendChild(label)
      li.appendChild(swatch)
      seedImageLayerCtrl.domElement.closest('li')?.after(li)
    }
    addHslaSubfolder(
      imgFolder,
      'seedImageColorHue',
      'seedImageColorSat',
      'seedImageColorLit',
      'seedImageColorAlpha',
    )
    const seedImageFollowHueDriftCtrl = imgFolder
      .add(controls.value, 'seedImageFollowHueDrift')
      .name('follow hue drift')
      .onChange(makeOnChange('seedImageFollowHueDrift'))
    addTooltip(
      seedImageFollowHueDriftCtrl,
      'Subscribe seed image hue to the global hue drift',
    )

    // Preset options: webcam + files from seedimages folder (populated at build time)
    const seedImagePresetOptions: Record<string, string> = {
      none: '',
      Webcam: 'webcam',
    }
    seedImageFiles.forEach(f => {
      seedImagePresetOptions[f] = f
    })
    const seedImagePresetCtrl = imgFolder
      .add(controls.value, 'seedImagePreset', seedImagePresetOptions)
      .name('select image')
      .onChange(makeOnChange('seedImagePreset', true))
    addTooltip(seedImagePresetCtrl, 'Source: Webcam or a static/animated image')
    const seedImageUrlCtrl = imgFolder
      .add(controls.value, 'seedImageUrl')
      .name('image url')
      .onChange(makeOnChange('seedImageUrl', true))
    addTooltip(
      seedImageUrlCtrl,
      'URL of an image to load (press Enter or click away to apply)',
    )
    const seedImageGifFpsCtrl = imgFolder
      .add(controls.value, 'seedImageGifFps', -60, 60)
      .step(1)
      .name('gif fps')
      .onChange(makeOnChange('seedImageGifFps'))
    addTooltip(
      seedImageGifFpsCtrl,
      'GIF playback speed: 0 = paused, negative = reverse',
    )
    addLabelReset(seedImageGifFpsCtrl, 'seedImageGifFps', 0)
    seedImageGifFpsLi = seedImageGifFpsCtrl.domElement.closest(
      'li',
    ) as HTMLElement
    seedImageGifFpsLi.style.display = 'none'

    // Local file picker button
    const loadFileObj = {
      'load file': () => {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = 'image/png,image/jpeg,image/gif,video/mp4,video/webm'
        input.style.display = 'none'
        // Must be in the DOM before .click() — some browsers/security contexts
        // silently block programmatic clicks on detached elements.
        document.body.appendChild(input)
        input.onchange = () => {
          document.body.removeChild(input)
          const file = input.files?.[0]
          if (file) onLocalFileCallback?.(file)
        }
        input.click()
      },
    }
    imgFolder.add(loadFileObj, 'load file').name('load file')

    // Image X / Y position sliders — range matches canvas width/height
    const _parseCanvasW = (r: string) => parseInt(r.split('x')[0]) || 1024
    const _initCanvasW = _parseCanvasW(controls.value.canvasResolution)
    audiomatic.registerControl('seedImageX', defaults.seedImageX, {
      gainMax: _initCanvasW,
      min: -_initCanvasW,
      max: _initCanvasW,
    })
    seedImageXCtrl = imgFolder
      .add(controls.value, 'seedImageX', -_initCanvasW, _initCanvasW)
      .step(1)
      .name('image X')
      .listen()
      .onChange((v: number) => {
        makeOnChange('seedImageX')(v)
        audiomatic.updateControlBase('seedImageX', v)
      })
    addTooltip(seedImageXCtrl, 'Horizontal offset of seed image/webcam')
    addLabelReset(seedImageXCtrl, 'seedImageX')
    audiomatic.registerControl('seedImageY', defaults.seedImageY, {
      gainMax: _initCanvasW,
      min: -_initCanvasW,
      max: _initCanvasW,
    })
    seedImageYCtrl = imgFolder
      .add(controls.value, 'seedImageY', -_initCanvasW, _initCanvasW)
      .step(1)
      .name('image Y')
      .listen()
      .onChange((v: number) => {
        makeOnChange('seedImageY')(v)
        audiomatic.updateControlBase('seedImageY', v)
      })
    addTooltip(seedImageYCtrl, 'Vertical offset of seed image/webcam')
    addLabelReset(seedImageYCtrl, 'seedImageY')
    const seedImageRotationCtrl = imgFolder
      .add(controls.value, 'seedImageRotation', -360, 360)
      .step(0.1)
      .name('rotation')
      .listen()
      .onChange(makeOnChange('seedImageRotation'))
    addTooltip(
      seedImageRotationCtrl,
      'Z-axis rotation of seed image (degrees), driven by gesture',
    )
    addLabelReset(seedImageRotationCtrl, 'seedImageRotation')
    const seedImageScaleCtrl = imgFolder
      .add(controls.value, 'seedImageScale', 0.05, 5)
      .step(0.01)
      .name('gesture scale')
      .listen()
      .onChange(makeOnChange('seedImageScale'))
    addTooltip(
      seedImageScaleCtrl,
      'Gesture-driven uniform scale multiplier for seed image',
    )
    addLabelReset(seedImageScaleCtrl, 'seedImageScale')
    audiomatic.registerControl('videoScale', defaults.videoScale, {
      gainMax: 100,
      min: 10,
      max: 200,
    })
    const videoScaleCtrl2 = imgFolder
      .add(controls.value, 'videoScale', 10, 200)
      .step(1)
      .name('scale %')
      .listen()
      .onChange((v: number) => {
        makeOnChange('videoScale')(v)
        audiomatic.updateControlBase('videoScale', v)
      })
    addTooltip(videoScaleCtrl2, 'Scale the seed image / webcam feed')
    addLabelReset(videoScaleCtrl2, 'videoScale')
    const bgVideoOpacityCtrl = imgFolder
      .add(controls.value, 'bgvideopacity', 0, 1)
      .name('bg video opacity')
      .onChange(makeOnChange('bgvideopacity'))
    addTooltip(
      bgVideoOpacityCtrl,
      'Opacity of background video element (behind canvas)',
    )
    addLabelReset(bgVideoOpacityCtrl, 'bgvideopacity')
    audiomatic.registerControl('seedopacity', defaults.seedopacity, {
      gainMax: 1,
      min: 0,
      max: 1,
      normalized: true,
    })
    const seedOpacityCtrl = imgFolder
      .add(controls.value, 'seedopacity', 0, 1)
      .step(0.001)
      .name('opacity')
      .listen()
      .onChange((v: number) => {
        makeOnChange('seedopacity')(v)
        audiomatic.updateControlBase('seedopacity', v)
      })
    addTooltip(seedOpacityCtrl, 'Opacity of seed layer in feedback')
    addLabelReset(seedOpacityCtrl, 'seedopacity')
    const seedMaskCtrl = imgFolder
      .add(controls.value, 'seedMask')
      .name('mask')
      .onChange(makeOnChange('seedMask', true))
    addTooltip(
      seedMaskCtrl,
      'Use alpha channel as transparency mask (webcam only)',
    )
    audiomatic.registerControl('seedBrightness', defaults.seedBrightness, {
      gainMax: 1,
      min: -0.75,
      max: 1,
    })
    const seedBrightnessCtrl = imgFolder
      .add(controls.value, 'seedBrightness', -0.75, 1)
      .step(0.025)
      .name('brightness')
      .listen()
      .onChange((v: number) => {
        makeOnChange('seedBrightness')(v)
        audiomatic.updateControlBase('seedBrightness', v)
      })
    addTooltip(seedBrightnessCtrl, 'Brightness adjustment for seed layer')
    addLabelReset(seedBrightnessCtrl, 'seedBrightness', 0)
    audiomatic.registerControl('seedContrast', defaults.seedContrast, {
      gainMax: 1,
      min: -0.75,
      max: 1.1,
    })
    const seedContrastCtrl = imgFolder
      .add(controls.value, 'seedContrast', -0.75, 1.1)
      .step(0.025)
      .name('contrast')
      .listen()
      .onChange((v: number) => {
        makeOnChange('seedContrast')(v)
        audiomatic.updateControlBase('seedContrast', v)
      })
    addTooltip(seedContrastCtrl, 'Contrast adjustment for seed layer')
    addLabelReset(seedContrastCtrl, 'seedContrast', 0)
    const seedLumaMaskCtrl = imgFolder
      .add(controls.value, 'seedLumaMask')
      .name('luma mask')
    addTooltip(
      seedLumaMaskCtrl,
      'Make dark pixels transparent based on luminance',
    )
    const seedLumaMaskInvertCtrl = imgFolder
      .add(controls.value, 'seedLumaMaskInvert')
      .name('luma invert')
      .onChange(makeOnChange('seedLumaMaskInvert', true))
    addTooltip(seedLumaMaskInvertCtrl, 'Invert luma mask')
    const seedLumaBlackPointCtrl = imgFolder
      .add(controls.value, 'seedLumaBlackPoint', 0, 1)
      .step(0.01)
      .name('luma black')
      .onChange(makeOnChange('seedLumaBlackPoint'))
    addTooltip(seedLumaBlackPointCtrl, 'Black point for luma mask levels')
    addLabelReset(seedLumaBlackPointCtrl, 'seedLumaBlackPoint', 0)
    const seedLumaWhitePointCtrl = imgFolder
      .add(controls.value, 'seedLumaWhitePoint', 0, 1)
      .step(0.01)
      .name('luma white')
      .onChange(makeOnChange('seedLumaWhitePoint'))
    addTooltip(seedLumaWhitePointCtrl, 'White point for luma mask levels')
    addLabelReset(seedLumaWhitePointCtrl, 'seedLumaWhitePoint', 1)
    // Seed luma preview canvas: absolutely positioned above the dat.gui container
    seedLumaPreviewCanvas = document.createElement('canvas')
    seedLumaPreviewCanvas.width = 160
    seedLumaPreviewCanvas.height = 90
    seedLumaPreviewCtx = seedLumaPreviewCanvas.getContext('2d')!
    // Append to dat.gui's scrollable list container so it sizes to the panel width
    const guiUl = guiInstance.domElement.querySelector(
      '.dg.main .dg ul',
    ) as HTMLElement
    if (guiUl) {
      guiUl.style.position = 'relative'
      seedLumaPreviewCanvas.style.cssText =
        'position:absolute;top:100%;left:0;width:100%;display:none;pointer-events:none;z-index:10'
      guiUl.appendChild(seedLumaPreviewCanvas)
    }

    // Logarithmic seed luma gamma: 0→0, 50→1.0 (neutral), 100→100
    const sliderToSeedLumaGamma = (s: number) =>
      s <= 0 ? 0 : Math.pow(10, (s - 50) / 25)
    const seedLumaGammaToSlider = (gamma: number) =>
      gamma <= 0 ? 0 : 50 + 25 * Math.log10(gamma)
    const seedLumaGammaProxy = {
      value: seedLumaGammaToSlider(controls.value.seedLumaGamma),
    }
    const seedLumaGammaCtrl = imgFolder
      .add(seedLumaGammaProxy, 'value', 0, 100)
      .step(0.1)
      .name('luma gamma')
      .onChange((sliderVal: number) => {
        const gamma = Math.round(sliderToSeedLumaGamma(sliderVal) * 100) / 100
        controls.value.seedLumaGamma = gamma
        makeOnChange('seedLumaGamma')(gamma)
      })
    addTooltip(
      seedLumaGammaCtrl,
      '0 = fully transparent, 1 = linear luminosity, higher = more opaque',
    )
    // Reset to gamma=1.0
    const seedLumaGammaResetLabel = seedLumaGammaCtrl.domElement
      .closest('li')
      ?.querySelector('.property-name') as HTMLElement | null
    if (seedLumaGammaResetLabel) {
      seedLumaGammaResetLabel.style.cursor = 'pointer'
      const reset = (e: Event) => {
        e.preventDefault()
        controls.value.seedLumaGamma = 1.0
        seedLumaGammaProxy.value = seedLumaGammaToSlider(1.0)
        seedLumaGammaCtrl.updateDisplay()
        makeOnChange('seedLumaGamma')(1.0)
      }
      seedLumaGammaResetLabel.addEventListener('click', reset)
      seedLumaGammaResetLabel.addEventListener('touchend', reset)
    }
    // Register proxy updater for programmatic changes (snapshots, party sync)
    seedLumaGammaProxyUpdate = (gamma: number) => {
      seedLumaGammaProxy.value = seedLumaGammaToSlider(gamma)
      seedLumaGammaCtrl.updateDisplay()
    }
    // Scrub detection: show preview while dragging luma gamma/levels sliders
    const seedLumaGammaSliderLi = seedLumaGammaCtrl.domElement.closest('li')!
    const startSeedLumaScrub = () => {
      if (!controls.value.seedLumaMask) return
      seedLumaScrubbing = true
      if (seedLumaPreviewCanvas) seedLumaPreviewCanvas.style.display = ''
    }
    const stopSeedLumaScrub = () => {
      seedLumaScrubbing = false
      if (seedLumaPreviewCanvas) seedLumaPreviewCanvas.style.display = 'none'
    }
    seedLumaGammaSliderLi.addEventListener('mousedown', startSeedLumaScrub)
    seedLumaGammaSliderLi.addEventListener('touchstart', startSeedLumaScrub)
    const seedLumaBlackPointSliderLi =
      seedLumaBlackPointCtrl.domElement.closest('li')!
    seedLumaBlackPointSliderLi.addEventListener('mousedown', startSeedLumaScrub)
    seedLumaBlackPointSliderLi.addEventListener(
      'touchstart',
      startSeedLumaScrub,
    )
    const seedLumaWhitePointSliderLi =
      seedLumaWhitePointCtrl.domElement.closest('li')!
    seedLumaWhitePointSliderLi.addEventListener('mousedown', startSeedLumaScrub)
    seedLumaWhitePointSliderLi.addEventListener(
      'touchstart',
      startSeedLumaScrub,
    )
    document.addEventListener('mouseup', stopSeedLumaScrub)
    document.addEventListener('touchend', stopSeedLumaScrub)

    // Show/hide luma sub-controls based on luma mask toggle
    seedLumaMaskInvertLi = seedLumaMaskInvertCtrl.domElement.closest('li')!
    seedLumaGammaLi = seedLumaGammaCtrl.domElement.closest('li')!
    seedLumaBlackPointLi = seedLumaBlackPointCtrl.domElement.closest('li')!
    seedLumaWhitePointLi = seedLumaWhitePointCtrl.domElement.closest('li')!
    const seedLumaSubDisplay = controls.value.seedLumaMask ? '' : 'none'
    seedLumaMaskInvertLi.style.display = seedLumaSubDisplay
    seedLumaGammaLi.style.display = seedLumaSubDisplay
    seedLumaBlackPointLi.style.display = seedLumaSubDisplay
    seedLumaWhitePointLi.style.display = seedLumaSubDisplay
    seedLumaMaskCtrl.onChange((value: boolean) => {
      const display = value ? '' : 'none'
      seedLumaMaskInvertCtrl.domElement.closest('li')!.style.display = display
      seedLumaGammaCtrl.domElement.closest('li')!.style.display = display
      seedLumaBlackPointCtrl.domElement.closest('li')!.style.display = display
      seedLumaWhitePointCtrl.domElement.closest('li')!.style.display = display
      if (!value && seedLumaPreviewCanvas) {
        seedLumaPreviewCanvas.style.display = 'none'
        seedLumaScrubbing = false
      }
      makeOnChange('seedLumaMask', true)(value)
    })

    // Wave folder
    const wav = lyr.addFolder('Wave')
    addFolderToggle(wav, 'waveVisible', v => {
      callbacks?.waveVisible?.(v)
      onControlChangeCallback?.('waveVisible', v, true)
    })
    wav.open()
    // Wave radios: inject all three; trackball and trail labels shown/hidden by setSpiroDrawCountVisible
    let waveTrackballRadioLabel: HTMLElement | null = null
    let waveTrailRadioLabel: HTMLElement | null = null
    {
      const _iconTrail = `${_base}assets/images/TrailIcon.svg`
      const waveRadios = injectRadioGroup(wav, [
        { value: 'wave-affine', iconSrc: _iconAffine, label: 'Wave affine' },
        {
          value: 'wave-trackball',
          iconSrc: _iconTrackball,
          label: 'Wave trackball (3D Spirowave only)',
        },
        {
          value: 'wave-trail',
          iconSrc: _iconTrail,
          label: 'Draw trail (trail mode)',
        },
      ])
      waveTrackballRadioLabel = waveRadios[1]?.parentElement ?? null
      waveTrailRadioLabel = waveRadios[2]?.parentElement ?? null
    }
    const waveOnTopCtrl = wav
      .add(controls.value, 'waveOnTop')
      .name('wave on top')
      .onChange(makeOnChange('waveOnTop', true))
    addTooltip(waveOnTopCtrl, 'Render wave above or below feedback')
    audiomatic.registerBooleanBinding('waveOnTop')
    const wotBoolBinding = audiomatic.booleanBindings['waveOnTop']
    const wotLabelEl = waveOnTopCtrl.domElement
      .closest('li')
      ?.querySelector('.property-name') as HTMLElement | null
    if (wotLabelEl && wotBoolBinding) {
      wotLabelEl.style.cursor = 'pointer'
      const wotDot = document.createElement('span')
      wotDot.style.cssText =
        'display:inline-block;width:5px;height:5px;border-radius:50%;background:#4CAF50;margin-left:5px;vertical-align:middle;opacity:0;transition:opacity 0.2s;pointer-events:none;'
      wotLabelEl.appendChild(wotDot)
      watchEffect(() => {
        wotDot.style.opacity = wotBoolBinding.enabled ? '1' : '0'
      })
      wotLabelEl.addEventListener('click', () => {
        audiomaticLabelOpenerFn?.('wave on top', wotBoolBinding, wotLabelEl)
      })
    }
    const waveLayerCtrl = wav
      .add(controls.value, 'waveLayer', 1, 9)
      .step(1)
      .name('layer')
      .onChange(makeOnChange('waveLayer'))
    {
      const li = document.createElement('li')
      li.style.cssText =
        'display:flex;align-items:center;border-bottom:1px solid rgba(255,255,255,0.08);padding:0 4px 0 8px;box-sizing:border-box;'
      const label = document.createElement('span')
      label.textContent = 'color'
      label.style.cssText =
        'flex:0.55;color:#eee;font-size:11px;font-family:"Lucida Grande","Lucida Sans Unicode",Arial,sans-serif;'
      const swatch = document.createElement('div')
      swatch.style.cssText = `width:60px;height:16px;background:${controls.value.waveColor};border:1px solid rgba(255,255,255,0.3);border-radius:2px;cursor:pointer;flex-shrink:0;`
      waveColorSwatchEl = swatch
      swatch.addEventListener('click', () => waveColorPickerOpener?.())
      li.appendChild(label)
      li.appendChild(swatch)
      waveLayerCtrl.domElement.closest('li')?.after(li)
    }
    addHslaSubfolder(
      wav,
      'waveColorHue',
      'waveColorSat',
      'waveColorLit',
      'waveColorAlpha',
    )
    // Wave X / Y / Z, thickness, amplify — above the wave mode pulldown
    audiomatic.registerControl('waveX', defaults.waveX, {
      gainMax: 300,
      min: -512,
      max: 512,
    })
    const waveXCtrl = wav
      .add(controls.value, 'waveX', -512, 512)
      .name('wave X')
      .listen()
      .onChange((v: number) => {
        makeOnChange('waveX')(v)
        audiomatic.updateControlBase('waveX', v)
      })
    addTooltip(waveXCtrl, 'Horizontal position of wave center')
    addLabelReset(waveXCtrl, 'waveX')
    audiomatic.registerControl('waveY', defaults.waveY, {
      gainMax: 300,
      min: -512,
      max: 512,
    })
    const waveYCtrl = wav
      .add(controls.value, 'waveY', -512, 512)
      .name('wave Y')
      .listen()
      .onChange((v: number) => {
        makeOnChange('waveY')(v)
        audiomatic.updateControlBase('waveY', v)
      })
    addTooltip(waveYCtrl, 'Vertical position of wave center')
    addLabelReset(waveYCtrl, 'waveY')
    const waveZCtrl = wav
      .add(controls.value, 'waveZ', -10, 500)
      .step(0.01)
      .name('wave Z')
      .onChange(makeOnChange('waveZ'))
    addTooltip(waveZCtrl, 'Depth position of wave (affects 3D layering)')
    addLabelReset(waveZCtrl, 'waveZ')
    const waveRotationCtrl = wav
      .add(controls.value, 'waveRotation', -360, 360)
      .step(0.1)
      .name('wave rotation')
      .listen()
      .onChange(makeOnChange('waveRotation'))
    addTooltip(
      waveRotationCtrl,
      'Z-axis rotation of the wave (degrees), driven by gesture',
    )
    addLabelReset(waveRotationCtrl, 'waveRotation')
    const waveScaleCtrl = wav
      .add(controls.value, 'waveScale', 0.05, 5)
      .step(0.01)
      .name('wave scale')
      .listen()
      .onChange(makeOnChange('waveScale'))
    addTooltip(waveScaleCtrl, 'Uniform scale of the wave, driven by gesture')
    addLabelReset(waveScaleCtrl, 'waveScale')
    const resetWavePosition = () => {
      const defs = getDefaultControls()
      waveXCtrl.setValue(defs.waveX)
      waveYCtrl.setValue(defs.waveY)
      waveZCtrl.setValue(defs.waveZ)
    }
    audiomatic.registerControl('thickness', defaults.thickness, {
      gainMax: 10,
      gainMin: 0.01,
      logarithmic: true,
      min: 0,
      max: 10,
    })
    const thicknessCtrl = wav
      .add(controls.value, 'thickness', 0, 10)
      .step(0.1)
      .name('thickness')
      .listen()
      .onChange((v: number) => {
        makeOnChange('thickness')(v)
        audiomatic.updateControlBase('thickness', v)
      })
    addTooltip(thicknessCtrl, 'Line thickness of the wave ring')
    addLabelReset(thicknessCtrl, 'thickness')
    audiomatic.registerControl('amplify', defaults.amplify, {
      gainMax: 6,
      min: 0,
      max: 11,
    })
    const amplifyCtrl = wav
      .add(controls.value, 'amplify', 0, 11)
      .step(0.01)
      .name('amplify')
      .listen()
      .onChange((v: number) => {
        makeOnChange('amplify')(v)
        audiomatic.updateControlBase('amplify', v)
      })
    addTooltip(amplifyCtrl, 'Audio amplitude multiplier for wave distortion')
    addLabelReset(amplifyCtrl, 'amplify')

    // Wave mode pulldown
    const waveModeCtrl = wav
      .add(controls.value, 'waveMode', {
        'circle': 'circle',
        'spirowave': 'spirowave',
        'spirowave3d': 'spirowave3d',
        'spirowave3d+': 'spirowave3dplus',
        'trail': 'trail',
      })
      .name('wave mode')
    addTooltip(
      waveModeCtrl,
      'Circle: audio ring. Spirowave: spirograph wave path. 3D: nested-ring formula. 3D+: planar-sweep formula (sweetandfizzy). Trail: draw a path.',
    )

    // ── Circle subfolder (visible only when waveMode === 'circle') ────────────
    const circleFolder = wav.addFolder('Circle')
    circleFolder.open()
    audiomatic.registerControl('waveRadius', defaults.waveRadius, {
      gainMax: 300,
      min: 0,
      max: 600,
    })
    const waveRadiusCtrl = circleFolder
      .add(controls.value, 'waveRadius', 0, 600)
      .step(1)
      .name('wave radius')
      .listen()
      .onChange((v: number) => {
        makeOnChange('waveRadius')(v)
        audiomatic.updateControlBase('waveRadius', v)
      })
    addTooltip(waveRadiusCtrl, 'Base radius of the wave ring')
    addLabelReset(waveRadiusCtrl, 'waveRadius')
    const waveSeamBlendCtrl = circleFolder
      .add(controls.value, 'waveSeamBlend', 0, 90)
      .step(1)
      .name('seam blend')
      .onChange(makeOnChange('waveSeamBlend'))
    addTooltip(
      waveSeamBlendCtrl,
      'Blend wedge angle (degrees) to smooth the circle seam at 0°/360°',
    )
    addLabelReset(waveSeamBlendCtrl, 'waveSeamBlend')
    const circleFolderLi = circleFolder.domElement.parentElement as HTMLElement

    // Shared phase lock / draw count / hue cycle controls, appended to the bottom
    // of both the Spirowave and Spirowave 3D folders (each gets its own controller
    // instance bound to the same value, kept in sync via .listen()).
    audiomatic.registerControl('spiroDrawCount', defaults.spiroDrawCount, {
      gainMax: 1000,
      min: 1,
      max: 2048,
    })
    audiomatic.registerControl('spiroHueCycle', defaults.spiroHueCycle, {
      gainMax: 0.5,
      min: -0.5,
      max: 0.5,
    })
    const addSpiroSharedControls = (folder: dat.GUI) => {
      const driftCubicCtrl = folder
        .add(controls.value, 'spiroDriftCubic')
        .name('drift cubic')
        .listen()
        .onChange(makeOnChange('spiroDriftCubic', true))
      addTooltip(
        driftCubicCtrl,
        'On: drift uses cubic response curve (v³) — fine near 0, fast at extremes. Off: legacy linear drift (for old snapshots).',
      )
      const phaseLockCtrl = folder
        .add(controls.value, 'spiroPhaseLock')
        .name('phase lock')
        .onChange(makeOnChange('spiroPhaseLock', true))
      addTooltip(
        phaseLockCtrl,
        'Snap angles to multiples of 360/drawCount — spirograph always closes in drawCount steps',
      )
      const drawCountCtrl = folder
        .add(controls.value, 'spiroDrawCount', 1, 2048)
        .step(1)
        .name('draw count')
        .listen()
        .onChange((v: number) => {
          makeOnChange('spiroDrawCount')(v)
          audiomatic.updateControlBase('spiroDrawCount', v)
        })
      addTooltip(
        drawCountCtrl,
        'How many new path points to add per frame — higher values trace the spirograph faster',
      )
      addLabelReset(drawCountCtrl, 'spiroDrawCount')
      const hueCycleCtrl = folder
        .add(controls.value, 'spiroHueCycle', -0.5, 0.5)
        .step(0.001)
        .name('hue cycle')
        .listen()
        .onChange((v: number) => {
          makeOnChange('spiroHueCycle')(v)
          audiomatic.updateControlBase('spiroHueCycle', v)
        })
      addTooltip(
        hueCycleCtrl,
        'Number of full hue rotations across the spirowave path (0 = uniform color)',
      )
      addLabelReset(hueCycleCtrl, 'spiroHueCycle')
      const waveRepsCtrl = folder
        .add(controls.value, 'waveRepetitions', 1, 200)
        .step(1)
        .name('wave reps')
        .listen()
        .onChange(makeOnChange('waveRepetitions'))
      addTooltip(
        waveRepsCtrl,
        'How many times the audio waveform repeats along the spirowave path',
      )
      addLabelReset(waveRepsCtrl, 'waveRepetitions')
    }

    // ── Spirowave subfolder (visible only when waveMode === 'spirowave') ────────
    const spirowaveFolder = wav.addFolder('Spirowave')
    spirowaveFolder.open()
    audiomatic.registerControl('spiroRadius1', defaults.spiroRadius1, {
      gainMax: 400,
      min: -800,
      max: 800,
    })
    const spiroRadius1Ctrl = spirowaveFolder
      .add(controls.value, 'spiroRadius1', 0, 600)
      .step(1)
      .name('radius 1')
      .listen()
      .onChange((v: number) => {
        makeOnChange('spiroRadius1')(v)
        audiomatic.updateControlBase('spiroRadius1', v)
      })
    addTooltip(spiroRadius1Ctrl, 'Radius of inner spirograph orbit')
    addLabelReset(spiroRadius1Ctrl, 'spiroRadius1')
    audiomatic.registerControl('spiroRadius2', defaults.spiroRadius2, {
      gainMax: 400,
      min: -800,
      max: 800,
    })
    const spiroRadius2Ctrl = spirowaveFolder
      .add(controls.value, 'spiroRadius2', 0, 600)
      .step(1)
      .name('radius 2')
      .listen()
      .onChange((v: number) => {
        makeOnChange('spiroRadius2')(v)
        audiomatic.updateControlBase('spiroRadius2', v)
      })
    addTooltip(spiroRadius2Ctrl, 'Radius of outer spirograph orbit')
    addLabelReset(spiroRadius2Ctrl, 'spiroRadius2')
    audiomatic.registerControl('spiroAngleInc1', defaults.spiroAngleInc1, {
      gainMax: 8,
      min: -10,
      max: 10,
    })
    const spiroAngleInc1Ctrl = spirowaveFolder
      .add(controls.value, 'spiroAngleInc1', -10, 10)
      .step(0.01)
      .name('spiro angle 1')
      .listen()
      .onChange((v: number) => {
        if (controls.value.spiroPhaseLock) {
          const quantum = 360 / Math.max(1, controls.value.spiroDrawCount)
          v = Math.round(v / quantum) * quantum
          controls.value.spiroAngleInc1 = v
          spiroAngleInc1Ctrl.updateDisplay()
        }
        makeOnChange('spiroAngleInc1')(v)
        audiomatic.updateControlBase('spiroAngleInc1', v)
      })
    addTooltip(
      spiroAngleInc1Ctrl,
      'Degrees per frame for inner spirograph orbit',
    )
    addLabelReset(spiroAngleInc1Ctrl, 'spiroAngleInc1')
    audiomatic.registerControl('spiroAngleInc2', defaults.spiroAngleInc2, {
      gainMax: 8,
      min: -10,
      max: 10,
    })
    const spiroAngleInc2Ctrl = spirowaveFolder
      .add(controls.value, 'spiroAngleInc2', -10, 10)
      .step(0.01)
      .name('spiro angle 2')
      .listen()
      .onChange((v: number) => {
        if (controls.value.spiroPhaseLock) {
          const quantum = 360 / Math.max(1, controls.value.spiroDrawCount)
          v = Math.round(v / quantum) * quantum
          controls.value.spiroAngleInc2 = v
          spiroAngleInc2Ctrl.updateDisplay()
        }
        makeOnChange('spiroAngleInc2')(v)
        audiomatic.updateControlBase('spiroAngleInc2', v)
      })
    addTooltip(
      spiroAngleInc2Ctrl,
      'Degrees per frame for outer spirograph orbit',
    )
    addLabelReset(spiroAngleInc2Ctrl, 'spiroAngleInc2')
    audiomatic.registerControl('spiroAngle1Drift', defaults.spiroAngle1Drift, {
      gainMax: 0.1,
      min: -0.1,
      max: 0.1,
    })
    const spiroAngle1DriftCtrl = spirowaveFolder
      .add(controls.value, 'spiroAngle1Drift', -0.1, 0.1)
      .step(0.001)
      .name('angle 1 drift')
      .listen()
      .onChange((v: number) => {
        makeOnChange('spiroAngle1Drift')(v)
        audiomatic.updateControlBase('spiroAngle1Drift', v)
      })
    addTooltip(
      spiroAngle1DriftCtrl,
      'Drifts inner orbit angle — cubic response (v³), so fine control near 0, fast ramp at extremes',
    )
    addLabelReset(spiroAngle1DriftCtrl, 'spiroAngle1Drift')
    audiomatic.registerControl('spiroAngle2Drift', defaults.spiroAngle2Drift, {
      gainMax: 0.1,
      min: -0.1,
      max: 0.1,
    })
    const spiroAngle2DriftCtrl = spirowaveFolder
      .add(controls.value, 'spiroAngle2Drift', -0.1, 0.1)
      .step(0.001)
      .name('angle 2 drift')
      .listen()
      .onChange((v: number) => {
        makeOnChange('spiroAngle2Drift')(v)
        audiomatic.updateControlBase('spiroAngle2Drift', v)
      })
    addTooltip(
      spiroAngle2DriftCtrl,
      'Drifts outer orbit angle — cubic response (v³), so fine control near 0, fast ramp at extremes',
    )
    addLabelReset(spiroAngle2DriftCtrl, 'spiroAngle2Drift')
    addSpiroSharedControls(spirowaveFolder)
    const spiroAngleMultCtrl = spirowaveFolder
      .add(controls.value, 'spiroAngleMult', 0, 1)
      .step(0.001)
      .name('angle mult')
      .listen()
      .onChange(makeOnChange('spiroAngleMult'))
    addTooltip(spiroAngleMultCtrl, 'Scales both angle increments — 0 freezes the path, 1 runs at full speed')
    addLabelReset(spiroAngleMultCtrl, 'spiroAngleMult', 1)
    const spirowaveFolderLi = spirowaveFolder.domElement
      .parentElement as HTMLElement
    // Full visibility function assigned after trail controls are created (forward ref filled in below)

    // ── Spirowave 3D subfolder (visible only when waveMode === 'spirowave3d') ──
    // Shares spiroDrawCount/spiroHueCycle/spiroPhaseLock from the Spirowave folder above.
    const spirowave3dFolder = wav.addFolder('Spirowave 3D')
    spirowave3dFolder.open()
    const spiro3dAxisNames = ['x', 'y', 'z']
    for (const n of [1, 2, 3] as const) {
      const radiusKey = `spiro3dRadius${n}` as const
      audiomatic.registerControl(radiusKey, defaults[radiusKey], {
        gainMax: 400,
        min: -800,
        max: 800,
      })
      const radiusCtrl = spirowave3dFolder
        .add(controls.value, radiusKey, 0, 600)
        .step(1)
        .name(`radius ${n}`)
        .listen()
        .onChange((v: number) => {
          makeOnChange(radiusKey)(v)
          audiomatic.updateControlBase(radiusKey, v)
        })
      addTooltip(
        radiusCtrl,
        `Radius of ring ${n} (rotates about the ${spiro3dAxisNames[n - 1]} axis)`,
      )
      addLabelReset(radiusCtrl, radiusKey)

      const angleIncKey = `spiro3dAngleInc${n}` as const
      audiomatic.registerControl(angleIncKey, defaults[angleIncKey], {
        gainMax: 8,
        min: -10,
        max: 10,
      })
      const angleIncCtrl = spirowave3dFolder
        .add(controls.value, angleIncKey, -10, 10)
        .step(0.01)
        .name(`angle ${n}`)
        .listen()
        .onChange((v: number) => {
          if (controls.value.spiroPhaseLock) {
            const quantum = 360 / Math.max(1, controls.value.spiroDrawCount)
            v = Math.round(v / quantum) * quantum
            controls.value[angleIncKey] = v
            angleIncCtrl.updateDisplay()
          }
          makeOnChange(angleIncKey)(v)
          audiomatic.updateControlBase(angleIncKey, v)
        })
      addTooltip(
        angleIncCtrl,
        `Degrees per step for ring ${n} (rotates about the ${spiro3dAxisNames[n - 1]} axis)`,
      )
      addLabelReset(angleIncCtrl, angleIncKey, 0)

      const driftKey = `spiro3dAngle${n}Drift` as const
      audiomatic.registerControl(driftKey, defaults[driftKey], {
        gainMax: 0.1,
        min: -0.1,
        max: 0.1,
      })
      const driftCtrl = spirowave3dFolder
        .add(controls.value, driftKey, -0.1, 0.1)
        .step(0.001)
        .name(`drift ${n}`)
        .listen()
        .onChange((v: number) => {
          makeOnChange(driftKey)(v)
          audiomatic.updateControlBase(driftKey, v)
        })
      addTooltip(
        driftCtrl,
        `Drifts ring ${n}'s angle increment — cubic response (v³), fine control near 0, fast ramp at extremes`,
      )
      addLabelReset(driftCtrl, driftKey)
    }
    addSpiroSharedControls(spirowave3dFolder)
    const angleMultCtrl = spirowave3dFolder
      .add(controls.value, 'spiro3dAngleMult', 0, 1)
      .step(0.001)
      .name('angle mult')
      .listen()
      .onChange(makeOnChange('spiro3dAngleMult'))
    addTooltip(angleMultCtrl, 'Scales all three angle increments — 0 freezes the path, 1 runs at full speed')
    addLabelReset(angleMultCtrl, 'spiro3dAngleMult', 1)
    const spiro3dTrackballResetObj = {
      resetTrackball: () =>
        callbacks?.spiro3dTrackballReset?.('trackball-reset'),
    }
    const spiro3dTrackballResetCtrl = spirowave3dFolder
      .add(spiro3dTrackballResetObj, 'resetTrackball')
      .name('reset trackball')
    addTooltip(
      spiro3dTrackballResetCtrl,
      'Reset 3D spirowave trackball rotation to identity',
    )
    const spirowave3dFolderLi = spirowave3dFolder.domElement
      .parentElement as HTMLElement

    const spiromotionFolder = wav.addFolder('Spiromotion')
    addFolderToggle(spiromotionFolder, 'spiromotion', v => {
      onControlChangeCallback?.('spiromotion', v, true)
    })
    audiomatic.registerControl(
      'waveSpiromotionRadius1',
      defaults.waveSpiromotionRadius1,
      { gainMax: 300, min: -600, max: 600 },
    )
    const waveSpiroR1Ctrl = spiromotionFolder
      .add(controls.value, 'waveSpiromotionRadius1', 0, 600)
      .step(1)
      .name('radius 1')
      .listen()
      .onChange((v: number) => {
        makeOnChange('waveSpiromotionRadius1')(v)
        audiomatic.updateControlBase('waveSpiromotionRadius1', v)
      })
    addLabelReset(waveSpiroR1Ctrl, 'waveSpiromotionRadius1')

    audiomatic.registerControl(
      'waveSpiromotionRadius2',
      defaults.waveSpiromotionRadius2,
      { gainMax: 300, min: -600, max: 600 },
    )
    const waveSpiroR2Ctrl = spiromotionFolder
      .add(controls.value, 'waveSpiromotionRadius2', 0, 600)
      .step(1)
      .name('radius 2')
      .listen()
      .onChange((v: number) => {
        makeOnChange('waveSpiromotionRadius2')(v)
        audiomatic.updateControlBase('waveSpiromotionRadius2', v)
      })
    addLabelReset(waveSpiroR2Ctrl, 'waveSpiromotionRadius2')

    audiomatic.registerControl(
      'waveSpiromotionSpeed1',
      defaults.waveSpiromotionSpeed1,
      { gainMax: 1, min: -2, max: 2 },
    )
    const waveSpiroS1Ctrl = spiromotionFolder
      .add(controls.value, 'waveSpiromotionSpeed1', -1, 1)
      .step(0.001)
      .name('speed 1')
      .listen()
      .onChange((v: number) => {
        makeOnChange('waveSpiromotionSpeed1')(v)
        audiomatic.updateControlBase('waveSpiromotionSpeed1', v)
      })
    addLabelReset(waveSpiroS1Ctrl, 'waveSpiromotionSpeed1')

    audiomatic.registerControl(
      'waveSpiromotionSpeed2',
      defaults.waveSpiromotionSpeed2,
      { gainMax: 1, min: -2, max: 2 },
    )
    const waveSpiroS2Ctrl = spiromotionFolder
      .add(controls.value, 'waveSpiromotionSpeed2', -1, 1)
      .step(0.001)
      .name('speed 2')
      .listen()
      .onChange((v: number) => {
        makeOnChange('waveSpiromotionSpeed2')(v)
        audiomatic.updateControlBase('waveSpiromotionSpeed2', v)
      })
    addLabelReset(waveSpiroS2Ctrl, 'waveSpiromotionSpeed2')

    // ── Trail subfolder (visible when waveMode === 'trail') ──────────────────
    const trailFolder = wav.addFolder('Trail')
    trailFolder.open()
    audiomatic.registerControl('trailSize', defaults.trailSize, {
      gainMax: 2000,
      min: 64,
      max: 4096,
    })
    const trailSizeCtrl = trailFolder
      .add(controls.value, 'trailSize', 64, 4096)
      .step(64)
      .name('trail size')
      .listen()
      .onChange((v: number) => {
        makeOnChange('trailSize')(v)
        audiomatic.updateControlBase('trailSize', v)
      })
    addTooltip(trailSizeCtrl, 'Max points in trail buffer (requires redraw)')
    addLabelReset(trailSizeCtrl, 'trailSize')
    const trailInputCtrl = trailFolder
      .add(controls.value, 'trailInputEnabled')
      .name('trail input')
      .onChange(makeOnChange('trailInputEnabled', true))
    addTooltip(
      trailInputCtrl,
      'When on, touch/mouse draws trail; when off, transforms work',
    )
    const trailFadeTimeCtrl = trailFolder
      .add(controls.value, 'trailFadeTime', 0.5, 100)
      .step(0.5)
      .name('trail fade')
      .onChange(makeOnChange('trailFadeTime'))
    addTooltip(trailFadeTimeCtrl, 'Seconds before trail segments fade out')
    addLabelReset(trailFadeTimeCtrl, 'trailFadeTime')
    const trailFolderLi = trailFolder.domElement.parentElement as HTMLElement

    // Visibility toggler for mode-specific subfolders (set after all subfolders are created)
    setSpiroDrawCountVisible = (mode: string) => {
      circleFolderLi.style.display = mode === 'circle' ? '' : 'none'
      spirowaveFolderLi.style.display = mode === 'spirowave' ? '' : 'none'
      spirowave3dFolderLi.style.display = (mode === 'spirowave3d' || mode === 'spirowave3dplus') ? '' : 'none'
      trailFolderLi.style.display = mode === 'trail' ? '' : 'none'
      if (mode === 'trail') trailFolder.open()
      // Show the right wave radios per mode:
      //   trail             → trail only
      //   spirowave3d(plus) → affine + trackball
      //   other             → affine only
      if (waveTrackballRadioLabel) {
        waveTrackballRadioLabel.style.display =
          (mode === 'spirowave3d' || mode === 'spirowave3dplus') ? '' : 'none'
      }
      if (waveTrailRadioLabel) {
        waveTrailRadioLabel.style.display = mode === 'trail' ? '' : 'none'
      }
      // In trail mode hide the affine radio (index 0 in the wrapper)
      const wavTitleEl =
        wav.domElement.parentElement?.querySelector<HTMLElement>('.title')
      if (wavTitleEl) {
        const waveAffineLabel = wavTitleEl.querySelector<HTMLElement>(
          '.it-radios label:first-child',
        )
        if (waveAffineLabel)
          waveAffineLabel.style.display = mode === 'trail' ? 'none' : ''
      }
    }
    setSpiroDrawCountVisible(controls.value.waveMode)

    // waveModeCtrl onChange — set after subfolders created so trailInputCtrl is available
    waveModeCtrl.onChange((value: boolean | number | string) => {
      const enableTrailInput = value === 'trail'
      controls.value.trailInputEnabled = enableTrailInput
      trailInputCtrl.updateDisplay()
      callbacks?.trailInputEnabled?.(enableTrailInput)
      onControlChangeCallback?.('trailInputEnabled', enableTrailInput, true)
      if (value === 'trail') resetWavePosition()
      setSpiroDrawCountVisible(value as string)
      // Keep interactionTarget in sync with wave mode switches
      const cur = controls.value.interactionTarget
      if (
        value === 'trail' &&
        (cur === 'wave-affine' || cur === 'wave-trackball')
      ) {
        controls.value.interactionTarget = 'wave-trail'
        makeOnChange('interactionTarget', true)('wave-trail')
      } else if (value !== 'trail' && cur === 'wave-trail') {
        controls.value.interactionTarget = 'wave-affine'
        makeOnChange('interactionTarget', true)('wave-affine')
      }
      callbacks?.waveMode?.(value)
      onControlChangeCallback?.('waveMode', value, true)
    })

    // ── Particle System folder (independent layer) ────────────────────────────
    const particleSystemFolder = lyr.addFolder('Particle System')
    addFolderToggle(particleSystemFolder, 'particlesVisible', v => {
      callbacks?.particlesVisible?.(v)
      onControlChangeCallback?.('particlesVisible', v, true)
    })

    const particleFolder = particleSystemFolder.addFolder('Particles')
    particleFolder.open()
    const particlesOnTopCtrl = particleFolder
      .add(controls.value, 'particlesOnTop')
      .name('particles on top')
      .onChange(makeOnChange('particlesOnTop', true))
    addTooltip(
      particlesOnTopCtrl,
      'Render particles above or below feedback planes',
    )
    const particleLayerCtrl = particleFolder
      .add(controls.value, 'particleLayer', 1, 9)
      .step(1)
      .name('layer')
      .onChange(makeOnChange('particleLayer'))
    {
      const li = document.createElement('li')
      li.style.cssText =
        'display:flex;align-items:center;border-bottom:1px solid rgba(255,255,255,0.08);padding:0 4px 0 8px;box-sizing:border-box;'
      const label = document.createElement('span')
      label.textContent = 'color'
      label.style.cssText =
        'flex:0.55;color:#eee;font-size:11px;font-family:"Lucida Grande","Lucida Sans Unicode",Arial,sans-serif;'
      const swatch = document.createElement('div')
      swatch.style.cssText = `width:60px;height:16px;background:${controls.value.particleColor};border:1px solid rgba(255,255,255,0.3);border-radius:2px;cursor:pointer;flex-shrink:0;`
      particleColorSwatchEl = swatch
      swatch.addEventListener('click', () => particleColorPickerOpener?.())
      li.appendChild(label)
      li.appendChild(swatch)
      particleLayerCtrl.domElement.closest('li')?.after(li)
    }
    addHslaSubfolder(
      particleFolder,
      'particleColorHue',
      'particleColorSat',
      'particleColorLit',
      'particleColorAlpha',
    )
    audiomatic.registerControl('particleCount', defaults.particleCount, {
      gainMax: 2000,
      min: 1,
      max: 5000,
    })
    const particleCountCtrl = particleFolder
      .add(controls.value, 'particleCount', 1, 5000)
      .step(1)
      .name('count')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleCount')(v)
        audiomatic.updateControlBase('particleCount', v)
      })
    addTooltip(particleCountCtrl, 'Max simultaneous particles')
    addLabelReset(particleCountCtrl, 'particleCount')
    audiomatic.registerControl('particleLifetime', defaults.particleLifetime, {
      gainMax: 10,
      min: 0.1,
      max: 20,
    })
    const particleLifetimeCtrl = particleFolder
      .add(controls.value, 'particleLifetime', 0.1, 20)
      .step(0.1)
      .name('lifetime')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleLifetime')(v)
        audiomatic.updateControlBase('particleLifetime', v)
      })
    addTooltip(particleLifetimeCtrl, 'Particle lifetime in seconds')
    addLabelReset(particleLifetimeCtrl, 'particleLifetime')
    audiomatic.registerControl(
      'particleSpawnRate',
      defaults.particleSpawnRate,
      { gainMax: 100, min: 0, max: 200 },
    )
    const particleSpawnRateCtrl = particleFolder
      .add(controls.value, 'particleSpawnRate', 0, 200)
      .step(1)
      .name('spawn rate')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleSpawnRate')(v)
        audiomatic.updateControlBase('particleSpawnRate', v)
      })
    addTooltip(particleSpawnRateCtrl, 'Particles spawned per frame at pointer')
    addLabelReset(particleSpawnRateCtrl, 'particleSpawnRate')
    audiomatic.registerControl('particleSize', defaults.particleSize, {
      gainMax: 30,
      min: 1,
      max: 64,
    })
    const particleSizeCtrl = particleFolder
      .add(controls.value, 'particleSize', 1, 64)
      .step(1)
      .name('size')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleSize')(v)
        audiomatic.updateControlBase('particleSize', v)
      })
    addTooltip(particleSizeCtrl, 'Particle point size in screen pixels')
    addLabelReset(particleSizeCtrl, 'particleSize')
    audiomatic.registerControl('particleSpeed', defaults.particleSpeed, {
      gainMax: 5,
      min: 0,
      max: 10,
    })
    const particleSpeedCtrl = particleFolder
      .add(controls.value, 'particleSpeed', 0, 10)
      .step(0.1)
      .name('speed')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleSpeed')(v)
        audiomatic.updateControlBase('particleSpeed', v)
      })
    addTooltip(particleSpeedCtrl, 'Initial spawn velocity scale')
    addLabelReset(particleSpeedCtrl, 'particleSpeed')
    audiomatic.registerControl(
      'particleColorVariance',
      defaults.particleColorVariance,
      { gainMax: 0.5, min: 0, max: 1 },
    )
    const particleColorVarianceCtrl = particleFolder
      .add(controls.value, 'particleColorVariance', 0, 1)
      .step(0.01)
      .name('color variance')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleColorVariance')(v)
        audiomatic.updateControlBase('particleColorVariance', v)
      })
    addTooltip(particleColorVarianceCtrl, 'Hue variance of spawned particles')
    addLabelReset(particleColorVarianceCtrl, 'particleColorVariance')
    audiomatic.registerControl(
      'particleSizeVariance',
      defaults.particleSizeVariance,
      { gainMax: 0.5, min: 0, max: 1 },
    )
    const particleSizeVarianceCtrl = particleFolder
      .add(controls.value, 'particleSizeVariance', 0, 1)
      .step(0.01)
      .name('size variance')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleSizeVariance')(v)
        audiomatic.updateControlBase('particleSizeVariance', v)
      })
    addTooltip(
      particleSizeVarianceCtrl,
      'Spread of particle sizes baked at spawn (like color variance)',
    )
    addLabelReset(particleSizeVarianceCtrl, 'particleSizeVariance')

    const turbulenceFolder = particleSystemFolder.addFolder('Turbulence')
    audiomatic.registerControl(
      'particleTurbFriction',
      defaults.particleTurbFriction,
      { gainMax: 0.15, min: 0.8, max: 1 },
    )
    const particleTurbFrictionCtrl = turbulenceFolder
      .add(controls.value, 'particleTurbFriction', 0.8, 1)
      .step(0.001)
      .name('friction')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleTurbFriction')(v)
        audiomatic.updateControlBase('particleTurbFriction', v)
      })
    addTooltip(
      particleTurbFrictionCtrl,
      'Velocity damping per frame (lower = stops faster)',
    )
    addLabelReset(particleTurbFrictionCtrl, 'particleTurbFriction')
    audiomatic.registerControl(
      'particleTurbFrequency',
      defaults.particleTurbFrequency,
      { gainMax: 5, min: 0.01, max: 10 },
    )
    const particleTurbFrequencyCtrl = turbulenceFolder
      .add(controls.value, 'particleTurbFrequency', 0.01, 10)
      .step(0.01)
      .name('frequency')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleTurbFrequency')(v)
        audiomatic.updateControlBase('particleTurbFrequency', v)
      })
    addTooltip(particleTurbFrequencyCtrl, 'Spatial scale of turbulence noise')
    addLabelReset(particleTurbFrequencyCtrl, 'particleTurbFrequency')
    audiomatic.registerControl(
      'particleTurbAmplitude',
      defaults.particleTurbAmplitude,
      { gainMax: 3, min: 0, max: 5 },
    )
    const particleTurbAmplitudeCtrl = turbulenceFolder
      .add(controls.value, 'particleTurbAmplitude', 0, 5)
      .step(0.01)
      .name('amplitude')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleTurbAmplitude')(v)
        audiomatic.updateControlBase('particleTurbAmplitude', v)
      })
    addTooltip(particleTurbAmplitudeCtrl, 'Turbulence force strength')
    addLabelReset(particleTurbAmplitudeCtrl, 'particleTurbAmplitude')
    const particleTurbOctavesCtrl = turbulenceFolder
      .add(controls.value, 'particleTurbOctaves', 1, 8)
      .step(1)
      .name('octaves')
      .onChange(makeOnChange('particleTurbOctaves'))
    addTooltip(
      particleTurbOctavesCtrl,
      'Number of noise layers (more = detail, slower)',
    )
    addLabelReset(particleTurbOctavesCtrl, 'particleTurbOctaves')
    audiomatic.registerControl(
      'particleTurbLacunarity',
      defaults.particleTurbLacunarity,
      { gainMax: 2, min: 1, max: 4 },
    )
    const particleTurbLacunarityCtrl = turbulenceFolder
      .add(controls.value, 'particleTurbLacunarity', 1, 4)
      .step(0.01)
      .name('lacunarity')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleTurbLacunarity')(v)
        audiomatic.updateControlBase('particleTurbLacunarity', v)
      })
    addTooltip(particleTurbLacunarityCtrl, 'Frequency multiplier per octave')
    addLabelReset(particleTurbLacunarityCtrl, 'particleTurbLacunarity')
    audiomatic.registerControl('particleTurbGain', defaults.particleTurbGain, {
      gainMax: 0.5,
      min: 0,
      max: 1,
    })
    const particleTurbGainCtrl = turbulenceFolder
      .add(controls.value, 'particleTurbGain', 0, 1)
      .step(0.01)
      .name('gain')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleTurbGain')(v)
        audiomatic.updateControlBase('particleTurbGain', v)
      })
    addTooltip(particleTurbGainCtrl, 'Amplitude decay per octave')
    addLabelReset(particleTurbGainCtrl, 'particleTurbGain')

    const audioFolder = particleSystemFolder.addFolder('Audio Reactivity')
    addFolderToggle(audioFolder, 'particleAudioEnabled', v => {
      onControlChangeCallback?.('particleAudioEnabled', v, true)
    })
    audiomatic.registerControl(
      'particleAudioBirthGain',
      defaults.particleAudioBirthGain,
      { gainMax: 10 },
    )
    const particleAudioBirthGainCtrl = audioFolder
      .add(controls.value, 'particleAudioBirthGain', 0, 20)
      .step(0.01)
      .name('birth gain')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleAudioBirthGain')(v)
        audiomatic.updateControlBase('particleAudioBirthGain', v)
      })
    addTooltip(
      particleAudioBirthGainCtrl,
      'Audio energy baked at spawn — tapers to zero over the decay time',
    )
    addLabelReset(particleAudioBirthGainCtrl, 'particleAudioBirthGain')
    audiomatic.registerControl(
      'particleAudioBirthDecay',
      defaults.particleAudioBirthDecay,
      { gainMax: 10 },
    )
    const particleAudioBirthDecayCtrl = audioFolder
      .add(controls.value, 'particleAudioBirthDecay', 0, 20)
      .step(0.01)
      .name('birth decay')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleAudioBirthDecay')(v)
        audiomatic.updateControlBase('particleAudioBirthDecay', v)
      })
    addTooltip(
      particleAudioBirthDecayCtrl,
      'How quickly birth size boost fades (seconds); 0 = no boost',
    )
    addLabelReset(particleAudioBirthDecayCtrl, 'particleAudioBirthDecay')
    audiomatic.registerControl(
      'particleAudioPulseGain',
      defaults.particleAudioPulseGain,
      { gainMax: 3 },
    )
    const particleAudioPulseGainCtrl = audioFolder
      .add(controls.value, 'particleAudioPulseGain', 0, 5)
      .step(0.01)
      .name('pulse gain')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleAudioPulseGain')(v)
        audiomatic.updateControlBase('particleAudioPulseGain', v)
      })
    addTooltip(
      particleAudioPulseGainCtrl,
      'All alive particles pulse in size with current audio level',
    )
    addLabelReset(particleAudioPulseGainCtrl, 'particleAudioPulseGain')

    const particleSpiromotionFolder =
      particleSystemFolder.addFolder('Spiromotion')
    addFolderToggle(particleSpiromotionFolder, 'particlesSpiromotion', v => {
      onControlChangeCallback?.('particlesSpiromotion', v, true)
    })
    audiomatic.registerControl(
      'particleSpiromotionRadius1',
      defaults.particleSpiromotionRadius1,
      { gainMax: 300, min: -600, max: 600 },
    )
    const particleSpiroR1Ctrl = particleSpiromotionFolder
      .add(controls.value, 'particleSpiromotionRadius1', 0, 600)
      .step(1)
      .name('radius 1')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleSpiromotionRadius1')(v)
        audiomatic.updateControlBase('particleSpiromotionRadius1', v)
      })
    addLabelReset(particleSpiroR1Ctrl, 'particleSpiromotionRadius1')

    audiomatic.registerControl(
      'particleSpiromotionRadius2',
      defaults.particleSpiromotionRadius2,
      { gainMax: 300, min: -600, max: 600 },
    )
    const particleSpiroR2Ctrl = particleSpiromotionFolder
      .add(controls.value, 'particleSpiromotionRadius2', 0, 600)
      .step(1)
      .name('radius 2')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleSpiromotionRadius2')(v)
        audiomatic.updateControlBase('particleSpiromotionRadius2', v)
      })
    addLabelReset(particleSpiroR2Ctrl, 'particleSpiromotionRadius2')

    audiomatic.registerControl(
      'particleSpiromotionSpeed1',
      defaults.particleSpiromotionSpeed1,
      { gainMax: 3, min: -2, max: 2 },
    )
    const particleSpiroS1Ctrl = particleSpiromotionFolder
      .add(controls.value, 'particleSpiromotionSpeed1', -3, 3)
      .step(0.001)
      .name('speed 1')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleSpiromotionSpeed1')(v)
        audiomatic.updateControlBase('particleSpiromotionSpeed1', v)
      })
    addLabelReset(particleSpiroS1Ctrl, 'particleSpiromotionSpeed1')

    audiomatic.registerControl(
      'particleSpiromotionSpeed2',
      defaults.particleSpiromotionSpeed2,
      { gainMax: 3, min: -2, max: 2 },
    )
    const particleSpiroS2Ctrl = particleSpiromotionFolder
      .add(controls.value, 'particleSpiromotionSpeed2', -3, 3)
      .step(0.001)
      .name('speed 2')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleSpiromotionSpeed2')(v)
        audiomatic.updateControlBase('particleSpiromotionSpeed2', v)
      })
    addLabelReset(particleSpiroS2Ctrl, 'particleSpiromotionSpeed2')

    // Feedback folder (open by default)
    const fbk = guiInstance.addFolder('Feedback')
    styleFolderTitle(fbk, folderColors[7])
    fbk.open()

    // Feedback opacity at top of Feedback folder
    audiomatic.registerControl('feedbackopacity', defaults.feedbackopacity, {
      gainMax: 1,
      min: 0,
      max: 1,
      normalized: true,
    })
    const feedbackOpacityCtrl = fbk
      .add(controls.value, 'feedbackopacity', 0, 1)
      .step(0.001)
      .name('feedback opacity')
      .listen()
      .onChange((v: number) => {
        makeOnChange('feedbackopacity')(v)
        audiomatic.updateControlBase('feedbackopacity', v)
      })
    addTooltip(feedbackOpacityCtrl, 'Opacity of feedback texture layer')
    addLabelReset(feedbackOpacityCtrl, 'feedbackopacity')

    // Camera Z
    audiomatic.registerControl('cameraZ', defaults.cameraZ, {
      gainMax: 200,
      min: -200,
      max: 200,
    })
    const cameraZCtrl = fbk
      .add(controls.value, 'cameraZ', -200, 200)
      .step(5)
      .name('camera Z')
      .listen()
      .onChange((v: number) => {
        makeOnChange('cameraZ')(v)
        audiomatic.updateControlBase('cameraZ', v)
      })
    addTooltip(cameraZCtrl, 'Move the 3D camera forward/backward')
    addLabelReset(cameraZCtrl, 'cameraZ')

    // Vertex jitter toggle
    const vertexJitterCtrl = fbk
      .add(controls.value, 'vertexJitterEnabled')
      .name('vertex jitter')
      .onChange(makeOnChange('vertexJitterEnabled', true))
    addTooltip(
      vertexJitterCtrl,
      'Enable random vertex displacement on feedback planes',
    )

    // Reset jitter button
    const resetJitterObj = {
      resetJitter: () => callbacks?.vertexJitterEnabled?.('reset'),
    }
    const resetJitterCtrl = fbk
      .add(resetJitterObj, 'resetJitter')
      .name('reset jitter')
    addTooltip(resetJitterCtrl, 'Reset plane vertices to original positions')

    // Blend mode dropdown
    const blendModeNames = Object.keys(blendModePresets)
    const blendModeCtrl = fbk
      .add(controls.value, 'fbBlendMode', blendModeNames)
      .name('blend mode')
    addTooltip(blendModeCtrl, 'Blending preset for feedback material')

    // Custom blend subfolder (only shown for custom blend modes)
    const customBlendFolder = fbk.addFolder('custom')

    // Helper functions to update individual blend labels
    const updateEquationLabel = () => {
      controls.value.fbBlendEquationLabel =
        blendEquationNames[controls.value.fbBlendEquation] ||
        controls.value.fbBlendEquation.toString()
      equationLabelController.updateDisplay()
    }
    const updateSrcLabel = () => {
      controls.value.fbBlendSrcLabel =
        blendFactorNames[controls.value.fbBlendSrc] ||
        controls.value.fbBlendSrc.toString()
      srcLabelController.updateDisplay()
    }
    const updateDstLabel = () => {
      controls.value.fbBlendDstLabel =
        blendFactorNames[controls.value.fbBlendDst] ||
        controls.value.fbBlendDst.toString()
      dstLabelController.updateDisplay()
    }

    // Add controls to custom blend subfolder
    const equationLabelController = customBlendFolder
      .add(controls.value, 'fbBlendEquationLabel')
      .name('')
      .listen()
    equationLabelController.domElement.style.pointerEvents = 'none'
    equationLabelController.domElement.style.opacity = '0.7'
    equationLabelController.domElement.style.width = '100%'

    const equationController = customBlendFolder
      .add(controls.value, 'fbBlendEquation', 100, 104)
      .step(1)
      .name('equation')
      .onChange((value: number) => {
        updateEquationLabel()
        storedCallbacks?.fbBlendEquation?.(value)
        onControlChangeCallback?.('fbBlendEquation', value, false)
      })
    addTooltip(equationController, 'WebGL blend equation (Add, Subtract, etc.)')
    addLabelReset(equationController, 'fbBlendEquation')

    const srcLabelController = customBlendFolder
      .add(controls.value, 'fbBlendSrcLabel')
      .name('')
      .listen()
    srcLabelController.domElement.style.pointerEvents = 'none'
    srcLabelController.domElement.style.opacity = '0.7'
    srcLabelController.domElement.style.width = '100%'

    const srcController = customBlendFolder
      .add(controls.value, 'fbBlendSrc', 200, 210)
      .step(1)
      .name('src')
      .onChange((value: number) => {
        updateSrcLabel()
        storedCallbacks?.fbBlendSrc?.(value)
        onControlChangeCallback?.('fbBlendSrc', value, false)
      })
    addTooltip(srcController, 'Source blend factor')
    addLabelReset(srcController, 'fbBlendSrc')

    const dstLabelController = customBlendFolder
      .add(controls.value, 'fbBlendDstLabel')
      .name('')
      .listen()
    dstLabelController.domElement.style.pointerEvents = 'none'
    dstLabelController.domElement.style.opacity = '0.7'
    dstLabelController.domElement.style.width = '100%'

    const dstController = customBlendFolder
      .add(controls.value, 'fbBlendDst', 200, 209)
      .step(1)
      .name('dst')
      .onChange((value: number) => {
        updateDstLabel()
        storedCallbacks?.fbBlendDst?.(value)
        onControlChangeCallback?.('fbBlendDst', value, false)
      })
    addTooltip(dstController, 'Destination blend factor')
    addLabelReset(dstController, 'fbBlendDst')

    // Helper to show/hide the custom blend folder
    const setCustomBlendVisible = (visible: boolean) => {
      const folderLi = customBlendFolder.domElement.parentElement
      if (folderLi) {
        folderLi.style.display = visible ? '' : 'none'
      }
      if (visible) {
        customBlendFolder.open()
      }
    }

    // Set up blend mode change handler
    blendModeCtrl.onChange((value: boolean | number | string) => {
      // Get the preset values for this mode
      const preset = blendModePresets[value as keyof typeof blendModePresets]
      if (preset) {
        // Auto-set equation, src, dst from preset
        controls.value.fbBlendEquation = preset.equation
        controls.value.fbBlendSrc = preset.src
        controls.value.fbBlendDst = preset.dst

        // Update the labels and controllers
        updateEquationLabel()
        updateSrcLabel()
        updateDstLabel()
        equationController.updateDisplay()
        srcController.updateDisplay()
        dstController.updateDisplay()

        // Trigger callbacks for the equation values
        storedCallbacks?.fbBlendEquation?.(preset.equation)
        storedCallbacks?.fbBlendSrc?.(preset.src)
        storedCallbacks?.fbBlendDst?.(preset.dst)

        // Broadcast equation values
        onControlChangeCallback?.('fbBlendEquation', preset.equation, true)
        onControlChangeCallback?.('fbBlendSrc', preset.src, true)
        onControlChangeCallback?.('fbBlendDst', preset.dst, true)

        // Show/hide custom blend folder based on whether this mode uses CustomBlending
        setCustomBlendVisible(preset.threeMode === 5)
      }

      // Trigger main blend mode callback and broadcast
      storedCallbacks?.fbBlendMode?.(value)
      onControlChangeCallback?.('fbBlendMode', value, true)
    })

    // Hide custom blend folder by default if not using custom blending
    const currentPreset =
      blendModePresets[
        controls.value.fbBlendMode as keyof typeof blendModePresets
      ]
    setCustomBlendVisible(currentPreset?.threeMode === 5)
    // Feedback effects compound in the loop, so use very small ranges
    const feedbackNegativeCtrl = fbk
      .add(controls.value, 'feedbackNegative')
      .name('negative')
      .onChange(makeOnChange('feedbackNegative', true))
    addTooltip(feedbackNegativeCtrl, 'Invert feedback image colors each frame')
    audiomatic.registerControl('fbGamma', defaults.fbGamma, {
      gainMax: 2,
      min: 0.1,
      max: 3,
    })
    const fbGammaCtrl = fbk
      .add(controls.value, 'fbGamma', 0.1, 3)
      .step(0.01)
      .name('gamma')
      .listen()
      .onChange((v: number) => {
        makeOnChange('fbGamma')(v)
        audiomatic.updateControlBase('fbGamma', v)
      })
    addTooltip(fbGammaCtrl, 'Gamma curve adjustment (compounds each frame)')
    addLabelReset(fbGammaCtrl, 'fbGamma', 1)
    audiomatic.registerControl('fbBrightness', defaults.fbBrightness, {
      gainMax: 0.5,
      min: -0.2,
      max: 1,
    })
    const fbBrightnessCtrl = fbk
      .add(controls.value, 'fbBrightness', -0.2, 1)
      .step(0.001)
      .name('brightness')
      .listen()
      .onChange((v: number) => {
        makeOnChange('fbBrightness')(v)
        audiomatic.updateControlBase('fbBrightness', v)
      })
    addTooltip(fbBrightnessCtrl, 'Brightness shift (compounds each frame)')
    addLabelReset(fbBrightnessCtrl, 'fbBrightness', 0)
    audiomatic.registerControl('fbContrast', defaults.fbContrast, {
      gainMax: 0.5,
      min: -0.75,
      max: 0.75,
    })
    const fbContrastCtrl = fbk
      .add(controls.value, 'fbContrast', -0.75, 0.75)
      .step(0.001)
      .name('contrast')
      .listen()
      .onChange((v: number) => {
        makeOnChange('fbContrast')(v)
        audiomatic.updateControlBase('fbContrast', v)
      })
    addTooltip(fbContrastCtrl, 'Contrast adjustment (compounds each frame)')
    addLabelReset(fbContrastCtrl, 'fbContrast', 0)
    audiomatic.registerControl('fbHue', defaults.fbHue, {
      gainMax: 3,
      min: -3.14,
      max: 3.14,
    })
    const fbHueCtrl = fbk
      .add(controls.value, 'fbHue', -3.14, 3.14)
      .step(0.01)
      .name('hue')
      .listen()
      .onChange((v: number) => {
        makeOnChange('fbHue')(v)
        audiomatic.updateControlBase('fbHue', v)
      })
    addTooltip(fbHueCtrl, 'Hue rotation in radians (compounds each frame)')
    addLabelReset(fbHueCtrl, 'fbHue', 0)
    fbHueLi = fbHueCtrl.domElement.closest('li') as HTMLElement | null
    audiomatic.registerControl('fbSaturation', defaults.fbSaturation, {
      gainMax: 2,
      min: -1,
      max: 3,
    })
    const fbSaturationCtrl = fbk
      .add(controls.value, 'fbSaturation', -1, 3)
      .step(0.01)
      .name('saturation')
      .listen()
      .onChange((v: number) => {
        makeOnChange('fbSaturation')(v)
        audiomatic.updateControlBase('fbSaturation', v)
      })
    addTooltip(fbSaturationCtrl, 'Saturation adjustment (compounds each frame)')
    addLabelReset(fbSaturationCtrl, 'fbSaturation', 0)
    const lumaMaskCtrl = fbk.add(controls.value, 'lumaMask').name('luma mask')
    addTooltip(lumaMaskCtrl, 'Make dark pixels transparent based on luminance')
    const lumaMaskInvertCtrl = fbk
      .add(controls.value, 'lumaMaskInvert')
      .name('luma invert')
      .onChange(makeOnChange('lumaMaskInvert', true))
    addTooltip(
      lumaMaskInvertCtrl,
      'Invert luma mask (blacks opaque, whites transparent)',
    )
    const lumaBlackPointCtrl = fbk
      .add(controls.value, 'lumaBlackPoint', 0, 1)
      .step(0.01)
      .name('luma black')
      .onChange(makeOnChange('lumaBlackPoint'))
    addTooltip(lumaBlackPointCtrl, 'Black point for feedback luma mask levels')
    addLabelReset(lumaBlackPointCtrl, 'lumaBlackPoint', 0)
    const lumaWhitePointCtrl = fbk
      .add(controls.value, 'lumaWhitePoint', 0, 1)
      .step(0.01)
      .name('luma white')
      .onChange(makeOnChange('lumaWhitePoint'))
    addTooltip(lumaWhitePointCtrl, 'White point for feedback luma mask levels')
    addLabelReset(lumaWhitePointCtrl, 'lumaWhitePoint', 1)
    // Logarithmic luma gamma: slider is 0–100 linear, mapped to 0–100 gamma
    // via exponential curve so low end has finer increments
    // Mapping: gamma = 0.01 * (10^(slider/50) - 1) → slider 0=0, ~50=1.0, 100=100
    const sliderToLumaGamma = (s: number) =>
      s <= 0 ? 0 : 0.01 * (Math.pow(10, s / 50) - 1)
    const lumaGammaToSlider = (gamma: number) =>
      gamma <= 0 ? 0 : 50 * Math.log10(gamma / 0.01 + 1)
    const lumaGammaProxy = {
      value: lumaGammaToSlider(controls.value.lumaGamma),
    }
    const lumaGammaCtrl = fbk
      .add(lumaGammaProxy, 'value', 0, 100)
      .step(0.1)
      .name('luma gamma')
      .onChange((sliderVal: number) => {
        const gamma = Math.round(sliderToLumaGamma(sliderVal) * 100) / 100
        controls.value.lumaGamma = gamma
        makeOnChange('lumaGamma')(gamma)
      })
    addTooltip(
      lumaGammaCtrl,
      '0 = fully transparent, 1 = linear luminosity, higher = more opaque',
    )
    // Reset to gamma=1.0 (slider≈50)
    const lumaGammaResetLabel = lumaGammaCtrl.domElement
      .closest('li')
      ?.querySelector('.property-name') as HTMLElement | null
    if (lumaGammaResetLabel) {
      lumaGammaResetLabel.style.cursor = 'pointer'
      const reset = (e: Event) => {
        e.preventDefault()
        controls.value.lumaGamma = 1.0
        lumaGammaProxy.value = lumaGammaToSlider(1.0)
        lumaGammaCtrl.updateDisplay()
        makeOnChange('lumaGamma')(1.0)
      }
      lumaGammaResetLabel.addEventListener('click', reset)
      lumaGammaResetLabel.addEventListener('touchend', reset)
    }
    // Register proxy updater for programmatic changes (snapshots, party sync)
    lumaGammaProxyUpdate = (gamma: number) => {
      lumaGammaProxy.value = lumaGammaToSlider(gamma)
      lumaGammaCtrl.updateDisplay()
    }
    // Show/hide luma invert and gamma based on lumaMask toggle
    lumaMaskInvertLi = lumaMaskInvertCtrl.domElement.closest('li')!
    lumaGammaLi = lumaGammaCtrl.domElement.closest('li')!
    lumaBlackPointLi = lumaBlackPointCtrl.domElement.closest('li')!
    lumaWhitePointLi = lumaWhitePointCtrl.domElement.closest('li')!
    const lumaSubDisplay = controls.value.lumaMask ? '' : 'none'
    lumaMaskInvertLi.style.display = lumaSubDisplay
    lumaGammaLi.style.display = lumaSubDisplay
    lumaBlackPointLi.style.display = lumaSubDisplay
    lumaWhitePointLi.style.display = lumaSubDisplay
    lumaMaskCtrl.onChange((value: boolean) => {
      const display = value ? '' : 'none'
      lumaMaskInvertCtrl.domElement.closest('li')!.style.display = display
      lumaGammaCtrl.domElement.closest('li')!.style.display = display
      lumaBlackPointCtrl.domElement.closest('li')!.style.display = display
      lumaWhitePointCtrl.domElement.closest('li')!.style.display = display
      makeOnChange('lumaMask', true)(value)
    })

    // Envelopes folder (per feedback plane)
    const envelopes = guiInstance.addFolder('Envelopes')
    styleFolderTitle(envelopes, folderColors[8])
    envelopes.open()

    let borderOpacityLi: HTMLElement | null = null

    const applyEnvBorderClass = (show: boolean) => {
      document.getElementById('scaledContainer')?.classList.toggle('show-env-borders', show)
    }

    envelopes
      .add(controls.value, 'showEnvelopeBorders')
      .name('show borders')
      .onChange((value: boolean) => {
        makeOnChange('showEnvelopeBorders')(value)
        if (borderOpacityLi) borderOpacityLi.style.display = value ? '' : 'none'
        applyEnvBorderClass(value)
      })

    const borderOpacityCtrl = envelopes
      .add(controls.value, 'envelopeBorderOpacity', 0, 1)
      .step(0.01)
      .name('border opacity')
      .onChange((value: number) => {
        document.getElementById('scaledContainer')
          ?.style.setProperty('--env-border-opacity', String(value))
        makeOnChange('envelopeBorderOpacity')(value)
      })

    borderOpacityLi = (borderOpacityCtrl as unknown as { __li: HTMLElement }).__li
    borderOpacityLi.style.display = controls.value.showEnvelopeBorders ? '' : 'none'
    const scaledContainer = document.getElementById('scaledContainer')
    scaledContainer?.style.setProperty('--env-border-opacity', String(controls.value.envelopeBorderOpacity))
    applyEnvBorderClass(controls.value.showEnvelopeBorders)

    borderOpacityLi.querySelector('.property-name')?.addEventListener('dblclick', () => {
      controls.value.envelopeBorderOpacity = 0.5
      borderOpacityCtrl.updateDisplay()
      document.getElementById('scaledContainer')?.style.setProperty('--env-border-opacity', '0.5')
      makeOnChange('envelopeBorderOpacity')(0.5)
    })

    injectRadioGroup(envelopes, [
      { value: 'env-affine', iconSrc: _iconAffine, label: 'Envelope affine' },
      {
        value: 'env-trackball',
        iconSrc: _iconTrackball,
        label: 'Envelope trackball',
      },
    ])

    // Global drift friction (applies to both envelopes)
    const driftFrictionCtrl = envelopes
      .add(controls.value, 'driftFriction', 0, 1.0)
      .step(0.01)
      .name('drift friction')
      .onChange(makeOnChange('driftFriction'))
    addTooltip(
      driftFrictionCtrl,
      'Damping for gesture momentum (0=none, 1=full)',
    )
    addLabelReset(driftFrictionCtrl, 'driftFriction')

    const bounceRadiusCtrl = envelopes
      .add(controls.value, 'bounceRadius', 0, 2048)
      .step(1)
      .name('bounce radius')
      .onChange(makeOnChange('bounceRadius'))
    addTooltip(
      bounceRadiusCtrl,
      'Circular barrier radius for drift bounce (0=disabled)',
    )
    addLabelReset(bounceRadiusCtrl, 'bounceRadius')

    const env0 = envelopes.addFolder('env1')
    const env0RotationCtrl = env0
      .add(controls.value, 'env0Rotation', -360, 360)
      .step(0.1)
      .name('rotation')
      .listen()
      .onChange(makeOnChange('env0Rotation'))
    addTooltip(env0RotationCtrl, 'Gesture rotation in degrees')
    addLabelReset(env0RotationCtrl, 'env0Rotation', undefined, 'env0Rotation')
    audiomatic.registerControl(
      'env0AmbientRotation',
      defaults.env0AmbientRotation,
      { gainMax: 0.005, min: -0.005, max: 0.005 },
    )
    const env0RotDriftCtrl = env0
      .add(controls.value, 'env0AmbientRotation', -0.005, 0.005)
      .step(0.0001)
      .name('rotation drift')
      .listen()
      .onChange((v: number) => {
        makeOnChange('env0AmbientRotation')(v)
        audiomatic.updateControlBase('env0AmbientRotation', v)
      })
    addTooltip(env0RotDriftCtrl, 'Continuous 2D rotation per frame')
    addLabelReset(env0RotDriftCtrl, 'env0AmbientRotation')
    audiomatic.registerControl('env0QuatDriftX', defaults.env0QuatDriftX, {
      gainMax: 0.01,
      min: -0.01,
      max: 0.01,
    })
    const env0QuatXCtrl = env0
      .add(controls.value, 'env0QuatDriftX', -0.01, 0.01)
      .step(0.0001)
      .name('quat drift X')
      .listen()
      .onChange((v: number) => {
        makeOnChange('env0QuatDriftX')(v)
        audiomatic.updateControlBase('env0QuatDriftX', v)
      })
    addTooltip(env0QuatXCtrl, '3D rotation drift around X axis')
    addLabelReset(env0QuatXCtrl, 'env0QuatDriftX')
    audiomatic.registerControl('env0QuatDriftY', defaults.env0QuatDriftY, {
      gainMax: 0.01,
      min: -0.01,
      max: 0.01,
    })
    const env0QuatYCtrl = env0
      .add(controls.value, 'env0QuatDriftY', -0.01, 0.01)
      .step(0.0001)
      .name('quat drift Y')
      .listen()
      .onChange((v: number) => {
        makeOnChange('env0QuatDriftY')(v)
        audiomatic.updateControlBase('env0QuatDriftY', v)
      })
    addTooltip(env0QuatYCtrl, '3D rotation drift around Y axis')
    addLabelReset(env0QuatYCtrl, 'env0QuatDriftY')
    const env0TrackballResetObj = {
      resetTrackball: () => callbacks?.env0Rotation?.('trackball-reset'),
    }
    const env0TrackballResetCtrl = env0
      .add(env0TrackballResetObj, 'resetTrackball')
      .name('reset trackball')
    addTooltip(
      env0TrackballResetCtrl,
      'Reset 3D trackball rotation to identity',
    )
    const env0TbXBtnObj = { open: () => {} }
    const env0TbXBtnCtrl = env0.add(env0TbXBtnObj, 'open').name('trackball X')
    env0TbXBtnObj.open = () => {
      const li = env0TbXBtnCtrl.domElement.closest('li') as HTMLElement
      audiomaticLabelOpenerFn?.(
        'env1 Trackball X',
        audiomatic.bindings.env0TrackballX,
        li,
        5,
      )
    }
    const env0TbXLabel = env0TbXBtnCtrl.domElement
      .closest('li')
      ?.querySelector('.property-name') as HTMLElement | null
    if (env0TbXLabel) {
      env0TbXLabel.style.cursor = 'pointer'
      env0TbXLabel.addEventListener('click', () => {
        audiomaticLabelOpenerFn?.(
          'env1 Trackball X',
          audiomatic.bindings.env0TrackballX,
          env0TbXLabel,
          5,
        )
      })
      const dot = document.createElement('span')
      dot.style.cssText =
        'display:inline-block;width:5px;height:5px;border-radius:50%;background:#4CAF50;margin-left:5px;vertical-align:middle;opacity:0;transition:opacity 0.2s;pointer-events:none;'
      env0TbXLabel.appendChild(dot)
      watchEffect(() => {
        dot.style.opacity = audiomatic.bindings.env0TrackballX.enabled
          ? '1'
          : '0'
      })
    }
    const env0TbYBtnObj = { open: () => {} }
    const env0TbYBtnCtrl = env0.add(env0TbYBtnObj, 'open').name('trackball Y')
    env0TbYBtnObj.open = () => {
      const li = env0TbYBtnCtrl.domElement.closest('li') as HTMLElement
      audiomaticLabelOpenerFn?.(
        'env1 Trackball Y',
        audiomatic.bindings.env0TrackballY,
        li,
        5,
      )
    }
    const env0TbYLabel = env0TbYBtnCtrl.domElement
      .closest('li')
      ?.querySelector('.property-name') as HTMLElement | null
    if (env0TbYLabel) {
      env0TbYLabel.style.cursor = 'pointer'
      env0TbYLabel.addEventListener('click', () => {
        audiomaticLabelOpenerFn?.(
          'env1 Trackball Y',
          audiomatic.bindings.env0TrackballY,
          env0TbYLabel,
          5,
        )
      })
      const dot = document.createElement('span')
      dot.style.cssText =
        'display:inline-block;width:5px;height:5px;border-radius:50%;background:#4CAF50;margin-left:5px;vertical-align:middle;opacity:0;transition:opacity 0.2s;pointer-events:none;'
      env0TbYLabel.appendChild(dot)
      watchEffect(() => {
        dot.style.opacity = audiomatic.bindings.env0TrackballY.enabled
          ? '1'
          : '0'
      })
    }
    const env0ScaleCtrl = env0
      .add(controls.value, 'env0Scale', 0.01, 3)
      .step(0.01)
      .name('scale')
      .listen()
      .onChange(makeOnChange('env0Scale'))
    addTooltip(env0ScaleCtrl, 'Gesture uniform scale')
    addLabelReset(env0ScaleCtrl, 'env0Scale', 1, 'env0Scale')
    const env0ScaleXCtrl = env0
      .add(controls.value, 'env0ScaleX', -1.1, 1.1)
      .step(0.001)
      .name('scale X')
      .onChange(makeOnChange('env0ScaleX'))
    addTooltip(env0ScaleXCtrl, 'Horizontal scale (negative = flip)')
    addLabelReset(env0ScaleXCtrl, 'env0ScaleX', undefined, 'env0ScaleX')
    const env0ScaleYCtrl = env0
      .add(controls.value, 'env0ScaleY', -1.1, 1.1)
      .step(0.001)
      .name('scale Y')
      .onChange(makeOnChange('env0ScaleY'))
    addTooltip(env0ScaleYCtrl, 'Vertical scale (negative = flip)')
    addLabelReset(env0ScaleYCtrl, 'env0ScaleY', undefined, 'env0ScaleY')
    const env0PosXCtrl = env0
      .add(controls.value, 'env0PositionX', -1024, 1024)
      .step(1)
      .name('position X')
      .listen()
      .onChange(makeOnChange('env0PositionX'))
    addTooltip(env0PosXCtrl, 'Gesture translateX in pixels')
    addLabelReset(env0PosXCtrl, 'env0PositionX', undefined, 'env0PositionX')
    const env0PosYCtrl = env0
      .add(controls.value, 'env0PositionY', -1024, 1024)
      .step(1)
      .name('position Y')
      .listen()
      .onChange(makeOnChange('env0PositionY'))
    addTooltip(env0PosYCtrl, 'Gesture translateY in pixels')
    addLabelReset(env0PosYCtrl, 'env0PositionY', undefined, 'env0PositionY')
    const env0ZPosCtrl = env0
      .add(controls.value, 'env0ZPosition', -500, 500)
      .step(1)
      .name('position Z')
      .onChange(makeOnChange('env0ZPosition'))
    addTooltip(env0ZPosCtrl, 'Depth position of this envelope')
    addLabelReset(env0ZPosCtrl, 'env0ZPosition', undefined, 'env0ZPosition')
    const env0UseGLBCtrl = env0
      .add(controls.value, 'env0UseGLB')
      .name('use GLB')
      .onChange((value: boolean) => {
        storedCallbacks?.env0UseGLB?.(value)
        onControlChangeCallback?.('env0UseGLB', value, true)
        // Show/hide shape keys folder based on toggle
        if (shapeKeyFolders.env0) {
          shapeKeyFolders.env0.domElement.style.display = value ? '' : 'none'
        }
      })
    addTooltip(env0UseGLBCtrl, 'Use 3D model instead of flat plane')
    // Create shape keys folder for env0 (shown only when GLB is enabled)
    shapeKeyFolders.env0 = env0.addFolder('Shape Keys')
    shapeKeyFolders.env0.domElement.style.display = controls.value.env0UseGLB
      ? ''
      : 'none'
    processPendingShapeKeys('env0')

    const env1 = envelopes.addFolder('env2')
    const env1RotationCtrl = env1
      .add(controls.value, 'env1Rotation', -360, 360)
      .step(0.1)
      .name('rotation')
      .listen()
      .onChange(makeOnChange('env1Rotation'))
    addTooltip(env1RotationCtrl, 'Gesture rotation in degrees')
    addLabelReset(env1RotationCtrl, 'env1Rotation', undefined, 'env1Rotation')
    audiomatic.registerControl(
      'env1AmbientRotation',
      defaults.env1AmbientRotation,
      { gainMax: 0.005, min: -0.005, max: 0.005 },
    )
    const env1RotDriftCtrl = env1
      .add(controls.value, 'env1AmbientRotation', -0.005, 0.005)
      .step(0.0001)
      .name('rotation drift')
      .listen()
      .onChange((v: number) => {
        makeOnChange('env1AmbientRotation')(v)
        audiomatic.updateControlBase('env1AmbientRotation', v)
      })
    addTooltip(env1RotDriftCtrl, 'Continuous 2D rotation per frame')
    addLabelReset(env1RotDriftCtrl, 'env1AmbientRotation')
    audiomatic.registerControl('env1QuatDriftX', defaults.env1QuatDriftX, {
      gainMax: 0.01,
      min: -0.01,
      max: 0.01,
    })
    const env1QuatXCtrl = env1
      .add(controls.value, 'env1QuatDriftX', -0.01, 0.01)
      .step(0.0001)
      .name('quat drift X')
      .listen()
      .onChange((v: number) => {
        makeOnChange('env1QuatDriftX')(v)
        audiomatic.updateControlBase('env1QuatDriftX', v)
      })
    addTooltip(env1QuatXCtrl, '3D rotation drift around X axis')
    addLabelReset(env1QuatXCtrl, 'env1QuatDriftX')
    audiomatic.registerControl('env1QuatDriftY', defaults.env1QuatDriftY, {
      gainMax: 0.01,
      min: -0.01,
      max: 0.01,
    })
    const env1QuatYCtrl = env1
      .add(controls.value, 'env1QuatDriftY', -0.01, 0.01)
      .step(0.0001)
      .name('quat drift Y')
      .listen()
      .onChange((v: number) => {
        makeOnChange('env1QuatDriftY')(v)
        audiomatic.updateControlBase('env1QuatDriftY', v)
      })
    addTooltip(env1QuatYCtrl, '3D rotation drift around Y axis')
    addLabelReset(env1QuatYCtrl, 'env1QuatDriftY')
    const env1TrackballResetObj = {
      resetTrackball: () => callbacks?.env1Rotation?.('trackball-reset'),
    }
    const env1TrackballResetCtrl = env1
      .add(env1TrackballResetObj, 'resetTrackball')
      .name('reset trackball')
    addTooltip(
      env1TrackballResetCtrl,
      'Reset 3D trackball rotation to identity',
    )
    const env1TbXBtnObj = { open: () => {} }
    const env1TbXBtnCtrl = env1.add(env1TbXBtnObj, 'open').name('trackball X')
    env1TbXBtnObj.open = () => {
      const li = env1TbXBtnCtrl.domElement.closest('li') as HTMLElement
      audiomaticLabelOpenerFn?.(
        'env2 Trackball X',
        audiomatic.bindings.env1TrackballX,
        li,
        5,
      )
    }
    const env1TbXLabel = env1TbXBtnCtrl.domElement
      .closest('li')
      ?.querySelector('.property-name') as HTMLElement | null
    if (env1TbXLabel) {
      env1TbXLabel.style.cursor = 'pointer'
      env1TbXLabel.addEventListener('click', () => {
        audiomaticLabelOpenerFn?.(
          'env2 Trackball X',
          audiomatic.bindings.env1TrackballX,
          env1TbXLabel,
          5,
        )
      })
      const dot = document.createElement('span')
      dot.style.cssText =
        'display:inline-block;width:5px;height:5px;border-radius:50%;background:#4CAF50;margin-left:5px;vertical-align:middle;opacity:0;transition:opacity 0.2s;pointer-events:none;'
      env1TbXLabel.appendChild(dot)
      watchEffect(() => {
        dot.style.opacity = audiomatic.bindings.env1TrackballX.enabled
          ? '1'
          : '0'
      })
    }
    const env1TbYBtnObj = { open: () => {} }
    const env1TbYBtnCtrl = env1.add(env1TbYBtnObj, 'open').name('trackball Y')
    env1TbYBtnObj.open = () => {
      const li = env1TbYBtnCtrl.domElement.closest('li') as HTMLElement
      audiomaticLabelOpenerFn?.(
        'env2 Trackball Y',
        audiomatic.bindings.env1TrackballY,
        li,
        5,
      )
    }
    const env1TbYLabel = env1TbYBtnCtrl.domElement
      .closest('li')
      ?.querySelector('.property-name') as HTMLElement | null
    if (env1TbYLabel) {
      env1TbYLabel.style.cursor = 'pointer'
      env1TbYLabel.addEventListener('click', () => {
        audiomaticLabelOpenerFn?.(
          'env2 Trackball Y',
          audiomatic.bindings.env1TrackballY,
          env1TbYLabel,
          5,
        )
      })
      const dot = document.createElement('span')
      dot.style.cssText =
        'display:inline-block;width:5px;height:5px;border-radius:50%;background:#4CAF50;margin-left:5px;vertical-align:middle;opacity:0;transition:opacity 0.2s;pointer-events:none;'
      env1TbYLabel.appendChild(dot)
      watchEffect(() => {
        dot.style.opacity = audiomatic.bindings.env1TrackballY.enabled
          ? '1'
          : '0'
      })
    }
    const env1ScaleCtrl = env1
      .add(controls.value, 'env1Scale', 0.01, 3)
      .step(0.01)
      .name('scale')
      .listen()
      .onChange(makeOnChange('env1Scale'))
    addTooltip(env1ScaleCtrl, 'Gesture uniform scale')
    addLabelReset(env1ScaleCtrl, 'env1Scale', 1, 'env1Scale')
    const env1ScaleXCtrl = env1
      .add(controls.value, 'env1ScaleX', -1.1, 1.1)
      .step(0.001)
      .name('scale X')
      .onChange(makeOnChange('env1ScaleX'))
    addTooltip(env1ScaleXCtrl, 'Horizontal scale (negative = flip)')
    addLabelReset(env1ScaleXCtrl, 'env1ScaleX', undefined, 'env1ScaleX')
    const env1ScaleYCtrl = env1
      .add(controls.value, 'env1ScaleY', -1.1, 1.1)
      .step(0.001)
      .name('scale Y')
      .onChange(makeOnChange('env1ScaleY'))
    addTooltip(env1ScaleYCtrl, 'Vertical scale (negative = flip)')
    addLabelReset(env1ScaleYCtrl, 'env1ScaleY', undefined, 'env1ScaleY')
    const env1PosXCtrl = env1
      .add(controls.value, 'env1PositionX', -1024, 1024)
      .step(1)
      .name('position X')
      .listen()
      .onChange(makeOnChange('env1PositionX'))
    addTooltip(env1PosXCtrl, 'Gesture translateX in pixels')
    addLabelReset(env1PosXCtrl, 'env1PositionX', undefined, 'env1PositionX')
    const env1PosYCtrl = env1
      .add(controls.value, 'env1PositionY', -1024, 1024)
      .step(1)
      .name('position Y')
      .listen()
      .onChange(makeOnChange('env1PositionY'))
    addTooltip(env1PosYCtrl, 'Gesture translateY in pixels')
    addLabelReset(env1PosYCtrl, 'env1PositionY', undefined, 'env1PositionY')
    const env1ZPosCtrl = env1
      .add(controls.value, 'env1ZPosition', -500, 500)
      .step(1)
      .name('position Z')
      .onChange(makeOnChange('env1ZPosition'))
    addTooltip(env1ZPosCtrl, 'Depth position of this envelope')
    addLabelReset(env1ZPosCtrl, 'env1ZPosition', undefined, 'env1ZPosition')
    const env1UseGLBCtrl = env1
      .add(controls.value, 'env1UseGLB')
      .name('use GLB')
      .onChange((value: boolean) => {
        storedCallbacks?.env1UseGLB?.(value)
        onControlChangeCallback?.('env1UseGLB', value, true)
        // Show/hide shape keys folder based on toggle
        if (shapeKeyFolders.env1) {
          shapeKeyFolders.env1.domElement.style.display = value ? '' : 'none'
        }
      })
    addTooltip(env1UseGLBCtrl, 'Use 3D model instead of flat plane')
    // Create shape keys folder for env1 (shown only when GLB is enabled)
    shapeKeyFolders.env1 = env1.addFolder('Shape Keys')
    shapeKeyFolders.env1.domElement.style.display = controls.value.env1UseGLB
      ? ''
      : 'none'
    processPendingShapeKeys('env1')

    // Open subfolders by default
    env0.open()
    env1.open()

    // --- Envelope tabs: show env0/env1 as tabs instead of nested folders ---
    // Inject tab CSS once
    if (!document.getElementById('env-tab-style')) {
      const style = document.createElement('style')
      style.id = 'env-tab-style'
      style.textContent = `
        .env-tab-bar { display: flex; }
        .env-tab {
          flex: 1; padding: 5px 0; background: #1a1a1a; color: #999;
          border: none; border-bottom: 2px solid transparent;
          cursor: pointer; font: 11px/1 'Lucida Grande', sans-serif;
        }
        .env-tab:hover { color: #fff; }
        .env-tab.active { color: #fff; border-bottom-color: #2fa1d6; }
      `
      document.head.appendChild(style)
    }

    // Hide the native folder title <li> on both env folders
    const env0Title = env0.domElement.querySelector('.title') as HTMLElement
    const env1Title = env1.domElement.querySelector('.title') as HTMLElement
    if (env0Title) env0Title.style.display = 'none'
    if (env1Title) env1Title.style.display = 'none'

    // Get the <li> wrappers that dat.gui puts each folder in
    const env0Li = env0.domElement.parentElement as HTMLElement
    const env1Li = env1.domElement.parentElement as HTMLElement

    // Create tab bar inside an <li> to match dat.gui's <ul>/<li> structure
    const tabLi = document.createElement('li')
    const tabBar = document.createElement('div')
    tabBar.className = 'env-tab-bar'
    const tab0 = document.createElement('button')
    tab0.className = 'env-tab active'
    tab0.textContent = 'env1'
    const tab1 = document.createElement('button')
    tab1.className = 'env-tab'
    tab1.textContent = 'env2'
    tabBar.appendChild(tab0)
    tabBar.appendChild(tab1)
    tabLi.appendChild(tabBar)

    // Insert tab bar before env0's <li> in the envelopes <ul>
    env0Li.parentElement!.insertBefore(tabLi, env0Li)

    // Tab switching helper (reused by click handlers and selectEnvTab)
    const activateTab = (envIndex: 0 | 1) => {
      if (envIndex === 0) {
        tab0.classList.add('active')
        tab1.classList.remove('active')
        env0Li.style.display = ''
        env1Li.style.display = 'none'
      } else {
        tab1.classList.add('active')
        tab0.classList.remove('active')
        env1Li.style.display = ''
        env0Li.style.display = 'none'
      }
    }

    // Hide env1 by default
    activateTab(0)

    // Tab click handlers
    tab0.addEventListener('click', () => {
      activateTab(0)
      envTabSelectCallback?.(0)
    })
    tab1.addEventListener('click', () => {
      activateTab(1)
      envTabSelectCallback?.(1)
    })

    // Expose for programmatic switching
    envTabActivator = activateTab

    // Post Processing folder (last in GUI — display-only effects, not fed back)
    const pp = guiInstance.addFolder('Post Processing')
    styleFolderTitle(pp, folderColors[9])

    // ── Bloom ────────────────────────────────────────────────────────────────
    const bloomFolder = pp.addFolder('Bloom')
    addFolderToggle(bloomFolder, 'bloomEnabled', v => {
      callbacks?.bloomEnabled?.(v)
      onControlChangeCallback?.('bloomEnabled', v, true)
    })
    audiomatic.registerControl(
      'particleBloomThreshold',
      defaults.particleBloomThreshold,
      { gainMax: 1, min: 0, max: 1, normalized: true },
    )
    const particleBloomThresholdCtrl = bloomFolder
      .add(controls.value, 'particleBloomThreshold', 0, 1)
      .step(0.01)
      .name('threshold')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleBloomThreshold')(v)
        audiomatic.updateControlBase('particleBloomThreshold', v)
      })
    addTooltip(particleBloomThresholdCtrl, 'Luminance threshold for bloom glow')
    addLabelReset(particleBloomThresholdCtrl, 'particleBloomThreshold')
    audiomatic.registerControl(
      'particleBloomStrength',
      defaults.particleBloomStrength,
      { gainMax: 5, min: 0, max: 10 },
    )
    const particleBloomStrengthCtrl = bloomFolder
      .add(controls.value, 'particleBloomStrength', 0, 10)
      .step(0.01)
      .name('strength')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleBloomStrength')(v)
        audiomatic.updateControlBase('particleBloomStrength', v)
      })
    addTooltip(particleBloomStrengthCtrl, 'Bloom intensity')
    addLabelReset(particleBloomStrengthCtrl, 'particleBloomStrength')
    audiomatic.registerControl(
      'particleBloomRadius',
      defaults.particleBloomRadius,
      { gainMax: 1, min: 0, max: 1, normalized: true },
    )
    const particleBloomRadiusCtrl = bloomFolder
      .add(controls.value, 'particleBloomRadius', 0, 1)
      .step(0.01)
      .name('radius')
      .listen()
      .onChange((v: number) => {
        makeOnChange('particleBloomRadius')(v)
        audiomatic.updateControlBase('particleBloomRadius', v)
      })
    addTooltip(particleBloomRadiusCtrl, 'Bloom spread radius')
    addLabelReset(particleBloomRadiusCtrl, 'particleBloomRadius')

    // ── Color Remap ──────────────────────────────────────────────────────────
    const paletteFolder = pp.addFolder('Color Remap')
    addFolderToggle(paletteFolder, 'paletteRemapEnabled', v =>
      makeOnChange('paletteRemapEnabled', true)(v),
    )

    // Preset values mirrored from FractalScene — used for transitions in the GUI
    const PALETTE_GUI_PRESETS: Record<
      string,
      [
        [number, number, number],
        [number, number, number],
        [number, number, number],
        [number, number, number],
      ]
    > = {
      rainbow: [
        [0.5, 0.5, 0.5],
        [0.5, 0.5, 0.5],
        [1, 1, 1],
        [0, 0.333, 0.667],
      ],
      warm: [
        [0.5, 0.4, 0.1],
        [0.5, 0.4, 0.1],
        [1, 1, 2],
        [0, 0.1, 0.2],
      ],
      cool: [
        [0.2, 0.4, 0.6],
        [0.3, 0.3, 0.4],
        [1, 1, 0.5],
        [0.5, 0.6, 0.7],
      ],
      neon: [
        [0.5, 0.5, 0.5],
        [0.5, 0.5, 0.5],
        [2, 1, 0],
        [0.5, 0.2, 0.25],
      ],
      sunset: [
        [0.5, 0.3, 0.1],
        [0.5, 0.3, 0.2],
        [1, 1, 1],
        [0, 0.1, 0.2],
      ],
      ocean: [
        [0.2, 0.4, 0.5],
        [0.2, 0.2, 0.3],
        [1, 1, 0.5],
        [0.8, 0.9, 1.0],
      ],
      pastel: [
        [0.75, 0.75, 0.75],
        [0.25, 0.25, 0.25],
        [1, 1, 1],
        [0, 0.333, 0.667],
      ],
      forest: [
        [0.3, 0.4, 0.2],
        [0.2, 0.3, 0.1],
        [1, 2, 1],
        [0.1, 0, 0.2],
      ],
      acid: [
        [0.5, 0.5, 0.5],
        [0.5, 0.5, 0.5],
        [3, 1, 2],
        [0, 0.5, 0.25],
      ],
      aurora: [
        [0.3, 0.5, 0.6],
        [0.3, 0.3, 0.5],
        [1, 2, 0.5],
        [0.5, 0.3, 0.8],
      ],
      fire: [
        [0.5, 0.2, 0.0],
        [0.5, 0.2, 0.0],
        [1, 2, 0],
        [0, 0.1, 0],
      ],
      ice: [
        [0.4, 0.6, 0.8],
        [0.2, 0.3, 0.3],
        [0.5, 1, 1],
        [0.8, 0.9, 1.0],
      ],
    }
    const PALETTE_TRANSITION_KEYS = [
      'paletteAr',
      'paletteAg',
      'paletteAb',
      'paletteBr',
      'paletteBg',
      'paletteBb',
      'paletteCr',
      'paletteCg',
      'paletteCb',
      'paletteDr',
      'paletteDg',
      'paletteDb',
    ] as const

    const paletteNames = [
      'rainbow',
      'warm',
      'cool',
      'neon',
      'sunset',
      'ocean',
      'pastel',
      'forest',
      'acid',
      'aurora',
      'fire',
      'ice',
      'custom',
    ]
    paletteFolder
      .add(controls.value, 'palettePreset', paletteNames)
      .name('preset')
      .listen()
      .onChange((v: string) => {
        const p = PALETTE_GUI_PRESETS[v]
        const durationMs = controls.value.transitionTime * 1000
        if (!p || durationMs <= 0) {
          makeOnChange('palettePreset', true)(v)
          drawPaletteBar()
          return
        }
        // Capture current A/B/C/D before any update
        const from = PALETTE_TRANSITION_KEYS.map(
          k => controls.value[k] as number,
        )
        const to = [...p[0], ...p[1], ...p[2], ...p[3]]
        // Apply preset name + party sync immediately; reset uniforms to 'from' values
        makeOnChange('palettePreset', true)(v)
        PALETTE_TRANSITION_KEYS.forEach((k, i) => {
          ;(controls.value as unknown as Record<string, number>)[k] = from[i]
          storedCallbacks?.[k]?.(from[i])
        })
        // Animate A/B/C/D from → to
        const startTime = performance.now()
        const tick = () => {
          const elapsed = performance.now() - startTime
          const progress = Math.min(elapsed / durationMs, 1)
          const t =
            progress < 0.5
              ? 2 * progress * progress
              : -1 + (4 - 2 * progress) * progress
          PALETTE_TRANSITION_KEYS.forEach((k, i) => {
            const val = from[i] + (to[i] - from[i]) * t
            ;(controls.value as unknown as Record<string, number>)[k] = val
            storedCallbacks?.[k]?.(val)
          })
          drawPaletteBar()
          if (progress < 1) requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })

    audiomatic.registerControl('paletteBlend', defaults.paletteBlend, {
      gainMax: 1,
      min: 0,
      max: 1,
      normalized: true,
    })
    const paletteBlendCtrl = paletteFolder
      .add(controls.value, 'paletteBlend', 0, 1)
      .step(0.01)
      .name('blend')
      .listen()
      .onChange((v: number) => {
        makeOnChange('paletteBlend')(v)
        audiomatic.updateControlBase('paletteBlend', v)
      })
    addLabelReset(paletteBlendCtrl, 'paletteBlend', 1)

    audiomatic.registerControl('paletteHueOffset', defaults.paletteHueOffset, {
      gainMax: 1,
      min: 0,
      max: 1,
      normalized: true,
    })
    const paletteHueOffsetCtrl = paletteFolder
      .add(controls.value, 'paletteHueOffset', 0, 1)
      .step(0.001)
      .name('hue offset')
      .listen()
      .onChange((v: number) => {
        makeOnChange('paletteHueOffset')(v)
        audiomatic.updateControlBase('paletteHueOffset', v)
        drawPaletteBar()
      })
    addLabelReset(paletteHueOffsetCtrl, 'paletteHueOffset', 0)

    audiomatic.registerControl(
      'paletteHueOffsetDrift',
      defaults.paletteHueOffsetDrift,
      { gainMax: 0.005, min: -0.005, max: 0.005 },
    )
    const paletteHueOffsetDriftCtrl = paletteFolder
      .add(controls.value, 'paletteHueOffsetDrift', -0.005, 0.005)
      .step(0.0001)
      .name('offset drift')
      .listen()
      .onChange((v: number) => {
        makeOnChange('paletteHueOffsetDrift')(v)
        audiomatic.updateControlBase('paletteHueOffsetDrift', v)
      })
    addLabelReset(paletteHueOffsetDriftCtrl, 'paletteHueOffsetDrift', 0)

    // Palette bar — full-width gradient canvas injected above the A/B/C/D subfolders
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const palFolderUl = (paletteFolder as any).__ul as HTMLElement
    /* eslint-enable @typescript-eslint/no-explicit-any */
    const palBarLi = document.createElement('li')
    palBarLi.style.cssText =
      'padding:4px 6px;list-style:none;height:auto !important;'
    const palBarCanvas = document.createElement('canvas')
    palBarCanvas.width = 256
    palBarCanvas.height = 1
    palBarCanvas.style.cssText =
      'width:100%;height:20px;display:block;border-radius:3px;image-rendering:pixelated;'
    palBarLi.appendChild(palBarCanvas)
    palFolderUl.appendChild(palBarLi)
    const palBarCtx = palBarCanvas.getContext('2d')!

    const drawPaletteBar = () => {
      const c = controls.value
      const w = palBarCanvas.width
      const img = palBarCtx.createImageData(w, 1)
      const TAU = 6.28318
      for (let i = 0; i < w; i++) {
        const t = (i / w + c.paletteHueOffset) % 1
        const r = Math.max(
          0,
          Math.min(
            1,
            c.paletteAr +
              c.paletteBr * Math.cos(TAU * (c.paletteCr * t + c.paletteDr)),
          ),
        )
        const g = Math.max(
          0,
          Math.min(
            1,
            c.paletteAg +
              c.paletteBg * Math.cos(TAU * (c.paletteCg * t + c.paletteDg)),
          ),
        )
        const b = Math.max(
          0,
          Math.min(
            1,
            c.paletteAb +
              c.paletteBb * Math.cos(TAU * (c.paletteCb * t + c.paletteDb)),
          ),
        )
        img.data[i * 4] = (r * 255) | 0
        img.data[i * 4 + 1] = (g * 255) | 0
        img.data[i * 4 + 2] = (b * 255) | 0
        img.data[i * 4 + 3] = 255
      }
      palBarCtx.putImageData(img, 0, 0)
    }
    // Redraw whenever any palette parameter changes (covers snapshot loads and party sync)
    watchEffect(() => {
      const c = controls.value
      void (
        c.paletteAr +
        c.paletteAg +
        c.paletteAb +
        c.paletteBr +
        c.paletteBg +
        c.paletteBb +
        c.paletteCr +
        c.paletteCg +
        c.paletteCb +
        c.paletteDr +
        c.paletteDg +
        c.paletteDb +
        c.paletteHueOffset
      )
      drawPaletteBar()
    })

    // A/B/C/D subfolders for editable palette components
    const palRgb = (key: keyof GUIControls) => (v: number) => {
      makeOnChange(key)(v)
      audiomatic.updateControlBase(key as string, v)
      if (controls.value.palettePreset !== 'custom') {
        controls.value.palettePreset = 'custom'
        onControlChangeCallback?.('palettePreset', 'custom', false)
      }
      drawPaletteBar()
    }

    // Register A (offset) with audiomatic
    audiomatic.registerControl('paletteAr', defaults.paletteAr, {
      gainMax: 2,
      min: 0,
      max: 2,
      normalized: true,
    })
    audiomatic.registerControl('paletteAg', defaults.paletteAg, {
      gainMax: 2,
      min: 0,
      max: 2,
      normalized: true,
    })
    audiomatic.registerControl('paletteAb', defaults.paletteAb, {
      gainMax: 2,
      min: 0,
      max: 2,
      normalized: true,
    })
    const palAFolder = paletteFolder.addFolder('A (offset)')
    palAFolder.open()
    const palArCtrl = palAFolder
      .add(controls.value, 'paletteAr', 0, 2)
      .step(0.001)
      .name('red')
      .listen()
      .onChange(palRgb('paletteAr'))
    addLabelReset(palArCtrl, 'paletteAr')
    const palAgCtrl = palAFolder
      .add(controls.value, 'paletteAg', 0, 2)
      .step(0.001)
      .name('green')
      .listen()
      .onChange(palRgb('paletteAg'))
    addLabelReset(palAgCtrl, 'paletteAg')
    const palAbCtrl = palAFolder
      .add(controls.value, 'paletteAb', 0, 2)
      .step(0.001)
      .name('blue')
      .listen()
      .onChange(palRgb('paletteAb'))
    addLabelReset(palAbCtrl, 'paletteAb')

    // Register B (amplitude) with audiomatic
    audiomatic.registerControl('paletteBr', defaults.paletteBr, {
      gainMax: 2,
      min: 0,
      max: 2,
      normalized: true,
    })
    audiomatic.registerControl('paletteBg', defaults.paletteBg, {
      gainMax: 2,
      min: 0,
      max: 2,
      normalized: true,
    })
    audiomatic.registerControl('paletteBb', defaults.paletteBb, {
      gainMax: 2,
      min: 0,
      max: 2,
      normalized: true,
    })
    const palBFolder = paletteFolder.addFolder('B (amplitude)')
    palBFolder.open()
    const palBrCtrl = palBFolder
      .add(controls.value, 'paletteBr', 0, 2)
      .step(0.001)
      .name('red')
      .listen()
      .onChange(palRgb('paletteBr'))
    addLabelReset(palBrCtrl, 'paletteBr')
    const palBgCtrl = palBFolder
      .add(controls.value, 'paletteBg', 0, 2)
      .step(0.001)
      .name('green')
      .listen()
      .onChange(palRgb('paletteBg'))
    addLabelReset(palBgCtrl, 'paletteBg')
    const palBbCtrl = palBFolder
      .add(controls.value, 'paletteBb', 0, 2)
      .step(0.001)
      .name('blue')
      .listen()
      .onChange(palRgb('paletteBb'))
    addLabelReset(palBbCtrl, 'paletteBb')

    // Register C (frequency) with audiomatic
    audiomatic.registerControl('paletteCr', defaults.paletteCr, {
      gainMax: 4,
      min: 0,
      max: 4,
      normalized: true,
    })
    audiomatic.registerControl('paletteCg', defaults.paletteCg, {
      gainMax: 4,
      min: 0,
      max: 4,
      normalized: true,
    })
    audiomatic.registerControl('paletteCb', defaults.paletteCb, {
      gainMax: 4,
      min: 0,
      max: 4,
      normalized: true,
    })
    const palCFolder = paletteFolder.addFolder('C (frequency)')
    palCFolder.open()
    const palCrCtrl = palCFolder
      .add(controls.value, 'paletteCr', 0, 4)
      .step(0.001)
      .name('red')
      .listen()
      .onChange(palRgb('paletteCr'))
    addLabelReset(palCrCtrl, 'paletteCr')
    const palCgCtrl = palCFolder
      .add(controls.value, 'paletteCg', 0, 4)
      .step(0.001)
      .name('green')
      .listen()
      .onChange(palRgb('paletteCg'))
    addLabelReset(palCgCtrl, 'paletteCg')
    const palCbCtrl = palCFolder
      .add(controls.value, 'paletteCb', 0, 4)
      .step(0.001)
      .name('blue')
      .listen()
      .onChange(palRgb('paletteCb'))
    addLabelReset(palCbCtrl, 'paletteCb')

    // Register D (phase) with audiomatic
    audiomatic.registerControl('paletteDr', defaults.paletteDr, {
      gainMax: 1,
      min: 0,
      max: 1,
      normalized: true,
    })
    audiomatic.registerControl('paletteDg', defaults.paletteDg, {
      gainMax: 1,
      min: 0,
      max: 1,
      normalized: true,
    })
    audiomatic.registerControl('paletteDb', defaults.paletteDb, {
      gainMax: 1,
      min: 0,
      max: 1,
      normalized: true,
    })
    const palDFolder = paletteFolder.addFolder('D (phase)')
    palDFolder.open()
    const palDrCtrl = palDFolder
      .add(controls.value, 'paletteDr', 0, 1)
      .step(0.001)
      .name('red')
      .listen()
      .onChange(palRgb('paletteDr'))
    addLabelReset(palDrCtrl, 'paletteDr')
    const palDgCtrl = palDFolder
      .add(controls.value, 'paletteDg', 0, 1)
      .step(0.001)
      .name('green')
      .listen()
      .onChange(palRgb('paletteDg'))
    addLabelReset(palDgCtrl, 'paletteDg')
    const palDbCtrl = palDFolder
      .add(controls.value, 'paletteDb', 0, 1)
      .step(0.001)
      .name('blue')
      .listen()
      .onChange(palRgb('paletteDb'))
    addLabelReset(palDbCtrl, 'paletteDb')

    // Open folders by default
    wav.open()
    lyr.open()
    fbk.open()
    if (controls.value.cameraEnabled) imgFolder.open()

    // Sync all interaction-target radios to current controls.value.interactionTarget
    updateInteractionTargetRadios = () => {
      const allRadios =
        guiInstance.domElement.querySelectorAll<HTMLInputElement>(
          'input[name="interaction-target"]',
        )
      allRadios.forEach(r => {
        r.checked = r.value === controls.value.interactionTarget
      })
    }

    // Restore saved folder open/closed states, then save on any change
    restoreFolderStates(guiInstance)
    guiInstance.domElement.addEventListener('click', () => {
      setTimeout(() => saveFolderStates(guiInstance), 50)
    })

    // Accordion: dblclick a top-level folder title to open it and close all others
    {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const topFolders = Object.values(
        (guiInstance as any).__folders ?? {},
      ) as dat.GUI[]
      topFolders.forEach(folder => {
        const titleEl = folder.domElement.querySelector(
          '.title',
        ) as HTMLElement | null
        if (!titleEl) return
        titleEl.addEventListener('dblclick', () => {
          topFolders.forEach(f => (f === folder ? f.open() : f.close()))
        })
      })
    }

    // Set up observer to hide tooltips when GUI is hidden
    setupGuiVisibilityObserver()
  }

  onUnmounted(() => {
    if (gui.value) {
      gui.value.destroy()
      gui.value = null
    }
    if (guiObserver) {
      guiObserver.disconnect()
      guiObserver = null
    }
  })

  // Update a control value programmatically and refresh the GUI display
  const updateControl = <K extends keyof GUIControls>(
    key: K,
    value: GUIControls[K],
  ) => {
    controls.value[key] = value
    // Refresh all GUI controllers to reflect the new value
    if (gui.value) {
      gui.value.__controllers.forEach((controller: dat.GUIController) =>
        controller.updateDisplay(),
      )
      // Also update controllers in folders (including nested folders)
      gui.value.__folders &&
        Object.values(gui.value.__folders).forEach(folder => {
          ;(folder as any).__controllers?.forEach((controller: any) =>
            controller.updateDisplay(),
          )
          // Handle nested folders (e.g., env0/env1 inside Envelopes)
          if ((folder as any).__folders) {
            Object.values((folder as any).__folders).forEach(
              (nestedFolder: any) => {
                nestedFolder.__controllers?.forEach((controller: any) =>
                  controller.updateDisplay(),
                )
              },
            )
          }
        })
    }
  }

  // Trigger callbacks programmatically for a set of control values
  // This is used when loading snapshots to apply saved values to the scene
  const triggerCallbacks = (newControls: Partial<GUIControls>) => {
    if (!storedCallbacks) {
      console.warn('triggerCallbacks: No callbacks stored')
      return
    }

    // Skip these keys as they are just display labels, not actual controls
    const skipKeys = [
      'fbBlendEquationLabel',
      'fbBlendSrcLabel',
      'fbBlendDstLabel',
      'partyUsers',
      'partyLocks',
      'partyAudioHost',
      'partyPeerAudio',
      'partyMicrophone',
      'partyShareUsername',
      'partyUsername',
      'fps',
      'strobeGuardExposure',
      'strobeGuardLuminanceDelta',
      'strobeGuardHueCyclingHz',
      'strobeGuardEffectiveHueDrift',
      'strobeGuardEffectiveFbHue',
      'strobeGuardEffectiveFeedbackOpacity',
      'autoIrisGamma',
    ]

    Object.entries(newControls).forEach(([key, value]) => {
      if (skipKeys.includes(key)) return

      const callback = storedCallbacks![key as keyof GUIControls]
      if (key.includes('AmbientRotation')) {
        console.log(
          `[triggerCallbacks] ${key}=${value}, callback exists=${!!callback}`,
        )
      }
      if (callback && value !== undefined) {
        callback(value)
      }

      // Sync folder toggle checkboxes (custom DOM elements, not updated by updateDisplay)
      if (typeof value === 'boolean') {
        setFolderToggle(key as keyof GUIControls, value)
      }

      // Sync logarithmic proxy sliders
      if (key === 'lumaGamma') {
        lumaGammaProxyUpdate?.(value as number)
      }
      if (key === 'seedLumaGamma') {
        seedLumaGammaProxyUpdate?.(value as number)
      }
      // Update seedImageX/Y slider range when canvas resolution changes
      if (key === 'canvasResolution') {
        const w = parseInt((value as string).split('x')[0]) || 1024
        /* eslint-disable @typescript-eslint/no-explicit-any */
        if (seedImageXCtrl) {
          ;(seedImageXCtrl as any).min(-w)
          ;(seedImageXCtrl as any).max(w)
        }
        if (seedImageYCtrl) {
          ;(seedImageYCtrl as any).min(-w)
          ;(seedImageYCtrl as any).max(w)
        }
        /* eslint-enable @typescript-eslint/no-explicit-any */
      }

      // Show/hide luma mask sub-controls
      if (key === 'lumaMask') {
        const display = value ? '' : 'none'
        if (lumaMaskInvertLi) lumaMaskInvertLi.style.display = display
        if (lumaGammaLi) lumaGammaLi.style.display = display
        if (lumaBlackPointLi) lumaBlackPointLi.style.display = display
        if (lumaWhitePointLi) lumaWhitePointLi.style.display = display
      }
      if (key === 'seedLumaMask') {
        const display = value ? '' : 'none'
        if (seedLumaMaskInvertLi) seedLumaMaskInvertLi.style.display = display
        if (seedLumaGammaLi) seedLumaGammaLi.style.display = display
        if (seedLumaBlackPointLi) seedLumaBlackPointLi.style.display = display
        if (seedLumaWhitePointLi) seedLumaWhitePointLi.style.display = display
        if (!value && seedLumaPreviewCanvas) {
          seedLumaPreviewCanvas.style.display = 'none'
          seedLumaScrubbing = false
        }
      }

      // Auto-open Video folder when camera is enabled
      if (key === 'cameraEnabled' && value && videoFolder) {
        videoFolder.open()
      }

      // Sync spirowave folder visibility when waveMode changes
      if (key === 'waveMode') {
        setSpiroDrawCountVisible(value as string)
      }

      // Sync interaction-target radio buttons when target changes externally (party sync, snapshot)
      if (key === 'interactionTarget') {
        updateInteractionTargetRadios()
      }

      // Handle shape key folder visibility for useGLB toggles
      if (key === 'env0UseGLB') {
        if (shapeKeyFolders.env0)
          shapeKeyFolders.env0.domElement.style.display = value ? '' : 'none'
      }
      if (key === 'env1UseGLB') {
        if (shapeKeyFolders.env1)
          shapeKeyFolders.env1.domElement.style.display = value ? '' : 'none'
      }
    })
  }

  // Refresh only shape key slider displays (lightweight, safe to call per-frame)
  const updateShapeKeyDisplay = () => {
    for (const envId of ['env0', 'env1']) {
      shapeKeyControllers[envId].forEach(ctrl => ctrl.updateDisplay())
    }
  }

  // Update display of all GUI controllers (for when values change externally)
  const updateGUIDisplay = () => {
    if (gui.value) {
      // Recursive function to update all controllers in a folder and its subfolders
      const updateFolder = (folder: any) => {
        folder.__controllers?.forEach((controller: any) =>
          controller.updateDisplay(),
        )
        if (folder.__folders) {
          Object.values(folder.__folders).forEach((subfolder: any) =>
            updateFolder(subfolder),
          )
        }
      }

      gui.value.__controllers.forEach((controller: dat.GUIController) =>
        controller.updateDisplay(),
      )
      if (gui.value.__folders) {
        Object.values(gui.value.__folders).forEach(folder =>
          updateFolder(folder),
        )
      }
    }
  }

  // Store pending shape key setup if GUI not ready yet (per envelope)
  const pendingShapeKeySetup: Record<
    string,
    { names: string[]; onChange: (index: number, value: number) => void } | null
  > = { env0: null, env1: null }

  // Remote shape key values that arrived before the GLB was loaded — applied on setup
  const pendingRemoteShapeKeys: Record<
    'env0' | 'env1',
    Record<string, number>
  > = { env0: {}, env1: {} }

  // Setup shape key sliders dynamically based on loaded GLB morph targets (per envelope)
  const setupShapeKeySliders = (
    envId: 'env0' | 'env1',
    names: string[],
    onChange: (index: number, value: number) => void,
  ) => {
    console.log(
      `setupShapeKeySliders called for ${envId}, folder exists:`,
      !!shapeKeyFolders[envId],
    )

    if (!shapeKeyFolders[envId]) {
      // GUI not ready yet, store for later
      console.log(
        `Shape keys folder for ${envId} not ready, storing for later setup`,
      )
      pendingShapeKeySetup[envId] = { names, onChange }
      return
    }

    // Clear existing controllers (wrapped in try-catch for GUI rebuild case)
    shapeKeyControllers[envId].forEach((controller: dat.GUIController) => {
      try {
        shapeKeyFolders[envId]!.remove(controller)
      } catch (e) {
        // Controller may be from previous GUI instance, ignore
      }
    })
    shapeKeyControllers[envId] = []
    shapeKeyValues.value[envId] = {}

    // Store callback for later use
    shapeKeyCallbacks[envId] = onChange

    // Bindings must exist before label setup so the click handler can reference them
    if (names.length > 0) {
      audiomatic.addShapeKeyBindings(envId, names)
    }

    // Create slider for each shape key
    console.log(`Creating shape key sliders for ${envId}:`, names)
    names.forEach((name, index) => {
      shapeKeyValues.value[envId][name] = 0
      const controller = shapeKeyFolders[envId]!.add(
        shapeKeyValues.value[envId],
        name,
        -1,
        1,
      )
        .step(0.01)
        .listen()
        .onChange((value: number) => {
          // In delta mode keep baseValue in sync so audio drives relative to slider position
          const bKey = shapeKeyBindingKey(envId, name)
          const skb = audiomatic.shapeKeyBindings[bKey]
          if (skb && skb.direct === false) skb.baseValue = value
          onChange(index, value)
        })
      // Label: single-click → audiomatic popup, double-click/double-tap → reset
      const skLabel = controller.domElement
        .closest('li')
        ?.querySelector('.property-name') as HTMLElement | null
      if (skLabel) {
        skLabel.style.cursor = 'pointer'
        const resetSK = (e: Event) => {
          e.preventDefault()
          shapeKeyValues.value[envId][name] = 0
          controller.updateDisplay()
          onChange(index, 0)
        }
        const bKey = shapeKeyBindingKey(envId, name)
        const skBinding = audiomatic.shapeKeyBindings[bKey]
        if (skBinding) {
          const dot = document.createElement('span')
          dot.style.cssText =
            'display:inline-block;width:5px;height:5px;border-radius:50%;background:#4CAF50;margin-left:5px;vertical-align:middle;opacity:0;transition:opacity 0.2s;pointer-events:none;'
          skLabel.appendChild(dot)
          watchEffect(() => {
            dot.style.opacity = skBinding.enabled ? '1' : '0'
          })
          const envNum = envId === 'env0' ? 1 : 2
          let skTimer: ReturnType<typeof setTimeout> | null = null
          skLabel.addEventListener('click', () => {
            if (skTimer) {
              clearTimeout(skTimer)
              skTimer = null
            }
            skTimer = setTimeout(() => {
              skTimer = null
              audiomaticLabelOpenerFn?.(
                `env${envNum} ${name}`,
                skBinding,
                skLabel,
                5,
                undefined,
                bKey,
              )
            }, 220)
          })
          skLabel.addEventListener('dblclick', e => {
            if (skTimer) {
              clearTimeout(skTimer)
              skTimer = null
            }
            resetSK(e)
          })
          let lastSkTap = 0
          skLabel.addEventListener('touchend', e => {
            const now = Date.now()
            if (now - lastSkTap < 300) {
              if (skTimer) {
                clearTimeout(skTimer)
                skTimer = null
              }
              resetSK(e)
              lastSkTap = 0
            } else {
              lastSkTap = now
              if (skTimer) {
                clearTimeout(skTimer)
                skTimer = null
              }
              skTimer = setTimeout(() => {
                skTimer = null
                audiomaticLabelOpenerFn?.(
                  `env${envNum} ${name}`,
                  skBinding,
                  skLabel,
                  5,
                  undefined,
                  bKey,
                )
              }, 220)
            }
          })
        } else {
          skLabel.addEventListener('click', resetSK)
          skLabel.addEventListener('touchend', resetSK)
        }
      }
      shapeKeyControllers[envId].push(controller)
    })

    // Add reset button at the bottom
    if (names.length > 0) {
      const resetObj = {
        reset: () => {
          // Reset all shape key values to 0
          names.forEach((name, index) => {
            shapeKeyValues.value[envId][name] = 0
            onChange(index, 0)
          })
          // Update all controllers display
          shapeKeyControllers[envId].forEach(ctrl => ctrl.updateDisplay())
          console.log(`Shape keys reset for ${envId}`)
        },
      }
      const resetCtrl = shapeKeyFolders[envId]!.add(resetObj, 'reset').name(
        'reset shape keys',
      )
      addTooltip(resetCtrl, 'Reset all shape keys to zero')
    }

    // Open the folder if it has content
    if (names.length > 0) {
      shapeKeyFolders[envId]!.open()
    }

    console.log(
      `Shape key sliders created for ${envId}:`,
      shapeKeyControllers[envId].length,
    )

    // Apply any remote values that arrived before the GLB was loaded
    const pending = pendingRemoteShapeKeys[envId]
    if (Object.keys(pending).length > 0) {
      setShapeKeyValues(envId, pending)
      pendingRemoteShapeKeys[envId] = {}
    }
  }

  // Process any pending shape key setup after GUI is ready (per envelope)
  const processPendingShapeKeys = (envId: 'env0' | 'env1') => {
    console.log(`processPendingShapeKeys called for ${envId}:`, {
      hasPending: !!pendingShapeKeySetup[envId],
      hasFolder: !!shapeKeyFolders[envId],
      pendingNames: pendingShapeKeySetup[envId]?.names,
    })
    if (pendingShapeKeySetup[envId] && shapeKeyFolders[envId]) {
      console.log(
        `Processing pending shape key setup for ${envId} with names:`,
        pendingShapeKeySetup[envId]!.names,
      )
      const { names, onChange } = pendingShapeKeySetup[envId]!
      pendingShapeKeySetup[envId] = null
      setupShapeKeySliders(envId, names, onChange)
    }
  }

  // Get current shape key values (for snapshot saving)
  const getShapeKeyValues = () => {
    return {
      env0: { ...shapeKeyValues.value.env0 },
      env1: { ...shapeKeyValues.value.env1 },
    }
  }

  // Set shape key values (for snapshot loading)
  const setShapeKeyValues = (
    envId: 'env0' | 'env1',
    values: Record<string, number>,
  ) => {
    Object.entries(values).forEach(([name, value]) => {
      if (name in shapeKeyValues.value[envId]) {
        shapeKeyValues.value[envId][name] = value
        const names = Object.keys(shapeKeyValues.value[envId])
        const index = names.indexOf(name)
        if (index >= 0 && shapeKeyCallbacks[envId]) {
          shapeKeyCallbacks[envId]!(index, value)
        }
      } else {
        // GLB not loaded yet — buffer for when setupShapeKeySliders runs
        pendingRemoteShapeKeys[envId][name] = value
      }
    })
    updateGUIDisplay()
  }

  // Programmatically select an envelope tab (0 or 1)
  const selectEnvTab = (envIndex: 0 | 1) => {
    envTabActivator?.(envIndex)
  }

  // Get seed luma preview state (used by render loop)
  const getSeedLumaPreview = () => ({
    canvas: seedLumaPreviewCanvas,
    ctx: seedLumaPreviewCtx,
    scrubbing: seedLumaScrubbing,
  })

  return {
    gui,
    controls,
    setupGUI,
    updateControl,
    triggerCallbacks,
    updateGUIDisplay,
    updateShapeKeyDisplay,
    setupShapeKeySliders,
    getShapeKeyValues,
    setShapeKeyValues,
    shapeKeyValues,
    setOnControlChange,
    setStrobeExposureOverride,
    setFbHueAttenuating,
    setFolderToggle,
    flashBeatIndicator,
    updateStrobeGuardDisplay,
    setAutoIrisCallbacks,
    updateAutoIrisDisplay,
    selectEnvTab,
    getSeedLumaPreview,
    audiomatic,
    // Chat / Voice / Audio sync
    updateClientList,
    addChatMessage,
    setOnAudioHostChange,
    setOnPeerAudioChange,
    setOnMicrophoneChange,
    setOnToggleMute,
    updateVoiceUI,
    setOnShareUsernameChange,
    setOnUsernameChange,
    setOnMessageSend,
    setSeedImageAnimated,
    registerBgColorOpener,
    updateBgColorSwatch,
    getBgColorSwatchTop,
    registerWaveColorOpener,
    updateWaveColorSwatch,
    getWaveColorSwatchTop,
    registerParticleColorOpener,
    updateParticleColorSwatch,
    getParticleColorSwatchTop,
    registerSeedImageColorOpener,
    updateSeedImageColorSwatch,
    getSeedImageColorSwatchTop,
    registerMixClearColorOpener,
    updateMixClearColorSwatch,
    getMixClearColorSwatchTop,
    registerAudiomaticLabelOpener,
    persistState: () => {
      try {
        const toSave: Partial<GUIControls> = {}
        for (const key of Object.keys(
          controls.value,
        ) as (keyof GUIControls)[]) {
          if (!PERSIST_SKIP.has(key)) {
            ;(toSave as Record<string, unknown>)[key] = controls.value[key]
          }
        }
        localStorage.setItem(PERSIST_KEY, JSON.stringify(toSave))
      } catch {}
    },
  }
}
