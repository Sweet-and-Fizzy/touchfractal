<script setup lang="ts">
import {
  ref,
  onMounted,
  onUnmounted,
  shallowRef,
  reactive,
  watch,
  nextTick,
} from 'vue'
import * as THREE from 'three'
import {
  EffectComposer,
  EffectPass,
  RenderPass,
  BrightnessContrastEffect,
  HueSaturationEffect,
  BloomEffect,
  Effect,
  BlendFunction,
  CopyPass,
} from 'postprocessing'
import { Uniform } from 'three'

// Custom Gamma Effect compatible with Three.js r169+
const gammaShader = `
uniform float gamma;

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 color = max(inputColor.rgb, vec3(0.0));
  outputColor = vec4(pow(color, vec3(1.0 / gamma)), inputColor.a);
}
`

class GammaCorrectionEffect extends Effect {
  constructor({ gamma = 1.0 } = {}) {
    super('GammaCorrectionEffect', gammaShader, {
      blendFunction: BlendFunction.SRC,
      uniforms: new Map([['gamma', new Uniform(gamma)]]),
    })
  }
}

// Custom Luma Mask Effect - makes dark pixels transparent based on luminance
const lumaMaskShader = `
uniform float uGamma;
uniform float uInvert;
uniform float uBlackPoint;
uniform float uWhitePoint;

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  float luma = dot(inputColor.rgb, vec3(0.299, 0.587, 0.114));
  if (uInvert > 0.5) luma = 1.0 - luma;
  luma = clamp((luma - uBlackPoint) / max(uWhitePoint - uBlackPoint, 0.001), 0.0, 1.0);
  float alpha = uGamma > 0.001 ? pow(luma, 1.0 / uGamma) : 0.0;
  outputColor = vec4(inputColor.rgb * alpha, alpha);
}
`

class LumaMaskEffect extends Effect {
  constructor({ gamma = 1.0, invert = false, blackPoint = 0.0, whitePoint = 1.0 } = {}) {
    super('LumaMaskEffect', lumaMaskShader, {
      blendFunction: BlendFunction.SRC,
      uniforms: new Map([
        ['uGamma', new Uniform(gamma)],
        ['uInvert', new Uniform(invert ? 1.0 : 0.0)],
        ['uBlackPoint', new Uniform(blackPoint)],
        ['uWhitePoint', new Uniform(whitePoint)],
      ]),
    })
  }
}

// After bloom, alpha=1 everywhere. Restore alpha using max(preSeedAlpha, luma(bloomRGB)).
// preSeedAlpha is the original seed alpha (PNG/material), saved before bloom.
// luma(bloomRGB) = max(R,G,B) captures the bloom glow in areas that were transparent.
// Result: solid alpha where seed is opaque, semi-transparent bloom glow where it extends beyond.
const bloomAlphaRestoreShader = `
uniform sampler2D preSeedTexture;

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  float preSeedAlpha = texture2D(preSeedTexture, uv).a;
  float lumaAlpha = max(inputColor.r, max(inputColor.g, inputColor.b));
  outputColor = vec4(inputColor.rgb, max(preSeedAlpha, lumaAlpha));
}
`

class BloomAlphaRestoreEffect extends Effect {
  constructor(preSeedTexture: THREE.Texture) {
    super('BloomAlphaRestoreEffect', bloomAlphaRestoreShader, {
      blendFunction: BlendFunction.SRC,
      uniforms: new Map([['preSeedTexture', new Uniform(preSeedTexture)]]),
    })
  }
}

// Cosine palette presets — [a.rgb, b.rgb, c.rgb, d.rgb]
// Formula: color = a + b * cos(2π(c*t + d)), t = hue of input pixel
const PALETTE_PRESETS: Record<string, [[number,number,number],[number,number,number],[number,number,number],[number,number,number]]> = {
  rainbow: [[0.5,0.5,0.5],[0.5,0.5,0.5],[1,1,1],[0,0.333,0.667]],
  warm:    [[0.5,0.4,0.1],[0.5,0.4,0.1],[1,1,2],[0,0.1,0.2]],
  cool:    [[0.2,0.4,0.6],[0.3,0.3,0.4],[1,1,0.5],[0.5,0.6,0.7]],
  neon:    [[0.5,0.5,0.5],[0.5,0.5,0.5],[2,1,0],[0.5,0.2,0.25]],
  sunset:  [[0.5,0.3,0.1],[0.5,0.3,0.2],[1,1,1],[0,0.1,0.2]],
  ocean:   [[0.2,0.4,0.5],[0.2,0.2,0.3],[1,1,0.5],[0.8,0.9,1.0]],
  pastel:  [[0.75,0.75,0.75],[0.25,0.25,0.25],[1,1,1],[0,0.333,0.667]],
  forest:  [[0.3,0.4,0.2],[0.2,0.3,0.1],[1,2,1],[0.1,0,0.2]],
  acid:    [[0.5,0.5,0.5],[0.5,0.5,0.5],[3,1,2],[0,0.5,0.25]],
  aurora:  [[0.3,0.5,0.6],[0.3,0.3,0.5],[1,2,0.5],[0.5,0.3,0.8]],
  fire:    [[0.5,0.2,0.0],[0.5,0.2,0.0],[1,2,0],[0,0.1,0]],
  ice:     [[0.4,0.6,0.8],[0.2,0.3,0.3],[0.5,1,1],[0.8,0.9,1.0]],
}

const paletteRemapShader = `
uniform float uBlend;
uniform float uHueOffset;
uniform vec3 uPalA;
uniform vec3 uPalB;
uniform vec3 uPalC;
uniform vec3 uPalD;

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 col = inputColor.rgb;

  // RGB → HSV (branch-free)
  vec4 K = vec4(0.0, -1.0/3.0, 2.0/3.0, -1.0);
  vec4 p = mix(vec4(col.bg, K.wz), vec4(col.gb, K.xy), step(col.b, col.g));
  vec4 q = mix(vec4(p.xyw, col.r), vec4(col.r, p.yzx), step(p.x, col.r));
  float d = q.x - min(q.w, q.y);
  float hue = abs(q.z + (q.w - q.y) / (6.0 * d + 1.0e-10));
  float val = q.x;

  // Cosine palette lookup — hue selects position in palette
  float t = fract(hue + uHueOffset);
  vec3 palColor = clamp(uPalA + uPalB * cos(6.28318 * (uPalC * t + uPalD)), 0.0, 1.0);

  // Scale palette by original brightness to preserve luminance structure
  vec3 remapped = palColor * val;

  outputColor = vec4(mix(col, remapped, uBlend), inputColor.a);
}
`

class PaletteRemapEffect extends Effect {
  constructor() {
    const p = PALETTE_PRESETS.rainbow
    super('PaletteRemapEffect', paletteRemapShader, {
      blendFunction: BlendFunction.SRC,
      /* eslint-disable @typescript-eslint/no-explicit-any */
      uniforms: new Map<string, Uniform<any>>([
        ['uBlend',     new Uniform(1.0)],
        ['uHueOffset', new Uniform(0.0)],
        ['uPalA', new Uniform(new THREE.Vector3(...p[0]))],
        ['uPalB', new Uniform(new THREE.Vector3(...p[1]))],
        ['uPalC', new Uniform(new THREE.Vector3(...p[2]))],
        ['uPalD', new Uniform(new THREE.Vector3(...p[3]))],
      ]),
      /* eslint-enable @typescript-eslint/no-explicit-any */
    })
  }
}

// Palette remap display shaders — used for the post-composer fullscreen blit
const palDispVertexShader = `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position, 1.0); }
`
const palDispFragmentShader = `
uniform sampler2D tDiffuse;
uniform float uEnabled;
uniform float uBlend;
uniform float uHueOffset;
uniform vec3 uPalA;
uniform vec3 uPalB;
uniform vec3 uPalC;
uniform vec3 uPalD;
varying vec2 vUv;
void main() {
  vec4 tex = texture2D(tDiffuse, vUv);
  if (uEnabled < 0.5) { gl_FragColor = tex; return; }
  vec3 col = tex.rgb;
  vec4 K = vec4(0.0, -1.0/3.0, 2.0/3.0, -1.0);
  vec4 p = mix(vec4(col.bg, K.wz), vec4(col.gb, K.xy), step(col.b, col.g));
  vec4 q = mix(vec4(p.xyw, col.r), vec4(col.r, p.yzx), step(p.x, col.r));
  float d = q.x - min(q.w, q.y);
  float hue = abs(q.z + (q.w - q.y) / (6.0 * d + 1.0e-10));
  float val = q.x;
  float t = fract(hue + uHueOffset);
  vec3 palColor = clamp(uPalA + uPalB * cos(6.28318 * (uPalC * t + uPalD)), 0.0, 1.0);
  gl_FragColor = vec4(mix(col, palColor * val, uBlend), tex.a);
}
`

// Video seed material shader with brightness, contrast, and luma mask built in
const videoSeedVertexShader = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`

const videoSeedFragmentShader = `
uniform sampler2D map;
uniform sampler2D alphaMap;
uniform float opacity;
uniform float brightness;
uniform float contrast;
uniform float lumaGamma;
uniform float lumaInvert;
uniform float lumaBlackPoint;
uniform float lumaWhitePoint;
uniform float useAlphaMap;
uniform float useTextureAlpha;
uniform float useLumaMask;
uniform float uHueShift;
uniform float uColorize;
uniform float uHue;
uniform float uSat;
uniform float uLit;

varying vec2 vUv;

vec3 hueRotate(vec3 col, float hue) {
  float angle = hue * 6.28318530718;
  float cosA = cos(angle);
  float sinA = sin(angle);
  mat3 m = mat3(
    0.213 + cosA*0.787 - sinA*0.213,  0.715 - cosA*0.715 - sinA*0.715,  0.072 - cosA*0.072 + sinA*0.928,
    0.213 - cosA*0.213 + sinA*0.143,  0.715 + cosA*0.285 + sinA*0.140,  0.072 - cosA*0.072 - sinA*0.283,
    0.213 - cosA*0.213 - sinA*0.787,  0.715 - cosA*0.715 + sinA*0.715,  0.072 + cosA*0.928 + sinA*0.072
  );
  return clamp(m * col, 0.0, 1.0);
}

vec3 hslToRgb(float h, float s, float l) {
  float c = (1.0 - abs(2.0 * l - 1.0)) * s;
  float x = c * (1.0 - abs(mod(h * 6.0, 2.0) - 1.0));
  float m = l - c * 0.5;
  vec3 rgb;
  float h6 = h * 6.0;
  if (h6 < 1.0)      rgb = vec3(c, x, 0.0);
  else if (h6 < 2.0) rgb = vec3(x, c, 0.0);
  else if (h6 < 3.0) rgb = vec3(0.0, c, x);
  else if (h6 < 4.0) rgb = vec3(0.0, x, c);
  else if (h6 < 5.0) rgb = vec3(x, 0.0, c);
  else               rgb = vec3(c, 0.0, x);
  return clamp(rgb + m, 0.0, 1.0);
}

void main() {
  vec4 texColor = texture2D(map, vUv);
  vec3 color = texColor.rgb;

  // Brightness/contrast
  color += brightness;
  if (contrast > 0.0) {
    color = (color - 0.5) / (1.0 - contrast) + 0.5;
  } else {
    color = (color - 0.5) * (1.0 + contrast) + 0.5;
  }
  color = clamp(color, 0.0, 1.0);

  // Hue shift
  if (uHueShift != 0.0) color = hueRotate(color, uHueShift);

  // HSL colorize: each control has independent effect
  //   uHue:      which color
  //   uSat:      0=desaturate toward grey, 1=full colorize
  //   uLit:      brightness offset (0.5=neutral, >0.5=brighter, <0.5=darker)
  //   uColorize: blend between original and the colorize result
  if (uColorize > 0.0) {
    float colorLuma = dot(color, vec3(0.299, 0.587, 0.114));
    float adjustedLuma = clamp(colorLuma + (uLit - 0.5), 0.0, 1.0);
    vec3 grey = vec3(colorLuma);
    vec3 tinted = hslToRgb(uHue, 1.0, adjustedLuma);
    vec3 result = mix(grey, tinted, uSat);
    color = mix(color, result, uColorize);
  }

  // Luma mask with levels (black point, white point, gamma) — uses raw video, not brightness/contrast adjusted
  float luma = dot(texColor.rgb, vec3(0.299, 0.587, 0.114));
  if (lumaInvert > 0.5) luma = 1.0 - luma;
  luma = clamp((luma - lumaBlackPoint) / max(lumaWhitePoint - lumaBlackPoint, 0.001), 0.0, 1.0);
  float lumaAlpha = lumaGamma > 0.001 ? pow(luma, 1.0 / lumaGamma) : 0.0;

  // Alpha map (dither mask)
  float maskAlpha = 1.0;
  if (useAlphaMap > 0.5) {
    maskAlpha = texture2D(alphaMap, vUv).r;
  }

  // Alpha calculation differs between PNG (has its own alpha) and video (always fully opaque):
  //   Video: luma mask controls transparency — dark pixels become transparent.
  //   PNG:   luma mask can only ADD alpha (bloom glow into transparent regions).
  //          Opaque PNG pixels must stay opaque regardless of luminance.
  //          When luma mask is off, use PNG alpha directly.
  float finalAlpha;
  if (useTextureAlpha > 0.5) {
    // PNG path: luma can raise alpha in transparent regions but never reduce opaque ones.
    // useLumaMask=0 → just use texColor.a; useLumaMask=1 → max(texAlpha, lumaAlpha).
    float activeLuma = useLumaMask > 0.5 ? lumaAlpha : 0.0;
    finalAlpha = max(texColor.a, activeLuma) * maskAlpha * opacity;
  } else {
    // Video path: luma controls all transparency (video pixels are always fully opaque).
    finalAlpha = lumaAlpha * maskAlpha * opacity;
  }
  gl_FragColor = vec4(color * finalAlpha, finalAlpha);
}
`

// Custom feedback material shader with built-in effects (brightness, contrast, hue, saturation, gamma)
// This applies effects to feedback planes only, not to seed (video/wave)
const feedbackVertexShader = `
#include <morphtarget_pars_vertex>

varying vec2 vUv;

void main() {
  vUv = uv;

  #include <begin_vertex>
  #include <morphtarget_vertex>
  #include <project_vertex>
}
`

const feedbackFragmentShader = `
uniform sampler2D map;
uniform float opacity;
uniform float brightness;
uniform float contrast;
uniform float hue;
uniform float saturation;
uniform float gamma;
uniform bool lumaMask;
uniform bool lumaMaskInvert;
uniform float lumaGamma;
uniform float lumaBlackPoint;
uniform float lumaWhitePoint;
uniform bool negative;

varying vec2 vUv;

// RGB to HSL conversion
vec3 rgb2hsl(vec3 color) {
  float maxC = max(max(color.r, color.g), color.b);
  float minC = min(min(color.r, color.g), color.b);
  float l = (maxC + minC) / 2.0;

  if (maxC == minC) {
    return vec3(0.0, 0.0, l);
  }

  float d = maxC - minC;
  float s = l > 0.5 ? d / (2.0 - maxC - minC) : d / (maxC + minC);

  float h;
  if (maxC == color.r) {
    h = (color.g - color.b) / d + (color.g < color.b ? 6.0 : 0.0);
  } else if (maxC == color.g) {
    h = (color.b - color.r) / d + 2.0;
  } else {
    h = (color.r - color.g) / d + 4.0;
  }
  h /= 6.0;

  return vec3(h, s, l);
}

// HSL to RGB conversion
float hue2rgb(float p, float q, float t) {
  if (t < 0.0) t += 1.0;
  if (t > 1.0) t -= 1.0;
  if (t < 1.0/6.0) return p + (q - p) * 6.0 * t;
  if (t < 1.0/2.0) return q;
  if (t < 2.0/3.0) return p + (q - p) * (2.0/3.0 - t) * 6.0;
  return p;
}

vec3 hsl2rgb(vec3 hsl) {
  if (hsl.y == 0.0) {
    return vec3(hsl.z);
  }

  float q = hsl.z < 0.5 ? hsl.z * (1.0 + hsl.y) : hsl.z + hsl.y - hsl.z * hsl.y;
  float p = 2.0 * hsl.z - q;

  return vec3(
    hue2rgb(p, q, hsl.x + 1.0/3.0),
    hue2rgb(p, q, hsl.x),
    hue2rgb(p, q, hsl.x - 1.0/3.0)
  );
}

void main() {
  vec4 texColor = texture2D(map, vUv);
  vec3 color = texColor.rgb;

  // Convert to HSL — all adjustments happen in this space
  vec3 hsl = rgb2hsl(color);

  // Hue rotation
  hsl.x = fract(hsl.x + hue / 6.28318);

  // Saturation adjustment (multiplicative — allows overdriving past 1.0)
  hsl.y = max(hsl.y * (1.0 + saturation), 0.0);

  // Brightness (additive on lightness only)
  hsl.z += brightness;

  // Contrast (around midpoint on lightness only)
  hsl.z = (hsl.z - 0.5) * (1.0 + contrast) + 0.5;

  // Gamma (on lightness only)
  hsl.z = pow(max(hsl.z, 0.0), 1.0 / gamma);

  hsl.z = clamp(hsl.z, 0.0, 1.0);

  color = hsl2rgb(hsl);
  color = clamp(color, 0.0, 1.0);

  if (negative) color = 1.0 - color;

  float finalAlpha = texColor.a * opacity;

  // Luma mask with levels: map luminosity to alpha
  if (lumaMask) {
    float luma = dot(color, vec3(0.299, 0.587, 0.114));
    if (lumaMaskInvert) luma = 1.0 - luma;
    luma = clamp((luma - lumaBlackPoint) / max(lumaWhitePoint - lumaBlackPoint, 0.001), 0.0, 1.0);
    finalAlpha = lumaGamma > 0.001 ? pow(luma, 1.0 / lumaGamma) : 0.0;
  }

  gl_FragColor = vec4(color * opacity, finalAlpha);
}
`

import { Line2 } from 'three/examples/jsm/lines/Line2.js'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { useGUI, blendModePresets, setOnLocalFile } from '../composables/useGUI'
import ColorPickerPopup from './ColorPickerPopup.vue'
import AudiomaticPopup from './AudiomaticPopup.vue'
import { shapeKeyBindingKey, PARAM_KEYS } from '../composables/useAudiomatic'
import { useStrobeGuard } from '../composables/useStrobeGuard'
import { useAutoIris } from '../composables/useAutoIris'

// Extended interface for CopyPass with internal renderTarget property
interface CopyPassWithRenderTarget extends CopyPass {
  renderTarget?: THREE.WebGLRenderTarget
}

export interface Transform {
  id: string
  translateX: number
  translateY: number
  rotate: number
  scale: number
  scaleX: number
  scaleY: number
  origin: { x: number; y: number }
  inMotion: boolean
  // Trackball quaternion embedded so affine + 3D rotation always travel together
  trackball?: { x: number; y: number; z: number; w: number }
}

const emit = defineEmits<{
  canvasSizeChanged: [size: { width: number; height: number }]
  videoScaleChanged: [scale: number]
  ambientRotationChanged: [id: string, rate: number]
  scaleChanged: [id: string, axis: 'x' | 'y', value: number]
  driftFrictionChanged: [friction: number]
  bounceRadiusChanged: [radius: number]
  cameraEnabledChanged: [enabled: boolean]
  audioEnabledChanged: [enabled: boolean]
  beatSyncEnabledChanged: [enabled: boolean]
  beatsPerAdvanceChanged: [beats: number]
  beatThresholdChanged: [threshold: number]
  transitionTimeChanged: [time: number]
  fftSizeChanged: [size: number]
  tapTempo: []
  manualBpmSet: [bpm: number]
  rotationChanged: [id: string, degrees: number]
  uniformScaleChanged: [id: string, value: number]
  positionXChanged: [id: string, x: number]
  positionYChanged: [id: string, y: number]
  trackballReset: [envId: string]
  aboutClicked: []
  audiomaticOffset: [gestureId: string, offsets: { rotate?: number; scale?: number; translateX?: number; translateY?: number; scaleX?: number; scaleY?: number }]
}>()

// Trackball state type for party sync
interface TrackballStateData {
  rotation: { x: number; y: number; z: number; w: number }
  velocityX: number
  velocityY: number
}

interface Props {
  stream?: MediaStream | null
  analyser?: AnalyserNode | null
  dataArray?: Float32Array | null
  ensureAudioContextRunning?: () => Promise<void>
  availableCameras?: { deviceId: string; label: string }[]
  currentCameraId?: string
  switchCamera?: (deviceId: string) => Promise<void>
  availableAudioInputs?: { deviceId: string; label: string }[]
  currentAudioInputId?: string
  switchAudioInput?: (deviceId: string) => Promise<void>
  setResizeType?: (type: 'actual size' | '100% height' | '100% width') => void
  activeGestureId?: string
  // PartyKit sync functions
  broadcastControlChange?: (key: string, value: unknown, immediate?: boolean) => void
  broadcastTrackball?: (envId: string, state: TrackballStateData) => void
  broadcastShapeKeys?: (envId: string, values: Record<string, number>) => void
  isPartyMode?: boolean
  onJoinParty?: (roomId: string) => void
}

const props = withDefaults(defineProps<Props>(), {
  stream: null,
  analyser: null,
  dataArray: null,
  ensureAudioContextRunning: undefined,
  availableCameras: () => [],
  currentCameraId: '',
  switchCamera: undefined,
  availableAudioInputs: () => [],
  currentAudioInputId: '',
  switchAudioInput: undefined,
  activeGestureId: 'gesture-1',
  broadcastControlChange: undefined,
  broadcastTrackball: undefined,
  broadcastShapeKeys: undefined,
  isPartyMode: false,
  onJoinParty: undefined,
})

const _savedCanvasRes = (() => { try { return JSON.parse(localStorage.getItem('touchfractal-state') || '{}').canvasResolution } catch { return null } })()
const _initCanvasSize = _savedCanvasRes === '2048x2048' ? 2048 : 1024
const canvasSize = ref({ width: _initCanvasSize, height: _initCanvasSize })

// Transform storage
const transforms = reactive<Map<string, Transform>>(new Map())

// 1x1 white fallback texture for shader uniforms that require a valid sampler2D
const whiteTex = (() => {
  const t = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat)
  t.needsUpdate = true
  return t
})()

// Offscreen canvas for seed luma preview (lazily created)
let seedLumaOffscreen: HTMLCanvasElement | null = null
let seedLumaOffscreenCtx: CanvasRenderingContext2D | null = null

// Three.js refs
const renderer = shallowRef<THREE.WebGLRenderer | null>(null)
const videoTexture = shallowRef<THREE.VideoTexture | null>(null)
const maskTexture = shallowRef<THREE.Texture | null>(null)
const fbRenderTargetA = shallowRef<THREE.WebGLRenderTarget | null>(null)
const fbRenderTargetB = shallowRef<THREE.WebGLRenderTarget | null>(null)
const currentReadBuffer = ref<'A' | 'B'>('A')
const composer = shallowRef<EffectComposer | null>(null)
const seedRenderPassRef = shallowRef<RenderPass | null>(null)
const fadeClearPassRef = shallowRef<RenderPass | null>(null)
const fadeClearMaterialRef = shallowRef<THREE.MeshBasicMaterial | null>(null)
const saveTexPassRef = shallowRef<CopyPass | null>(null)

// Scene elements
const seedScene = shallowRef<THREE.Scene | null>(null)
const feedbackScene = shallowRef<THREE.Scene | null>(null)
const seedTopScene = shallowRef<THREE.Scene | null>(null)
const camera = shallowRef<THREE.PerspectiveCamera | null>(null)
// NOTE: videoMesh (webcam) and seedImageMesh (static image/GIF) are kept as separate meshes
// for historical reasons — they were built independently before sharing the same shader.
// They could be unified into a single mesh that swaps its texture between THREE.VideoTexture
// and a static image texture when the preset changes, which would simplify the visibility
// toggling, scale/onTop/effect callbacks, and the "webcam stays visible" edge cases.
const videoMesh = shallowRef<THREE.Mesh | null>(null)
const seedImageMesh = shallowRef<THREE.Mesh | null>(null)
const seedImageTexture = shallowRef<THREE.Texture | null>(null)
// Local file loading (image/video picked from disk)
const localVideoEl = shallowRef<HTMLVideoElement | null>(null)
const localVideoAudioCtx = shallowRef<AudioContext | null>(null)
const localAnalyser = shallowRef<AnalyserNode | null>(null)
const localVideoAudioStream = shallowRef<MediaStream | null>(null)
let localBlobUrl: string | null = null
const waveGeometry = shallowRef<LineGeometry | null>(null)
const waveMaterial = shallowRef<LineMaterial | null>(null)
const waveLine = shallowRef<Line2 | null>(null)
const waveAmplify = ref(6) // Match GUI default
const waveRadius = ref(200) // Match GUI default
// HSL extracted from per-element color pickers
const waveColorHue = ref(0)
const waveColorSat = ref(1)
const waveColorLit = ref(0.5)
const waveHueShift = ref(0) // accumulates huedrift each frame
const waveHueDrift = ref(0)
let _lastHueShiftBroadcast = 0
let _lastSpiromotionBroadcast = 0
const particleColorHue = ref(0)
const particleColorSat = ref(1)
const particleColorLit = ref(0.5)
const seedImageColorHue = ref(0)
const seedImageColorSat = ref(0)
const seedImageColorLit = ref(1)

// Fast inline HSL→RGB for per-vertex spirowave hue cycling
// h in [0,1], returns [r, g, b] each in [0,1]
function hue2rgb(p: number, q: number, t: number): number {
  if (t < 0) t += 1
  if (t > 1) t -= 1
  if (t < 1/6) return p + (q - p) * 6 * t
  if (t < 1/2) return q
  if (t < 2/3) return p + (q - p) * (2/3 - t) * 6
  return p
}
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return [hue2rgb(p, q, h + 1/3), hue2rgb(p, q, h), hue2rgb(p, q, h - 1/3)]
}

// Spirograph runtime state
let spiroAngle1 = 0
let spiroAngle2 = 0
let _pendingSpiroAngle1: number | null = null  // staging for atomic rewind when both angles arrive

// 3D spirograph runtime state — three angles, one per rotation axis (x, y, z)
let spiro3dAngle1 = 0
let spiro3dAngle2 = 0
let spiro3dAngle3 = 0
let _pendingSpiro3dAngle1: number | null = null  // staging for atomic rewind when all three angles arrive
let _pendingSpiro3dAngle2: number | null = null

// Spirowave phase correction, applied gradually over several frames (rather than as a
// single instant jump) so it doesn't create a visible kink in the spiro path at the
// pool-write position on non-driver clients.
let _spiroAngle1CorrectionRemaining = 0
let _spiroAngle2CorrectionRemaining = 0
let _spiro3dAngle1CorrectionRemaining = 0
let _spiro3dAngle2CorrectionRemaining = 0
let _spiro3dAngle3CorrectionRemaining = 0
const SPIRO_CORRECTION_FRAMES = 30
let _spiroCorrectionFramesLeft = 0
let _spiro3dCorrectionFramesLeft = 0
let _prevFrameTime = 0  // for frame-rate-independent spiromotion
// Wave spiromotion — independent from spirowave angles
let waveSpiromotionAngle1 = 0
let waveSpiromotionAngle2 = 0
// Particle spiromotion
let particleSpiromotionAngle1 = 0
let particleSpiromotionAngle2 = 0
let particleSpiromotionX = 0
let particleSpiromotionY = 0
// Smoothed emitter position — tracks pointer when spiromotion off, lerps to spiro orbit when on
let particleEmitterX = 0
let particleEmitterY = 0
let spiroHueAccum = 0  // running hue offset, incremented each time a point is added
let spiroStepAccum = 0  // fractional pool-write steps carried over between frames (dt-scaled)
// Pre-allocated circular buffer — avoids per-frame object allocation and splice churn
// Controls synced at high frequency purely for party-mode phase-locking — not
// exposed as GUI sliders. Skip the (expensive, whole-tree) dat.gui display
// refresh for these, since each one would otherwise force a DOM update ~10x/sec.
const SYNC_ONLY_CONTROL_KEYS = new Set([
  'waveSpiromotionAngle1', 'waveSpiromotionAngle2',
  'particleSpiromotionAngle1', 'particleSpiromotionAngle2',
  'spiroAngle1', 'spiroAngle2',
  'spiro3dAngle1', 'spiro3dAngle2', 'spiro3dAngle3',
  'waveHueShift', 'spiroHueAccum',
])

const SPIRO_POOL_MAX = 2048
const spiroPool: { x: number; y: number; z: number; hue: number }[] =
  Array.from({ length: SPIRO_POOL_MAX }, () => ({ x: 0, y: 0, z: 0, hue: 0 }))
let spiroPoolWriteIdx = 0
let spiroPoolCount = 0
let spiroPoolMaxLen = 0  // tracks last maxLen; reset buffer if trailSize changes

// Particle system state
interface ParticleState {
  x: number; y: number
  vx: number; vy: number
  birth: number; lifetime: number
  r: number; g: number; b: number
  baseSize: number
  audioEnergy: number
}
const PARTICLE_POOL_MAX = 5000
let particlePool: ParticleState[] = Array.from({ length: PARTICLE_POOL_MAX }, () => ({
  x: 0, y: 0, vx: 0, vy: 0, birth: -999, lifetime: 1, r: 1, g: 1, b: 1, baseSize: 8, audioEnergy: 0,
}))
let particleWriteIdx = 0
let particleLastCount = 0
let particlePositionArray: Float32Array = new Float32Array(PARTICLE_POOL_MAX * 3)
let particleColorArray: Float32Array = new Float32Array(PARTICLE_POOL_MAX * 3)
let particleSizeArray: Float32Array = new Float32Array(PARTICLE_POOL_MAX)
let particleGeo: THREE.BufferGeometry | null = null
let particleMat: THREE.ShaderMaterial | null = null
let particleTex: THREE.Texture | null = null
let particleFreqByteArray: Uint8Array | null = null
const particleMeshRef = shallowRef<THREE.Points | null>(null)
let particlePointerX = 0
let particlePointerY = 0
let particlePointerPresent = false
// Hue cycling guard multiplier — set by strobe analysis after render (still used for feedback hue)
let hueCyclingMultiplier = 1.0
// Shadow for user's fbHue setting — controls.value.fbHue is overwritten with attenuated value for display
let userFbHue = 0
// FPS tracking
let fpsLastTime = 0
let fpsSmoothed = 0

// Animated GIF state for seed image (module-level, plain vars for render loop perf)
let seedGifCanvas: HTMLCanvasElement | null = null
let seedGifAnimationId: number | null = null
let seedGifIsAnimated = false
let seedLoadToken = 0
let currentSeedImageUrl = '' // tracks the URL of the currently loaded seed image

// Preloaded seed mesh — texture loaded, shader compiled, mesh in scene ready to use.
// Consumed by loadSeedImage fast path; avoids both GPU texture stall and shader compilation.
let pendingSeedMesh: { url: string; mesh: THREE.Mesh; texture: THREE.Texture } | null = null

// Reusable 1×1 render target for GPU shader warm-up in compileScenes.
// Kept alive to avoid dispose() causing a GPU sync on every preload.
let warmupRenderTarget: THREE.WebGLRenderTarget | null = null

// Preloaded GIF data — fetched, decoded, and mesh/shader compiled before transition starts.
// decompressFrames() is synchronous and can freeze for hundreds of ms; preloading it on
// touchstart/mousedown means the work completes before the click fires the transition.
let pendingGifData: {
  url: string
  frames: any[]
  width: number
  height: number
  canvas: HTMLCanvasElement
  texture: THREE.CanvasTexture
  mesh: THREE.Mesh
  drawFrame: (index: number) => void
} | null = null

// Seed image crossfade — animates old mesh opacity→0 and new mesh opacity→seedopacity
// Duration is set by setSnapshotTransitionDuration() before each snapshot load
let currentSeedFadeDuration = 600
interface SeedFadeState {
  outgoingMesh: THREE.Mesh | null
  outgoingTexture: THREE.Texture | null
  outgoingStartOpacity: number
  incomingMesh: THREE.Mesh | null
  targetOpacity: number
  startTime: number
  duration: number
}
let seedFadeState: SeedFadeState | null = null
// Outgoing mesh captured at loadSeedImage entry while new image loads asynchronously.
// Cleaned up by the next loadSeedImage call if superseded before a fade could start.
let pendingOutgoingMesh: THREE.Mesh | null = null
let pendingOutgoingTexture: THREE.Texture | null = null

// Spiromotion/spirowave sync driver — only this client broadcasts angle state to
// the party, so peers aren't fighting each other with conflicting periodic corrections.
let _isSyncDriver = false

// Shortest-path partial correction toward a remote angle, preserving the local
// angle's accumulated winding (no hard snap / reset) so corrections are invisible.
function shortestAngleDiff(current: number, target: number): number {
  const twoPi = Math.PI * 2
  let diff = (target - current) % twoPi
  if (diff > Math.PI) diff -= twoPi
  if (diff < -Math.PI) diff += twoPi
  return diff
}

function lerpAngleCorrection(current: number, target: number, factor = 0.15): number {
  return current + shortestAngleDiff(current, target) * factor
}

// Same shortest-path partial correction as lerpAngleCorrection, but for a hue value
// that wraps at 1.0 instead of 2π — keeps party clients' color cycling in sync without
// a visible hue pop.
function lerpHueCorrection(current: number, target: number, factor = 0.15): number {
  let diff = (target - current) % 1
  if (diff > 0.5) diff -= 1
  if (diff < -0.5) diff += 1
  let result = current + diff * factor
  if (result > 1) result -= 1
  if (result < 0) result += 1
  return result
}

// Audio host sync — broadcast this client's audio offsets to the party
const _audiomaticParamKeySet = new Set<string>(PARAM_KEYS as readonly string[])
let _isAudioHost = false
let _receivedAudioOffsets: Record<string, number> | null = null
let _lastReceivedAudioOffsetsMs = 0
let _broadcastAudioOffsets: ((offsets: Record<string, number>) => void) | null = null
let _lastControlOffsetBroadcastMs = 0
const AUDIO_OFFSETS_TIMEOUT_MS = 1500 // fall back to local after 1.5s of silence

// Pending capture callbacks — resolved right after composer.render() for accurate thumbnails
let pendingCaptures: ((dataUrl: string | null) => void)[] = []

// Post-render hook — called every frame after compositing (used by recording)
let postRenderCallback: (() => void) | null = null

// Trail mode state: fixed-size circular buffer (plain vars for performance)
let trailSize = 2048
let trailBuffer: { x: number; y: number; t: number; hue: number }[] = new Array(trailSize)
let trailWriteIndex = 0
let trailPointCount = 0
let trailHasWrapped = false
let trailHueAccum = 0  // running hue offset, incremented each time a point is added

// Postprocessing effects
// Feedback effects: applied to entire scene including feedback
const brightnessContrastFx = shallowRef<BrightnessContrastEffect | null>(null)
const hueSaturationFx = shallowRef<HueSaturationEffect | null>(null)
const gammaFx = shallowRef<GammaCorrectionEffect | null>(null)
const strobeGammaFx = shallowRef<GammaCorrectionEffect | null>(null)
const bloomFx = shallowRef<BloomEffect | null>(null)
const seedBloomPassRef = shallowRef<EffectPass | null>(null)
const bloomAlphaRestorePassRef = shallowRef<EffectPass | null>(null)
const bloomAlphaRestoreFxRef = shallowRef<BloomAlphaRestoreEffect | null>(null)
const paletteRemapFx = shallowRef<PaletteRemapEffect | null>(null)
const paletteRemapPassRef = shallowRef<EffectPass | null>(null)
let paletteEnableTransition: {
  from: number; to: number; savedBlend: number
  startTime: number; durationMs: number; enabling: boolean
} | null = null

// Incoming party-sync transition for all 14 color-remap numeric values
// [ar,ag,ab, br,bg,bb, cr,cg,cb, dr,dg,db, blend, hueOffset]
let palettePartyTransition: {
  from: number[]; to: number[]
  startTime: number; durationMs: number
} | null = null

const startPalettePartyTransition = () => {
  if (!paletteRemapFx.value) return
  const durationMs = controls.value.transitionTime * 1000
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const u = paletteRemapFx.value.uniforms as Map<string, any>
  if (durationMs <= 0) {
    const c = controls.value
    u.get('uPalA').value.set(c.paletteAr, c.paletteAg, c.paletteAb)
    u.get('uPalB').value.set(c.paletteBr, c.paletteBg, c.paletteBb)
    u.get('uPalC').value.set(c.paletteCr, c.paletteCg, c.paletteCb)
    u.get('uPalD').value.set(c.paletteDr, c.paletteDg, c.paletteDb)
    u.get('uBlend').value = c.paletteBlend
    u.get('uHueOffset').value = c.paletteHueOffset
    palettePartyTransition = null
    /* eslint-enable @typescript-eslint/no-explicit-any */
    return
  }
  const pA = u.get('uPalA').value, pB = u.get('uPalB').value
  const pC = u.get('uPalC').value, pD = u.get('uPalD').value
  palettePartyTransition = {
    from: [pA.x, pA.y, pA.z, pB.x, pB.y, pB.z, pC.x, pC.y, pC.z, pD.x, pD.y, pD.z,
           u.get('uBlend').value,
           u.get('uHueOffset').value],
    to: [
      controls.value.paletteAr, controls.value.paletteAg, controls.value.paletteAb,
      controls.value.paletteBr, controls.value.paletteBg, controls.value.paletteBb,
      controls.value.paletteCr, controls.value.paletteCg, controls.value.paletteCb,
      controls.value.paletteDr, controls.value.paletteDg, controls.value.paletteDb,
      controls.value.paletteBlend, controls.value.paletteHueOffset,
    ],
    startTime: performance.now(),
    durationMs,
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */
}

// Feedback planes - map of id to mesh
const feedbackPlanes = shallowRef<Map<string, THREE.Mesh>>(new Map())

// Feedback materials - for updating shader uniforms
const feedbackMaterials = shallowRef<THREE.ShaderMaterial[]>([])

// Geometry refs for feedback planes (plane vs GLB model)
const glbGeometry = shallowRef<THREE.BufferGeometry | null>(null)
const planeGeometry = shallowRef<THREE.PlaneGeometry | null>(null)

// Store original vertex positions for jitter reset (per plane)
const originalVertexPositions = new Map<THREE.Mesh, Float32Array>()

// UV debug texture
const uvDebugTexture = shallowRef<THREE.Texture | null>(null)
const useUVDebugTexture = ref(false) // Toggle for debugging UVs - set true to see UV mapping

// Morph targets (shape keys) from GLB
const glbMorphTargetNames = ref<string[]>([])
// Per-envelope morph target influences
const glbMorphTargetInfluences = ref<Record<string, number[]>>({
  env0: [],
  env1: [],
})

// Rotatable trackball targets: env0/env1 (GLB feedback planes) and spiro3d
// (the 3D spirowave path).
type RotatableId = 'env0' | 'env1' | 'spiro3d'

// Cleanup for window trackball event listeners (set in onMounted, called in onUnmounted).
let _removeTrackballHandlers: (() => void) | null = null

// GLB 3D rotation (trackball) - per envelope, plus the 3D spirowave path
const glbRotations = reactive({
  env0: new THREE.Quaternion(),
  env1: new THREE.Quaternion(),
  spiro3d: new THREE.Quaternion(),
})
const _identityQuat = new THREE.Quaternion()
const _waveZQuat = new THREE.Quaternion()
const _zAxis = new THREE.Vector3(0, 0, 1)

// Time-based quat drift (continuous post-release rotation): rather than accumulating
// a small per-frame quaternion multiply (which drifts apart between party clients due
// to floating-point + frame-timing differences), each envelope's drift is expressed
// as a fixed axis/speed plus an anchor quaternion + anchor timestamp. The current
// rotation is always recomputed as `fromAxisAngle(axis, speed * elapsedSinceAnchor) *
// anchorQuat` — a pure function of elapsed wall-clock time, so two clients that agree
// on the anchor + axis/speed stay in lockstep regardless of frame rate.
const glbDriftAnchorQuat = {
  env0: new THREE.Quaternion(),
  env1: new THREE.Quaternion(),
  spiro3d: new THREE.Quaternion(),
}
const glbDriftAnchorTime: Record<RotatableId, number> = { env0: 0, env1: 0, spiro3d: 0 }
const glbDriftAxis = {
  env0: new THREE.Vector3(1, 0, 0),
  env1: new THREE.Vector3(1, 0, 0),
  spiro3d: new THREE.Vector3(1, 0, 0),
}
const glbDriftSpeed: Record<RotatableId, number> = { env0: 0, env1: 0, spiro3d: 0 } // rad/sec
const _scratchDriftQuat = new THREE.Quaternion()
const _scratchTransitionDelta = new THREE.Quaternion()
const _scratchTransitionBase = new THREE.Quaternion()
const _scratchTransitionAxis = new THREE.Vector3()

// Re-anchor a rotatable target's time-based drift to its current rotation and current
// drift control values. Call this whenever glbRotations[envId] is set directly
// (drag, remote SLERP settle, snapshot transition) or when its drift rate changes
// (local trackball release or remote drift broadcast) — whichever happens last
// ends up with the correct anchor.
function reanchorDrift(envId: RotatableId) {
  glbDriftAnchorQuat[envId].copy(glbRotations[envId])
  glbDriftAnchorTime[envId] = performance.now()
  const driftKeyX = envId === 'env0' ? 'env0QuatDriftX' : envId === 'env1' ? 'env1QuatDriftX' : 'spiro3dQuatDriftX'
  const driftKeyY = envId === 'env0' ? 'env0QuatDriftY' : envId === 'env1' ? 'env1QuatDriftY' : 'spiro3dQuatDriftY'
  const driftX = controls.value[driftKeyX] as number
  const driftY = controls.value[driftKeyY] as number
  // Per-frame (@60fps) drift increments -> rad/sec angular velocity vector. Combining
  // small X/Y axis rotations as a single vector is the small-angle approximation, but
  // since this defines a fixed axis/speed used analytically (not accumulated), it's
  // exact for the resulting constant-axis rotation.
  const vx = driftX * 60
  const vy = driftY * 60
  const speed = Math.hypot(vx, vy)
  if (speed > 1e-9) {
    glbDriftAxis[envId].set(vx, vy, 0).normalize()
    glbDriftSpeed[envId] = speed
  } else {
    glbDriftSpeed[envId] = 0
  }
}

// Quaternion transition state for smooth snapshot loading
const quatTransitions = reactive({
  env0: {
    active: false,
    startQuat: new THREE.Quaternion(),
    targetQuat: new THREE.Quaternion(),
    startTime: 0,
    duration: 0,
  },
  env1: {
    active: false,
    startQuat: new THREE.Quaternion(),
    targetQuat: new THREE.Quaternion(),
    startTime: 0,
    duration: 0,
  },
  spiro3d: {
    active: false,
    startQuat: new THREE.Quaternion(),
    targetQuat: new THREE.Quaternion(),
    startTime: 0,
    duration: 0,
  },
})

// Extra drift rotation accumulated *during* a quat transition, on top of the
// start->target slerp. Reset to identity when a transition begins, then each
// frame accumulates a small rotation using the *live* (currently-tweening)
// env*/spiro3dQuatDriftX/Y values — so drift smoothly ramps from its
// pre-transition rate to the snapshot's rate instead of cutting out for the
// whole transition and then snapping on at the new rate once it ends.
const transitionDriftQuat = {
  env0: new THREE.Quaternion(),
  env1: new THREE.Quaternion(),
  spiro3d: new THREE.Quaternion(),
}
const trackballState = reactive({
  isDragging: false,
  lastX: 0,
  lastY: 0,
  sensitivity: 0.005,
  // Momentum tracking
  deltaHistory: [] as { dx: number; dy: number; time: number }[],
  deltaHistorySize: 5, // Number of samples to average
  velocityX: 0,
  velocityY: 0,
  minVelocity: 0.0001, // Stop threshold
  activeEnvId: 'env0' as RotatableId, // Which target has momentum
})

// Per-target SLERP targets for smoothing remote trackball updates
const remoteTrackballTargets: Record<RotatableId, {
  active: boolean
  targetQuat: THREE.Quaternion
}> = {
  env0: { active: false, targetQuat: new THREE.Quaternion() },
  env1: { active: false, targetQuat: new THREE.Quaternion() },
  spiro3d: { active: false, targetQuat: new THREE.Quaternion() },
}

// Shape key slider callbacks (per envelope)
const createShapeKeyCallback = (envId: 'env0' | 'env1', planeId: string) => {
  return (index: number, value: number) => {
    glbMorphTargetInfluences.value[envId][index] = value
    const useGLB =
      envId === 'env0' ? controls.value.env0UseGLB : controls.value.env1UseGLB
    if (useGLB) {
      const plane = feedbackPlanes.value.get(planeId)
      if (plane?.morphTargetInfluences) {
        plane.morphTargetInfluences[index] = value
      }
    }
    // Broadcast shape key change for party sync
    // Convert array indices to named keys
    if (glbMorphTargetNames.value[index]) {
      const shapeKeyName = glbMorphTargetNames.value[index]
      const shapeKeys: Record<string, number> = {}
      shapeKeys[shapeKeyName] = value
      props.broadcastShapeKeys?.(envId, shapeKeys)
    }
  }
}

// Canvas element
const canvasEl = ref<HTMLCanvasElement | null>(null)
const videoEl = ref<HTMLVideoElement | null>(null)

// Expose method to update transforms from parent
const updateTransform = (transform: Transform) => {
  if (controls.value.showEvents) {
    console.log('🎨 AffineScene updateTransform called:', transform)
  }
  transforms.set(transform.id, transform)

  // If the transform carries a trackball quaternion, apply it atomically so
  // affine rotation and 3D orientation are always in the same state together.
  if (transform.trackball) {
    const envId = transform.id === 'gesture-1' ? 'env0' : 'env1'
    const tb = transform.trackball
    glbRotations[envId].set(tb.x, tb.y, tb.z, tb.w)
    // Cancel any pending SLERP so the render loop doesn't overwrite this
    remoteTrackballTargets[envId].active = false
  }

  // Create feedback plane if it doesn't exist
  if (!feedbackPlanes.value.has(transform.id)) {
    if (controls.value.showEvents) {
      console.log('🎨 Creating feedback plane for:', transform.id)
    }
    createFeedbackPlaneForTransform(transform.id)
  }
}

// GUI
const {
  setupGUI,
  controls,
  updateControl,
  triggerCallbacks,
  updateGUIDisplay,
  updateShapeKeyDisplay,
  setupShapeKeySliders,
  getShapeKeyValues,
  setShapeKeyValues,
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
  shapeKeyValues,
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
  persistState,
} = useGUI()

// Re-anchor time-based quat drift whenever its rate changes — covers both local
// changes (trackball release/grab) and remote changes (party drift broadcast
// merged into controls.value).
watch([() => controls.value.env0QuatDriftX, () => controls.value.env0QuatDriftY], () => reanchorDrift('env0'))
watch([() => controls.value.env1QuatDriftX, () => controls.value.env1QuatDriftY], () => reanchorDrift('env1'))
watch([() => controls.value.spiro3dQuatDriftX, () => controls.value.spiro3dQuatDriftY], () => reanchorDrift('spiro3d'))

// Background color picker state
const showBgColorPicker = ref(false)
const bgColorPickerTop = ref<number | undefined>(undefined)
registerBgColorOpener(() => {
  bgColorPickerTop.value = getBgColorSwatchTop()
  showBgColorPicker.value = true
})

// Per-element color picker state
const showWaveColorPicker = ref(false)
const waveColorPickerTop = ref<number | undefined>(undefined)
registerWaveColorOpener(() => {
  waveColorPickerTop.value = getWaveColorSwatchTop()
  showWaveColorPicker.value = true
})

const showParticleColorPicker = ref(false)
const particleColorPickerTop = ref<number | undefined>(undefined)
registerParticleColorOpener(() => {
  particleColorPickerTop.value = getParticleColorSwatchTop()
  showParticleColorPicker.value = true
})

const showSeedImageColorPicker = ref(false)
const seedImageColorPickerTop = ref<number | undefined>(undefined)
registerSeedImageColorOpener(() => {
  seedImageColorPickerTop.value = getSeedImageColorSwatchTop()
  showSeedImageColorPicker.value = true
})

const showMixClearColorPicker = ref(false)
const mixClearColorPickerTop = ref<number | undefined>(undefined)
registerMixClearColorOpener(() => {
  mixClearColorPickerTop.value = getMixClearColorSwatchTop()
  showMixClearColorPicker.value = true
})

const onMixClearColorPick = (hex: string) => {
  controls.value.mixClearColor = hex
  updateMixClearColorSwatch(hex)
  if (seedRenderPassRef.value)
    seedRenderPassRef.value.clearPass.overrideClearColor = new THREE.Color(hex)
  props.broadcastControlChange?.('mixClearColor', hex)
}

// Audiomatic label popup
const amPopupRef = ref<InstanceType<typeof AudiomaticPopup> | null>(null)
registerAudiomaticLabelOpener((label, binding, anchorEl, gainMax, _analyser, controlKey) => {
  amPopupRef.value?.open(label, binding, anchorEl, gainMax, props.analyser, controlKey)
})

const onBgColorPick = (hex: string) => {
  controls.value.bgColor = hex
  const hsl = extractHSL(hex)
  controls.value.bgColorHue = hsl.h
  controls.value.bgColorSat = hsl.s
  controls.value.bgColorLit = hsl.l
  const alphaFromHex = hex.length >= 9 ? parseInt(hex.slice(7, 9), 16) / 255 : 1
  controls.value.bgColorAlpha = alphaFromHex
  updateControl('bgopacity', alphaFromHex)
  if (canvasEl.value) {
    canvasEl.value.style.backgroundColor = hexColorToRgba(hex)
  }
  updateBgColorSwatch(hex)
  props.broadcastControlChange?.('bgColor', hex)
  props.broadcastControlChange?.('bgopacity', alphaFromHex)
  props.broadcastControlChange?.('bgColorAlpha', alphaFromHex)
}

function extractHSL(hex: string): { h: number; s: number; l: number } {
  const raw = hex.replace(/^#/, '')
  const r = parseInt(raw.slice(0, 2), 16) / 255
  const g = parseInt(raw.slice(2, 4), 16) / 255
  const b = parseInt(raw.slice(4, 6), 16) / 255
  const hsl = { h: 0, s: 0, l: 0 }
  new THREE.Color(r, g, b).getHSL(hsl)
  return hsl
}
function hslToHex(h: number, s: number, l: number): string {
  return '#' + new THREE.Color().setHSL(h, s, l).getHexString()
}

const onWaveColorPick = (hex: string) => {
  controls.value.waveColor = hex
  updateWaveColorSwatch(hex)
  const hsl = extractHSL(hex)
  waveColorHue.value = hsl.h
  waveColorSat.value = hsl.s
  waveColorLit.value = hsl.l
  controls.value.waveColorHue = hsl.h
  controls.value.waveColorSat = hsl.s
  controls.value.waveColorLit = hsl.l
  const wAlpha = hex.length >= 9 ? parseInt(hex.slice(7, 9), 16) / 255 : 1
  controls.value.waveColorAlpha = wAlpha
  if (waveMaterial.value) waveMaterial.value.opacity = wAlpha
  props.broadcastControlChange?.('waveColor', hex)
  props.broadcastControlChange?.('waveColorAlpha', wAlpha)
}

const onParticleColorPick = (hex: string) => {
  controls.value.particleColor = hex
  updateParticleColorSwatch(hex)
  const hsl = extractHSL(hex)
  particleColorHue.value = hsl.h
  particleColorSat.value = hsl.s
  particleColorLit.value = hsl.l
  controls.value.particleColorHue = hsl.h
  controls.value.particleColorSat = hsl.s
  controls.value.particleColorLit = hsl.l
  const pAlpha = hex.length >= 9 ? parseInt(hex.slice(7, 9), 16) / 255 : 1
  controls.value.particleColorAlpha = pAlpha
  if (particleMat) particleMat.uniforms.uAlpha.value = pAlpha
  props.broadcastControlChange?.('particleColor', hex)
  props.broadcastControlChange?.('particleColorAlpha', pAlpha)
}

const onSeedImageColorPick = (hex: string) => {
  controls.value.seedImageColor = hex
  updateSeedImageColorSwatch(hex)
  const hsl = extractHSL(hex)
  seedImageColorHue.value = hsl.h
  seedImageColorSat.value = hsl.s
  seedImageColorLit.value = hsl.l
  controls.value.seedImageColorHue = hsl.h
  controls.value.seedImageColorSat = hsl.s
  controls.value.seedImageColorLit = hsl.l
  const sAlpha = hex.length >= 9 ? parseInt(hex.slice(7, 9), 16) / 255 : 1
  controls.value.seedImageColorAlpha = sAlpha
  const mats = [videoMesh.value, seedImageMesh.value]
    .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
  mats.forEach(mat => {
    mat.uniforms.uColorize.value = sAlpha
    mat.uniforms.uHue.value = hsl.h
    mat.uniforms.uSat.value = hsl.s
    mat.uniforms.uLit.value = hsl.l
  })
  props.broadcastControlChange?.('seedImageColor', hex)
  props.broadcastControlChange?.('seedImageColorAlpha', sAlpha)
}

// Parse an 8-char (#rrggbbaa) or 6-char (#rrggbb) hex color into an rgba() CSS string.
function hexColorToRgba(hex: string): string {
  const raw = hex.replace(/^#/, '')
  const r = parseInt(raw.slice(0, 2), 16) || 0
  const g = parseInt(raw.slice(2, 4), 16) || 0
  const b = parseInt(raw.slice(4, 6), 16) || 0
  const a = raw.length >= 8 ? parseInt(raw.slice(6, 8), 16) / 255 : 1
  return `rgba(${r},${g},${b},${a})`
}

const { analyzeFrame: strobeGuardAnalyze, getGridData: strobeGuardGetGrid, dispose: strobeGuardDispose, setEnabled: strobeGuardSetEnabled, setExposureOverride } = useStrobeGuard(canvasEl, renderer)

// Wire strobe exposure slider drag → useStrobeGuard override
setStrobeExposureOverride(setExposureOverride)

// Auto iris: gamma-based luminance targeting
const autoIris = useAutoIris()
setAutoIrisCallbacks({ setEnabled: autoIris.setEnabled, setTargetLuminance: autoIris.setTargetLuminance })

// Controls that should NOT be synced (device-specific)
const unsyncedControls = new Set([
  'canvasResolution',
  'screenSize',
  'canvasScale',
  'cameraEnabled',
  'camera',
  'audioInput',
  'audioEnabled',
  'showEvents',
  // Beat-sync is device-local: each browser independently decides whether it
  // runs its own beat-detection-driven snapshot advance (e.g. controller vs
  // projected display). Snapshot advances still propagate via snapshot-load broadcast.
  'beatSyncEnabled',
  // Envelope border display is local-only (visual preference, not creative state)
  'showEnvelopeBorders',
  'envelopeBorderOpacity',
  // Chat controls (synced via dedicated set-username/chat-message messages)
  'partyShareUsername',
  'partyUsername',
  // Labels are read-only
  'fbBlendEquationLabel',
  'fbBlendSrcLabel',
  'fbBlendDstLabel',
  'bpmDisplay',
  // Transform-derived controls (synced via broadcastTransform, not control changes)
  'env0Rotation',
  'env0Scale',
  'env0PositionX',
  'env0PositionY',
  'env1Rotation',
  'env1Scale',
  'env1PositionX',
  'env1PositionY',
])

// Controls that should sync immediately (booleans, dropdowns)
const immediateControls = new Set([
  // Wave
  'waveVisible',
  'waveOnTop',
  'waveMode',
  'spiromotion',
  'particlesSpiromotion',
  'trailInputEnabled',
  // Seed image
  'seedImageVisible',
  'seedImagePreset',
  'videoOnTop',
  // Background color
  'bgColor',
  // Per-element colors
  'waveColor',
  'particleColor',
  'seedImageColor',
  // Particles
  'particlesVisible',
  'particlesOnTop',
  // Bloom
  'bloomEnabled',
  // Luma masks
  'seedMask',
  'seedLumaMask',
  'seedLumaMaskInvert',
  'lumaMask',
  'lumaMaskInvert',
  // Scene / environment
  'env0UseGLB',
  'env1UseGLB',
  'bgBlend',
  'fbBlendMode',
  'vertexJitterEnabled',
  'interactionTarget',
  'beatSyncEnabled',
  // Transition time must arrive before snapshot loads so all clients use the same duration
  'transitionTime',
])
const cameraBaseZ = 668.25

// Animation
let animationId: number | null = null
let isThreeInitialized = false

// Watch for stream and setup video
watch(
  () => props.stream,
  async newStream => {
    if (newStream && videoEl.value) {
      // Check if stream actually has a video track
      const hasVideoTrack = newStream.getVideoTracks().some(t => t.readyState === 'live')
      if (!hasVideoTrack) {
        console.log('Stream has no live video track, skipping video setup')
        return
      }

      // Null then reassign to force browser to pick up added/changed tracks
      videoEl.value.srcObject = null
      videoEl.value.srcObject = newStream
      try {
        await videoEl.value.play()
        console.log('Video playing:', {
          paused: videoEl.value.paused,
          readyState: videoEl.value.readyState,
          videoWidth: videoEl.value.videoWidth,
          videoHeight: videoEl.value.videoHeight,
        })

        // Wait for video to have data, then create/update video texture
        if (videoEl.value.readyState >= videoEl.value.HAVE_CURRENT_DATA) {
          createOrUpdateVideoTexture()
        } else {
          videoEl.value.addEventListener(
            'loadeddata',
            createOrUpdateVideoTexture,
            { once: true },
          )
        }
      } catch (err) {
        console.error('Error playing video:', err)
      }
    }
  },
  { immediate: true },
)

// Create waveform when scene is ready; recreate when audio arrives (geometry size changes)
watch(
  [seedScene, () => props.dataArray],
  ([newScene, newDataArray], [, oldDataArray]) => {
    if (!newScene) return
    if (!waveLine.value) {
      createWaveform()
      return
    }
    // Recreate when audio first arrives, or when fftSize changes — Line2 instanceCount
    // must match the new geometry size or the wrong number of segments will be drawn.
    if (newDataArray && (!oldDataArray || newDataArray.length !== oldDataArray.length)) {
      seedScene.value?.remove(waveLine.value)
      feedbackScene.value?.remove(waveLine.value)
      waveGeometry.value?.dispose()
      waveMaterial.value?.dispose()
      waveGeometry.value = null
      waveMaterial.value = null
      waveLine.value = null
      createWaveform() // re-adds to scene based on waveVisible/waveOnTop
    }
  },
)

// Flag to prevent feedback loops when applying remote changes
let isApplyingRemoteChanges = false
// When true, palette callbacks apply uniforms directly instead of starting a
// new palettePartyTransition — used during snapshot tween to avoid double-transition.
let _suppressPalettePartyTransition = false

// Watch for control changes and broadcast them (deep watch)
// This catches changes that might not go through the GUI callbacks
watch(
  controls,
  (newControls, oldControls) => {
    // Skip broadcasting if we're applying remote changes
    if (isApplyingRemoteChanges) return
    // This is a backup for any controls that don't go through makeOnChange
    // The primary broadcast happens via setOnControlChange
  },
  { deep: true }
)

onMounted(async () => {
  // Wait for next tick to ensure DOM is ready
  await nextTick()
  setupThree()
  setupGUICallbacks()
  setOnLocalFile(loadLocalFile)

  // Set up control change broadcasting for party sync
  setOnControlChange((key: string, value: unknown, immediate: boolean) => {
    // Skip device-specific controls
    if (unsyncedControls.has(key)) return
    // Skip if applying remote changes (prevent feedback loop)
    if (isApplyingRemoteChanges) return
    // Use the broadcast function from props if available
    const isImmediate = immediate || immediateControls.has(key)
    props.broadcastControlChange?.(key, value, isImmediate)
  })

  // Set initial state of debug UI based on showEvents default value
  const eventsEl = document.getElementById('events')
  const dataviewerEl = document.getElementById('dataviewer')
  if (eventsEl)
    eventsEl.style.display = controls.value.showEvents ? 'block' : 'none'
  if (dataviewerEl)
    dataviewerEl.style.display = controls.value.showEvents ? 'block' : 'none'

  // Set initial video opacity based on bgvideopacity default value
  const videos = document.querySelectorAll('video')
  videos.forEach(video => {
    ;(video as HTMLVideoElement).style.opacity =
      controls.value.bgvideopacity.toString()
  })

  // Set initial canvas background color
  if (canvasEl.value) {
    canvasEl.value.style.backgroundColor = hexColorToRgba(controls.value.bgColor)
  }

  // Add user interaction handlers to keep AudioContext alive (Safari workaround)
  const handleUserInteraction = async () => {
    if (props.ensureAudioContextRunning) {
      await props.ensureAudioContextRunning()
      console.log('🎵 AudioContext resumed via user interaction')
    }
  }

  if (canvasEl.value) {
    canvasEl.value.addEventListener('click', handleUserInteraction)
    canvasEl.value.addEventListener('touchstart', handleUserInteraction)
    canvasEl.value.addEventListener('mouseenter', handleCanvasMouseEnter)
    canvasEl.value.addEventListener('mouseleave', handleCanvasMouseLeave)
  }
  // Also add to window for any interaction
  window.addEventListener('click', handleUserInteraction)
  window.addEventListener('touchstart', handleUserInteraction)

  // Trackball rotation handlers (active when interaction mode is 'trackball')
  // Uses window events since AffineGesture components overlay the canvas
  const handleTrackballMouseDown = (e: MouseEvent) => {
    // Ignore if clicking on dat.gui, snapshot panel, or any overlay/modal
    const target = e.target as HTMLElement
    if (target.closest('.dg') || target.closest('.snapshot-panel') || target.closest('.about-overlay')) {
      return
    }
    // Ignore touches starting in the 30px edge zone — those are App.vue's panel
    // show/hide swipe gestures. FractalScene's trackball handler registers on
    // window capture before App.vue does, so stopPropagation can't block this;
    // we guard here instead.
    const PANEL_EDGE_ZONE = 30
    if (e.clientX <= PANEL_EDGE_ZONE || e.clientX >= window.innerWidth - PANEL_EDGE_ZONE) {
      return
    }

    const target_ = controls.value.interactionTarget
    const isTrackballMode = target_ === 'env-trackball' || target_ === 'wave-trackball'
    if (isTrackballMode) {
      if (target_ === 'wave-trackball') {
        trackballState.activeEnvId = 'spiro3d'
      } else {
        // env-trackball: determine which gesture was clicked
        const gesture1El = target.closest('#gesture-1')
        const gesture2El = target.closest('#gesture-2')

        if (gesture1El) {
          trackballState.activeEnvId = 'env0'
        } else if (gesture2El) {
          trackballState.activeEnvId = 'env1'
        } else {
          trackballState.activeEnvId =
            props.activeGestureId === 'gesture-1' ? 'env0' : 'env1'
        }
      }

      trackballState.isDragging = true
      trackballState.lastX = e.clientX
      trackballState.lastY = e.clientY
      // Clear delta history and stop any existing momentum
      trackballState.deltaHistory = []
      trackballState.velocityX = 0
      trackballState.velocityY = 0
      // Zero existing quat drift (continuous rotation from previous release)
      if (trackballState.activeEnvId === 'env0') {
        controls.value.env0QuatDriftX = 0
        controls.value.env0QuatDriftY = 0
        props.broadcastControlChange?.('env0QuatDriftX', 0, true)
        props.broadcastControlChange?.('env0QuatDriftY', 0, true)
      } else if (trackballState.activeEnvId === 'env1') {
        controls.value.env1QuatDriftX = 0
        controls.value.env1QuatDriftY = 0
        props.broadcastControlChange?.('env1QuatDriftX', 0, true)
        props.broadcastControlChange?.('env1QuatDriftY', 0, true)
      } else {
        controls.value.spiro3dQuatDriftX = 0
        controls.value.spiro3dQuatDriftY = 0
        props.broadcastControlChange?.('spiro3dQuatDriftX', 0, true)
        props.broadcastControlChange?.('spiro3dQuatDriftY', 0, true)
      }
      e.preventDefault()
      e.stopPropagation()
      console.log('Trackball drag started on', trackballState.activeEnvId)
    }
  }

  const handleTrackballMouseMove = (e: MouseEvent) => {
    if (!trackballState.isDragging) return

    const rawDX = e.clientX - trackballState.lastX
    const rawDY = e.clientY - trackballState.lastY
    const now = performance.now()
    const envId = trackballState.activeEnvId

    // Compensate for affine Z-rotation so trackball axes align with screen-space mesh
    // orientation. The 3D spirowave has no affine Z-rotation to compensate for.
    const rotation = envId === 'env0' ? controls.value.env0Rotation
      : envId === 'env1' ? controls.value.env1Rotation
      : 0
    const angle = -rotation * Math.PI / 180
    const cosA = Math.cos(angle)
    const sinA = Math.sin(angle)
    const deltaX = rawDX * cosA - rawDY * sinA
    const deltaY = rawDX * sinA + rawDY * cosA

    // Add to delta history for momentum calculation
    trackballState.deltaHistory.push({ dx: deltaX, dy: deltaY, time: now })
    // Keep only recent samples
    if (trackballState.deltaHistory.length > trackballState.deltaHistorySize) {
      trackballState.deltaHistory.shift()
    }

    // Create rotation quaternions for X and Y axes
    const rotX = new THREE.Quaternion()
    const rotY = new THREE.Quaternion()

    // Rotate around world Y axis (horizontal drag)
    rotY.setFromAxisAngle(
      new THREE.Vector3(0, 1, 0),
      deltaX * trackballState.sensitivity,
    )
    // Rotate around world X axis (vertical drag)
    rotX.setFromAxisAngle(
      new THREE.Vector3(1, 0, 0),
      deltaY * trackballState.sensitivity,
    )
    const currentRotation = glbRotations[envId].clone()
    glbRotations[envId].copy(rotY.multiply(rotX).multiply(currentRotation))

    // Broadcast trackball state for party sync
    props.broadcastTrackball?.(envId, {
      rotation: {
        x: glbRotations[envId].x,
        y: glbRotations[envId].y,
        z: glbRotations[envId].z,
        w: glbRotations[envId].w,
      },
      velocityX: trackballState.velocityX,
      velocityY: trackballState.velocityY,
    })

    trackballState.lastX = e.clientX
    trackballState.lastY = e.clientY

    e.preventDefault()
    e.stopPropagation()
  }

  const handleTrackballMouseUp = () => {
    if (trackballState.isDragging) {
      const envId = trackballState.activeEnvId
      let finalVelocityX = 0
      let finalVelocityY = 0

      // Calculate average velocity from delta history
      if (trackballState.deltaHistory.length >= 2) {
        const history = trackballState.deltaHistory
        const timeDelta = history[history.length - 1].time - history[0].time
        if (timeDelta > 0) {
          // Sum all deltas
          let totalDx = 0
          let totalDy = 0
          for (const delta of history) {
            totalDx += delta.dx
            totalDy += delta.dy
          }
          // Average velocity (deltas per millisecond, scaled for frame rate)
          finalVelocityX = (totalDx / timeDelta) * 16 // ~60fps frame time
          finalVelocityY = (totalDy / timeDelta) * 16

          // Set quat drift controls from velocity (scaled by sensitivity)
          const driftX = finalVelocityY * trackballState.sensitivity // Y velocity = X axis rotation
          const driftY = finalVelocityX * trackballState.sensitivity // X velocity = Y axis rotation

          if (envId === 'env0') {
            controls.value.env0QuatDriftX = driftX
            controls.value.env0QuatDriftY = driftY
            // Broadcast drift controls for party sync
            props.broadcastControlChange?.('env0QuatDriftX', driftX)
            props.broadcastControlChange?.('env0QuatDriftY', driftY)
          } else if (envId === 'env1') {
            controls.value.env1QuatDriftX = driftX
            controls.value.env1QuatDriftY = driftY
            // Broadcast drift controls for party sync
            props.broadcastControlChange?.('env1QuatDriftX', driftX)
            props.broadcastControlChange?.('env1QuatDriftY', driftY)
          } else {
            controls.value.spiro3dQuatDriftX = driftX
            controls.value.spiro3dQuatDriftY = driftY
            // Broadcast drift controls for party sync
            props.broadcastControlChange?.('spiro3dQuatDriftX', driftX)
            props.broadcastControlChange?.('spiro3dQuatDriftY', driftY)
          }

          // Update GUI to show new drift values
          updateGUIDisplay()

          console.log(
            `Trackball drag ended, set ${envId} quat drift:`,
            driftX.toFixed(4),
            driftY.toFixed(4),
          )
        }
      }

      // Broadcast final trackball state with velocity for party sync
      // This allows remote clients to start their own momentum animation
      props.broadcastTrackball?.(envId, {
        rotation: {
          x: glbRotations[envId].x,
          y: glbRotations[envId].y,
          z: glbRotations[envId].z,
          w: glbRotations[envId].w,
        },
        velocityX: finalVelocityX,
        velocityY: finalVelocityY,
      })

      // Clear local momentum - drift controls will take over
      trackballState.velocityX = 0
      trackballState.velocityY = 0
    }
    trackballState.isDragging = false
  }

  // Touch equivalents — delegate to the same mouse handler logic
  const handleTrackballTouchStart = (e: TouchEvent) => {
    if (e.touches.length !== 1) return
    const t = e.touches[0]
    handleTrackballMouseDown({ target: t.target, clientX: t.clientX, clientY: t.clientY, preventDefault: () => e.preventDefault(), stopPropagation: () => e.stopPropagation() } as unknown as MouseEvent)
  }
  const handleTrackballTouchMove = (e: TouchEvent) => {
    if (!trackballState.isDragging || e.touches.length < 1) return
    const t = e.touches[0]
    handleTrackballMouseMove({ clientX: t.clientX, clientY: t.clientY, preventDefault: () => e.preventDefault(), stopPropagation: () => e.stopPropagation() } as unknown as MouseEvent)
  }
  const handleTrackballTouchEnd = () => handleTrackballMouseUp()

  // Add trackball event listeners to window (capture phase to intercept before gesture handlers)
  window.addEventListener('mousedown', handleTrackballMouseDown, true)
  window.addEventListener('mousemove', handleTrackballMouseMove, true)
  window.addEventListener('mouseup', handleTrackballMouseUp, true)
  window.addEventListener('touchstart', handleTrackballTouchStart, { capture: true, passive: false })
  window.addEventListener('touchmove', handleTrackballTouchMove, { capture: true, passive: false })
  window.addEventListener('touchend', handleTrackballTouchEnd, true)
  // Store cleanup so onUnmounted can remove these. Without this, Vite HMR
  // reloads accumulate stale capture-phase handlers that call stopPropagation()
  // with a stale interactionMode value, silently blocking affine-mode drag events.
  _removeTrackballHandlers = () => {
    window.removeEventListener('mousedown', handleTrackballMouseDown, true)
    window.removeEventListener('mousemove', handleTrackballMouseMove, true)
    window.removeEventListener('mouseup', handleTrackballMouseUp, true)
    window.removeEventListener('touchstart', handleTrackballTouchStart, true)
    window.removeEventListener('touchmove', handleTrackballTouchMove, true)
    window.removeEventListener('touchend', handleTrackballTouchEnd, true)
    _removeTrackballHandlers = null
  }

  // Keyboard handler for 't' key to toggle interaction mode
  const handleKeyDown = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement
    const isInputField =
      target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.isContentEditable

    if (event.code === 'KeyT' && !isInputField) {
      event.preventDefault()
      // Toggle between affine and trackball for current focus
      const cur = controls.value.interactionTarget
      if (cur === 'env-affine') controls.value.interactionTarget = 'env-trackball'
      else if (cur === 'env-trackball') controls.value.interactionTarget = 'env-affine'
      else if (cur === 'wave-affine') controls.value.interactionTarget = 'wave-trackball'
      else if (cur === 'wave-trackball') controls.value.interactionTarget = 'wave-affine'
      // seed-affine has no trackball equivalent — leave unchanged
      applyGUIControls({ interactionTarget: controls.value.interactionTarget })
      updateGUIDisplay()
      console.log('Interaction target toggled to:', controls.value.interactionTarget)
    }
  }
  window.addEventListener('keydown', handleKeyDown)

  // Only start animation if Three.js setup succeeded
  if (renderer.value && seedScene.value && camera.value) {
    animate()
  } else {
    console.warn('Three.js initialization incomplete, retrying in 100ms')
    setTimeout(() => {
      setupThree()
      if (renderer.value && seedScene.value && camera.value) {
        animate()
      }
    }, 100)
  }
})

// Small white dot cursor for trail/particle draw modes
const dotCursorUrl = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12'%3E%3Ccircle cx='6' cy='6' r='4' fill='white'/%3E%3C/svg%3E") 6 6, crosshair`
let isPointerOverCanvas = false

const updateCanvasCursor = () => {
  if (!canvasEl.value) return
  const useDot = isPointerOverCanvas &&
    (controls.value.waveMode === 'trail' || controls.value.particlesVisible)
  canvasEl.value.style.cursor = useDot ? dotCursorUrl : ''
}

const handleCanvasMouseEnter = () => {
  isPointerOverCanvas = true
  updateCanvasCursor()
}

const handleCanvasMouseLeave = () => {
  isPointerOverCanvas = false
  canvasEl.value!.style.cursor = ''
}

onUnmounted(() => {
  _removeTrackballHandlers?.()
  cleanupLocalVideo()
  setOnLocalFile(null)
  if (animationId !== null) {
    cancelAnimationFrame(animationId)
  }
  strobeGuardDispose()
  destroyParticleMesh()
  if (canvasEl.value) {
    canvasEl.value.removeEventListener('mouseenter', handleCanvasMouseEnter)
    canvasEl.value.removeEventListener('mouseleave', handleCanvasMouseLeave)
  }
  if (renderer.value) {
    renderer.value.dispose()
  }
})

const setupThree = () => {
  if (!videoEl.value || !canvasEl.value) {
    console.warn('setupThree: Missing video or canvas element')
    return
  }

  // Prevent multiple initializations
  if (isThreeInitialized) {
    console.log('Three.js already initialized, skipping')
    return
  }

  // Setup renderer
  renderer.value = new THREE.WebGLRenderer({
    canvas: canvasEl.value,
    antialias: false,
    alpha: true,
    preserveDrawingBuffer: true, // Required for canvas capture/snapshots
  })
  renderer.value.setPixelRatio(1) // Use 1:1 pixel ratio for consistent rendering across resolutions
  renderer.value.setSize(canvasSize.value.width, canvasSize.value.height)
  renderer.value.autoClear = false
  renderer.value.setClearColor(0x000000, 0) // Transparent clear color

  // Set tone mapping to properly clamp values and prevent wrapping
  renderer.value.toneMapping = THREE.NoToneMapping
  renderer.value.outputColorSpace = THREE.LinearSRGBColorSpace

  // Setup scenes
  seedScene.value = new THREE.Scene()
  feedbackScene.value = new THREE.Scene()
  seedTopScene.value = new THREE.Scene()

  camera.value = new THREE.PerspectiveCamera(
    75,
    canvasSize.value.width / canvasSize.value.height,
    0.1,
    5000, // Extended to prevent GLB clipping at negative Z positions
  )
  camera.value.position.z = cameraBaseZ

  // Ambient light for both scenes
  const ambientLight = new THREE.AmbientLight(0xcccccc)
  seedScene.value.add(ambientLight)
  const ambientLight2 = new THREE.AmbientLight(0xcccccc)
  feedbackScene.value.add(ambientLight2)

  // Directional light for both scenes
  const directionalLight = new THREE.DirectionalLight(0xffffff, 0.6)
  directionalLight.position.set(0, 0, 5)
  seedScene.value.add(directionalLight)
  const directionalLight2 = new THREE.DirectionalLight(0xffffff, 0.6)
  directionalLight2.position.set(0, 0, 5)
  feedbackScene.value.add(directionalLight2)

  // Don't create video texture yet - wait for video to have data
  // Video texture will be created in createOrUpdateVideoTexture when video is ready

  // Load mask texture (optional)
  const textureLoader = new THREE.TextureLoader()
  textureLoader.load(
    import.meta.env.BASE_URL + 'assets/images/1280x720dithermask.png',
    texture => {
      maskTexture.value = texture
      if (videoMesh.value) {
        const mat = videoMesh.value.material as THREE.ShaderMaterial
        mat.uniforms.alphaMap.value = texture
        mat.uniforms.useAlphaMap.value = controls.value.seedMask ? 1.0 : 0.0
      }
    },
    undefined,
    error => {
      console.warn('Mask texture not found, using video without mask')
    },
  )

  // Create reusable plane geometry for feedback planes
  planeGeometry.value = new THREE.PlaneGeometry(
    canvasSize.value.width,
    canvasSize.value.height,
    2,
    2,
  )

  // Load GLB model for alternative feedback plane geometry
  const gltfLoader = new GLTFLoader()
  console.log('Starting GLB load...')
  gltfLoader.load(
    import.meta.env.BASE_URL + 'blenderFiles/fozxy+.glb',
    gltf => {
      console.log('GLB loaded successfully, traversing scene...')
      // Extract geometry from first mesh in the GLB
      gltf.scene.traverse(child => {
        if (child instanceof THREE.Mesh && !glbGeometry.value) {
          const mesh = child as THREE.Mesh
          glbGeometry.value = mesh.geometry.clone()

          // Debug: log mesh properties
          console.log('GLB mesh found:', {
            name: mesh.name,
            hasMorphTargetDictionary: !!mesh.morphTargetDictionary,
            hasMorphTargetInfluences: !!mesh.morphTargetInfluences,
            morphTargetDictionary: mesh.morphTargetDictionary,
            geometryMorphAttributes: Object.keys(
              mesh.geometry.morphAttributes || {},
            ),
          })

          // Extract morph target names from the mesh or geometry
          let names: string[] = []
          if (mesh.morphTargetDictionary) {
            names = Object.keys(mesh.morphTargetDictionary)
          } else if (
            mesh.geometry.morphAttributes &&
            mesh.geometry.morphAttributes.position
          ) {
            // Fallback: generate names from morph attributes count
            const morphCount = mesh.geometry.morphAttributes.position.length
            names = Array.from(
              { length: morphCount },
              (_, i) => `Shape Key ${i}`,
            )
          }

          if (names.length > 0) {
            glbMorphTargetNames.value = names
            // Initialize per-envelope morph influences
            glbMorphTargetInfluences.value.env0 = new Array(names.length).fill(
              0,
            )
            glbMorphTargetInfluences.value.env1 = new Array(names.length).fill(
              0,
            )
            console.log('GLB morph targets found:', names)

            // Setup shape key sliders for both envelopes
            setupShapeKeySliders(
              'env0',
              names,
              createShapeKeyCallback('env0', 'gesture-1'),
            )
            setupShapeKeySliders(
              'env1',
              names,
              createShapeKeyCallback('env1', 'gesture-2'),
            )
          } else {
            console.log('GLB has no morph targets/shape keys')
          }

          // Scale geometry to match canvas size (assuming GLB is unit-sized)
          const box = new THREE.Box3().setFromBufferAttribute(
            glbGeometry.value.getAttribute('position') as THREE.BufferAttribute,
          )
          const size = box.getSize(new THREE.Vector3())
          const center = box.getCenter(new THREE.Vector3())
          console.log('GLB geometry before scaling:', {
            size: { x: size.x, y: size.y, z: size.z },
            center: { x: center.x, y: center.y, z: center.z },
            canvasSize: canvasSize.value,
          })

          // Rotate geometry from XZ plane to XY plane (90 degrees around X axis)
          glbGeometry.value.rotateX(-Math.PI / 2)

          // IMPORTANT: Also rotate morph target deltas by the same amount
          // rotateX() only transforms position/normal/tangent, not morph attributes
          if (glbGeometry.value.morphAttributes.position) {
            const morphPositions = glbGeometry.value.morphAttributes
              .position as THREE.BufferAttribute[]
            morphPositions.forEach((morphAttr, morphIndex) => {
              const array = morphAttr.array as Float32Array
              for (let i = 0; i < morphAttr.count; i++) {
                const x = array[i * 3]
                const y = array[i * 3 + 1]
                const z = array[i * 3 + 2]
                // Apply -90 degree rotation around X: x'=x, y'=z, z'=-y
                array[i * 3] = x
                array[i * 3 + 1] = z
                array[i * 3 + 2] = -y
              }
              morphAttr.needsUpdate = true
              console.log(
                `Rotated morph target ${morphIndex} (${glbMorphTargetNames.value[morphIndex] || 'unnamed'})`,
              )
            })
          }

          // Manually compute bounding box from base positions only (exclude morph targets)
          const posAttr = glbGeometry.value.getAttribute('position')
          let minX = Infinity,
            minY = Infinity,
            minZ = Infinity
          let maxX = -Infinity,
            maxY = -Infinity,
            maxZ = -Infinity
          for (let i = 0; i < posAttr.count; i++) {
            const x = posAttr.getX(i)
            const y = posAttr.getY(i)
            const z = posAttr.getZ(i)
            minX = Math.min(minX, x)
            maxX = Math.max(maxX, x)
            minY = Math.min(minY, y)
            maxY = Math.max(maxY, y)
            minZ = Math.min(minZ, z)
            maxZ = Math.max(maxZ, z)
          }
          const rotatedSize = new THREE.Vector3(
            maxX - minX,
            maxY - minY,
            maxZ - minZ,
          )
          console.log('GLB geometry after rotation (base positions only):', {
            size: { x: rotatedSize.x, y: rotatedSize.y, z: rotatedSize.z },
          })

          const scaleX = canvasSize.value.width / rotatedSize.x
          const scaleY = canvasSize.value.height / rotatedSize.y
          const scale = Math.min(scaleX, scaleY)
          console.log('Scaling GLB by:', { scaleX, scaleY, scale })
          glbGeometry.value.scale(scale, scale, scale)

          // Also scale morph target deltas by the same amount
          // geometry.scale() only transforms position/normal/tangent, not morph attributes
          if (glbGeometry.value.morphAttributes.position) {
            const morphPositions = glbGeometry.value.morphAttributes
              .position as THREE.BufferAttribute[]
            morphPositions.forEach(morphAttr => {
              const array = morphAttr.array as Float32Array
              for (let i = 0; i < array.length; i++) {
                array[i] *= scale
              }
              morphAttr.needsUpdate = true
            })
            console.log('Scaled morph target deltas by:', scale)
          }

          // Center the geometry based on base positions
          const centerX = ((minX + maxX) / 2) * scale
          const centerY = ((minY + maxY) / 2) * scale
          const centerZ = ((minZ + maxZ) / 2) * scale
          glbGeometry.value.translate(-centerX, -centerY, -centerZ)

          // Compute final bounds for UV generation
          const finalSize = new THREE.Vector3(
            rotatedSize.x * scale,
            rotatedSize.y * scale,
            rotatedSize.z * scale,
          )
          const finalBox = new THREE.Box3(
            new THREE.Vector3(
              -finalSize.x / 2,
              -finalSize.y / 2,
              -finalSize.z / 2,
            ),
            new THREE.Vector3(
              finalSize.x / 2,
              finalSize.y / 2,
              finalSize.z / 2,
            ),
          )
          console.log('GLB final size:', finalSize)

          // Always generate planar UVs for feedback texture mapping
          // The GLB's original UVs may be for a different purpose (UV test grid, etc.)
          // Re-read position attribute after scaling/translation
          const scaledPosAttr = glbGeometry.value.getAttribute('position')
          const uvs = new Float32Array(scaledPosAttr.count * 2)

          for (let i = 0; i < scaledPosAttr.count; i++) {
            const x = scaledPosAttr.getX(i)
            const y = scaledPosAttr.getY(i)
            // Map position to 0-1 UV range (centered geometry goes from -size/2 to +size/2)
            uvs[i * 2] = (x - finalBox.min.x) / finalSize.x
            uvs[i * 2 + 1] = (y - finalBox.min.y) / finalSize.y
          }
          glbGeometry.value.setAttribute(
            'uv',
            new THREE.BufferAttribute(uvs, 2),
          )
          console.log('Generated planar UVs for GLB, final size:', finalSize)

          console.log('GLB geometry loaded, scaled by:', scale)
        }
      })
    },
    progress => {
      console.log(
        'GLB loading progress:',
        Math.round((progress.loaded / progress.total) * 100) + '%',
      )
    },
    error => {
      console.error('GLB load error:', error)
    },
  )

  // Load UV debug texture for testing
  const uvTextureLoader = new THREE.TextureLoader()
  uvTextureLoader.load(
    import.meta.env.BASE_URL + 'blenderFiles/uv_grid_opengl.jpg',
    texture => {
      uvDebugTexture.value = texture
      console.log('UV debug texture loaded')
    },
    undefined,
    error => {
      console.warn('UV debug texture not found:', error)
    },
  )

  // Don't create seed mesh yet - will be created in createOrUpdateVideoTexture when video is ready
  console.log('SeedMesh will be created when video texture is ready')

  // Create audio waveform
  createWaveform()

  // Setup ping-pong feedback render targets
  const bufferOptions = {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType, // Clamps values to 0-255 (0.0-1.0) to prevent wrapping
    clearColor: 0x000000,
    clearAlpha: 0,
    premultiplyAlpha: false,
    // Remove colorSpace to use default (which properly clamps)
  }

  fbRenderTargetA.value = new THREE.WebGLRenderTarget(
    canvasSize.value.width,
    canvasSize.value.height,
    bufferOptions,
  )
  fbRenderTargetB.value = new THREE.WebGLRenderTarget(
    canvasSize.value.width,
    canvasSize.value.height,
    bufferOptions,
  )

  // Mark as initialized
  isThreeInitialized = true

  console.log('Three.js initialization complete', {
    videoPlaying: videoEl.value?.paused === false,
    videoReadyState: videoEl.value?.readyState,
    videoMeshInScene: seedScene.value?.children.includes(videoMesh.value!),
    videoTextureCreated: !!videoTexture.value,
  })

  // Try to create video texture if video is already ready
  if (
    videoEl.value &&
    videoEl.value.readyState >= videoEl.value.HAVE_CURRENT_DATA
  ) {
    console.log('Video already ready during setupThree, creating texture now')
    createOrUpdateVideoTexture()
  }

  // Debug test plane removed - issue was fixed by clearing writeBuffer before rendering

  // Create postprocessing effects matching Ember's fbComposer setup

  // Video seed effects are now in the ShaderMaterial (no post-processing passes needed)

  // Feedback effects: applied to entire scene (after feedback)
  // Start with zero values - user can adjust via GUI
  brightnessContrastFx.value = new BrightnessContrastEffect({
    brightness: 0, // Start at 0 to avoid feedback loop compounding
    contrast: 0, // Start at 0 to avoid feedback loop compounding
  })
  hueSaturationFx.value = new HueSaturationEffect({
    hue: 0, // Start at 0 to avoid feedback loop compounding
    saturation: 0, // Start at 0 to avoid feedback loop compounding
  })
  gammaFx.value = new GammaCorrectionEffect({
    gamma: 1, // Start at 1 (neutral) to avoid feedback loop compounding
  })
  const fbEffectPass = new EffectPass(
    camera.value,
    brightnessContrastFx.value,
    hueSaturationFx.value,
    gammaFx.value,
  )

  // Create EffectComposer for rendering with postprocessing (fbComposer in Ember)
  // Configure composer to use proper render target format that clamps values
  const composerOptions = {
    frameBufferType: THREE.UnsignedByteType, // Clamps to 0-1 range automatically
  }
  composer.value = new EffectComposer(renderer.value, composerOptions)

  // Ember sequence with separate scenes:
  // Fade clear pass — full-screen orthographic quad blended over accumulated buffer.
  // Only active when mixClearEnabled=false; alpha controls fade strength per frame.
  const fadeClearScene = new THREE.Scene()
  const fadeClearCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
  // Subtractive blending: result = dst - (opacity, opacity, opacity, opacity).
  // Pixels converge to exactly 0 in finite frames — no quantization plateau.
  // src.rgb = white * opacity (via SrcAlphaFactor); src.a = opacity (via OneFactor).
  const fadeClearMaterial = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: controls.value.mixClearAlpha,
    blending: THREE.CustomBlending,
    blendEquation: THREE.ReverseSubtractEquation,  // dst - src
    blendSrc: THREE.SrcAlphaFactor,               // src.rgb * opacity = (opacity,opacity,opacity)
    blendDst: THREE.OneFactor,
    blendEquationAlpha: THREE.ReverseSubtractEquation,
    blendSrcAlpha: THREE.OneFactor,               // src.a * 1 = opacity
    blendDstAlpha: THREE.OneFactor,
    depthWrite: false,
    depthTest: false,
  })
  fadeClearMaterialRef.value = fadeClearMaterial
  fadeClearScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), fadeClearMaterial))
  const fadeClearPass = new RenderPass(fadeClearScene, fadeClearCamera)
  fadeClearPass.clear = false
  fadeClearPass.enabled = false // enabled only when mixClearEnabled=false and alpha>0
  fadeClearPassRef.value = fadeClearPass

  const seedRenderPass = new RenderPass(seedScene.value, camera.value)
  seedRenderPass.clear = controls.value.mixClearEnabled
  seedRenderPass.clearPass.overrideClearColor = new THREE.Color(controls.value.mixClearColor)
  seedRenderPass.clearPass.overrideClearAlpha = 0 // Transparent clear (alpha from CSS bg)
  seedRenderPassRef.value = seedRenderPass

  const feedbackRenderPass = new RenderPass(feedbackScene.value, camera.value)
  feedbackRenderPass.clear = false // Don't clear - render on top of seed scene

  const savetexpass = new CopyPass(fbRenderTargetA.value)
  saveTexPassRef.value = savetexpass

  const screenpass = new CopyPass()
  screenpass.renderToScreen = true

  // Palette remap postprocessing — hue-indexed cosine palette, display only
  paletteRemapFx.value = new PaletteRemapEffect()
  const paletteRemapPass = new EffectPass(camera.value, paletteRemapFx.value)
  paletteRemapPass.enabled = controls.value.paletteRemapEnabled
  paletteRemapPassRef.value = paletteRemapPass

  // Seed bloom — wave/image/particles in seedScene (not onTop)
  bloomFx.value = new BloomEffect({
    luminanceThreshold: controls.value.particleBloomThreshold,
    intensity: controls.value.particleBloomStrength,
    radius: controls.value.particleBloomRadius,
    mipmapBlur: true,
  })
  const seedBloomPass = new EffectPass(camera.value, bloomFx.value)
  seedBloomPass.enabled = controls.value.bloomEnabled
  seedBloomPassRef.value = seedBloomPass

  // Bloom alpha restore: after bloom corrupts alpha to 1, use max(writeBuffer.a, luma(bloomRGB)).
  // writeBuffer (fbRenderTargetA/B) is updated each frame before composer.render() to point to
  // the pre-bloom frame captured by savetexpass. Bloom is display-only — not in feedback loop.
  // Disabled when bloom is off.
  const bloomAlphaRestoreFx = new BloomAlphaRestoreEffect(whiteTex)
  bloomAlphaRestoreFxRef.value = bloomAlphaRestoreFx
  const bloomAlphaRestorePass = new EffectPass(camera.value, bloomAlphaRestoreFx)
  bloomAlphaRestorePass.enabled = controls.value.bloomEnabled
  bloomAlphaRestorePassRef.value = bloomAlphaRestorePass

  // Strobe guard gamma — dims display only, no bloom
  strobeGammaFx.value = new GammaCorrectionEffect({ gamma: 1.0 })
  const strobeGammaPass = new EffectPass(camera.value, strobeGammaFx.value)

  // Pass sequence (9 passes):
  // 0: fade clear            (orthographic quad blending clear color; disabled when mixClearEnabled=true)
  // 1: seed render           (seedScene — non-onTop content)
  // 2: feedback render       (feedbackScene — planes + onTop content at renderOrder 1000)
  // 3: save to fbRenderBuffer (captures seed+feedback+onTop; bloom excluded from feedback loop)
  // 4: seed bloom            (display only — blooms everything; not in feedback loop)
  // 5: bloom alpha restore   (max(writeBuffer.a, luma(bloom)) — disabled when bloom off)
  // 6: strobe gamma
  // 7: color remap           (display only — cosine palette applied after gamma)
  // 8: screen
  composer.value.addPass(fadeClearPass)          // 0
  composer.value.addPass(seedRenderPass)         // 1
  composer.value.addPass(feedbackRenderPass)     // 2
  composer.value.addPass(savetexpass)            // 3
  composer.value.addPass(seedBloomPass)          // 4
  composer.value.addPass(bloomAlphaRestorePass)  // 5
  composer.value.addPass(strobeGammaPass)        // 6
  composer.value.addPass(paletteRemapPass)       // 7
  composer.value.addPass(screenpass)             // 8

  console.log(
    'Postprocessing effects and composer created (Ember fbComposer)',
    {
      brightnessContrastFx: brightnessContrastFx.value,
      hueSaturationFx: hueSaturationFx.value,
      gammaFx: gammaFx.value,
      fbBrightness: brightnessContrastFx.value.brightness,
      fbContrast: brightnessContrastFx.value.contrast,
      fbHue: hueSaturationFx.value.hue,
      fbSaturation: hueSaturationFx.value.saturation,
      fbGamma: gammaFx.value.uniforms.get('gamma')?.value,
      composerPasses: composer.value.passes.length,
      renderTargetType: fbRenderTargetA.value.texture.type,
      renderTargetFormat: fbRenderTargetA.value.texture.format,
    },
  )
  console.warn(
    '⚠️ Feedback effects compound in the loop! Use small values to avoid wrapping.',
  )
}


// Build a shader material for an image seed mesh, sharing the same shader as videoMesh
// so brightness/contrast/luma-mask controls work identically on both.
const createSeedImageMaterial = (texture: THREE.Texture) =>
  new THREE.ShaderMaterial({
    vertexShader: videoSeedVertexShader,
    fragmentShader: videoSeedFragmentShader,
    uniforms: {
      map: { value: texture },
      alphaMap: { value: whiteTex },
      opacity: { value: controls.value.seedopacity },
      brightness: { value: controls.value.seedBrightness },
      contrast: { value: controls.value.seedContrast },
      lumaGamma: { value: controls.value.seedLumaMask ? controls.value.seedLumaGamma : 1000.0 },
      lumaInvert: { value: controls.value.seedLumaMaskInvert ? 1.0 : 0.0 },
      lumaBlackPoint: { value: controls.value.seedLumaMask ? controls.value.seedLumaBlackPoint : 0.0 },
      lumaWhitePoint: { value: controls.value.seedLumaMask ? controls.value.seedLumaWhitePoint : 1.0 },
      useAlphaMap: { value: 0.0 }, // images don't use the dither alpha mask
      useTextureAlpha: { value: 1.0 }, // images have meaningful alpha (PNG transparency etc.)
      useLumaMask: { value: controls.value.seedLumaMask ? 1.0 : 0.0 },
      uHueShift: { value: 0.0 },
      uColorize: { value: controls.value.seedImageColorAlpha },
      uHue: { value: controls.value.seedImageColorHue },
      uSat: { value: controls.value.seedImageColorSat },
      uLit: { value: controls.value.seedImageColorLit },
    },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendEquation: THREE.AddEquation,
  })

const createSeedMesh = (
  texture: THREE.Texture,
  imgW: number,
  imgH: number,
) => {
  const imgAspect = imgW / imgH
  const geoW = imgAspect >= 1 ? 1024 : 1024 * imgAspect
  const geoH = imgAspect >= 1 ? 1024 / imgAspect : 1024

  const geo = new THREE.PlaneGeometry(geoW, geoH)
  const mat = createSeedImageMaterial(texture)
  const mesh = new THREE.Mesh(geo, mat)
  mesh.visible = controls.value.seedImageVisible
  mesh.position.z = 0.4 // Between wave (0.25) and videoMesh (0.5)
  // When on top: render after feedback planes (which use renderOrder ~500); use 1000 to always win
  mesh.renderOrder = controls.value.videoOnTop ? 1000 + controls.value.seedImageLayer : controls.value.seedImageLayer
  // Apply scale from videoScale slider
  const userScale = controls.value.videoScale / 100
  mesh.scale.set(userScale, userScale, 1)
  seedImageMesh.value = mesh
  // On top: feedbackScene with renderOrder=1000 so it renders above feedback planes but stays
  // in the feedback loop (savetexpass at [2] captures feedbackScene output).
  const targetScene = controls.value.videoOnTop ? feedbackScene.value! : seedScene.value!
  targetScene?.add(mesh)
}

// ── Local file loading ────────────────────────────────────────────────────────

const cleanupLocalVideo = () => {
  if (localVideoAudioCtx.value) {
    try { localVideoAudioCtx.value.close() } catch { /* ignore */ }
    localVideoAudioCtx.value = null
    localAnalyser.value = null
    localVideoAudioStream.value = null
  }
  if (localVideoEl.value) {
    localVideoEl.value.pause()
    localVideoEl.value.src = ''
    localVideoEl.value.parentNode?.removeChild(localVideoEl.value)
    localVideoEl.value = null
  }
  if (localBlobUrl) { URL.revokeObjectURL(localBlobUrl); localBlobUrl = null }
}

const setupLocalVideoAudio = (vid: HTMLVideoElement, ctx: AudioContext) => {
  try {
    localVideoAudioCtx.value = ctx
    const source = ctx.createMediaElementSource(vid)
    const node = ctx.createAnalyser()
    node.fftSize = controls.value.fftSize
    node.smoothingTimeConstant = 0.3
    const streamDest = ctx.createMediaStreamDestination()
    source.connect(node)
    node.connect(ctx.destination)  // speakers (AudioContext takes over from muted element)
    node.connect(streamDest)       // MediaStream track for canvas recorder
    localAnalyser.value = node
    localVideoAudioStream.value = streamDest.stream
    console.log('[localFile] audio analyser connected')
  } catch (err) {
    console.warn('[localFile] audio setup failed (video may have no audio):', err)
    localAnalyser.value = null
    localVideoAudioStream.value = null
  }
}

const loadLocalFile = async (file: File) => {
  cleanupLocalVideo()

  if (!file.type.startsWith('video/')) {
    // Images: use FileReader.readAsDataURL instead of URL.createObjectURL.
    // Safari on file:// origin returns file:/// from createObjectURL, which fetch() then
    // refuses as cross-origin. Data URLs are inline and bypass that restriction entirely.
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as string)
      reader.onerror = reject
      reader.readAsDataURL(file)
    })
    await loadSeedImage(dataUrl)
    return
  }

  // Create AudioContext NOW — synchronously, while the user gesture is still live.
  // After the first await below, Safari's gesture token expires and new AudioContext()
  // may throw NotAllowedError.
  /* eslint-disable @typescript-eslint/no-explicit-any */
  let audioCtx: AudioContext | null = null
  try {
    audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)() as AudioContext
  } catch { /* device has no audio */ }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  const blobUrl = URL.createObjectURL(file)
  localBlobUrl = blobUrl  // tracked for revocation on cleanup

  const isWebm = file.type === 'video/webm'
  const vid = document.createElement('video')
  vid.src = blobUrl
  vid.muted = true    // muted = autoplay allowed without gesture in Safari
  vid.loop = true
  vid.playsInline = true
  vid.style.display = 'none'
  document.body.appendChild(vid)
  localVideoEl.value = vid

  await new Promise<void>((resolve, reject) => {
    vid.addEventListener('loadeddata', () => resolve(), { once: true })
    vid.addEventListener('error', (e) => reject(e), { once: true })
  })
  await vid.play()

  // Hand audio off to the AudioContext now that the element is playing.
  // createMediaElementSource takes over audio routing from the element,
  // so muted=true becomes irrelevant — audio flows through ctx.destination instead.
  if (audioCtx) setupLocalVideoAudio(vid, audioCtx)
  else { localAnalyser.value = null; localVideoAudioStream.value = null }

  const tex = new THREE.VideoTexture(vid)
  tex.colorSpace = THREE.SRGBColorSpace

  // Dispose existing seed image mesh before replacing with local video mesh
  if (seedImageMesh.value) {
    seedImageMesh.value.removeFromParent()
    ;(seedImageMesh.value.geometry as THREE.BufferGeometry).dispose()
    ;(seedImageMesh.value.material as THREE.Material).dispose()
    seedImageMesh.value = null
  }

  createSeedMesh(tex, vid.videoWidth || 1280, vid.videoHeight || 720)

  // TypeScript infers seedImageMesh.value as never inside this async fn after awaits;
  // cast the ref itself to any to recover the real type.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mat: THREE.ShaderMaterial | undefined = (seedImageMesh as any).value?.material
  if (mat) {
    // createSeedImageMaterial defaults useTextureAlpha=1 (PNG path: texColor.a wins over luma mask).
    // MP4 frames are opaque (texColor.a=1), so leaving it at 1 would make the luma mask a no-op.
    // Use the video path (useTextureAlpha=0) so lumaAlpha drives transparency for opaque video.
    // WebM VP9 alpha has a real alpha channel in texColor.a, so it stays on the texture-alpha path.
    mat.uniforms.useTextureAlpha.value = isWebm ? 1.0 : 0.0
    if (isWebm) mat.transparent = true
  }

  controls.value.seedImageVisible = true
  controls.value.seedImagePreset = '' // deselect any preset in the GUI
}

const finalizeSeedFade = () => {
  if (!seedFadeState) return
  const { outgoingMesh, outgoingTexture, incomingMesh, targetOpacity } = seedFadeState
  if (outgoingMesh) {
    outgoingMesh.removeFromParent()
    ;(outgoingMesh.geometry as THREE.BufferGeometry).dispose()
    ;(outgoingMesh.material as THREE.Material).dispose()
    outgoingTexture?.dispose()
  }
  if (incomingMesh) {
    ;(incomingMesh.material as THREE.ShaderMaterial).uniforms.opacity.value = targetOpacity
  }
  seedFadeState = null
}

const startSeedFade = (
  outgoing: THREE.Mesh | null,
  outTex: THREE.Texture | null,
  incoming: THREE.Mesh | null,
) => {
  const targetOpacity = controls.value.seedImageVisible ? controls.value.seedopacity : 0
  if (incoming) {
    ;(incoming.material as THREE.ShaderMaterial).uniforms.opacity.value = 0
    incoming.visible = controls.value.seedImageVisible
  }
  seedFadeState = {
    outgoingMesh: outgoing,
    outgoingTexture: outTex,
    outgoingStartOpacity: outgoing
      ? ((outgoing.material as THREE.ShaderMaterial).uniforms.opacity?.value ?? 0)
      : 0,
    incomingMesh: incoming,
    targetOpacity,
    startTime: performance.now(),
    duration: currentSeedFadeDuration,
  }
}

const loadSeedImage = async (url: string) => {
  const _tlsi0 = performance.now()
  console.log(`[perf] loadSeedImage called url="${url.slice(-40)}" hasPendingMesh=${!!pendingSeedMesh} hasPendingGif=${!!pendingGifData} pendingUrl="${pendingSeedMesh?.url?.slice(-40) ?? pendingGifData?.url?.slice(-40) ?? 'none'}"`)

  // Same URL already loaded and mesh is present — nothing to do
  if (url && url === currentSeedImageUrl && seedImageMesh.value) {
    console.log(`[perf] loadSeedImage SAME URL skip (${(performance.now()-_tlsi0).toFixed(1)}ms)`)
    return
  }

  // Increment token so any in-flight async callbacks know they are stale
  const token = ++seedLoadToken

  // Cancel any running GIF animation loop
  if (seedGifAnimationId !== null) {
    cancelAnimationFrame(seedGifAnimationId)
    seedGifAnimationId = null
  }
  seedGifCanvas = null
  seedGifIsAnimated = false
  setSeedImageAnimated(false)

  // Finalize any running crossfade immediately
  if (seedFadeState) finalizeSeedFade()
  // Clean up outgoing mesh from a superseded async load that never got to start a fade
  if (pendingOutgoingMesh) {
    pendingOutgoingMesh.removeFromParent()
    ;(pendingOutgoingMesh.geometry as THREE.BufferGeometry).dispose()
    ;(pendingOutgoingMesh.material as THREE.Material).dispose()
    pendingOutgoingTexture?.dispose()
    pendingOutgoingMesh = null
    pendingOutgoingTexture = null
  }
  // Hand old mesh off for fade-out — keep it in scene; dispose when fade completes
  pendingOutgoingMesh = seedImageMesh.value
  pendingOutgoingTexture = seedImageTexture.value
  seedImageMesh.value = null
  seedImageTexture.value = null

  if (!url) {
    currentSeedImageUrl = ''
    const outMesh = pendingOutgoingMesh; const outTex = pendingOutgoingTexture
    pendingOutgoingMesh = null; pendingOutgoingTexture = null
    if (outMesh) startSeedFade(outMesh, outTex, null)
    return
  }

  // Use pre-built mesh if available — texture uploaded, shader compiled, mesh already in scene
  if (pendingSeedMesh?.url === url) {
    const { mesh, texture } = pendingSeedMesh
    pendingSeedMesh = null
    // Ensure mesh is in the correct scene (videoOnTop may have changed since preload)
    const correctScene = controls.value.videoOnTop ? feedbackScene.value : seedScene.value
    if (correctScene && !correctScene.children.includes(mesh)) {
      seedScene.value?.remove(mesh)
      feedbackScene.value?.remove(mesh)
      correctScene.add(mesh)
      mesh.renderOrder = controls.value.videoOnTop
        ? 1000 + controls.value.seedImageLayer
        : controls.value.seedImageLayer
    }
    seedImageTexture.value = texture
    seedImageMesh.value = mesh
    currentSeedImageUrl = url
    console.log(`[perf] loadSeedImage FAST PATH took ${(performance.now()-_tlsi0).toFixed(1)}ms`)
    const _outM = pendingOutgoingMesh; const _outT = pendingOutgoingTexture
    pendingOutgoingMesh = null; pendingOutgoingTexture = null
    startSeedFade(_outM, _outT, mesh)
    return
  }
  console.log(`[perf] loadSeedImage SLOW PATH (no pending mesh match)`)

  const isGif = /\.gif(\?|$)/i.test(url) || url.startsWith('data:image/gif')

  if (isGif) {
    // drawImage and gl.texImage2D both only capture frame 0 of animated GIFs — browser limitation.
    // Use gifuct-js to decode frames manually and drive a canvas texture on a rAF timer.
    try {
      if (pendingGifData?.url === url) {
        // Full fast path: frames pre-decoded, canvas+texture+mesh pre-built, shader pre-compiled
        const { frames, width: w, height: h, canvas, texture, mesh, drawFrame } = pendingGifData
        pendingGifData = null
        console.log(`[perf] loadSeedImage GIF FAST PATH (${frames.length} frames, mesh pre-built)`)

        // Ensure mesh is in the correct scene (videoOnTop may have changed since preload)
        const correctScene = controls.value.videoOnTop ? feedbackScene.value : seedScene.value
        if (correctScene && !correctScene.children.includes(mesh)) {
          seedScene.value?.remove(mesh)
          feedbackScene.value?.remove(mesh)
          correctScene.add(mesh)
          mesh.renderOrder = controls.value.videoOnTop
            ? 1000 + controls.value.seedImageLayer
            : controls.value.seedImageLayer
        }
        seedImageTexture.value = texture
        seedImageMesh.value = mesh
        seedGifCanvas = canvas

        drawFrame(0) // refresh frame 0 (canvas might be stale if preloaded long ago)

        if (frames.length > 1) {
          seedGifIsAnimated = true
          setSeedImageAnimated(true)
          let frameIndex = 0
          let lastTime = 0
          const tick = (timestamp: number) => {
            if (!seedGifIsAnimated) return
            const gifFps = controls.value.seedImageGifFps
            if (gifFps === 0) { seedGifAnimationId = requestAnimationFrame(tick); return }
            const delay = 1000 / Math.abs(gifFps)
            if (timestamp - lastTime >= delay) {
              drawFrame(frameIndex)
              lastTime = timestamp
              const dir = gifFps < 0 ? -1 : 1
              frameIndex = (frameIndex + dir + frames.length) % frames.length
            }
            seedGifAnimationId = requestAnimationFrame(tick)
          }
          seedGifAnimationId = requestAnimationFrame(tick)
        }
        currentSeedImageUrl = url
        console.log(`[perf] loadSeedImage GIF FAST PATH took ${(performance.now()-_tlsi0).toFixed(1)}ms`)
        const _outM = pendingOutgoingMesh; const _outT = pendingOutgoingTexture
        pendingOutgoingMesh = null; pendingOutgoingTexture = null
        startSeedFade(_outM, _outT, mesh)
        return
      }

      // Slow path: no preloaded data, fetch and decode from scratch
      const { parseGIF, decompressFrames } = await import('gifuct-js')
      const buffer = await fetch(url).then(r => r.arrayBuffer())
      if (token !== seedLoadToken) return // superseded by a newer load
      const gif = parseGIF(buffer)
      const _tdf0 = performance.now()
      const frames = decompressFrames(gif, true) // true = build RGBA patch per frame
      console.log(`[perf] loadSeedImage decompressFrames (slow path): ${(performance.now()-_tdf0).toFixed(1)}ms  frames=${frames.length}`)
      const w = gif.lsd.width
      const h = gif.lsd.height

      if (token !== seedLoadToken) return // superseded by a newer load
      if (!frames.length) return
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')!

      // Patch canvas reused each frame to convert Uint8ClampedArray → ImageData
      const patchCanvas = document.createElement('canvas')
      const patchCtx = patchCanvas.getContext('2d')!

      const texture = new THREE.CanvasTexture(canvas)
      texture.minFilter = THREE.LinearFilter
      texture.magFilter = THREE.LinearFilter
      seedImageTexture.value = texture
      seedGifCanvas = canvas
      createSeedMesh(texture, w, h)
      const _outM = pendingOutgoingMesh; const _outT = pendingOutgoingTexture
      pendingOutgoingMesh = null; pendingOutgoingTexture = null
      startSeedFade(_outM, _outT, seedImageMesh.value)

      // Draw frame 0 immediately so the canvas has content even when fps=0 (paused)
      const drawFrame = (index: number) => {
        const f = frames[index]
        if (f.disposalType === 2) ctx.clearRect(0, 0, w, h)
        const { width: pw, height: ph, left, top } = f.dims
        patchCanvas.width = pw; patchCanvas.height = ph
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        patchCtx.putImageData(new ImageData(f.patch as any, pw, ph), 0, 0)
        ctx.drawImage(patchCanvas, left, top)
        texture.needsUpdate = true
      }
      drawFrame(0)

      if (frames.length > 1) {
        seedGifIsAnimated = true
        setSeedImageAnimated(true)
        let frameIndex = 0
        let lastTime = 0

        const tick = (timestamp: number) => {
          if (!seedGifIsAnimated) return
          const gifFps = controls.value.seedImageGifFps
          if (gifFps === 0) {
            // 0 = paused; keep loop alive so playback resumes when fps changes
            seedGifAnimationId = requestAnimationFrame(tick)
            return
          }
          const delay = 1000 / Math.abs(gifFps)
          if (timestamp - lastTime >= delay) {
            drawFrame(frameIndex)
            lastTime = timestamp
            const dir = gifFps < 0 ? -1 : 1
            frameIndex = (frameIndex + dir + frames.length) % frames.length
          }
          seedGifAnimationId = requestAnimationFrame(tick)
        }
        seedGifAnimationId = requestAnimationFrame(tick)
      } else {
        // Static GIF — draw single frame once
        // Single-frame GIF — frame 0 already drawn above
      }
      currentSeedImageUrl = url
      console.log('✅ Seed GIF loaded:', url, `${w}x${h}, ${frames.length} frames`)
    } catch (err) {
      console.error('❌ Failed to load seed GIF:', url, err)
    }
    return
  }

  // Non-GIF: use TextureLoader with crossOrigin to avoid tainting the WebGL canvas
  const loader = new THREE.TextureLoader()
  loader.crossOrigin = 'anonymous'
  loader.load(
    url,
    (texture) => {
      if (token !== seedLoadToken) { texture.dispose(); return } // superseded by a newer load
      texture.minFilter = THREE.LinearFilter
      texture.magFilter = THREE.LinearFilter
      // Pre-upload to GPU now so first render doesn't stall
      renderer.value?.initTexture(texture)
      seedImageTexture.value = texture
      createSeedMesh(texture, texture.image.width, texture.image.height)
      currentSeedImageUrl = url
      const _outM = pendingOutgoingMesh; const _outT = pendingOutgoingTexture
      pendingOutgoingMesh = null; pendingOutgoingTexture = null
      startSeedFade(_outM, _outT, seedImageMesh.value)
      console.log('✅ Seed image loaded:', url, `${texture.image.width}x${texture.image.height}`)
    },
    undefined,
    (err) => console.error('❌ Failed to load seed image:', url, err),
  )
}

// Preload the seed image a snapshot will need, upload to GPU, and stash for loadSeedImage.
// Call this before starting a transition so the first render frame doesn't stall on GPU upload.
// Preload resources a snapshot needs before the transition starts:
//  - Seed image: fetch texture, upload to GPU, build mesh, compile shader → stored as pendingSeedMesh
//  - Particles: ensure mesh exists in scene so shader is compiled
// Called on touchstart so work completes before touchend fires the transition.
// Never blocks the transition — resolves immediately on error or cache hit.
const preloadSnapshot = (snapshot: { guiControls?: Record<string, unknown> }): Promise<void> => {
  const gc = snapshot.guiControls
  if (!gc || !renderer.value) return Promise.resolve()

  // --- Particles: ensure mesh is in scene so shader is always compiled ---
  if (gc.particlesVisible && !particleMeshRef.value) {
    createParticleMesh() // adds to scene invisible; shader compiled on next renderer.compile
  }

  // --- Seed image: determine target URL ---
  const preset = gc.seedImagePreset as string | undefined
  let targetUrl: string | null = null
  if (preset && preset !== 'webcam') {
    targetUrl = `${import.meta.env.BASE_URL}assets/images/seedimages/${preset}`
  } else if (!preset && gc.seedImageUrl) {
    targetUrl = gc.seedImageUrl as string
  }

  // Pre-compile shaders for any newly added objects (particle mesh etc.)
  // renderer.compile internally uses traverseVisible — it silently skips hidden objects.
  // We temporarily reveal all hidden scene objects so their programs get compiled now,
  // then immediately restore them. No frame is rendered, so there's no visual artifact.
  const compileScenes = () => {
    if (!renderer.value || !camera.value) return
    const _tc0 = performance.now()
    const hidden: THREE.Object3D[] = []
    const revealAll = (scene: THREE.Scene | null) => {
      scene?.traverse(obj => {
        if (obj !== scene && !obj.visible) { hidden.push(obj); obj.visible = true }
      })
    }
    revealAll(seedScene.value)
    revealAll(feedbackScene.value)
    const _tc1 = performance.now()

    // CPU-side: compile GLSL shader programs into WebGL program objects
    if (seedScene.value) renderer.value.compile(seedScene.value, camera.value)
    const _tc2 = performance.now()
    if (feedbackScene.value) renderer.value.compile(feedbackScene.value, camera.value)
    const _tc3 = performance.now()

    // GPU-side warm-up: renderer.compile() only completes CPU-side setup.
    // Apple Metal (iOS/macOS WebGL → Metal) defers actual hardware pipeline
    // compilation until the first real draw call. Rendering to a 1×1 target
    // fires the draw calls now, letting GPU compilation run in parallel with
    // the remaining preload time so it finishes before the transition starts.
    // Reuse a single target to avoid dispose() causing a GPU sync each time.
    if (!warmupRenderTarget) warmupRenderTarget = new THREE.WebGLRenderTarget(1, 1)
    const prevAutoClear = renderer.value.autoClear
    renderer.value.autoClear = false
    renderer.value.setRenderTarget(warmupRenderTarget)
    if (seedScene.value) renderer.value.render(seedScene.value, camera.value)
    if (feedbackScene.value) renderer.value.render(feedbackScene.value, camera.value)
    renderer.value.setRenderTarget(null)
    renderer.value.autoClear = prevAutoClear
    const _tc4 = performance.now()

    for (const obj of hidden) obj.visible = false
    console.log(`[perf] compileScenes: total=${(_tc4-_tc0).toFixed(1)}ms  compile=${(_tc3-_tc1).toFixed(1)}ms  warmupRender=${(_tc4-_tc3).toFixed(1)}ms  hiddenCount=${hidden.length}`)
  }

  if (!targetUrl) {
    compileScenes()
    return Promise.resolve()
  }

  // Already stashed and ready
  if (pendingSeedMesh?.url === targetUrl) {
    compileScenes()
    return Promise.resolve()
  }

  // Already the current image — no load needed
  const curPreset = controls.value.seedImagePreset
  const currentUrl = curPreset && curPreset !== 'webcam'
    ? `${import.meta.env.BASE_URL}assets/images/seedimages/${curPreset}`
    : (!curPreset ? controls.value.seedImageUrl : null)
  if (targetUrl === currentUrl) {
    compileScenes()
    return Promise.resolve()
  }

  // GIFs: pre-fetch, decode frames, build canvas+mesh, and compile shader
  if (/\.gif(\?|$)/i.test(targetUrl)) {
    const gifUrl = targetUrl
    return (async () => {
      try {
        if (pendingGifData?.url === gifUrl) {
          compileScenes()
          return
        }
        // Dispose stale pending GIF mesh
        if (pendingGifData?.mesh) {
          seedScene.value?.remove(pendingGifData.mesh)
          feedbackScene.value?.remove(pendingGifData.mesh)
          ;(pendingGifData.mesh.geometry as THREE.BufferGeometry).dispose()
          ;(pendingGifData.mesh.material as THREE.Material).dispose()
          pendingGifData.texture.dispose()
        }
        pendingGifData = null

        const { parseGIF, decompressFrames } = await import('gifuct-js')
        const buffer = await fetch(gifUrl).then(r => r.arrayBuffer())
        const gif = parseGIF(buffer)
        const _tdf0 = performance.now()
        const frames = decompressFrames(gif, true)
        console.log(`[perf] preload decompressFrames: ${(performance.now()-_tdf0).toFixed(1)}ms  frames=${frames.length}`)
        if (!frames.length || !renderer.value || !camera.value) return

        const w = gif.lsd.width
        const h = gif.lsd.height

        // Build canvas, draw frame 0
        const canvas = document.createElement('canvas')
        canvas.width = w; canvas.height = h
        const ctx = canvas.getContext('2d')!
        const patchCanvas = document.createElement('canvas')
        const patchCtx = patchCanvas.getContext('2d')!

        const drawFrame = (index: number) => {
          const f = frames[index]
          if (f.disposalType === 2) ctx.clearRect(0, 0, w, h)
          const { width: pw, height: ph, left, top } = f.dims
          patchCanvas.width = pw; patchCanvas.height = ph
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          patchCtx.putImageData(new ImageData(f.patch as any, pw, ph), 0, 0)
          ctx.drawImage(patchCanvas, left, top)
          texture.needsUpdate = true
        }

        const texture = new THREE.CanvasTexture(canvas)
        texture.minFilter = THREE.LinearFilter
        texture.magFilter = THREE.LinearFilter
        drawFrame(0)
        renderer.value.initTexture(texture)

        // Build mesh (same logic as non-GIF preload)
        const imgAspect = w / h
        const geoW = imgAspect >= 1 ? 1024 : 1024 * imgAspect
        const geoH = imgAspect >= 1 ? 1024 / imgAspect : 1024
        const geo = new THREE.PlaneGeometry(geoW, geoH)
        const mat = createSeedImageMaterial(texture)
        const mesh = new THREE.Mesh(geo, mat)
        mesh.visible = true // visible so compileScenes includes it
        mesh.position.z = 0.4
        const snapshotVideoOnTop = gc.videoOnTop !== undefined ? !!gc.videoOnTop : controls.value.videoOnTop
        const targetScene = snapshotVideoOnTop ? feedbackScene.value : seedScene.value
        mesh.renderOrder = snapshotVideoOnTop
          ? 1000 + (gc.seedImageLayer as number ?? controls.value.seedImageLayer)
          : (gc.seedImageLayer as number ?? controls.value.seedImageLayer)
        const userScale = controls.value.videoScale / 100
        mesh.scale.set(userScale, userScale, 1)
        targetScene?.add(mesh)

        compileScenes()
        mesh.visible = false // always hide after preload compile — loadSeedImage shows it when snapshot loads

        pendingGifData = { url: gifUrl, frames, width: w, height: h, canvas, texture, mesh, drawFrame }
      } catch (err) {
        console.error('Preload GIF failed:', err)
      }
    })()
  }

  // Dispose any stale pending mesh before loading a new one
  if (pendingSeedMesh) {
    const s = pendingSeedMesh.mesh
    seedScene.value?.remove(s)
    feedbackScene.value?.remove(s)
    ;(s.geometry as THREE.BufferGeometry).dispose()
    ;(s.material as THREE.Material).dispose()
    pendingSeedMesh.texture.dispose()
    pendingSeedMesh = null
  }

  return new Promise<void>((resolve) => {
    const url = targetUrl!
    const loader = new THREE.TextureLoader()
    loader.crossOrigin = 'anonymous'
    loader.load(
      url,
      (texture) => {
        if (!renderer.value) { resolve(); return }
        texture.minFilter = THREE.LinearFilter
        texture.magFilter = THREE.LinearFilter
        renderer.value.initTexture(texture) // pre-upload texture to GPU

        // Build the seed mesh now so its shader is compiled before the transition starts.
        // Use the snapshot's videoOnTop value if available, else current state.
        const snapshotVideoOnTop = gc.videoOnTop !== undefined
          ? !!gc.videoOnTop
          : controls.value.videoOnTop
        const targetScene = snapshotVideoOnTop ? feedbackScene.value : seedScene.value
        if (targetScene && camera.value) {
          const imgW = texture.image.width
          const imgH = texture.image.height
          const imgAspect = imgW / imgH
          const geoW = imgAspect >= 1 ? 1024 : 1024 * imgAspect
          const geoH = imgAspect >= 1 ? 1024 / imgAspect : 1024
          const geo = new THREE.PlaneGeometry(geoW, geoH)
          const mat = createSeedImageMaterial(texture)
          const mesh = new THREE.Mesh(geo, mat)
          mesh.visible = true // keep visible so renderer.compile includes it; hidden after compile
          mesh.position.z = 0.4
          mesh.renderOrder = snapshotVideoOnTop
            ? 1000 + (gc.seedImageLayer as number ?? controls.value.seedImageLayer)
            : (gc.seedImageLayer as number ?? controls.value.seedImageLayer)
          const userScale = controls.value.videoScale / 100
          mesh.scale.set(userScale, userScale, 1)
          targetScene.add(mesh)
          compileScenes() // compiles seed shader + any other pending programs (mesh is visible=true here)
          mesh.visible = false // always hide after preload compile — loadSeedImage shows it when snapshot loads
          pendingSeedMesh = { url, mesh, texture }
        } else {
          resolve()
          return
        }
        resolve()
      },
      undefined,
      () => { compileScenes(); resolve() }, // don't block transition on load error
    )
  })
}

const createOrUpdateVideoTexture = () => {
  console.log('🎥 createOrUpdateVideoTexture called:', {
    hasVideo: !!videoEl.value,
    hasSeedScene: !!seedScene.value,
    hasSeedMesh: !!videoMesh.value,
    videoReadyState: videoEl.value?.readyState,
    currentTextureExists: !!videoTexture.value,
  })

  if (!videoEl.value || !seedScene.value) {
    console.warn('❌ createOrUpdateVideoTexture: Missing dependencies', {
      hasVideo: !!videoEl.value,
      hasSeedScene: !!seedScene.value,
    })
    return
  }

  if (videoEl.value.readyState < videoEl.value.HAVE_CURRENT_DATA) {
    console.warn(
      '❌ createOrUpdateVideoTexture: Video not ready yet, readyState:',
      videoEl.value.readyState,
    )
    return
  }

  console.log('✅ Creating video texture with ready video:', {
    readyState: videoEl.value.readyState,
    videoWidth: videoEl.value.videoWidth,
    videoHeight: videoEl.value.videoHeight,
  })

  // Create video texture now that video has data
  videoTexture.value = new THREE.VideoTexture(videoEl.value)
  videoTexture.value.needsUpdate = true // Set once like Ember version
  videoTexture.value.minFilter = THREE.LinearFilter
  videoTexture.value.magFilter = THREE.LinearFilter
  videoTexture.value.format = THREE.RGBFormat

  // Create videoMesh if it doesn't exist
  if (!videoMesh.value) {
    console.log('✅ Creating videoMesh with video texture')
    // Geometry sized to "cover" the 1024x1024 canvas (no letterboxing)
    // Handles both portrait and landscape video orientations
    const canvasBaseSize = 1024
    const videoWidth = videoEl.value.videoWidth || 1280 // Fallback to landscape
    const videoHeight = videoEl.value.videoHeight || 720
    const videoAspect = videoWidth / videoHeight
    const canvasAspect = 1 // Square canvas

    // Calculate geometry size to cover the canvas
    let geoWidth: number
    let geoHeight: number
    if (videoAspect > canvasAspect) {
      // Landscape video: fit height, extend width
      geoHeight = canvasBaseSize
      geoWidth = canvasBaseSize * videoAspect
    } else {
      // Portrait video: fit width, extend height
      geoWidth = canvasBaseSize
      geoHeight = canvasBaseSize / videoAspect
    }

    const seedGeometry = new THREE.PlaneGeometry(
      geoWidth,
      geoHeight,
      1,
      1,
    )
    const seedMaterial = new THREE.ShaderMaterial({
      vertexShader: videoSeedVertexShader,
      fragmentShader: videoSeedFragmentShader,
      uniforms: {
        map: { value: videoTexture.value },
        alphaMap: { value: maskTexture.value || whiteTex },
        opacity: { value: controls.value.seedopacity },
        brightness: { value: controls.value.seedBrightness },
        contrast: { value: controls.value.seedContrast },
        lumaGamma: { value: controls.value.seedLumaMask ? controls.value.seedLumaGamma : 1000.0 },
        lumaInvert: { value: controls.value.seedLumaMaskInvert ? 1.0 : 0.0 },
        lumaBlackPoint: { value: controls.value.seedLumaMask ? controls.value.seedLumaBlackPoint : 0.0 },
        lumaWhitePoint: { value: controls.value.seedLumaMask ? controls.value.seedLumaWhitePoint : 1.0 },
        useAlphaMap: { value: maskTexture.value && controls.value.seedMask ? 1.0 : 0.0 },
        useTextureAlpha: { value: 0.0 }, // video has no meaningful alpha channel
        useLumaMask: { value: controls.value.seedLumaMask ? 1.0 : 0.0 },
        uHueShift: { value: 0.0 },
        uColorize: { value: controls.value.seedImageColorAlpha },
        uHue: { value: controls.value.seedImageColorHue },
        uSat: { value: controls.value.seedImageColorSat },
      },
      transparent: true,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendEquation: THREE.AddEquation,
    })
    videoMesh.value = new THREE.Mesh(seedGeometry, seedMaterial)
    videoMesh.value.position.z = 0.5 // Closer to camera than wave (wave is at 0.25)
    videoMesh.value.renderOrder = controls.value.videoOnTop ? 1000 : 0

    // Apply initial scale from videoScale slider (default 100% = 1.0)
    const userScale = controls.value.videoScale / 100
    videoMesh.value.scale.set(userScale, userScale, 1)

    const targetScene = controls.value.videoOnTop ? feedbackScene.value! : seedScene.value
    targetScene.add(videoMesh.value)

    // Apply mask texture if it's already loaded
    if (maskTexture.value) {
      seedMaterial.uniforms.alphaMap.value = maskTexture.value
      seedMaterial.uniforms.useAlphaMap.value = controls.value.seedMask ? 1.0 : 0.0
    }

    console.log('✅ SeedMesh created with video texture:', {
      opacity: seedMaterial.uniforms.opacity.value,
      blending: seedMaterial.blending,
      hasTexture: !!seedMaterial.uniforms.map.value,
      position: videoMesh.value.position,
    })
  } else {
    // Update existing mesh material with the video texture
    const material = videoMesh.value.material as THREE.ShaderMaterial
    material.uniforms.map.value = videoTexture.value

    console.log('✅ Video texture assigned to existing videoMesh:', {
      textureImage: videoTexture.value.image,
      materialHasMap: !!material.uniforms.map.value,
    })
  }

  // Always sync visibility after create/update
  videoMesh.value!.visible =
    controls.value.seedImageVisible &&
    controls.value.cameraEnabled &&
    controls.value.seedImagePreset === 'webcam'
  console.log('🎥 videoMesh visibility set to:', videoMesh.value!.visible, {
    seedImageVisible: controls.value.seedImageVisible,
    cameraEnabled: controls.value.cameraEnabled,
    seedImagePreset: controls.value.seedImagePreset,
  })
}

const createParticleTexture = (): THREE.Texture => {
  const size = 64
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')!
  const c = size / 2
  const gradient = ctx.createRadialGradient(c, c, 0, c, c, c)
  gradient.addColorStop(0, 'rgba(255,255,255,1)')
  gradient.addColorStop(0.5, 'rgba(255,255,255,0.5)')
  gradient.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, size, size)
  return new THREE.CanvasTexture(canvas)
}

const createParticleMesh = () => {
  if (particleMeshRef.value || !seedScene.value) return
  const _tcpm0 = performance.now()
  particleGeo = new THREE.BufferGeometry()
  particlePositionArray = new Float32Array(PARTICLE_POOL_MAX * 3).fill(1e10)
  particleColorArray = new Float32Array(PARTICLE_POOL_MAX * 3)
  particleSizeArray = new Float32Array(PARTICLE_POOL_MAX).fill(controls.value.particleSize)
  particleGeo.setAttribute('position', new THREE.BufferAttribute(particlePositionArray, 3))
  particleGeo.setAttribute('color', new THREE.BufferAttribute(particleColorArray, 3))
  particleGeo.setAttribute('aSize', new THREE.BufferAttribute(particleSizeArray, 1))
  particleGeo.setDrawRange(0, PARTICLE_POOL_MAX)
  particleTex = createParticleTexture()
  particleMat = new THREE.ShaderMaterial({
    uniforms: { map: { value: particleTex }, uAlpha: { value: controls.value.particleColorAlpha } },
    vertexShader: `
      attribute vec3 color;
      attribute float aSize;
      varying vec3 vColor;
      void main() {
        vColor = color;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = aSize;
      }
    `,
    fragmentShader: `
      uniform sampler2D map;
      uniform float uAlpha;
      varying vec3 vColor;
      void main() {
        vec4 tex = texture2D(map, gl_PointCoord);
        gl_FragColor = vec4(vColor * uAlpha, tex.a * uAlpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  })
  const mesh = new THREE.Points(particleGeo, particleMat)
  mesh.frustumCulled = false
  mesh.renderOrder = controls.value.particlesOnTop ? 1000 + controls.value.particleLayer : controls.value.particleLayer
  mesh.position.set(0, 0, controls.value.waveZ)
  particleMeshRef.value = mesh
  // Reset pool
  particleWriteIdx = 0
  for (const p of particlePool) p.birth = -999
  // Always add to scene — keeping it in the scene means the shader stays compiled.
  // Visibility controls whether it draws; add/remove causes shader recompilation on re-add.
  mesh.visible = controls.value.particlesVisible
  const targetScene = controls.value.particlesOnTop ? feedbackScene.value : seedScene.value
  targetScene?.add(mesh)
  console.log(`[perf] createParticleMesh: ${(performance.now()-_tcpm0).toFixed(1)}ms`)
}

const destroyParticleMesh = () => {
  if (!particleMeshRef.value) return
  seedScene.value?.remove(particleMeshRef.value)
  feedbackScene.value?.remove(particleMeshRef.value)
  particleGeo?.dispose()
  particleTex?.dispose()
  particleMat?.dispose()
  particleGeo = null
  particleMat = null
  particleTex = null
  particleMeshRef.value = null
}

// Simple 2D value noise for particle turbulence FBM
function noiseHash(x: number, y: number): number {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123
  return n - Math.floor(n)
}
function valueNoise2(x: number, y: number): number {
  const ix = Math.floor(x), iy = Math.floor(y)
  const fx = x - ix, fy = y - iy
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy)
  const a = noiseHash(ix, iy), b = noiseHash(ix + 1, iy)
  const c = noiseHash(ix, iy + 1), d = noiseHash(ix + 1, iy + 1)
  return a + (b - a) * ux + (c - a) * uy + (d - a + a - b - c + d) * ux * uy
}
function fbmNoise(x: number, y: number, octaves: number, lacunarity: number, gain: number): number {
  let v = 0, amp = 0.5, freq = 1
  for (let i = 0; i < octaves; i++) {
    v += amp * (valueNoise2(x * freq, y * freq) * 2 - 1)
    freq *= lacunarity
    amp *= gain
  }
  return v
}

const updateParticleSystem = (now: number) => {
  if (!particleGeo || !particleMat) return
  const count = Math.min(Math.max(1, controls.value.particleCount || 1), PARTICLE_POOL_MAX)
  // Sanitize write index — can become NaN/negative if particleCount was invalid in a prior frame
  if (!Number.isFinite(particleWriteIdx) || particleWriteIdx < 0 || particleWriteIdx >= PARTICLE_POOL_MAX) {
    particleWriteIdx = 0
  }
  const friction = controls.value.particleTurbFriction
  const turbFreq = controls.value.particleTurbFrequency * 0.01
  const turbAmp = controls.value.particleTurbAmplitude * 0.1
  const octaves = Math.max(1, Math.round(controls.value.particleTurbOctaves))
  const lacunarity = controls.value.particleTurbLacunarity
  const gain = controls.value.particleTurbGain
  const colorVariance = controls.value.particleColorVariance
  const sizeVariance = controls.value.particleSizeVariance
  const baseParticleSize = controls.value.particleSize

  // Sample audio level (bass band, bins 2–60) once per frame
  let currentAudioLevel = 0
  const _particleAnalyser = localAnalyser.value ?? props.analyser
  if (controls.value.particleAudioEnabled && _particleAnalyser) {
    const binCount = _particleAnalyser.frequencyBinCount
    if (!particleFreqByteArray || particleFreqByteArray.length !== binCount) {
      particleFreqByteArray = new Uint8Array(binCount)
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _particleAnalyser.getByteFrequencyData(particleFreqByteArray as any)
    const hiIdx = Math.min(60, binCount - 1)
    let sum = 0
    for (let b = 2; b <= hiIdx; b++) sum += particleFreqByteArray[b]
    currentAudioLevel = sum / ((hiIdx - 1) * 255)
  }
  const birthGain = controls.value.particleAudioBirthGain
  const birthDecay = controls.value.particleAudioBirthDecay
  const pulseGain = controls.value.particleAudioPulseGain

  // Spawn new particles at emitter position
  // When spiromotion is on, emitterX/Y has lerped toward the orbit (pointer following replaced)
  const shouldSpawn = particlePointerPresent || controls.value.particlesSpiromotion
  if (shouldSpawn) {
    const spawnRate = Math.round(controls.value.particleSpawnRate)
    const speed = controls.value.particleSpeed
    const lifetime = controls.value.particleLifetime
    for (let s = 0; s < spawnRate; s++) {
      const p = particlePool[particleWriteIdx % count]
      if (!p) { particleWriteIdx = 0; continue }
      p.x = particleEmitterX + (Math.random() - 0.5) * 4
      p.y = particleEmitterY + (Math.random() - 0.5) * 4
      const angle = Math.random() * Math.PI * 2
      const spd = speed * Math.random()
      p.vx = Math.cos(angle) * spd
      p.vy = Math.sin(angle) * spd
      p.birth = now
      p.lifetime = lifetime * (0.7 + Math.random() * 0.6)
      // Bake color at spawn time using particle color picker + drift + variance
      const variedHue = ((particleColorHue.value + waveHueShift.value + (Math.random() - 0.5) * colorVariance) % 1 + 1) % 1
      const [r, g, b] = hslToRgb(variedHue, particleColorSat.value, particleColorLit.value)
      p.r = r; p.g = g; p.b = b
      // Bake size variance and audio energy at spawn
      p.baseSize = baseParticleSize * Math.max(0.1, 1 + (Math.random() - 0.5) * 2 * sizeVariance)
      p.audioEnergy = currentAudioLevel
      particleWriteIdx = (particleWriteIdx + 1) % count
    }
  }

  // Update all particles and write to geometry
  for (let i = 0; i < count; i++) {
    const p = particlePool[i]
    if (!p) continue
    const i3 = i * 3
    const age = now - p.birth
    if (age < p.lifetime) {
      // FBM turbulence
      if (turbAmp > 0) {
        p.vx += fbmNoise(p.x * turbFreq, p.y * turbFreq + 0.3, octaves, lacunarity, gain) * turbAmp
        p.vy += fbmNoise(p.x * turbFreq + 1.7, p.y * turbFreq, octaves, lacunarity, gain) * turbAmp
      }
      p.vx *= friction
      p.vy *= friction
      p.x += p.vx
      p.y += p.vy
      // Position
      particlePositionArray[i3] = p.x
      particlePositionArray[i3 + 1] = p.y
      particlePositionArray[i3 + 2] = 0
      // Color with fade
      const fade = 1 - age / p.lifetime
      particleColorArray[i3] = p.r * fade
      particleColorArray[i3 + 1] = p.g * fade
      particleColorArray[i3 + 2] = p.b * fade
      // Size: base spread + birth energy tapering over decay time + global pulse
      const birthTaper = birthDecay > 0
        ? p.audioEnergy * birthGain * Math.max(0, 1 - age / birthDecay)
        : 0
      particleSizeArray[i] = p.baseSize * (1 + birthTaper + currentAudioLevel * pulseGain)
    } else {
      // Dead — move far away
      particlePositionArray[i3] = 1e10
      particlePositionArray[i3 + 1] = 1e10
      particlePositionArray[i3 + 2] = 0
      particleColorArray[i3] = 0
      particleColorArray[i3 + 1] = 0
      particleColorArray[i3 + 2] = 0
      particleSizeArray[i] = 0
    }
  }

  // Clear orphaned slots when count shrinks
  if (count < particleLastCount) {
    for (let i = count; i < particleLastCount; i++) {
      const i3 = i * 3
      particlePositionArray[i3] = 1e10
      particlePositionArray[i3 + 1] = 1e10
      particlePositionArray[i3 + 2] = 0
      particleColorArray[i3] = 0
      particleColorArray[i3 + 1] = 0
      particleColorArray[i3 + 2] = 0
      particleSizeArray[i] = 0
    }
  }
  particleLastCount = count

  particleGeo.attributes.position.needsUpdate = true
  particleGeo.attributes.color.needsUpdate = true
  particleGeo.attributes.aSize.needsUpdate = true
}

const setParticlePointer = (x: number, y: number) => {
  particlePointerX = x
  particlePointerY = y
  particlePointerPresent = true
}

const clearParticlePointer = () => {
  particlePointerPresent = false
}

const createWaveform = () => {
  if (!seedScene.value) {
    console.log('createWaveform: seedScene not ready')
    return
  }

  // Don't create if already exists
  if (waveLine.value) {
    console.log('createWaveform: Waveform already exists')
    return
  }

  // Create LineMaterial with proper resolution for thickness support
  const color = new THREE.Color()
  color.setHSL(((waveColorHue.value + waveHueShift.value) % 1 + 1) % 1, waveColorSat.value, waveColorLit.value)

  const material = new LineMaterial({
    color: color.getHex(),
    linewidth: controls.value.thickness,
    resolution: new THREE.Vector2(
      canvasSize.value.width,
      canvasSize.value.height,
    ),
    transparent: true,
    opacity: 1,
    depthWrite: false, // Don't write to depth buffer - prevents black occlusion
    depthTest: false, // Don't test depth - wave always visible
    blending: THREE.NormalBlending,
    dashed: false,
    worldUnits: false, // Use screen-space units for line width
    vertexColors: true, // Per-vertex colors for trail fade effect
  })
  waveMaterial.value = material

  const geometry = new LineGeometry()
  const waveData = makeWave()
  geometry.setPositions(waveData.positions)
  geometry.setColors(waveData.colors)
  waveGeometry.value = geometry

  const wave = new Line2(geometry, material)
  wave.position.x = controls.value.waveX
  wave.position.y = controls.value.waveY
  wave.position.z = controls.value.waveZ
  wave.renderOrder = controls.value.waveOnTop ? 1000 + controls.value.waveLayer : controls.value.waveLayer
  waveLine.value = wave
  // Only add to scene if waveVisible is true
  if (controls.value.waveVisible) {
    const targetScene = controls.value.waveOnTop ? feedbackScene.value : seedScene.value
    if (targetScene) {
      targetScene.add(wave)
    }
  }
  console.log('Waveform created successfully with Line2', {
    initialVertices: waveData.positions.length,
    position: { x: wave.position.x, y: wave.position.y, z: wave.position.z },
    inScene: seedTopScene.value?.children.includes(wave),
    materialColor: material.color.getHexString(),
    linewidth: material.linewidth,
  })
}

// Convert screen coordinates to world coordinates at Z=0 using camera unprojection
const screenToWorld = (clientX: number, clientY: number, targetZ = 0): { x: number; y: number } => {
  if (!camera.value || !canvasEl.value) return { x: 0, y: 0 }

  const rect = canvasEl.value.getBoundingClientRect()

  // Convert to normalized device coordinates (-1 to 1)
  const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1
  const ndcY = -((clientY - rect.top) / rect.height) * 2 + 1

  // Create vector at NDC and unproject through camera
  const vector = new THREE.Vector3(ndcX, ndcY, 0.5)
  vector.unproject(camera.value)

  // Find where ray from camera through this point intersects Z=targetZ
  const camPos = camera.value.position
  const dir = vector.sub(camPos).normalize()

  // Ray: P = camPos + t * dir, solve for P.z = targetZ
  const t = (targetZ - camPos.z) / dir.z
  const x = camPos.x + t * dir.x
  const y = camPos.y + t * dir.y

  return { x, y }
}

// Trail circular buffer methods
const clearTrail = () => {
  trailWriteIndex = 0
  trailPointCount = 0
  trailHasWrapped = false
}

const resizeTrailBuffer = (newSize: number) => {
  // Ensure size is a valid positive integer
  const size = Math.max(1, Math.round(newSize))
  trailSize = size
  trailBuffer = new Array(trailSize)
  clearTrail()
}

const addTrailPoint = (x: number, y: number) => {
  // Use 100 as denominator so a ~100-event stroke shows one full hue cycle at spiroHueCycle=1
  const hueIncPerPoint = controls.value.spiroHueCycle / 100
  trailHueAccum = (trailHueAccum + hueIncPerPoint) % 1
  trailBuffer[trailWriteIndex] = { x, y, t: performance.now() / 1000, hue: trailHueAccum }
  trailWriteIndex = (trailWriteIndex + 1) % trailSize
  if (trailPointCount < trailSize) {
    trailPointCount++
  } else {
    trailHasWrapped = true
  }
}

// Insert a NaN break marker to separate trail segments (prevents connecting lines between strokes)
const addTrailBreak = () => {
  trailBuffer[trailWriteIndex] = { x: NaN, y: NaN, t: NaN, hue: NaN }
  trailWriteIndex = (trailWriteIndex + 1) % trailSize
  if (trailPointCount < trailSize) {
    trailPointCount++
  } else {
    trailHasWrapped = true
  }
}

// Read trail points in draw order (handles circular wrap), filtering out faded points
const getOrderedTrail = (fadeTime: number): { x: number; y: number; t: number; hue: number }[] => {
  if (trailPointCount <= 0) return []
  const now = performance.now() / 1000
  const cutoff = now - fadeTime
  let all: { x: number; y: number; t: number; hue: number }[]
  if (!trailHasWrapped) {
    all = trailBuffer.slice(0, trailPointCount)
  } else {
    all = []
    for (let i = 0; i < trailSize; i++) {
      all.push(trailBuffer[(trailWriteIndex + i) % trailSize])
    }
  }
  // Filter out fully-faded points (older than fadeTime), but keep NaN break markers
  return all.filter(p => isNaN(p.x) || p.t >= cutoff)
}

// Zero-filled fallback so all wave modes work before audio is ready
let _waveNoAudioBuf: Float32Array | null = null

const makeWave = (): { positions: number[]; colors: number[] } => {
  let audioData: Float32Array
  const _waveAnalyser = localAnalyser.value ?? props.analyser
  if (props.dataArray && _waveAnalyser) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _waveAnalyser.getFloatTimeDomainData(props.dataArray as any)
    audioData = props.dataArray
  } else if (props.dataArray) {
    audioData = props.dataArray  // analyser suspended — keep existing data
  } else {
    // No dataArray yet — use zero-filled fallback so spirowave and colors still render
    if (!_waveNoAudioBuf || _waveNoAudioBuf.length !== controls.value.fftSize) _waveNoAudioBuf = new Float32Array(controls.value.fftSize)
    audioData = _waveNoAudioBuf
  }

  const positions: number[] = []
  const colors: number[] = []
  const vq = audioData.length

  if (controls.value.waveMode === 'trail' && trailPointCount >= 2) {
    // Trail mode: render wave along the drawn path with time-based fading
    const fadeTime = controls.value.trailFadeTime
    const now = performance.now() / 1000
    const allPoints = getOrderedTrail(fadeTime)

    const hueCycle = controls.value.spiroHueCycle ?? 0
    // Split into sub-segments at NaN break markers
    const segments: { x: number; y: number; t: number; hue: number }[][] = []
    let current: { x: number; y: number; t: number; hue: number }[] = []
    for (const p of allPoints) {
      if (isNaN(p.x)) {
        if (current.length >= 2) segments.push(current)
        current = []
      } else {
        current.push(p)
      }
    }
    if (current.length >= 2) segments.push(current)

    if (segments.length === 0) return { positions: [], colors: [] }

    // Distribute audio samples proportionally across segments
    const totalPoints = segments.reduce((sum, seg) => sum + seg.length, 0)
    const totalSpan = Math.max(1, totalPoints - 1)
    // FADE_TAIL: window (seconds) over which each vertex softly fades to 0 as it nears expiry
    const FADE_TAIL = Math.min(fadeTime, 2)
    let audioOffset = 0
    let cumulativePoints = 0

    for (let segIdx = 0; segIdx < segments.length; segIdx++) {
      // Insert NaN gap vertex between segments (GPU skips NaN line segments)
      if (segIdx > 0) {
        positions.push(NaN, NaN, NaN)
        colors.push(0, 0, 0)
      }

      const path = segments[segIdx]
      const pathLen = path.length
      const cumulativePointsBefore = cumulativePoints

      // Proportional audio samples for this segment (last segment gets remainder)
      const segSamples = segIdx === segments.length - 1
        ? vq - audioOffset
        : Math.max(2, Math.round((pathLen / totalPoints) * vq))

      for (let i = 0; i < segSamples; i++) {
        const audioIdx = audioOffset + i
        if (audioIdx >= vq) break

        const t = (i / Math.max(1, segSamples - 1)) * (pathLen - 1)
        const idx0 = Math.min(Math.floor(t), pathLen - 2)
        const idx1 = idx0 + 1
        const frac = t - idx0

        const p0 = path[idx0]
        const p1 = path[idx1]
        const px = p0.x + (p1.x - p0.x) * frac
        const py = p0.y + (p1.y - p0.y) * frac

        const prev = path[Math.max(0, idx0 - 1)]
        const next = path[Math.min(pathLen - 1, idx1 + 1)]
        const dx = next.x - prev.x
        const dy = next.y - prev.y
        const len = Math.sqrt(dx * dx + dy * dy) || 1
        const nx = -dy / len
        const ny = dx / len

        const amplitude = audioData[audioIdx] * 128 * waveAmplify.value
        positions.push(px + nx * amplitude, py + ny * amplitude, 0)

        // Fade = position gradient × per-vertex age fade.
        // trailPos: 0 (oldest/tail) → 1 (newest/head) — creates visible head-bright gradient.
        // ageFade: each vertex independently soft-fades to 0 as it approaches its fadeTime,
        //   so the tail melts away gradually rather than the whole trail vanishing at once.
        const trailPos = (cumulativePointsBefore + t) / totalSpan
        const pointTime = p0.t + (p1.t - p0.t) * frac
        const age = now - pointTime
        const ageFade = Math.min(1, Math.max(0, (fadeTime - age) / FADE_TAIL))
        const fade = trailPos * ageFade

        if (hueCycle !== 0) {
          const storedHue = p0.hue + (p1.hue - p0.hue) * frac
          let hue = ((waveColorHue.value + waveHueShift.value + storedHue) % 1 + 1) % 1
          const [r, g, b] = hslToRgb(hue, waveColorSat.value, waveColorLit.value)
          colors.push(r * fade, g * fade, b * fade)
        } else {
          colors.push(fade, fade, fade)
        }
      }

      cumulativePoints += pathLen
      audioOffset += segSamples
    }
  } else if ((controls.value.waveMode === 'spirowave' || controls.value.waveMode === 'spirowave3d' || controls.value.waveMode === 'spirowave3dplus') && spiroPoolCount >= 2) {
    // Spirowave mode: compute the spirograph path analytically at full vq resolution
    // so waveReps up to ~vq/2 are visible. Pool interpolation would limit tangent-direction
    // changes to spiroDrawCount steps, making fine wave reps invisible.
    const is3d = controls.value.waveMode === 'spirowave3d' || controls.value.waveMode === 'spirowave3dplus'
    const is3dplus = controls.value.waveMode === 'spirowave3dplus'
    const hueCycle = controls.value.spiroHueCycle ?? 0
    const waveReps = controls.value.waveRepetitions ?? 1
    const drawCount = controls.value.spiroDrawCount

    // Recompute angle increments with the same phase-lock and drift as the pool update
    let inc1Deg = is3d ? controls.value.spiro3dAngleInc1 : controls.value.spiroAngleInc1
    let inc2Deg = is3d ? controls.value.spiro3dAngleInc2 : controls.value.spiroAngleInc2
    let inc3Deg = is3d ? controls.value.spiro3dAngleInc3 : 0
    if (controls.value.spiroPhaseLock) {
      const pq = 360 / Math.max(1, drawCount)
      inc1Deg = Math.round(inc1Deg / pq) * pq
      inc2Deg = Math.round(inc2Deg / pq) * pq
      if (is3d) inc3Deg = Math.round(inc3Deg / pq) * pq
    }
    if (!is3d) {
      const m = controls.value.spiroAngleMult ?? 1
      if (m !== 1) { inc1Deg *= m; inc2Deg *= m }
    }
    if (is3d) {
      const m = controls.value.spiro3dAngleMult ?? 1
      if (m !== 1) { inc1Deg *= m; inc2Deg *= m; inc3Deg *= m }
    }
    const sw_inc1 = inc1Deg * (Math.PI / 180) * drawCount
    const sw_inc2 = inc2Deg * (Math.PI / 180) * drawCount
    const sw_inc3 = inc3Deg * (Math.PI / 180) * drawCount

    const sw_r1 = is3d ? controls.value.spiro3dRadius1 : controls.value.spiroRadius1
    const sw_r2 = is3d ? controls.value.spiro3dRadius2 : controls.value.spiroRadius2
    const sw_r3 = is3d ? controls.value.spiro3dRadius3 : 0

    // Precompute rotation matrix rows for screen-perpendicular displacement (3D only)
    let fwd_r00 = 1, fwd_r01 = 0, fwd_r02 = 0
    let fwd_r10 = 0, fwd_r11 = 1, fwd_r12 = 0
    if (is3d && waveLine.value) {
      const q = waveLine.value.quaternion
      const qx = q.x, qy = q.y, qz = q.z, qw = q.w
      const qx2 = qx*qx, qy2 = qy*qy, qz2 = qz*qz
      fwd_r00 = 1-2*(qy2+qz2);  fwd_r01 = 2*(qx*qy-qw*qz);  fwd_r02 = 2*(qx*qz+qw*qy)
      fwd_r10 = 2*(qx*qy+qw*qz); fwd_r11 = 1-2*(qx2+qz2);   fwd_r12 = 2*(qy*qz-qw*qx)
    }

    // Inline analytical spiro position: no object allocation, no pool lookup
    const vqm1 = Math.max(1, vq - 1)
    for (let i = 0; i < vq; i++) {
      const t = i / vqm1  // 0..1 over the full figure
      const t1 = (i + 1) / vqm1  // for tangent via finite difference

      // Current and next positions (analytical, not from pool)
      const a1 = t  * sw_inc1, a2 = t  * sw_inc2
      const b1 = t1 * sw_inc1, b2 = t1 * sw_inc2

      let px: number, py: number, pz: number
      let dx: number, dy: number, dz: number

      if (!is3d) {
        px = Math.cos(a1)*sw_r1 + Math.cos(a2)*sw_r2
        py = Math.sin(a1)*sw_r1 + Math.sin(a2)*sw_r2
        pz = 0
        dx = Math.cos(b1)*sw_r1 + Math.cos(b2)*sw_r2 - px
        dy = Math.sin(b1)*sw_r1 + Math.sin(b2)*sw_r2 - py
        dz = 0
      } else {
        const a3 = t * sw_inc3, b3 = t1 * sw_inc3
        if (is3dplus) {
          // Planar-sweep formula (sweetandfizzy spiro3D)
          const X1a = Math.cos(a1)*sw_r1 + Math.cos(a2)*sw_r2 + sw_r3
          px = Math.cos(a3) * X1a
          py = Math.sin(a1)*sw_r1 + Math.sin(a2)*sw_r2
          pz = Math.sin(a3) * X1a
          const X1b = Math.cos(b1)*sw_r1 + Math.cos(b2)*sw_r2 + sw_r3
          const nx = Math.cos(b3) * X1b
          const ny = Math.sin(b1)*sw_r1 + Math.sin(b2)*sw_r2
          const nz = Math.sin(b3) * X1b
          dx = nx - px; dy = ny - py; dz = nz - pz
        } else {
          const cosA1=Math.cos(a1), sinA1=Math.sin(a1), cosA2=Math.cos(a2), sinA2=Math.sin(a2), cosA3=Math.cos(a3), sinA3=Math.sin(a3)
          const cosB1=Math.cos(b1), sinB1=Math.sin(b1), cosB2=Math.cos(b2), sinB2=Math.sin(b2), cosB3=Math.cos(b3), sinB3=Math.sin(b3)
          // Nested-ring formula (same as pool update)
          const ryAx=sw_r3*cosA3*cosA2, ryAy=sw_r3*sinA3, ryAz=-sw_r3*cosA3*sinA2
          const txA=ryAx+sw_r2*cosA2, tyA=ryAy, tzA=ryAz+sw_r2*sinA2
          px = txA
          py = tyA*cosA1 - tzA*sinA1 + sw_r1*cosA1
          pz = tyA*sinA1 + tzA*cosA1 + sw_r1*sinA1
          const ryBx=sw_r3*cosB3*cosB2, ryBy=sw_r3*sinB3, ryBz=-sw_r3*cosB3*sinB2
          const txB=ryBx+sw_r2*cosB2, tyB=ryBy, tzB=ryBz+sw_r2*sinB2
          const nx=txB, ny=tyB*cosB1 - tzB*sinB1 + sw_r1*cosB1, nz=tyB*sinB1 + tzB*cosB1 + sw_r1*sinB1
          dx = nx - px; dy = ny - py; dz = nz - pz
        }
      }

      const audioIdx = waveReps > 1 ? Math.min(Math.floor((i % (vq / waveReps)) * waveReps), vq - 1) : i
      const amplitude = audioData[audioIdx] * 128 * waveAmplify.value

      if (!is3d) {
        const len2d = Math.sqrt(dx*dx + dy*dy) || 1
        positions.push(px + (-dy/len2d)*amplitude, py + (dx/len2d)*amplitude, 0)
      } else {
        const wtx = fwd_r00*dx + fwd_r01*dy + fwd_r02*dz
        const wty = fwd_r10*dx + fwd_r11*dy + fwd_r12*dz
        const slen = Math.sqrt(wtx*wtx + wty*wty) || 1
        const pw_x = -wty/slen, pw_y = wtx/slen
        positions.push(
          px + (fwd_r00*pw_x + fwd_r10*pw_y)*amplitude,
          py + (fwd_r01*pw_x + fwd_r11*pw_y)*amplitude,
          pz + (fwd_r02*pw_x + fwd_r12*pw_y)*amplitude,
        )
      }

      if (hueCycle !== 0) {
        const storedHue = t * hueCycle  // analytical hue: same as pool's accumulated hue
        let hue = ((waveColorHue.value + waveHueShift.value + storedHue) % 1 + 1) % 1
        const [r, g, b] = hslToRgb(hue, waveColorSat.value, waveColorLit.value)
        colors.push(r, g, b)
      } else {
        colors.push(1, 1, 1)
      }
    }
    // Duplicate last vertex to keep geometry size = vq+1 (same as circle mode).
    if (positions.length >= 3) {
      positions.push(positions[positions.length - 3], positions[positions.length - 2], positions[positions.length - 1])
      colors.push(1, 1, 1)
    }
  } else {
    // Circle mode (also fallback for spirowave/spiropath with no path yet)
    const inc = (Math.PI * 2) / vq
    const seamDeg = controls.value.waveSeamBlend
    // Number of samples in the blend wedge (on each side of the seam)
    const blendSamples = seamDeg > 0 ? Math.max(1, Math.round((seamDeg / 360) * vq)) : 0

    // First pass: compute raw radii
    const radii = new Float32Array(vq)
    for (let i = 0; i < vq; i++) {
      radii[i] = waveRadius.value + audioData[i] * 128 * waveAmplify.value
    }

    // Seam blend: cross-fade radii near 0° and 360° so they converge at the seam.
    // Sample 0 pairs with sample vq-1 (max blend, 50/50).
    // Sample N pairs with sample vq-1-N (less blend, more original).
    if (blendSamples > 0) {
      for (let i = 0; i < blendSamples; i++) {
        const startIdx = i
        const endIdx = vq - 1 - i
        // blend = 1.0 at seam (i=0), fading to 0 at edge of wedge
        const blend = 0.5 * (1 - i / blendSamples)
        const origStart = radii[startIdx]
        const origEnd = radii[endIdx]
        radii[startIdx] = origStart * (1 - blend) + origEnd * blend
        radii[endIdx] = origEnd * (1 - blend) + origStart * blend
      }
    }

    for (let i = 0; i <= vq; i++) { // i <= vq: repeat first point to close the loop
      const idx = i % vq
      const aaa = inc * idx
      positions.push(Math.cos(aaa) * radii[idx], Math.sin(aaa) * radii[idx], 0)
      colors.push(1, 1, 1)
    }
  }

  return { positions, colors }
}

const createFeedbackPlaneForTransform = (id: string) => {
  if (!feedbackScene.value || !fbRenderTargetA.value) return
  if (feedbackPlanes.value.has(id)) return

  // Choose geometry based on per-envelope toggle (GLB if available and enabled, else plane)
  const envUseGLB =
    id === 'gesture-1' ? controls.value.env0UseGLB : controls.value.env1UseGLB
  const useGLB = envUseGLB && glbGeometry.value
  const geometry = useGLB
    ? glbGeometry.value!
    : planeGeometry.value || new THREE.PlaneGeometry(1024, 1024, 2, 2)

  // Custom ShaderMaterial with built-in feedback effects (brightness, contrast, hue, sat, gamma)
  // Effects are applied per-plane, not as post-processing, so seed (video/wave) stays clean
  const fbMaterial = new THREE.ShaderMaterial({
    uniforms: {
      map: { value: fbRenderTargetA.value.texture },
      opacity: { value: 0.999 },
      brightness: { value: controls.value.fbBrightness },
      contrast: { value: controls.value.fbContrast },
      hue: { value: controls.value.fbHue },
      saturation: { value: controls.value.fbSaturation },
      gamma: { value: controls.value.fbGamma },
      lumaMask: { value: controls.value.lumaMask },
      lumaMaskInvert: { value: controls.value.lumaMaskInvert },
      lumaGamma: { value: controls.value.lumaGamma },
      lumaBlackPoint: { value: controls.value.lumaBlackPoint },
      lumaWhitePoint: { value: controls.value.lumaWhitePoint },
      negative: { value: controls.value.feedbackNegative },
    },
    vertexShader: feedbackVertexShader,
    fragmentShader: feedbackFragmentShader,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    depthTest: false,
  })

  // Store material reference for uniform updates
  feedbackMaterials.value.push(fbMaterial)

  const plane = new THREE.Mesh(geometry, fbMaterial)
  plane.position.z = 1

  console.log('Creating feedback plane:', {
    id,
    useGLB,
    geometryType: geometry.type,
    hasMorphAttributes: !!geometry.morphAttributes?.position,
  })

  // Setup morphTargetInfluences when using GLB geometry with morph targets
  if (useGLB && glbMorphTargetNames.value.length > 0) {
    const envId = id === 'gesture-1' ? 'env0' : 'env1'
    if (glbMorphTargetInfluences.value[envId]) {
      plane.morphTargetInfluences = [...glbMorphTargetInfluences.value[envId]]
    }
  }

  feedbackScene.value.add(plane)
  feedbackPlanes.value.set(id, plane)

  // Store original vertex positions for jitter reset
  if (geometry.attributes.position) {
    const positions = geometry.attributes.position.array as Float32Array
    originalVertexPositions.set(plane, new Float32Array(positions))
  }
}

const setupGUICallbacks = () => {
  setupGUI(
    {
      // Troubleshoot
      showEvents: value => {
        const eventsEl = document.getElementById('events')
        const dataviewerEl = document.getElementById('dataviewer')
        if (eventsEl) eventsEl.style.display = value ? 'block' : 'none'
        if (dataviewerEl) dataviewerEl.style.display = value ? 'block' : 'none'
      },

      // Screen Size
      screenSize: value => {
        if (props.setResizeType) {
          props.setResizeType(value)
        }
      },

      // Canvas resolution
      canvasResolution: (value: string) => {
        const size = value === '2048x2048' ? 2048 : 1024
        console.log('Canvas resolution changed to:', size)
        canvasSize.value = { width: size, height: size }

        // Emit canvas size change
        emit('canvasSizeChanged', { width: size, height: size })

        // Update renderer and composer
        if (renderer.value) {
          renderer.value.setSize(size, size)
        }
        if (composer.value) {
          composer.value.setSize(size, size)
        }
        // Update camera aspect ratio
        if (camera.value) {
          camera.value.aspect = 1 // Always square
          camera.value.updateProjectionMatrix()
        }

        // Update wave material resolution for proper line thickness
        if (waveMaterial.value) {
          waveMaterial.value.resolution.set(size, size)
        }

        // Seed mesh and feedback plane geometries stay at fixed 1024 units
        // No need to update geometries on canvas resolution change
        // The camera FOV makes them appear full-width at any resolution

        // Recreate render targets
        if (fbRenderTargetA.value && fbRenderTargetB.value) {
          fbRenderTargetA.value.dispose()
          fbRenderTargetB.value.dispose()

          const bufferOptions = {
            minFilter: THREE.LinearFilter,
            magFilter: THREE.LinearFilter,
            wrapS: THREE.ClampToEdgeWrapping,
            wrapT: THREE.ClampToEdgeWrapping,
            format: THREE.RGBAFormat,
            type: THREE.UnsignedByteType,
            clearColor: 0x000000,
            clearAlpha: 0,
            premultiplyAlpha: false,
          }

          fbRenderTargetA.value = new THREE.WebGLRenderTarget(
            size,
            size,
            bufferOptions,
          )
          fbRenderTargetB.value = new THREE.WebGLRenderTarget(
            size,
            size,
            bufferOptions,
          )

          // Resize palette source render target
          // Update savetexpass render target to current write buffer
          if (saveTexPassRef.value) {
            (saveTexPassRef.value as CopyPassWithRenderTarget).renderTarget =
              currentReadBuffer.value === 'A'
                ? fbRenderTargetA.value
                : fbRenderTargetB.value
          }
        }

        // Trigger window resize to update scale
        if (props.setResizeType) {
          const currentType = controls.value.screenSize as
            | 'actual size'
            | '100% height'
            | '100% width'
          props.setResizeType(currentType)
        }
      },

      // Camera
      cameraEnabled: value => {
        // Control video mesh visibility (keeps audio working)
        // Only show webcam when preset is explicitly 'webcam'
        if (videoMesh.value) {
          videoMesh.value.visible = controls.value.seedImageVisible && value && controls.value.seedImagePreset === 'webcam'
        }
        // If turning on and no video texture yet, try to create one
        if (value && !videoTexture.value && videoEl.value && seedScene.value) {
          if (videoEl.value.readyState >= videoEl.value.HAVE_CURRENT_DATA) {
            createOrUpdateVideoTexture()
          } else {
            videoEl.value.addEventListener(
              'loadeddata',
              createOrUpdateVideoTexture,
              { once: true },
            )
          }
        }
        // Control AffineGesture background videos (exclude the hidden source video)
        const videos = document.querySelectorAll('video:not([data-video-source])')
        videos.forEach(video => {
          ;(video as HTMLVideoElement).style.display = value ? '' : 'none'
        })
        emit('cameraEnabledChanged', value)
      },
      camera: async (deviceId: string) => {
        console.log('Camera changed to device ID:', deviceId)
        if (props.switchCamera) {
          await props.switchCamera(deviceId)
        }
      },
      cameraZ: value => {
        if (camera.value) camera.value.position.z = cameraBaseZ + value
      },
      vertexJitterEnabled: (value: boolean | string) => {
        // Handle reset button (value === 'reset')
        if (value === 'reset') {
          feedbackPlanes.value.forEach((plane) => {
            const geometry = plane.geometry as THREE.PlaneGeometry
            const original = originalVertexPositions.get(plane)
            if (original && geometry.attributes.position) {
              const positions = geometry.attributes.position.array as Float32Array
              positions.set(original)
              geometry.attributes.position.needsUpdate = true
            }
          })
          console.log('Vertex jitter reset')
        }
        // Toggle is handled by controls.value.vertexJitterEnabled directly
      },
      seedImageX: value => {
        if (videoMesh.value) videoMesh.value.position.x = value as number
        if (seedImageMesh.value) seedImageMesh.value.position.x = value as number
      },
      seedImageY: value => {
        if (videoMesh.value) videoMesh.value.position.y = value as number
        if (seedImageMesh.value) seedImageMesh.value.position.y = value as number
      },
      seedImageRotation: value => {
        const r = (value as number) * Math.PI / 180
        if (videoMesh.value) videoMesh.value.rotation.z = r
        if (seedImageMesh.value) seedImageMesh.value.rotation.z = r
      },
      seedImageScale: value => {
        const s = value as number
        const base = controls.value.videoScale / 100
        if (videoMesh.value) videoMesh.value.scale.set(base * s, base * s, 1)
        if (seedImageMesh.value) seedImageMesh.value.scale.set(base * s, base * s, 1)
      },
      videoScale: value => {
        const userScale = (value / 100) * controls.value.seedImageScale
        if (videoMesh.value) videoMesh.value.scale.set(userScale, userScale, 1)
        if (seedImageMesh.value) seedImageMesh.value.scale.set(userScale, userScale, 1)
        emit('videoScaleChanged', value)
      },

      // Audio
      audioEnabled: (value: boolean) => {
        emit('audioEnabledChanged', value)
      },
      audioInput: async (deviceId: string) => {
        console.log('Audio input changed to device ID:', deviceId)
        if (props.switchAudioInput) {
          await props.switchAudioInput(deviceId)
        }
      },

      // Layers - background controls
      bgBlend: value => {
        const canvas = canvasEl.value
        if (canvas) {
          // Remove all blend mode classes
          canvas.classList.remove(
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
          )
          // Add new blend mode class if not 'none'
          if (value !== 'none') {
            canvas.classList.add(value)
          }
        }
      },
      bgvideopacity: value => {
        // Only affect visible background videos, not the hidden source video
        const videos = document.querySelectorAll('video:not([data-video-source])')
        videos.forEach(video => {
          ;(video as HTMLVideoElement).style.opacity = value.toString()
        })
      },
      bgopacity: value => {
        // Sync alpha channel of bgColor to match bgopacity
        const hex = controls.value.bgColor
        const raw = hex.replace(/^#/, '')
        const r = raw.slice(0, 2)
        const g = raw.slice(2, 4)
        const b = raw.slice(4, 6)
        const aHex = Math.round((value as number) * 255).toString(16).padStart(2, '0')
        const newHex = `#${r}${g}${b}${aHex}`
        controls.value.bgColor = newHex
        updateBgColorSwatch(newHex)
        const canvas = canvasEl.value
        if (canvas) canvas.style.backgroundColor = hexColorToRgba(newHex)
      },
      bgColor: value => {
        const hex = value as string
        const hsl = extractHSL(hex)
        controls.value.bgColorHue = hsl.h
        controls.value.bgColorSat = hsl.s
        controls.value.bgColorLit = hsl.l
        const alpha = hex.length >= 9 ? parseInt(hex.slice(7, 9), 16) / 255 : 1
        controls.value.bgColorAlpha = alpha
        const canvas = canvasEl.value
        if (canvas) canvas.style.backgroundColor = hexColorToRgba(hex)
        updateBgColorSwatch(hex)
      },
      mixClearEnabled: value => {
        const on = value as boolean
        if (seedRenderPassRef.value) seedRenderPassRef.value.clear = on
        // When switching to accumulation mode, sync the fade pass enabled state
        if (fadeClearPassRef.value)
          fadeClearPassRef.value.enabled = !on && (controls.value.mixClearAlpha > 0)
      },
      mixClearAlpha: value => {
        const alpha = value as number
        if (fadeClearMaterialRef.value) fadeClearMaterialRef.value.opacity = alpha
        if (fadeClearPassRef.value && !controls.value.mixClearEnabled)
          fadeClearPassRef.value.enabled = alpha > 0
      },
      mixClearColor: value => {
        const hex = value as string
        if (seedRenderPassRef.value)
          seedRenderPassRef.value.clearPass.overrideClearColor = new THREE.Color(hex)
        updateMixClearColorSwatch(hex)
      },
      waveColor: value => {
        const hex = value as string
        const hsl = extractHSL(hex)
        waveColorHue.value = hsl.h
        waveColorSat.value = hsl.s
        waveColorLit.value = hsl.l
        controls.value.waveColorHue = hsl.h
        controls.value.waveColorSat = hsl.s
        controls.value.waveColorLit = hsl.l
        const alpha = hex.length >= 9 ? parseInt(hex.slice(7, 9), 16) / 255 : 1
        controls.value.waveColorAlpha = alpha
        if (waveMaterial.value) waveMaterial.value.opacity = alpha
        updateWaveColorSwatch(hex)
      },
      particleColor: value => {
        const hex = value as string
        const hsl = extractHSL(hex)
        particleColorHue.value = hsl.h
        particleColorSat.value = hsl.s
        particleColorLit.value = hsl.l
        controls.value.particleColorHue = hsl.h
        controls.value.particleColorSat = hsl.s
        controls.value.particleColorLit = hsl.l
        const alpha = hex.length >= 9 ? parseInt(hex.slice(7, 9), 16) / 255 : 1
        controls.value.particleColorAlpha = alpha
        if (particleMat) particleMat.uniforms.uAlpha.value = alpha
        updateParticleColorSwatch(hex)
      },
      seedImageColor: value => {
        const hex = value as string
        const hsl = extractHSL(hex)
        seedImageColorHue.value = hsl.h
        seedImageColorSat.value = hsl.s
        seedImageColorLit.value = hsl.l
        controls.value.seedImageColorHue = hsl.h
        controls.value.seedImageColorSat = hsl.s
        controls.value.seedImageColorLit = hsl.l
        const alpha = hex.length >= 9 ? parseInt(hex.slice(7, 9), 16) / 255 : 1
        controls.value.seedImageColorAlpha = alpha
        const mats = [videoMesh.value, seedImageMesh.value]
          .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
        mats.forEach(mat => {
          mat.uniforms.uColorize.value = alpha
          mat.uniforms.uHue.value = hsl.h
          mat.uniforms.uSat.value = hsl.s
          mat.uniforms.uLit.value = hsl.l
        })
        updateSeedImageColorSwatch(hex)
      },

      // HSL component callbacks — update rendering refs and recompute hex for swatch/party sync
      bgColorHue: value => {
        const hex8 = controls.value.bgColor
        const alpha = hex8.length >= 9 ? hex8.slice(7, 9) : 'ff'
        const hex = hslToHex(value as number, controls.value.bgColorSat, controls.value.bgColorLit)
        const newHex = hex + alpha
        controls.value.bgColor = newHex
        updateBgColorSwatch(newHex)
        if (canvasEl.value) canvasEl.value.style.backgroundColor = hexColorToRgba(newHex)
      },
      bgColorSat: value => {
        const hex8 = controls.value.bgColor
        const alpha = hex8.length >= 9 ? hex8.slice(7, 9) : 'ff'
        const hex = hslToHex(controls.value.bgColorHue, value as number, controls.value.bgColorLit)
        const newHex = hex + alpha
        controls.value.bgColor = newHex
        updateBgColorSwatch(newHex)
        if (canvasEl.value) canvasEl.value.style.backgroundColor = hexColorToRgba(newHex)
      },
      bgColorLit: value => {
        const hex8 = controls.value.bgColor
        const alpha = hex8.length >= 9 ? hex8.slice(7, 9) : 'ff'
        const hex = hslToHex(controls.value.bgColorHue, controls.value.bgColorSat, value as number)
        const newHex = hex + alpha
        controls.value.bgColor = newHex
        updateBgColorSwatch(newHex)
        if (canvasEl.value) canvasEl.value.style.backgroundColor = hexColorToRgba(newHex)
      },
      waveColorHue: value => {
        waveColorHue.value = value as number
        const hex = hslToHex(value as number, waveColorSat.value, waveColorLit.value)
        controls.value.waveColor = hex
        updateWaveColorSwatch(hex)
      },
      waveColorSat: value => {
        waveColorSat.value = value as number
        const hex = hslToHex(waveColorHue.value, value as number, waveColorLit.value)
        controls.value.waveColor = hex
        updateWaveColorSwatch(hex)
      },
      waveColorLit: value => {
        waveColorLit.value = value as number
        const hex = hslToHex(waveColorHue.value, waveColorSat.value, value as number)
        controls.value.waveColor = hex
        updateWaveColorSwatch(hex)
      },
      particleColorHue: value => {
        particleColorHue.value = value as number
        const hex = hslToHex(value as number, particleColorSat.value, particleColorLit.value)
        controls.value.particleColor = hex
        updateParticleColorSwatch(hex)
      },
      particleColorSat: value => {
        particleColorSat.value = value as number
        const hex = hslToHex(particleColorHue.value, value as number, particleColorLit.value)
        controls.value.particleColor = hex
        updateParticleColorSwatch(hex)
      },
      particleColorLit: value => {
        particleColorLit.value = value as number
        const hex = hslToHex(particleColorHue.value, particleColorSat.value, value as number)
        controls.value.particleColor = hex
        updateParticleColorSwatch(hex)
      },
      seedImageColorHue: value => {
        seedImageColorHue.value = value as number
        const hex = hslToHex(value as number, seedImageColorSat.value, seedImageColorLit.value)
        controls.value.seedImageColor = hex + 'ff'
        updateSeedImageColorSwatch(controls.value.seedImageColor)
        const mats = [videoMesh.value, seedImageMesh.value]
          .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
        mats.forEach(mat => { mat.uniforms.uHue.value = value as number })
      },
      seedImageColorSat: value => {
        seedImageColorSat.value = value as number
        const hex = hslToHex(seedImageColorHue.value, value as number, seedImageColorLit.value)
        controls.value.seedImageColor = hex + 'ff'
        updateSeedImageColorSwatch(controls.value.seedImageColor)
        const mats = [videoMesh.value, seedImageMesh.value]
          .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
        mats.forEach(mat => { mat.uniforms.uSat.value = value as number })
      },
      seedImageColorLit: value => {
        seedImageColorLit.value = value as number
        const hex = hslToHex(seedImageColorHue.value, seedImageColorSat.value, value as number)
        controls.value.seedImageColor = hex + 'ff'
        updateSeedImageColorSwatch(controls.value.seedImageColor)
        const mats = [videoMesh.value, seedImageMesh.value]
          .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
        mats.forEach(mat => { mat.uniforms.uLit.value = value as number })
      },

      // HSLA alpha callbacks — apply effect AND write alpha byte back into hex for picker sync
      waveColorAlpha: value => {
        const a = value as number
        if (waveMaterial.value) waveMaterial.value.opacity = a
        const aHex = Math.round(Math.max(0, Math.min(1, a)) * 255).toString(16).padStart(2, '0')
        controls.value.waveColor = controls.value.waveColor.slice(0, 7) + aHex
        updateWaveColorSwatch(controls.value.waveColor)
      },
      bgColorAlpha: value => {
        const a = value as number
        const hex8 = controls.value.bgColor
        const r = hex8.slice(1, 3); const g = hex8.slice(3, 5); const b = hex8.slice(5, 7)
        const aHex = Math.round(Math.max(0, Math.min(1, a)) * 255).toString(16).padStart(2, '0')
        const newHex = `#${r}${g}${b}${aHex}`
        controls.value.bgColor = newHex
        controls.value.bgopacity = a
        updateBgColorSwatch(newHex)
        if (canvasEl.value) canvasEl.value.style.backgroundColor = hexColorToRgba(newHex)
      },
      particleColorAlpha: value => {
        const a = value as number
        if (particleMat) particleMat.uniforms.uAlpha.value = a
        const aHex = Math.round(Math.max(0, Math.min(1, a)) * 255).toString(16).padStart(2, '0')
        controls.value.particleColor = controls.value.particleColor.slice(0, 7) + aHex
        updateParticleColorSwatch(controls.value.particleColor)
      },
      seedImageColorAlpha: value => {
        const a = value as number
        const mats = [videoMesh.value, seedImageMesh.value]
          .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
        mats.forEach(mat => { mat.uniforms.uColorize.value = a })
        const aHex = Math.round(Math.max(0, Math.min(1, a)) * 255).toString(16).padStart(2, '0')
        controls.value.seedImageColor = controls.value.seedImageColor.slice(0, 7) + aHex
        updateSeedImageColorSwatch(controls.value.seedImageColor)
      },

      // Layers - seed controls (apply to both webcam mesh and image mesh)
      seedopacity: value => {
        const mats = [videoMesh.value, seedImageMesh.value]
          .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
        mats.forEach(mat => { mat.uniforms.opacity.value = value })
        if (seedFadeState) seedFadeState.targetOpacity = controls.value.seedImageVisible ? value : 0
      },
      videoOnTop: value => {
        // Image/video "on top" uses feedbackScene with renderOrder=1000 so it renders above
        // feedback planes but stays in the feedback loop (savetexpass at [2] captures it).
        const meshes = [videoMesh.value, seedImageMesh.value].filter(Boolean) as THREE.Mesh[]
        if (!seedScene.value || !feedbackScene.value) return
        meshes.forEach(mesh => {
          if (value) {
            seedScene.value!.remove(mesh)
            feedbackScene.value!.add(mesh)
            mesh.renderOrder = 1000 + controls.value.seedImageLayer
          } else {
            feedbackScene.value!.remove(mesh)
            seedScene.value!.add(mesh)
            mesh.renderOrder = controls.value.seedImageLayer
          }
        })
      },
      seedImageLayer: value => {
        const meshes = [videoMesh.value, seedImageMesh.value].filter(Boolean) as THREE.Mesh[]
        meshes.forEach(mesh => {
          mesh.renderOrder = controls.value.videoOnTop ? 1000 + value : value
        })
      },
      seedMask: value => {
        // Only applies to webcam mesh (dither mask has no meaning for static images)
        if (videoMesh.value) {
          const mat = videoMesh.value.material as THREE.ShaderMaterial
          mat.uniforms.useAlphaMap.value = value && maskTexture.value ? 1.0 : 0.0
        }
      },
      seedBrightness: value => {
        const mats = [videoMesh.value, seedImageMesh.value]
          .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
        mats.forEach(mat => { mat.uniforms.brightness.value = value })
      },
      seedContrast: value => {
        const mats = [videoMesh.value, seedImageMesh.value]
          .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
        mats.forEach(mat => { mat.uniforms.contrast.value = value })
      },
      seedLumaMask: value => {
        const mats = [videoMesh.value, seedImageMesh.value]
          .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
        mats.forEach(mat => {
          mat.uniforms.lumaGamma.value = value ? controls.value.seedLumaGamma : 1000.0
          mat.uniforms.lumaInvert.value = value && controls.value.seedLumaMaskInvert ? 1.0 : 0.0
          mat.uniforms.lumaBlackPoint.value = value ? controls.value.seedLumaBlackPoint : 0.0
          mat.uniforms.lumaWhitePoint.value = value ? controls.value.seedLumaWhitePoint : 1.0
          mat.uniforms.useLumaMask.value = value ? 1.0 : 0.0
        })
      },
      seedLumaMaskInvert: value => {
        if (!controls.value.seedLumaMask) return
        const mats = [videoMesh.value, seedImageMesh.value]
          .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
        mats.forEach(mat => { mat.uniforms.lumaInvert.value = value ? 1.0 : 0.0 })
      },
      seedLumaGamma: value => {
        if (!controls.value.seedLumaMask) return
        const mats = [videoMesh.value, seedImageMesh.value]
          .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
        mats.forEach(mat => { mat.uniforms.lumaGamma.value = value })
      },
      seedLumaBlackPoint: value => {
        if (!controls.value.seedLumaMask) return
        const mats = [videoMesh.value, seedImageMesh.value]
          .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
        mats.forEach(mat => { mat.uniforms.lumaBlackPoint.value = value })
      },
      seedLumaWhitePoint: value => {
        if (!controls.value.seedLumaMask) return
        const mats = [videoMesh.value, seedImageMesh.value]
          .filter(Boolean).map(m => (m!.material as THREE.ShaderMaterial))
        mats.forEach(mat => { mat.uniforms.lumaWhitePoint.value = value })
      },

      // Seed Image
      seedImagePreset: (value: string) => {
        cleanupLocalVideo() // release local file video/audio when user picks a preset
        const isImage = value && value !== 'webcam'
        // Preset 'none' (empty string) → uncheck the Seed Image visibility toggle
        if (!value) {
          controls.value.seedImageVisible = false
          setFolderToggle('seedImageVisible', false)
        }
        if (videoMesh.value && value !== 'webcam') videoMesh.value.visible = false
        if (value === 'webcam') {
          loadSeedImage('')
          if (!controls.value.cameraEnabled) {
            controls.value.cameraEnabled = true
            updateGUIDisplay()
            emit('cameraEnabledChanged', true)
          }
          if (videoMesh.value) {
            videoMesh.value.visible = controls.value.seedImageVisible && controls.value.cameraEnabled
          }
        } else {
          const url = isImage
            ? `${import.meta.env.BASE_URL}assets/images/seedimages/${value}`
            : ''
          loadSeedImage(url)
        }
      },
      seedImageUrl: (value: string) => {
        if (videoMesh.value) {
          videoMesh.value.visible = controls.value.seedImageVisible && controls.value.seedImagePreset === 'webcam' && controls.value.cameraEnabled
        }
        // Only load if there is no active preset — the preset callback owns the load when set
        if (!controls.value.seedImagePreset) {
          loadSeedImage(value)
        }
      },
      seedImageOpacity: _value => { /* replaced by seedopacity — kept for snapshot compatibility */ },
      seedImageGifFps: _value => { /* read from controls.value directly in GIF tick loop */ },

      // Layers - feedback controls
      feedbackopacity: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.uniforms.opacity.value = value
        })
      },

      // Feedback blend modes
      fbBlendMode: value => {
        // Map Three.js mode constants
        const blendModeConstants = [
          THREE.NoBlending, // 0
          THREE.NormalBlending, // 1
          THREE.AdditiveBlending, // 2
          THREE.SubtractiveBlending, // 3
          THREE.MultiplyBlending, // 4
          THREE.CustomBlending, // 5
        ]

        // Look up the preset for this mode name
        const preset = blendModePresets[value as keyof typeof blendModePresets]
        if (preset) {
          feedbackMaterials.value.forEach(mat => {
            mat.blending = blendModeConstants[preset.threeMode]

            // For custom blending modes, also set the equation/src/dst
            if (preset.threeMode === 5) {
              mat.blendEquation = preset.equation as THREE.BlendingEquation
              mat.blendSrc = preset.src as THREE.BlendingSrcFactor
              mat.blendDst = preset.dst as THREE.BlendingDstFactor
            }
            mat.needsUpdate = true
          })
        }
      },
      fbBlendEquation: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.blendEquation = value
          mat.needsUpdate = true
        })
      },
      fbBlendSrc: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.blendSrc = value
          mat.needsUpdate = true
        })
      },
      fbBlendDst: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.blendDst = value
          mat.needsUpdate = true
        })
      },

      // Feedback effects - applied via shader material uniforms (not post-processing)
      // This ensures effects only affect feedback planes, not seed (video/wave)
      fbBrightness: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.uniforms.brightness.value = value
        })
      },
      fbContrast: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.uniforms.contrast.value = value
        })
      },
      fbHue: value => {
        userFbHue = value  // remember user's intent; uniform is set each frame by strobe section
      },
      fbSaturation: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.uniforms.saturation.value = value
        })
      },
      fbGamma: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.uniforms.gamma.value = value
        })
      },
      paletteRemapEnabled: value => {
        if (!paletteRemapFx.value || !paletteRemapPassRef.value) return
        if (paletteRemapPassRef.value.enabled === value) {
          // Already in the desired state. Cancel any in-flight transition and sync
          // controls.value.paletteBlend to the actual current uniform so the snapshot
          // tween (which reads controls.value AFTER this callback) starts from the real
          // displayed blend rather than 0.
          if (paletteEnableTransition) {
            const currentBlend = (paletteRemapFx.value.uniforms as Map<string, any>).get('uBlend').value
            controls.value.paletteBlend = currentBlend
            paletteEnableTransition = null
          }
          return
        }
        // When applying remote state (party join/sync), skip the local enable animation —
        // startPalettePartyTransition (triggered by the paletteBlend callback) handles the
        // blend tween. Zeroing the uniform here gives it a clean 0→target start without
        // corrupting controls.value.paletteBlend (which holds the remote target).
        if (isApplyingRemoteChanges) {
          paletteEnableTransition = null
          paletteRemapPassRef.value.enabled = value
          // Zero the uniform so startPalettePartyTransition (from paletteBlend callback)
          // transitions from 0 rather than the stale local value.
          /* eslint-disable @typescript-eslint/no-explicit-any */
          ;(paletteRemapFx.value.uniforms as Map<string, any>).get('uBlend').value = 0
          /* eslint-enable @typescript-eslint/no-explicit-any */
          return
        }
        const durationMs = controls.value.transitionTime * 1000
        if (durationMs <= 0) {
          paletteEnableTransition = null
          paletteRemapPassRef.value.enabled = value
          return
        }
        if (value) {
          // Enabling: pass on immediately, animate blend 0 → saved value
          paletteRemapPassRef.value.enabled = true
          const savedBlend = controls.value.paletteBlend
          /* eslint-disable @typescript-eslint/no-explicit-any */
          ;(paletteRemapFx.value.uniforms as Map<string, any>).get('uBlend').value = 0
          /* eslint-enable @typescript-eslint/no-explicit-any */
          controls.value.paletteBlend = 0
          paletteEnableTransition = { from: 0, to: savedBlend, savedBlend, startTime: performance.now(), durationMs, enabling: true }
        } else {
          // Disabling: keep pass on, animate blend → 0, then disable + restore
          const savedBlend = controls.value.paletteBlend
          paletteRemapPassRef.value.enabled = true
          paletteEnableTransition = { from: savedBlend, to: 0, savedBlend, startTime: performance.now(), durationMs, enabling: false }
        }
      },
      palettePreset: (value: string) => {
        const p = PALETTE_PRESETS[value]
        if (!p || !paletteRemapFx.value) return
        /* eslint-disable @typescript-eslint/no-explicit-any */
        const u = paletteRemapFx.value.uniforms as Map<string, any>
        u.get('uPalA').value.set(...p[0])
        u.get('uPalB').value.set(...p[1])
        u.get('uPalC').value.set(...p[2])
        u.get('uPalD').value.set(...p[3])
        /* eslint-enable @typescript-eslint/no-explicit-any */
        controls.value.paletteAr = p[0][0]; controls.value.paletteAg = p[0][1]; controls.value.paletteAb = p[0][2]
        controls.value.paletteBr = p[1][0]; controls.value.paletteBg = p[1][1]; controls.value.paletteBb = p[1][2]
        controls.value.paletteCr = p[2][0]; controls.value.paletteCg = p[2][1]; controls.value.paletteCb = p[2][2]
        controls.value.paletteDr = p[3][0]; controls.value.paletteDg = p[3][1]; controls.value.paletteDb = p[3][2]
      },
      paletteBlend: (value: number) => {
        if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return }
        /* eslint-disable @typescript-eslint/no-explicit-any */
        if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uBlend').value = value
        /* eslint-enable @typescript-eslint/no-explicit-any */
      },
      paletteHueOffset: (value: number) => {
        if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return }
        /* eslint-disable @typescript-eslint/no-explicit-any */
        if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uHueOffset').value = value
        /* eslint-enable @typescript-eslint/no-explicit-any */
      },
      /* eslint-disable @typescript-eslint/no-explicit-any */
      paletteAr: (value: number) => { if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return } if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uPalA').value.x = value },
      paletteAg: (value: number) => { if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return } if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uPalA').value.y = value },
      paletteAb: (value: number) => { if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return } if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uPalA').value.z = value },
      paletteBr: (value: number) => { if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return } if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uPalB').value.x = value },
      paletteBg: (value: number) => { if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return } if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uPalB').value.y = value },
      paletteBb: (value: number) => { if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return } if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uPalB').value.z = value },
      paletteCr: (value: number) => { if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return } if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uPalC').value.x = value },
      paletteCg: (value: number) => { if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return } if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uPalC').value.y = value },
      paletteCb: (value: number) => { if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return } if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uPalC').value.z = value },
      paletteDr: (value: number) => { if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return } if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uPalD').value.x = value },
      paletteDg: (value: number) => { if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return } if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uPalD').value.y = value },
      paletteDb: (value: number) => { if (isApplyingRemoteChanges && !_suppressPalettePartyTransition) { startPalettePartyTransition(); return } if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uPalD').value.z = value },
      /* eslint-enable @typescript-eslint/no-explicit-any */
      lumaMask: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.uniforms.lumaMask.value = value
        })
      },
      lumaMaskInvert: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.uniforms.lumaMaskInvert.value = value
        })
      },
      lumaGamma: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.uniforms.lumaGamma.value = value
        })
      },
      lumaBlackPoint: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.uniforms.lumaBlackPoint.value = value
        })
      },
      lumaWhitePoint: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.uniforms.lumaWhitePoint.value = value
        })
      },
      feedbackNegative: value => {
        feedbackMaterials.value.forEach(mat => {
          mat.uniforms.negative.value = value
        })
      },

      // Wave controls
      trailSize: value => {
        resizeTrailBuffer(value as number)
      },
      waveMode: (value) => {
        // Particles are now an independent layer controlled by particlesVisible
        updateCanvasCursor()
        // Reset spiro phase so all party clients start from the same position
        if (value === 'spirowave') {
          spiroAngle1 = 0
          spiroAngle2 = 0
          spiroPoolWriteIdx = 0
          spiroPoolCount = 0
        } else if (value === 'spirowave3d' || value === 'spirowave3dplus') {
          spiro3dAngle1 = 0
          spiro3dAngle2 = 0
          spiro3dAngle3 = 0
          spiroPoolWriteIdx = 0
          spiroPoolCount = 0
        }
      },
      waveVisible: value => {
        if (seedScene.value && feedbackScene.value) {
          const targetScene = controls.value.waveOnTop ? feedbackScene.value : seedScene.value
          if (waveLine.value) {
            if (value) {
              if (!targetScene.children.includes(waveLine.value)) {
                targetScene.add(waveLine.value)
              }
            } else {
              seedScene.value.remove(waveLine.value)
              feedbackScene.value.remove(waveLine.value)
            }
          }
        }
      },
      waveOnTop: value => {
        if (seedScene.value && feedbackScene.value && controls.value.waveVisible) {
          if (value) {
            if (waveLine.value) { seedScene.value.remove(waveLine.value); feedbackScene.value.add(waveLine.value) }
          } else {
            if (waveLine.value) { feedbackScene.value.remove(waveLine.value); seedScene.value.add(waveLine.value) }
          }
        }
        if (waveLine.value) {
          waveLine.value.renderOrder = value ? 1000 + controls.value.waveLayer : controls.value.waveLayer
        }
      },
      waveLayer: value => {
        if (waveLine.value) {
          waveLine.value.renderOrder = controls.value.waveOnTop ? 1000 + value : value
        }
      },
      waveX: value => {
        if (waveLine.value) waveLine.value.position.x = value
      },
      waveY: value => {
        if (waveLine.value) waveLine.value.position.y = value
      },
      waveZ: value => {
        if (waveLine.value) waveLine.value.position.z = value
        if (particleMeshRef.value) particleMeshRef.value.position.z = value
      },
      particlesVisible: value => {
        const _tpv0 = performance.now()
        if (!particleMeshRef.value) {
          createParticleMesh() // also sets visible = value inside
        } else {
          particleMeshRef.value.visible = value
        }
        if (!value) clearParticlePointer()
        updateCanvasCursor()
        const _tpv1 = performance.now()
        if (_tpv1 - _tpv0 > 1) console.log(`[perf] particlesVisible callback: ${(_tpv1-_tpv0).toFixed(1)}ms  hadMesh=${!!particleMeshRef.value}`)
      },
      particlesOnTop: value => {
        if (!particleMeshRef.value) return
        if (value) {
          seedScene.value?.remove(particleMeshRef.value)
          feedbackScene.value?.add(particleMeshRef.value)
        } else {
          feedbackScene.value?.remove(particleMeshRef.value)
          seedScene.value?.add(particleMeshRef.value)
        }
        particleMeshRef.value.renderOrder = value ? 1000 + controls.value.particleLayer : controls.value.particleLayer
      },
      particleLayer: value => {
        if (particleMeshRef.value) {
          particleMeshRef.value.renderOrder = controls.value.particlesOnTop ? 1000 + value : value
        }
      },
      seedImageVisible: value => {
        // videoMesh visibility also depends on cameraEnabled + preset, re-apply full condition
        if (videoMesh.value) {
          videoMesh.value.visible = value && controls.value.cameraEnabled && controls.value.seedImagePreset === 'webcam'
        }
        if (seedImageMesh.value) {
          seedImageMesh.value.visible = !!value
        }
      },
      waveopacity: value => {
        if (waveMaterial.value) waveMaterial.value.opacity = value
      },
      thickness: value => {
        if (waveMaterial.value) {
          waveMaterial.value.linewidth = value
          waveMaterial.value.needsUpdate = true
        }
      },
      amplify: value => {
        waveAmplify.value = value
      },
      waveHueShift: value => {
        waveHueShift.value = lerpHueCorrection(waveHueShift.value, value as number)
      },
      spiroHueAccum: value => {
        spiroHueAccum = lerpHueCorrection(spiroHueAccum, value as number)
      },
      waveSpiromotionAngle1: value => { waveSpiromotionAngle1 = lerpAngleCorrection(waveSpiromotionAngle1, value as number) },
      waveSpiromotionAngle2: value => { waveSpiromotionAngle2 = lerpAngleCorrection(waveSpiromotionAngle2, value as number) },
      particleSpiromotionAngle1: value => { particleSpiromotionAngle1 = lerpAngleCorrection(particleSpiromotionAngle1, value as number) },
      particleSpiromotionAngle2: value => { particleSpiromotionAngle2 = lerpAngleCorrection(particleSpiromotionAngle2, value as number) },
      spiroAngle1: value => {
        // Stage the received value; correction happens in spiroAngle2 once both have arrived
        _pendingSpiroAngle1 = value as number
      },
      spiroAngle2: value => {
        // Both angles now available — nudge our locally-accumulated angles toward the
        // driver's, preserving accumulated winding and existing pool history. Spread the
        // correction over the next few frames (rather than applying it as one instant
        // jump here) so it doesn't create a visible kink in the spiro path at the
        // pool-write position.
        const target1 = _pendingSpiroAngle1 ?? spiroAngle1
        _pendingSpiroAngle1 = null
        _spiroAngle1CorrectionRemaining = shortestAngleDiff(spiroAngle1, target1) * 0.15
        _spiroAngle2CorrectionRemaining = shortestAngleDiff(spiroAngle2, value as number) * 0.15
        _spiroCorrectionFramesLeft = SPIRO_CORRECTION_FRAMES
      },
      spiro3dAngle1: value => {
        // Stage the received value; correction happens once spiro3dAngle3 arrives
        _pendingSpiro3dAngle1 = value as number
      },
      spiro3dAngle2: value => {
        // Stage the received value; correction happens once spiro3dAngle3 arrives
        _pendingSpiro3dAngle2 = value as number
      },
      spiro3dAngle3: value => {
        // All three angles now available — nudge our locally-accumulated angles toward
        // the driver's, spreading the correction over several frames (same pattern as
        // spiroAngle1/spiroAngle2).
        const target1 = _pendingSpiro3dAngle1 ?? spiro3dAngle1
        const target2 = _pendingSpiro3dAngle2 ?? spiro3dAngle2
        _pendingSpiro3dAngle1 = null
        _pendingSpiro3dAngle2 = null
        _spiro3dAngle1CorrectionRemaining = shortestAngleDiff(spiro3dAngle1, target1) * 0.15
        _spiro3dAngle2CorrectionRemaining = shortestAngleDiff(spiro3dAngle2, target2) * 0.15
        _spiro3dAngle3CorrectionRemaining = shortestAngleDiff(spiro3dAngle3, value as number) * 0.15
        _spiro3dCorrectionFramesLeft = SPIRO_CORRECTION_FRAMES
      },
      huedrift: value => {
        waveHueDrift.value = value
        if (value === 0) waveHueShift.value = 0
      },
      seedImageFollowHueDrift: _value => { /* read directly in render loop */ },
      waveRadius: value => {
        waveRadius.value = value
      },
      spiroRadius1: _value => { /* read from controls.value directly in render loop */ },
      spiroRadius2: _value => { /* read from controls.value directly in render loop */ },
      spiroAngleInc1: _value => { /* read from controls.value directly in render loop */ },
      spiroAngleInc2: _value => { /* read from controls.value directly in render loop */ },
      spiroDrawCount: _value => { /* read from controls.value directly in render loop */ },
      spiroHueCycle: _value => { /* read from controls.value directly in render loop */ },
      spiro3dRadius1: _value => { /* read from controls.value directly in render loop */ },
      spiro3dRadius2: _value => { /* read from controls.value directly in render loop */ },
      spiro3dRadius3: _value => { /* read from controls.value directly in render loop */ },
      spiro3dAngleInc1: _value => { /* read from controls.value directly in render loop */ },
      spiro3dAngleInc2: _value => { /* read from controls.value directly in render loop */ },
      spiro3dAngleInc3: _value => { /* read from controls.value directly in render loop */ },
      spiro3dAngle1Drift: _value => { /* read from controls.value directly in render loop */ },
      spiro3dAngle2Drift: _value => { /* read from controls.value directly in render loop */ },
      spiro3dAngle3Drift: _value => { /* read from controls.value directly in render loop */ },
      particleCount: _value => {
        // Kill all live particles so stale ones don't linger when count shrinks
        for (const p of particlePool) p.birth = -999
      },
      particleLifetime: _value => { /* read directly in updateParticleSystem */ },
      particleSpawnRate: _value => { /* read directly in updateParticleSystem */ },
      particleSize: _value => { /* baked into p.baseSize at spawn in updateParticleSystem */ },
      particleSpeed: _value => { /* read directly in updateParticleSystem */ },
      particleColorVariance: _value => { /* read directly in updateParticleSystem */ },
      particleSizeVariance: _value => { /* baked into p.baseSize at spawn in updateParticleSystem */ },
      particleAudioEnabled: _value => { /* read directly in updateParticleSystem */ },
      particleAudioBirthGain: _value => { /* read directly in updateParticleSystem */ },
      particleAudioBirthDecay: _value => { /* read directly in updateParticleSystem */ },
      particleAudioPulseGain: _value => { /* read directly in updateParticleSystem */ },
      particleTurbFriction: _value => { /* read directly in updateParticleSystem */ },
      particleTurbFrequency: _value => { /* read directly in updateParticleSystem */ },
      particleTurbAmplitude: _value => { /* read directly in updateParticleSystem */ },
      particleTurbOctaves: _value => { /* read directly in updateParticleSystem */ },
      particleTurbLacunarity: _value => { /* read directly in updateParticleSystem */ },
      particleTurbGain: _value => { /* read directly in updateParticleSystem */ },
      bloomEnabled: value => {
        const enabled = value as boolean
        if (seedBloomPassRef.value) seedBloomPassRef.value.enabled = enabled
        if (bloomAlphaRestorePassRef.value) bloomAlphaRestorePassRef.value.enabled = enabled
      },
      particleBloomThreshold: value => {
        if (bloomFx.value) bloomFx.value.luminanceMaterial.threshold = value as number
      },
      particleBloomStrength: value => {
        if (bloomFx.value) bloomFx.value.intensity = value as number
      },
      particleBloomRadius: value => {
        if (bloomFx.value) bloomFx.value.mipmapBlurPass.radius = value as number
      },

      // Envelope controls (ambient rotation per gesture element)
      env0AmbientRotation: value => {
        emit('ambientRotationChanged', 'gesture-1', value)
      },
      env0ScaleX: value => {
        emit('scaleChanged', 'gesture-1', 'x', value)
      },
      env0ScaleY: value => {
        emit('scaleChanged', 'gesture-1', 'y', value)
      },
      env1AmbientRotation: value => {
        emit('ambientRotationChanged', 'gesture-2', value)
      },
      env1ScaleX: value => {
        emit('scaleChanged', 'gesture-2', 'x', value)
      },
      env1ScaleY: value => {
        emit('scaleChanged', 'gesture-2', 'y', value)
      },

      // Envelope transform sliders
      // These emit events to App.vue → AffineGesture AND directly update the
      // transforms map so the canvas updates immediately (the roundtrip through
      // AffineGesture.emitTransform will reconcile on the next frame).
      env0Rotation: value => {
        if (value === 'trackball-reset') {
          emit('trackballReset', 'env0')
        } else {
          const t = transforms.get('gesture-1')
          if (t) t.rotate = value
          emit('rotationChanged', 'gesture-1', value)
        }
      },
      env0Scale: value => {
        const t = transforms.get('gesture-1')
        if (t) t.scale = value
        emit('uniformScaleChanged', 'gesture-1', value)
      },
      env0PositionX: value => {
        const t = transforms.get('gesture-1')
        if (t) t.translateX = value
        emit('positionXChanged', 'gesture-1', value)
      },
      env0PositionY: value => {
        const t = transforms.get('gesture-1')
        if (t) t.translateY = value
        emit('positionYChanged', 'gesture-1', value)
      },
      env1Rotation: value => {
        if (value === 'trackball-reset') {
          emit('trackballReset', 'env1')
        } else {
          const t = transforms.get('gesture-2')
          if (t) t.rotate = value
          emit('rotationChanged', 'gesture-2', value)
        }
      },
      env1Scale: value => {
        const t = transforms.get('gesture-2')
        if (t) t.scale = value
        emit('uniformScaleChanged', 'gesture-2', value)
      },
      env1PositionX: value => {
        const t = transforms.get('gesture-2')
        if (t) t.translateX = value
        emit('positionXChanged', 'gesture-2', value)
      },
      env1PositionY: value => {
        const t = transforms.get('gesture-2')
        if (t) t.translateY = value
        emit('positionYChanged', 'gesture-2', value)
      },
      spiro3dTrackballReset: () => emit('trackballReset', 'spiro3d'),

      // Global envelope controls
      driftFriction: value => {
        emit('driftFrictionChanged', value)
      },
      bounceRadius: value => {
        emit('bounceRadiusChanged', value)
      },

      // Beat sync controls
      beatSyncEnabled: value => {
        emit('beatSyncEnabledChanged', value)
      },
      beatsPerAdvance: value => {
        emit('beatsPerAdvanceChanged', value)
      },
      beatThreshold: value => {
        emit('beatThresholdChanged', value)
      },
      transitionTime: value => {
        emit('transitionTimeChanged', value)
      },
      fftSize: value => {
        if (localAnalyser.value) localAnalyser.value.fftSize = value as number
        emit('fftSizeChanged', value as number)
      },
      bpmDisplay: value => {
        if (value === -1) {
          // Tap tempo button pressed
          emit('tapTempo')
        } else if (value > 0) {
          // Manual BPM slider set
          emit('manualBpmSet', value)
        }
      },

      // Strobe guard toggle
      strobeGuardEnabled: (value: boolean) => {
        strobeGuardSetEnabled(value)
      },

      // Auto iris (for snapshot loading)
      autoIrisEnabled: (value: boolean) => {
        autoIris.setEnabled(value)
      },
      autoIrisTarget: (value: number) => {
        autoIris.setTargetLuminance(value)
      },

      // Toggle between plane and GLB geometry for env0 (gesture-1)
      env0UseGLB: value => {
        const plane = feedbackPlanes.value.get('gesture-1')
        if (!plane) return

        const geometry =
          value && glbGeometry.value
            ? glbGeometry.value
            : planeGeometry.value || new THREE.PlaneGeometry(1024, 1024, 2, 2)
        const hasMorphTargets =
          value && glbGeometry.value && glbMorphTargetNames.value.length > 0
        console.log('Toggling env0 GLB geometry:', { value, hasMorphTargets })

        plane.geometry = geometry
        const material = plane.material as THREE.ShaderMaterial

        if (value && useUVDebugTexture.value && uvDebugTexture.value) {
          material.uniforms.map.value = uvDebugTexture.value
        } else {
          material.uniforms.map.value =
            currentReadBuffer.value === 'A'
              ? fbRenderTargetA.value!.texture
              : fbRenderTargetB.value!.texture
        }
        material.needsUpdate = true

        if (hasMorphTargets) {
          plane.morphTargetInfluences = [...glbMorphTargetInfluences.value.env0]
        } else {
          plane.morphTargetInfluences = []
        }
      },

      // Toggle between plane and GLB geometry for env1 (gesture-2)
      env1UseGLB: value => {
        const plane = feedbackPlanes.value.get('gesture-2')
        if (!plane) return

        const geometry =
          value && glbGeometry.value
            ? glbGeometry.value
            : planeGeometry.value || new THREE.PlaneGeometry(1024, 1024, 2, 2)
        const hasMorphTargets =
          value && glbGeometry.value && glbMorphTargetNames.value.length > 0
        console.log('Toggling env1 GLB geometry:', { value, hasMorphTargets })

        plane.geometry = geometry
        const material = plane.material as THREE.ShaderMaterial

        if (value && useUVDebugTexture.value && uvDebugTexture.value) {
          material.uniforms.map.value = uvDebugTexture.value
        } else {
          material.uniforms.map.value =
            currentReadBuffer.value === 'A'
              ? fbRenderTargetA.value!.texture
              : fbRenderTargetB.value!.texture
        }
        material.needsUpdate = true

        if (hasMorphTargets) {
          plane.morphTargetInfluences = [...glbMorphTargetInfluences.value.env1]
        } else {
          plane.morphTargetInfluences = []
        }
      },
    },
    props.availableCameras,
    props.currentCameraId,
    props.availableAudioInputs,
    props.currentAudioInputId,
    () => emit('aboutClicked'),
    props.isPartyMode,
    props.onJoinParty,
  )

  // Re-trigger seed image load if preset is set but mesh doesn't exist yet.
  // Guards against the race where applyGUIControls fires before storedCallbacks is ready.
  const _seedPreset = controls.value.seedImagePreset
  if (_seedPreset && _seedPreset !== 'webcam' && !seedImageMesh.value) {
    loadSeedImage(`${import.meta.env.BASE_URL}assets/images/seedimages/${_seedPreset}`)
  } else if (controls.value.seedImageUrl && !seedImageMesh.value && !_seedPreset) {
    loadSeedImage(controls.value.seedImageUrl)
  }

  // Re-setup shape key sliders if GLB was already loaded (handles GUI rebuild case)
  if (glbMorphTargetNames.value.length > 0) {
    console.log('Re-setting up shape key sliders after GUI rebuild')
    setupShapeKeySliders(
      'env0',
      glbMorphTargetNames.value,
      createShapeKeyCallback('env0', 'gesture-1'),
    )
    setupShapeKeySliders(
      'env1',
      glbMorphTargetNames.value,
      createShapeKeyCallback('env1', 'gesture-2'),
    )
  }
}

const animate = () => {
  const _animStart = performance.now()
  // Delta factor normalised to 60 fps, capped to 3 frames to handle tab freezes
  const _dt = _prevFrameTime > 0 ? Math.min((_animStart - _prevFrameTime) / (1000 / 60), 3) : 1
  _prevFrameTime = _animStart
  animationId = requestAnimationFrame(animate)

  if (
    !seedScene.value ||
    !feedbackScene.value ||
    !camera.value ||
    !renderer.value ||
    !fbRenderTargetA.value ||
    !fbRenderTargetB.value
  ) {
    if (controls.value.showEvents) {
      console.log('⚠️ Animate loop missing required refs', {
        seedScene: !!seedScene.value,
        feedbackScene: !!feedbackScene.value,
        camera: !!camera.value,
        renderer: !!renderer.value,
        fbRenderTargetA: !!fbRenderTargetA.value,
        fbRenderTargetB: !!fbRenderTargetB.value,
      })
    }
    return
  }

  // Apply trackball momentum (when not dragging)
  if (
    !trackballState.isDragging &&
    (Math.abs(trackballState.velocityX) > trackballState.minVelocity ||
      Math.abs(trackballState.velocityY) > trackballState.minVelocity)
  ) {
    const envId = trackballState.activeEnvId

    // Create rotation quaternions from velocity
    const rotX = new THREE.Quaternion()
    const rotY = new THREE.Quaternion()
    rotY.setFromAxisAngle(
      new THREE.Vector3(0, 1, 0),
      trackballState.velocityX * trackballState.sensitivity,
    )
    rotX.setFromAxisAngle(
      new THREE.Vector3(1, 0, 0),
      trackballState.velocityY * trackballState.sensitivity,
    )

    // Apply rotation
    const currentRotation = glbRotations[envId].clone()
    glbRotations[envId].copy(rotY.multiply(rotX).multiply(currentRotation))

    // Apply friction decay using driftFriction control (0 = no friction, 1 = max friction)
    const frictionMultiplier = 1 - controls.value.driftFriction
    trackballState.velocityX *= frictionMultiplier
    trackballState.velocityY *= frictionMultiplier

    // Stop if below threshold
    if (Math.abs(trackballState.velocityX) < trackballState.minVelocity)
      trackballState.velocityX = 0
    if (Math.abs(trackballState.velocityY) < trackballState.minVelocity)
      trackballState.velocityY = 0

    // Broadcast position during inertia so remote clients stay in sync
    props.broadcastTrackball?.(envId, {
      rotation: { x: glbRotations[envId].x, y: glbRotations[envId].y, z: glbRotations[envId].z, w: glbRotations[envId].w },
      velocityX: 0,
      velocityY: 0,
    })
  }

  // Apply remote SLERP targets — smooths out network timing jitter on receiving clients.
  // Skipped while the local user is dragging that envelope (local input takes priority).
  for (const envId of ['env0', 'env1', 'spiro3d'] as const) {
    const rt = remoteTrackballTargets[envId]
    if (!rt.active) continue
    if (trackballState.isDragging && trackballState.activeEnvId === envId) continue
    // Scale the catch-up factor by _dt so convergence speed is per-second, not
    // per-frame — otherwise a lower-fps mirroring client perpetually lags further
    // behind a fast-updating remote target (arriving every ~16ms) and the
    // intermittent larger corrections show up as stutter during active drag.
    glbRotations[envId].slerp(rt.targetQuat, Math.min(1, 0.25 * _dt))
    if (glbRotations[envId].angleTo(rt.targetQuat) < 0.0005) {
      glbRotations[envId].copy(rt.targetQuat)
      rt.active = false
      // Settled at the synced target — re-anchor drift here so it starts from the
      // precise final rotation rather than wherever the SLERP was mid-converge.
      reanchorDrift(envId)
    }
  }

  // Apply quaternion drift for each envelope (continuous rotation) — computed
  // analytically from the drift anchor + elapsed wall-clock time (see
  // reanchorDrift/glbDriftAnchor* above) rather than accumulated per-frame, so
  // party clients stay in lockstep regardless of frame rate or floating-point
  // accumulation differences.
  const applyQuatDrift = (envId: RotatableId) => {
    if (glbDriftSpeed[envId] === 0) return
    const elapsedSec = (performance.now() - glbDriftAnchorTime[envId]) / 1000
    _scratchDriftQuat.setFromAxisAngle(glbDriftAxis[envId], glbDriftSpeed[envId] * elapsedSec)
    glbRotations[envId].copy(_scratchDriftQuat.multiply(glbDriftAnchorQuat[envId]))
  }

  // Apply quaternion transitions (slerp interpolation for smooth snapshot loading)
  const now = performance.now()
  const applyQuatTransition = (envId: RotatableId) => {
    const transition = quatTransitions[envId]
    if (!transition.active) return

    const elapsed = now - transition.startTime
    const progress = Math.min(elapsed / transition.duration, 1)

    // Use smooth easing (ease-in-out)
    const eased = progress < 0.5
      ? 2 * progress * progress
      : 1 - Math.pow(-2 * progress + 2, 2) / 2

    // Accumulate live drift on top of the slerp base, using the *current*
    // (still-tweening) drift control values — so the drift rate ramps
    // smoothly from its pre-transition value toward the snapshot's value
    // over the course of the transition.
    const driftKeyX = envId === 'env0' ? 'env0QuatDriftX' : envId === 'env1' ? 'env1QuatDriftX' : 'spiro3dQuatDriftX'
    const driftKeyY = envId === 'env0' ? 'env0QuatDriftY' : envId === 'env1' ? 'env1QuatDriftY' : 'spiro3dQuatDriftY'
    const vx = (controls.value[driftKeyX] as number) * 60
    const vy = (controls.value[driftKeyY] as number) * 60
    const speed = Math.hypot(vx, vy)
    if (speed > 1e-9) {
      _scratchTransitionAxis.set(vx, vy, 0).normalize()
      _scratchTransitionDelta.setFromAxisAngle(_scratchTransitionAxis, speed * (_dt / 60))
      transitionDriftQuat[envId].premultiply(_scratchTransitionDelta)
    }

    // Slerp between start and target quaternions, then layer the
    // accumulated transition drift on top
    _scratchTransitionBase.slerpQuaternions(
      transition.startQuat,
      transition.targetQuat,
      eased,
    )
    glbRotations[envId].copy(transitionDriftQuat[envId]).multiply(_scratchTransitionBase)

    // End transition when complete — re-anchor drift to the final
    // orientation (which already includes the accumulated transition
    // drift) and the now-settled drift rate, so motion continues without
    // a snap.
    if (progress >= 1) {
      transition.active = false
      reanchorDrift(envId)
    }
  }

  applyQuatTransition('env0')
  applyQuatTransition('env1')
  applyQuatTransition('spiro3d')

  // Apply quaternion drift (only when not transitioning/actively driven by trackball
  // input, to avoid interference). Without this guard, a remote SLERP target's nudge
  // toward the live dragger's rotation gets overwritten every frame by drift computed
  // from a stale anchor — causing visible bouncing between the two states on the
  // syncing client while the trackball is being dragged remotely.
  const isTrackballActive = (envId: RotatableId) =>
    remoteTrackballTargets[envId].active ||
    (trackballState.isDragging && trackballState.activeEnvId === envId)

  if (!quatTransitions.env0.active && !isTrackballActive('env0')) applyQuatDrift('env0')
  if (!quatTransitions.env1.active && !isTrackballActive('env1')) applyQuatDrift('env1')
  if (!quatTransitions.spiro3d.active && !isTrackballActive('spiro3d')) applyQuatDrift('spiro3d')

  if (waveLine.value) {
    const _is3dMode = controls.value.waveMode === 'spirowave3d' || controls.value.waveMode === 'spirowave3dplus'
    const baseQuat = _is3dMode ? glbRotations.spiro3d : _identityQuat
    const zRad = controls.value.waveRotation * Math.PI / 180
    _waveZQuat.setFromAxisAngle(_zAxis, zRad)
    waveLine.value.quaternion.multiplyQuaternions(baseQuat, _waveZQuat)
    const ws = controls.value.waveScale
    waveLine.value.scale.set(ws, ws, _is3dMode ? ws : 1)
  }

  // Audiomatic — audio-reactive transform modulation
  // If we are a listener (not host) and have fresh remote offsets, use those instead
  // of reading from the local analyser. Falls back to local after AUDIO_OFFSETS_TIMEOUT_MS.
  // localAnalyser (from a local video file) takes priority over the mic/peer analyser prop.
  const effectiveAnalyser = localAnalyser.value ?? props.analyser
  const t1Scales = transforms.get('gesture-1')
  const t2Scales = transforms.get('gesture-2')
  const _now = performance.now()
  const _useRemoteAudio = !_isAudioHost
    && _receivedAudioOffsets !== null
    && (_now - _lastReceivedAudioOffsetsMs) < AUDIO_OFFSETS_TIMEOUT_MS

  let audiomaticOffsets: Record<string, number>
  let controlOffsets: Record<string, number>

  if (_useRemoteAudio) {
    // Split received offsets into audiomatic (PARAM_KEYS / sk_*) vs control bindings
    audiomaticOffsets = {}
    controlOffsets = {}
    for (const [k, v] of Object.entries(_receivedAudioOffsets!)) {
      if (_audiomaticParamKeySet.has(k) || k.startsWith('sk_')) {
        audiomaticOffsets[k] = v
      } else {
        controlOffsets[k] = v
      }
    }
  } else {
    audiomaticOffsets = audiomatic.tick(effectiveAnalyser, {
      scale: t1Scales?.scale,
      scaleX: t1Scales?.scaleX,
      scaleY: t1Scales?.scaleY,
      scale2: t2Scales?.scale,
      scaleX2: t2Scales?.scaleX,
      scaleY2: t2Scales?.scaleY,
    }, shapeKeyValues.value)
    const midiAffineOffsets = audiomatic.tickMIDIAffine()
    if (Object.keys(midiAffineOffsets).length > 0) Object.assign(audiomaticOffsets, midiAffineOffsets)
    const midiShapeKeyOffsets = audiomatic.tickMIDIShapeKeys()
    if (Object.keys(midiShapeKeyOffsets).length > 0) Object.assign(audiomaticOffsets, midiShapeKeyOffsets)
    controlOffsets = audiomatic.tickControls(effectiveAnalyser)
    const midiOffsets = audiomatic.tickMIDI()
    if (Object.keys(midiOffsets).length > 0) Object.assign(controlOffsets, midiOffsets)
    // Boolean edge-trigger toggles — applied via applyGUIControls so callbacks fire
    for (const key of audiomatic.tickBooleans(effectiveAnalyser)) {
      const currentVal = (controls.value as Record<string, unknown>)[key]
      applyGUIControls({ [key]: !currentVal } as Partial<typeof controls.value>)
      props.broadcastControlChange?.(key, !currentVal, true)
    }
    // If hosting, broadcast combined offsets (throttled externally by caller)
    if (_isAudioHost && _broadcastAudioOffsets) {
      const _combined = { ...audiomaticOffsets, ...controlOffsets }
      if (Object.keys(_combined).length > 0) {
        _broadcastAudioOffsets(_combined)
      }
    }
  }

  if (Object.keys(audiomaticOffsets).length > 0) {
    // Affine offsets — emit to AffineGesture components via App.vue
    // so both CSS handles and Three.js transforms stay in sync
    const env0Offsets: Record<string, number> = {}
    if (audiomaticOffsets.env0Rotation) env0Offsets.rotate = audiomaticOffsets.env0Rotation
    if (audiomaticOffsets.env0Scale) env0Offsets.scale = audiomaticOffsets.env0Scale
    if (audiomaticOffsets.env0PositionX) env0Offsets.translateX = audiomaticOffsets.env0PositionX
    if (audiomaticOffsets.env0PositionY) env0Offsets.translateY = audiomaticOffsets.env0PositionY
    if (audiomaticOffsets.env0ScaleX) env0Offsets.scaleX = audiomaticOffsets.env0ScaleX
    if (audiomaticOffsets.env0ScaleY) env0Offsets.scaleY = audiomaticOffsets.env0ScaleY
    if (Object.keys(env0Offsets).length > 0) emit('audiomaticOffset', 'gesture-1', env0Offsets)

    const env1Offsets: Record<string, number> = {}
    if (audiomaticOffsets.env1Rotation) env1Offsets.rotate = audiomaticOffsets.env1Rotation
    if (audiomaticOffsets.env1Scale) env1Offsets.scale = audiomaticOffsets.env1Scale
    if (audiomaticOffsets.env1PositionX) env1Offsets.translateX = audiomaticOffsets.env1PositionX
    if (audiomaticOffsets.env1PositionY) env1Offsets.translateY = audiomaticOffsets.env1PositionY
    if (audiomaticOffsets.env1ScaleX) env1Offsets.scaleX = audiomaticOffsets.env1ScaleX
    if (audiomaticOffsets.env1ScaleY) env1Offsets.scaleY = audiomaticOffsets.env1ScaleY
    if (Object.keys(env1Offsets).length > 0) emit('audiomaticOffset', 'gesture-2', env1Offsets)

    // ZPosition — modify controls directly (FractalScene-internal, no gesture component)
    if (audiomaticOffsets.env0ZPosition) controls.value.env0ZPosition += audiomaticOffsets.env0ZPosition
    if (audiomaticOffsets.env1ZPosition) controls.value.env1ZPosition += audiomaticOffsets.env1ZPosition
    // Trackball X/Y — per-envelope quaternion impulse (FractalScene-internal)
    for (const envId of ['env0', 'env1'] as const) {
      const tbX = audiomaticOffsets[`${envId}TrackballX`] || 0
      const tbY = audiomaticOffsets[`${envId}TrackballY`] || 0
      if (tbX || tbY) {
        const rotY = new THREE.Quaternion()
        const rotX = new THREE.Quaternion()
        rotY.setFromAxisAngle(new THREE.Vector3(0, 1, 0), tbY)
        rotX.setFromAxisAngle(new THREE.Vector3(1, 0, 0), tbX)
        const currentRotation = glbRotations[envId].clone()
        glbRotations[envId].copy(rotY.multiply(rotX).multiply(currentRotation))
      }
    }

    // Shape key offsets — apply via morph targets + update shapeKeyValues + refresh sliders
    let shapeKeysChanged = false
    for (const envId of ['env0', 'env1'] as const) {
      const names = Object.keys(shapeKeyValues.value[envId])
      for (const name of names) {
        const bKey = shapeKeyBindingKey(envId, name)
        if (!(bKey in audiomaticOffsets)) continue
        shapeKeysChanged = true
        const index = names.indexOf(name)
        const newVal = Math.max(-1, Math.min(1, audiomaticOffsets[bKey]))
        // Always write the cumulative value so the slider reflects the actual driven position.
        // In delta mode newVal is already baseValue+offset (computed in useAudiomatic).
        shapeKeyValues.value[envId][name] = newVal
        const planeId = envId === 'env0' ? 'gesture-1' : 'gesture-2'
        const useGLB = envId === 'env0' ? controls.value.env0UseGLB : controls.value.env1UseGLB
        if (useGLB && index >= 0) {
          glbMorphTargetInfluences.value[envId][index] = newVal
          const plane = feedbackPlanes.value.get(planeId)
          if (plane?.morphTargetInfluences) {
            plane.morphTargetInfluences[index] = newVal
          }
        }
      }
    }
    if (shapeKeysChanged) updateShapeKeyDisplay()
  }

  // Apply audiomatic control bindings — must run BEFORE the spiromotion position
  // calculation below so updated values are used this frame.
  // controlOffsets is already populated above (local tick or remote audio path).
  if (Object.keys(controlOffsets).length > 0) {
    applyGUIControls(controlOffsets as Partial<typeof controls.value>)
    // In party mode (not receiving remote audio), broadcast driven values ~20fps so other
    // clients see the audiomatic-driven parameter changes without needing audio host mode.
    if (!_useRemoteAudio && props.broadcastControlChange) {
      const now = performance.now()
      if (now - _lastControlOffsetBroadcastMs >= 50) {
        _lastControlOffsetBroadcastMs = now
        const keys = Object.keys(controlOffsets)
        for (let i = 0; i < keys.length - 1; i++) {
          props.broadcastControlChange(keys[i], controlOffsets[keys[i]], false)
        }
        props.broadcastControlChange(keys[keys.length - 1], controlOffsets[keys[keys.length - 1]], true)
      }
    }
  }
  // Apply MIDI delta-mode control keys additively so per-frame drift accumulates on top.
  const midiCtrlDeltas = audiomatic.tickMIDIDelta()
  for (const [key, delta] of Object.entries(midiCtrlDeltas)) {
    ;(controls.value as unknown as Record<string, number>)[key] += delta
  }

  // Create video texture and videoMesh if they don't exist yet but video is ready
  if (!videoTexture.value && videoEl.value && seedScene.value) {
    if (videoEl.value.readyState >= videoEl.value.HAVE_CURRENT_DATA) {
      console.log('🎥 Video texture missing in animate loop, creating now')
      createOrUpdateVideoTexture()
    }
  }

  // Update video texture every frame
  if (videoTexture.value && videoEl.value) {
    if (videoEl.value.readyState >= videoEl.value.HAVE_CURRENT_DATA) {
      videoTexture.value.needsUpdate = true

      if (controls.value.showEvents && Math.random() < 0.01) {
        console.log('🎬 Video texture update:', {
          readyState: videoEl.value.readyState,
          textureExists: !!videoTexture.value,
          videoMeshHasTexture: !!(
            videoMesh.value?.material as THREE.ShaderMaterial
          )?.uniforms?.map?.value,
        })
      }
    }
  }

  // Seed luma preview: draw grayscale luma visualization while scrubbing
  const seedLumaPreview = getSeedLumaPreview()
  if (seedLumaPreview.scrubbing && seedLumaPreview.canvas && seedLumaPreview.ctx && videoEl.value && videoEl.value.readyState >= videoEl.value.HAVE_CURRENT_DATA) {
    if (!seedLumaOffscreen) {
      seedLumaOffscreen = document.createElement('canvas')
      seedLumaOffscreen.width = 160
      seedLumaOffscreen.height = 90
      seedLumaOffscreenCtx = seedLumaOffscreen.getContext('2d')!
    }
    seedLumaOffscreenCtx!.drawImage(videoEl.value, 0, 0, 160, 90)
    const imgData = seedLumaOffscreenCtx!.getImageData(0, 0, 160, 90)
    const d = imgData.data
    const gamma = controls.value.seedLumaGamma
    const invert = controls.value.seedLumaMaskInvert
    const blackPoint = controls.value.seedLumaBlackPoint
    const whitePoint = controls.value.seedLumaWhitePoint
    const range = Math.max(whitePoint - blackPoint, 0.001)
    const invGamma = gamma > 0 ? 1 / gamma : 0
    for (let i = 0; i < d.length; i += 4) {
      let luma = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255
      if (invert) luma = 1 - luma
      luma = Math.max(0, Math.min(1, (luma - blackPoint) / range))
      const mapped = gamma > 0 ? Math.pow(luma, invGamma) : 0
      const v = (mapped * 255) | 0
      d[i] = v; d[i + 1] = v; d[i + 2] = v; d[i + 3] = 255
    }
    seedLumaPreview.ctx.putImageData(imgData, 0, 0)
  }

  // Don't clear - we need autoClear=false for feedback effect
  // The clear was preventing videoMesh from rendering to fbBuffer


  // Spirowave: advance path buffer along its own spirograph
  if (controls.value.waveMode === 'spirowave' || controls.value.waveMode === 'spirowave3d' || controls.value.waveMode === 'spirowave3dplus') {
    const is3d = controls.value.waveMode === 'spirowave3d' || controls.value.waveMode === 'spirowave3dplus'
    const is3dplus = controls.value.waveMode === 'spirowave3dplus'
    // Scale per-frame drift accumulation by _dt so the rate of change is per-second,
    // not per-frame — otherwise clients at different frame rates drift apart in speed.
    let inc1Deg: number, inc2Deg: number, inc3Deg = 0
    let r1: number, r2: number, r3 = 0
    const _driftCubic = controls.value.spiroDriftCubic
    if (!is3d) {
      if (controls.value.spiroAngle1Drift !== 0) controls.value.spiroAngleInc1 += (_driftCubic ? Math.pow(controls.value.spiroAngle1Drift, 3) : controls.value.spiroAngle1Drift) * _dt
      if (controls.value.spiroAngle2Drift !== 0) controls.value.spiroAngleInc2 += (_driftCubic ? Math.pow(controls.value.spiroAngle2Drift, 3) : controls.value.spiroAngle2Drift) * _dt
      r1 = controls.value.spiroRadius1
      r2 = controls.value.spiroRadius2
      inc1Deg = controls.value.spiroAngleInc1
      inc2Deg = controls.value.spiroAngleInc2
    } else {
      if (controls.value.spiro3dAngle1Drift !== 0) controls.value.spiro3dAngleInc1 += (_driftCubic ? Math.pow(controls.value.spiro3dAngle1Drift, 3) : controls.value.spiro3dAngle1Drift) * _dt
      if (controls.value.spiro3dAngle2Drift !== 0) controls.value.spiro3dAngleInc2 += (_driftCubic ? Math.pow(controls.value.spiro3dAngle2Drift, 3) : controls.value.spiro3dAngle2Drift) * _dt
      if (controls.value.spiro3dAngle3Drift !== 0) controls.value.spiro3dAngleInc3 += (_driftCubic ? Math.pow(controls.value.spiro3dAngle3Drift, 3) : controls.value.spiro3dAngle3Drift) * _dt
      r1 = controls.value.spiro3dRadius1
      r2 = controls.value.spiro3dRadius2
      r3 = controls.value.spiro3dRadius3
      inc1Deg = controls.value.spiro3dAngleInc1
      inc2Deg = controls.value.spiro3dAngleInc2
      inc3Deg = controls.value.spiro3dAngleInc3
    }
    if (controls.value.spiroPhaseLock) {
      const quantum = 360 / Math.max(1, controls.value.spiroDrawCount)
      inc1Deg = Math.round(inc1Deg / quantum) * quantum
      inc2Deg = Math.round(inc2Deg / quantum) * quantum
      if (is3d) inc3Deg = Math.round(inc3Deg / quantum) * quantum
    }
    if (!is3d && controls.value.spiroAngleMult !== 1) {
      const m = controls.value.spiroAngleMult
      inc1Deg *= m; inc2Deg *= m
    }
    if (is3d && controls.value.spiro3dAngleMult !== 1) {
      const m = controls.value.spiro3dAngleMult
      inc1Deg *= m; inc2Deg *= m; inc3Deg *= m
    }
    const inc1 = inc1Deg * (Math.PI / 180)
    const inc2 = inc2Deg * (Math.PI / 180)
    const inc3 = inc3Deg * (Math.PI / 180)
    // Apply a slice of any pending remote phase correction this frame, spread evenly
    // over the next few frames so it blends into the normal per-frame advance instead
    // of appearing as a single discontinuous jump in the spiro path.
    if (!is3d) {
      spiroAngle1 = 0
      spiroAngle2 = 0
      spiroPoolWriteIdx = 0
      spiroPoolCount = 0
      spiroHueAccum = 0
      _spiroCorrectionFramesLeft = 0
    }
    if (is3d) {
      // Redraw the full shape from angle 0 every frame so the path is always a
      // complete, closed figure. Accumulated angles caused large frame-to-frame
      // jumps as old pool entries expired; resetting gives a stable static shape.
      spiro3dAngle1 = 0
      spiro3dAngle2 = 0
      spiro3dAngle3 = 0
      spiroPoolWriteIdx = 0
      spiroPoolCount = 0
      spiroHueAccum = 0
      _spiro3dCorrectionFramesLeft = 0
    }
    const maxLen = Math.min(
      controls.value.spiroDrawCount,
      SPIRO_POOL_MAX,
    )
    if (maxLen !== spiroPoolMaxLen) {
      spiroPoolWriteIdx = 0
      spiroPoolCount = 0
      spiroPoolMaxLen = maxLen
    }
    const hueIncPerPoint = controls.value.spiroHueCycle / Math.max(1, maxLen)
    // When pool is empty (just entered spirowave), backfill a full loop in one frame
    // so the wave renders immediately instead of staying circular while points accumulate.
    let iters: number
    if (spiroPoolCount === 0) {
      iters = maxLen
    } else {
      // Accumulate fractional steps scaled by _dt so the pool fills at a rate per
      // second (not per frame) — keeps spiral growth speed consistent across clients
      // running at different frame rates.
      spiroStepAccum += Math.max(0, controls.value.spiroDrawCount ?? 1) * _dt
      iters = Math.floor(spiroStepAccum)
      spiroStepAccum -= iters
    }
    for (let s = 0; s < iters; s++) {
      spiroHueAccum = (spiroHueAccum + hueIncPerPoint) % 1
      const slot = spiroPool[spiroPoolWriteIdx]
      if (!is3d) {
        spiroAngle1 += inc1
        spiroAngle2 += inc2
        slot.x = Math.cos(spiroAngle1) * r1 + Math.cos(spiroAngle2) * r2
        slot.y = Math.sin(spiroAngle1) * r1 + Math.sin(spiroAngle2) * r2
        slot.z = 0
      } else {
        spiro3dAngle1 += inc1
        spiro3dAngle2 += inc2
        spiro3dAngle3 += inc3
        if (is3dplus) {
          // Planar-sweep formula (sweetandfizzy spiro3D):
          // X1 = cos(a1)*r1 + cos(a2)*r2 + r3  (radial distance from Y-axis)
          // YY = sin(a1)*r1 + sin(a2)*r2        (height)
          // Then sweep around Y-axis by a3: XX=cos(a3)*X1, ZZ=sin(a3)*X1
          const X1 = Math.cos(spiro3dAngle1)*r1 + Math.cos(spiro3dAngle2)*r2 + r3
          slot.x = Math.cos(spiro3dAngle3) * X1
          slot.y = Math.sin(spiro3dAngle1)*r1 + Math.sin(spiro3dAngle2)*r2
          slot.z = Math.sin(spiro3dAngle3) * X1
        } else {
          // Nested rings: v3 (axis z, innermost) is rotated into the v2 ring (axis y),
          // their sum is rotated into the v1 ring (axis x). See plan for derivation.
          const cosA1 = Math.cos(spiro3dAngle1), sinA1 = Math.sin(spiro3dAngle1)
          const cosA2 = Math.cos(spiro3dAngle2), sinA2 = Math.sin(spiro3dAngle2)
          const cosA3 = Math.cos(spiro3dAngle3), sinA3 = Math.sin(spiro3dAngle3)
          // v3 = (r3*cosA3, r3*sinA3, 0); Ry(a2) * v3:
          const v3x = r3 * cosA3, v3y = r3 * sinA3, v3z = 0
          const ry_x = v3x * cosA2 + v3z * sinA2
          const ry_y = v3y
          const ry_z = -v3x * sinA2 + v3z * cosA2
          // + v2 = (r2*cosA2, 0, r2*sinA2)
          const tx = ry_x + r2 * cosA2
          const ty = ry_y
          const tz = ry_z + r2 * sinA2
          // Rx(a1) * (tx,ty,tz):
          const rx_x = tx
          const rx_y = ty * cosA1 - tz * sinA1
          const rx_z = ty * sinA1 + tz * cosA1
          // + v1 = (0, r1*cosA1, r1*sinA1)
          slot.x = rx_x
          slot.y = rx_y + r1 * cosA1
          slot.z = rx_z + r1 * sinA1
        }
      }
      slot.hue = spiroHueAccum
      spiroPoolWriteIdx = (spiroPoolWriteIdx + 1) % maxLen
      if (spiroPoolCount < maxLen) spiroPoolCount++
    }
  } else {
    if (spiroPoolCount > 0) { spiroPoolWriteIdx = 0; spiroPoolCount = 0 }
  }

  // Wave spiromotion: move wave center along its own independent spirograph
  if (controls.value.spiromotion && waveLine.value) {
    waveSpiromotionAngle1 += controls.value.waveSpiromotionSpeed1 * (Math.PI / 180) * _dt
    waveSpiromotionAngle2 += controls.value.waveSpiromotionSpeed2 * (Math.PI / 180) * _dt
    waveLine.value.position.x =
      Math.cos(waveSpiromotionAngle1) * controls.value.waveSpiromotionRadius1 +
      Math.cos(waveSpiromotionAngle2) * controls.value.waveSpiromotionRadius2
    waveLine.value.position.y =
      Math.sin(waveSpiromotionAngle1) * controls.value.waveSpiromotionRadius1 +
      Math.sin(waveSpiromotionAngle2) * controls.value.waveSpiromotionRadius2
  }

  // Particle spiromotion: advance emitter along its own independent spirograph
  if (controls.value.particlesSpiromotion) {
    particleSpiromotionAngle1 += controls.value.particleSpiromotionSpeed1 * (Math.PI / 180) * _dt
    particleSpiromotionAngle2 += controls.value.particleSpiromotionSpeed2 * (Math.PI / 180) * _dt
    particleSpiromotionX =
      Math.cos(particleSpiromotionAngle1) * controls.value.particleSpiromotionRadius1 +
      Math.cos(particleSpiromotionAngle2) * controls.value.particleSpiromotionRadius2
    particleSpiromotionY =
      Math.sin(particleSpiromotionAngle1) * controls.value.particleSpiromotionRadius1 +
      Math.sin(particleSpiromotionAngle2) * controls.value.particleSpiromotionRadius2
    // Lerp emitter from its current position (pointer) toward spiromotion orbit
    particleEmitterX += (particleSpiromotionX - particleEmitterX) * 0.05
    particleEmitterY += (particleSpiromotionY - particleEmitterY) * 0.05
  } else {
    // Keep emitter snapped to pointer so lerp starts correctly when spiromotion enables
    particleEmitterX = particlePointerX
    particleEmitterY = particlePointerY
  }

  // Particle system update (independent layer)
  if (controls.value.particlesVisible) {
    const _tps = performance.now()
    updateParticleSystem(performance.now() / 1000)
    const _tpe = performance.now() - _tps
    if (_tpe > 8) console.log(`[perf] updateParticleSystem spike: ${_tpe.toFixed(1)}ms`)
  }

  // Update waveform (always update — handles no-audio flat circle and geometry resize when audio arrives)
  if (waveGeometry.value) {
    const wave = makeWave()
    if (wave.positions.length === 0) {
      console.warn('makeWave returned empty vertices')
    }
    waveGeometry.value.setPositions(wave.positions)
    if (wave.colors.length > 0) {
      waveGeometry.value.setColors(wave.colors)
    }

    // Broadcast spiromotion and spirowave angles every ~100 ms so party clients stay in phase.
    // Only the elected sync driver broadcasts — otherwise every client's periodic correction
    // fights every other client's, causing visible stutter.
    if (_isSyncDriver && (controls.value.spiromotion || controls.value.particlesSpiromotion || controls.value.waveMode === 'spirowave' || controls.value.waveMode === 'spirowave3d' || controls.value.waveMode === 'spirowave3dplus')) {
      const _now = performance.now()
      if (_now - _lastSpiromotionBroadcast > 100) {
        if (controls.value.spiromotion) {
          props.broadcastControlChange?.('waveSpiromotionAngle1', waveSpiromotionAngle1, false)
          props.broadcastControlChange?.('waveSpiromotionAngle2', waveSpiromotionAngle2, true) // flush both
        }
        if (controls.value.particlesSpiromotion) {
          props.broadcastControlChange?.('particleSpiromotionAngle1', particleSpiromotionAngle1, false)
          props.broadcastControlChange?.('particleSpiromotionAngle2', particleSpiromotionAngle2, true) // flush both
        }
        if (controls.value.waveMode === 'spirowave') {
          // Add angle1 to pending without flushing, then angle2 flushes both in one message
          // so the receiver can do an atomic rewind using both values together
          props.broadcastControlChange?.('spiroAngle1', spiroAngle1, false)
          props.broadcastControlChange?.('spiroAngle2', spiroAngle2, true) // flush both
        }
        if (controls.value.waveMode === 'spirowave3d' || controls.value.waveMode === 'spirowave3dplus') {
          // Add angle1/angle2 to pending without flushing, then angle3 flushes all three
          // so the receiver can do an atomic rewind using all values together
          props.broadcastControlChange?.('spiro3dAngle1', spiro3dAngle1, false)
          props.broadcastControlChange?.('spiro3dAngle2', spiro3dAngle2, false)
          props.broadcastControlChange?.('spiro3dAngle3', spiro3dAngle3, true) // flush all
        }
        _lastSpiromotionBroadcast = _now
      }
    }

    // Apply hue drift — capped by hue cycling guard multiplier to stay below danger zone
    if (waveHueDrift.value !== 0) {
      waveHueShift.value += waveHueDrift.value * hueCyclingMultiplier
      if (waveHueShift.value > 1) waveHueShift.value -= 1
      if (waveHueShift.value < 0) waveHueShift.value += 1
    }

    // Broadcast accumulated hue-cycle offsets every ~500ms so party clients converge —
    // only the elected sync driver broadcasts, and receivers blend toward it
    // (lerpHueCorrection) rather than snapping, so the correction is invisible.
    // spiroHueAccum (per-point hue offset for the spirowave trail) drifts independently
    // of waveHueShift and was previously never synced — late joiners' spiro pools would
    // cycle through colors out of phase with the rest of the party indefinitely.
    {
      const _now = performance.now()
      if (_isSyncDriver && _now - _lastHueShiftBroadcast > 500) {
        if (waveHueDrift.value !== 0) {
          props.broadcastControlChange?.('waveHueShift', waveHueShift.value, true)
        }
        if ((controls.value.waveMode === 'spirowave' || controls.value.waveMode === 'spirowave3d' || controls.value.waveMode === 'spirowave3dplus') && (controls.value.spiroHueCycle ?? 0) !== 0) {
          props.broadcastControlChange?.('spiroHueAccum', spiroHueAccum, true)
        }
        _lastHueShiftBroadcast = _now
      }
    }

    // Drive colorize hue — optionally follows hue drift (replaces old uHueShift approach)
    const seedHue = controls.value.seedImageFollowHueDrift
      ? ((seedImageColorHue.value + waveHueShift.value) % 1 + 1) % 1
      : seedImageColorHue.value
    ;[videoMesh.value, seedImageMesh.value].forEach(mesh => {
      if (mesh) (mesh.material as THREE.ShaderMaterial).uniforms.uHue.value = seedHue
    })

    // When spirowave per-vertex hue is active, vertex colors carry all color info —
    // material color must be white so it doesn't multiply/tint them.
    // Otherwise set material color from wave color picker + drift.
    const effectiveWaveHue = ((waveColorHue.value + waveHueShift.value) % 1 + 1) % 1
    if (waveMaterial.value) {
      const useVertexHue = controls.value.spiroHueCycle !== 0 &&
        (controls.value.waveMode === 'spirowave' || controls.value.waveMode === 'spirowave3d' || controls.value.waveMode === 'spirowave3dplus' || controls.value.waveMode === 'trail')
      if (useVertexHue) {
        waveMaterial.value.color.set(0xffffff)
      } else {
        const color = new THREE.Color()
        color.setHSL(effectiveWaveHue, waveColorSat.value, waveColorLit.value)
        waveMaterial.value.color.setHex(color.getHex())
      }
    }

    // Debug log occasionally to check if wave is updating
    if (controls.value.showEvents && Math.random() < 0.01) {
      console.log('🌊 Wave updated, vertex count:', wave.positions.length / 3)
    }
  } else if (
    controls.value.showEvents &&
    Math.random() < 0.001 &&
    props.dataArray &&
    props.analyser
  ) {
    // Only warn if we have audio initialized but wave geometry missing
    // (reduces noise during initialization)
    console.warn('⚠️ Wave not updating (audio ready but no geometry):', {
      hasGeometry: !!waveGeometry.value,
      hasDataArray: !!props.dataArray,
      hasAnalyser: !!props.analyser,
    })
  }

  // Determine which buffer to read from and which to write to
  const readBuffer =
    currentReadBuffer.value === 'A'
      ? fbRenderTargetA.value
      : fbRenderTargetB.value
  const writeBuffer =
    currentReadBuffer.value === 'A'
      ? fbRenderTargetB.value
      : fbRenderTargetA.value

  // Update feedback plane materials to read from last frame's buffer BEFORE rendering
  // Per-envelope: skip if using UV debug texture for diagnosis
  feedbackPlanes.value.forEach((plane, id) => {
    const envUseGLB =
      id === 'gesture-1' ? controls.value.env0UseGLB : controls.value.env1UseGLB
    const skipFeedbackTexture =
      envUseGLB && useUVDebugTexture.value && uvDebugTexture.value
    if (!skipFeedbackTexture) {
      const material = plane.material as THREE.ShaderMaterial
      material.uniforms.map.value = readBuffer.texture
    }
  })

  // Ensure feedback planes exist for all tracked transforms — catches any race where
  // createFeedbackPlaneForTransform was called before feedbackScene/fbRenderTargetA were ready.
  for (const [id] of transforms) {
    if (!feedbackPlanes.value.has(id)) {
      createFeedbackPlaneForTransform(id)
    }
  }

  // Apply transforms to feedback planes
  // Scale factor: geometry is fixed at 1024 units, but canvas can be 1024 or 2048 pixels
  const geometrySize = 1024
  const translationScale = geometrySize / canvasSize.value.width

  transforms.forEach((transform, id) => {
    const plane = feedbackPlanes.value.get(id)
    if (!plane) return

    // Scale CSS pixel translations to Three.js units
    plane.position.x = transform.translateX * translationScale
    plane.position.y = -transform.translateY * translationScale
    // Apply Z position from GUI (env0 for gesture-1, env1 for gesture-2)
    const envUseGLB =
      id === 'gesture-1' ? controls.value.env0UseGLB : controls.value.env1UseGLB
    const zPosition =
      id === 'gesture-1'
        ? controls.value.env0ZPosition
        : controls.value.env1ZPosition
    plane.position.z = zPosition // Z position always functional
    // Set render order based on Z position - higher Z renders on top (depthTest is disabled)
    plane.renderOrder = Math.round(zPosition + 500)
    // Update depthWrite - false for proper 3D transparency, true for flat planes
    ;(plane.material as THREE.ShaderMaterial).depthWrite = !envUseGLB
    plane.scale.x = transform.scale * transform.scaleX * translationScale
    plane.scale.y = transform.scale * transform.scaleY * translationScale

    // Apply rotation - combine gesture rotation with 3D trackball rotation
    // Always use quaternion to preserve trackball state across mode changes
    const envId = id === 'gesture-1' ? 'env0' : 'env1'

    // Create quaternion for Z rotation from gesture (screen-space rotation)
    const zRotation = new THREE.Quaternion()
    zRotation.setFromAxisAngle(
      new THREE.Vector3(0, 0, 1),
      (-transform.rotate * Math.PI) / 180,
    )
    // Apply trackball first, then Z rotation in screen space
    // This makes affine transforms "wrap" the trackball - staying oblique to camera plane
    plane.quaternion.copy(zRotation).multiply(glbRotations[envId])

    // Add slight vertex jitter for visual interest (when enabled)
    if (controls.value.vertexJitterEnabled) {
      const geometry = plane.geometry as THREE.PlaneGeometry
      if (geometry.attributes.position.count > 4) {
        const positions = geometry.attributes.position.array as Float32Array
        const centerIdx = 4 * 3
        if (positions[centerIdx] !== undefined) {
          positions[centerIdx] += (Math.random() - 0.5) * 0.5
          positions[centerIdx + 1] += (Math.random() - 0.5) * 0.5
          geometry.attributes.position.needsUpdate = true
        }
      }
    }

    // Sync GUI sliders with current transform state
    // Modulo rotation to [-360, 360] keeping sign
    const modRotation = (deg: number) => {
      const m = deg % 360
      return m === 0 && deg !== 0 ? (deg > 0 ? 360 : -360) : m
    }
    if (id === 'gesture-1') {
      controls.value.env0Rotation = modRotation(transform.rotate)
      controls.value.env0Scale = transform.scale
      controls.value.env0PositionX = transform.translateX
      controls.value.env0PositionY = transform.translateY
    } else if (id === 'gesture-2') {
      controls.value.env1Rotation = modRotation(transform.rotate)
      controls.value.env1Scale = transform.scale
      controls.value.env1PositionX = transform.translateX
      controls.value.env1PositionY = transform.translateY
    }
  })

  // Debug: Log scene state once
  if (controls.value.showEvents && Math.random() < 0.01) {
    const seedMat = videoMesh.value?.material as THREE.ShaderMaterial
    console.log('Scene render debug:', {
      seedSceneChildren: seedScene.value.children.length,
      videoMeshVisible: videoMesh.value?.visible,
      videoMeshInScene: seedScene.value.children.includes(videoMesh.value!),
      videoMeshHasMap: !!seedMat?.uniforms?.map?.value,
      videoMeshOpacity: seedMat?.uniforms?.opacity?.value,
      videoMeshBlending: seedMat?.blending,
      videoMeshPosition: videoMesh.value?.position,
      waveInScene: waveLine.value
        ? seedScene.value.children.includes(waveLine.value)
        : false,
      wavePosition: waveLine.value?.position,
      videoReady: videoEl.value?.readyState,
      videoTextureExists: !!videoTexture.value,
      cameraZ: camera.value?.position.z,
    })
  }

  // Render with postprocessing using composer (matching Ember fbComposer)
  if (composer.value) {
    // Update the CopyPass to use the current write buffer
    if (saveTexPassRef.value && writeBuffer) {
      (saveTexPassRef.value as CopyPassWithRenderTarget).renderTarget = writeBuffer
    }

    // Point bloomAlphaRestoreEffect at the current writeBuffer (pre-bloom frame).
    // savetexpass (pass 3) wrote to writeBuffer just before bloom runs at pass 4.
    if (bloomAlphaRestoreFxRef.value && writeBuffer) {
      bloomAlphaRestoreFxRef.value.uniforms.get('preSeedTexture')!.value = writeBuffer.texture
    }

    // Seed image crossfade — update opacity uniforms each frame
    if (seedFadeState) {
      const _t = Math.min((performance.now() - seedFadeState.startTime) / seedFadeState.duration, 1)
      const _e = _t < 0.5 ? 2 * _t * _t : -1 + (4 - 2 * _t) * _t // ease-in-out quad
      if (seedFadeState.outgoingMesh) {
        ;(seedFadeState.outgoingMesh.material as THREE.ShaderMaterial).uniforms.opacity.value =
          seedFadeState.outgoingStartOpacity * (1 - _e)
      }
      if (seedFadeState.incomingMesh) {
        ;(seedFadeState.incomingMesh.material as THREE.ShaderMaterial).uniforms.opacity.value =
          seedFadeState.targetOpacity * _e
      }
      if (_t >= 1) finalizeSeedFade()
    }

    // Party sync color remap transition — eases all 14 numeric parameters
    if (palettePartyTransition && paletteRemapFx.value) {
      const elapsed = performance.now() - palettePartyTransition.startTime
      const progress = Math.min(elapsed / palettePartyTransition.durationMs, 1)
      const t = progress < 0.5 ? 2*progress*progress : -1+(4-2*progress)*progress
      const lerp = (a: number, b: number) => a + (b - a) * t
      const f = palettePartyTransition.from, to = palettePartyTransition.to
      /* eslint-disable @typescript-eslint/no-explicit-any */
      const pu = paletteRemapFx.value.uniforms as Map<string, any>
      pu.get('uPalA').value.set(lerp(f[0],to[0]), lerp(f[1],to[1]), lerp(f[2],to[2]))
      pu.get('uPalB').value.set(lerp(f[3],to[3]), lerp(f[4],to[4]), lerp(f[5],to[5]))
      pu.get('uPalC').value.set(lerp(f[6],to[6]), lerp(f[7],to[7]), lerp(f[8],to[8]))
      pu.get('uPalD').value.set(lerp(f[9],to[9]), lerp(f[10],to[10]), lerp(f[11],to[11]))
      /* eslint-enable @typescript-eslint/no-explicit-any */
      // Blend: skip if enable/disable fade is running (it owns blend)
      if (!paletteEnableTransition) {
        const blend = lerp(f[12], to[12])
        controls.value.paletteBlend = blend
        /* eslint-disable @typescript-eslint/no-explicit-any */
        ;(paletteRemapFx.value.uniforms as Map<string, any>).get('uBlend').value = blend
        /* eslint-enable @typescript-eslint/no-explicit-any */
      }
      const hueOffset = lerp(f[13], to[13])
      controls.value.paletteHueOffset = hueOffset
      /* eslint-disable @typescript-eslint/no-explicit-any */
      ;(paletteRemapFx.value.uniforms as Map<string, any>).get('uHueOffset').value = hueOffset
      /* eslint-enable @typescript-eslint/no-explicit-any */
      // Keep controls.value in sync so .listen() sliders track the animation
      controls.value.paletteAr = lerp(f[0],to[0]); controls.value.paletteAg = lerp(f[1],to[1]); controls.value.paletteAb = lerp(f[2],to[2])
      controls.value.paletteBr = lerp(f[3],to[3]); controls.value.paletteBg = lerp(f[4],to[4]); controls.value.paletteBb = lerp(f[5],to[5])
      controls.value.paletteCr = lerp(f[6],to[6]); controls.value.paletteCg = lerp(f[7],to[7]); controls.value.paletteCb = lerp(f[8],to[8])
      controls.value.paletteDr = lerp(f[9],to[9]); controls.value.paletteDg = lerp(f[10],to[10]); controls.value.paletteDb = lerp(f[11],to[11])
      if (progress >= 1) palettePartyTransition = null
    }

    // Palette enable/disable blend fade
    if (paletteEnableTransition && paletteRemapFx.value) {
      const elapsed = performance.now() - paletteEnableTransition.startTime
      const progress = Math.min(elapsed / paletteEnableTransition.durationMs, 1)
      const t = progress < 0.5 ? 2*progress*progress : -1+(4-2*progress)*progress
      const blend = paletteEnableTransition.from + (paletteEnableTransition.to - paletteEnableTransition.from) * t
      controls.value.paletteBlend = blend
      /* eslint-disable @typescript-eslint/no-explicit-any */
      ;(paletteRemapFx.value.uniforms as Map<string, any>).get('uBlend').value = blend
      /* eslint-enable @typescript-eslint/no-explicit-any */
      if (progress >= 1) {
        if (!paletteEnableTransition.enabling) {
          // Fade-out complete: disable pass and restore blend to saved value
          if (paletteRemapPassRef.value) paletteRemapPassRef.value.enabled = false
          controls.value.paletteBlend = paletteEnableTransition.savedBlend
          /* eslint-disable @typescript-eslint/no-explicit-any */
          ;(paletteRemapFx.value.uniforms as Map<string, any>).get('uBlend').value = paletteEnableTransition.savedBlend
          /* eslint-enable @typescript-eslint/no-explicit-any */
        }
        paletteEnableTransition = null
      }
    }

    // Palette hue offset drift — wraps 0-1 each frame
    if (controls.value.paletteHueOffsetDrift !== 0) {
      const next = ((controls.value.paletteHueOffset + controls.value.paletteHueOffsetDrift) % 1 + 1) % 1
      controls.value.paletteHueOffset = next
      /* eslint-disable @typescript-eslint/no-explicit-any */
      if (paletteRemapFx.value) (paletteRemapFx.value.uniforms as Map<string, any>).get('uHueOffset').value = next
      /* eslint-enable @typescript-eslint/no-explicit-any */
    }

    // Render everything through the composer (writes to paletteSourceRT)
    const _tcr = performance.now()
    composer.value.render()
    const _tcre = performance.now() - _tcr
    if (_tcre > 8) console.log(`[perf] composer.render spike: ${_tcre.toFixed(1)}ms`)
  } else {
    if (controls.value.showEvents) {
      console.log('⚠️ Composer not available, using fallback rendering')
    }
    // Fallback if composer not ready - render both scenes
    renderer.value.setRenderTarget(writeBuffer)
    renderer.value.clear()
    renderer.value.render(seedScene.value, camera.value)
    renderer.value.clearDepth() // Clear depth buffer but keep color
    renderer.value.render(feedbackScene.value, camera.value)

    renderer.value.setRenderTarget(null)
    renderer.value.clear()
    renderer.value.render(seedScene.value, camera.value)
    renderer.value.clearDepth()
    renderer.value.render(feedbackScene.value, camera.value)
  }

  // Strobe guard: analyze frame luminance + hue cycling and attenuate if needed
  const strobeState = strobeGuardAnalyze()
  const gridData = strobeGuardGetGrid()
  updateStrobeGuardDisplay(gridData.luminance, gridData.gridSize, strobeState.avgDelta, strobeState.exposure, strobeState.hueCyclingHz)

  // Hue cycling guard: store multiplier (used for feedback hue attenuation).
  hueCyclingMultiplier = controls.value.strobeGuardHueEnabled ? strobeState.hueCyclingMultiplier : 1.0
  if (controls.value.strobeGuardHueEnabled && strobeState.hueCyclingMultiplier < 1.0 && controls.value.showEvents && Math.random() < 0.05) {
    console.warn(`⚠️ Hue cycling guard: ${strobeState.hueCyclingHz.toFixed(1)} Hz, culprit=feedback hue compounding, multiplier=${strobeState.hueCyclingMultiplier.toFixed(3)}`)
  }

  // Feedback hue: attenuate per-pass hue rotation only when hue guard is enabled
  const feedbackMultiplier = controls.value.strobeGuardHueEnabled ? strobeState.feedbackHueCyclingMultiplier : 1.0
  const effectiveFbHue = userFbHue * feedbackMultiplier
  feedbackMaterials.value.forEach(mat => {
    mat.uniforms.hue.value = effectiveFbHue
  })
  // Show attenuated value on slider; color it red when guard is active
  const fbHueAttenuating = controls.value.strobeGuardHueEnabled && strobeState.feedbackHueCyclingMultiplier < 1.0
  controls.value.fbHue = effectiveFbHue
  setFbHueAttenuating(fbHueAttenuating)

  // Feedback opacity: no attenuation
  feedbackMaterials.value.forEach(mat => {
    mat.uniforms.opacity.value = controls.value.feedbackopacity
  })

  // Update strobe guard readouts for attenuated values
  controls.value.strobeGuardEffectiveHueDrift = waveHueDrift.value * hueCyclingMultiplier
  controls.value.strobeGuardEffectiveFbHue = Math.round(effectiveFbHue * 1000) / 1000
  controls.value.strobeGuardEffectiveFeedbackOpacity = controls.value.feedbackopacity

  // Auto iris: adjust gamma to maintain target luminance
  autoIris.analyzeFrame(gridData.luminance, gridData.gridSize)
  updateAutoIrisDisplay(autoIris.getGamma())

  // Exposure attenuation disabled for isolation testing — auto iris only
  if (strobeGammaFx.value) {
    strobeGammaFx.value.uniforms.get('gamma')!.value = autoIris.getGamma()
  }

  // FPS monitor — exponential moving average
  const fpsNow = performance.now()
  if (fpsLastTime > 0) {
    const instant = 1000 / (fpsNow - fpsLastTime)
    fpsSmoothed = fpsSmoothed === 0 ? instant : fpsSmoothed * 0.9 + instant * 0.1
    controls.value.fps = Math.round(fpsSmoothed)
  }
  fpsLastTime = fpsNow

  // Resolve any pending capture requests with the freshly-rendered canvas
  flushCaptures()
  // Post-render hook (recording compositing runs here, after frame is complete)
  if (postRenderCallback) postRenderCallback()

  // Swap buffers for next frame - writeBuffer becomes readBuffer next frame
  currentReadBuffer.value = currentReadBuffer.value === 'A' ? 'B' : 'A'

  const _animTotal = performance.now() - _animStart
  if (_animTotal > 10) console.log(`[perf] LONG FRAME: ${_animTotal.toFixed(1)}ms total`)
}

// Request a canvas capture synchronized with the render loop.
// Returns a 100x100 PNG data URL captured immediately after compositing.
const requestCapture = (): Promise<string | null> => {
  return new Promise(resolve => {
    pendingCaptures.push(resolve)
  })
}

// Flush pending capture callbacks (called right after render)
const flushCaptures = () => {
  if (pendingCaptures.length === 0) return
  const callbacks = pendingCaptures.splice(0)
  if (!canvasEl.value) {
    callbacks.forEach(cb => cb(null))
    return
  }
  const thumbCanvas = document.createElement('canvas')
  thumbCanvas.width = 100
  thumbCanvas.height = 100
  const ctx = thumbCanvas.getContext('2d')
  if (!ctx) {
    callbacks.forEach(cb => cb(null))
    return
  }
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(canvasEl.value, 0, 0, 100, 100)
  const dataUrl = thumbCanvas.toDataURL('image/png')
  callbacks.forEach(cb => cb(dataUrl))
}

// Update ambient rotation GUI control from external source (e.g., gesture drift)
const updateAmbientRotation = (id: string, rate: number) => {
  if (id === 'gesture-1') {
    updateControl('env0AmbientRotation', rate)
  } else if (id === 'gesture-2') {
    updateControl('env1AmbientRotation', rate)
  }
}

// Update scale GUI controls from external source (e.g., gesture)
const updateScale = (id: string, scaleX: number, scaleY: number) => {
  if (id === 'gesture-1') {
    updateControl('env0ScaleX', scaleX)
    updateControl('env0ScaleY', scaleY)
  } else if (id === 'gesture-2') {
    updateControl('env1ScaleX', scaleX)
    updateControl('env1ScaleY', scaleY)
  }
}

// Apply GUI controls with optional animation
const applyGUIControls = (
  newControls: Partial<typeof controls.value>,
  animate = false,
  fromRemote = false,
) => {
  const _t0 = performance.now()

  // Set flag to prevent broadcasting when applying remote changes
  if (fromRemote) {
    isApplyingRemoteChanges = true
  }

  // Update control values
  Object.entries(newControls).forEach(([key, value]) => {
    if (key in controls.value) {
      ;(controls.value as any)[key] = value
    }
  })

  // Update dat.gui display to reflect new values — skip for high-frequency
  // sync-only angle updates, which would otherwise force a whole-tree dat.gui
  // DOM refresh ~10x/sec and cause visible stutter.
  const _t1 = performance.now()
  const keys = Object.keys(newControls)
  const isSyncOnly = keys.length > 0 && keys.every(k => SYNC_ONLY_CONTROL_KEYS.has(k))
  if (!isSyncOnly) updateGUIDisplay()
  const _t2 = performance.now()

  // Trigger callbacks to actually apply the values to the scene
  // (onChange handlers don't fire when values are set programmatically)
  triggerCallbacks(newControls)
  const _t3 = performance.now()

  if (_t3 - _t0 > 3) {
    console.log(`[perf] applyGUIControls total=${(_t3-_t0).toFixed(1)}ms  updateGUIDisplay=${(_t2-_t1).toFixed(1)}ms  triggerCallbacks=${(_t3-_t2).toFixed(1)}ms  keys=${JSON.stringify(Object.keys(newControls))}`)
  }

  // Reset flag
  if (fromRemote) {
    isApplyingRemoteChanges = false
  }
}

// Get current trackball state (for snapshot saving)
// Snapshot of "live" continuously-evolving state that isn't reliably reflected in
// controls.value (or may be mid-snapshot-transition and therefore stale in the
// server's persisted state). Used to answer a late-joiner's sync-request with the
// *current* values rather than whatever was last persisted.
const getLiveSyncControls = () => {
  return {
    ...controls.value,
    spiroAngle1,
    spiroAngle2,
    spiro3dAngle1,
    spiro3dAngle2,
    spiro3dAngle3,
    waveSpiromotionAngle1,
    waveSpiromotionAngle2,
    particleSpiromotionAngle1,
    particleSpiromotionAngle2,
    waveHueShift: waveHueShift.value,
    spiroHueAccum,
  }
}

// Directly set (snap) the continuously-accumulating "sync-only" values — hue shift and
// spiro/spiromotion angles — instead of going through applyGUIControls' triggerCallbacks,
// which applies these via lerpAngleCorrection/lerpHueCorrection (a small ~15% nudge meant
// for periodic in-party drift corrections). A late joiner starts these accumulators at 0,
// so a 15%-per-correction nudge towards the party's current value can take many seconds
// to converge — visible as a lasting color/angle mismatch. Used for one-time catch-up
// (full-state on join, sync-state response) where we want to land on the current value
// immediately.
const snapSyncAccumulators = (values: Record<string, unknown>) => {
  if (typeof values.waveHueShift === 'number') {
    waveHueShift.value = ((values.waveHueShift % 1) + 1) % 1
  }
  if (typeof values.waveSpiromotionAngle1 === 'number') waveSpiromotionAngle1 = values.waveSpiromotionAngle1
  if (typeof values.waveSpiromotionAngle2 === 'number') waveSpiromotionAngle2 = values.waveSpiromotionAngle2
  if (typeof values.particleSpiromotionAngle1 === 'number') particleSpiromotionAngle1 = values.particleSpiromotionAngle1
  if (typeof values.particleSpiromotionAngle2 === 'number') particleSpiromotionAngle2 = values.particleSpiromotionAngle2
  if (typeof values.spiroAngle1 === 'number') spiroAngle1 = values.spiroAngle1
  if (typeof values.spiroAngle2 === 'number') spiroAngle2 = values.spiroAngle2
  if (typeof values.spiro3dAngle1 === 'number') spiro3dAngle1 = values.spiro3dAngle1
  if (typeof values.spiro3dAngle2 === 'number') spiro3dAngle2 = values.spiro3dAngle2
  if (typeof values.spiro3dAngle3 === 'number') spiro3dAngle3 = values.spiro3dAngle3
  if (typeof values.spiroHueAccum === 'number') {
    spiroHueAccum = ((values.spiroHueAccum % 1) + 1) % 1
  }
}

const getTrackballState = () => {
  return {
    env0: {
      rotation: {
        x: glbRotations.env0.x,
        y: glbRotations.env0.y,
        z: glbRotations.env0.z,
        w: glbRotations.env0.w,
      },
      velocityX: trackballState.activeEnvId === 'env0' ? trackballState.velocityX : 0,
      velocityY: trackballState.activeEnvId === 'env0' ? trackballState.velocityY : 0,
    },
    env1: {
      rotation: {
        x: glbRotations.env1.x,
        y: glbRotations.env1.y,
        z: glbRotations.env1.z,
        w: glbRotations.env1.w,
      },
      velocityX: trackballState.activeEnvId === 'env1' ? trackballState.velocityX : 0,
      velocityY: trackballState.activeEnvId === 'env1' ? trackballState.velocityY : 0,
    },
  }
}

// Set trackball state (for snapshot loading)
// If duration > 0, animate the quaternion transition using slerp
const setTrackballState = (
  envId: RotatableId,
  state: { rotation: { x: number; y: number; z: number; w: number }; velocityX: number; velocityY: number },
  duration: number = 0,
  immediate: boolean = false,
) => {
  const targetQuat = new THREE.Quaternion(
    state.rotation.x,
    state.rotation.y,
    state.rotation.z,
    state.rotation.w,
  )

  if (duration > 0) {
    // Animated transition (snapshot load) — use existing slerp transition system
    const transition = quatTransitions[envId]
    transition.startQuat.copy(glbRotations[envId])
    transition.targetQuat.copy(targetQuat)
    transition.startTime = performance.now()
    transition.duration = duration
    transition.active = true
    transitionDriftQuat[envId].identity()
  } else if (!immediate && state.velocityX === 0 && state.velocityY === 0) {
    // Remote party update — feed SLERP target for smooth interpolation
    remoteTrackballTargets[envId].targetQuat.copy(targetQuat)
    remoteTrackballTargets[envId].active = true
  } else {
    // Local snapshot apply, explicit reset, or remote drag-end (final velocity) — immediate.
    // Cancel any pending SLERP so the render loop doesn't pull this back toward a stale
    // in-drag target on the next frame (which masked the post-release quat drift).
    glbRotations[envId].copy(targetQuat)
    remoteTrackballTargets[envId].active = false
    // Re-anchor drift to this rotation. If the corresponding env*QuatDriftX/Y broadcast
    // hasn't arrived yet, this leaves drift inert (speed unchanged) until that control
    // update's own watcher re-anchors with the correct rate — whichever arrives last
    // ends up with the correct anchor.
    reanchorDrift(envId)
  }
}

// Apply a remote trackball rotation + drift rate as of `elapsedMs` ago (full-state /
// snapshot catch-up for late joiners). Unlike setTrackballState, this computes the
// drift axis/speed directly from the supplied driftX/driftY (rather than reading
// controls.value, which may not be applied yet, and without depending on the
// env*QuatDriftX/Y watcher's reanchorDrift — avoiding an order-of-operations race)
// and immediately advances the rotation by the elapsed drift, so a late joiner lands
// on the party's *current* orientation instead of the orientation as of when this
// state was captured.
const applyRemoteTrackballSnapshot = (
  envId: 'env0' | 'env1',
  rotation: { x: number; y: number; z: number; w: number },
  driftX: number,
  driftY: number,
  elapsedMs: number,
) => {
  glbDriftAnchorQuat[envId].set(rotation.x, rotation.y, rotation.z, rotation.w)
  glbDriftAnchorTime[envId] = performance.now() - elapsedMs

  const vx = driftX * 60
  const vy = driftY * 60
  const speed = Math.hypot(vx, vy)
  if (speed > 1e-9) {
    glbDriftAxis[envId].set(vx, vy, 0).normalize()
    glbDriftSpeed[envId] = speed
  } else {
    glbDriftSpeed[envId] = 0
  }

  if (glbDriftSpeed[envId] > 0) {
    const elapsedSec = (performance.now() - glbDriftAnchorTime[envId]) / 1000
    _scratchDriftQuat.setFromAxisAngle(glbDriftAxis[envId], glbDriftSpeed[envId] * elapsedSec)
    glbRotations[envId].copy(_scratchDriftQuat.multiply(glbDriftAnchorQuat[envId]))
  } else {
    glbRotations[envId].copy(glbDriftAnchorQuat[envId])
  }
  remoteTrackballTargets[envId].active = false
}

defineExpose({
  loadLocalFile,
  localVideoAudioStream,
  updateTransform,
  rebuildGUI: setupGUICallbacks,
  setSnapshotTransitionDuration: (ms: number) => { currentSeedFadeDuration = ms },
  updateAmbientRotation,
  updateScale,
  canvasEl,
  controls,
  persistState,
  applyGUIControls,
  setSuppressPalettePartyTransition: (val: boolean) => { _suppressPalettePartyTransition = val },
  preloadSnapshot,
  getShapeKeyValues,
  setShapeKeyValues,
  getTrackballState,
  setTrackballState,
  applyRemoteTrackballSnapshot,
  getLiveSyncControls,
  snapSyncAccumulators,
  addTrailPoint,
  addTrailBreak,
  clearTrail,
  screenToWorld,
  flashBeatIndicator,
  requestCapture,
  selectEnvTab,
  getAudiomaticState: () => audiomatic.getState(),
  setAudiomaticState: (state: import('../composables/useAudiomatic').AudiomaticState | undefined) => audiomatic.setState(state),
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
  setParticlePointer,
  clearParticlePointer,
  closeAudiomaticPopup: () => amPopupRef.value?.close(),
  setPostRenderCallback: (cb: (() => void) | null) => { postRenderCallback = cb },
  // Spiromotion/spirowave sync driver
  setSyncDriver: (enabled: boolean) => { _isSyncDriver = enabled },
  // Audio host sync
  setAudioHost: (enabled: boolean) => { _isAudioHost = enabled },
  setRemoteAudioOffsets: (offsets: Record<string, number> | null) => {
    _receivedAudioOffsets = offsets
    if (offsets !== null) _lastReceivedAudioOffsetsMs = performance.now()
  },
  setBroadcastAudioOffsets: (fn: ((offsets: Record<string, number>) => void) | null) => {
    _broadcastAudioOffsets = fn
  },
})
</script>

<template>
  <!--
    Hidden video element used as source for Three.js VideoTexture.
    The webcam MediaStream is attached here, and Three.js creates a texture from it.
    This must remain hidden (display:none) - the actual rendering happens via videoMesh in the 3D scene.
  -->
  <video ref="videoEl" data-video-source autoplay playsinline muted style="display: none"></video>
  <canvas
    id="mix-canvas"
    ref="canvasEl"
    :width="canvasSize.width"
    :height="canvasSize.height"
  ></canvas>

  <ColorPickerPopup
    :model-value="controls.bgColor"
    :visible="showBgColorPicker"
    :initial-top="bgColorPickerTop"
    label="Background Color"
    @update:model-value="onBgColorPick"
    @close="showBgColorPicker = false"
  />
  <ColorPickerPopup
    :model-value="controls.waveColor"
    :visible="showWaveColorPicker"
    :initial-top="waveColorPickerTop"
    label="Wave Color"
    @update:model-value="onWaveColorPick"
    @close="showWaveColorPicker = false"
  />
  <ColorPickerPopup
    :model-value="controls.particleColor"
    :visible="showParticleColorPicker"
    :initial-top="particleColorPickerTop"
    label="Particle Color"
    @update:model-value="onParticleColorPick"
    @close="showParticleColorPicker = false"
  />
  <ColorPickerPopup
    :model-value="controls.seedImageColor"
    :visible="showSeedImageColorPicker"
    :initial-top="seedImageColorPickerTop"
    label="Seed Image Color"
    @update:model-value="onSeedImageColorPick"
    @close="showSeedImageColorPicker = false"
  />
  <ColorPickerPopup
    :model-value="controls.mixClearColor"
    :visible="showMixClearColorPicker"
    :initial-top="mixClearColorPickerTop"
    label="Clear Color"
    @update:model-value="onMixClearColorPick"
    @close="showMixClearColorPicker = false"
  />
  <AudiomaticPopup ref="amPopupRef" />
</template>

<style scoped>
/* Canvas styling in global CSS as #mix-canvas */
</style>
