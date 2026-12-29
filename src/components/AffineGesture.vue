<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue'

interface Props {
  id: string
  initialWidth?: number
  initialHeight?: number
  stream?: MediaStream | null
  isActive?: boolean
  videoScale?: number
  ambientRotation?: number // Rotation drift rate (radians per frame)
  driftFriction?: number // Linear drift friction (0-0.99, higher = less friction)
  bounceRadius?: number // Circular barrier radius for drift bounce (0=disabled)
  bordersVisible?: boolean // Whether borders should be shown
  isLockedByRemote?: boolean // True if another user is controlling this element
}

const props = withDefaults(defineProps<Props>(), {
  initialWidth: 1024,
  initialHeight: 1024,
  stream: null,
  isActive: false,
  videoScale: 100,
  ambientRotation: 0,
  driftFriction: 0.25,
  bounceRadius: 500,
  bordersVisible: true,
  isLockedByRemote: false,
})

const emit = defineEmits<{
  transformUpdate: [transform: Transform]
  activate: [id: string]
  rotationDriftChanged: [id: string, drift: number]
  driftStarted: [linearDriftX: number, linearDriftY: number, rotationDrift: number]
  coastEnded: []
  lockRequested: [isDrag: boolean]
  lockReleased: []
}>()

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
  linearDriftX?: number // Linear momentum drift X (optional for backwards compatibility)
  linearDriftY?: number // Linear momentum drift Y (optional for backwards compatibility)
  rotationDrift?: number // Rotation drift in radians per frame (for ambient rotation sync)
  trackball?: { x: number; y: number; z: number; w: number }
  timestamp?: number // Date.now() at broadcast time, used to extrapolate ambient rotation for late joiners
}

const elementRef = ref<HTMLElement | null>(null)
const videoRef = ref<HTMLVideoElement | null>(null)
const debugOverlayRef = ref<HTMLDivElement | null>(null)
const active = ref(false)
const mouseIsDown = ref(false)
const videoLoaded = ref(false) // Track when video dimensions are available

// Transform state
const translateX = ref(0)
const translateY = ref(0)
const rotate = ref(0)
const scale = ref(1)
const scaleX = ref(1)
const scaleY = ref(1)
const origin = ref({ x: 0, y: 0 })
const original = ref({ x: 0, y: 0 })

// Base position (untransformed position in container-relative coordinates)
const basePosition = ref({ x: 0, y: 0 })
// Container offset (viewport position of #scaledContainer upper-left corner)
const containerOffset = ref({ x: 0, y: 0 })
// Container scale factor (from CSS transform)
const containerScale = ref(1)

// Gesture state
const initialRotation = ref(0)
const initialTranslate = ref({ x: 0, y: 0 })
const mouseDownLocal = ref({ x: 0, y: 0 }) // Mousedown point in element-local coordinates
const mouseDownGlobal = ref({ x: 0, y: 0 }) // Mousedown point in global coordinates
const mouseLast = ref({ x: 0, y: 0 })
const rotationInfluence = ref(0) // 0 = pure translation, 1 = rotation with compensatory translation
const deltaA = ref(0)
const deltaX = ref(0)
const deltaY = ref(0)
const coast = ref(true)
const coasting = ref(false)

// Track last 10 rotation and translation deltas for smooth drift calculation
const rotationDeltas = ref<number[]>([])
const translationDeltasX = ref<number[]>([])
const translationDeltasY = ref<number[]>([])
const maxDeltaHistory = 10
let lastMouseMoveTime = 0
let stationaryCheckInterval: number | null = null

const transformStyle = computed(() => {
  const sx = scaleX.value * scale.value
  const sy = scaleY.value * scale.value
  return {
    transformOrigin: `${origin.value.x}px ${origin.value.y}px`,
    transform: `translate(${translateX.value}px, ${translateY.value}px) rotate(${rotate.value}deg) scaleX(${sx}) scaleY(${sy})`,
    // Pass through touches when this element is fully occupied (2 local touches) or
    // being driven by a remote party user, so fingers can reach elements beneath it.
    // Browsers pin ongoing touches to their original target, so tracked local touches
    // continue firing touchmove/touchend here unaffected by this change.
    pointerEvents: (touchState.value.activeTouches >= 2 || props.isLockedByRemote) ? ('none' as const) : undefined,
  }
})

// Video scale style - scales from center
// Calculate scale to make video fill container (cover behavior - no letterboxing)
const videoStyle = computed(() => {
  // Use videoLoaded as reactive dependency
  const userScale = props.videoScale / 100
  if (!videoLoaded.value || !videoRef.value || !videoRef.value.videoWidth) {
    // Video not loaded yet, still apply user scale
    return {
      transform: `scale(${userScale})`,
    }
  }

  // Get video and container dimensions
  const videoWidth = videoRef.value.videoWidth
  const videoHeight = videoRef.value.videoHeight
  const containerWidth = props.initialWidth
  const containerHeight = props.initialHeight

  // Calculate scale to "cover" the container (fill completely, may crop)
  // This handles both portrait and landscape video orientations
  const scaleX = containerWidth / videoWidth
  const scaleY = containerHeight / videoHeight
  const baseScale = Math.max(scaleX, scaleY) // Use larger scale to cover

  const totalScale = baseScale * userScale

  return {
    transform: `scale(${totalScale})`,
  }
})

// Combined active state: either currently being dragged OR persistently selected
const isActiveState = computed(() => active.value || props.isActive)

// Helper to check if debug mode is on (via show data toggle)
const isDebugMode = () => {
  const dataviewer = document.getElementById('dataviewer')
  return dataviewer && dataviewer.style.display === 'block'
}

const emitTransform = (inMotion: boolean, overrideRotationDrift?: number) => {
  // Accumulate rotation delta for drift — fires on every transform update regardless
  // of gesture mode (single-finger, native two-finger, or window-level two-finger).
  if (mouseIsDown.value && prevRotateForDrift !== null) {
    let delta = rotate.value - prevRotateForDrift
    // Normalize to [-180, 180] to handle wrap-around
    while (delta > 180) delta -= 360
    while (delta < -180) delta += 360
    if (Math.abs(delta) > 0.0001) {
      rotationDeltas.value.push(delta)
      if (rotationDeltas.value.length > maxDeltaHistory) rotationDeltas.value.shift()
    }
  }
  if (mouseIsDown.value) prevRotateForDrift = rotate.value

  // During active manipulation, send drift=0 (deltaX/Y are per-frame adjustments, not drift)
  // After release (coasting), send actual drift values
  const driftX = mouseIsDown.value ? 0 : deltaX.value
  const driftY = mouseIsDown.value ? 0 : deltaY.value
  // Rotation drift: 0 during drag, deltaA (converted to radians) during coast
  // Use deltaA directly because props.ambientRotation may not be updated yet
  // Allow override for snapshot animation (props may not have propagated yet)
  const rotDrift = overrideRotationDrift !== undefined
    ? overrideRotationDrift
    : (mouseIsDown.value ? 0 : (coasting.value ? deltaA.value * (Math.PI / 180) : props.ambientRotation))

  emit('transformUpdate', {
    id: props.id,
    translateX: translateX.value,
    translateY: translateY.value,
    rotate: rotate.value,
    scale: scale.value,
    scaleX: scaleX.value,
    scaleY: scaleY.value,
    origin: { ...origin.value },
    inMotion,
    linearDriftX: driftX,
    linearDriftY: driftY,
    rotationDrift: rotDrift,
  })
}

const getContainerScale = (element: HTMLElement): number => {
  const transform = window.getComputedStyle(element).transform
  if (transform === 'none') return 1

  // Parse matrix(a, b, c, d, e, f) or matrix3d
  const values = transform.match(/matrix.*\((.+)\)/)
  if (values) {
    const parts = values[1].split(', ')
    // For 2D matrix, scale is the first value (scaleX)
    // For uniform scaling, scaleX === scaleY
    return parseFloat(parts[0])
  }
  return 1
}

const initializeTransform = () => {
  if (!elementRef.value) return

  // Always use width to ensure square aspect ratio
  const size = elementRef.value.clientWidth || props.initialWidth

  original.value = { x: size / 2, y: size / 2 }
  origin.value = { x: size / 2, y: size / 2 }

  // Get the scaledContainer element
  const scaledContainer = document.getElementById('scaledContainer')

  if (scaledContainer) {
    // Get the current scale factor from CSS transform
    containerScale.value = getContainerScale(scaledContainer)

    const containerRect = scaledContainer.getBoundingClientRect()
    const elementRect = elementRef.value.getBoundingClientRect()

    // Store container offset (viewport position of container's upper-left corner)
    containerOffset.value = {
      x: containerRect.left,
      y: containerRect.top,
    }

    // Base position is relative to scaledContainer (container-relative coords)
    // Divide by scale to get unscaled coordinates
    basePosition.value = {
      x: (elementRect.left - containerRect.left) / containerScale.value,
      y: (elementRect.top - containerRect.top) / containerScale.value,
    }

    if (isDebugMode()) {
      console.log('🎯 Initialize:', {
        containerRect: { left: containerRect.left, top: containerRect.top },
        elementRect: { left: elementRect.left, top: elementRect.top },
        containerOffset: containerOffset.value,
        containerScale: containerScale.value,
        basePosition: basePosition.value,
      })
    }
  }

  emitTransform(false)
}

// Check periodically if mouse is stationary and add zeros to delta arrays
const checkStationaryMouse = () => {
  if (!mouseIsDown.value) return

  const now = performance.now()
  const timeSinceLastMove = now - lastMouseMoveTime

  // If mouse hasn't moved in 16ms (one frame), add zeros to dilute deltas
  if (timeSinceLastMove > 16) {
    rotationDeltas.value.push(0)
    if (rotationDeltas.value.length > maxDeltaHistory) {
      rotationDeltas.value.shift()
    }

    translationDeltasX.value.push(0)
    if (translationDeltasX.value.length > maxDeltaHistory) {
      translationDeltasX.value.shift()
    }

    translationDeltasY.value.push(0)
    if (translationDeltasY.value.length > maxDeltaHistory) {
      translationDeltasY.value.shift()
    }
  }
}

const start1Gesture = (ev: { x: number; y: number }, preserveDrift = false) => {
  if (!elementRef.value) return

  // Stop coasting immediately if it's running
  if (coasting.value) {
    coasting.value = false
  }

  if (!preserveDrift) {
    // Zero drift values so stale momentum doesn't affect the new gesture.
    // Skipped on 2→1 finger transition so two-finger delta history carries
    // into the lift-off drift calculation.
    deltaA.value = 0
    deltaX.value = 0
    deltaY.value = 0
    localRotationDrift = null
    rotationDeltas.value = []
    translationDeltasX.value = []
    translationDeltasY.value = []
    prevRotateForDrift = rotate.value
  }

  active.value = true
  emit('activate', props.id)

  const centerX = elementRef.value.clientWidth / 2
  const centerY = elementRef.value.clientHeight / 2

  // Convert mouse position from viewport to container-relative
  // Subtract offset, then divide by scale to get unscaled coordinates
  const mouseContainerX =
    (ev.x - containerOffset.value.x) / containerScale.value
  const mouseContainerY =
    (ev.y - containerOffset.value.y) / containerScale.value

  if (isDebugMode()) {
    console.log('📍 Start Gesture Debug:', {
      mouseViewport: { x: ev.x, y: ev.y },
      containerOffset: containerOffset.value,
      mouseContainer: { x: mouseContainerX, y: mouseContainerY },
      basePosition: basePosition.value,
      currentTranslate: { x: translateX.value, y: translateY.value },
      currentRotation: rotate.value,
      center: { x: centerX, y: centerY },
    })
  }

  // Inverse transform: container-relative -> local coordinates
  // Transform is: translate(tx, ty) rotate(r) with origin at center
  // Inverse: rotate(-r) translate(-tx, -ty)

  // Step 1: Remove base position and translation
  let x = mouseContainerX - basePosition.value.x - translateX.value
  let y = mouseContainerY - basePosition.value.y - translateY.value

  // Step 2: Translate to origin (center)
  x -= centerX
  y -= centerY

  // Step 3: Apply inverse rotation
  const rotRad = (-rotate.value * Math.PI) / 180
  const cosR = Math.cos(rotRad)
  const sinR = Math.sin(rotRad)
  const rotatedX = x * cosR - y * sinR
  const rotatedY = x * sinR + y * cosR

  // Step 4: Apply inverse scale (CSS transform applies scale before rotate)
  const sx = scaleX.value * scale.value
  const sy = scaleY.value * scale.value
  const unscaledX = sx !== 0 ? rotatedX / sx : rotatedX
  const unscaledY = sy !== 0 ? rotatedY / sy : rotatedY

  // Step 5: Translate back from origin
  const localX = unscaledX + centerX
  const localY = unscaledY + centerY

  if (isDebugMode()) {
    console.log('📍 Calculated Local Position:', { x: localX, y: localY })
  }

  // Store mousedown positions
  mouseDownLocal.value = { x: localX, y: localY }
  mouseDownGlobal.value = { x: ev.x, y: ev.y }
  mouseLast.value = { x: ev.x, y: ev.y }

  // Calculate rotation influence based on container-relative coordinates (accounts for scale)
  const centerContainerX = basePosition.value.x + centerX + translateX.value
  const centerContainerY = basePosition.value.y + centerY + translateY.value

  const distToCenterContainer = Math.sqrt(
    Math.pow(mouseContainerX - centerContainerX, 2) +
      Math.pow(mouseContainerY - centerContainerY, 2),
  )

  // Distance from center to corner in container coordinates (scaled)
  const distToCornerContainer = Math.sqrt(
    Math.pow(centerX * scale.value, 2) + Math.pow(centerY * scale.value, 2),
  )

  // Calculate rotation influence: 0 at center, lerp to 1 at 2/3 of distance to corner
  const twoThirdsDistance = distToCornerContainer * (2 / 3)
  if (distToCenterContainer === 0) {
    rotationInfluence.value = 0
  } else if (distToCenterContainer >= twoThirdsDistance) {
    rotationInfluence.value = 1
  } else {
    // Lerp from 0 to 1 as distance goes from 0 to twoThirdsDistance
    rotationInfluence.value = distToCenterContainer / twoThirdsDistance
  }

  initialRotation.value = rotate.value
  initialTranslate.value = { x: translateX.value, y: translateY.value }
  deltaA.value = 0
  deltaX.value = 0
  deltaY.value = 0

  // Start stationary mouse check and clear all delta arrays
  rotationDeltas.value = []
  translationDeltasX.value = []
  translationDeltasY.value = []
  lastMouseMoveTime = performance.now()
  stationaryCheckInterval = window.setInterval(checkStationaryMouse, 16) // Check every frame (~60fps)

  // Update dataviewer with initial gesture data
  const redMarkerX = (ev.x - containerOffset.value.x) / containerScale.value
  const redMarkerY = (ev.y - containerOffset.value.y) / containerScale.value

  updateDataViewer({
    id: props.id,
    mouseViewport: { x: ev.x, y: ev.y },
    mouseContainer: { x: mouseContainerX, y: mouseContainerY },
    mouseDownLocal: mouseDownLocal.value,
    containerOffset: containerOffset.value,
    basePosition: basePosition.value,
    translate: { x: translateX.value, y: translateY.value },
    rotation: rotate.value,
    rotationInfluence: rotationInfluence.value,
    rotationDelta: 0,
    driftDelta: deltaA.value,
    scale: scale.value,
    calculatedContainer: { x: mouseContainerX, y: mouseContainerY },
    redMarker: { x: redMarkerX, y: redMarkerY },
    drift: 0,
    adjustment: { x: 0, y: 0 },
  })

  emitTransform(true)
}

const move1Gesture = (ev: { x: number; y: number }) => {
  if (!elementRef.value) return

  const centerX = elementRef.value.clientWidth / 2
  const centerY = elementRef.value.clientHeight / 2

  // Convert mouse position from viewport to container-relative
  // Subtract offset, then divide by scale to get unscaled coordinates
  const mouseContainerX =
    (ev.x - containerOffset.value.x) / containerScale.value
  const mouseContainerY =
    (ev.y - containerOffset.value.y) / containerScale.value
  const mouseLastContainerX =
    (mouseLast.value.x - containerOffset.value.x) / containerScale.value
  const mouseLastContainerY =
    (mouseLast.value.y - containerOffset.value.y) / containerScale.value

  // Calculate rotation amount based on influence
  let rotationDelta = 0

  if (rotationInfluence.value > 0) {
    // Calculate angle change from center to current mouse position
    // Center in container-relative coordinates
    const centerContainerX = basePosition.value.x + centerX + translateX.value
    const centerContainerY = basePosition.value.y + centerY + translateY.value

    const prevAngle = Math.atan2(
      mouseLastContainerY - centerContainerY,
      mouseLastContainerX - centerContainerX,
    )
    const currAngle = Math.atan2(
      mouseContainerY - centerContainerY,
      mouseContainerX - centerContainerX,
    )

    let angleDiff = (currAngle - prevAngle) * (180 / Math.PI)

    // Normalize angle difference to [-180, 180] to handle atan2 discontinuity
    // This prevents 180-degree flips when crossing the -π/π boundary
    while (angleDiff > 180) angleDiff -= 360
    while (angleDiff < -180) angleDiff += 360

    // Apply rotation influence
    rotationDelta = angleDiff * rotationInfluence.value
  }

  // Apply rotation
  rotate.value += rotationDelta

  // Now calculate where the mousedown point should be after transform
  // Forward transform: local -> container-relative
  // CSS transform: translate(tx, ty) rotate(r) scale(sx, sy) with origin at center
  // Applied right-to-left: scale first, then rotate, then translate

  // Step 1: Mousedown point relative to center (origin)
  const mdRelX = mouseDownLocal.value.x - centerX
  const mdRelY = mouseDownLocal.value.y - centerY

  // Step 2: Apply scale (CSS applies scale before rotate)
  const sx = scaleX.value * scale.value
  const sy = scaleY.value * scale.value
  const scaledMdX = mdRelX * sx
  const scaledMdY = mdRelY * sy

  // Step 3: Rotate around center
  const rotRad = (rotate.value * Math.PI) / 180
  const cosR = Math.cos(rotRad)
  const sinR = Math.sin(rotRad)
  const rotatedMdX = scaledMdX * cosR - scaledMdY * sinR
  const rotatedMdY = scaledMdX * sinR + scaledMdY * cosR

  // Step 4: Translate back from center
  const transformedX = rotatedMdX + centerX
  const transformedY = rotatedMdY + centerY

  // Step 4: Add translation and base position to get container-relative coordinates
  const currentContainerX =
    basePosition.value.x + transformedX + translateX.value
  const currentContainerY =
    basePosition.value.y + transformedY + translateY.value

  // Step 5: Calculate translation adjustment to pin to target (current mouse in container coords)
  const translationAdjustX = mouseContainerX - currentContainerX
  const translationAdjustY = mouseContainerY - currentContainerY

  // Safety check for extreme jumps (only warn, don't clamp normal fast movements)
  const adjustMagnitude = Math.sqrt(
    translationAdjustX * translationAdjustX +
      translationAdjustY * translationAdjustY,
  )
  if (adjustMagnitude > 500 && isDebugMode()) {
    console.warn(
      '⚠️ Large translation adjustment detected:',
      adjustMagnitude.toFixed(2),
      'px',
    )
  }

  translateX.value += translationAdjustX
  translateY.value += translationAdjustY

  // Debug: Calculate drift
  const drift = Math.sqrt(
    translationAdjustX * translationAdjustX +
      translationAdjustY * translationAdjustY,
  )

  // Calculate red marker position (Mouse Viewport - Container Offset, scaled)
  const redMarkerX = (ev.x - containerOffset.value.x) / containerScale.value
  const redMarkerY = (ev.y - containerOffset.value.y) / containerScale.value

  // Update dataviewer with detailed gesture data while dragging
  updateDataViewer({
    id: props.id,
    mouseViewport: { x: ev.x, y: ev.y },
    mouseContainer: { x: mouseContainerX, y: mouseContainerY },
    mouseDownLocal: mouseDownLocal.value,
    containerOffset: containerOffset.value,
    basePosition: basePosition.value,
    translate: { x: translateX.value, y: translateY.value },
    rotation: rotate.value,
    rotationInfluence: rotationInfluence.value,
    rotationDelta: rotationDelta,
    driftDelta: deltaA.value,
    scale: scale.value,
    calculatedContainer: { x: currentContainerX, y: currentContainerY },
    redMarker: { x: redMarkerX, y: redMarkerY },
    drift: drift,
    adjustment: { x: translationAdjustX, y: translationAdjustY },
  })

  if (drift > 0.1 && isDebugMode()) {
    console.log('🔍 Transform Debug:', {
      mouseViewport: { x: ev.x, y: ev.y },
      mouseContainer: {
        x: mouseContainerX.toFixed(2),
        y: mouseContainerY.toFixed(2),
      },
      mouseDownLocal: mouseDownLocal.value,
      rotationInfluence: rotationInfluence.value.toFixed(3),
      currentRotation: rotate.value.toFixed(2),
      rotationDelta: rotationDelta.toFixed(4),
      calculatedContainer: {
        x: currentContainerX.toFixed(2),
        y: currentContainerY.toFixed(2),
      },
      targetContainer: {
        x: mouseContainerX.toFixed(2),
        y: mouseContainerY.toFixed(2),
      },
      drift: drift.toFixed(3),
      adjustment: {
        x: translationAdjustX.toFixed(3),
        y: translationAdjustY.toFixed(3),
      },
    })
  }

  // Update debug overlay with red marker position (container-relative coords)
  // Check if dataviewer is visible to determine if we should show debug pin
  const dataviewer = document.getElementById('dataviewer')
  const shouldShowDebug = dataviewer && dataviewer.style.display === 'block'

  if (debugOverlayRef.value) {
    if (shouldShowDebug) {
      debugOverlayRef.value.style.left = `${redMarkerX}px`
      debugOverlayRef.value.style.top = `${redMarkerY}px`
      debugOverlayRef.value.style.display = 'block'
    } else {
      debugOverlayRef.value.style.display = 'none'
    }
  }

  // Update state for next frame
  mouseLast.value = { x: ev.x, y: ev.y }
  deltaA.value = rotationDelta
  deltaX.value = translationAdjustX
  deltaY.value = translationAdjustY

  // Track translation deltas for drift calculation.
  // Rotation deltas are tracked automatically in emitTransform (covers all gesture modes).
  lastMouseMoveTime = performance.now()

  translationDeltasX.value.push(translationAdjustX)
  if (translationDeltasX.value.length > maxDeltaHistory) {
    translationDeltasX.value.shift()
  }

  translationDeltasY.value.push(translationAdjustY)
  if (translationDeltasY.value.length > maxDeltaHistory) {
    translationDeltasY.value.shift()
  }

  emitTransform(true)
}

const end1Gesture = () => {
  active.value = false

  // Stop stationary mouse check
  if (stationaryCheckInterval !== null) {
    clearInterval(stationaryCheckInterval)
    stationaryCheckInterval = null
  }

  // Hide debug overlay (unless troubleshooting mode is on)
  const dataviewer = document.getElementById('dataviewer')
  const isTroubleshooting = dataviewer && dataviewer.style.display === 'block'

  if (debugOverlayRef.value && !isTroubleshooting) {
    debugOverlayRef.value.style.display = 'none'
  }

  // Exponential weighted average — arr[last] is most recent, each step back halves the weight.
  // This makes lift-off drift reflect the gesture speed at the moment of release rather
  // than averaging it with older (possibly slower) frames from earlier in the gesture.
  const expWeightedAvg = (arr: number[]): number => {
    if (arr.length === 0) return 0
    const decay = 0.5
    let weightedSum = 0
    let totalWeight = 0
    for (let i = 0; i < arr.length; i++) {
      const weight = Math.pow(decay, arr.length - 1 - i) // i=last → exponent 0 → weight 1
      weightedSum += arr[i] * weight
      totalWeight += weight
    }
    return weightedSum / totalWeight
  }

  if (rotationDeltas.value.length > 0) {
    deltaA.value = expWeightedAvg(rotationDeltas.value)
  }
  if (translationDeltasX.value.length > 0) {
    deltaX.value = expWeightedAvg(translationDeltasX.value)
  }
  if (translationDeltasY.value.length > 0) {
    deltaY.value = expWeightedAvg(translationDeltasY.value)
  }

  // Clear delta arrays immediately after consuming - prevents old data from restoring dissipated momentum
  translationDeltasX.value = []
  translationDeltasY.value = []
  rotationDeltas.value = []

  // Apply current friction to newly calculated momentum
  // This ensures that if friction is high, momentum is immediately reduced/zeroed
  if (props.driftFriction >= 0.99) {
    deltaX.value = 0
    deltaY.value = 0
  } else if (props.driftFriction > 0) {
    const exponentialFriction = Math.pow(props.driftFriction, 3)
    const frictionMultiplier = 1 - exponentialFriction
    deltaX.value *= frictionMultiplier
    deltaY.value *= frictionMultiplier
    if (Math.abs(deltaX.value) < 0.001) deltaX.value = 0
    if (Math.abs(deltaY.value) < 0.001) deltaY.value = 0
  }

  // In troubleshooting mode, show drift data for both planes
  if (isTroubleshooting) {
    // updateDriftDataViewer()
  } else if (dataviewer && dataviewer.innerHTML.includes(props.id)) {
    dataviewer.innerHTML = ''
  }

  if (coast.value) {
    startCoasting()
  } else {
    emitTransform(false)
  }
}

const startCoasting = () => {
  // Check if already coasting - don't start a second loop!
  if (coasting.value) {
    console.warn(`⚠️ ${props.id} startCoasting called but already coasting!`)
    return
  }

  coasting.value = true
  coastFrameCount = 0
  rotationUpdateCount = 0
  coastLastFrameTime = performance.now()
  coastStartRotation = rotate.value // Capture rotation when coasting starts
  initialDeltaX = deltaX.value // Capture initial translation drift X
  initialDeltaY = deltaY.value // Capture initial translation drift Y

  // Store local rotation drift directly so coastFrame uses it immediately
  // (props.ambientRotation may not have propagated yet from the emit below)
  localRotationDrift = deltaA.value * (Math.PI / 180)

  // Emit rotation drift to drive ambient rotation slider
  // deltaA is in degrees per frame, convert to radians for the GUI
  emit('rotationDriftChanged', props.id, localRotationDrift)

  // First coastFrame runs synchronously and broadcasts transform WITH drift values
  coastFrame()

  // AFTER first frame broadcast, emit driftStarted to block subsequent broadcasts
  // (the first frame's transform already told remotes about the drift)
  emit('driftStarted', deltaX.value, deltaY.value, deltaA.value * (Math.PI / 180))
}

let coastFrameCount = 0
let rotationUpdateCount = 0 // Track how many times we update rotation
let coastStartRotation = 0 // Rotation value when coasting started
let initialDeltaX = 0 // Initial translation drift X when coasting started
let initialDeltaY = 0 // Initial translation drift Y when coasting started

// Ambient rotation animation
let ambientAnimationId: number | null = null
const ambientRotating = ref(false)
// Track the last non-zero ambient rotation to prevent spurious zeros from stopping animation
let lastNonZeroAmbientRotation = 0
let ambientRotationZeroTime = 0 // Time when we last saw a zero
// Previous frame timestamp for dt-scaling the ambient rotation increment — without
// this, two party clients running at different frame rates accumulate rotation at
// different real-time rates and drift apart (observed as ~180deg desync over time).
let ambientLastFrameTime = 0
// Previous frame timestamp for dt-scaling coastFrame's position/rotation increments
// (same reasoning as ambientLastFrameTime — matters most when driftFriction is low
// enough that coasting is effectively persistent).
let coastLastFrameTime = 0
// Store rotation drift from remote (bypasses prop reactivity timing issues)
let remoteRotationDrift: number | null = null
// Store local rotation drift from gesture release (bypasses prop reactivity timing issues)
let localRotationDrift: number | null = null
// Previous rotate.value seen in emitTransform — used to accumulate per-frame rotation
// deltas regardless of whether the change came from single-finger, native two-finger,
// or the window-level applyTwoFingerGesture path.
let prevRotateForDrift: number | null = null

const coastFrame = () => {
  if (!coasting.value) return

  coastFrameCount++
  rotationUpdateCount++ // Increment counter

  const now = performance.now()
  // Delta factor normalised to 60fps, capped to handle tab freezes — keeps coast
  // position/rotation increments and friction decay per-second across clients
  // (same reasoning as ambientLastFrameTime).
  const dt = coastLastFrameTime > 0
    ? Math.min((now - coastLastFrameTime) / (1000 / 60), 3)
    : 1
  coastLastFrameTime = now

  // Get effective rotation value
  // Use localRotationDrift (from gesture release) or remoteRotationDrift (from startRemoteCoasting)
  // to bypass Vue prop reactivity timing issues, falling back to props.ambientRotation
  let effectiveRotation = localRotationDrift !== null ? localRotationDrift
    : remoteRotationDrift !== null ? remoteRotationDrift
    : props.ambientRotation
  if (effectiveRotation !== 0) {
    lastNonZeroAmbientRotation = effectiveRotation
    ambientRotationZeroTime = 0
  } else if (lastNonZeroAmbientRotation !== 0) {
    if (ambientRotationZeroTime === 0) {
      ambientRotationZeroTime = now
    }
    if (now - ambientRotationZeroTime < 100) {
      effectiveRotation = lastNonZeroAmbientRotation
    }
  }

  // Rotation: use effective rotation so GUI slider can override
  // Convert from radians per frame (@60fps) to degrees, scaled by dt
  const rotationDrift = effectiveRotation * (180 / Math.PI) * dt
  rotate.value += rotationDrift

  // Translation: friction permanently reduces stored momentum
  // Use exponential curve (power of 3) for fine control near zero where small changes compound quickly
  // 0 = no friction (momentum preserved), 1 = max friction (instant stop)
  if (props.driftFriction >= 0.99) {
    // At max friction, immediately zero all momentum
    deltaX.value = 0
    deltaY.value = 0
  } else if (props.driftFriction > 0) {
    const exponentialFriction = Math.pow(props.driftFriction, 3)
    // Raise the per-frame (@60fps) multiplier to the dt-th power so the decay
    // rate is per-second, not per-frame.
    const frictionMultiplier = Math.pow(1 - exponentialFriction, dt)

    // Apply friction to permanently reduce stored momentum
    deltaX.value *= frictionMultiplier
    deltaY.value *= frictionMultiplier

    // Explicitly zero out tiny momentum values to prevent floating-point residue
    if (Math.abs(deltaX.value) < 0.001) deltaX.value = 0
    if (Math.abs(deltaY.value) < 0.001) deltaY.value = 0
  }

  // Apply current momentum to position, scaled by dt so translation speed is
  // per-second rather than per-frame.
  translateX.value += deltaX.value * dt
  translateY.value += deltaY.value * dt

  // Circular bounce barrier
  const radius = props.bounceRadius
  if (radius > 0) {
    const px = translateX.value
    const py = translateY.value
    const dist = Math.sqrt(px * px + py * py)

    if (dist > radius) {
      // Normal at the circle boundary (pointing inward)
      const nx = px / dist
      const ny = py / dist

      // Reflect velocity: v' = v - 2(v·n)n
      const vDotN = deltaX.value * nx + deltaY.value * ny
      deltaX.value -= 2 * vDotN * nx
      deltaY.value -= 2 * vDotN * ny

      // Place element back on the circle boundary, then apply reflected remainder
      const overshoot = dist - radius
      translateX.value = nx * radius + deltaX.value * (overshoot / (Math.abs(vDotN) || 1))
      translateY.value = ny * radius + deltaY.value * (overshoot / (Math.abs(vDotN) || 1))

      // Safety clamp: ensure we're inside the circle
      const newDist = Math.sqrt(translateX.value * translateX.value + translateY.value * translateY.value)
      if (newDist > radius) {
        translateX.value *= radius / newDist
        translateY.value *= radius / newDist
      }
    }
  }

  emitTransform(true)

  // Update drift data viewer periodically (every 30 frames) if in troubleshooting mode
  // Only update if no other plane is actively being dragged
  if (coastFrameCount % 30 === 0) {
    const dataviewer = document.getElementById('dataviewer')
    const isTroubleshooting = dataviewer && dataviewer.style.display === 'block'

    // Check if any plane is currently active (being dragged)
    const anyPlaneActive =
      document.querySelector('.affineGesture.active') !== null

    if (isTroubleshooting && !anyPlaneActive) {
      // Only update when no plane is being actively dragged
      updateDriftDataViewer()
    }
  }

  // Keep coasting if rotation is happening OR translation is still moving
  const hasRotation = Math.abs(rotationDrift) > 0.001
  const hasTranslation = Math.abs(deltaX.value) + Math.abs(deltaY.value) > 0.3

  if (hasRotation || hasTranslation) {
    requestAnimationFrame(coastFrame)
  } else {
    coasting.value = false
    remoteRotationDrift = null // Clear remote rotation drift when coasting ends
    localRotationDrift = null // Clear local rotation drift when coasting ends
    emit('coastEnded')
    emitTransform(false)
  }
}

// Ambient rotation animation loop
const startAmbientRotation = () => {
  if (ambientRotating.value) return
  ambientRotating.value = true
  ambientLastFrameTime = performance.now()
  ambientRotationFrame()
}

const stopAmbientRotation = () => {
  ambientRotating.value = false
  if (ambientAnimationId !== null) {
    cancelAnimationFrame(ambientAnimationId)
    ambientAnimationId = null
  }
}

// Set ambient rotation rate directly (bypasses prop reactivity timing issues)
const setAmbientRotationRate = (rate: number) => {
  console.log(`[AffineGesture ${props.id}] setAmbientRotationRate called with rate=${rate}, ambientRotating=${ambientRotating.value}`)
  if (rate !== 0) {
    lastNonZeroAmbientRotation = rate
    ambientRotationZeroTime = 0
    if (!ambientRotating.value) {
      console.log(`[AffineGesture ${props.id}] Starting ambient rotation`)
      startAmbientRotation()
    }
  } else {
    // Zero rate - stop the animation
    lastNonZeroAmbientRotation = 0
    localRotationDrift = null
    ambientRotationZeroTime = performance.now()
    // Let the animation loop handle stopping with grace period
  }
}

const ambientRotationFrame = () => {
  if (!ambientRotating.value) return

  const now = performance.now()
  // Delta factor normalised to 60fps, capped to handle tab freezes — keeps the
  // rotation rate per-second rather than per-frame across clients.
  const dt = ambientLastFrameTime > 0
    ? Math.min((now - ambientLastFrameTime) / (1000 / 60), 3)
    : 1
  ambientLastFrameTime = now

  // Get effective rotation value, filtering spurious zeros
  // Use lastNonZeroAmbientRotation if set (from setAmbientRotationRate), otherwise use props
  let effectiveRotation = lastNonZeroAmbientRotation !== 0 ? lastNonZeroAmbientRotation : props.ambientRotation

  if (props.ambientRotation !== 0) {
    // Non-zero prop value - update tracking
    lastNonZeroAmbientRotation = props.ambientRotation
    ambientRotationZeroTime = 0
  } else if (lastNonZeroAmbientRotation === 0) {
    // Both prop and tracked value are zero - check for spurious zero
    if (ambientRotationZeroTime === 0) {
      ambientRotationZeroTime = now
    }
  }
  // If lastNonZeroAmbientRotation is non-zero but props is zero,
  // we keep using lastNonZeroAmbientRotation (set via setAmbientRotationRate)

  // Only apply ambient rotation if not actively being dragged
  // and not in the middle of coasting (coasting has its own rotation via deltaA)
  if (!mouseIsDown.value && !coasting.value && effectiveRotation !== 0) {
    // Convert radians per frame (@60fps) to degrees, scaled by dt
    rotate.value += effectiveRotation * (180 / Math.PI) * dt
    emitTransform(true)
  }

  // Continue animation if we have an effective rotation OR we're within the grace period
  const hasEffectiveRotation = effectiveRotation !== 0
  const inGracePeriod =
    ambientRotationZeroTime > 0 && now - ambientRotationZeroTime < 100

  if (hasEffectiveRotation || inGracePeriod) {
    ambientAnimationId = requestAnimationFrame(ambientRotationFrame)
  } else {
    // Only stop if zero has persisted beyond grace period
    ambientRotating.value = false
    ambientAnimationId = null
    lastNonZeroAmbientRotation = 0
    ambientRotationZeroTime = 0
  }
}

let wheelLockActive = false
let wheelReleaseTimer: ReturnType<typeof setTimeout> | null = null

const handleWheel = (ev: WheelEvent) => {
  // Block input if another user has the lock
  if (props.isLockedByRemote) return
  ev.preventDefault()

  if (coasting.value) {
    coasting.value = false
  }

  // Only request lock on first wheel tick; subsequent ticks skip the WS round-trip
  if (!wheelLockActive) {
    wheelLockActive = true
    emit('lockRequested', false)
  }

  // Defer lock release until wheel stops
  if (wheelReleaseTimer !== null) clearTimeout(wheelReleaseTimer)
  wheelReleaseTimer = setTimeout(() => {
    wheelLockActive = false
    wheelReleaseTimer = null
    emit('lockReleased')
  }, 150)

  const delta = (ev as any).wheelDelta || -ev.deltaY
  const scaleDelta = delta * 0.0001
  scale.value = Math.max(0.1, scale.value + scaleDelta)

  emitTransform(true)
}

// Mouse event handlers
const handleMouseDown = (ev: MouseEvent) => {
  // Block input if another user has the lock
  if (props.isLockedByRemote) return
  emit('lockRequested', true)
  mouseIsDown.value = true
  // Reset tracked rotation so new gesture drift is used after release
  lastNonZeroAmbientRotation = 0
  start1Gesture({ x: ev.clientX, y: ev.clientY })
}

const handleMouseMove = (ev: MouseEvent) => {
  if (mouseIsDown.value) {
    move1Gesture({ x: ev.clientX, y: ev.clientY })
  }
}

const handleMouseUp = () => {
  if (!mouseIsDown.value) return  // mousedown didn't start on this element — ignore
  mouseIsDown.value = false
  end1Gesture()
  emit('lockReleased')
}

const handleMouseLeave = () => {
  // if (mouseIsDown.value) {
  //   mouseIsDown.value = false
  //   end1Gesture()
  // }
}

// Touch event state for multitouch
const touchState = ref({
  activeTouches: 0,
  // Two-finger gesture initial values
  initialDistance: 0,
  initialAngle: 0,
  initialScale: 1,
  initialRotation: 0,
  // Center point between two touches
  centerX: 0,
  centerY: 0,
  lastCenterX: 0,
  lastCenterY: 0,
})

// Calculate distance between two touch points
const getTouchDistance = (t1: Touch, t2: Touch): number => {
  const dx = t2.clientX - t1.clientX
  const dy = t2.clientY - t1.clientY
  return Math.sqrt(dx * dx + dy * dy)
}

// Calculate angle between two touch points (in degrees)
const getTouchAngle = (t1: Touch, t2: Touch): number => {
  return Math.atan2(t2.clientY - t1.clientY, t2.clientX - t1.clientX) * (180 / Math.PI)
}

// Get center point between two touches
const getTouchCenter = (t1: Touch, t2: Touch): { x: number; y: number } => {
  return {
    x: (t1.clientX + t2.clientX) / 2,
    y: (t1.clientY + t2.clientY) / 2,
  }
}

// Touch event handlers
// Uses targetTouches to only get touches that started on THIS element
// This allows independent control of each plane with separate fingers
const handleTouchStart = (ev: TouchEvent) => {
  // Block input if another user has the lock
  if (props.isLockedByRemote) return
  ev.preventDefault()
  // targetTouches = only touches on THIS element (not all touches on screen)
  const touches = ev.targetTouches

  if (touches.length === 1) {
    // Single finger - use existing gesture system
    emit('lockRequested', true)
    touchState.value.activeTouches = 1
    mouseIsDown.value = true
    // Reset tracked rotation so new gesture drift is used after release
    lastNonZeroAmbientRotation = 0
    start1Gesture({ x: touches[0].clientX, y: touches[0].clientY })
  } else if (touches.length === 2) {
    // Two fingers on THIS element - initialize pinch/rotate
    emit('lockRequested', true)
    touchState.value.activeTouches = 2
    mouseIsDown.value = true
    // Reset tracked rotation so new gesture drift is used after release
    lastNonZeroAmbientRotation = 0

    const t1 = touches[0]
    const t2 = touches[1]

    touchState.value.initialDistance = getTouchDistance(t1, t2)
    touchState.value.initialAngle = getTouchAngle(t1, t2)
    touchState.value.initialScale = scale.value
    touchState.value.initialRotation = rotate.value

    const center = getTouchCenter(t1, t2)
    touchState.value.centerX = center.x
    touchState.value.centerY = center.y
    touchState.value.lastCenterX = center.x
    touchState.value.lastCenterY = center.y

    // Activate gesture
    active.value = true
    emit('activate', props.id)

    // Stop coasting
    if (coasting.value) {
      coasting.value = false
    }
  }
}

const handleTouchMove = (ev: TouchEvent) => {
  ev.preventDefault()
  if (externalGestureActive.value) return
  // targetTouches = only touches on THIS element
  const touches = ev.targetTouches

  if (touches.length === 1 && touchState.value.activeTouches === 1) {
    // Single finger move - use existing gesture system
    move1Gesture({ x: touches[0].clientX, y: touches[0].clientY })
  } else if (touches.length === 2 && touchState.value.activeTouches === 2) {
    // Two finger move on THIS element - pinch/rotate/pan
    const t1 = touches[0]
    const t2 = touches[1]

    // Calculate current values
    const currentDistance = getTouchDistance(t1, t2)
    const currentAngle = getTouchAngle(t1, t2)
    const center = getTouchCenter(t1, t2)

    // Scale based on pinch distance change
    if (touchState.value.initialDistance > 0) {
      const scaleRatio = currentDistance / touchState.value.initialDistance
      scale.value = touchState.value.initialScale * scaleRatio
    }

    // Rotation based on angle change
    let angleDelta = currentAngle - touchState.value.initialAngle
    // Normalize to [-180, 180]
    while (angleDelta > 180) angleDelta -= 360
    while (angleDelta < -180) angleDelta += 360
    rotate.value = touchState.value.initialRotation + angleDelta

    // Translation based on center point movement
    // Convert to container-relative coordinates
    const deltaX = (center.x - touchState.value.lastCenterX) / containerScale.value
    const deltaY = (center.y - touchState.value.lastCenterY) / containerScale.value
    translateX.value += deltaX
    translateY.value += deltaY

    // Update last center
    touchState.value.lastCenterX = center.x
    touchState.value.lastCenterY = center.y

    // Track deltas for momentum
    translationDeltasX.value.push(deltaX)
    if (translationDeltasX.value.length > maxDeltaHistory) {
      translationDeltasX.value.shift()
    }
    translationDeltasY.value.push(deltaY)
    if (translationDeltasY.value.length > maxDeltaHistory) {
      translationDeltasY.value.shift()
    }

    emitTransform(true)
  }
}

const handleTouchEnd = (ev: TouchEvent) => {
  ev.preventDefault()
  if (externalGestureActive.value) return
  // targetTouches = remaining touches on THIS element
  const touches = ev.targetTouches

  if (touches.length === 0) {
    // All fingers lifted from THIS element
    touchState.value.activeTouches = 0
    mouseIsDown.value = false
    end1Gesture()
    emit('lockReleased')
  } else if (touches.length === 1 && touchState.value.activeTouches === 2) {
    // Went from 2 fingers to 1 on THIS element - transition to single finger mode.
    // preserveDrift=true keeps the two-finger delta history so end1Gesture() can
    // compute correct rotation/translation drift when the last finger lifts.
    touchState.value.activeTouches = 1
    start1Gesture({ x: touches[0].clientX, y: touches[0].clientY }, true)
  }
}

// Update container offset on window resize
const updateContainerOffset = () => {
  const scaledContainer = document.getElementById('scaledContainer')
  if (scaledContainer) {
    // Update scale factor
    containerScale.value = getContainerScale(scaledContainer)

    const containerRect = scaledContainer.getBoundingClientRect()
    containerOffset.value = {
      x: containerRect.left,
      y: containerRect.top,
    }
  }
}

// Update dataviewer with analytical data
const updateDataViewer = (data: any) => {
  const dataviewer = document.getElementById('dataviewer')
  if (!dataviewer) return

  // Build detailed gesture data for active plane
  let html = `<strong>${data.id} (Active Gesture)</strong><br>
Mouse Viewport: (${data.mouseViewport.x.toFixed(1)}, ${data.mouseViewport.y.toFixed(1)})<br>
Mouse Container: (${data.mouseContainer.x.toFixed(1)}, ${data.mouseContainer.y.toFixed(1)})<br>
Mouse Down Local: (${data.mouseDownLocal.x.toFixed(1)}, ${data.mouseDownLocal.y.toFixed(1)})<br>
Container Offset: (${data.containerOffset.x.toFixed(1)}, ${data.containerOffset.y.toFixed(1)})<br>
Base Position: (${data.basePosition.x.toFixed(1)}, ${data.basePosition.y.toFixed(1)})<br>
Translate: (${data.translate.x.toFixed(2)}, ${data.translate.y.toFixed(2)})<br>
Rotation: ${data.rotation.toFixed(2)}°<br>
Rotation Influence: ${data.rotationInfluence.toFixed(3)}<br>
Rotation Delta: ${data.rotationDelta.toFixed(4)}°<br>
Scale: ${data.scale.toFixed(3)}<br>
Calculated Container: (${data.calculatedContainer.x.toFixed(2)}, ${data.calculatedContainer.y.toFixed(2)})<br>
Red Marker: (${data.redMarker.x.toFixed(2)}, ${data.redMarker.y.toFixed(2)})<br>
Drift: ${data.drift.toFixed(3)}px<br>
Adjustment: (${data.adjustment.x.toFixed(3)}, ${data.adjustment.y.toFixed(3)})<br><br>`

  // Add drift data for other planes that are coasting
  const driftData = JSON.parse(dataviewer.dataset.driftData || '{}')
  const otherPlanes = Object.keys(driftData).filter(id => id !== data.id)

  if (otherPlanes.length > 0) {
    html += '<strong>Other Planes (Stored Values)</strong><br><br>'
    otherPlanes.sort().forEach(id => {
      const planeData = driftData[id]
      html += `<strong>${id}</strong><br>`
      html += `Stored: ${planeData.driftDelta.toFixed(4)}°/frame<br>`
      html += `Coasting: ${planeData.coasting ? 'Yes' : 'No'}<br><br>`
    })
  }

  dataviewer.innerHTML = html
}

// Update dataviewer with drift data for both planes
const updateDriftDataViewer = () => {
  const dataviewer = document.getElementById('dataviewer')
  if (!dataviewer) return

  // Trigger all planes to update their drift data by dispatching a custom event
  window.dispatchEvent(new CustomEvent('updateAllDriftData'))

  // Small delay to let other planes update their data
  setTimeout(() => {
    displayDriftData()
  }, 10)
}

const displayDriftData = () => {
  const dataviewer = document.getElementById('dataviewer')
  if (!dataviewer) return

  // Store drift data for this plane only - use deltaA.value which is the actual active drift
  const driftData = JSON.parse(dataviewer.dataset.driftData || '{}')

  driftData[props.id] = {
    driftDelta: deltaA.value, // Current drift being applied (never modified by other planes)
    coasting: coasting.value,
    coastFrameCount: coastFrameCount,
    rotationUpdateCount: rotationUpdateCount,
    currentRotation: rotate.value,
    coastStartRotation: coastStartRotation,
    initialDeltaX: initialDeltaX,
    initialDeltaY: initialDeltaY,
    currentDeltaX: deltaX.value,
    currentDeltaY: deltaY.value,
    timestamp: Date.now(),
  }
  dataviewer.dataset.driftData = JSON.stringify(driftData)

  // Build display for all planes - both stored and actual values
  // All planes have just updated their drift data via the event, so stored = actual
  let html = '<strong>Drift Data (Stored vs Actual)</strong><br><br>'

  Object.keys(driftData)
    .sort()
    .forEach(id => {
      const data = driftData[id]

      // Since all planes just updated via event, stored value IS the actual value
      const actualDeltaA = data.driftDelta
      const deltaAMatch =
        id === props.id && data.driftDelta === deltaA.value
          ? '✓'
          : id === props.id && data.driftDelta !== deltaA.value
            ? '✗ MISMATCH'
            : ''

      html += `<strong>${id}</strong><br>`

      // Rotation drift (frictionless)
      html += `<strong>Rotation:</strong><br>`
      html += `Drift Delta: ${data.driftDelta.toFixed(4)}°/frame<br>`
      html += `Stored deltaA: ${data.driftDelta.toFixed(4)}°/frame<br>`
      html += `Actual deltaA: ${actualDeltaA.toFixed(4)}°/frame ${deltaAMatch}<br>`

      // Translation drift (with deceleration)
      if (
        data.initialDeltaX !== undefined &&
        data.initialDeltaY !== undefined
      ) {
        const initialMagnitude = Math.sqrt(
          data.initialDeltaX * data.initialDeltaX +
            data.initialDeltaY * data.initialDeltaY,
        )
        const currentMagnitude = Math.sqrt(
          data.currentDeltaX * data.currentDeltaX +
            data.currentDeltaY * data.currentDeltaY,
        )

        html += `<strong>Translation:</strong><br>`
        html += `Initial Drift: (${data.initialDeltaX.toFixed(2)}, ${data.initialDeltaY.toFixed(2)}) = ${initialMagnitude.toFixed(2)}px/frame<br>`
        html += `Current Drift: (${data.currentDeltaX.toFixed(2)}, ${data.currentDeltaY.toFixed(2)}) = ${currentMagnitude.toFixed(2)}px/frame<br>`
        html += `Deceleration: ${props.driftFriction.toFixed(2)}<br>`
      }

      // Show rotation comparison if coasting
      if (
        data.coasting &&
        data.coastStartRotation !== undefined &&
        data.currentRotation !== undefined
      ) {
        const expectedRotation =
          data.coastStartRotation + data.driftDelta * data.coastFrameCount
        const actualRotation = data.currentRotation
        const rotationDiff = actualRotation - expectedRotation
        const rotationMatch =
          Math.abs(rotationDiff) < 0.01 ? '✓' : '✗ DIVERGENCE'

        html += `Start rotation: ${data.coastStartRotation.toFixed(2)}°<br>`
        html += `Expected rotation: ${expectedRotation.toFixed(2)}°<br>`
        html += `Actual rotation: ${actualRotation.toFixed(2)}° ${rotationMatch}<br>`
        if (Math.abs(rotationDiff) >= 0.01) {
          html += `<span style="color: red;">Difference: ${rotationDiff.toFixed(2)}°</span><br>`
        }
      }

      if (data.rotationUpdateCount !== undefined) {
        html += `Updates: ${data.rotationUpdateCount} (frame #${data.coastFrameCount})<br>`
      }
      html += `Coasting: ${data.coasting ? 'Yes' : 'No'}<br><br>`
    })

  dataviewer.innerHTML = html
}

// Watch active state to disable dat.gui pointer events during gesture
watch(active, isActive => {
  const guiElement = document.querySelector('.dg')
  if (guiElement) {
    ;(guiElement as HTMLElement).style.pointerEvents = isActive
      ? 'none'
      : 'auto'
  }
})

// Watch scale to adjust border width inversely (only if borders are visible)
watch(scale, newScale => {
  if (elementRef.value && newScale > 0 && props.bordersVisible) {
    const borderWidth = 1 / newScale
    elementRef.value.style.borderWidth = `${borderWidth}px`
  }
})

// Watch for stream and attach to video
watch(
  () => props.stream,
  newStream => {
    if (newStream && videoRef.value) {
      videoRef.value.srcObject = newStream
      videoRef.value
        .play()
        .catch(err => console.error('Error playing video:', err))

      // Trigger style recomputation once video dimensions are available
      if (videoRef.value.videoWidth) {
        videoLoaded.value = true
      } else {
        videoRef.value.addEventListener('loadedmetadata', () => {
          videoLoaded.value = true
        }, { once: true })
      }
    }
  },
  { immediate: true },
)

// Watch for ambient rotation changes
watch(
  () => props.ambientRotation,
  newValue => {
    if (newValue !== 0) {
      // Non-zero value - start animation if not already running
      if (!ambientRotating.value) {
        startAmbientRotation()
      }
      // Also update our tracking variable
      lastNonZeroAmbientRotation = newValue
      ambientRotationZeroTime = 0
    } else {
      // Zero value - clear internal drift state so coastFrame and
      // ambientRotationFrame stop using stale values
      localRotationDrift = null
      lastNonZeroAmbientRotation = 0
      ambientRotationZeroTime = performance.now()
    }
  },
  { immediate: true },
)

// Friction application loop - runs continuously when friction > 0 to ensure momentum is always being reduced
let frictionLoopId: number | null = null

const startFrictionLoop = () => {
  if (frictionLoopId !== null) return

  const applyFriction = () => {
    if (props.driftFriction <= 0) {
      frictionLoopId = null
      return
    }

    // Only apply when not dragging and not coasting
    // - During drag: deltaX/Y track per-frame movement for momentum capture
    // - During coast: coastFrame handles friction
    // - Otherwise: dissipate stored momentum
    if (!mouseIsDown.value && !coasting.value && (deltaX.value !== 0 || deltaY.value !== 0)) {
      if (props.driftFriction >= 0.99) {
        deltaX.value = 0
        deltaY.value = 0
      } else {
        const exponentialFriction = Math.pow(props.driftFriction, 3)
        const frictionMultiplier = 1 - exponentialFriction
        deltaX.value *= frictionMultiplier
        deltaY.value *= frictionMultiplier
        if (Math.abs(deltaX.value) < 0.001) deltaX.value = 0
        if (Math.abs(deltaY.value) < 0.001) deltaY.value = 0
      }
    }

    frictionLoopId = requestAnimationFrame(applyFriction)
  }

  frictionLoopId = requestAnimationFrame(applyFriction)
}

const stopFrictionLoop = () => {
  if (frictionLoopId !== null) {
    cancelAnimationFrame(frictionLoopId)
    frictionLoopId = null
  }
}

// Watch for friction changes - start/stop friction loop and apply friction to stored momentum
watch(
  () => props.driftFriction,
  newFriction => {
    // When friction is at or near maximum, immediately zero out momentum
    if (newFriction >= 0.99) {
      deltaX.value = 0
      deltaY.value = 0
    }

    // Start or stop friction loop based on friction value
    if (newFriction > 0) {
      startFrictionLoop()
    } else {
      stopFrictionLoop()
    }
  },
)

// Track previous size for scaling translations
let previousWidth = 1024

// Watch for size changes and update element dimensions
// Force square aspect ratio by using width for both dimensions
watch(
  () => [props.initialWidth, props.initialHeight],
  ([newWidth, newHeight]) => {
    if (elementRef.value) {
      // Scale translations proportionally to maintain relative position
      if (previousWidth !== newWidth && previousWidth > 0) {
        const scaleFactor = newWidth / previousWidth
        translateX.value *= scaleFactor
        translateY.value *= scaleFactor
      }
      previousWidth = newWidth

      // Always use width to ensure square aspect ratio
      const size = newWidth
      elementRef.value.style.width = `${size}px`
      elementRef.value.style.height = `${size}px`

      // Update origin to center
      const centerX = size / 2
      const centerY = size / 2
      origin.value = { x: centerX, y: centerY }
      original.value = { x: centerX, y: centerY }

      // Update container offset for new size
      updateContainerOffset()

      // Emit updated transform so feedback planes stay aligned
      emitTransform(false)
    }
  },
)

// Watch for remote lock state changes - stop local coasting when remote takes control
watch(
  () => props.isLockedByRemote,
  (isLocked) => {
    if (isLocked) {
      // Remote user took control - stop local coasting/animations
      coasting.value = false
    }
  },
)

// Listen for request to update drift data
const handleUpdateDriftDataRequest = () => {
  // Update our drift data if we're coasting
  if (coasting.value) {
    const dataviewer = document.getElementById('dataviewer')
    if (dataviewer) {
      const driftData = JSON.parse(dataviewer.dataset.driftData || '{}')
      driftData[props.id] = {
        driftDelta: deltaA.value,
        coasting: coasting.value,
        coastFrameCount: coastFrameCount,
        rotationUpdateCount: rotationUpdateCount,
        currentRotation: rotate.value,
        coastStartRotation: coastStartRotation,
        initialDeltaX: initialDeltaX,
        initialDeltaY: initialDeltaY,
        currentDeltaX: deltaX.value,
        currentDeltaY: deltaY.value,
        timestamp: Date.now(),
      }
      dataviewer.dataset.driftData = JSON.stringify(driftData)
    }
  }
}

onMounted(() => {
  // Set initial dimensions immediately
  if (elementRef.value) {
    const size = props.initialWidth
    elementRef.value.style.width = `${size}px`
    elementRef.value.style.height = `${size}px`
  }

  // Use ResizeObserver to initialize once scaledContainer is laid out (non-zero size).
  // This is more reliable than a fixed setTimeout, which can fire before layout completes.
  let initDone = false
  const scaledContainer = document.getElementById('scaledContainer')
  if (scaledContainer) {
    const ro = new ResizeObserver((entries) => {
      if (initDone) return
      const rect = entries[0]?.contentRect
      if (rect && rect.width > 0 && rect.height > 0) {
        initDone = true
        ro.disconnect()
        initializeTransform()
      }
    })
    ro.observe(scaledContainer)
    // Fallback: if ResizeObserver never fires (already laid out), initialize after a tick
    setTimeout(() => {
      if (!initDone) {
        initDone = true
        ro.disconnect()
        initializeTransform()
      }
    }, 200)
  } else {
    // scaledContainer not in DOM yet — fall back to timeout
    setTimeout(() => {
      initializeTransform()
    }, 200)
  }

  // Global mouse up handler
  document.addEventListener('mouseup', handleMouseUp)

  // Update container offset on window resize
  window.addEventListener('resize', updateContainerOffset)

  // Update container offset when scale changes (e.g., dat.gui resize mode change)
  window.addEventListener('containerScaleChanged', updateContainerOffset)

  // Listen for drift data update requests
  window.addEventListener('updateAllDriftData', handleUpdateDriftDataRequest)
})

onUnmounted(() => {
  document.removeEventListener('mouseup', handleMouseUp)
  window.removeEventListener('resize', updateContainerOffset)
  window.removeEventListener('containerScaleChanged', updateContainerOffset)
  window.removeEventListener('updateAllDriftData', handleUpdateDriftDataRequest)
  stopAmbientRotation()
  stopFrictionLoop()
})

// Get current transform state
const getTransform = (): Transform => ({
  id: props.id,
  translateX: translateX.value,
  translateY: translateY.value,
  rotate: rotate.value,
  scale: scale.value,
  scaleX: scaleX.value,
  scaleY: scaleY.value,
  origin: { ...origin.value },
  inMotion: false,
  linearDriftX: deltaX.value,
  linearDriftY: deltaY.value,
  rotationDrift: props.ambientRotation,
})

// Set transform with optional animation duration (in ms)
// fromRemote=true: skip setting drift values and emitting (caller handles scene update)
const setTransform = (transform: Transform, duration = 0, fromRemote = false) => {
  // Stop local coasting when receiving an in-motion transform (e.g. remote drag).
  if (transform.inMotion) {
    coasting.value = false
  }

  if (duration <= 0) {
    // Immediate application
    translateX.value = transform.translateX
    translateY.value = transform.translateY
    rotate.value = transform.rotate
    scale.value = transform.scale
    scaleX.value = transform.scaleX
    scaleY.value = transform.scaleY
    // origin is intentionally NOT set here — it must always equal {elementWidth/2, elementHeight/2}
    // and is managed exclusively by initializeTransform and the initialWidth watch.
    // Accepting origin from remote/snapshot transforms caused pivot misalignment when the
    // remote client's canvas size differed from the local client's.
    // Only set drift values for local transforms (snapshots).
    // Remote drift comes exclusively via drift-started message.
    if (!fromRemote) {
      const targetDriftX = transform.linearDriftX ?? 0
      const targetDriftY = transform.linearDriftY ?? 0
      deltaX.value = targetDriftX
      deltaY.value = targetDriftY
      // Emit to update scene (remote transforms update scene directly)
      if (!props.isLockedByRemote) {
        emitTransform(false)
      }
    }
  } else {
    // Animated transition
    const startTransform = getTransform()
    const startTime = performance.now()
    const targetDriftX = transform.linearDriftX ?? 0
    const targetDriftY = transform.linearDriftY ?? 0
    // Capture target rotation drift from incoming transform (snapshot) to avoid prop timing issues
    const targetRotationDrift = transform.rotationDrift

    // Normalize rotation difference to take shortest path [-180°, 180°]
    let rotationDiff = transform.rotate - startTransform.rotate
    while (rotationDiff > 180) rotationDiff -= 360
    while (rotationDiff < -180) rotationDiff += 360

    const animateTransform = () => {
      const elapsed = performance.now() - startTime
      const progress = Math.min(elapsed / duration, 1)
      // Ease out cubic
      const eased = 1 - Math.pow(1 - progress, 3)

      translateX.value =
        startTransform.translateX +
        (transform.translateX - startTransform.translateX) * eased
      translateY.value =
        startTransform.translateY +
        (transform.translateY - startTransform.translateY) * eased
      rotate.value = startTransform.rotate + rotationDiff * eased
      scale.value =
        startTransform.scale + (transform.scale - startTransform.scale) * eased
      scaleX.value =
        startTransform.scaleX +
        (transform.scaleX - startTransform.scaleX) * eased
      scaleY.value =
        startTransform.scaleY +
        (transform.scaleY - startTransform.scaleY) * eased
      // Animate linear drift as well
      deltaX.value =
        (startTransform.linearDriftX ?? 0) +
        (targetDriftX - (startTransform.linearDriftX ?? 0)) * eased
      deltaY.value =
        (startTransform.linearDriftY ?? 0) +
        (targetDriftY - (startTransform.linearDriftY ?? 0)) * eased

      emitTransform(progress < 1, targetRotationDrift)

      if (progress < 1) {
        requestAnimationFrame(animateTransform)
      } else {
        // Ensure final values exactly match target (avoid accumulated floating point drift)
        translateX.value = transform.translateX
        translateY.value = transform.translateY
        rotate.value = transform.rotate
        scale.value = transform.scale
        scaleX.value = transform.scaleX
        scaleY.value = transform.scaleY
        // origin intentionally not set here — see comment in the duration <= 0 branch
        deltaX.value = targetDriftX
        deltaY.value = targetDriftY
        emitTransform(false, targetRotationDrift)
      }
    }

    requestAnimationFrame(animateTransform)
  }
}

const setScale = (axis: 'x' | 'y', value: number) => {
  if (axis === 'x') {
    scaleX.value = value
  } else {
    scaleY.value = value
  }
  emitTransform(false)
}

// Start coasting from remote drift values (no driftStarted emit to avoid loops)
// rotationDrift is stored locally to bypass Vue prop reactivity timing issues
const startRemoteCoasting = (driftX: number, driftY: number, rotationDrift: number = 0) => {
  // Guard against starting while already coasting
  if (coasting.value) return

  deltaX.value = driftX
  deltaY.value = driftY
  // Store rotation drift locally so coastFrame can use it immediately
  // (props.ambientRotation may not have propagated yet)
  remoteRotationDrift = rotationDrift

  const hasLinearDrift = Math.abs(driftX) > 0.3 || Math.abs(driftY) > 0.3
  const hasRotationDrift = Math.abs(rotationDrift) > 0.0001

  if (hasLinearDrift || hasRotationDrift) {
    coasting.value = true
    coastFrameCount = 0
    coastLastFrameTime = performance.now()
    coastFrame()
  }
}

// Stop coasting immediately (called when remote takes control)
const stopCoasting = () => {
  coasting.value = false
  deltaX.value = 0
  deltaY.value = 0
  remoteRotationDrift = null
  localRotationDrift = null
}

const setRotation = (degrees: number) => {
  rotate.value = degrees
  // Stop coasting/drift so the value isn't immediately overwritten
  coasting.value = false
  deltaA.value = 0
  localRotationDrift = null
  remoteRotationDrift = null
  emitTransform(false)
}
const setUniformScale = (value: number) => {
  scale.value = value
  emitTransform(false)
}
const setPositionX = (x: number) => {
  translateX.value = x
  deltaX.value = 0
  emitTransform(false)
}
const setPositionY = (y: number) => {
  translateY.value = y
  deltaY.value = 0
  emitTransform(false)
}

// Apply additive offsets (e.g. from audiomatic) and emit updated transform
const applyOffset = (offsets: {
  rotate?: number
  scale?: number
  translateX?: number
  translateY?: number
  scaleX?: number
  scaleY?: number
}) => {
  if (offsets.rotate) rotate.value += offsets.rotate
  if (offsets.scale) scale.value += offsets.scale
  if (offsets.translateX) translateX.value += offsets.translateX
  if (offsets.translateY) translateY.value += offsets.translateY
  if (offsets.scaleX) scaleX.value += offsets.scaleX
  if (offsets.scaleY) scaleY.value += offsets.scaleY
  emitTransform(false)
}

// Pixel-pinned two-finger affine transform, called from App.vue's window-level capture handler.
// Each call receives the previous and current screen positions of both fingers and applies the
// implied similarity transform (translate + rotate + uniform scale) so both fingers stay pinned
// to the same element pixels. Fully incremental (per-frame deltas) — no reference to gesture start.
const applyTwoFingerGesture = (
  f1Prev: { x: number; y: number },
  f2Prev: { x: number; y: number },
  f1Curr: { x: number; y: number },
  f2Curr: { x: number; y: number },
) => {
  const dpx = f2Prev.x - f1Prev.x
  const dpy = f2Prev.y - f1Prev.y
  const distPrev = Math.sqrt(dpx * dpx + dpy * dpy)
  if (distPrev < 1) return  // Fingers coincident — nothing to compute

  const dcx = f2Curr.x - f1Curr.x
  const dcy = f2Curr.y - f1Curr.y
  const dScaleRatio = Math.sqrt(dcx * dcx + dcy * dcy) / distPrev
  const dAngleRad = Math.atan2(dcy, dcx) - Math.atan2(dpy, dpx)

  // Finger midpoints in screen space
  const mPrevX = (f1Prev.x + f2Prev.x) * 0.5
  const mPrevY = (f1Prev.y + f2Prev.y) * 0.5
  const mCurrX = (f1Curr.x + f2Curr.x) * 0.5
  const mCurrY = (f1Curr.y + f2Curr.y) * 0.5

  // Element's CSS transform-origin in screen space
  const cs = containerScale.value
  const co = containerOffset.value
  const pivotX = co.x + (translateX.value + origin.value.x) * cs
  const pivotY = co.y + (translateY.value + origin.value.y) * cs

  // Map the pivot through the same similarity transform: rotate+scale around mPrev, translate to mCurr
  const relX = pivotX - mPrevX
  const relY = pivotY - mPrevY
  const cosA = Math.cos(dAngleRad)
  const sinA = Math.sin(dAngleRad)
  const newPivotX = mCurrX + (relX * cosA - relY * sinA) * dScaleRatio
  const newPivotY = mCurrY + (relX * sinA + relY * cosA) * dScaleRatio

  // Snapshot old position to compute per-frame deltas for drift tracking
  const prevTX = translateX.value
  const prevTY = translateY.value

  // Back-convert to canvas coordinates and commit
  translateX.value = (newPivotX - co.x) / cs - origin.value.x
  translateY.value = (newPivotY - co.y) / cs - origin.value.y
  scale.value *= dScaleRatio
  rotate.value += dAngleRad * (180 / Math.PI)

  // Accumulate per-frame translation deltas for drift on lift-off.
  const dtx = translateX.value - prevTX
  const dty = translateY.value - prevTY
  translationDeltasX.value.push(dtx)
  if (translationDeltasX.value.length > maxDeltaHistory) translationDeltasX.value.shift()
  translationDeltasY.value.push(dty)
  if (translationDeltasY.value.length > maxDeltaHistory) translationDeltasY.value.shift()
  // Rotation delta is tracked in emitTransform so it covers all gesture modes.

  emitTransform(true)
}

const clearVelocityHistory = () => {
  translationDeltasX.value = []
  translationDeltasY.value = []
  rotationDeltas.value = []
}

// When true, the window-level two-finger canvas handler owns this element's touches.
// Native handleTouchMove/End return early to prevent double-processing.
// App.vue sets this on the specific element being managed, leaving all others free
// to handle their own native single- or two-finger gestures independently.
const externalGestureActive = ref(false)
const suppressNative = (suppress: boolean) => {
  externalGestureActive.value = suppress
}

defineExpose({
  reset: () => {
    translateX.value = 0
    translateY.value = 0
    rotate.value = 0
    scale.value = 1
    scaleX.value = 1
    scaleY.value = 1
    origin.value = { ...original.value }
    emitTransform(false)
  },
  getTransform,
  setTransform,
  setScale,
  setRotation,
  setUniformScale,
  setPositionX,
  setPositionY,
  startRemoteCoasting,
  stopCoasting,
  setAmbientRotationRate,
  applyOffset,
  applyTwoFingerGesture,
  clearVelocityHistory,
  suppressNative,
})
</script>

<template>
  <div class="gesture-wrapper" :id="id">
    <div
      ref="elementRef"
      class="affineGesture"
      :class="{ active: isActiveState }"
      :style="transformStyle"
      @mousedown="handleMouseDown"
      @mousemove="handleMouseMove"
      @mouseleave="handleMouseLeave"
      @wheel="handleWheel"
      @touchstart="handleTouchStart"
      @touchmove="handleTouchMove"
      @touchend="handleTouchEnd"
      @touchcancel="handleTouchEnd"
    >
      <video
        ref="videoRef"
        autoplay
        playsinline
        muted
        :style="videoStyle"
      ></video>
      <slot></slot>
    </div>

    <!-- Debug overlay - shows where we calculate the mousedown point to be -->
    <div ref="debugOverlayRef" class="debug-pin" style="display: none"></div>
  </div>
</template>

<style scoped>
.gesture-wrapper {
  position: relative;
  width: 0;
  height: 0;
}

.affineGesture {
  cursor: grab;
  user-select: none;
  overflow: hidden;
  /* Width and height set via inline styles based on initialWidth/initialHeight props */
  display: flex;
  justify-content: center;
  align-items: center;
  /* Disable default touch behaviors for multitouch gestures */
  touch-action: none;
  -webkit-touch-callout: none;
  -webkit-user-select: none;
}

.affineGesture video {
  transform-origin: center center;
  width: auto;
  height: auto;
}

@media (hover: hover) {
  .affineGesture:hover {
    border-color: rgba(255, 255, 255, 0.5);
  }
}

.affineGesture.active {
  cursor: grabbing;
}

.debug-pin {
  position: absolute;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: red;
  border: 2px solid white;
  transform: translate(-50%, -50%);
  pointer-events: none;
  z-index: 10000;
  box-shadow: 0 0 0 2px red;
}
</style>
