<script setup lang="ts">
import { ref, reactive, computed, onMounted, watch, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import FractalScene from './components/FractalScene.vue'
import AffineGesture from './components/AffineGesture.vue'
import SnapshotPanel from './components/SnapshotPanel.vue'
import AboutOverlay from './components/AboutOverlay.vue'
import type { Transform } from './components/AffineGesture.vue'
import { parseShareURL, clearShareURL, type Snapshot } from './composables/useSnapshotDB'
import type { GUIControls } from './composables/useGUI'
import { hideAllTooltips, setOnEnvTabSelect, setDatGuiZone } from './composables/useGUI'
import { useMediaStream } from './composables/useMediaStream'
import { useWindowResize } from './composables/useWindowResize'
import { useBeatDetector } from './composables/useBeatDetector'
import type { ResizeType } from './composables/useWindowResize'
import { usePartySync, type PartySyncCallbacks, type SnapshotMetadata, type RoomState, type TransformData } from './composables/usePartySync'
import { useVoiceChat } from './composables/useVoiceChat'

// ── Color tween helpers ────────────────────────────────────────────────────────

function hexToHsl(hex: string): { h: number; s: number; l: number; a?: number } {
  let h6 = hex.replace('#', '')
  let alpha: number | undefined
  if (h6.length === 8) {
    alpha = parseInt(h6.slice(6, 8), 16) / 255
    h6 = h6.slice(0, 6)
  }
  const r = parseInt(h6.slice(0, 2), 16) / 255
  const g = parseInt(h6.slice(2, 4), 16) / 255
  const b = parseInt(h6.slice(4, 6), 16) / 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  const l = (max + min) / 2
  let h = 0, s = 0
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    switch (max) {
      case r: h = ((g - b) / d + (g < b ? 6 : 0)) / 6; break
      case g: h = ((b - r) / d + 2) / 6; break
      case b: h = ((r - g) / d + 4) / 6; break
    }
  }
  return { h, s, l, a: alpha }
}

function hslToHex(h: number, s: number, l: number, a?: number): string {
  const hue2rgb = (p: number, q: number, t: number) => {
    if (t < 0) t += 1; if (t > 1) t -= 1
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
  const byte = (x: number) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, '0')
  const base = `#${byte(r)}${byte(g)}${byte(b)}`
  return a !== undefined ? base + byte(a) : base
}

/** Lerp hue taking the shortest arc around the colour wheel (0-1 space). */
function lerpHue(a: number, b: number, t: number): number {
  let diff = b - a
  if (diff > 0.5) diff -= 1
  if (diff < -0.5) diff += 1
  return ((a + diff * t) % 1 + 1) % 1
}

/** Interpolate two hex colour strings (HSL space, shortest-path hue). */
function lerpHex(from: string, to: string, t: number): string {
  const a = hexToHsl(from)
  const b = hexToHsl(to)
  const h = lerpHue(a.h, b.h, t)
  const s = a.s + (b.s - a.s) * t
  const l = a.l + (b.l - a.l) * t
  const alpha = (a.a !== undefined && b.a !== undefined) ? a.a + (b.a - a.a) * t : undefined
  return hslToHex(h, s, l, alpha)
}

const COLOR_KEYS = new Set(['waveColor', 'bgColor', 'particleColor', 'seedImageColor'])

// ──────────────────────────────────────────────────────────────────────────────

const sceneRef = ref<InstanceType<typeof FractalScene> | null>(null)
const gesture1Ref = ref<InstanceType<typeof AffineGesture> | null>(null)
const gesture2Ref = ref<InstanceType<typeof AffineGesture> | null>(null)
const gestureWaveRef = ref<InstanceType<typeof AffineGesture> | null>(null)
const gestureSeedRef = ref<InstanceType<typeof AffineGesture> | null>(null)
const waveGestureActive = computed(() => sceneRef.value?.controls?.interactionTarget === 'wave-affine')
const seedGestureActive = computed(() => sceneRef.value?.controls?.interactionTarget === 'seed-affine')
const envAffineActive = computed(() => sceneRef.value?.controls?.interactionTarget === 'env-affine')
const showEnvelopeBorders = computed(() => sceneRef.value?.controls?.showEnvelopeBorders ?? false)
const snapshotPanelRef = ref<InstanceType<typeof SnapshotPanel> | null>(null)

// Track current transforms for snapshot saving — plain Map (non-reactive) to avoid
// per-frame Vue re-renders from transform updates during rotation drift
const currentTransforms = new Map<string, Transform>()
// Track which gestures are coasting (used by receiving side to manage remote coast state)
const coastingGestures = reactive(new Set<string>())
// Track which gestures the user is actively interacting with (drag/wheel)
// Transforms only broadcast while gesture is in this set.
const userInteracting = reactive(new Set<string>())
// True while the local user is actively driving the wave gesture (scroll/drag/pinch).
// While set, incoming party sync wave parameters (waveX/Y/Rotation/Scale) are ignored
// so the authority's local interaction isn't overwritten by a passive peer's stale values.
let _waveGestureActive = false
let _waveGestureReleaseTimer: ReturnType<typeof setTimeout> | null = null
// Track thumbnail IDs already requested to avoid duplicate requests on repeated idle cycles
const requestedThumbnailIds = new Set<string>()
const {
  stream,
  analyser,
  dataArray,
  initMedia,
  ensureAudioContextRunning,
  enumerateCameras,
  enumerateAudioInputs,
  switchCamera,
  switchAudioInput,
  availableCameras,
  currentCameraId,
  availableAudioInputs,
  currentAudioInputId,
  enableAudio,
  disableAudio,
  enableVideo,
  disableVideo,
} = useMediaStream()

const { resizeType, handleResize } = useWindowResize()

const setResizeType = (type: ResizeType) => {
  resizeType.value = type
  handleResize()
}

// Beat detection for snapshot sequencing
const {
  isRunning: beatDetectorRunning,
  bpm,
  currentBeat,
  beatsPerAdvance,
  beatSyncEnabled,
  start: startBeatDetector,
  stop: stopBeatDetector,
  onAdvance,
  onBeat,
  tapTempo,
  threshold: beatThreshold,
  startManualBPM,
} = useBeatDetector(() => analyser.value, {
  threshold: 1.3,
  minBeatInterval: 200,
})

// Current snapshot index for beat-synced sequencing
const currentSnapshotIndex = ref(0)

// Track selected snapshot ID for visual feedback
const selectedSnapshotId = ref<string | null>(null)

// Set up advance callback for beat sync
onAdvance(() => {
  if (!snapshotPanelRef.value) return

  const snapshots = snapshotPanelRef.value.getSnapshots()
  if (snapshots.length === 0) return

  // Advance to next snapshot (wrap around)
  currentSnapshotIndex.value = (currentSnapshotIndex.value + 1) % snapshots.length
  const nextSnapshot = snapshots[currentSnapshotIndex.value]

  // Update selected snapshot ID for visual feedback
  selectedSnapshotId.value = nextSnapshot.id

  // Load the snapshot with the configured transition time (convert seconds to ms)
  handleLoadSnapshot(nextSnapshot, transitionTime.value * 1000)

  console.log(`Beat advance: snapshot ${currentSnapshotIndex.value + 1}/${snapshots.length}`)
})

// Flash beat indicator in GUI on each detected beat
onBeat(() => {
  sceneRef.value?.flashBeatIndicator()
})

// Push detected BPM to GUI display
watch(bpm, (val) => {
  if (sceneRef.value?.controls) {
    sceneRef.value.controls.bpmDisplay = val
  }
})

// Track which gesture element is active
const activeGestureId = ref<string>('gesture-1')

// Track canvas size — initialize from persisted state so CSS and gestures start at the right size
const _savedState = (() => { try { return JSON.parse(localStorage.getItem('touchfractal-state') || '{}') } catch { return {} } })()
const _savedCanvasRes = _savedState.canvasResolution as string | undefined
const _initCanvasSize = _savedCanvasRes === '2048x2048' ? 2048 : 1024
const canvasSize = ref({ width: _initCanvasSize, height: _initCanvasSize })
// Apply persisted resize mode immediately — its dat.GUI callback only fires on change, not init
const _savedScreenSize = _savedState.screenSize as ResizeType | undefined
if (_savedScreenSize) setResizeType(_savedScreenSize)

// Track video scale
const videoScale = ref<number>(typeof _savedState.videoScale === 'number' ? _savedState.videoScale : 100)

// Track ambient rotation rates per gesture (separate refs for proper reactivity)
const gesture1AmbientRotation = ref(0)
const gesture2AmbientRotation = ref(0)

// Track drift friction (global for both gestures)
const driftFriction = ref<number>(typeof _savedState.driftFriction === 'number' ? _savedState.driftFriction : 0.25)

// Track bounce radius (global for both gestures)
const bounceRadius = ref<number>(typeof _savedState.bounceRadius === 'number' ? _savedState.bounceRadius : 500)
// Scale bounce radius for 2048x2048 canvas (GUI values are in 1024-space)
const scaledBounceRadius = computed(() =>
  bounceRadius.value * (canvasSize.value.width / 1024)
)

// Transition time for snapshot loading (in seconds).
// Read from persisted state so the first snapshot click uses the saved value.
const transitionTime = ref<number>(typeof _savedState.transitionTime === 'number' ? _savedState.transitionTime : 1.0)

// Normalize transforms to 1024-space for resolution-independent snapshots
// Called as a getter at save time — not reactive, so no per-frame re-renders
const getNormalizedTransforms = (): Map<string, Transform> => {
  const scale = 1024 / canvasSize.value.width
  const normalized = new Map<string, Transform>()
  for (const [id, t] of currentTransforms) {
    normalized.set(id, {
      ...t,
      translateX: t.translateX * scale,
      translateY: t.translateY * scale,
      origin: t.origin ? { x: t.origin.x * scale, y: t.origin.y * scale } : t.origin,
    })
  }
  return normalized
}

// Track border visibility
const bordersVisible = ref(true)

// Track UI visibility (snapshots panel + dat.gui)
const uiVisible = ref(true)
const snapshotPanelVisible = ref(true)
const datGuiVisible = ref(true)
const datGuiZoneRef = ref<HTMLElement | null>(null)  // fixed 100vh wrapper for reliable touch detection

// About overlay visibility
const showAbout = ref(localStorage.getItem('hideAboutOnLoad') !== 'true')

// Pending full state from party sync — saved here if snapshot panel wasn't ready during onFullState
let _pendingFullState: import('./composables/usePartySync').RoomState | null = null

// Trail drawing state
const isDrawingTrail = ref(false)
const isDraggingCircle = ref(false)
const circleDragOffset = ref({ x: 0, y: 0 })

// Latest client list (stored so we can re-apply after GUI rebuild)
let latestClientList: Array<{ id: string; username?: string }> | null = null

// Elect a single "sync driver" per room — the client with the lowest id — so only
// one client broadcasts spiromotion/spirowave angle corrections. Without this,
// every client's periodic correction fights every other client's, causing stutter.
const updateSyncDriver = (clients: Array<{ id: string; username?: string }>) => {
  const isDriver = clients.length === 0 || clients.every(c => c.id >= clientId.value)
  sceneRef.value?.setSyncDriver(isDriver)
}

// ── Canvas recording (Option+Shift+5 start, . stop) ───────────────────────────
const isRecording = ref(false)
const recordingFrameStyle = ref<{ left: string; top: string; width: string; height: string } | null>(null)
const savingState = ref<'saving' | 'saved' | null>(null)
let _mediaRecorder: MediaRecorder | null = null
let _recordedChunks: Blob[] = []

const startRecording = async (landscape = false) => {
  console.log('[recording] startRecording called', { hasCanvas: !!sceneRef.value?.canvasEl, isRecording: isRecording.value, landscape })
  const sourceCanvas = sceneRef.value?.canvasEl
  if (!sourceCanvas || isRecording.value) return

  // Ensure 2048×2048 canvas resolution for maximum quality
  if (canvasSize.value.width !== 2048) {
    console.log('[recording] switching to 2048×2048...')
    sceneRef.value?.applyGUIControls({ canvasResolution: '2048x2048' })
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  console.log('[recording] setting up capture at', canvasSize.value.width, '×', canvasSize.value.height)

  // Center-crop from the 2048×2048 canvas (1:1 pixels, no scaling)
  // Portrait: 1080×1920  Landscape: 1920×1080
  const OUT_W = landscape ? 1920 : 1080
  const OUT_H = landscape ? 1080 : 1920
  const sx = (2048 - OUT_W) / 2
  const sy = (2048 - OUT_H) / 2
  const composite = document.createElement('canvas')
  composite.width = OUT_W
  composite.height = OUT_H
  const ctx = composite.getContext('2d', { alpha: false })!

  // Composite inside FractalScene's render loop so we always read a fully-rendered frame.
  // Clear first so semi-transparent WebGL pixels don't accumulate on the previous frame.
  sceneRef.value?.setPostRenderCallback(() => {
    const bg = sceneRef.value?.controls.bgColor ?? '#000000'
    ctx.fillStyle = bg.length > 7 ? bg.slice(0, 7) : bg  // strip alpha if #RRGGBBAA
    ctx.fillRect(0, 0, OUT_W, OUT_H)
    ctx.drawImage(sourceCanvas, sx, sy, OUT_W, OUT_H, 0, 0, OUT_W, OUT_H)
  })

  const videoTracks = (composite.captureStream(30) as MediaStream).getTracks()
  // Prefer local video file audio (Web Audio API stream) over microphone when loaded
  const audioTracks = sceneRef.value?.localVideoAudioStream?.getAudioTracks()
    ?? stream.value?.getAudioTracks()
    ?? []
  const combined = new MediaStream([...videoTracks, ...audioTracks])

  const candidates = [
    'video/mp4;codecs=avc1,mp4a.40.2', // H.264 + AAC-LC — proper MP4, AME-compatible
    'video/mp4;codecs=avc1',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ]
  const mimeType = candidates.find(t => MediaRecorder.isTypeSupported(t)) ?? 'video/webm'
  const ext = mimeType.startsWith('video/mp4') ? 'mp4' : 'webm'
  _recordedChunks = []
  // 100 Mbps — near-lossless; post-process in AME or ffmpeg to compress for delivery
  _mediaRecorder = new MediaRecorder(combined, { mimeType, videoBitsPerSecond: 100_000_000 })
  _mediaRecorder.ondataavailable = e => { if (e.data.size > 0) _recordedChunks.push(e.data) }
  _mediaRecorder.onstop = () => {
    const blob = new Blob(_recordedChunks, { type: mimeType })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `affine-gesture-${Date.now()}.${ext}`
    a.click()
    URL.revokeObjectURL(url)
    savingState.value = 'saved'
  }
  _mediaRecorder.start()
  isRecording.value = true
  console.log('[recording] started', { mimeType, videoBitsPerSecond: 100_000_000, audioTracks: audioTracks.length })

  // Calculate where the recording crop appears on screen so the overlay can frame it.
  // getBoundingClientRect() is called after the canvas has settled at 2048×2048.
  const canvasRect = sourceCanvas.getBoundingClientRect()
  const cropW = OUT_W / 2048 * canvasRect.width
  const cropH = OUT_H / 2048 * canvasRect.height
  const cropX = canvasRect.left + (canvasRect.width  - cropW) / 2
  const cropY = canvasRect.top  + (canvasRect.height - cropH) / 2
  recordingFrameStyle.value = {
    left:   `${cropX}px`,
    top:    `${cropY}px`,
    width:  `${cropW}px`,
    height: `${cropH}px`,
  }
}

const stopRecording = () => {
  if (!isRecording.value) return
  isRecording.value = false
  recordingFrameStyle.value = null
  savingState.value = 'saving'
  sceneRef.value?.setPostRenderCallback(null)
  _mediaRecorder?.stop()
  _mediaRecorder = null
  console.log('[recording] stopped — downloading')
}

// PartyKit multi-user sync (active on /party routes)
const partySyncCallbacks: PartySyncCallbacks = {
  onControlsUpdate: (controls) => {
    // Migrate renamed keys from old clients/server state
    if ('wavey' in controls) {
      (controls as any).waveY = (controls as any).wavey
      delete (controls as any).wavey
    }
    // Never apply username settings from remote — each client manages these locally
    delete (controls as any).partyShareUsername
    delete (controls as any).partyUsername
    // Strip device-local settings that should never be overwritten by party sync
    // beatSyncEnabled is device-local: each browser independently decides whether it
    // runs its own beat-detection-driven snapshot advance (controller vs projected display)
    for (const k of ['canvasResolution', 'screenSize', 'canvasScale', 'cameraEnabled', 'camera', 'audioInput', 'audioEnabled', 'beatSyncEnabled']) {
      delete (controls as any)[k]
    }
    // While the local user is actively driving the wave gesture, ignore incoming wave
    // parameters — the interacting client is the authority; passive peers must not overwrite it.
    if (_waveGestureActive) {
      for (const k of ['waveX', 'waveY', 'waveRotation', 'waveScale']) delete (controls as any)[k]
    }
    // Apply remote control changes to the scene (fromRemote = true to prevent re-broadcast)
    if (sceneRef.value) {
      sceneRef.value.applyGUIControls(controls, false, true)
      // Update ambient rotation refs if included.
      // Also call setAmbientRotationRate to clear lastNonZeroAmbientRotation inside the
      // gesture component — setting the prop to 0 alone is not enough because the prop
      // watcher intentionally ignores zeros (spurious-zero filter from dat.gui).
      if ('env0AmbientRotation' in controls && controls.env0AmbientRotation !== undefined) {
        gesture1AmbientRotation.value = controls.env0AmbientRotation as number
        gesture1Ref.value?.setAmbientRotationRate(controls.env0AmbientRotation as number)
      }
      if ('env1AmbientRotation' in controls && controls.env1AmbientRotation !== undefined) {
        gesture2AmbientRotation.value = controls.env1AmbientRotation as number
        gesture2Ref.value?.setAmbientRotationRate(controls.env1AmbientRotation as number)
      }
      if ('driftFriction' in controls && controls.driftFriction !== undefined) {
        driftFriction.value = controls.driftFriction as number
      }
      if ('bounceRadius' in controls && controls.bounceRadius !== undefined) {
        bounceRadius.value = controls.bounceRadius as number
      }
      // Update transition time for snapshot animations
      if ('transitionTime' in controls && controls.transitionTime !== undefined) {
        transitionTime.value = controls.transitionTime as number
      }
      // Sync wave gesture component state so it never broadcasts stale values back.
      // Without this, gestureWaveRef.scale.value stays at its old value and any
      // incidental emission would overwrite the party-authoritative waveScale.
      if ('waveScale' in controls && controls.waveScale !== undefined) {
        gestureWaveRef.value?.setUniformScale(controls.waveScale as number)
      }
      if ('waveRotation' in controls && controls.waveRotation !== undefined) {
        gestureWaveRef.value?.setRotation(-(controls.waveRotation as number))
      }
      if ('waveX' in controls && controls.waveX !== undefined) {
        gestureWaveRef.value?.setPositionX(controls.waveX as number)
      }
      if ('waveY' in controls && controls.waveY !== undefined) {
        gestureWaveRef.value?.setPositionY(-(controls.waveY as number))
      }
    }
  },
  onTransformUpdate: (transform) => {
    // Store transform for reference
    currentTransforms.set(transform.id, { ...transform })

    // Update gesture element first (source of truth for transform state)
    const gestureRef = transform.id === 'gesture-1' ? gesture1Ref : gesture2Ref
    if (!gestureRef.value) {
      // Still update scene even if gesture not ready
      sceneRef.value?.updateTransform(transform)
      return
    }

    const driftX = transform.linearDriftX ?? 0
    const driftY = transform.linearDriftY ?? 0
    const hasDrift = Math.abs(driftX) > 0.3 || Math.abs(driftY) > 0.3
    const rotDrift = transform.rotationDrift ?? 0
    const hasAnyDrift = hasDrift || Math.abs(rotDrift) > 0.0001

    if (transform.inMotion && !hasAnyDrift) {
      // Remote is actively dragging (drift=0) — fast path, just apply position
      gestureRef.value.setTransform(transform, 0, true)
    } else if (transform.inMotion && hasAnyDrift) {
      // Remote just released with momentum - start coasting from drift in transform
      coastingGestures.add(transform.id)
      if (transform.id === 'gesture-1') {
        gesture1AmbientRotation.value = rotDrift
        sceneRef.value?.updateAmbientRotation('gesture-1', rotDrift)
      } else {
        gesture2AmbientRotation.value = rotDrift
        sceneRef.value?.updateAmbientRotation('gesture-2', rotDrift)
      }
      gestureRef.value.setTransform(transform, 0, true)
      gestureRef.value.startRemoteCoasting(driftX, driftY, rotDrift)
    } else if (hasAnyDrift) {
      // Not in motion but has drift (e.g., snapshot with drift) - apply and start coasting
      coastingGestures.add(transform.id)
      if (transform.id === 'gesture-1') {
        gesture1AmbientRotation.value = rotDrift
        sceneRef.value?.updateAmbientRotation('gesture-1', rotDrift)
      } else {
        gesture2AmbientRotation.value = rotDrift
        sceneRef.value?.updateAmbientRotation('gesture-2', rotDrift)
      }
      gestureRef.value.setTransform(transform, 0, true)
      gestureRef.value.startRemoteCoasting(driftX, driftY, rotDrift)
    } else {
      // Not in motion, no drift - apply immediately
      gestureRef.value.setTransform(transform, 0, true)
    }

    // Update scene to reflect gesture state
    sceneRef.value?.updateTransform(transform)
  },
  onTrackballUpdate: (envId, state) => {
    // Apply remote trackball rotation to the scene
    if (sceneRef.value) {
      sceneRef.value.setTrackballState(envId as 'env0' | 'env1' | 'spiro3d', state, 0)
    }
  },
  onShapeKeysUpdate: (envId, values) => {
    // Apply remote shape key changes
    if (sceneRef.value) {
      sceneRef.value.setShapeKeyValues(envId as 'env0' | 'env1', values)
    }
  },
  onSnapshotLoad: (snapshot, duration) => {
    // Remote snapshot load — run the same handleLoadSnapshot locally
    const snapshotToLoad: Snapshot = {
      ...snapshot as any,
      thumbnail: (snapshot as any).thumbnail || '',
    }
    // If we don't have this snapshot yet, add it to our panel
    if (snapshotPanelRef.value) {
      const existing = snapshotPanelRef.value.getSnapshots().find((s: any) => s.id === snapshot.id)
      if (!existing) {
        snapshotPanelRef.value.addRemoteSnapshot(snapshot)
      }
    }
    handleLoadSnapshot(snapshotToLoad, duration, true)
  },
  onSnapshotAdd: (snapshot) => {
    // Add remote snapshot (metadata only, no thumbnail)
    if (snapshotPanelRef.value) {
      snapshotPanelRef.value.addRemoteSnapshot(snapshot)
    }
  },
  onSnapshotDelete: (snapshotId) => {
    // Delete snapshot from remote
    if (snapshotPanelRef.value) {
      snapshotPanelRef.value.deleteRemoteSnapshot(snapshotId)
    }
    requestedThumbnailIds.delete(snapshotId)
  },
  onSnapshotReorder: (fromIndex, toIndex) => {
    // Reorder snapshots from remote
    if (snapshotPanelRef.value) {
      snapshotPanelRef.value.reorderRemoteSnapshots(fromIndex, toIndex)
    }
  },
  onDriftStarted: (resourceId, linearDriftX, linearDriftY, rotationDrift, transform) => {
    // drift-started message is sent INSTEAD of the transform (broadcastDrift cancels pending transform)
    // So we need to apply the transform and start coasting here
    coastingGestures.add(resourceId)

    // Update rotation drift slider so ambient rotation matches the remote
    if (resourceId === 'gesture-1') {
      gesture1AmbientRotation.value = rotationDrift
      sceneRef.value?.updateAmbientRotation('gesture-1', rotationDrift)
    } else if (resourceId === 'gesture-2') {
      gesture2AmbientRotation.value = rotationDrift
      sceneRef.value?.updateAmbientRotation('gesture-2', rotationDrift)
    }

    // Apply transform and start coasting (since transform message was cancelled)
    const gestureRef = resourceId === 'gesture-1' ? gesture1Ref : gesture2Ref
    if (gestureRef.value) {
      currentTransforms.set(resourceId, { ...transform })
      gestureRef.value.setTransform(transform, 0, true)
      gestureRef.value.startRemoteCoasting(linearDriftX, linearDriftY, rotationDrift)
    }
    sceneRef.value?.updateTransform(transform)
  },
  onDriftCancelled: (resourceId) => {
    // Remote user started interacting - stop local coasting for that gesture
    coastingGestures.delete(resourceId)
    const gestureRef = resourceId === 'gesture-1' ? gesture1Ref : gesture2Ref
    if (gestureRef.value) {
      // Stop coasting by setting transform with inMotion (handled by setTransform)
      const currentTransform = currentTransforms.get(resourceId)
      if (currentTransform) {
        gestureRef.value.setTransform({ ...currentTransform, inMotion: true }, 0, true)
      }
    }
    // Zero out rotation drift (including lastNonZeroAmbientRotation inside gesture)
    const driftGestureRef = resourceId === 'gesture-1' ? gesture1Ref : gesture2Ref
    if (resourceId === 'gesture-1') {
      gesture1AmbientRotation.value = 0
      sceneRef.value?.updateAmbientRotation('gesture-1', 0)
    } else if (resourceId === 'gesture-2') {
      gesture2AmbientRotation.value = 0
      sceneRef.value?.updateAmbientRotation('gesture-2', 0)
    }
    driftGestureRef.value?.setAmbientRotationRate(0)
  },
  onClientCountChange: (count) => {
    console.log(`[PartySync] ${count} client(s) connected`)
    if (sceneRef.value?.controls) {
      sceneRef.value.controls.partyUsers = count
    }
  },
  onLockStateChange: (locks) => {
    const entries = Object.entries(locks).filter(([, owner]) => owner != null)
    const formatted = entries.length > 0
      ? entries.map(([res, owner]) => `${res}: ${owner}`).join(', ')
      : 'none'
    if (sceneRef.value?.controls) {
      sceneRef.value.controls.partyLocks = formatted
    }
  },
  onIdle: () => {
    if (!snapshotPanelRef.value) return
    const snapshots = snapshotPanelRef.value.getSnapshots()
    const missingIds = snapshots
      .filter((s: any) => !s.thumbnail && !requestedThumbnailIds.has(s.id))
      .map((s: any) => s.id)
    if (missingIds.length === 0) return
    missingIds.forEach((id: string) => requestedThumbnailIds.add(id))
    broadcastThumbnailRequest(missingIds)
  },
  onThumbnailRequest: (snapshotIds) => {
    if (!snapshotPanelRef.value) return
    const snapshots = snapshotPanelRef.value.getSnapshots()
    const thumbnails: Record<string, string> = {}
    for (const id of snapshotIds) {
      const s = snapshots.find((snap: any) => snap.id === id)
      if (s?.thumbnail) thumbnails[id] = s.thumbnail
    }
    if (Object.keys(thumbnails).length > 0) broadcastThumbnailResponse(thumbnails)
  },
  onThumbnailResponse: (thumbnails) => {
    if (!snapshotPanelRef.value) return
    for (const [id, thumbnail] of Object.entries(thumbnails)) {
      snapshotPanelRef.value.updateSnapshotThumbnail(id, thumbnail)
    }
  },
  onTrailDown: (x, y) => {
    if (!sceneRef.value) return
    sceneRef.value.addTrailBreak()
    sceneRef.value.addTrailPoint(x, y)
  },
  onTrailMove: (x, y) => {
    sceneRef.value?.addTrailPoint(x, y)
  },
  onTrailUp: () => {
    // No-op — break is added on next trail-down
  },
  onClientListUpdate: (clients) => {
    latestClientList = clients
    sceneRef.value?.updateClientList(clients, clientId.value)
    updateSyncDriver(clients)
  },
  onChatMessage: (from, _fromId, text, isDirect, _timestamp) => {
    sceneRef.value?.addChatMessage(from, text, isDirect)
  },
  onSyncRequest: (fromClientId) => {
    // A newly-joined client is asking for the party's *current* live state,
    // including values mid-snapshot-transition that the server's persisted
    // state can't represent. Only the elected sync driver responds, so the
    // requester doesn't get conflicting answers from every peer.
    if (!sceneRef.value || !latestClientList) return
    // Elect the driver among the OTHER clients only — if the requester (who
    // just reloaded) happens to have the lowest id, the normal whole-list
    // election would leave every existing peer thinking it's not the driver,
    // and nobody would respond.
    const others = latestClientList.filter(c => c.id !== fromClientId)
    const isDriver = others.length === 0 || others.every(c => c.id >= clientId.value)
    if (!isDriver) return

    const transforms: Record<string, Transform> = {}
    const t1 = currentTransforms.get('gesture-1')
    const t2 = currentTransforms.get('gesture-2')
    if (t1) transforms['gesture-1'] = t1
    if (t2) transforms['gesture-2'] = t2

    sendSyncState(fromClientId, {
      controls: sceneRef.value.getLiveSyncControls() as Record<string, unknown>,
      transforms: transforms as unknown as Record<string, TransformData>,
      trackball: sceneRef.value.getTrackballState(),
    })
  },
  onSyncState: payload => {
    // Apply a peer's live state to catch up on anything mid-transition
    // (e.g. a snapshot crossfade) that the server's persisted state missed.
    if (!sceneRef.value) return

    if (payload.controls) {
      const remoteControls = { ...payload.controls } as Partial<GUIControls>
      delete (remoteControls as any).partyShareUsername
      delete (remoteControls as any).partyUsername
      for (const k of ['canvasResolution', 'screenSize', 'canvasScale', 'cameraEnabled', 'camera', 'audioInput', 'audioEnabled', 'beatSyncEnabled']) {
        delete (remoteControls as any)[k]
      }
      // Strip transform-derived keys — transforms are applied separately below.
      for (const k of ['env0Rotation', 'env0Scale', 'env0PositionX', 'env0PositionY',
                        'env1Rotation', 'env1Scale', 'env1PositionX', 'env1PositionY',
                        'env0TrackballX', 'env0TrackballY', 'env1TrackballX', 'env1TrackballY']) {
        delete (remoteControls as any)[k]
      }
      if (_waveGestureActive) {
        for (const k of ['waveX', 'waveY', 'waveRotation', 'waveScale']) delete (remoteControls as any)[k]
      }
      sceneRef.value.applyGUIControls(remoteControls, false, true)

      // Snap hue-shift/spiro angle accumulators to the driver's live values (see
      // onFullState for why this can't go through applyGUIControls' lerp correction).
      sceneRef.value.snapSyncAccumulators(payload.controls)

      // Sync wave gesture internal state so it reflects the party's live wave transform.
      if (!_waveGestureActive) {
        const c = payload.controls
        if (c.waveScale !== undefined) gestureWaveRef.value?.setUniformScale(c.waveScale as number)
        if (c.waveRotation !== undefined) gestureWaveRef.value?.setRotation(-(c.waveRotation as number))
        if (c.waveX !== undefined) gestureWaveRef.value?.setPositionX(c.waveX as number)
        if (c.waveY !== undefined) gestureWaveRef.value?.setPositionY(-(c.waveY as number))
      }
    }

    if (payload.transforms) {
      Object.values(payload.transforms).forEach(transform => {
        const gestureRef = transform.id === 'gesture-1' ? gesture1Ref.value : gesture2Ref.value
        if (!gestureRef) return
        currentTransforms.set(transform.id, { ...transform } as Transform)
        gestureRef.setTransform(transform as Transform, 0, true)
        sceneRef.value?.updateTransform(transform as Transform)
      })
    }

    if (payload.trackball) {
      for (const envId of ['env0', 'env1'] as const) {
        const tb = payload.trackball[envId]
        if (!tb) continue
        const driftKeyX = envId === 'env0' ? 'env0QuatDriftX' : 'env1QuatDriftX'
        const driftKeyY = envId === 'env0' ? 'env0QuatDriftY' : 'env1QuatDriftY'
        const driftX = (payload.controls?.[driftKeyX] as number | undefined) ?? 0
        const driftY = (payload.controls?.[driftKeyY] as number | undefined) ?? 0
        sceneRef.value.applyRemoteTrackballSnapshot(envId, tb.rotation, driftX, driftY, 0)
      }
    }
  },
  onUnknownMessage: (msg) => {
    handleVoiceMessage(msg)
    const t = (msg as Record<string, unknown>).type
    if (t === 'audio-offsets') {
      const offsets = (msg as Record<string, unknown>).offsets as Record<string, number>
      sceneRef.value?.setRemoteAudioOffsets(offsets)
    } else if (t === 'audio-host-stop') {
      sceneRef.value?.setRemoteAudioOffsets(null)
    }
  },
  onFullState: (state: RoomState) => {
    // Handle full state from server on initial connect.
    // Components might not be mounted yet, so defer application.
    console.log('[PartySync] Applying full state to new client')

    // Use setTimeout to ensure components are mounted
    setTimeout(() => {
      // If the party has an active snapshot, load it so GLB/shape-key/seed-image/camera
      // state matches the snapshot (the piecemeal controls/transforms/trackball
      // application below only covers GUI sliders, not the snapshot's special-case side
      // effects — without this, the snapshot shows as "selected" in the panel but the
      // fractal itself doesn't reflect it until the user clicks it).
      // If the party's transition is still in progress, resume it with the remaining
      // duration so this client's local tween finishes at the same time as everyone
      // else's, instead of landing statically on a mid-transition snapshot of values.
      if (state.activeSnapshotId && snapshotPanelRef.value) {
        const snapshots = snapshotPanelRef.value.getSnapshots()
        const activeSnapshot = snapshots.find((s: any) => s.id === state.activeSnapshotId)
        if (activeSnapshot) {
          const totalDuration = state.activeSnapshotDuration ?? 0
          const elapsed = state.activeSnapshotLoadTime ? Date.now() - state.activeSnapshotLoadTime : totalDuration
          const remaining = Math.max(0, totalDuration - elapsed)
          handleLoadSnapshot(activeSnapshot, remaining, true)
        } else {
          // Snapshot panel not ready yet — save state and retry via watcher
          _pendingFullState = state
        }
      }

      // Apply transforms with drift detection (different from incremental updates)
      if (state.transforms) {
        Object.values(state.transforms).forEach(transform => {
          const gestureRef = transform.id === 'gesture-1' ? gesture1Ref.value : gesture2Ref.value
          if (!gestureRef) return

          // Extrapolate ambient rotation that happened between when this transform was
          // last broadcast and now, so a late joiner starts at the same rotation angle
          // as clients that have been ambiently rotating ever since (rather than the
          // stale angle from the last broadcast). Ambient rotation is per-frame at 60fps
          // and isn't re-broadcast while running, so without this a joiner is permanently
          // out of phase.
          const envId = transform.id === 'gesture-1' ? 'env0' : 'env1'
          const ambientRate = state.controls?.[envId === 'env0' ? 'env0AmbientRotation' : 'env1AmbientRotation'] as number | undefined
          if (ambientRate && transform.timestamp) {
            const elapsedFrames = (Date.now() - transform.timestamp) / (1000 / 60)
            transform.rotate += ambientRate * (180 / Math.PI) * elapsedFrames
          }

          // Store transform
          currentTransforms.set(transform.id, { ...transform } as Transform)
          sceneRef.value?.updateTransform(transform as Transform)

          // Check for drift values - stored state may have drift from coasting
          const driftX = transform.linearDriftX ?? 0
          const driftY = transform.linearDriftY ?? 0
          const rotDrift = transform.rotationDrift ?? 0
          const hasLinearDrift = Math.abs(driftX) > 0.3 || Math.abs(driftY) > 0.3
          const hasRotationDrift = Math.abs(rotDrift) > 0.0001
          const hasDrift = hasLinearDrift || hasRotationDrift

          if (hasDrift) {
            // Start coasting with stored drift values
            coastingGestures.add(transform.id)
            gestureRef.setTransform(transform as Transform, 0, true)
            gestureRef.startRemoteCoasting(driftX, driftY, rotDrift)
            console.log(`[PartySync] Starting coasting for ${transform.id} with drift (${driftX.toFixed(2)}, ${driftY.toFixed(2)}, rot: ${rotDrift.toFixed(4)})`)
          } else {
            // Just apply position
            gestureRef.setTransform(transform as Transform, 0, true)
          }
        })
      }

      // Apply trackball (3D orientation) state from server so a new client's envelopes
      // start at the party's *current* rotation, including any quat drift that has
      // progressed since this state was captured — not just the captured snapshot.
      if (state.trackball && sceneRef.value) {
        for (const envId of ['env0', 'env1'] as const) {
          const tb = state.trackball[envId]
          if (!tb) continue
          const driftKeyX = envId === 'env0' ? 'env0QuatDriftX' : 'env1QuatDriftX'
          const driftKeyY = envId === 'env0' ? 'env0QuatDriftY' : 'env1QuatDriftY'
          const driftX = (state.controls?.[driftKeyX] as number | undefined) ?? 0
          const driftY = (state.controls?.[driftKeyY] as number | undefined) ?? 0
          const elapsedMs = tb.timestamp ? Math.max(0, Date.now() - tb.timestamp) : 0
          sceneRef.value.applyRemoteTrackballSnapshot(envId, tb.rotation, driftX, driftY, elapsedMs)
        }
      }

      // Apply all controls from server state (same path as incremental party updates)
      if (state.controls && sceneRef.value) {
        const remoteControls = { ...state.controls } as Partial<GUIControls>
        // Never apply username settings from remote
        delete (remoteControls as any).partyShareUsername
        delete (remoteControls as any).partyUsername
        // Strip device-local settings that each client manages independently
        for (const k of ['canvasResolution', 'screenSize', 'canvasScale', 'cameraEnabled', 'camera', 'audioInput', 'audioEnabled', 'beatSyncEnabled']) {
          delete (remoteControls as any)[k]
        }
        // Strip transform-derived keys — transforms are applied from state.transforms above.
        // Applying these via controls would override the precise transform values with stale ones.
        for (const k of ['env0Rotation','env0Scale','env0PositionX','env0PositionY',
                          'env1Rotation','env1Scale','env1PositionX','env1PositionY',
                          'env0TrackballX','env0TrackballY','env1TrackballX','env1TrackballY']) {
          delete (remoteControls as any)[k]
        }
        // If an active snapshot was loaded above, its waveX/waveY take priority over the
        // server's stale values (which reflect wherever the gesture was before the snapshot
        // was selected). Without this strip, the server's old waveY overwrites the snapshot's.
        // Live incremental updates still propagate via onControlsUpdate.
        if (state.activeSnapshotId) {
          delete (remoteControls as any).waveX
          delete (remoteControls as any).waveY
        }
        sceneRef.value.applyGUIControls(remoteControls, false, true)

        // Snap hue-shift/spiro angle accumulators to the party's current values instead
        // of the small periodic-correction nudge applyGUIControls applies — those
        // accumulators start at 0 for a new client, so a 15%-per-step nudge would take
        // many seconds to converge (visible as a lingering color/pattern mismatch).
        sceneRef.value.snapSyncAccumulators(state.controls)

        // Apply ambient rotation via gesture refs (prop reactivity alone isn't enough)
        const env0Rotation = state.controls.env0AmbientRotation as number | undefined
        const env1Rotation = state.controls.env1AmbientRotation as number | undefined
        if (env0Rotation !== undefined && env0Rotation !== 0) {
          gesture1AmbientRotation.value = env0Rotation
          gesture1Ref.value?.setAmbientRotationRate(env0Rotation)
        }
        if (env1Rotation !== undefined && env1Rotation !== 0) {
          gesture2AmbientRotation.value = env1Rotation
          gesture2Ref.value?.setAmbientRotationRate(env1Rotation)
        }

        // Sync refs used outside applyGUIControls
        if (state.controls.transitionTime !== undefined) {
          transitionTime.value = state.controls.transitionTime as number
        }
        if (state.controls.driftFriction !== undefined) {
          driftFriction.value = state.controls.driftFriction as number
        }
        if (state.controls.bounceRadius !== undefined) {
          bounceRadius.value = state.controls.bounceRadius as number
        }
      }

      // Highlight the currently-active snapshot in the snapshot panel, if any
      if (state.activeSnapshotId) {
        selectedSnapshotId.value = state.activeSnapshotId
      }
    }, 100) // Small delay to ensure components are mounted

    // Re-broadcast username on connect if sharing is enabled
    setTimeout(() => {
      const share = sceneRef.value?.controls.partyShareUsername
      const username = sceneRef.value?.controls.partyUsername
      if (share && username) {
        broadcastSetUsername(username)
      }
    }, 200)

    // Ask the party's sync driver for its current live state, in case it's
    // mid-snapshot-transition — the server's persisted state above only has
    // the snapshot's pre-transition values.
    setTimeout(() => {
      broadcastSyncRequest()
    }, 300)
  },
}

const router = useRouter()
const handleJoinParty = (roomId: string) => {
  router.push(`/party/${roomId}`)
}

const {
  isConnected: partySyncConnected,
  isPartyRoute,
  roomId: partyRoomId,
  clientCount: partyClientCount,
  broadcastControlChange,
  broadcastTransform,
  broadcastDrift,
  broadcastDriftCancel,
  broadcastTrackball,
  broadcastShapeKeys,
  broadcastSnapshotLoad,
  broadcastSnapshotAdd,
  broadcastSnapshotDelete,
  broadcastSnapshotReorder,
  broadcastThumbnailRequest,
  broadcastThumbnailResponse,
  broadcastTrailDown,
  broadcastTrailMove,
  broadcastTrailUp,
  // Chat functions
  broadcastSetUsername,
  broadcastChatMessage,
  // Late-joiner live-sync request/response
  broadcastSyncRequest,
  sendSyncState,
  // Lock functions for exclusive control
  isLockedByRemote,
  requestLock,
  releaseLock,
  clientId,
  socket,
} = usePartySync(partySyncCallbacks)

const {
  isActive: voiceActive,
  isMuted: voiceMuted,
  voicePeers,
  peerStreams,
  join: joinVoice,
  leave: leaveVoice,
  setLocalStream: setVoiceLocalStream,
  toggleMute: toggleVoiceMute,
  handleMessage: handleVoiceMessage,
} = useVoiceChat(
  () => socket.value,
  () => clientId.value,
)

// Audio host sync — throttled broadcast of audiomatic offsets
let _lastAudioBroadcastMs = 0
const AUDIO_BROADCAST_INTERVAL_MS = 50 // ~20fps
const broadcastAudioOffsets = (offsets: Record<string, number>) => {
  const now = performance.now()
  if (now - _lastAudioBroadcastMs < AUDIO_BROADCAST_INTERVAL_MS) return
  _lastAudioBroadcastMs = now
  socket.value?.send(JSON.stringify({
    type: 'audio-offsets',
    clientId: clientId.value,
    offsets,
  }))
}

// Peer audio — use received voice stream as spectrum source instead of local mic
const PEER_AUDIO_DEVICE_ID = '__peer_audio__'
const peerAnalyserRef = ref<AnalyserNode | null>(null)
const peerDataArrayRef = ref<Float32Array | null>(null)
let _peerAudioContext: AudioContext | null = null
let _peerAudioSource: MediaStreamAudioSourceNode | null = null

const connectPeerAudio = (stream: MediaStream) => {
  if (!_peerAudioContext) _peerAudioContext = new AudioContext({ latencyHint: 'interactive' })
  _peerAudioContext.resume()
  if (_peerAudioSource) { _peerAudioSource.disconnect(); _peerAudioSource = null }
  const analyserNode = _peerAudioContext.createAnalyser()
  analyserNode.smoothingTimeConstant = 0.3
  analyserNode.fftSize = 2048
  _peerAudioSource = _peerAudioContext.createMediaStreamSource(stream)
  _peerAudioSource.connect(analyserNode)
  peerAnalyserRef.value = analyserNode
  peerDataArrayRef.value = new Float32Array(analyserNode.fftSize)
}

const disconnectPeerAudio = () => {
  if (_peerAudioSource) { _peerAudioSource.disconnect(); _peerAudioSource = null }
  peerAnalyserRef.value = null
  peerDataArrayRef.value = null
}

// Active analyser: peer stream when connected, otherwise local mic
const activeAnalyser = computed(() => peerAnalyserRef.value ?? analyser.value)
const activeDataArray = computed(() => peerDataArrayRef.value ?? dataArray.value)

// AV Source audio list augmented with "Peer Audio" when voice streams are available
const augmentedAudioInputs = computed(() => {
  const list = [...availableAudioInputs.value]
  if (peerStreams.value.size > 0) {
    list.push({ deviceId: PEER_AUDIO_DEVICE_ID, label: 'Peer Audio' })
  }
  return list
})

// Switch audio input — intercepts the Peer Audio sentinel ID
const handleSwitchAudioInput = async (deviceId: string) => {
  if (deviceId === PEER_AUDIO_DEVICE_ID) {
    if (!peerAnalyserRef.value) {
      const firstStream = peerStreams.value.values().next().value
      if (firstStream) connectPeerAudio(firstStream)
    }
  } else {
    disconnectPeerAudio()
    await switchAudioInput(deviceId)
  }
}

// Rebuild GUI when party route changes so the Party folder switches between join prompt and controls
// flush:'post' ensures props.isPartyMode has updated on FractalScene before rebuildGUI reads it
watch(isPartyRoute, () => {
  sceneRef.value?.rebuildGUI()
  reparentDatGui()
}, { flush: 'post' })

// Rebuild GUI when peer stream availability changes so dropdown gains/loses "Peer Audio" entry
watch(
  () => peerStreams.value.size > 0,
  (hasPeers, hadPeers) => {
    if (hasPeers === hadPeers) return
    sceneRef.value?.rebuildGUI()
    reparentDatGui()
    // If peer audio was active but last peer left, disconnect and revert to first real input
    if (!hasPeers && peerAnalyserRef.value) {
      disconnectPeerAudio()
      const fallback = availableAudioInputs.value[0]?.deviceId ?? ''
      if (fallback) handleSwitchAudioInput(fallback)
    }
  },
)

// Convert screen coordinates to world coordinates (delegates to scene's camera unprojection)
const screenToScene = (clientX: number, clientY: number): { x: number; y: number } => {
  return sceneRef.value?.screenToWorld(clientX, clientY) ?? { x: 0, y: 0 }
}

const handleTrailPointerDown = (e: MouseEvent | TouchEvent) => {
  if (!sceneRef.value?.controls?.trailInputEnabled) return
  e.preventDefault()
  const pt = e instanceof MouseEvent
    ? { clientX: e.clientX, clientY: e.clientY }
    : { clientX: e.touches[0].clientX, clientY: e.touches[0].clientY }
  const scene = screenToScene(pt.clientX, pt.clientY)

  // Circle/spirowave mode: drag the wave position
  if (sceneRef.value.controls.waveMode === 'circle' || sceneRef.value.controls.waveMode === 'spirowave') {
    isDraggingCircle.value = true
    circleDragOffset.value = {
      x: sceneRef.value.controls.waveX - scene.x,
      y: sceneRef.value.controls.waveY - scene.y,
    }
    return
  }

  // Trail mode: draw trail points (subtract wave offset so trail aligns with pointer)
  isDrawingTrail.value = true
  const waveX = sceneRef.value.controls.waveX
  const waveY = sceneRef.value.controls.waveY
  // Insert break marker to separate from previous stroke (prevents connecting line)
  sceneRef.value.addTrailBreak()
  sceneRef.value.addTrailPoint(scene.x - waveX, scene.y - waveY)
  broadcastTrailDown(scene.x - waveX, scene.y - waveY)
}

const handleTrailPointerMove = (e: MouseEvent | TouchEvent) => {
  if (isDraggingCircle.value) {
    e.preventDefault()
    const pt = e instanceof MouseEvent
      ? { clientX: e.clientX, clientY: e.clientY }
      : { clientX: e.touches[0].clientX, clientY: e.touches[0].clientY }
    const scene = screenToScene(pt.clientX, pt.clientY)
    const newX = scene.x + circleDragOffset.value.x
    const newY = scene.y + circleDragOffset.value.y
    sceneRef.value?.applyGUIControls({ waveX: newX, waveY: newY } as any)
    broadcastControlChange('waveX', newX, true)
    broadcastControlChange('waveY', newY, true)
    return
  }
  // Always update particle pointer position when particle system is active
  if (sceneRef.value?.controls?.particlesVisible) {
    const ptEvt = e instanceof MouseEvent
      ? { clientX: e.clientX, clientY: e.clientY }
      : { clientX: e.touches[0].clientX, clientY: e.touches[0].clientY }
    // Project onto the particle mesh's Z plane so pointer aligns under perspective
    const particleZ = sceneRef.value.controls.waveZ ?? 0
    const scenePos = sceneRef.value.screenToWorld(ptEvt.clientX, ptEvt.clientY, particleZ)
    sceneRef.value.setParticlePointer(scenePos.x, scenePos.y)
  }
  if (!isDrawingTrail.value) return
  e.preventDefault()
  const pt = e instanceof MouseEvent
    ? { clientX: e.clientX, clientY: e.clientY }
    : { clientX: e.touches[0].clientX, clientY: e.touches[0].clientY }
  const scene = screenToScene(pt.clientX, pt.clientY)
  const waveX = sceneRef.value?.controls.waveX ?? 0
  const waveY = sceneRef.value?.controls.waveY ?? 0
  sceneRef.value?.addTrailPoint(scene.x - waveX, scene.y - waveY)
  broadcastTrailMove(scene.x - waveX, scene.y - waveY)
}

const handleTrailPointerUp = () => {
  sceneRef.value?.clearParticlePointer?.()
  if (isDraggingCircle.value) {
    isDraggingCircle.value = false
    return
  }
  isDrawingTrail.value = false
  broadcastTrailUp()
}

const toggleBorders = () => {
  bordersVisible.value = !bordersVisible.value
  const borderWidth = bordersVisible.value ? '1px' : '0'

  // Toggle canvas border
  const canvas = document.getElementById('mix-canvas')
  if (canvas) {
    canvas.style.borderWidth = borderWidth
  }

  // Toggle affineGesture borders
  const gestures = document.querySelectorAll('.affineGesture')
  gestures.forEach(el => {
    ;(el as HTMLElement).style.borderWidth = borderWidth
  })
}

const setSnapshotPanelVisible = (visible: boolean) => {
  snapshotPanelVisible.value = visible
  document.querySelector('.snapshot-panel')?.classList.toggle('panel-hidden', !visible)
}

const setDatGuiVisible = (visible: boolean) => {
  datGuiVisible.value = visible
  datGuiZoneRef.value?.classList.toggle('panel-hidden', !visible)
}

// Move dat.GUI's root element into our fixed wrapper so the slide animation
// (transform on datGuiZoneRef) works. Returns the element found, or null.
const reparentDatGui = (): HTMLElement | null => {
  const el = document.querySelector('.dg.ac') as HTMLElement | null
  if (el && datGuiZoneRef.value && el.parentNode !== datGuiZoneRef.value) {
    el.parentNode?.removeChild(el)
    datGuiZoneRef.value.appendChild(el)
    // Size the wrapper to the panel width so the slide transition travels the right distance.
    // Use requestAnimationFrame so the element is laid out before we read offsetWidth.
    requestAnimationFrame(() => {
      if (el && datGuiZoneRef.value) {
        const w = el.offsetWidth
        if (w > 0) datGuiZoneRef.value.style.width = `${w}px`
      }
    })
  }
  return el
}


let bordersVisibleBeforeFullscreen = true

const toggleUI = () => {
  uiVisible.value = !uiVisible.value
  if (uiVisible.value) {
    setSnapshotPanelVisible(true)
    setDatGuiVisible(true)
  } else {
    setSnapshotPanelVisible(false)
    setDatGuiVisible(false)
  }

  // On enter: hide borders only if they were showing (save state for restore).
  // On exit: restore the saved state — don't unconditionally show.
  if (!uiVisible.value) {
    bordersVisibleBeforeFullscreen = bordersVisible.value
    if (bordersVisible.value) {
      bordersVisible.value = false
      const borderWidth = '0'
      const canvas = document.getElementById('mix-canvas')
      if (canvas) canvas.style.borderWidth = borderWidth
      document.querySelectorAll('.affineGesture').forEach(el => {
        ;(el as HTMLElement).style.borderWidth = borderWidth
      })
    }
  } else {
    if (bordersVisibleBeforeFullscreen) {
      bordersVisible.value = true
      const canvas = document.getElementById('mix-canvas')
      if (canvas) canvas.style.borderWidth = '1px'
      document.querySelectorAll('.affineGesture').forEach(el => {
        ;(el as HTMLElement).style.borderWidth = '1px'
      })
    }
    // If borders were already hidden before fullscreen, leave them hidden
  }

  // Toggle fullscreen mode
  if (!uiVisible.value) {
    // Entering hidden UI mode - request fullscreen only if not already fullscreen
    // Check both the Fullscreen API and if browser is already in OS-level fullscreen
    const isApiFullscreen =
      document.fullscreenElement || (document as any).webkitFullscreenElement
    const isDisplayModeFullscreen =
      window.matchMedia('(display-mode: fullscreen)').matches
    const isBrowserFullscreen =
      window.innerHeight >= screen.height - 1 &&
      window.innerWidth >= screen.width - 1
    const isAlreadyFullscreen =
      isApiFullscreen || isDisplayModeFullscreen || isBrowserFullscreen
    if (!isAlreadyFullscreen) {
      const elem = document.documentElement
      if (elem.requestFullscreen) {
        elem.requestFullscreen().catch(() => {})
      } else if ((elem as any).webkitRequestFullscreen) {
        // Safari/iOS
        ;(elem as any).webkitRequestFullscreen()
      }
    }
  } else {
    // Showing UI - exit fullscreen
    if (document.fullscreenElement || (document as any).webkitFullscreenElement) {
      if (document.exitFullscreen) {
        document.exitFullscreen().catch(() => {})
      } else if ((document as any).webkitExitFullscreen) {
        (document as any).webkitExitFullscreen()
      }
    }
  }
}

// Track intended rotation values and last change time
const rotationState = {
  'gesture-1': { value: 0, lastNonZeroTime: 0 },
  'gesture-2': { value: 0, lastNonZeroTime: 0 },
}

const handleAmbientRotationChanged = (id: string, rate: number) => {
  const gestureId = id as 'gesture-1' | 'gesture-2'
  const state = rotationState[gestureId]

  // Accept all values unconditionally — AffineGesture has its own
  // zero-filtering grace period internally, so no need to guard here.
  // The previous 50ms guard blocked intentional label-click resets.
  state.value = rate
  if (rate !== 0) {
    state.lastNonZeroTime = performance.now()
  }
  if (id === 'gesture-1') {
    gesture1AmbientRotation.value = rate
    // Directly set rotation rate on gesture component to synchronously clear
    // lastNonZeroAmbientRotation — prop watcher is async and ambientRotationFrame
    // would keep using the stale value until it fires.
    gesture1Ref.value?.setAmbientRotationRate(rate)
  } else {
    gesture2AmbientRotation.value = rate
    gesture2Ref.value?.setAmbientRotationRate(rate)
  }
  // Note: GUI slider changes already broadcast via AffineScene's internal
  // onControlChangeCallback (makeOnChange). No need to broadcast here —
  // doing so would double-broadcast and create echo loops since
  // remote applyGUIControls → triggerCallbacks → this handler.
}

const handleScaleChanged = (id: string, axis: 'x' | 'y', value: number) => {
  if (id === 'gesture-1') {
    gesture1Ref.value?.setScale(axis, value)
  } else if (id === 'gesture-2') {
    gesture2Ref.value?.setScale(axis, value)
  }
}

const handleRotationDriftChanged = (id: string, drift: number) => {
  const gestureId = id as 'gesture-1' | 'gesture-2'
  const state = rotationState[gestureId]

  state.value = drift
  if (drift !== 0) {
    state.lastNonZeroTime = performance.now()
  }
  if (id === 'gesture-1') {
    gesture1AmbientRotation.value = drift
  } else {
    gesture2AmbientRotation.value = drift
  }
  // Update the GUI slider
  sceneRef.value?.updateAmbientRotation(id, state.value)
  // Broadcast rotation drift to remote clients
  const controlKey = id === 'gesture-1' ? 'env0AmbientRotation' : 'env1AmbientRotation'
  broadcastControlChange(controlKey, state.value)
}

const handleCanvasSizeChanged = (size: { width: number; height: number }) => {
  canvasSize.value = size

  // Update CSS custom properties for dynamic sizing
  const root = document.documentElement
  root.style.setProperty('--canvas-size', `${size.width}px`)

  // Recompute container scale so resize mode stays correct for the new canvas size
  handleResize()
}

const handleVideoScaleChanged = (scale: number) => {
  videoScale.value = scale
}

const handleDriftFrictionChanged = (friction: number) => {
  driftFriction.value = friction
}

const handleBounceRadiusChanged = (radius: number) => {
  bounceRadius.value = radius
}

const handleTransformUpdate = (transform: Transform) => {
  sceneRef.value?.updateTransform(transform)
  currentTransforms.set(transform.id, { ...transform })
  // Only broadcast during active user interaction (drag/wheel/release).
  // Coasting synced via drift-started; ambient rotation synced via control changes.
  if (userInteracting.has(transform.id)) {
    // Embed current trackball quaternion so affine + 3D rotation arrive together on remote clients
    const envId = transform.id === 'gesture-1' ? 'env0' : 'env1'
    const tb = sceneRef.value?.getTrackballState()?.[envId]?.rotation
    broadcastTransform({ ...transform, ...(tb ? { trackball: tb } : {}), timestamp: Date.now() })
  }
}

const handleWaveTransformUpdate = (transform: Transform) => {
  const waveX = transform.translateX
  const waveY = -transform.translateY
  const waveRotation = -transform.rotate
  const waveScale = transform.scale
  sceneRef.value?.applyGUIControls({ waveX, waveY, waveRotation, waveScale })
  if (transform.inMotion) {
    _waveGestureActive = true
    if (_waveGestureReleaseTimer !== null) clearTimeout(_waveGestureReleaseTimer)
    _waveGestureReleaseTimer = setTimeout(() => {
      _waveGestureActive = false
      _waveGestureReleaseTimer = null
    }, 200)
    broadcastControlChange('waveX', waveX, true)
    broadcastControlChange('waveY', waveY, true)
    broadcastControlChange('waveRotation', waveRotation, true)
    broadcastControlChange('waveScale', waveScale, true)
  }
}

const handleSeedTransformUpdate = (transform: Transform) => {
  sceneRef.value?.applyGUIControls({
    seedImageX: transform.translateX,
    seedImageY: -transform.translateY,
    seedImageRotation: -transform.rotate,
    seedImageScale: transform.scale,
  })
}

const handleDriftStarted = (gestureId: string, linearDriftX: number,
  linearDriftY: number, rotationDrift: number) => {
  coastingGestures.add(gestureId)
  const transform = currentTransforms.get(gestureId)
  if (transform) {
    broadcastDrift(gestureId, linearDriftX, linearDriftY, rotationDrift, transform)
  }
}

const handleCoastEnded = (gestureId: string) => {
  coastingGestures.delete(gestureId)
}

// Handle audiomatic offset: apply additive audio-reactive deltas to gesture components
const handleAudiomaticOffset = (gestureId: string, offsets: Record<string, number>) => {
  const gestureRef = gestureId === 'gesture-1' ? gesture1Ref : gesture2Ref
  gestureRef.value?.applyOffset(offsets)
}


// Handle lock request: user starts interacting with a gesture.
// isDrag=true (mouse/touch down): zeros ambient rotation + drift, broadcasts to remote.
// isDrag=false (wheel): keeps ambient rotation, just marks as interacting.
const handleLockRequested = (gestureId: string, isDrag: boolean) => {
  userInteracting.add(gestureId)

  // Switch envelope tab to match the active gesture
  sceneRef.value?.selectEnvTab(gestureId === 'gesture-1' ? 0 : 1)

  if (isDrag) {
    // Zero local ambient rotation and update GUI slider
    if (gestureId === 'gesture-1') {
      gesture1AmbientRotation.value = 0
      sceneRef.value?.updateAmbientRotation('gesture-1', 0)
    } else {
      gesture2AmbientRotation.value = 0
      sceneRef.value?.updateAmbientRotation('gesture-2', 0)
    }

    // Tell remote to stop coasting and zero their ambient rotation slider
    broadcastDriftCancel(gestureId)
    const controlKey = gestureId === 'gesture-1' ? 'env0AmbientRotation' : 'env1AmbientRotation'
    broadcastControlChange(controlKey, 0, true)
  }

  requestLock(gestureId)
}

// Handle loading a snapshot with animated transition
// fromRemote=true when called via onSnapshotLoad (skips re-broadcasting, suppresses transform echo)
const handleLoadSnapshot = (snapshot: Snapshot, duration: number, fromRemote = false) => {
  // For user-initiated loads, derive duration from the snapshot's own saved transitionTime
  // so the first click uses the correct value before transitionTime.value has synced.
  if (!fromRemote && typeof (snapshot.guiControls as any)?.transitionTime === 'number') {
    duration = (snapshot.guiControls as any).transitionTime * 1000
    transitionTime.value = (snapshot.guiControls as any).transitionTime
  }
  console.log(`[perf] handleLoadSnapshot START t=${performance.now().toFixed(1)}ms`)
  // Sync seed image crossfade duration to the snapshot transition duration
  sceneRef.value?.setSnapshotTransitionDuration(duration)
  // Update selected snapshot ID for visual feedback
  selectedSnapshotId.value = snapshot.id

  // Debug: show snapshot data in dataviewer when in troubleshoot mode (exclude thumbnail blob)
  const dataviewer = document.getElementById('dataviewer')
  if (dataviewer && dataviewer.style.display === 'block') {
    const { thumbnail, ...snapshotWithoutThumbnail } = snapshot
    dataviewer.innerHTML = `<pre>${JSON.stringify(snapshotWithoutThumbnail, null, 2)}</pre>`
  }

  if (!fromRemote) {
    // Broadcast immediately so remote clients can start loading in parallel
    broadcastSnapshotLoad(snapshot as any, duration)
  }
  // Remote snapshots don't need broadcast suppression — handleTransformUpdate
  // only broadcasts when userInteracting.has(), and snapshot animations
  // don't involve user interaction.

  // Apply transforms with animation
  // Snapshots store transforms in 1024-space; scale translations for current canvas size
  const txScale = canvasSize.value.width / 1024
  if (gesture1Ref.value && snapshot.transforms['gesture-1']) {
    const t = { ...snapshot.transforms['gesture-1'] }
    t.translateX *= txScale
    t.translateY *= txScale
    if (t.origin) t.origin = { x: t.origin.x * txScale, y: t.origin.y * txScale }
    gesture1Ref.value.setTransform(t, duration)
  }
  if (gesture2Ref.value && snapshot.transforms['gesture-2']) {
    const t = { ...snapshot.transforms['gesture-2'] }
    t.translateX *= txScale
    t.translateY *= txScale
    if (t.origin) t.origin = { x: t.origin.x * txScale, y: t.origin.y * txScale }
    gesture2Ref.value.setTransform(t, duration)
  }

  // Apply GUI controls with tweening for numeric sliders
  if (sceneRef.value && snapshot.guiControls) {
    // Controls that should NOT be applied (excluded from snapshots or keep current)
    const excludedKeys = new Set([
      'canvasResolution', 'screenSize', 'canvasScale', 'camera', 'audioInput', 'showEvents',
      'beatSyncEnabled', 'beatsPerAdvance', 'bpmDisplay', 'beatThreshold', 'transitionTime',
      'interactionTarget', 'trailSize', 'trailInputEnabled',
      'waveRotation', 'waveScale', 'seedImageRotation', 'seedImageScale',
      // Live accumulated state — synced via party broadcast, not stored in snapshots
      'waveHueShift',
      'waveSpiromotionAngle1', 'waveSpiromotionAngle2',
      'particleSpiromotionAngle1', 'particleSpiromotionAngle2',
      'spiroAngle1', 'spiroAngle2',
      'spiro3dAngle1', 'spiro3dAngle2', 'spiro3dAngle3',
      // Labels are read-only display
      'fbBlendEquationLabel', 'fbBlendSrcLabel', 'fbBlendDstLabel',
      // Transform-derived controls (state carried by snapshot transforms)
      'env0Rotation', 'env0Scale', 'env0PositionX', 'env0PositionY',
      'env1Rotation', 'env1Scale', 'env1PositionX', 'env1PositionY',
      // Party sync display (read-only, never from snapshots)
      'partyUsers', 'partyLocks',
      // Username settings are local — never applied from snapshots
      'partyShareUsername', 'partyUsername',
    ])

    // Non-numeric controls to apply immediately (booleans, strings, dropdowns)
    const immediateKeys = new Set([
      'waveVisible', 'waveOnTop', 'waveMode', 'spiromotion', 'particlesSpiromotion', 'videoOnTop', 'spiroPhaseLock',
      'seedImageVisible', 'seedImagePreset', 'seedImageUrl',
      // Colors are tweened via the color tween path below, not applied immediately
      'particlesVisible', 'particlesOnTop',
      'bloomEnabled',
      'seedMask', 'seedLumaMask', 'seedLumaMaskInvert',
      'lumaMask', 'lumaMaskInvert',
      'cameraEnabled',
      'env0UseGLB', 'env1UseGLB',
      'bgBlend', 'fbBlendMode', 'fbBlendEquation', 'fbBlendSrc', 'fbBlendDst',
      'feedbackNegative',
      'vertexJitterEnabled', 'beatSyncEnabled', 'strobeGuardEnabled', 'autoIrisEnabled', 'paletteRemapEnabled',
      'seedImageLayer', 'waveLayer', 'particleLayer',
      'mixClearEnabled', 'mixClearColor', 'mixClearAlpha',
    ])

    // Controls that should only be applied after transition completes (not animated)
    const deferredKeys = new Set(['env0AmbientRotation', 'env1AmbientRotation'])

    // Build target controls with defaults for old snapshots
    const targetControls: Partial<GUIControls> = { ...snapshot.guiControls }
    // Migrate renamed keys from old snapshots
    if ('wavey' in targetControls && !('waveY' in targetControls)) {
      targetControls.waveY = (targetControls as any).wavey
      delete (targetControls as any).wavey
    }
    if (targetControls.env0ZPosition === undefined) targetControls.env0ZPosition = 0
    if (targetControls.env1ZPosition === undefined) targetControls.env1ZPosition = 0
    if (targetControls.env0UseGLB === undefined) targetControls.env0UseGLB = false
    if (targetControls.env1UseGLB === undefined) targetControls.env1UseGLB = false
    if (targetControls.waveX === undefined) targetControls.waveX = 0
    if (targetControls.waveZ === undefined) targetControls.waveZ = 0.25
    // Default ambient rotation to 0 for old snapshots (ensures rotation drift resets)
    if (targetControls.env0AmbientRotation === undefined) targetControls.env0AmbientRotation = 0
    if (targetControls.env1AmbientRotation === undefined) targetControls.env1AmbientRotation = 0
    if (targetControls.cameraEnabled === undefined) targetControls.cameraEnabled = false
    // Legacy snapshots pre-date waveColor — original default was red. If hueshift is
    // present, apply it to red to recover the original color.
    if (targetControls.waveColor === undefined) {
      const hs = (targetControls as any).hueshift
      targetControls.waveColor = (hs !== undefined)
        ? hslToHex(hs, 1, 0.5)
        : '#ff0000'
    }
    // Newer features absent from old snapshots — turn off so the snapshot looks as recorded.
    if (targetControls.particlesVisible === undefined) targetControls.particlesVisible = false
    if (targetControls.particlesOnTop === undefined) targetControls.particlesOnTop = false
    if (targetControls.bloomEnabled === undefined) targetControls.bloomEnabled = false
    // Color defaults for features that post-date most snapshots
    if (targetControls.particleColor === undefined) targetControls.particleColor = '#ff0000'
    if (targetControls.bgColor === undefined) targetControls.bgColor = '#000000ff'
    if (targetControls.seedImageColor === undefined) targetControls.seedImageColor = '#ffffffff'
    // If a seed image preset/url is recorded but visibility key is absent, turn it on
    if (targetControls.seedImageVisible === undefined) {
      targetControls.seedImageVisible = !!(targetControls.seedImagePreset || targetControls.seedImageUrl)
    }
    // If the seed image is not visible, clear preset/url so loadSeedImage is never called.
    // Snapshots sometimes store a stale preset even when seedImageVisible=false, which
    // triggers an expensive decode (e.g. 1130ms GIF decompressFrames) for a hidden image.
    if (!targetControls.seedImageVisible) {
      targetControls.seedImagePreset = ''
      targetControls.seedImageUrl = ''
    }
    // Seed image adjustment defaults — reset to neutral if not explicitly saved
    if (targetControls.seedBrightness === undefined) targetControls.seedBrightness = 0
    if (targetControls.seedContrast === undefined) targetControls.seedContrast = 0
    // Spirowave defaults for old snapshots that predate the feature
    if (targetControls.spiroRadius1 === undefined) targetControls.spiroRadius1 = 200
    if (targetControls.spiroRadius2 === undefined) targetControls.spiroRadius2 = 100
    if (targetControls.spiroAngleInc1 === undefined) targetControls.spiroAngleInc1 = 1
    if (targetControls.spiroAngleInc2 === undefined) targetControls.spiroAngleInc2 = 3
    if (targetControls.spiroAngle1Drift === undefined) targetControls.spiroAngle1Drift = 0
    if (targetControls.spiroAngle2Drift === undefined) targetControls.spiroAngle2Drift = 0
    if (targetControls.spiroDrawCount === undefined) targetControls.spiroDrawCount = 2048
    if (targetControls.spiroHueCycle === undefined) targetControls.spiroHueCycle = 0

    // Canvas clear defaults — ensure standard clear-to-transparent behaviour on old snapshots
    if (targetControls.mixClearEnabled === undefined) targetControls.mixClearEnabled = true
    if (targetControls.mixClearColor === undefined) targetControls.mixClearColor = '#000000'
    if (targetControls.mixClearAlpha === undefined) targetControls.mixClearAlpha = 0

    // Wave opacity → waveColorAlpha migration (old snapshots used separate waveopacity slider)
    if (targetControls.waveColorAlpha === undefined)
      targetControls.waveColorAlpha = (targetControls as any).waveopacity ?? 1
    if (targetControls.bgColorAlpha === undefined)
      targetControls.bgColorAlpha = (targetControls as any).bgopacity ?? 0
    if (targetControls.seedImageColorAlpha === undefined)
      targetControls.seedImageColorAlpha = (targetControls as any).seedopacity ?? 1
    if (targetControls.particleColorAlpha === undefined)
      targetControls.particleColorAlpha = 1

    // Booleans with active callbacks — default to off if absent so leftover state can't persist
    if (targetControls.feedbackNegative === undefined) targetControls.feedbackNegative = false
    if (targetControls.vertexJitterEnabled === undefined) targetControls.vertexJitterEnabled = false
    if (targetControls.beatSyncEnabled === undefined) targetControls.beatSyncEnabled = false
    if (targetControls.strobeGuardEnabled === undefined) targetControls.strobeGuardEnabled = false
    if (targetControls.autoIrisEnabled === undefined) targetControls.autoIrisEnabled = false
    if (targetControls.paletteRemapEnabled === undefined) targetControls.paletteRemapEnabled = false

    // Stop rotation drift during transition (will be restored after transition completes)
    // Must call setAmbientRotationRate(0) to clear lastNonZeroAmbientRotation inside
    // the gesture component — setting the prop/ref to 0 alone doesn't work because the
    // prop watcher ignores zeros (spurious-zero filter). Without this, the ambient
    // rotation loop keeps running with the stale value throughout the transition.
    gesture1AmbientRotation.value = 0
    gesture2AmbientRotation.value = 0
    gesture1Ref.value?.setAmbientRotationRate(0)
    gesture2Ref.value?.setAmbientRotationRate(0)

    // Apply non-numeric controls immediately
    const immediateControls: Partial<GUIControls> = {}
    for (const key of immediateKeys) {
      if (key in targetControls && !excludedKeys.has(key)) {
        (immediateControls as any)[key] = (targetControls as any)[key]
      }
    }
    if (Object.keys(immediateControls).length > 0) {
      const _tapp0 = performance.now()
      sceneRef.value.applyGUIControls(immediateControls, false, fromRemote)
      const _tapp1 = performance.now()
      console.log(`[perf] handleLoadSnapshot applyGUIControls(immediate): ${(_tapp1-_tapp0).toFixed(1)}ms`)
    }

    // When waveMode is 'circle', auto-uncheck trailInput (mirrors waveModeCtrl.onChange behavior)
    if (targetControls.waveMode === 'circle') {
      sceneRef.value.applyGUIControls({ trailInputEnabled: false } as any, false, fromRemote)
    }

    // Handle camera enable/disable directly (emit chain from triggerCallbacks is unreliable)
    if (targetControls.cameraEnabled !== undefined) {
      handleCameraEnabledChanged(targetControls.cameraEnabled)
    }

    // Collect numeric slider controls for tweening (excluding deferred keys)
    const numericKeys: string[] = []
    const startValues: Record<string, number> = {}
    const targetValues: Record<string, number> = {}
    // Collect color controls for HSL tweening
    const colorKeys: string[] = []
    const startColors: Record<string, string> = {}
    const targetColors: Record<string, string> = {}
    const currentControls = sceneRef.value.controls

    for (const key in targetControls) {
      if (excludedKeys.has(key) || immediateKeys.has(key) || deferredKeys.has(key)) continue
      const targetVal = (targetControls as any)[key]
      if (typeof targetVal === 'number') {
        numericKeys.push(key)
        startValues[key] = (currentControls as any)[key] ?? targetVal
        targetValues[key] = targetVal
      } else if (COLOR_KEYS.has(key) && typeof targetVal === 'string') {
        const currentHex = (currentControls as any)[key]
        if (typeof currentHex === 'string' && /^#[0-9a-fA-F]{6,8}$/.test(currentHex)) {
          colorKeys.push(key)
          startColors[key] = currentHex
          targetColors[key] = targetVal
        } else {
          // No valid current color to tween from — apply immediately
          sceneRef.value.applyGUIControls({ [key]: targetVal } as any, false, fromRemote)
        }
      }
    }

    // Capture deferred values for application after transition
    const deferredEnv0Rotation = targetControls.env0AmbientRotation ?? 0
    const deferredEnv1Rotation = targetControls.env1AmbientRotation ?? 0
    // Helper to apply deferred rotation drift
    const applyDeferredRotation = () => {
      gesture1AmbientRotation.value = deferredEnv0Rotation
      gesture2AmbientRotation.value = deferredEnv1Rotation
      // Directly set rotation rate on gesture components (bypasses prop reactivity timing)
      gesture1Ref.value?.setAmbientRotationRate(deferredEnv0Rotation)
      gesture2Ref.value?.setAmbientRotationRate(deferredEnv1Rotation)
      // Update dat.gui sliders and trigger callbacks
      // Pass fromRemote to prevent re-broadcasting when applying a remote snapshot
      sceneRef.value?.applyGUIControls({
        env0AmbientRotation: deferredEnv0Rotation,
        env1AmbientRotation: deferredEnv1Rotation,
      }, false, fromRemote)
    }

    if (duration > 0) {
      // Animate numeric controls (if any)
      const startTime = performance.now()
      // Suppress palettePartyTransition on receivers so the snapshot tween drives palette
      // uniforms directly — without this, each frame restarts a new 2s palette transition,
      // keeping uniforms near the start value until the tween ends, then a second full
      // palette transition runs. Only suppress for remote snapshots (sender applies directly).
      if (fromRemote) sceneRef.value?.setSuppressPalettePartyTransition(true)

      const animateControls = () => {
        const elapsed = performance.now() - startTime
        const progress = Math.min(elapsed / duration, 1)
        // Ease out cubic (same as transform animation)
        const eased = 1 - Math.pow(1 - progress, 3)

        const frame: Partial<GUIControls> = {}
        for (const key of numericKeys) {
          ;(frame as any)[key] = startValues[key] + (targetValues[key] - startValues[key]) * eased
        }
        for (const key of colorKeys) {
          ;(frame as any)[key] = lerpHex(startColors[key], targetColors[key], eased)
        }
        if (Object.keys(frame).length > 0) {
          sceneRef.value?.applyGUIControls(frame, false, fromRemote)
        }

        if (progress < 1) {
          requestAnimationFrame(animateControls)
        } else {
          // Ensure final values are exact
          const finalControls: Partial<GUIControls> = {}
          for (const key of numericKeys) {
            ;(finalControls as any)[key] = targetValues[key]
          }
          for (const key of colorKeys) {
            ;(finalControls as any)[key] = targetColors[key]
          }
          if (Object.keys(finalControls).length > 0) {
            sceneRef.value?.applyGUIControls(finalControls, false, fromRemote)
          }

          // Re-enable palettePartyTransition now that the snapshot tween owns the palette
          if (fromRemote) sceneRef.value?.setSuppressPalettePartyTransition(false)
          // Apply deferred rotation drift after transition completes
          applyDeferredRotation()
        }
      }

      requestAnimationFrame(animateControls)
    } else {
      // Immediate application (no duration)
      const allInstant: Partial<GUIControls> = {}
      for (const key of numericKeys) {
        ;(allInstant as any)[key] = targetValues[key]
      }
      for (const key of colorKeys) {
        ;(allInstant as any)[key] = targetColors[key]
      }
      if (Object.keys(allInstant).length > 0) {
        sceneRef.value.applyGUIControls(allInstant, false, fromRemote)
      }

      // Apply rotation drift immediately (no transition)
      applyDeferredRotation()
    }
  }

  // Apply shape key values from snapshot with tweening
  if (sceneRef.value) {
    const currentShapeKeys = sceneRef.value.getShapeKeyValues()

    // Determine target shape keys for each envelope
    const getTargetShapeKeys = (envId: 'env0' | 'env1', useGLB: boolean | undefined) => {
      if (useGLB && snapshot.shapeKeys?.[envId]) {
        return { ...snapshot.shapeKeys[envId] }
      } else if (currentShapeKeys[envId]) {
        // Zero out all shape keys
        const zeroedKeys: Record<string, number> = {}
        Object.keys(currentShapeKeys[envId]).forEach(key => { zeroedKeys[key] = 0 })
        return zeroedKeys
      }
      return null
    }

    const env0TargetKeys = getTargetShapeKeys('env0', snapshot.guiControls.env0UseGLB)
    const env1TargetKeys = getTargetShapeKeys('env1', snapshot.guiControls.env1UseGLB)

    if (duration > 0 && (env0TargetKeys || env1TargetKeys)) {
      // Capture start values
      const env0StartKeys = currentShapeKeys.env0 ? { ...currentShapeKeys.env0 } : null
      const env1StartKeys = currentShapeKeys.env1 ? { ...currentShapeKeys.env1 } : null

      const startTime = performance.now()

      const animateShapeKeys = () => {
        const elapsed = performance.now() - startTime
        const progress = Math.min(elapsed / duration, 1)
        const eased = 1 - Math.pow(1 - progress, 3)

        // Interpolate env0 shape keys
        if (env0TargetKeys && env0StartKeys) {
          const interpolated: Record<string, number> = {}
          for (const key in env0TargetKeys) {
            const start = env0StartKeys[key] ?? 0
            const target = env0TargetKeys[key]
            interpolated[key] = start + (target - start) * eased
          }
          sceneRef.value?.setShapeKeyValues('env0', interpolated)
        }

        // Interpolate env1 shape keys
        if (env1TargetKeys && env1StartKeys) {
          const interpolated: Record<string, number> = {}
          for (const key in env1TargetKeys) {
            const start = env1StartKeys[key] ?? 0
            const target = env1TargetKeys[key]
            interpolated[key] = start + (target - start) * eased
          }
          sceneRef.value?.setShapeKeyValues('env1', interpolated)
        }

        if (progress < 1) {
          requestAnimationFrame(animateShapeKeys)
        } else {
          // Ensure final values are exact
          if (env0TargetKeys) {
            sceneRef.value?.setShapeKeyValues('env0', env0TargetKeys)
          }
          if (env1TargetKeys) {
            sceneRef.value?.setShapeKeyValues('env1', env1TargetKeys)
          }
        }
      }

      requestAnimationFrame(animateShapeKeys)
    } else {
      // Immediate application
      if (env0TargetKeys) {
        sceneRef.value.setShapeKeyValues('env0', env0TargetKeys)
      }
      if (env1TargetKeys) {
        sceneRef.value.setShapeKeyValues('env1', env1TargetKeys)
      }
    }

    // Apply trackball rotations with animated transition
    // Restore trackball state if saved (works with GLB or trackball mode)
    if (snapshot.trackball?.env0) {
      sceneRef.value.setTrackballState('env0', snapshot.trackball.env0, duration)
    } else {
      // Reset env0 trackball to identity rotation with no velocity
      sceneRef.value.setTrackballState('env0', {
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        velocityX: 0,
        velocityY: 0,
      }, duration)
    }
    if (snapshot.trackball?.env1) {
      sceneRef.value.setTrackballState('env1', snapshot.trackball.env1, duration)
    } else {
      // Reset env1 trackball to identity rotation with no velocity
      sceneRef.value.setTrackballState('env1', {
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        velocityX: 0,
        velocityY: 0,
      }, duration)
    }
    if (snapshot.trackball?.spiro3d) {
      sceneRef.value.setTrackballState('spiro3d', snapshot.trackball.spiro3d, duration)
    } else {
      // Reset spiro3d trackball to identity rotation with no velocity
      sceneRef.value.setTrackballState('spiro3d', {
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        velocityX: 0,
        velocityY: 0,
      }, duration)
    }

    // Restore audiomatic bindings (applied immediately, no tweening)
    sceneRef.value.setAudiomaticState(snapshot.audiomatic)
  }
}

const handleRotationChanged = (id: string, degrees: number) => {
  const ref = id === 'gesture-1' ? gesture1Ref : gesture2Ref
  ref.value?.setRotation(degrees)
}
const handleUniformScaleChanged = (id: string, value: number) => {
  const ref = id === 'gesture-1' ? gesture1Ref : gesture2Ref
  ref.value?.setUniformScale(value)
}
const handlePositionXChanged = (id: string, x: number) => {
  const ref = id === 'gesture-1' ? gesture1Ref : gesture2Ref
  ref.value?.setPositionX(x)
}
const handlePositionYChanged = (id: string, y: number) => {
  const ref = id === 'gesture-1' ? gesture1Ref : gesture2Ref
  ref.value?.setPositionY(y)
}
const handleTrackballReset = (envId: string) => {
  if (envId === 'spiro3d') {
    // Zero quaternion spin drift and angle drifts before setTrackballState
    // so reanchorDrift() (called inside) sees zero rates
    sceneRef.value?.applyGUIControls({
      spiro3dQuatDriftX: 0,
      spiro3dQuatDriftY: 0,
      spiro3dAngle1Drift: 0,
      spiro3dAngle2Drift: 0,
      spiro3dAngle3Drift: 0,
    })
  }
  const identityState = { rotation: { x: 0, y: 0, z: 0, w: 1 }, velocityX: 0, velocityY: 0 }
  sceneRef.value?.setTrackballState(envId as 'env0' | 'env1' | 'spiro3d', identityState, 0, true)
  broadcastTrackball?.(envId, identityState)
}

const handleActivate = (id: string) => {
  activeGestureId.value = id
}

// Handle new snapshot saved - highlight it if beat sync is not running
const handleSnapshotSaved = (snapshotId: string) => {
  if (!beatSyncEnabled.value) {
    selectedSnapshotId.value = snapshotId
  }
}

// Camera enable/disable handler
let _cameraEnablingInProgress = false
const handleCameraEnabledChanged = async (enabled: boolean) => {
  console.log('Camera enabled:', enabled)
  if (enabled) {
    // Guard against duplicate concurrent calls (direct call + emit chain both fire on snapshot load)
    if (_cameraEnablingInProgress) {
      console.log('[perf] handleCameraEnabledChanged: skipping duplicate call')
      return
    }
    _cameraEnablingInProgress = true
    try {
      // Auto-select first camera if none selected (e.g. loading snapshot with camera on)
      if (!currentCameraId.value && availableCameras.value.length > 0) {
        await switchCamera(availableCameras.value[0].deviceId)
      }
      const _tev0 = performance.now()
      const labelsBefore = availableCameras.value.map(c => c.label).join(',')
      await enableVideo()
      console.log(`[perf] enableVideo: ${(performance.now()-_tev0).toFixed(1)}ms`)
      // Wait for prop changes to propagate before rebuilding GUI
      // (enableVideo updates currentCameraId + re-enumerates cameras)
      await nextTick()
      // Only rebuild if camera device labels changed (first-time permission grant only)
      const labelsAfter = availableCameras.value.map(c => c.label).join(',')
      if (labelsAfter !== labelsBefore && sceneRef.value) {
        const _trg0 = performance.now()
        sceneRef.value.rebuildGUI()
        reparentDatGui()
        console.log(`[perf] rebuildGUI: ${(performance.now()-_trg0).toFixed(1)}ms`)
      } else {
        console.log('[perf] rebuildGUI: skipped (labels unchanged)')
      }
    } finally {
      _cameraEnablingInProgress = false
    }
  } else {
    disableVideo()
  }
}

// Audio enable/disable handler
const handleAudioEnabledChanged = (enabled: boolean) => {
  console.log('Audio enabled:', enabled)
  if (enabled) {
    enableAudio()
  } else {
    disableAudio()
  }
}

// Beat sync event handlers
const handleBeatSyncEnabledChanged = (enabled: boolean) => {
  beatSyncEnabled.value = enabled
  if (enabled) {
    startBeatDetector()
  } else {
    stopBeatDetector()
  }
}

const handleBeatsPerAdvanceChanged = (beats: number) => {
  beatsPerAdvance.value = beats
}

const handleBeatThresholdChanged = (sliderValue: number) => {
  beatThreshold.value = 2.5 - sliderValue
  // This callback allows the GUI to update it
}

const handleFftSizeChanged = (size: number) => {
  if (analyser.value) {
    analyser.value.fftSize = size
    dataArray.value = new Float32Array(size)
  }
  if (peerAnalyserRef.value) {
    peerAnalyserRef.value.fftSize = size
    peerDataArrayRef.value = new Float32Array(size)
  }
}

const handleTransitionTimeChanged = (time: number) => {
  transitionTime.value = time
}

const handleTapTempo = () => {
  tapTempo()
}

const handleManualBpmSet = (value: number) => {
  bpm.value = value
  startManualBPM()
}

// Suspend/resume AffineGesture events based on trail input toggle
// Sync voice state to GUI mic button
watch([voiceActive, voiceMuted, voicePeers], ([active, muted, peers]) => {
  if (sceneRef.value) {
    sceneRef.value.controls.partyMicrophone = active as boolean
    sceneRef.value.updateVoiceUI(active as boolean, muted as boolean, (peers as Map<string, unknown>).size)
  }
})

// When AV source stream changes while mic is active, hot-swap the voice send tracks
watch(stream, (newStream) => {
  if (voiceActive.value && sceneRef.value?.controls?.partyMicrophone) {
    setVoiceLocalStream(newStream)
  }
})

watch(
  [
    () => sceneRef.value?.controls?.trailInputEnabled,
    () => sceneRef.value?.controls?.interactionTarget,
  ],
  ([trailEnabled, interactionTarget]) => {
    const gesture1El = document.getElementById('gesture-1')
    const gesture2El = document.getElementById('gesture-2')

    // In trail mode, or when a wave/seed target is selected, env gestures don't receive pointer events
    const envDisabled = !!trailEnabled
      || interactionTarget === 'wave-affine'
      || interactionTarget === 'wave-trail'
      || interactionTarget === 'wave-trackball'
      || interactionTarget === 'seed-affine'
    if (gesture1El) gesture1El.style.pointerEvents = envDisabled ? 'none' : ''
    if (gesture2El) gesture2El.style.pointerEvents = envDisabled ? 'none' : ''
    // wave/seed pointer-events are driven reactively by waveGestureActive / seedGestureActive computed props
  },
)

// Retry applying pending full state once snapshot panel has loaded its snapshots.
// This covers HMR and slow-mount cases where onFullState fired before the panel was ready.
watch(snapshotPanelRef, (panel) => {
  if (!panel || !_pendingFullState) return
  const state = _pendingFullState
  const snapshots = panel.getSnapshots()
  const activeSnapshot = snapshots.find((s: any) => s.id === state.activeSnapshotId)
  if (!activeSnapshot) return
  _pendingFullState = null
  const totalDuration = state.activeSnapshotDuration ?? 0
  const elapsed = state.activeSnapshotLoadTime ? Date.now() - state.activeSnapshotLoadTime : totalDuration
  handleLoadSnapshot(activeSnapshot, Math.max(0, totalDuration - elapsed), true)
})

const swapActiveGesture = () => {
  activeGestureId.value =
    activeGestureId.value === 'gesture-1' ? 'gesture-2' : 'gesture-1'
}

onMounted(async () => {
  // Initialize CSS variable for canvas size
  const root = document.documentElement
  root.style.setProperty('--canvas-size', `${canvasSize.value.width}px`)

  // Sync z-depth when env tab is clicked in dat.gui
  setOnEnvTabSelect(envIndex => {
    activeGestureId.value = envIndex === 0 ? 'gesture-1' : 'gesture-2'
  })

  // Restore username settings immediately — before async ops so onFullState timer sees them
  if (sceneRef.value) {
    const savedUsername = localStorage.getItem('touchfractal-username') || ''
    const savedShare = localStorage.getItem('touchfractal-share-username') === 'true'
    if (savedUsername) sceneRef.value.controls.partyUsername = savedUsername
    if (savedShare) sceneRef.value.controls.partyShareUsername = savedShare
  }

  await initMedia()

  // Enumerate available cameras and audio inputs after media initialization
  await enumerateCameras()
  await enumerateAudioInputs()

  // Register the dat.GUI wrapper so setupGUI() can reparent into it immediately
  // on every GUI rebuild or HMR remount — before rebuildGUI() fires below.
  setDatGuiZone(datGuiZoneRef.value)

  // dat.GUI element reference — declared here so it's in scope for both the rebuildGUI
  // initialisation block below and the touch-event handlers registered later.
  let datGuiEl: HTMLElement | null = null

  // Notify the scene to rebuild GUI with device lists
  if (sceneRef.value) {
    sceneRef.value.rebuildGUI()
    datGuiEl = reparentDatGui()
  }

  // Re-apply client list after GUI rebuild (it may have arrived before GUI was ready)
  if (latestClientList && sceneRef.value) {
    sceneRef.value.updateClientList(latestClientList, clientId.value)
    updateSyncDriver(latestClientList)
  }

  // --- Party Chat wiring ---
  if (sceneRef.value) {

    // Wire username change callback
    sceneRef.value.setOnUsernameChange((username: string) => {
      localStorage.setItem('touchfractal-username', username)
      if (sceneRef.value?.controls.partyShareUsername) {
        broadcastSetUsername(username)
      }
    })

    // Wire audio host toggle callback
    sceneRef.value.setOnAudioHostChange((enabled: boolean) => {
      sceneRef.value?.setAudioHost(enabled)
      if (enabled) {
        sceneRef.value?.setBroadcastAudioOffsets(broadcastAudioOffsets)
        socket.value?.send(JSON.stringify({ type: 'audio-host-start', clientId: clientId.value }))
      } else {
        sceneRef.value?.setBroadcastAudioOffsets(null)
        socket.value?.send(JSON.stringify({ type: 'audio-host-stop', clientId: clientId.value }))
      }
    })

    // Wire peer audio toggle callback — also selects/deselects in AV Source dropdown
    sceneRef.value.setOnPeerAudioChange((enabled: boolean) => {
      if (enabled) {
        // Auto-join receive-only if not already in voice (mic join keeps sending)
        if (!voiceActive.value) joinVoice(null)
        handleSwitchAudioInput(PEER_AUDIO_DEVICE_ID)
        sceneRef.value?.applyGUIControls({ audioInput: PEER_AUDIO_DEVICE_ID } as any)
      } else {
        disconnectPeerAudio()
        const fallback = availableAudioInputs.value[0]?.deviceId ?? ''
        if (fallback) {
          handleSwitchAudioInput(fallback)
          sceneRef.value?.applyGUIControls({ audioInput: fallback } as any)
        }
        // Leave voice if mic is also off
        if (!sceneRef.value?.controls?.partyMicrophone) leaveVoice()
      }
    })

    // Wire microphone (voice chat) toggle callback
    // Mic ON = share current AV source audio with peers; Mic OFF = leave (or drop to receive-only)
    sceneRef.value.setOnMicrophoneChange((enabled: boolean) => {
      if (enabled) {
        if (voiceActive.value) {
          // Already in receive-only mode — add our audio stream
          setVoiceLocalStream(stream.value)
        } else {
          joinVoice(stream.value)
        }
      } else {
        if (sceneRef.value?.controls?.partyPeerAudio && voiceActive.value) {
          // Keep connection alive for receiving peer audio, just stop sending
          setVoiceLocalStream(null)
        } else {
          leaveVoice()
        }
      }
    })
    sceneRef.value.setOnToggleMute(() => {
      toggleVoiceMute()
    })

    // Wire share toggle callback
    sceneRef.value.setOnShareUsernameChange((enabled: boolean) => {
      localStorage.setItem('touchfractal-share-username', String(enabled))
      const username = sceneRef.value?.controls.partyUsername || ''
      if (enabled && username) {
        broadcastSetUsername(username)
      } else if (!enabled) {
        broadcastSetUsername('')
      }
    })

    // Broadcast username now that everything is set up (handles case where onFullState fired early)
    const _share = sceneRef.value.controls.partyShareUsername
    const _username = sceneRef.value.controls.partyUsername
    if (_share && _username) {
      broadcastSetUsername(_username)
    }

    // Wire message send callback
    sceneRef.value.setOnMessageSend((text: string, toClientId?: string) => {
      broadcastChatMessage(text, toClientId)
      // For broadcasts, sender adds own message to log (server excludes sender)
      // For DMs, server echoes to sender, so only add locally for broadcasts
      if (!toClientId) {
        sceneRef.value?.addChatMessage('(you)', text, false)
      }
    })
  }

  // Request live state from party peers on mount — covers HMR where the WebSocket stays
  // connected and onFullState never fires, leaving the reloaded component with default state.
  if (isPartyRoute.value) {
    setTimeout(() => broadcastSyncRequest(), 400)
  }

  // Check for shared snapshot in URL and load it
  const { snapshot: sharedSnapshot, error: shareError } = parseShareURL()
  if (shareError) {
    // Show error message for broken/incomplete share links
    setTimeout(() => {
      alert(shareError)
      clearShareURL()
    }, 100)
  } else if (sharedSnapshot) {
    // Wait a bit for scene to be fully initialized before loading
    setTimeout(() => {
      // Convert ShareableSnapshot to Snapshot (add empty thumbnail since we don't have it)
      const snapshotToLoad: Snapshot = {
        ...sharedSnapshot,
        thumbnail: '', // Shared snapshots don't include thumbnails
      }
      handleLoadSnapshot(snapshotToLoad, 0) // Instant load, no transition
      clearShareURL() // Remove the hash from URL after loading
      console.log('Loaded shared snapshot from URL')
    }, 500)
  }

  // Add keyboard listeners
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.code === 'Tab') {
      event.preventDefault() // Prevent focus change
      swapActiveGesture()
    } else if (event.code === 'KeyC' && event.metaKey && !event.shiftKey && !event.altKey) {
      // Cmd+C: copy canvas to clipboard as PNG
      // ClipboardItem must be called within the user gesture; pass a Promise<Blob>
      // so clipboard.write() stays synchronous while blob creation is async.
      event.preventDefault()
      const canvas = sceneRef.value?.canvasEl
      if (canvas) {
        navigator.clipboard.write([
          new ClipboardItem({
            'image/png': new Promise<Blob>((resolve, reject) => {
              canvas.toBlob(blob => {
                if (blob) resolve(blob)
                else reject(new Error('toBlob returned null'))
              }, 'image/png')
            }),
          }),
        ]).catch(err => console.error('Clipboard write failed:', err))
      }
    } else if (event.code === 'Digit4' && event.altKey && event.shiftKey) {
      // Option+Shift+4: start recording landscape 1920×1080
      event.preventDefault()
      console.log('[recording] Option+Shift+4 keydown fired')
      startRecording(true)
    } else if (event.code === 'Digit5' && event.altKey && event.shiftKey) {
      // Option+Shift+5: start recording portrait 1080×1920
      event.preventDefault()
      console.log('[recording] Option+Shift+5 keydown fired')
      startRecording()
    } else if (event.code === 'Period' && !event.metaKey && !event.altKey && !event.shiftKey && !event.ctrlKey && event.target === document.body) {
      // .: stop recording (bare period, not inside an input)
      if (isRecording.value) {
        event.preventDefault()
        stopRecording()
      }
    } else if (event.code === 'Space' && event.target === document.body) {
      event.preventDefault() // Prevent page scroll
      if (event.shiftKey) {
        // Shift + Space: toggle all UI (snapshots, dat.gui, and borders)
        toggleUI()
      } else if (!event.altKey && !event.metaKey) {
        // Space only: toggle borders
        toggleBorders()
      }
    } else if (
      (event.code === 'Digit1' || event.code === 'Digit2') &&
      !event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey &&
      event.target === document.body
    ) {
      event.preventDefault()
      const res = event.code === 'Digit1' ? '1024x1024' : '2048x2048'
      sceneRef.value?.applyGUIControls({ canvasResolution: res })
    } else if (
      (event.code === 'KeyI' || event.code === 'KeyW' || event.code === 'KeyE') &&
      !event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey &&
      event.target === document.body
    ) {
      event.preventDefault()
      const current = sceneRef.value?.controls?.interactionTarget
      let next: typeof current
      if (event.code === 'KeyI') {
        // i: toggle seed/image interaction target
        next = current === 'seed-affine' ? 'env-affine' : 'seed-affine'
      } else if (event.code === 'KeyW') {
        // w: toggle wave interaction target (respects trail mode)
        const waveActive = current === 'wave-affine' || current === 'wave-trail'
        if (waveActive) {
          next = 'env-affine'
        } else {
          const waveMode = sceneRef.value?.controls?.waveMode
          next = waveMode === 'trail' ? 'wave-trail' : 'wave-affine'
        }
      } else {
        // e: return to envelope interaction target
        next = 'env-affine'
      }
      if (next && next !== current) {
        sceneRef.value?.applyGUIControls({ interactionTarget: next })
        broadcastControlChange('interactionTarget', next, true)
      }
    }
  }

  // Add double-click listener to swap active gesture
  const handleDoubleClick = () => {
    swapActiveGesture()
  }

  // Add double-tap and triple-tap support for touch devices
  let tapTimes: number[] = []
  const multiTapThreshold = 300 // ms

  const handleTouchEnd = (event: TouchEvent) => {
    // Only handle single-finger taps
    if (event.changedTouches.length !== 1) return

    // Ignore taps whose coordinates fall within the dat.GUI panel.
    // On iOS, when a dat.GUI folder expands under the finger the layout shifts and
    // the browser re-routes touchend to whatever element is now at that coordinate
    // (scaledContainer), so checking event.target is not enough — we must check
    // whether the touch POSITION is inside the GUI panel rect.
    const touch = event.changedTouches[0]
    const guiPanel = datGuiEl ?? (document.querySelector('.dg.ac') as HTMLElement | null)
    if (guiPanel) {
      const r = guiPanel.getBoundingClientRect()
      if (touch.clientX >= r.left && touch.clientX <= r.right &&
          touch.clientY >= r.top  && touch.clientY <= r.bottom) return
    }
    // Also guard by DOM ancestry for any other overlay leakage
    if ((event.target as Element | null)?.closest('.dg')) return

    const now = Date.now()

    // Remove old taps outside the threshold window
    tapTimes = tapTimes.filter(t => now - t < multiTapThreshold * 2)
    tapTimes.push(now)

    // Check for triple tap (3 taps within threshold)
    if (tapTimes.length >= 3) {
      const lastThree = tapTimes.slice(-3)
      if (lastThree[2] - lastThree[0] < multiTapThreshold * 2) {
        // Triple tap detected - toggle UI visibility
        event.preventDefault()
        toggleUI()
        tapTimes = [] // Reset
        return
      }
    }

    // Check for double tap (2 taps within threshold)
    if (tapTimes.length >= 2) {
      const lastTwo = tapTimes.slice(-2)
      if (lastTwo[1] - lastTwo[0] < multiTapThreshold) {
        // Double tap detected - swap active gesture
        event.preventDefault()
        swapActiveGesture()
        // Don't reset completely, keep last tap for potential triple-tap
      }
    }
  }

  window.addEventListener('keydown', handleKeyDown)
  const scaledContainer = document.getElementById('scaledContainer')
  if (scaledContainer) {
    scaledContainer.addEventListener('dblclick', handleDoubleClick)
    scaledContainer.addEventListener('touchend', handleTouchEnd)

    // Trail drawing listeners
    scaledContainer.addEventListener('mousedown', handleTrailPointerDown as EventListener)
    scaledContainer.addEventListener('mousemove', handleTrailPointerMove as EventListener)
    scaledContainer.addEventListener('mouseup', handleTrailPointerUp)
    scaledContainer.addEventListener('touchstart', handleTrailPointerDown as EventListener)
    scaledContainer.addEventListener('touchmove', handleTrailPointerMove as EventListener)
    scaledContainer.addEventListener('touchend', handleTrailPointerUp)
  }

  // Panel swipe gestures
  const SWIPE_MIN_X = 60  // minimum horizontal swipe distance
  const SWIPE_MAX_Y = 80  // maximum vertical drift allowed
  const EDGE_ZONE = 30    // px from screen edge to trigger show-panel swipe

  const hideAllPanels = () => {
    uiVisible.value = false
    setSnapshotPanelVisible(false)
    setDatGuiVisible(false)
    sceneRef.value?.closeAudiomaticPopup()
    hideAllTooltips()
  }

  // Swipe on snapshot panel (any horizontal swipe) to hide both
  const snapshotPanelEl = document.querySelector('.snapshot-panel') as HTMLElement | null
  let snapshotSwipeStart = { x: 0, y: 0 }
  const onSnapshotTouchStart = (e: TouchEvent) => {
    snapshotSwipeStart = { x: e.touches[0].clientX, y: e.touches[0].clientY }
  }
  const onSnapshotTouchEnd = (e: TouchEvent) => {
    if (!snapshotPanelVisible.value) return
    const dx = Math.abs(e.changedTouches[0].clientX - snapshotSwipeStart.x)
    const dy = Math.abs(e.changedTouches[0].clientY - snapshotSwipeStart.y)
    if (dx > SWIPE_MIN_X && dy < SWIPE_MAX_Y) hideAllPanels()
  }
  if (snapshotPanelEl) {
    snapshotPanelEl.addEventListener('touchstart', onSnapshotTouchStart, { passive: true })
    snapshotPanelEl.addEventListener('touchend', onSnapshotTouchEnd, { passive: true })
  }

  // Swipe start position for dat.GUI hide gesture. Tracked in the window capture handler
  // (not on datGuiEl directly) so iOS touchstart is always recorded regardless of whether
  // it bubbles through the dat.GUI's internal elements.
  let guiSwipeStart: { x: number; y: number } | null = null

  // Snapshot panel swipe tracking (kept element-level since it works reliably on the left side)
  // Edge swipe on window to show hidden panels.
  // Registered at capture phase so we can stopPropagation() before AffineGesture sees the touch.
  let edgeSwipeStart: { x: number; y: number; side: 'left' | 'right' } | null = null
  let edgeSwipeActive = false

  // ── Two-finger pixel-pinned affine gesture ─────────────────────────────────
  // Handled at window capture phase so both fingers are visible regardless of
  // which stacked AffineGesture overlay each finger happened to land on.
  let _tfActive = false
  let _tfId1 = -1
  let _tfId2 = -1
  let _tfPrev1 = { x: 0, y: 0 }
  let _tfPrev2 = { x: 0, y: 0 }
  let _tfFrameProcessed = false
  let _tfSuppressedGesture: ReturnType<typeof _getActiveTwoFingerGesture> = null

  const _getActiveTwoFingerGesture = () => {
    const target = sceneRef.value?.controls?.interactionTarget
    if (target === 'wave-affine') return gestureWaveRef.value
    if (target === 'seed-affine') return gestureSeedRef.value
    if (target === 'env-affine') {
      return activeGestureId.value === 'gesture-1' ? gesture1Ref.value : gesture2Ref.value
    }
    return null
  }

  const handleTwoFingerTouchStart = (ev: TouchEvent) => {
    if (_tfActive) return // already tracking a gesture pair; don't overwrite
    if (ev.targetTouches.length < 2) return // fingers on different elements — let native handlers work
    const tgt = ev.target as Element
    if (tgt.closest('.dg') || tgt.closest('.snapshot-panel')) return
    const gesture = _getActiveTwoFingerGesture()
    if (!gesture) return

    _tfActive = true
    _tfFrameProcessed = false
    // Use targetTouches so we track the two fingers that are actually on this element
    _tfId1 = ev.targetTouches[0].identifier
    _tfId2 = ev.targetTouches[1].identifier
    _tfPrev1 = { x: ev.targetTouches[0].clientX, y: ev.targetTouches[0].clientY }
    _tfPrev2 = { x: ev.targetTouches[1].clientX, y: ev.targetTouches[1].clientY }
    _tfSuppressedGesture = gesture
    gesture.suppressNative(true)
    gesture.clearVelocityHistory()
  }

  const handleTwoFingerTouchMove = (ev: TouchEvent) => {
    if (!_tfActive) return
    const tgt = ev.target as Element
    if (tgt.closest('.dg') || tgt.closest('.snapshot-panel')) return

    // Prevent scroll, but do NOT stopPropagation — other elements use their own
    // native handlers independently. The suppressed element skips native processing
    // via its externalGestureActive flag set in handleTwoFingerTouchStart.
    ev.preventDefault()

    // Only apply the gesture once per animation frame even if both fingers fire
    if (_tfFrameProcessed) return
    _tfFrameProcessed = true
    requestAnimationFrame(() => { _tfFrameProcessed = false })

    const t1 = Array.from(ev.touches).find(t => t.identifier === _tfId1)
    const t2 = Array.from(ev.touches).find(t => t.identifier === _tfId2)
    if (!t1 || !t2) return

    const f1c = { x: t1.clientX, y: t1.clientY }
    const f2c = { x: t2.clientX, y: t2.clientY }
    _tfSuppressedGesture?.applyTwoFingerGesture(_tfPrev1, _tfPrev2, f1c, f2c)
    _tfPrev1 = f1c
    _tfPrev2 = f2c
  }

  const handleTwoFingerTouchEnd = (ev: TouchEvent) => {
    if (!_tfActive) return
    // Only respond to events that involve one of our tracked finger identifiers
    const liftedIds = Array.from(ev.changedTouches).map(t => t.identifier)
    if (!liftedIds.includes(_tfId1) && !liftedIds.includes(_tfId2)) return
    // Release suppression BEFORE the event propagates so the element's native
    // handleTouchEnd can fire. On 2→1, start1Gesture(touch, preserveDrift=true)
    // keeps delta arrays intact for drift; on 2→0, end1Gesture() reads them.
    _tfSuppressedGesture?.suppressNative(false)
    _tfSuppressedGesture = null
    _tfActive = false
    _tfFrameProcessed = false
  }
  // ──────────────────────────────────────────────────────────────────────────

  const handleEdgeTouchStart = (e: TouchEvent) => {
    const x = e.touches[0].clientX
    const y = e.touches[0].clientY
    // Case 1: edge swipe to restore hidden UI
    if (!uiVisible.value && (x <= EDGE_ZONE || x >= window.innerWidth - EDGE_ZONE)) {
      edgeSwipeStart = { x, y, side: x <= EDGE_ZONE ? 'left' : 'right' }
      edgeSwipeActive = true
      e.stopPropagation()
      return
    }
    edgeSwipeStart = null
    edgeSwipeActive = false
    // Case 2: track touch for dat.GUI hide-swipe.
    // Use the fixed 100vh zone div's bounding rect — stable on iOS regardless of
    // dat.GUI scroll state or dynamic height.
    if (datGuiVisible.value && datGuiZoneRef.value) {
      const r = datGuiZoneRef.value.getBoundingClientRect()
      guiSwipeStart = (x >= r.left && x <= r.right) ? { x, y } : null
    } else {
      guiSwipeStart = null
    }
  }
  const handleEdgeTouchMove = (e: TouchEvent) => {
    if (edgeSwipeActive) e.stopPropagation()
  }
  const handleEdgeTouchEnd = (e: TouchEvent) => {
    if (edgeSwipeActive) e.stopPropagation()
    edgeSwipeActive = false

    // Case 1: edge swipe to restore hidden UI
    if (edgeSwipeStart) {
      const dx = e.changedTouches[0].clientX - edgeSwipeStart.x
      const dy = Math.abs(e.changedTouches[0].clientY - edgeSwipeStart.y)
      const isValidSwipe = dy < SWIPE_MAX_Y && (
        (edgeSwipeStart.side === 'left' && dx > SWIPE_MIN_X) ||
        (edgeSwipeStart.side === 'right' && dx < -SWIPE_MIN_X)
      )
      if (isValidSwipe) {
        uiVisible.value = true
        setSnapshotPanelVisible(true)
        setDatGuiVisible(true)
      }
      edgeSwipeStart = null
      return
    }

    // Case 2: swipe on dat.GUI to hide
    if (guiSwipeStart && datGuiVisible.value) {
      const dx = Math.abs(e.changedTouches[0].clientX - guiSwipeStart.x)
      const dy = Math.abs(e.changedTouches[0].clientY - guiSwipeStart.y)
      if (dx > SWIPE_MIN_X && dy < SWIPE_MAX_Y) hideAllPanels()
    }
    guiSwipeStart = null
  }
  window.addEventListener('touchstart', handleEdgeTouchStart, { capture: true })
  window.addEventListener('touchmove', handleEdgeTouchMove, { capture: true })
  window.addEventListener('touchend', handleEdgeTouchEnd, { capture: true })
  window.addEventListener('touchstart', handleTwoFingerTouchStart, { capture: true })
  window.addEventListener('touchmove', handleTwoFingerTouchMove, { capture: true, passive: false })
  window.addEventListener('touchend', handleTwoFingerTouchEnd, { capture: true })
  window.addEventListener('touchcancel', handleTwoFingerTouchEnd, { capture: true })

  // Cleanup on unmount
  return () => {
    window.removeEventListener('keydown', handleKeyDown)
    window.removeEventListener('touchstart', handleEdgeTouchStart, { capture: true })
    window.removeEventListener('touchmove', handleEdgeTouchMove, { capture: true })
    window.removeEventListener('touchend', handleEdgeTouchEnd, { capture: true })
    window.removeEventListener('touchstart', handleTwoFingerTouchStart, { capture: true })
    window.removeEventListener('touchmove', handleTwoFingerTouchMove, { capture: true })
    window.removeEventListener('touchend', handleTwoFingerTouchEnd, { capture: true })
    window.removeEventListener('touchcancel', handleTwoFingerTouchEnd, { capture: true })
    if (scaledContainer) {
      scaledContainer.removeEventListener('dblclick', handleDoubleClick)
      scaledContainer.removeEventListener('touchend', handleTouchEnd)
      scaledContainer.removeEventListener('mousedown', handleTrailPointerDown as EventListener)
      scaledContainer.removeEventListener('mousemove', handleTrailPointerMove as EventListener)
      scaledContainer.removeEventListener('mouseup', handleTrailPointerUp)
      scaledContainer.removeEventListener('touchstart', handleTrailPointerDown as EventListener)
      scaledContainer.removeEventListener('touchmove', handleTrailPointerMove as EventListener)
      scaledContainer.removeEventListener('touchend', handleTrailPointerUp)
    }
    if (snapshotPanelEl) {
      snapshotPanelEl.removeEventListener('touchstart', onSnapshotTouchStart)
      snapshotPanelEl.removeEventListener('touchend', onSnapshotTouchEnd)
    }
  }
})

const _persist = () => sceneRef.value?.persistState()
// beforeunload works on desktop; pagehide + visibilitychange cover iOS Safari
window.addEventListener('beforeunload', _persist)
window.addEventListener('pagehide', _persist)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') _persist()
})
</script>

<template>
  <!-- Snapshot panel - fixed to viewport -->
  <SnapshotPanel
    ref="snapshotPanelRef"
    :canvas-el="sceneRef?.canvasEl || null"
    :request-capture="sceneRef?.requestCapture"
    :transforms="getNormalizedTransforms"
    :gui-controls="(sceneRef?.controls || {}) as GUIControls"
    :shape-keys="sceneRef?.getShapeKeyValues()"
    :trackball="sceneRef?.getTrackballState()"
    :audiomatic-state="sceneRef?.getAudiomaticState()"
    :transition-time="transitionTime"
    :selected-snapshot-id="selectedSnapshotId"
    :broadcast-snapshot-add="broadcastSnapshotAdd"
    :broadcast-snapshot-delete="broadcastSnapshotDelete"
    :broadcast-snapshot-reorder="broadcastSnapshotReorder"
    :preload-snapshot="(s) => sceneRef?.preloadSnapshot(s)"
    @load-snapshot="handleLoadSnapshot"
    @snapshot-saved="handleSnapshotSaved"
  />

  <div id="positionWrapper">
    <div id="scaledContainer" :class="{ 'env-affine': envAffineActive, 'show-env-borders': showEnvelopeBorders }">
      <p id="events" style="position: absolute"></p>

      <!-- Three.js canvas -->
      <FractalScene
        ref="sceneRef"
        :stream="stream"
        :analyser="activeAnalyser"
        :data-array="activeDataArray"
        :ensure-audio-context-running="ensureAudioContextRunning"
        :available-cameras="availableCameras"
        :current-camera-id="currentCameraId"
        :switch-camera="switchCamera"
        :available-audio-inputs="augmentedAudioInputs"
        :current-audio-input-id="currentAudioInputId"
        :switch-audio-input="handleSwitchAudioInput"
        :set-resize-type="setResizeType"
        :active-gesture-id="activeGestureId"
        :broadcast-control-change="broadcastControlChange"
        :broadcast-trackball="broadcastTrackball"
        :broadcast-shape-keys="broadcastShapeKeys"
        :is-party-mode="isPartyRoute"
        :on-join-party="handleJoinParty"
        @canvas-size-changed="handleCanvasSizeChanged"
        @video-scale-changed="handleVideoScaleChanged"
        @ambient-rotation-changed="handleAmbientRotationChanged"
        @scale-changed="handleScaleChanged"
        @drift-friction-changed="handleDriftFrictionChanged"
        @bounce-radius-changed="handleBounceRadiusChanged"
        @camera-enabled-changed="handleCameraEnabledChanged"
        @audio-enabled-changed="handleAudioEnabledChanged"
        @beat-sync-enabled-changed="handleBeatSyncEnabledChanged"
        @beats-per-advance-changed="handleBeatsPerAdvanceChanged"
        @beat-threshold-changed="handleBeatThresholdChanged"
        @transition-time-changed="handleTransitionTimeChanged"
        @fft-size-changed="handleFftSizeChanged"
        @tap-tempo="handleTapTempo"
        @manual-bpm-set="handleManualBpmSet"
        @rotation-changed="handleRotationChanged"
        @uniform-scale-changed="handleUniformScaleChanged"
        @position-x-changed="handlePositionXChanged"
        @position-y-changed="handlePositionYChanged"
        @trackball-reset="handleTrackballReset"
        @about-clicked="showAbout = true"
        @audiomatic-offset="handleAudiomaticOffset"
      />

      <!-- Interactive gesture elements overlaid -->
      <AffineGesture
        ref="gesture1Ref"
        id="gesture-1"
        :initial-width="canvasSize.width"
        :initial-height="canvasSize.height"
        :stream="stream"
        :video-scale="videoScale"
        :ambient-rotation="gesture1AmbientRotation"
        :drift-friction="driftFriction"
        :bounce-radius="scaledBounceRadius"
        :is-active="activeGestureId === 'gesture-1'"
        :borders-visible="bordersVisible"
        :is-locked-by-remote="isLockedByRemote('gesture-1')"
        :style="{ zIndex: activeGestureId === 'gesture-1' ? 1 : 0 }"
        @transform-update="handleTransformUpdate"
        @activate="handleActivate"
        @rotation-drift-changed="handleRotationDriftChanged"
        @drift-started="(dX, dY, rD) => handleDriftStarted('gesture-1', dX, dY, rD)"
        @coast-ended="() => handleCoastEnded('gesture-1')"
        @lock-requested="(isDrag: boolean) => handleLockRequested('gesture-1', isDrag)"
        @lock-released="() => { userInteracting.delete('gesture-1'); releaseLock('gesture-1') }"
      />

      <AffineGesture
        ref="gesture2Ref"
        id="gesture-2"
        :initial-width="canvasSize.width"
        :initial-height="canvasSize.height"
        :stream="stream"
        :video-scale="videoScale"
        :ambient-rotation="gesture2AmbientRotation"
        :drift-friction="driftFriction"
        :bounce-radius="scaledBounceRadius"
        :is-active="activeGestureId === 'gesture-2'"
        :borders-visible="bordersVisible"
        :is-locked-by-remote="isLockedByRemote('gesture-2')"
        :style="{ zIndex: activeGestureId === 'gesture-2' ? 1 : 0 }"
        @transform-update="handleTransformUpdate"
        @activate="handleActivate"
        @rotation-drift-changed="handleRotationDriftChanged"
        @drift-started="(dX, dY, rD) => handleDriftStarted('gesture-2', dX, dY, rD)"
        @coast-ended="() => handleCoastEnded('gesture-2')"
        @lock-requested="(isDrag: boolean) => handleLockRequested('gesture-2', isDrag)"
        @lock-released="() => { userInteracting.delete('gesture-2'); releaseLock('gesture-2') }"
      />

      <!-- Invisible gesture overlays for wave and seed-image affine control -->
      <AffineGesture
        ref="gestureWaveRef"
        id="gesture-wave"
        :initial-width="canvasSize.width"
        :initial-height="canvasSize.height"
        :ambient-rotation="0"
        :drift-friction="driftFriction"
        :bounce-radius="0"
        :is-active="waveGestureActive"
        :borders-visible="false"
        :is-locked-by-remote="false"
        :stream="null"
        :video-scale="100"
        :style="{ zIndex: 2, pointerEvents: waveGestureActive ? 'auto' : 'none' }"
        @transform-update="handleWaveTransformUpdate"
      />
      <AffineGesture
        ref="gestureSeedRef"
        id="gesture-seed"
        :initial-width="canvasSize.width"
        :initial-height="canvasSize.height"
        :ambient-rotation="0"
        :drift-friction="driftFriction"
        :bounce-radius="0"
        :is-active="seedGestureActive"
        :borders-visible="false"
        :is-locked-by-remote="false"
        :stream="null"
        :video-scale="100"
        :style="{ zIndex: 2, pointerEvents: seedGestureActive ? 'auto' : 'none' }"
        @transform-update="handleSeedTransformUpdate"
      />

      <div id="dataviewer"></div>
    </div>
  </div>

  <AboutOverlay v-model="showAbout" />

  <!-- Wrapper for the dat.GUI panel. After rebuildGUI, .dg.ac is reparented inside
       here so we can animate this wrapper's transform without conflicting with
       dat.GUI's own internal transform usage. Width is set in JS. -->
  <div ref="datGuiZoneRef" class="dat-gui-wrapper" />

  <!-- Video save status overlay -->
  <Transition name="save-notice">
    <div v-if="savingState" class="save-notice" role="status">
      <p v-if="savingState === 'saving'">
        Keep your browser open while your video is being saved.
      </p>
      <template v-else>
        <p>Your video has been saved to your downloads folder.<br>It is now safe to close your window.</p>
        <button class="save-notice-dismiss" @click="savingState = null">dismiss</button>
      </template>
    </div>
  </Transition>

  <!-- Recording frame overlay: dark vignette with a clear window over the crop area.
       Fixed-position so it sits above the canvas but is not captured by captureStream(). -->
  <Transition name="recording-overlay">
    <div v-if="isRecording && recordingFrameStyle" class="recording-overlay" aria-hidden="true">
      <div class="recording-frame" :style="recordingFrameStyle" />
    </div>
  </Transition>

</template>

<style scoped>
/* ── Video save status notice ────────────────────────────────────────────── */
.save-notice {
  position: fixed;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  pointer-events: none;
  z-index: 20000;

  p {
    background: rgba(0, 0, 0, 0.82);
    color: #fff;
    font-size: 15px;
    line-height: 1.5;
    text-align: center;
    padding: 18px 28px;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.15);
    max-width: 340px;
    margin: 0;
  }
}

.save-notice-dismiss {
  pointer-events: auto;
  background: rgba(255, 255, 255, 0.12);
  border: 1px solid rgba(255, 255, 255, 0.3);
  color: #fff;
  font-size: 13px;
  padding: 8px 28px;
  border-radius: 6px;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;

  &:hover {
    background: rgba(255, 255, 255, 0.22);
  }
}

.save-notice-enter-active,
.save-notice-leave-active {
  transition: opacity 0.25s ease;
}
.save-notice-enter-from,
.save-notice-leave-to {
  opacity: 0;
}

/* ── Recording frame overlay ─────────────────────────────────────────────── */
.recording-overlay {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 8000; /* above canvas, below dat.gui (1001) and snapshot panel (10000) */
  overflow: hidden; /* prevent box-shadow spread from causing scrollbars */
}

.recording-frame {
  position: absolute;
  /* box-shadow fills everything OUTSIDE this element with the dark vignette.
     The element itself has no background, so the recording area stays clear. */
  box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.5);
}

/* Fade the overlay in/out so it doesn't flash when recording starts/stops */
.recording-overlay-enter-active,
.recording-overlay-leave-active {
  transition: opacity 0.3s ease;
}
.recording-overlay-enter-from,
.recording-overlay-leave-to {
  opacity: 0;
}

/* ── dat.gui wrapper ─────────────────────────────────────────────────────── */
.dat-gui-wrapper {
  position: fixed;
  right: 0;
  top: 0;
  width: 280px;
  height: 100vh;
  /* iOS Safari/Chrome: 100vh is the *largest* viewport (toolbar hidden).
     100dvh tracks the actual visible viewport as the URL bar shows/hides,
     so the fixed close-button (anchored to this wrapper's bottom) doesn't
     end up hidden under the browser's bottom toolbar. */
  height: 100dvh;
  z-index: 1001;
  transform: translateX(0);
  transition: transform 0.3s cubic-bezier(0.25, 0.46, 0.45, 0.94);
  &.panel-hidden { transform: translateX(calc(100% + 20px)); }
}
</style>
